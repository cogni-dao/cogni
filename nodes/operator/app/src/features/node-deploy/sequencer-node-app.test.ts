// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/node-deploy/sequencer-node-app.test`
 * Purpose: Prove node runtime env, app-owned migrations and pre-create companion gates.
 *   OpenBao remains custodian; unresolved env prevents payment; catalog placement rides create.
 * Scope: Feature behavior through port fakes; does not import native adapters.
 * Invariants: Unavailable artifacts and conflicting declarations cannot reach paid create.
 * Side-effects: none
 * Links: sequencer.ts, declarations.ts, bug.5568
 */

import {
  COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS,
  type NodeWorkloadSpec,
  nodeServiceSpecSchema,
} from "@cogni/repo-spec";
import { buildTestRepoSpec } from "@cogni/repo-spec/testing";
import { decodeJwt } from "jose";
import { describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { DeployWorkloadsReadSchema } from "@/contracts/deploy.workloads.v1.contract";
import type {
  BuiltImageResolverPort,
  NodeCatalogPort,
  NodeRuntimeSecretsPort,
  WorkloadKey,
} from "@/ports";
import {
  BuiltImageRegistryError,
  NodeRuntimeSecretsError,
  PayerError,
} from "@/ports";
import {
  resolveWorkloadZoneBinding,
  type WorkloadZoneBinding,
} from "@/shared/node-registry/fleet-ownership";
import { selectReleaseBundle } from "./artifact-selection";
import {
  DeclarationError,
  hostForEnv,
  resolveWorkloadDeclaration,
} from "./declarations";
import { EdgeRouter, edgeHostRegexFor } from "./edge";
import { deriveLeaseMetricsToken } from "./lease-metrics";
import { nodeAppEnv, workerEnv } from "./node-app-env";
import { releasePlacementRefusal } from "./node-catalog-policy";
import {
  buildReleaseDetail,
  buildWorkloadView,
  readNodeDeployWorkloads,
} from "./release-view";
import {
  DEFAULT_SEQUENCER_CONFIG,
  NodeDeploySequencer,
  type SequencerConfig,
} from "./sequencer";
import { publicHostOf, toPayerSpec } from "./spec";
import { TEST_ENV_ENV, testEnvSpec } from "./test-env";
import {
  canaryApp,
  canaryDb,
  DIGEST,
  ENV,
  FakeChain,
  FakeClock,
  FakeDns,
  FakePayer,
  FakeProbe,
  MemoryLog,
  MemorySecrets,
  MemoryStore,
  NODE_ID as OPERATOR_NODE_ID,
  PUBLIC_HOST,
  SHA_1,
  SHA_2,
  SHA_3,
  WORKLOAD_ZONE,
} from "./testing";
import { mintWorkloadToken } from "./workload-identity";

const POLY_ID = "4b06359a-0000-4000-8000-0000000000aa";
const SUBSTRATE = "cogni.vm.cognidao.org";
const POLY_HOST = "poly.cognidao.org";
const TOKS_ID = "4b06359a-0000-4000-8000-0000000000bb";
const ALLOWED = [
  "akash16yr3wxt97ae045a06kr3ycde9srcgpg8syjxxm",
  "akash1v0f04wr3tkh9uf43q9eqfd0whpfeu8qevlq99h",
];

const PROFILE_BUCKET: Record<string, string> = Object.fromEntries(
  COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS.map((k) => [k, `value-of-${k}`])
);

/** Fleet-inherited keys that sit in a node's bucket but are not in its declared catalog keys. */
const INHERITED = {
  GH_WEBHOOK_SECRET: "inherited-wh",
  POSTHOG_API_KEY: "inherited-ph",
  TAVILY_API_KEY: "inherited-tv",
};
const DECLARED = [
  ...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS,
  "PAPER_ENFORCE_MODE",
];

class FakeRuntimeSecrets implements NodeRuntimeSecretsPort {
  /** The node's OpenBao bucket: declared keys AND fleet-inherited keys that are NOT declared. */
  bucket: Record<string, string> = {
    ...PROFILE_BUCKET,
    // the node's isolated migration DSN, read from its `-database-migration` bucket (task.5408)
    DATABASE_MIGRATION_URL: "value-of-DATABASE_MIGRATION_URL",
    PAPER_ENFORCE_MODE: "true",
    ...INHERITED,
  };
  down = false;
  readonly reads: { env: string; slug: string; keys: string[] }[] = [];
  /** Like the real port: EXACTLY the requested keys, or a typed failure naming the missing ones. */
  async read(env: string, slug: string, keys: readonly string[]) {
    this.reads.push({ env, slug, keys: [...keys] });
    if (this.down) throw new NodeRuntimeSecretsError("unavailable", "login");
    const missing = keys.filter((k) => !this.bucket[k]);
    if (missing.length > 0)
      throw new NodeRuntimeSecretsError(
        "missing_keys",
        `required keys missing: ${missing.join(", ")}`,
        missing
      );
    return Object.fromEntries(keys.map((k) => [k, this.bucket[k] as string]));
  }
}

/** The registry: `sha-<sha>` tags that node CI has published, each with its digest. */
class FakeImages implements BuiltImageResolverPort {
  checkImageManifests?: NonNullable<
    BuiltImageResolverPort["checkImageManifests"]
  >;
  resolveArtifactBundle?: NonNullable<
    BuiltImageResolverPort["resolveArtifactBundle"]
  >;
  readonly published = new Map<string, string>();
  readonly calls: { imageRepository: string; sourceSha: string }[] = [];
  down = false;
  async resolveBuiltImage(input: {
    imageRepository: string;
    sourceSha: string;
  }): Promise<string | null> {
    this.calls.push(input);
    if (this.down) throw new BuiltImageRegistryError("ghcr 503");
    return this.published.get(input.sourceSha) ?? null;
  }
}

class FakeCatalog implements NodeCatalogPort {
  rows = new Map<string, { slug: string; row: unknown }>([
    [
      POLY_ID,
      {
        slug: "poly",
        row: {
          name: "poly",
          required_placement_countries: {
            production: ["FI", "NL", "PT", "UA"],
          },
        },
      },
    ],
    [OPERATOR_NODE_ID, { slug: "operator", row: { name: "operator" } }],
  ]);
  async slugs() {
    return [...this.rows.values()].map((r) => r.slug);
  }
  async entryFor(nodeId: string) {
    return this.rows.get(nodeId);
  }
}

function harness(
  cfg: Partial<SequencerConfig> = {},
  workloadZone: WorkloadZoneBinding = WORKLOAD_ZONE,
  slugs = ["poly", "toks5"]
) {
  const events: string[] = [];
  const clock = new FakeClock();
  const store = new MemoryStore(clock);
  const payer = new FakePayer(events);
  const dns = new FakeDns(events);
  dns.zoneName = workloadZone.zoneName;
  const probe = new FakeProbe(payer, dns, events);
  const secrets = new MemorySecrets();
  const runtimeSecrets = new FakeRuntimeSecrets();
  const catalog = new FakeCatalog();
  const images = new FakeImages();
  const log = new MemoryLog();
  const runtime = {
    secrets: runtimeSecrets,
    catalog,
    substrateHost: SUBSTRATE,
    operatorDomain: "operator.example",
  };
  const edge = new EdgeRouter(
    dns,
    workloadZone,
    edgeHostRegexFor(slugs, workloadZone)
  );
  // `invalid` = a restart whose fleet binding is missing or malformed: no edge, no fresh app create.
  const newSequencer = (readStore = store, invalid = false) =>
    new NodeDeploySequencer({
      store: readStore,
      payer,
      edge: invalid ? undefined : edge,
      probe,
      secrets,
      runtime,
      ...(invalid
        ? { httpAdmissionRefusal: "workload_zone_not_configured" as const }
        : {}),
      images,
      chain: new FakeChain(payer),
      clock,
      log,
      config: {
        ...DEFAULT_SEQUENCER_CONFIG,
        namespace: "cogni-production",
        environment: ENV,
        retainMs: 120_000,
        publicStreak: 1, // bug.5587: one public read per tick; sequencer.test.ts tests the 8-read streak
        appProviders: ALLOWED,
        ...cfg,
      } as SequencerConfig,
    });
  let seq = newSequencer();
  const restart = (invalid: boolean) => {
    seq = newSequencer(store, invalid);
  };
  const key = (nodeId: string, workload: string): WorkloadKey => ({
    nodeId,
    env: ENV,
    workload,
  });
  return {
    store,
    payer,
    runtimeSecrets,
    runtime,
    events,
    catalog,
    images,
    clock,
    log,
    get seq() {
      return seq;
    },
    newSequencer,
    restart,
    key,
    probe,
    dns,
  };
}

type H = ReturnType<typeof harness>;

async function stateUp(h: H, nodeId: string) {
  await h.store.recordRelease({
    nodeId,
    env: ENV,
    workload: "canary-db",
    sourceSha: SHA_1,
    spec: canaryDb(),
    createdBy: "test",
  });
  expect(await h.seq.step(h.key(nodeId, "canary-db"))).toBe("driven");
}

async function releaseApp(h: H, nodeId: string) {
  await h.store.recordRelease({
    nodeId,
    env: ENV,
    workload: "canary",
    sourceSha: SHA_1,
    spec: canaryApp({
      secretKeys: DECLARED,
      expose: {
        http: { host: nodeId === POLY_ID ? POLY_HOST : PUBLIC_HOST },
      },
    }),
    createdBy: "test",
  });
  return h.seq.step(h.key(nodeId, "canary"));
}

const appCreates = (h: H) =>
  h.payer.createRequests.filter((r) => r.spec.name === "canary");

describe("fleet workload zone", () => {
  it("the test fleet guard accepts its suffixed host and refuses the production zone", () => {
    const binding = {
      fleetOwner: "cogni-test-org",
      zoneName: "cogni-testing.org",
      zoneIdRef: "CLOUDFLARE_ZONE_ID",
      writerRef: "operator-env-secrets/CLOUDFLARE_API_TOKEN",
    } as const;
    const guard = edgeHostRegexFor(["spawny-boi"], binding);
    expect(guard.test("spawny-boi-test.cogni-testing.org")).toBe(true);
    expect(guard.test("spawny-boi-test.cognidao.org")).toBe(false);
    expect(guard.test("test.cognidao.org")).toBe(false);
    expect(guard.test("cogni-testing.org")).toBe(false);
  });
});

const TEST_WORKLOAD_ZONE = resolveWorkloadZoneBinding({
  fleetOwner: "cogni-test-org",
  zoneName: "cogni-testing.org",
});
const TEST_HOST = "spawny-boi-test.cogni-testing.org";

function fixtureHarness() {
  const h = harness({ environment: "candidate-a" }, TEST_WORKLOAD_ZONE, [
    "spawny-boi",
    "other",
    "spawny-boi-helper",
  ]);
  h.catalog.rows.set(POLY_ID, {
    slug: "spawny-boi",
    row: {
      name: "spawny-boi",
      source_repo: "https://github.com/cogni-test-org/spawny-boi",
    },
  });
  return h;
}

async function fixtureRelease(
  h: H,
  host = TEST_HOST,
  overrides: Partial<NodeWorkloadSpec> = {}
) {
  const key = { nodeId: POLY_ID, env: "candidate-a", workload: "canary" };
  const result = await h.store.recordRelease({
    ...key,
    sourceSha: SHA_1,
    spec: canaryApp({
      secretKeys: DECLARED,
      bindings: [],
      expose: { http: { host } },
      ...overrides,
    }),
    createdBy: "test",
  });
  return { ...result, key };
}

describe("isolated zone admission through the sequencer", () => {
  it("normalizes explicit fleet config and refuses missing or malformed bindings", () => {
    expect(
      resolveWorkloadZoneBinding({
        fleetOwner: " Cogni-Test-Org ",
        zoneName: " COGNI-TESTING.ORG. ",
      })
    ).toEqual(TEST_WORKLOAD_ZONE);
    for (const zoneName of [
      undefined,
      "",
      "https://cogni-testing.org",
      "a..org",
      "*.cogni-testing.org",
      "bad_.org",
      `${"a".repeat(64)}.org`,
    ]) {
      expect(() =>
        resolveWorkloadZoneBinding({ fleetOwner: "cogni-test-org", zoneName })
      ).toThrow("explicit fleet owner");
    }
    expect(() =>
      resolveWorkloadZoneBinding({ zoneName: "cogni-testing.org" })
    ).toThrow();
  });

  it("the same environment rule lowers a new immutable fixture declaration without changing its source", () => {
    const d = declarationInput();
    d.manifest.resources.web.params.host = "spawny-boi.cogni-testing.org";
    const text = stringify(d.manifest);
    const resolve = (host = "spawny-boi.cogni-testing.org") =>
      resolveWorkloadDeclaration({
        workloadZone: TEST_WORKLOAD_ZONE,
        nodeSlug: "spawny-boi",
        catalogSlugs: ["spawny-boi"],
        repoSpecText: stringify(d.spec),
        manifests: [
          {
            path: ".cogni/workloads/canary.yaml",
            text: text.replace("spawny-boi.cogni-testing.org", host),
          },
        ],
        nodeId: POLY_ID,
        env: "candidate-a",
        workload: "canary",
        pendingImage: `ghcr.io/example/node:sha-${SHA_1}`,
        sourceRepository: "example/node",
      });
    expect(resolve().expose).toEqual({ http: { host: TEST_HOST } });
    for (const host of [
      "spawny-boi.cognidao.org",
      TEST_HOST,
      "other.cogni-testing.org",
      "cogni-testing.org",
      "test.cogni-testing.org",
    ])
      expect(() => resolve(host), host).toThrow(/production-form/);
    expect(stringify(d.manifest)).toBe(text);
  });

  it("activates the test-zone host with one native identity boundary before payment and keeps substrate targets", async () => {
    const h = fixtureHarness();
    const { key } = await fixtureRelease(h);
    await h.seq.step(key);
    expect(h.store.attempts[0]?.phase).toBe("active");
    expect(h.payer.createRequests).toHaveLength(1);
    expect(h.events.indexOf("dns.zone_identity")).toBeLessThan(
      h.events.findIndex((event) => event.startsWith("payer.create:"))
    );
    expect([...h.dns.records.values()]).toContainEqual(
      expect.objectContaining({ name: TEST_HOST, proxied: true })
    );
    const env = h.payer.createRequests[0]?.spec.services[0]?.env;
    expect(env?.NEXTAUTH_URL).toBe(`https://${TEST_HOST}`);
    expect(env?.TEMPORAL_ADDRESS).toBe(`${SUBSTRATE}:7233`);
    expect(env?.DATABASE_URL).toBe(PROFILE_BUCKET.DATABASE_URL);
    expect(JSON.stringify(env)).not.toContain("CLOUDFLARE");
  });

  it.each([
    "zone_identity_mismatch",
    "zone_identity_unavailable",
  ])("%s refuses before paid creation", async (reason) => {
    const h = fixtureHarness();
    if (reason === "zone_identity_mismatch") h.dns.zoneName = "cognidao.org";
    else h.dns.zoneUnavailable = true;
    const { key } = await fixtureRelease(h);
    await h.seq.step(key);
    expect(h.payer.createRequests).toHaveLength(0);
    expect(h.dns.ops).toHaveLength(0);
    expect(h.store.attempts[0]?.error).toBe(reason);
  });

  it.each([
    "spawny-boi-test.cognidao.org",
    "spawny-boi.cogni-testing.org",
    "other-test.cogni-testing.org",
    "cogni-testing.org",
    "www.cogni-testing.org",
    "test.cogni-testing.org",
    "test.cognidao.org",
    "mail.cogni-testing.org",
  ])("refuses %s before native reads and payment", async (host) => {
    const h = fixtureHarness();
    const { key } = await fixtureRelease(h, host);
    await h.seq.step(key);
    expect(h.payer.createRequests).toHaveLength(0);
    expect(h.dns.identityReads).toBe(0);
    expect(h.store.attempts[0]?.error).toContain("edge_host_refused");
  });

  it("refuses a catalog row from another fleet even with an allowed test-zone host", async () => {
    const h = fixtureHarness();
    h.catalog.rows.set(POLY_ID, {
      slug: "spawny-boi",
      row: { source_repo: "https://github.com/cogni-dao/spawny-boi" },
    });
    const { key } = await fixtureRelease(h);
    await h.seq.step(key);
    expect(h.payer.createRequests).toHaveLength(0);
    expect(h.dns.identityReads).toBe(0);
  });

  it("refuses a sibling worker collision in the isolated zone", async () => {
    const h = fixtureHarness();
    h.catalog.rows.set(TOKS_ID, {
      slug: "spawny-boi-helper",
      row: {
        source_repo: "https://github.com/cogni-test-org/spawny-boi-helper",
      },
    });
    const { key } = await fixtureRelease(
      h,
      "spawny-boi-helper-test.cogni-testing.org",
      { name: "helper", runtimeProfile: "worker", secretKeys: [] }
    );
    await h.seq.step(key);
    expect(h.payer.createRequests).toHaveLength(0);
    expect(h.store.attempts[0]?.error).toContain("edge_host_refused");
  });

  it.each([
    "MX",
    "NS",
    "SOA",
  ])("an existing %s record is protected before payment", async (type) => {
    const h = fixtureHarness();
    h.dns.seed({
      name: TEST_HOST,
      type,
      content: "protected.example",
      proxied: false,
    });
    const { key } = await fixtureRelease(h);
    await h.seq.step(key);
    expect(h.payer.createRequests).toHaveLength(0);
    expect(h.dns.ops).toHaveLength(0);
    expect(h.store.attempts[0]?.error).toContain("protected");
  });

  it("a recorded production-zone source is refused without retargeting its release", async () => {
    const h = fixtureHarness();
    const { key, release } = await fixtureRelease(
      h,
      "spawny-boi-test.cognidao.org"
    );
    await h.seq.step(key);
    await h.newSequencer().step(key);
    expect((await h.store.getRelease(release.id))?.spec.expose).toEqual({
      http: { host: "spawny-boi-test.cognidao.org" },
    });
    expect(h.payer.createRequests).toHaveLength(0);
  });

  it("changed zone authority cannot prevent adoption/cleanup of an ambiguous paid effect after restart", async () => {
    const h = fixtureHarness();
    const { key } = await fixtureRelease(h);
    h.payer.loseResponseOn = () => true;
    h.payer.observeThrows = true;
    await h.seq.step(key);
    const prior = requiredFixture(h.store.attempts[0]);
    expect(prior.error).toContain("ambiguous");
    h.dns.zoneUnavailable = true;
    h.payer.observeThrows = false;
    await h.newSequencer().step(key);
    expect(h.payer.createRequests).toHaveLength(1);
    expect(h.store.attempts).toHaveLength(1);
    expect(h.store.attempts[0]?.id).toBe(prior.id);
    expect(h.store.attempts[0]?.cogniKey).toBe(prior.cogniKey);
    expect(h.store.attempts[0]?.phase).not.toBe("active");
    expect(h.payer.leases[0]?.state).toBe("closed");
  });
});

describe("node app runtime env (task.5405)", () => {
  it("a non-operator node app gets the composition env, OpenBao-sourced; a state binding overrides the bucket (CD2)", async () => {
    const h = harness();
    await stateUp(h, POLY_ID);
    expect(await releaseApp(h, POLY_ID)).toBe("driven");
    const req = appCreates(h)[0];
    const env = req?.spec.services[0]?.env ?? {};
    const expected = nodeAppEnv({
      env: ENV,
      slug: "poly",
      nodeId: POLY_ID,
      sourceSha: SHA_1,
      publicHost: POLY_HOST,
      operatorDomain: "operator.example",
      port: 8080,
      substrateHost: SUBSTRATE,
      secrets: PROFILE_BUCKET,
      boundEnvNames: ["DATABASE_URL"],
    });
    // every composition key is present with the composition's value, except what a binding supplies
    for (const [k, v] of Object.entries(expected)) {
      if (k === "DATABASE_URL") continue;
      expect(env[k], k).toBe(v);
    }
    // the node's own bucket key beyond the profile arrives too
    expect(env.PAPER_ENFORCE_MODE).toBe("true");
    expect(env.RELEASE_SHA).toBe(SHA_1);
    expect(env.LITELLM_MASTER_KEY).toBe("value-of-LITELLM_VIRTUAL_KEY");
    expect(env).not.toHaveProperty("LITELLM_VIRTUAL_KEY");
    // CD2: the bucket's DATABASE_URL never wins over the declared state binding
    expect(env.DATABASE_URL).toMatch(/^postgres/);
    expect(env.DATABASE_URL).not.toBe("value-of-DATABASE_URL");
    // the sequencer asked OpenBao for exactly the profile keys minus the bound one
    expect(h.runtimeSecrets.reads.at(-1)).toMatchObject({
      env: ENV,
      slug: "poly",
    });
    expect(h.runtimeSecrets.reads.at(-1)?.keys).not.toContain("DATABASE_URL");
  });

  it("adopts an ambiguous paid effect even when the issuer becomes invalid", async () => {
    const h = harness();
    await stateUp(h, POLY_ID);
    h.payer.loseResponseOn = (n) => n === 2;
    h.payer.observeThrows = true;
    await releaseApp(h, POLY_ID);
    expect(h.payer.byDseq("1002").state).toBe("active");
    h.runtime.operatorDomain = "";
    h.payer.observeThrows = false;
    await h.seq.step(h.key(POLY_ID, "canary"));
    const attempt = (await h.store.attemptsFor(h.key(POLY_ID, "canary")))[0];
    expect(attempt?.externalName).toBe("1002");
    expect(h.payer.byDseq("1002").state).toBe("active");
    expect(appCreates(h)).toHaveLength(1);
    expect(
      h.events.filter((event) => event.startsWith("payer.delete:"))
    ).toEqual([]);
  });

  it.each([
    "ambiguous",
    "unmarked",
  ])("recovers a %s paid create across invalid bootstrap and cutover", async (marker) => {
    const h = harness();
    await stateUp(h, POLY_ID);
    h.payer.loseResponseOn = (n) => n === 2;
    h.payer.observeThrows = true;
    await releaseApp(h, POLY_ID);
    const key = h.key(POLY_ID, "canary");
    const attempt = (await h.store.attemptsFor(key))[0];
    if (!attempt) throw new Error("missing attempt");
    if (marker === "unmarked")
      await h.store.updateAttempt(attempt.id, { error: null });
    h.restart(true);
    h.payer.observeThrows = false;
    await h.seq.step(key);
    if (marker === "unmarked") {
      await h.clock.sleep(DEFAULT_SEQUENCER_CONFIG.inflightGraceMs + 1);
      await h.seq.step(key);
    }
    const recovered = (await h.store.attemptsFor(key))[0];
    expect(recovered?.externalName).toBe("1002");
    expect(recovered?.phase).toBe("proven");
    expect(h.payer.byDseq("1002").state).toBe("active");
    expect(appCreates(h)).toHaveLength(1);
    expect(h.events.filter((e) => e.startsWith("payer.delete:"))).toEqual([]);
    h.restart(false);
    await h.seq.step(key);
    expect((await h.store.attemptsFor(key))[0]?.phase).toBe("active");
    expect(appCreates(h)).toHaveLength(1);
  });

  it.each([
    false,
    true,
  ])("fences a paused create across restart (legacy=%s)", async (legacy) => {
    const h = harness({ inflightGraceMs: 1000 });
    await stateUp(h, POLY_ID);
    let releaseDispatch!: () => void;
    let cursorWritten!: () => void;
    const cursor = new Promise<void>((resolve) => {
      cursorWritten = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseDispatch = resolve;
    });
    const create = h.payer.create.bind(h.payer);
    let dispatches = 0;
    let settled = false;
    h.payer.loseResponseOn = (n) => n === 2;
    const observe = vi
      .spyOn(h.payer, "observe")
      .mockImplementation(async () => {
        settled = true;
        throw new Error("lost runner cannot observe");
      });
    vi.spyOn(h.payer, "create").mockImplementation(async (request) => {
      if (request.spec.name !== "canary") return create(request);
      dispatches++;
      cursorWritten(); // actuator has committed its preparing receipt and allocation cursor
      await gate;
      return create(request);
    });
    const running = releaseApp(h, POLY_ID);
    await cursor;
    const key = h.key(POLY_ID, "canary");
    const attempt = (await h.store.attemptsFor(key))[0];
    if (!attempt) throw new Error("missing attempt");
    if (legacy) await h.store.updateAttempt(attempt.id, { error: null });
    h.restart(true);
    await h.seq.step(key);
    const fence = (await h.store.attemptsFor(key))[0]?.error;
    expect(fence).toMatch(/^ambiguous: network@\d+$/);
    h.restart(true);
    await h.seq.step(key);
    expect((await h.store.attemptsFor(key))[0]?.error).toBe(fence);
    expect(observe).not.toHaveBeenCalled();
    expect(settled).toBe(false);
    expect(dispatches).toBe(1);
    releaseDispatch();
    await running;
    observe.mockRestore();
    await h.clock.sleep(1001);
    await h.seq.step(key);
    expect((await h.store.attemptsFor(key))[0]?.externalName).toBe("1002");
    expect((await h.store.attemptsFor(key))[0]?.phase).toBe("proven");
    expect(appCreates(h)).toHaveLength(1);
    expect(h.events.filter((e) => e.startsWith("payer.delete:"))).toEqual([]);
    h.restart(false);
    await h.seq.step(key);
    expect((await h.store.attemptsFor(key))[0]?.phase).toBe("active");
    expect(dispatches).toBe(1);
  });

  it.each([
    false,
    true,
  ])("fences a superseded paused create across restarts (legacy=%s)", async (legacy) => {
    const h = harness({ inflightGraceMs: 1000 });
    await stateUp(h, POLY_ID);
    let releaseDispatch!: () => void;
    let cursorWritten!: () => void;
    let nativeFinished!: () => void;
    const finished = new Promise<void>((resolve) => {
      nativeFinished = resolve;
    });
    const cursor = new Promise<void>((resolve) => {
      cursorWritten = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseDispatch = resolve;
    });
    const create = h.payer.create.bind(h.payer);
    let dispatches = 0;
    h.payer.loseResponseOn = (n) => n === 2;
    const observe = vi.spyOn(h.payer, "observe");
    vi.spyOn(h.payer, "create").mockImplementation(async (request) => {
      if (request.spec.name !== "canary") return create(request);
      dispatches++;
      cursorWritten();
      if (dispatches === 1) {
        await gate;
        try {
          await create(request);
        } catch {
          /* lost sequencer response */
        }
        nativeFinished();
        return new Promise<never>(() => {});
      }
      return create(request);
    });
    void releaseApp(h, POLY_ID);
    await cursor;
    const key = h.key(POLY_ID, "canary");
    const attempt = (await h.store.attemptsFor(key))[0];
    if (!attempt) throw new Error("missing attempt");
    if (legacy) await h.store.updateAttempt(attempt.id, { error: null });
    const oldRelease = await h.store.getRelease(attempt.releaseId);
    if (!oldRelease) throw new Error("missing release");
    await h.store.recordRelease({
      nodeId: POLY_ID,
      env: ENV,
      workload: "canary",
      sourceSha: "9".repeat(40),
      spec: oldRelease.spec,
      createdBy: "test",
    });
    h.restart(true);
    await h.seq.step(key);
    const fence = (await h.store.attemptsFor(key))[0]?.error;
    expect(fence).toMatch(/^ambiguous: network@\d+$/);
    if (!legacy) expect(fence).toBe(attempt.error);
    await h.clock.sleep(200);
    h.restart(true);
    await h.seq.step(key);
    const fenced = (await h.store.attemptsFor(key))[0];
    expect(fenced?.error).toBe(fence);
    expect(fenced?.phase).toBe("planned");
    expect(fenced?.cogniKey).toBe(attempt.cogniKey);
    expect(observe).not.toHaveBeenCalled();
    expect(h.events.filter((e) => e.startsWith("payer.delete:"))).toEqual([]);
    expect(dispatches).toBe(1);
    releaseDispatch();
    await finished;
    await h.clock.sleep(801);
    await h.seq.step(key);
    const closed = (await h.store.attemptsFor(key)).find(
      (a) => a.id === attempt.id
    );
    expect(closed?.cogniKey).toBe(attempt.cogniKey);
    expect(closed?.externalName).toBe("1002");
    expect(closed?.phase).toBe("failed");
    expect(h.payer.byDseq("1002").state).toBe("closed");
    expect(h.log.steps()).toContain("orphan_lease:adopted_to_close");
    expect(dispatches).toBe(1);
    h.restart(false);
    await h.seq.step(key);
    expect(dispatches).toBe(2);
    expect(h.payer.byDseq("1002").state).toBe("closed");
  });

  it.each([
    "throws",
    "missing resource",
  ])("bounds resumed observation when it %s", async (failure) => {
    const h = harness({ observeUnavailableMs: 1000 });
    await stateUp(h, POLY_ID);
    h.payer.loseResponseOn = (n) => n === 2;
    h.payer.observeThrows = true;
    await releaseApp(h, POLY_ID);
    const key = h.key(POLY_ID, "canary");
    const attempt = (await h.store.attemptsFor(key))[0];
    if (!attempt) throw new Error("missing attempt");
    await h.store.updateAttempt(attempt.id, {
      error: null,
      unhealthySince: null,
    });
    h.restart(true);
    if (failure === "missing resource")
      vi.spyOn(h.payer, "observe").mockResolvedValue({ found: true });
    await h.seq.step(key);
    expect((await h.store.attemptsFor(key))[0]?.phase).toBe("planned");
    await h.clock.sleep(DEFAULT_SEQUENCER_CONFIG.inflightGraceMs + 1);
    await h.seq.step(key);
    await h.clock.sleep(1000);
    await h.seq.step(key);
    const failed = (await h.store.attemptsFor(key))[0];
    expect(failed?.phase).toBe("failed");
    expect(failed?.error).toContain("orphan_suspect:");
    expect(h.log.alerts()).toContain("orphan_suspect");
    expect(
      h.log.lines.find((line) => line.fields.outcome === "orphan_suspect")
        ?.fields.cogniKey
    ).toBe(attempt.cogniKey);
    expect(appCreates(h)).toHaveLength(1);
    expect(
      h.events.filter((event) => event.startsWith("payer.delete:"))
    ).toEqual([]);
  });

  it("does not create a fresh app with an invalid fleet binding", async () => {
    const h = harness();
    await stateUp(h, POLY_ID);
    h.restart(true);
    await releaseApp(h, POLY_ID);
    expect(appCreates(h)).toHaveLength(0);
    expect(await h.store.attemptsFor(h.key(POLY_ID, "canary"))).toEqual([]);
    expect(h.log.steps()).toContain("dependency:waiting");
  });

  it("does not create a fresh app when issuer configuration is invalid", async () => {
    const h = harness();
    h.runtime.operatorDomain = "";
    await h.store.recordRelease({
      nodeId: POLY_ID,
      env: ENV,
      workload: "canary",
      sourceSha: SHA_1,
      spec: canaryApp({
        secretKeys: DECLARED,
        bindings: [],
        expose: { http: { host: POLY_HOST } },
      }),
      createdBy: "test",
    });
    await h.seq.step(h.key(POLY_ID, "canary"));
    expect(appCreates(h)).toHaveLength(0);
  });

  it("protects the issuer in the final paid payload from declared env and bucket values", async () => {
    const h = harness();
    h.runtimeSecrets.bucket.DOMAIN = "bucket-attacker.example";
    await h.store.recordRelease({
      nodeId: POLY_ID,
      env: ENV,
      workload: "canary",
      sourceSha: SHA_1,
      spec: canaryApp({
        secretKeys: [...DECLARED, "DOMAIN"],
        env: { DOMAIN: "declared-attacker.example" },
        bindings: [],
        expose: { http: { host: POLY_HOST } },
      }),
      createdBy: "test",
    });
    await h.seq.step(h.key(POLY_ID, "canary"));
    expect(h.runtimeSecrets.reads.at(-1)?.keys).toContain("DOMAIN");
    expect(appCreates(h)[0]?.spec.services[0]?.env?.DOMAIN).toBe(
      "operator.example"
    );
  });

  it("refuses a state binding targeting DOMAIN before paying", async () => {
    const h = harness();
    await h.store.recordRelease({
      nodeId: POLY_ID,
      env: ENV,
      workload: "canary",
      sourceSha: SHA_1,
      spec: canaryApp({
        secretKeys: DECLARED,
        bindings: [{ env: "DOMAIN", workload: "canary-db" }],
        expose: { http: { host: POLY_HOST } },
      }),
      createdBy: "test",
    });
    expect(await h.seq.step(h.key(POLY_ID, "canary"))).toBe(
      "waiting_dependency"
    );
    expect(appCreates(h)).toHaveLength(0);
    expect(JSON.stringify(h.log.lines)).toContain("DOMAIN is reserved");
  });

  it("refuses a state binding targeting a migrator key (story.5036) before paying", async () => {
    const h = harness();
    await h.store.recordRelease({
      nodeId: POLY_ID,
      env: ENV,
      workload: "canary",
      sourceSha: SHA_1,
      spec: canaryApp({
        secretKeys: DECLARED,
        bindings: [
          { env: "MIGRATION_RESET_REQUEST_ID", workload: "canary-db" },
        ],
        expose: { http: { host: POLY_HOST } },
      }),
      createdBy: "test",
    });
    expect(await h.seq.step(h.key(POLY_ID, "canary"))).toBe(
      "waiting_dependency"
    );
    expect(appCreates(h)).toHaveLength(0);
    expect(JSON.stringify(h.log.lines)).toContain(
      "MIGRATION_RESET_REQUEST_ID is reserved"
    );
  });

  it("a fleet-inherited key present in the bucket but not declared is NOT injected; a declared secret_ref is", async () => {
    const h = harness();
    await stateUp(h, POLY_ID);
    await releaseApp(h, POLY_ID);
    const env = appCreates(h)[0]?.spec.services[0]?.env ?? {};
    expect(env.PAPER_ENFORCE_MODE).toBe("true");
    for (const k of Object.keys(INHERITED)) expect(env).not.toHaveProperty(k);
    // the port was asked for the declared set only (minus the state-bound DATABASE_URL)
    expect(h.runtimeSecrets.reads.at(-1)?.keys).toEqual(
      DECLARED.filter((k) => k !== "DATABASE_URL")
    );
    expect(JSON.stringify(h.log.lines)).not.toContain("inherited-");
  });

  it("a reset release delivers MIGRATION_RESET_REQUEST_ID=<its own id> on candidate-a; an ordinary release and any other env do not (story.5036)", async () => {
    const run = async (
      env: string,
      resetRequested: boolean,
      workload = "canary"
    ): Promise<{ env: Record<string, string>; releaseId: string }> => {
      const h = harness({ environment: env });
      const k = (workload: string): WorkloadKey => ({
        nodeId: POLY_ID,
        env,
        workload,
      });
      await h.store.recordRelease({
        ...k("canary-db"),
        sourceSha: SHA_1,
        spec: canaryDb(),
        createdBy: "test",
      });
      expect(await h.seq.step(k("canary-db"))).toBe("driven");
      const { release } = await h.store.recordRelease({
        ...k(workload),
        sourceSha: SHA_1,
        spec: canaryApp({
          name: workload,
          secretKeys: DECLARED,
          expose: { http: { host: hostForEnv(POLY_HOST, env) } },
          ...(resetRequested ? { resetRequested: true as const } : {}),
        }),
        createdBy: "test",
      });
      expect(await h.seq.step(k(workload))).toBe("driven");
      return {
        env:
          h.payer.createRequests.find((r) => r.spec.name === workload)?.spec
            .services[0]?.env ?? {},
        releaseId: release.id,
      };
    };
    const reset = await run("candidate-a", true);
    expect(reset.env).not.toHaveProperty("MIGRATION_DIVERGENCE");
    expect(reset.env.MIGRATION_RESET_REQUEST_ID).toBe(reset.releaseId);
    // explicit-only (design v12): an ordinary candidate release refuses on divergence, it never resets
    const plain = await run("candidate-a", false);
    expect(plain.env).not.toHaveProperty("MIGRATION_DIVERGENCE");
    expect(plain.env).not.toHaveProperty("MIGRATION_RESET_REQUEST_ID");
    // a test env shares the node's candidate database: it keeps the migrator default
    const testEnv = await run("candidate-a", true, "teqwkzmx");
    expect(testEnv.env.COGNI_REPO_SHA).toBe(SHA_1);
    expect(testEnv.env).not.toHaveProperty("MIGRATION_DIVERGENCE");
    expect(testEnv.env).not.toHaveProperty("MIGRATION_RESET_REQUEST_ID");
    for (const other of ["preview", "production"]) {
      const { env } = await run(other, true);
      expect(env).not.toHaveProperty("MIGRATION_DIVERGENCE");
      expect(env).not.toHaveProperty("MIGRATION_RESET_REQUEST_ID");
    }
  });

  it("delivers the derived per-lane scrape token as METRICS_TOKEN only when the operator holds a root (bug.5641)", async () => {
    const without = harness();
    await stateUp(without, POLY_ID);
    await releaseApp(without, POLY_ID);
    expect(appCreates(without)[0]?.spec.services[0]?.env).not.toHaveProperty(
      "METRICS_TOKEN"
    );

    const h = harness();
    const root = "r".repeat(40);
    (h.runtime as { metricsTokenRoot?: string }).metricsTokenRoot = root;
    await stateUp(h, POLY_ID);
    await releaseApp(h, POLY_ID);
    const env = appCreates(h)[0]?.spec.services[0]?.env ?? {};
    // the one derivation the operator route recomputes at scrape time (CD2)
    expect(env.METRICS_TOKEN).toBe(deriveLeaseMetricsToken(root, POLY_ID, ENV));
    // the root itself never reaches the lease, nor the bucket read
    expect(JSON.stringify(env)).not.toContain(root);
    expect(h.runtimeSecrets.reads.at(-1)?.keys).not.toContain("METRICS_TOKEN");
  });

  it("points the lane's metrics read at the RELEASING operator, not at the lane's own issuer (story.5169)", async () => {
    const h = harness();
    (h.runtime as { metricsTokenRoot?: string }).metricsTokenRoot = "r".repeat(
      40
    );
    (h.runtime as { metricsReadDomain?: string }).metricsReadDomain =
      "releasing.example";
    await stateUp(h, POLY_ID);
    await releaseApp(h, POLY_ID);
    const env = appCreates(h)[0]?.spec.services[0]?.env ?? {};
    // the lane's DOMAIN is this env's issuer; the read host is the operator that holds the root
    expect(env.DOMAIN).toBe("operator.example");
    expect(env.PROMETHEUS_QUERY_URL).toBe(
      "https://releasing.example/api/metrics/read"
    );
    expect(env.PROMETHEUS_READ_USERNAME).toBe(POLY_ID);
    expect(env.PROMETHEUS_READ_PASSWORD).toBe(env.METRICS_TOKEN);

    const noRoot = harness();
    (noRoot.runtime as { metricsReadDomain?: string }).metricsReadDomain =
      "releasing.example";
    await stateUp(noRoot, POLY_ID);
    await releaseApp(noRoot, POLY_ID);
    expect(appCreates(noRoot)[0]?.spec.services[0]?.env).not.toHaveProperty(
      "PROMETHEUS_QUERY_URL"
    );
  });

  it("starts a database-consuming node app through the DB CA trust wrapper, keeping its argv", async () => {
    const h = harness();
    await stateUp(h, POLY_ID);
    await releaseApp(h, POLY_ID);
    const svc = appCreates(h)[0]?.spec.services[0];
    expect(svc?.command?.[0]).toBe("/bin/sh");
    expect(svc?.args).toEqual(["sh", "-c", "echo app"]);
  });

  it("sends the interim provider allowlist and the catalog countries on the create", async () => {
    const h = harness();
    await stateUp(h, POLY_ID);
    await releaseApp(h, POLY_ID);
    const req = appCreates(h)[0];
    expect(req?.allowProviders).toEqual(ALLOWED);
    expect(req?.spec.placement).toEqual({
      requiredCountryCodes: ["FI", "NL", "PT", "UA"],
    });
    const step = h.log.lines.find(
      (l) =>
        l.msg === "node_deploy_step" &&
        l.fields.step === "placement_constrained"
    );
    expect(step?.fields.reason).toBe("allow=2 countries=FI,NL,PT,UA");
  });

  it("a state workload is never constrained by the app allowlist or countries", async () => {
    const h = harness();
    await stateUp(h, POLY_ID);
    const db = h.payer.createRequests.find((r) => r.spec.name === "canary-db");
    expect(db?.allowProviders).toBeUndefined();
    expect(db?.spec.placement).toBeUndefined();
    expect(db?.spec.services[0]?.env).not.toHaveProperty("COGNI_NODE_ID");
  });

  it("no catalog countries and no allowlist send neither field (byte-identical wire)", async () => {
    const h = harness({ appProviders: [] });
    h.catalog.rows.set(POLY_ID, { slug: "poly", row: { name: "poly" } });
    await stateUp(h, POLY_ID);
    await releaseApp(h, POLY_ID);
    const req = appCreates(h)[0];
    expect(req).toBeDefined();
    expect("allowProviders" in (req ?? {})).toBe(false);
    expect(req?.spec.placement).toBeUndefined();
  });

  it("the operator's own workload gets RELEASE_SHA and bindings only, no node env, no placement", async () => {
    const h = harness();
    await stateUp(h, OPERATOR_NODE_ID);
    expect(await releaseApp(h, OPERATOR_NODE_ID)).toBe("driven");
    const req = appCreates(h)[0];
    const env = req?.spec.services[0]?.env ?? {};
    expect(env.RELEASE_SHA).toBe(SHA_1);
    expect(env).not.toHaveProperty("COGNI_NODE_ID");
    expect(env).not.toHaveProperty("NODE_NAME");
    expect(req?.spec.placement).toBeUndefined();
    expect(req?.spec.services[0]?.command).toEqual(["sh", "-c", "echo app"]);
    expect(h.runtimeSecrets.reads).toHaveLength(0);
  });
});

describe("the node owns its placement countries (story.5141)", () => {
  const CATALOG_ONLY_NAME = { slug: "poly", row: { name: "poly" } };

  async function releaseWithPlacement(h: H, countries: string[]) {
    await h.store.recordRelease({
      nodeId: POLY_ID,
      env: ENV,
      workload: "canary",
      sourceSha: SHA_1,
      spec: canaryApp({
        secretKeys: DECLARED,
        expose: { http: { host: POLY_HOST } },
        placement: { requiredCountryCodes: countries },
      }),
      createdBy: "test",
    });
    return h.seq.step(h.key(POLY_ID, "canary"));
  }

  it("the release's manifest set is sent on the create when the catalog has no cell", async () => {
    const h = harness();
    h.catalog.rows.set(POLY_ID, CATALOG_ONLY_NAME);
    await stateUp(h, POLY_ID);
    expect(await releaseWithPlacement(h, ["BG", "FI", "PT"])).toBe("driven");
    expect(appCreates(h)[0]?.spec.placement).toEqual({
      requiredCountryCodes: ["BG", "FI", "PT"],
    });
    const step = h.log.lines.find(
      (l) =>
        l.msg === "node_deploy_step" &&
        l.fields.step === "placement_constrained"
    );
    expect(step?.fields.reason).toBe("allow=2 countries=BG,FI,PT");
  });

  it("a manifest set beside a catalog cell waits unpaid and names both writers", async () => {
    const h = harness(); // the fake catalog row still has required_placement_countries.production
    await stateUp(h, POLY_ID);
    expect(await releaseWithPlacement(h, ["FI"])).toBe("waiting_dependency");
    expect(appCreates(h)).toHaveLength(0);
    expect(await h.store.attemptsFor(h.key(POLY_ID, "canary"))).toHaveLength(0);
    const waiting = h.log.lines.find(
      (l) => l.msg === "node_deploy_step" && l.fields.step === "dependency"
    );
    expect(String(waiting?.fields.reason)).toContain(
      "required_placement_countries.production"
    );
  });

  it("record time refuses both sources (409) and a fleet-refused country (422); otherwise admits", () => {
    const spec = (countries?: string[]) =>
      canaryApp(
        countries ? { placement: { requiredCountryCodes: countries } } : {}
      );
    const withCell = {
      name: "poly",
      required_placement_countries: { production: ["FI"] },
    };
    expect(
      releasePlacementRefusal({
        spec: spec(["FI", "NL"]),
        catalogRow: withCell,
        env: "production",
      })
    ).toMatchObject({ status: 409, error: "placement_source_conflict" });
    // a cell for ANOTHER env is not a second writer for this one
    expect(
      releasePlacementRefusal({
        spec: spec(["FI", "NL"]),
        catalogRow: withCell,
        env: "candidate-a",
      })
    ).toBeUndefined();
    expect(
      releasePlacementRefusal({
        spec: spec(["FI", "IR"]),
        catalogRow: { name: "poly" },
        env: "production",
      })
    ).toMatchObject({
      status: 422,
      error: "placement_country_refused",
      message: expect.stringContaining("IR"),
    });
    // neither source, or the catalog alone: unchanged behavior
    for (const catalogRow of [{ name: "poly" }, withCell])
      expect(
        releasePlacementRefusal({ spec: spec(), catalogRow, env: "production" })
      ).toBeUndefined();
  });

  it("the declaration lowers the manifest set for the release env", () => {
    const d = declarationInput();
    Object.assign(d.manifest.metadata.annotations, {
      "cogni.dev/placement-countries": "FI,NL,PT",
      "cogni.dev/placement-countries-candidate-a": "BE",
    });
    expect(d.resolve("production").placement).toEqual({
      requiredCountryCodes: ["FI", "NL", "PT"],
    });
    expect(d.resolve("candidate-a").placement).toEqual({
      requiredCountryCodes: ["BE"],
    });
    expect(declarationInput().resolve("production").placement).toBeUndefined();
  });
});

describe("a half env is never deployed (NO_HALF_ENV)", () => {
  it("a missing profile key parks nothing: waiting_dependency, no attempt, no create, key NAMES only", async () => {
    const h = harness();
    await stateUp(h, POLY_ID);
    delete h.runtimeSecrets.bucket.EVM_RPC_URL;
    h.runtimeSecrets.bucket.AUTH_SECRET = "";
    expect(await releaseApp(h, POLY_ID)).toBe("waiting_dependency");
    expect(appCreates(h)).toHaveLength(0);
    expect(await h.store.attemptsFor(h.key(POLY_ID, "canary"))).toHaveLength(0);
    const waiting = h.log.lines.find(
      (l) => l.msg === "node_deploy_step" && l.fields.step === "dependency"
    );
    expect(String(waiting?.fields.reason)).toContain("EVM_RPC_URL");
    expect(String(waiting?.fields.reason)).toContain("AUTH_SECRET");
    // never a value in any log line
    expect(JSON.stringify(h.log.lines)).not.toContain("value-of-");
    // bug.5682: the wait reason is on the release, so GET /deploy/workloads can say why it is queued
    const desired = await h.store.getDesired(h.key(POLY_ID, "canary"));
    const queued = await h.store.getRelease(desired?.releaseId ?? "");
    expect(queued?.dependencyWait?.reason).toContain(
      "node runtime secrets missing_keys: required keys missing:"
    );
    expect(queued?.dependencyWait?.reason).toContain("EVM_RPC_URL");
    expect(
      buildWorkloadView({
        desired: {
          workload: "canary",
          state: "running",
          releaseId: queued?.id ?? "",
        },
        release: queued,
        attemptsNewestFirst: [],
      }).desired.waitReason
    ).toBe(queued?.dependencyWait?.reason);
    // once the keys exist the very next tick deploys, with the same release
    h.runtimeSecrets.bucket.EVM_RPC_URL = "rpc";
    h.runtimeSecrets.bucket.AUTH_SECRET = "auth";
    expect(await h.seq.step(h.key(POLY_ID, "canary"))).toBe("driven");
    expect(appCreates(h)).toHaveLength(1);
  });

  it("an unreachable secret store waits, creates nothing and burns no attempt", async () => {
    const h = harness();
    await stateUp(h, POLY_ID);
    h.runtimeSecrets.down = true;
    for (let i = 0; i < 4; i++)
      expect(await releaseApp(h, POLY_ID)).toBe("waiting_dependency");
    expect(appCreates(h)).toHaveLength(0);
    expect(await h.store.attemptsFor(h.key(POLY_ID, "canary"))).toHaveLength(0);
  });

  it("a node the image catalog does not know waits instead of deploying env-less", async () => {
    const h = harness();
    await stateUp(h, POLY_ID);
    h.catalog.rows.delete(POLY_ID);
    expect(await releaseApp(h, POLY_ID)).toBe("waiting_dependency");
    expect(appCreates(h)).toHaveLength(0);
  });

  it("a malformed catalog placement cell waits (never widens placement)", async () => {
    const h = harness();
    await stateUp(h, POLY_ID);
    h.catalog.rows.set(POLY_ID, {
      slug: "poly",
      row: { name: "poly", required_placement_countries: { production: [] } },
    });
    expect(await releaseApp(h, POLY_ID)).toBe("waiting_dependency");
    expect(appCreates(h)).toHaveLength(0);
  });
});

describe("the self-hold gate reads the node's catalog placement cell (bug.5653)", () => {
  /** blue active on provider-b, the old blue retiring on provider-r (age 0), then a release with NO manifest placement. */
  async function lane(h: H) {
    const key = h.key(POLY_ID, "canary");
    const record = (sha: string) =>
      h.store.recordRelease({
        nodeId: POLY_ID,
        env: ENV,
        workload: "canary",
        sourceSha: sha,
        spec: canaryApp({
          secretKeys: DECLARED,
          expose: { http: { host: POLY_HOST } },
        }),
        createdBy: "test",
      });
    const seed = async (
      sha: string,
      phase: "retiring" | "active",
      provider: string,
      dseq: string
    ) => {
      const { release } = await record(sha);
      const a = await h.store.insertAttempt(
        release.id,
        (n) => `seed:${release.id}:${n}`
      );
      await h.store.updateAttempt(a.id, {
        phase,
        provider,
        externalName: dseq,
      });
    };
    await seed(SHA_1, "retiring", "provider-r", "2001");
    await seed(SHA_2, "active", "provider-b", "2002");
    await record(SHA_3);
    return key;
  }

  it("holds when the catalog cell declares countries and the spec has no placement", async () => {
    const h = harness(); // the fake poly row declares required_placement_countries.production
    const key = await lane(h);
    expect(await h.seq.step(key)).toBe("waiting_old_close");
    expect(appCreates(h)).toHaveLength(0);
    expect((await h.store.attemptsFor(key)).map((a) => a.phase).sort()).toEqual(
      ["active", "retiring"]
    );
  });

  it("does not hold when the catalog declares no countries for the env", async () => {
    const h = harness();
    h.catalog.rows.set(POLY_ID, { slug: "poly", row: { name: "poly" } });
    const key = await lane(h);
    expect(await h.seq.step(key)).not.toBe("waiting_old_close");
  });
});

describe("an app may claim only its own node's host (task.5405)", () => {
  async function releaseHost(h: H, nodeId: string, host: string) {
    await h.store.recordRelease({
      nodeId,
      env: ENV,
      workload: "canary",
      sourceSha: SHA_1,
      spec: canaryApp({
        secretKeys: DECLARED,
        expose: { http: { host } },
      }),
      createdBy: "test",
    });
    return h.seq.step(h.key(nodeId, "canary"));
  }
  const attemptsOf = (h: H, nodeId: string) =>
    h.store.attemptsFor(h.key(nodeId, "canary"));

  it("poly deploys at poly.cognidao.org (its own host, allowed by the catalog regex)", async () => {
    const h = harness();
    await stateUp(h, POLY_ID);
    expect(await releaseHost(h, POLY_ID, "poly.cognidao.org")).toBe("driven");
    expect(appCreates(h)).toHaveLength(1);
  });

  it("node A cannot claim node B's host: refused with a reason BEFORE any paid create", async () => {
    const h = harness();
    await stateUp(h, POLY_ID);
    h.catalog.rows.set(TOKS_ID, {
      slug: "toks5",
      row: { name: "toks5" },
    });
    // poly asks for toks5's host: the regex admits it (toks5 is a node-deploy node), ownership does not
    await releaseHost(h, POLY_ID, "toks5.cognidao.org");
    expect(appCreates(h)).toHaveLength(0);
    const [a] = await attemptsOf(h, POLY_ID);
    expect(a?.phase === "closing" || a?.phase === "failed").toBe(true);
    expect(a?.error).toContain("edge_host_refused");
    expect(a?.error).toContain("poly");
  });

  it("operator hosts and a crossplane node's host are refused (not in the catalog-built regex)", async () => {
    for (const host of [
      "cognidao.org",
      "preview.cognidao.org",
      "test.cognidao.org",
      "beacon.cognidao.org",
    ]) {
      const h = harness();
      await stateUp(h, POLY_ID);
      await releaseHost(h, POLY_ID, host);
      expect(appCreates(h), host).toHaveLength(0);
      const [a] = await attemptsOf(h, POLY_ID);
      expect(a?.error, host).toContain("edge_host_refused");
    }
  });

  it("the operator's own canary still deploys at its canary host", async () => {
    const h = harness();
    await stateUp(h, OPERATOR_NODE_ID);
    expect(await releaseApp(h, OPERATOR_NODE_ID)).toBe("driven");
  });
});

// ---------------------------------------------------------------------------------------------------
// ALWAYS_DEFER (story.5137): a release recorded before node CI published its image
// ---------------------------------------------------------------------------------------------------

const POLY_REPO = "ghcr.io/cogni-dao/poly";
const SHA_N = "9".repeat(40);
const POLY_DIGEST = `${POLY_REPO}@sha256:${"c".repeat(64)}`;

async function recordPending(h: H, sha: string) {
  return h.store.recordRelease({
    nodeId: POLY_ID,
    env: ENV,
    workload: "canary",
    sourceSha: sha,
    spec: canaryApp({
      image: `${POLY_REPO}:sha-${sha}`,
      imagePending: true,
      bindings: [],
      secretKeys: DECLARED,
      expose: { http: { host: POLY_HOST } },
    }),
    createdBy: "test",
  });
}

describe("a pending image is pinned before any paid create (story.5137)", () => {
  it("waits as DependencyNotReady (no attempt, nothing paid) until node CI publishes, then pins the digest write-once and deploys it", async () => {
    const h = harness();
    const { release } = await recordPending(h, SHA_1);

    expect(await h.seq.step(h.key(POLY_ID, "canary"))).toBe(
      "waiting_dependency"
    );
    expect(appCreates(h)).toHaveLength(0);
    expect(await h.store.attemptsFor(h.key(POLY_ID, "canary"))).toHaveLength(0);
    expect(h.images.calls).toEqual([
      { imageRepository: POLY_REPO, sourceSha: SHA_1 },
    ]);
    const waiting = h.log.lines.find(
      (l) => l.msg === "node_deploy_step" && l.fields.step === "dependency"
    );
    expect(String(waiting?.fields.reason)).toContain("not published yet");

    // node CI publishes; the next tick pins and deploys, with the SAME release
    h.images.published.set(SHA_1, POLY_DIGEST);
    expect(await h.seq.step(h.key(POLY_ID, "canary"))).toBe("driven");
    const pinned = await h.store.getRelease(release.id);
    expect(pinned?.resolvedImage).toBe(POLY_DIGEST);
    expect(pinned?.spec.image).toBe(POLY_DIGEST);
    expect(pinned?.spec.imagePending).toBeUndefined();
    expect(appCreates(h)).toHaveLength(1);
    expect(appCreates(h)[0]?.spec.services[0]?.image).toBe(POLY_DIGEST);
  });

  it("pins ONCE: a re-tagged image never changes a pinned release, and a converged release asks the registry no more", async () => {
    const h = harness();
    const { release } = await recordPending(h, SHA_1);
    h.images.published.set(SHA_1, POLY_DIGEST);
    await h.seq.step(h.key(POLY_ID, "canary"));
    expect(h.images.calls).toHaveLength(1);

    const other = `${POLY_REPO}@sha256:${"d".repeat(64)}`;
    h.images.published.set(SHA_1, other);
    const again = await h.store.pinResolvedImage(release.id, other);
    expect(again.resolvedImage).toBe(POLY_DIGEST);
    expect(again.spec.image).toBe(POLY_DIGEST);

    expect(await h.seq.step(h.key(POLY_ID, "canary"))).toBe("converged");
    expect(h.images.calls).toHaveLength(1);
  });

  it("a registry outage waits instead of failing or paying", async () => {
    const h = harness();
    await recordPending(h, SHA_1);
    h.images.down = true;
    expect(await h.seq.step(h.key(POLY_ID, "canary"))).toBe(
      "waiting_dependency"
    );
    expect(appCreates(h)).toHaveLength(0);
    expect(await h.store.attemptsFor(h.key(POLY_ID, "canary"))).toHaveLength(0);
  });

  it("raises alert/image_not_published once it has waited past imageAlertMs, still paying nothing", async () => {
    const h = harness({ imageAlertMs: 1_800_000 });
    await recordPending(h, SHA_1);
    const alerts = () =>
      h.log.lines.filter(
        (l) =>
          l.msg === "node_deploy_alert" &&
          l.fields.outcome === "image_not_published"
      );
    await h.seq.step(h.key(POLY_ID, "canary"));
    expect(alerts()).toHaveLength(0);

    await h.clock.sleep(1_800_000);
    expect(await h.seq.step(h.key(POLY_ID, "canary"))).toBe(
      "waiting_dependency"
    );
    expect(alerts()).toHaveLength(1);
    expect(appCreates(h)).toHaveLength(0);
    // throttled: the next tick does not write a second line
    await h.seq.step(h.key(POLY_ID, "canary"));
    expect(alerts()).toHaveLength(1);
  });

  it("LATEST_RELEASE_WINS: a newer release supersedes an older one that never started, which never gets an attempt or a registry read", async () => {
    const h = harness();
    const older = await recordPending(h, SHA_1);
    // the older sha's image is never published; a newer release replaces it
    const newer = await recordPending(h, SHA_N);
    h.images.published.set(SHA_N, POLY_DIGEST);

    expect(
      (await h.store.getDesired(h.key(POLY_ID, "canary")))?.releaseId
    ).toBe(newer.release.id);
    expect(await h.seq.step(h.key(POLY_ID, "canary"))).toBe("driven");

    expect(h.images.calls).toEqual([
      { imageRepository: POLY_REPO, sourceSha: SHA_N },
    ]);
    const attempts = await h.store.attemptsFor(h.key(POLY_ID, "canary"));
    expect(attempts.map((a) => a.releaseId)).toEqual([newer.release.id]);
    expect((await h.store.getRelease(older.release.id))?.resolvedImage).toBe(
      undefined
    );
    expect(appCreates(h)[0]?.spec.services[0]?.image).toBe(POLY_DIGEST);
  });

  it("a sequencer with no image resolver configured waits on a pending release and never creates", async () => {
    const h = harness();
    const bare = new NodeDeploySequencer({
      store: h.store,
      payer: h.payer,
      edge: undefined,
      probe: new FakeProbe(h.payer, new FakeDns([]), []),
      secrets: new MemorySecrets(),
      clock: h.clock,
      log: new MemoryLog(),
      config: {
        ...DEFAULT_SEQUENCER_CONFIG,
        namespace: "cogni-production",
        environment: ENV,
      } as SequencerConfig,
    });
    await recordPending(h, SHA_1);
    expect(await bare.step(h.key(POLY_ID, "canary"))).toBe(
      "waiting_dependency"
    );
    expect(appCreates(h)).toHaveLength(0);
  });
});

const BUNDLE_REF = `ghcr.io/example/node@sha256:${"b".repeat(64)}`;
const PUBLIC_IMAGE = `ghcr.io/example/node@sha256:${"c".repeat(64)}`;
const HELPER_IMAGE = `ghcr.io/example/node-helper@sha256:${"d".repeat(64)}`;
const SERVICE_DECLARATIONS = [
  nodeServiceSpecSchema.parse({
    name: "canary",
    artifact: { name: "app" },
    port: 3000,
    visibility: "public",
    runtime_profile: "cogni-node-app-v1",
    bindings: { HELPER_URL: "helper" },
    resources: { cpu_units: 1, memory_mi: 256, storage_mi: 256 },
  }),
  nodeServiceSpecSchema.parse({
    name: "helper",
    artifact: { name: "helper" },
    port: 8181,
    visibility: "private",
    envs: ["candidate-a", "preview"],
    resources: { cpu_units: 0.25, memory_mi: 256, storage_mi: 256 },
  }),
];
function companionSpec(): NodeWorkloadSpec {
  return canaryApp({
    bindings: [],
    image: `ghcr.io/example/node:sha-${SHA_1}`,
    imagePending: true,
    serviceName: "canary",
    secretKeys: [...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS],
    env: { HELPER_URL: "http://helper:8181" },
    companions: [
      {
        name: "helper",
        image: `ghcr.io/example/node:sha-${SHA_1}`,
        imagePending: true,
        port: 8181,
        ready: "/readyz",
        cpu: 0.25,
        memoryMi: 256,
        storageMi: 256,
        env: { MODE: "synthetic" },
        secretKeys: ["HELPER_ACCESS"],
      },
    ],
    artifactPlan: {
      repository: "example/node",
      imageRepository: "ghcr.io/example/node",
      services: SERVICE_DECLARATIONS,
    },
    health: {
      version: "/version",
      ready: "/readyz",
      qualification: { path: "/api/v1/deploy/qualification", timeoutMs: 20000 },
    },
    expose: { http: { host: "poly-preview.cognidao.org" } },
  });
}
function installBundle(h: H) {
  const calls: { acceptedDigest?: string }[] = [];
  h.images.resolveArtifactBundle = async (input) => {
    calls.push(input);
    return {
      digestRef: BUNDLE_REF,
      bundle: {
        schema_version: 1,
        node_id: POLY_ID,
        source: { repository: "example/node", sha: SHA_1 },
        artifacts: [
          { name: "app", image: PUBLIC_IMAGE },
          { name: "helper", image: HELPER_IMAGE },
        ],
        services: [
          { name: "canary", artifact: "app" },
          { name: "helper", artifact: "helper" },
        ],
      },
    };
  };
  h.images.checkImageManifests = async () => true;
  h.runtimeSecrets.bucket.HELPER_ACCESS = "helper-only";
  return calls;
}
function proofResponder(
  h: H,
  change?: (body: Record<string, unknown>, mode: string) => void
) {
  const modes: string[] = [];
  h.probe.qualification = async (input) => {
    modes.push(input.mode);
    const claims = decodeJwt(input.token);
    expect(claims.iss).toBe("cogni-operator");
    expect(claims.aud).toBe("cogni-release-qualification");
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBe(60);
    const {
      iss: _iss,
      aud: _aud,
      exp: _exp,
      iat: _iat,
      jti,
      mode,
      helperBootId: _boot,
      companionBootIds,
      companionReadiness,
      ...subject
    } = claims;
    const declared = requiredFixture(
      await h.store.getRelease(String(claims.releaseId))
    );
    expect(companionReadiness).toEqual(
      Object.fromEntries(
        (declared.spec.companions ?? []).map((c) => [
          c.name,
          { port: c.port, path: c.ready },
        ])
      )
    );
    if (input.mode === "qualify") expect(companionBootIds).toBeNull();
    expect(_boot).toBe(
      input.mode === "readback" && declared.spec.companions?.length
        ? "boot-one"
        : null
    );
    const body: Record<string, unknown> = {
      ...subject,
      status: "qualified",
      helper: { service: "helper", buildSha: SHA_1, bootId: "boot-one" },
      evidenceId: "receipt-one",
      observedAt: new Date(h.clock.now()).toISOString(),
      nonce: jti,
      companions: Object.fromEntries(
        Object.entries(
          companionReadiness as Record<string, { port: number; path: string }>
        ).map(([name, ready]) => [
          name,
          {
            buildSha: SHA_1,
            bootId: `boot-${name === "helper" ? "one" : name}`,
            ready: {
              ...ready,
              status: 200,
              observedAt: new Date(h.clock.now()).toISOString(),
            },
          },
        ])
      ),
    };
    if (input.mode === "readback" && companionBootIds !== undefined)
      expect(companionBootIds).toEqual(
        Object.fromEntries(
          Object.entries(
            body.companions as Record<string, { bootId: string }>
          ).map(([n, c]) => [n, c.bootId])
        )
      );
    change?.(body, String(mode));
    return {
      status: body.status === "failed" ? 503 : 200,
      body: JSON.stringify(body),
      ms: 1,
    };
  };
  return modes;
}
async function companionRelease(h: H, spec = companionSpec()) {
  return h.store.recordRelease({
    nodeId: POLY_ID,
    env: "preview",
    workload: "canary",
    sourceSha: SHA_1,
    spec,
    createdBy: "test",
  });
}

describe("private release companions", () => {
  it("bug.5587 re-review N3: after a restart between the edge move and the readback, a failed re-qualify restores blue before green closes", async () => {
    const h = harness({ environment: "preview", publicStreak: 8 });
    installBundle(h);
    let failReadback = false;
    proofResponder(h, (body, mode) => {
      if (failReadback && mode === "readback") body.status = "failed";
    });
    const key = { ...h.key(POLY_ID, "canary"), env: "preview" };
    await companionRelease(
      h,
      canaryApp({
        bindings: [],
        expose: { http: { host: "poly-preview.cognidao.org" } },
      })
    );
    for (
      let i = 0;
      i < 20 && h.store.attempts.at(-1)?.phase !== "active";
      i++
    ) {
      await h.seq.step(key);
      h.clock.advance(DEFAULT_SEQUENCER_CONFIG.pollMs);
    }
    const blue = requiredFixture(h.store.attempts.at(-1));
    expect(blue.phase).toBe("active");
    const blueTarget = [...h.dns.records.values()][0]?.content;
    await companionRelease(h);
    await h.seq.step(key); // green proven, edge moved, 1 of 8 public reads
    const green = requiredFixture(h.store.attempts.at(-1));
    expect(green.phase).toBe("proven");
    expect([...h.dns.records.values()][0]?.content).not.toBe(blueTarget);
    // A new runner (no memory) re-qualifies; the readback qualification now fails.
    failReadback = true;
    await h.newSequencer(h.store).step(key);
    expect([...h.dns.records.values()][0]?.content).toBe(blueTarget);
    const failed = requiredFixture(
      h.store.attempts.find((a) => a.id === green.id)
    );
    expect(failed.phase).toBe("failed");
    expect(failed.error).toMatch(/^cutover_failed: /);
    expect(h.store.attempts.find((a) => a.id === blue.id)?.phase).toBe(
      "active"
    );
  });

  it.each([
    false,
    true,
  ])("bounded native verdict survives reload and observe failure; capability=%s", async (capability) => {
    const h = harness({ environment: "preview" });
    installBundle(h);
    const modes = proofResponder(h);
    const blueProvider = requiredFixture(ALLOWED[0]);
    const failedProvider = requiredFixture(ALLOWED[1]);
    h.payer.providerFor = (n) => (n === 2 ? failedProvider : blueProvider);
    const ordinary = canaryApp({
      bindings: [],
      expose: { http: { host: "poly-preview.cognidao.org" } },
    });
    await companionRelease(h, ordinary);
    const key = { ...h.key(POLY_ID, "canary"), env: "preview" };
    await h.seq.step(key);
    const blue = requiredFixture(h.store.attempts[0]);
    const edge = structuredClone([...h.dns.records.values()]);
    h.payer.onLease = (lease) => {
      lease.serveSha = "f".repeat(40);
    };
    const { release } = await companionRelease(
      h,
      capability ? companionSpec() : ordinary
    );
    await h.seq.step(key);
    // bug.5587: a failed proof spans ticks, one probe round each
    while (h.store.attempts.at(-1)?.phase === "proving") {
      h.clock.advance(DEFAULT_SEQUENCER_CONFIG.pollMs);
      await h.seq.step(key);
    }
    expect(h.store.attempts.at(-1)?.phase).toBe("failed");
    h.payer.onLease = undefined;
    // Native producer's complete bounded evidence precedes a diagnostic beyond both 2000 caps.
    const diagnostic = "rejected-provider US 1.00 not_allowlisted, ".repeat(
      100
    );
    h.payer.createFault = (_n, req) =>
      req.excludeProviders?.includes(blueProvider)
        ? new PayerError(
            "provider_rejected",
            `none passed provider screening [excluded-bidders-v1:["${blueProvider}"]] [refused: already_tried=1] [bids: ${diagnostic}, ${blueProvider} US 1.00 already_tried]`,
            false
          )
        : undefined;
    h.payer.observeThrows = true;
    await h.seq.step(key);
    h.clock.advance(DEFAULT_SEQUENCER_CONFIG.observeUnavailableMs + 1);
    await h.seq.step(key);
    const refusal = requiredFixture(h.store.attempts.at(-1));
    expect(refusal.phase).toBe("failed");
    expect(refusal.error).toContain(
      `[excluded-bidders-v1:["${blueProvider}"]]`
    );
    expect(refusal.error?.length).toBeLessThanOrEqual(2000);
    const restored = new MemoryStore(h.clock);
    for (const [id, row] of h.store.releases)
      restored.releases.set(id, structuredClone(row));
    for (const [id, row] of h.store.desired)
      restored.desired.set(id, structuredClone(row));
    restored.attempts.push(...structuredClone(h.store.attempts));
    h.payer.observeThrows = false;
    await h.newSequencer(restored).step(key);
    // BLUE_KEEPS_SERVING (bug.5582): the verdict never closes blue, with or without a capability.
    expect(restored.attempts.find((a) => a.id === blue.id)?.phase).toBe(
      "active"
    );
    expect(h.payer.byDseq(requiredFixture(blue.externalName)).state).toBe(
      "active"
    );
    expect([...h.dns.records.values()]).toEqual(edge);
    expect(modes).toEqual([]);
    expect(
      restored.attempts.filter((a) => a.releaseId === release.id)
    ).toHaveLength(3);
  });

  it("qualifies exact 512-character companion readiness observations", async () => {
    const h = harness({ environment: "preview" });
    installBundle(h);
    const modes = proofResponder(h);
    const spec = companionSpec();
    const helper = requiredFixture(spec.companions?.[0]);
    helper.ready = `/${"a".repeat(511)}`;
    await companionRelease(h, spec);
    await h.seq.step({ ...h.key(POLY_ID, "canary"), env: "preview" });
    expect(modes).toEqual(["qualify", "readback"]);
    expect(h.store.attempts[0]?.phase).toBe("active");
    expect(h.payer.createRequests).toHaveLength(1);
  });

  it("seals the complete bundle, projects union once per assembly, and qualifies before edge", async () => {
    const h = harness({ environment: "preview" });
    const calls = installBundle(h);
    const modes = proofResponder(h);
    const { release } = await companionRelease(h);
    expect(
      await h.seq.step({ ...h.key(POLY_ID, "canary"), env: "preview" })
    ).toBe("driven");
    const sealed = await h.store.getRelease(release.id);
    expect(sealed?.spec.artifactPlan?.bundleDigest).toBe(BUNDLE_REF);
    expect(sealed?.spec.image).toBe(PUBLIC_IMAGE);
    const services = appCreates(h)[0]?.spec.services;
    expect(services).toHaveLength(2);
    expect(services?.[1]?.expose).toEqual([
      { port: 8181, as: 8181, global: false },
    ]);
    expect(services?.[1]?.image).toBe(HELPER_IMAGE);
    expect(services?.[1]?.env).toMatchObject({
      HELPER_ACCESS: "helper-only",
      COGNI_REPO_SHA: SHA_1,
      MODE: "synthetic",
    });
    expect(services?.[1]?.env).not.toHaveProperty("AUTH_SECRET");
    expect(services?.[1]?.env).not.toHaveProperty("DATABASE_URL");
    expect(services?.[0]?.env).not.toHaveProperty("HELPER_ACCESS");
    expect(services?.[0]?.env?.HELPER_URL).toBe("http://helper:8181");
    expect(
      h.runtimeSecrets.reads.every(
        (r) =>
          r.keys.includes("HELPER_ACCESS") && r.keys.includes("AUTH_SECRET")
      )
    ).toBe(true);
    expect(modes).toEqual(["qualify", "readback"]);
    const attempt = h.store.attempts.find((a) => a.releaseId === release.id);
    expect(attempt?.phase).toBe("active");
    expect(
      attempt?.steps.find((s) => s.step === "qualification")?.reason
    ).toContain("boot-one");
    expect(calls).toHaveLength(1);
  });

  it.each([
    "allocation",
    "boot",
    "source",
    "nonce",
    "stale",
    "order",
    "node",
    "env",
    "service",
  ])("healthy readiness cannot move edge with %s failure", async (failure) => {
    const h = harness({ environment: "preview" });
    installBundle(h);
    // Establish blue with the existing one-container path.
    await companionRelease(
      h,
      canaryApp({
        bindings: [],
        expose: { http: { host: "poly-preview.cognidao.org" } },
      })
    );
    const key = { ...h.key(POLY_ID, "canary"), env: "preview" };
    await h.seq.step(key);
    const blue = h.store.attempts.find((a) => a.phase === "active");
    const before = [...h.dns.records.values()].map((r) => r.content);
    const modes = proofResponder(h, (body, mode) => {
      if (failure === "order") body.status = "failed";
      if (mode !== "readback") return;
      if (failure === "node") body.nodeId = TOKS_ID;
      if (failure === "env") body.env = "production";
      if (failure === "service") body.services = { canary: PUBLIC_IMAGE };
      if (failure === "allocation") body.allocation = "old-allocation";
      if (failure === "boot")
        body.helper = {
          service: "helper",
          buildSha: SHA_1,
          bootId: "restarted",
        };
      if (failure === "source") body.sourceSha = "f".repeat(40);
      if (failure === "nonce") body.nonce = "stale-nonce";
      if (failure === "stale")
        body.observedAt = new Date(h.clock.now() - 61000).toISOString();
    });
    const { release } = await companionRelease(h);
    await h.seq.step(key);
    expect(
      h.store.attempts.find((a) => a.releaseId === release.id)?.phase
    ).toBe("failed");
    expect(h.store.attempts.find((a) => a.id === blue?.id)?.phase).toBe(
      "active"
    );
    expect([...h.dns.records.values()].map((r) => r.content)).toEqual(before);
    expect(modes).toEqual(
      failure === "order" ? ["qualify"] : ["qualify", "readback"]
    );
  });

  it.each([
    ["qualify", 421, "http", "status"],
    // NODE_SEES_ITS_OWN_FAILURE (bug.5653): the app's own bounded snake_case code is kept.
    ["qualify", 503, "http", "paper_helper_unreachable"],
    ["qualify", 0, "transport", "DEPTH_ZERO_SELF_SIGNED_CERT"],
    ["readback", 503, "http", "status"],
    ["readback", 200, "validate", "evidence_json"],
    // A plain Error thrown during readback (store, jose, schema, dependency): bounded, never its text.
    ["readback", -1, "internal", "unexpected"],
  ] as const)("a %s answer %s fails green with one bounded diagnostic and keeps blue (bug.5568)", async (failMode, status, stage, code) => {
    const h = harness({ environment: "preview" });
    installBundle(h);
    await companionRelease(
      h,
      canaryApp({
        bindings: [],
        expose: { http: { host: "poly-preview.cognidao.org" } },
      })
    );
    const key = { ...h.key(POLY_ID, "canary"), env: "preview" };
    await h.seq.step(key);
    const blue = h.store.attempts.find((a) => a.phase === "active");
    const before = [...h.dns.records.values()].map((r) => r.content);
    proofResponder(h);
    const responder = h.probe.qualification;
    const sent: { ingressHost: string; token: string }[] = [];
    h.probe.qualification = async (input) => {
      sent.push(input);
      const ok = await responder?.(input);
      if (!ok) throw new Error("missing probe");
      if (input.mode !== failMode) return ok;
      if (status === -1)
        throw new Error(`raw secret-body Bearer ${input.token}`);
      if (status === 0)
        return {
          status,
          body: "",
          ms: 7,
          error: "DEPTH_ZERO_SELF_SIGNED_CERT",
        };
      return {
        status,
        body:
          status === 200
            ? "<html>secret-body</html>"
            : code === "status"
              ? "secret-body"
              : JSON.stringify({ error: code }),
        ms: 7,
      };
    };
    const { release } = await companionRelease(h);
    await h.seq.step(key);
    const green = h.store.attempts.find((a) => a.releaseId === release.id);
    expect(green?.phase).toBe("failed");
    expect(h.store.attempts.find((a) => a.id === blue?.id)?.phase).toBe(
      "active"
    );
    expect([...h.dns.records.values()].map((r) => r.content)).toEqual(before);
    // ONE_AUTHORITY: the green attempt's observed static ingress, never the canonical node host.
    const ingress = green?.endpoints
      .map((e) => e.replace(/^https?:\/\//, "").replace(/\/.*$/, ""))
      .find((e) => e !== "poly-preview.cognidao.org");
    expect(ingress).toBeTruthy();
    expect(sent.every((s) => s.ingressHost === ingress)).toBe(true);
    expect(sent.some((s) => "hostHeader" in s)).toBe(false);
    const diagnostics = h.log.lines.filter(
      (l) => l.fields.step === "qualification_diagnostic"
    );
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.fields).toMatchObject({
      mode: failMode,
      stage,
      code,
      attemptId: green?.id,
      allocation: green?.externalName,
      ingress,
      host: ingress,
      ...(status > 0 ? { httpStatus: status } : {}),
      ...(status >= 0 ? { qualificationMs: 7 } : {}),
    });
    expect(
      green?.steps.find((s) => s.step === "qualification_diagnostic")?.reason
    ).toContain(`${failMode} qualification ${stage} ${code}`);
    // The stored failure reason is the bounded message only.
    expect(green?.error).toBe(
      `${failMode === "qualify" ? "qualification_failed" : "cutover_failed"}: qualification ${stage} ${code}${status > 0 ? ` http=${status}` : ""}`
    );
    const recorded = JSON.stringify([h.log.lines, h.store.attempts]);
    expect(recorded).not.toContain("secret-body");
    for (const s of sent) expect(recorded).not.toContain(s.token);
  });

  it("missing publication stays pending; invalid coverage parks before any paid create", async () => {
    const h = harness({ environment: "preview" });
    installBundle(h);
    const valid = h.images.resolveArtifactBundle;
    h.images.resolveArtifactBundle = async () => null;
    await companionRelease(h);
    const key = { ...h.key(POLY_ID, "canary"), env: "preview" };
    expect(await h.seq.step(key)).toBe("waiting_dependency");
    expect(h.store.attempts).toHaveLength(0);
    expect(h.payer.createRequests).toHaveLength(0);
    h.images.resolveArtifactBundle = async (input) => {
      const publication = await valid?.(input);
      return publication
        ? {
            ...publication,
            bundle: { ...(publication.bundle as object), services: [] },
          }
        : null;
    };
    expect(await h.seq.step(key)).toBe("parked");
    expect(h.store.attempts).toHaveLength(0);
    expect(h.log.lines).toContainEqual(
      expect.objectContaining({
        msg: "node_deploy_alert",
        fields: expect.objectContaining({ reason: "artifact_bundle_invalid" }),
      })
    );
    expect(h.payer.createRequests).toHaveLength(0);
  });

  it("later environments reuse the accepted bundle by digest and prune the helper", async () => {
    const h = harness({ environment: "preview" });
    const calls = installBundle(h);
    proofResponder(h);
    await companionRelease(h);
    await h.seq.step({ ...h.key(POLY_ID, "canary"), env: "preview" });
    const first = h.store.attempts[0];
    expect(first?.phase).toBe("active");
    const { companions: _helpers, ...unpruned } = companionSpec();
    const spec = {
      ...unpruned,
      env: {},
      expose: { http: { host: POLY_HOST } },
    };
    const { release } = await h.store.recordRelease({
      nodeId: POLY_ID,
      env: "production",
      workload: "canary",
      sourceSha: SHA_1,
      spec,
      createdBy: "test",
    });
    // Same store, another environment's normal sequencer. Proof response is explicitly not_declared.
    const original = h.probe.qualification;
    h.probe.qualification = async (input) => {
      const res = await original?.(input);
      if (!res) throw new Error("missing probe");
      const b = JSON.parse(res.body);
      b.status = "not_declared";
      b.helper = null;
      b.companions = {};
      delete b.evidenceId;
      return { ...res, body: JSON.stringify(b) };
    };
    const seq = new NodeDeploySequencer({
      store: h.store,
      payer: h.payer,
      edge: new EdgeRouter(
        h.dns,
        WORKLOAD_ZONE,
        edgeHostRegexFor(["poly"], WORKLOAD_ZONE)
      ),
      probe: h.probe,
      secrets: new MemorySecrets(),
      runtime: {
        catalog: h.catalog,
        secrets: h.runtimeSecrets,
        operatorDomain: "operator.example",
      },
      images: h.images,
      clock: h.clock,
      log: h.log,
      config: {
        ...DEFAULT_SEQUENCER_CONFIG,
        environment: "production",
        namespace: "prod",
      },
    });
    await seq.step(h.key(POLY_ID, "canary"));
    expect(calls[1]?.acceptedDigest).toBe(BUNDLE_REF);
    expect(
      (await h.store.getRelease(release.id))?.spec.artifactPlan?.bundleDigest
    ).toBe(BUNDLE_REF);
    expect(appCreates(h).at(-1)?.spec.services).toHaveLength(1);
  });
});

/** A node secrets catalog of `source: human` entries; `workloads` names the repo-spec services that receive each key. */
function catalogText(
  entries: readonly { name: string; workloads: string[] }[]
) {
  return `secrets:\n${entries
    .map(
      (e) => `  - name: ${e.name}
    tier: A2
    source: human
    workloads: [${e.workloads.join(", ")}]
    required: true
    category: Node
    description: Node-owned key.
    steps: []
`
    )
    .join("")}`;
}

function declarationInput() {
  /** The node catalog: the helper receives HELPER_ACCESS. A test may replace it (bug.5254). */
  let catalog: { name: string; workloads: string[] }[] = [
    { name: "HELPER_ACCESS", workloads: ["helper"] },
  ];
  const spec = buildTestRepoSpec({
    node_id: POLY_ID,
    deployment: { services: SERVICE_DECLARATIONS },
  });
  const manifest = {
    apiVersion: "score.dev/v1b1",
    metadata: {
      name: "canary",
      annotations: {
        "cogni.dev/exclusive": "false",
        "cogni.dev/qualification-path": "/api/v1/deploy/qualification",
        "cogni.dev/qualification-timeout-ms": "20000",
      },
    },
    containers: {
      helper: {
        image: ".",
        resources: { requests: { cpu: "250m", memory: "256Mi" } },
        readinessProbe: { httpGet: { path: "/readyz", port: 8181 } },
      },
      app: {
        image: ".",
        resources: { requests: { cpu: "1", memory: "256Mi" } },
        readinessProbe: { httpGet: { path: "/readyz", port: 3000 } },
      },
    },
    service: { ports: { web: { port: 80, targetPort: 3000 } } },
    resources: {
      web: { type: "route", params: { host: POLY_HOST, path: "/", port: 80 } },
    },
  };
  return {
    spec,
    manifest,
    get catalog() {
      return catalog;
    },
    set catalog(entries) {
      catalog = entries;
    },
    resolve: (environment = "preview") =>
      resolveWorkloadDeclaration({
        workloadZone: WORKLOAD_ZONE,
        nodeSlug: "poly",
        catalogSlugs: ["poly"],
        repoSpecText: stringify(spec),
        secretsCatalogText: catalogText(catalog),
        manifests: [
          { path: ".cogni/workloads/canary.yaml", text: stringify(manifest) },
        ],
        nodeId: POLY_ID,
        env: environment,
        workload: "canary",
        pendingImage: `ghcr.io/example/node:sha-${SHA_1}`,
        sourceRepository: "example/node",
      }),
  };
}

describe("same-source Score/declaration bridge", () => {
  it.each([
    "preview",
    "production",
  ])("admits only representable companion readiness before recording in %s", async (env) => {
    const d = declarationInput();
    const h = harness({ environment: env });
    const path = `/${"a".repeat(511)}`;
    d.manifest.containers.helper.readinessProbe.httpGet.path = path;
    const valid = d.resolve(env);
    if (env === "preview") expect(valid.companions?.[0]?.ready).toBe(path);
    else expect(valid.companions).toBeUndefined();
    d.manifest.containers.helper.readinessProbe.httpGet.path += "a";
    const record = async () =>
      h.store.recordRelease({
        nodeId: POLY_ID,
        env,
        workload: "canary",
        sourceSha: SHA_1,
        spec: d.resolve(env),
        createdBy: "test",
      });
    await expect(record()).rejects.toThrow(DeclarationError);
    expect(h.store.releases.size).toBe(0);
    expect(h.store.attempts).toHaveLength(0);
    expect(h.payer.createRequests).toHaveLength(0);
  });

  it("matches public app alias independently of order and cascades the declared environment gate", () => {
    const d = declarationInput();
    const preview = d.resolve();
    const prod = d.resolve("production");
    expect(preview.serviceName).toBe("canary");
    expect(preview.env.HELPER_URL).toBe("http://helper:8181");
    expect(preview.companions?.[0]?.secretKeys).toEqual(["HELPER_ACCESS"]);
    expect(preview.companions?.[0]?.secretKeys).not.toContain("AUTH_SECRET");
    expect(prod.companions).toBeUndefined();
    expect(prod.env).not.toHaveProperty("HELPER_URL");
    expect(prod.artifactPlan?.services).toHaveLength(2);
  });
  it.each([
    "port",
    "undeclared",
    "profile",
    "auth-secret",
    "db-secret",
    "app-profile",
  ])("refuses %s even when production excludes the helper", (failure) => {
    const d = declarationInput();
    const helper = d.spec.deployment?.services[1];
    if (!helper) throw new Error("fixture");
    if (failure === "port") helper.port = 8182;
    if (failure === "undeclared") helper.name = "other-helper";
    if (failure === "profile") helper.runtime_profile = "cogni-node-app-v1";
    if (failure === "auth-secret")
      d.catalog = [{ name: "AUTH_SECRET", workloads: ["helper"] }];
    if (failure === "db-secret")
      d.catalog = [{ name: "DOLTGRES_URL", workloads: ["helper"] }];
    if (failure === "app-profile")
      d.catalog = [{ name: "BILLING_INGEST_TOKEN", workloads: ["helper"] }];
    expect(() => d.resolve("production")).toThrow(DeclarationError);
  });
  it.each([
    ["preview", "catalog"],
    ["production", "catalog"],
    ["preview", "profile"],
    ["production", "profile"],
  ])("refuses public binding/secret conflicts in %s from %s", (env, authority) => {
    const d = declarationInput();
    const app = requiredFixture(requiredFixture(d.spec.deployment).services[0]);
    if (authority === "catalog")
      d.catalog = [{ name: "HELPER_URL", workloads: ["canary"] }];
    else app.bindings = { AUTH_SECRET: "helper" };
    expect(() => d.resolve(env)).toThrow(
      expect.objectContaining({
        code: "workload_manifest_refused",
        message:
          "sibling binding must target a different private service without conflicting env",
      })
    );
  });
  it.each([
    "preview",
    "production",
  ])("refuses injected binding destinations before recording in %s", async (env) => {
    for (const consumer of ["public", "private"] as const) {
      const keys =
        consumer === "public"
          ? [
              "PORT",
              "DEPLOY_ENVIRONMENT",
              "COGNI_REPO_SHA",
              "RELEASE_SHA",
              "LITELLM_BASE_URL",
              "LITELLM_MASTER_KEY",
              "DATABASE_MIGRATION_URL",
              "LOKI_PUSH_SOURCE",
            ]
          : ["HOST", "PORT", "DEPLOY_ENVIRONMENT", "COGNI_REPO_SHA"];
      for (const key of keys) {
        const d = declarationInput();
        const services = requiredFixture(d.spec.deployment).services;
        if (consumer === "private") {
          services.push(
            nodeServiceSpecSchema.parse({
              name: "helper-b",
              artifact: { name: "helper-b" },
              port: 8282,
              visibility: "private",
              envs: ["preview"],
              resources: { cpu_units: 0.25, memory_mi: 256, storage_mi: 256 },
            })
          );
          Object.assign(d.manifest.containers, {
            "helper-b": {
              ...d.manifest.containers.helper,
              readinessProbe: { httpGet: { path: "/readyz", port: 8282 } },
            },
          });
        }
        requiredFixture(services[consumer === "public" ? 0 : 1]).bindings = {
          [key]: consumer === "public" ? "helper" : "helper-b",
        };
        const h = harness({ environment: env });
        await expect(
          (async () =>
            h.store.recordRelease({
              nodeId: POLY_ID,
              env,
              workload: "canary",
              sourceSha: SHA_1,
              // Resolve the entire declaration before the existing store/payer boundary.
              spec: d.resolve(env),
              createdBy: "test",
            }))()
        ).rejects.toThrow(DeclarationError);
        expect(h.store.releases.size, `${consumer}.${key}`).toBe(0);
        expect(h.payer.createRequests, `${consumer}.${key}`).toHaveLength(0);
      }
    }
  });

  it("preserves allowed sibling URLs through app and private runtime payer assembly", () => {
    const d = declarationInput();
    const services = requiredFixture(d.spec.deployment).services;
    services.push(
      nodeServiceSpecSchema.parse({
        name: "helper-b",
        artifact: { name: "helper-b" },
        port: 8282,
        visibility: "private",
        envs: ["preview"],
        resources: { cpu_units: 0.25, memory_mi: 256, storage_mi: 256 },
      })
    );
    Object.assign(d.manifest.containers, {
      "helper-b": {
        ...d.manifest.containers.helper,
        readinessProbe: { httpGet: { path: "/readyz", port: 8282 } },
      },
    });
    // LITELLM_BASE_URL is app-owned, but a private worker has no substrate injection.
    requiredFixture(services[1]).bindings = { LITELLM_BASE_URL: "helper-b" };
    const w = d.resolve();
    const bucket = {
      ...PROFILE_BUCKET,
      DATABASE_MIGRATION_URL: "migration-dsn",
      HELPER_ACCESS: "helper-only",
    };
    const payerSpec = toPayerSpec(
      w,
      nodeAppEnv({
        env: "preview",
        slug: "poly",
        nodeId: POLY_ID,
        sourceSha: SHA_1,
        operatorDomain: "operator.example",
        publicHost: "poly-preview.cognidao.org",
        port: w.port,
        substrateHost: SUBSTRATE,
        secretKeys: w.secretKeys,
        secrets: bucket,
      }),
      {
        nodeApp: true,
        companionEnvs: Object.fromEntries(
          (w.companions ?? []).map((c) => [
            c.name,
            workerEnv({
              env: "preview",
              sourceSha: SHA_1,
              port: c.port,
              secretKeys: c.secretKeys ?? [],
              secrets: bucket,
            }),
          ])
        ),
      }
    );
    expect(payerSpec.services[0]?.env?.HELPER_URL).toBe("http://helper:8181");
    expect(payerSpec.services[0]?.env?.LITELLM_BASE_URL).toBe(
      `http://${SUBSTRATE}:4000`
    );
    expect(
      payerSpec.services.find((c) => c.name === "helper")?.env?.LITELLM_BASE_URL
    ).toBe("http://helper-b:8282");
  });
  it("concurrent environments cannot seal different bundles for the same source", async () => {
    const h = harness();
    installBundle(h);
    const a = await companionRelease(h);
    const b = await h.store.recordRelease({ ...a.release, env: "candidate-a" });
    const publication = await h.images.resolveArtifactBundle?.({
      imageRepository: "ghcr.io/example/node",
      sourceSha: SHA_1,
    });
    if (!publication) throw new Error("publication fixture");
    const selectedA = selectReleaseBundle(a.release, publication);
    const selectedB = selectReleaseBundle(b.release, {
      ...publication,
      digestRef: `ghcr.io/example/node@sha256:${"e".repeat(64)}`,
    });
    const result = await Promise.all([
      h.store.pinResolvedBundle(a.release.id, selectedA),
      h.store.pinResolvedBundle(b.release.id, selectedB),
    ]);
    expect(result.filter(Boolean)).toHaveLength(1);
    expect(await h.store.acceptedBundle(b.release)).toBe(BUNDLE_REF);
    expect(
      (await h.store.getRelease(b.release.id))?.resolvedImage
    ).toBeUndefined();
  });
});

describe("durable qualification receipts", () => {
  it("resumes a saved qualification with readback only after losing the proven-phase write", async () => {
    const h = harness({ environment: "preview" });
    installBundle(h);
    const modes = proofResponder(h);
    await companionRelease(h);
    const key = { ...h.key(POLY_ID, "canary"), env: "preview" };
    const update = h.store.updateAttempt.bind(h.store);
    let loseWrite = true;
    h.store.updateAttempt = async (id, patch) => {
      if (patch.phase === "proven" && loseWrite) {
        loseWrite = false;
        throw new Error("lost phase write");
      }
      return update(id, patch);
    };
    await expect(h.seq.step(key)).rejects.toThrow("lost phase write");
    expect(h.dns.records.size).toBe(0);
    await h.seq.step(key);
    expect(h.store.attempts[0]?.phase).toBe("active");
    expect(modes).toEqual(["qualify", "readback", "readback"]);
    expect(appCreates(h)).toHaveLength(1);
  });
  it("a reservation write failure refuses dispatch and edge movement", async () => {
    const h = harness({ environment: "preview" });
    installBundle(h);
    const modes = proofResponder(h);
    await companionRelease(h);
    const append = h.store.appendAttemptStep.bind(h.store);
    h.store.appendAttemptStep = async (id, step) => {
      if (step.step === "qualification_started")
        throw new Error("receipt store unavailable");
      return append(id, step);
    };
    await h.seq.step({ ...h.key(POLY_ID, "canary"), env: "preview" });
    expect(modes).toEqual([]);
    expect(h.dns.records.size).toBe(0);
    expect(h.store.attempts[0]?.phase).toBe("failed");
  });
});

it("reads back the complete winning seal after a lost transaction response", async () => {
  const h = harness({ environment: "preview" });
  const calls = installBundle(h);
  proofResponder(h);
  const pin = h.store.pinResolvedBundle.bind(h.store);
  h.store.pinResolvedBundle = async (id, spec) => {
    await pin(id, spec);
    throw new Error("lost COMMIT reply");
  };
  const { release } = await companionRelease(h);
  await h.seq.step({ ...h.key(POLY_ID, "canary"), env: "preview" });
  expect(h.store.attempts[0]?.phase).toBe("active");
  expect(
    (await h.store.getRelease(release.id))?.spec.artifactPlan?.bundleDigest
  ).toBe(BUNDLE_REF);
  expect(calls).toHaveLength(1);
  expect(appCreates(h)).toHaveLength(1);
});

function requiredFixture<T>(value: T | undefined | null): T {
  if (value === undefined || value === null)
    throw new Error("missing test fixture");
  return value;
}

describe("review repair digest and companion gates", () => {
  it.each(
    ["new", "accepted", "sealed"].flatMap((state) =>
      ["missing", "mismatched"].map((header) => [state, header])
    )
  )("refuses %s set with %s selected digest header without allocating attempts", async (state, header) => {
    const h = harness({ environment: "preview" });
    const calls = installBundle(h);
    const { release } = await companionRelease(h);
    const publication = requiredFixture(
      await h.images.resolveArtifactBundle?.({
        imageRepository: "ghcr.io/example/node",
        sourceSha: SHA_1,
      })
    );
    if (state === "sealed")
      await h.store.pinResolvedBundle(
        release.id,
        selectReleaseBundle(release, publication)
      );
    if (state === "accepted") {
      const other = await h.store.recordRelease({
        ...release,
        env: "candidate-a",
      });
      await h.store.pinResolvedBundle(
        other.release.id,
        selectReleaseBundle(other.release, publication)
      );
    }
    const before = await h.store.getRelease(release.id);
    const checks: string[][] = [];
    h.images.checkImageManifests = async (images) => {
      checks.push([...images]);
      throw new BuiltImageRegistryError(
        `${header} selected Docker-Content-Digest`,
        true
      );
    };
    calls.length = 0;
    const key = { ...h.key(POLY_ID, "canary"), env: "preview" };
    expect(await h.seq.step(key)).toBe("parked");
    expect(await h.seq.step(key)).toBe("parked");
    expect(checks).toContainEqual([PUBLIC_IMAGE, HELPER_IMAGE]);
    expect(h.store.attempts).toHaveLength(0);
    expect(h.payer.createRequests).toHaveLength(0);
    const refused = requiredFixture(await h.store.getRelease(release.id));
    expect(refused.spec).toEqual(before?.spec);
    expect(refused.resolvedImage).toEqual(before?.resolvedImage);
    expect(refused.admissionRefusal).toEqual({
      reason: `artifact_bundle_invalid: ${header} selected Docker-Content-Digest`,
      at: new Date(h.clock.now()).toISOString(),
    });
    const desired = requiredFixture(await h.store.getDesired(key));
    const deployState = await readNodeDeployWorkloads(h.store, POLY_ID, [
      "preview",
      "candidate-a",
    ]);
    expect(
      DeployWorkloadsReadSchema.parse(deployState[0]).workloads[0]?.desired
    ).toMatchObject({
      releaseState: "parked",
      parkedReason: refused.admissionRefusal?.reason,
      admissionRefusedAt: refused.admissionRefusal?.at,
    });
    expect(
      (await readNodeDeployWorkloads(h.store, TOKS_ID, ["preview"]))[0]
        ?.workloads
    ).toEqual([]);
    expect(
      buildWorkloadView({ desired, release: refused, attemptsNewestFirst: [] })
        .desired
    ).toMatchObject({
      releaseState: "parked",
      parkedReason: refused.admissionRefusal?.reason,
    });
    expect(
      buildReleaseDetail({ desired, release: refused, attemptsNewestFirst: [] })
        .release
    ).toMatchObject({
      releaseState: "parked",
      parkedReason: refused.admissionRefusal?.reason,
    });
    // A new runner reads copied rows, with no old sequencer caches. Native persistence is CI-owned.
    const restored = new MemoryStore(h.clock);
    restored.releases.set(refused.id, structuredClone(refused));
    restored.desired.set(
      `${key.nodeId}/${key.env}/${key.workload}`,
      structuredClone(desired)
    );
    const restarted = h.newSequencer(restored);
    // The valid publication remains available and its selected manifests have been repaired.
    h.images.checkImageManifests = async () => {
      checks.push([]);
      return true;
    };
    expect(await restarted.step(key)).toBe("parked");
    await restarted.tick();
    expect(checks).toHaveLength(1);
    expect(restored.attempts).toHaveLength(0);
    expect(h.payer.createRequests).toHaveLength(0);
    expect((await h.store.getDesired(key))?.releaseId).toBe(release.id);
    expect(h.log.lines).toContainEqual(
      expect.objectContaining({
        msg: "node_deploy_alert",
        fields: expect.objectContaining({
          releaseId: release.id,
          attempt: undefined,
          outcome: "release_parked",
          reason: "artifact_bundle_invalid",
        }),
      })
    );
    if (state === "accepted") expect(calls[0]?.acceptedDigest).toBe(BUNDLE_REF);
    if (state === "sealed") expect(calls).toHaveLength(0);
  });

  it.each([
    "ambiguous",
    "created",
    "proving",
    "proven",
  ] as const)("recovers a refused %s snapshot without qualification or activation", async (phase) => {
    const h = harness({ environment: "preview" });
    installBundle(h);
    // Direct persisted snapshots prove the fence, not a real occurrence or a concurrent writer.
    // The actual resumed admission writer is exercised below.
    await companionRelease(
      h,
      canaryApp({
        bindings: [],
        expose: { http: { host: "poly-preview.cognidao.org" } },
      })
    );
    const key = { ...h.key(POLY_ID, "canary"), env: "preview" };
    await h.seq.step(key);
    const blue = requiredFixture(h.store.attempts[0]);
    const edge = structuredClone([...h.dns.records.values()]);
    const edgeWrites = [...h.dns.ops];
    const modes = proofResponder(h);
    const { release } = await companionRelease(h);
    h.payer.loseResponseOn = () => true;
    h.payer.observeThrows = true;
    await h.seq.step(key);
    const prior = requiredFixture(
      h.store.attempts.find((a) => a.releaseId === release.id)
    );
    const green = requiredFixture(
      h.payer.leases.find((l) => l.cogniKey === prior.cogniKey)
    );
    expect(prior.error).toContain("ambiguous");
    if (phase !== "ambiguous")
      await h.store.updateAttempt(prior.id, {
        phase,
        externalName: green.dseq,
        endpoints: green.endpoints,
        provider: green.provider,
      });
    const verdict = {
      reason: "artifact_bundle_invalid: selected digest mismatch",
      at: new Date(h.clock.now()).toISOString(),
    };
    await h.store.refuseAdmission(release.id, verdict);
    // A fresh sequencer over copied rows owns the same effect; publication repair grants nothing.
    const restored = new MemoryStore(h.clock);
    for (const [id, row] of h.store.releases)
      restored.releases.set(id, structuredClone(row));
    for (const [id, row] of h.store.desired)
      restored.desired.set(id, structuredClone(row));
    restored.attempts.push(...structuredClone(h.store.attempts));
    const restarted = h.newSequencer(restored);
    h.payer.failDelete = true;
    await restarted.step(key);
    const desired = requiredFixture(await restored.getDesired(key));
    const refused = requiredFixture(await restored.getRelease(release.id));
    const recovering = await readNodeDeployWorkloads(restored, POLY_ID, [
      "preview",
    ]);
    expect(
      DeployWorkloadsReadSchema.parse(recovering[0]).workloads[0]?.desired
    ).toMatchObject({
      releaseState: "deploying",
      admissionRefusal: verdict,
      admissionRefusedAt: verdict.at,
    });
    expect(
      buildReleaseDetail({
        desired,
        release: refused,
        attemptsNewestFirst: await restored.attemptsFor(key),
      }).release
    ).toMatchObject({ releaseState: "deploying", admissionRefusal: verdict });
    h.payer.observeThrows = false;
    let checked = false;
    h.images.checkImageManifests = async () => {
      checked = true;
      return true;
    };
    // An unconfirmed close stays owned, with no proof/edge mutation; retry confirms closure.
    await restarted.step(key);
    expect(restored.attempts.find((a) => a.id === prior.id)?.phase).toBe(
      "closing"
    );
    expect(green.state).toBe("active");
    h.payer.failDelete = false;
    h.clock.advance(DEFAULT_SEQUENCER_CONFIG.closeConfirmMs); // bug.5587: the close is re-sent once per window
    await restarted.step(key);
    const recovered = requiredFixture(
      restored.attempts.find((a) => a.id === prior.id)
    );
    expect(recovered).toMatchObject({
      id: prior.id,
      cogniKey: prior.cogniKey,
      externalName: green.dseq,
      phase: "failed",
    });
    expect(recovered.steps).toContainEqual(
      expect.objectContaining({ step: "new_closed", outcome: "ok" })
    );
    expect(green.state).toBe("closed");
    expect(h.payer.createRequests).toHaveLength(2);
    expect(h.payer.observeCalls).toBeGreaterThan(0);
    expect(modes).toEqual([]);
    expect(checked).toBe(false);
    expect([...h.dns.records.values()]).toEqual(edge);
    expect(h.dns.ops).toEqual(edgeWrites);
    expect(restored.attempts.find((a) => a.id === blue.id)?.phase).toBe(
      "active"
    );
    expect(h.payer.byDseq(requiredFixture(blue.externalName)).state).toBe(
      "active"
    );
    expect(await h.newSequencer(restored).step(key)).toBe("parked");
    expect((await restored.getRelease(release.id))?.admissionRefusal).toEqual(
      verdict
    );
    // Only a new explicit release can qualify. Use the original store after copying final rows.
    h.store.attempts.splice(
      0,
      h.store.attempts.length,
      ...structuredClone(restored.attempts)
    );
    h.payer.loseResponseOn = undefined;
    await companionRelease(h);
    await h.newSequencer().step(key);
    expect(modes).toEqual(["qualify", "readback"]);
    expect(h.payer.createRequests).toHaveLength(3);
  });

  it.each([
    "missing",
    "unavailable",
  ] as const)("adopts an unmarked paid create before %s artifact admission, without new proof or payment", async (failure) => {
    const h = harness({ environment: "preview" });
    installBundle(h);
    const modes = proofResponder(h);
    const { release } = await companionRelease(h);
    const publication = requiredFixture(
      await h.images.resolveArtifactBundle?.({
        imageRepository: "ghcr.io/example/node",
        sourceSha: SHA_1,
      })
    );
    const sealed = requiredFixture(
      await h.store.pinResolvedBundle(
        release.id,
        selectReleaseBundle(release, publication)
      )
    );
    const planned = await h.store.insertAttempt(
      release.id,
      () => `paid-before-bind-${failure}`
    );
    const paid = await h.payer.create({
      cogniKey: planned.cogniKey,
      environment: "preview",
      identity: {
        nodeId: POLY_ID,
        compositeUid: `nd-${release.id}`,
        compositeGeneration: planned.attempt,
      },
      spec: toPayerSpec(sealed.spec, { RELEASE_SHA: SHA_1 }),
    });
    expect(planned.error).toBeUndefined();
    h.images.checkImageManifests = async () => {
      if (failure === "unavailable")
        throw new BuiltImageRegistryError("registry unavailable");
      return false;
    };
    const key = { ...h.key(POLY_ID, "canary"), env: "preview" };
    const observes = h.payer.observeCalls;
    // A fresh process cannot settle an old unmarked call during its in-flight grace.
    await h.newSequencer().step(key);
    expect(h.payer.observeCalls).toBe(observes);
    h.clock.advance(DEFAULT_SEQUENCER_CONFIG.inflightGraceMs);
    await h.newSequencer().step(key);
    await h.newSequencer().step(key);
    expect(h.payer.observeCalls).toBeGreaterThan(observes);
    expect(h.store.attempts).toHaveLength(1);
    expect(h.store.attempts[0]).toMatchObject({
      id: planned.id,
      cogniKey: planned.cogniKey,
      externalName: paid.externalName,
      phase: "created",
    });
    expect(h.payer.createRequests).toHaveLength(1);
    expect(h.payer.byDseq(paid.externalName).state).toBe("active");
    expect(modes).toEqual([]);
    expect(h.dns.records.size).toBe(0);
    expect(
      (await h.store.getRelease(release.id))?.admissionRefusal
    ).toBeUndefined();
    // The real invalid-publication writer must still revoke activation and confirm cleanup.
    h.images.checkImageManifests = async () => {
      throw new BuiltImageRegistryError("digest mismatch", true);
    };
    await h.newSequencer().step(key);
    expect(h.store.attempts[0]?.phase).toBe("failed");
    expect(h.payer.byDseq(paid.externalName).state).toBe("closed");
    expect(h.payer.createRequests).toHaveLength(1);
    expect(await h.newSequencer().step(key)).toBe("parked");
    expect(modes).toEqual([]);
    expect(h.dns.records.size).toBe(0);
  });

  it("the actual admission writer retains an unbound paid effect until cleanup recovers", async () => {
    const h = harness({ environment: "preview" });
    installBundle(h);
    const modes = proofResponder(h);
    const { release } = await companionRelease(h);
    const publication = requiredFixture(
      await h.images.resolveArtifactBundle?.({
        imageRepository: "ghcr.io/example/node",
        sourceSha: SHA_1,
      })
    );
    const sealed = requiredFixture(
      await h.store.pinResolvedBundle(
        release.id,
        selectReleaseBundle(release, publication)
      )
    );
    const planned = await h.store.insertAttempt(
      release.id,
      () => "runner-loss-before-bind"
    );
    // Model runner loss between payer completion and bindLease, before any ambiguity/error write.
    // The next step below uses the production refusal call, not a direct test refusal write.
    const paid = await h.payer.create({
      cogniKey: planned.cogniKey,
      environment: "preview",
      identity: {
        nodeId: POLY_ID,
        compositeUid: `nd-${release.id}`,
        compositeGeneration: planned.attempt,
      },
      spec: toPayerSpec(sealed.spec, { RELEASE_SHA: SHA_1 }),
    });
    h.images.checkImageManifests = async () => {
      throw new BuiltImageRegistryError("selected digest mismatch", true);
    };
    h.payer.observeThrows = true;
    h.clock.advance(DEFAULT_SEQUENCER_CONFIG.inflightGraceMs);
    const key = { ...h.key(POLY_ID, "canary"), env: "preview" };
    await h.seq.step(key);
    const refused = requiredFixture(await h.store.getRelease(release.id));
    expect(refused.admissionRefusal?.reason).toContain(
      "selected digest mismatch"
    );
    expect(h.store.attempts[0]).toMatchObject({
      id: planned.id,
      phase: "planned",
      externalName: undefined,
    });
    h.images.checkImageManifests = async () => true;
    h.payer.observeThrows = false;
    // The restart fence re-stamps an unmarked planned row (`ambiguous: network@now`): a paused native
    // create gets a full grace window from the restart before any observation (#3029).
    h.clock.advance(DEFAULT_SEQUENCER_CONFIG.inflightGraceMs);
    await h.newSequencer().step(key);
    expect(h.store.attempts[0]).toMatchObject({
      id: planned.id,
      cogniKey: planned.cogniKey,
      externalName: paid.externalName,
      phase: "failed",
    });
    expect(h.payer.byDseq(paid.externalName).state).toBe("closed");
    expect(h.payer.createRequests).toHaveLength(1);
    expect(modes).toEqual([]);
    expect(h.dns.records.size).toBe(0);
    expect(await h.newSequencer().step(key)).toBe("parked");
  });

  it("retains a refused state snapshot and adopts its original paid effect without activation", async () => {
    const h = harness();
    const { release } = await h.store.recordRelease({
      nodeId: OPERATOR_NODE_ID,
      env: ENV,
      workload: "canary-db",
      sourceSha: SHA_1,
      spec: canaryDb(),
      createdBy: "test",
    });
    const planned = await h.store.insertAttempt(
      release.id,
      () => "retained-refusal-snapshot"
    );
    const paid = await h.payer.create({
      cogniKey: planned.cogniKey,
      environment: ENV,
      identity: {
        nodeId: OPERATOR_NODE_ID,
        compositeUid: `nd-${release.id}`,
        compositeGeneration: planned.attempt,
      },
      spec: toPayerSpec(release.spec, {}),
    });
    await h.store.refuseAdmission(release.id, {
      reason: "artifact_bundle_invalid: defensive state snapshot",
      at: new Date(h.clock.now()).toISOString(),
    });
    const key = h.key(OPERATOR_NODE_ID, "canary-db");
    h.clock.advance(DEFAULT_SEQUENCER_CONFIG.inflightGraceMs);
    await h.newSequencer().step(key);
    // The restart fence re-stamps an unmarked planned row (`ambiguous: network@now`): a paused native
    // create gets a full grace window from the restart before any observation (#3029).
    h.clock.advance(DEFAULT_SEQUENCER_CONFIG.inflightGraceMs);
    await h.newSequencer().step(key);
    expect(h.store.attempts[0]).toMatchObject({
      id: planned.id,
      externalName: paid.externalName,
      phase: "created",
    });
    expect(h.payer.byDseq(paid.externalName).state).toBe("active");
    expect(h.payer.createRequests).toHaveLength(1);
    expect(h.events.some((e) => e.startsWith("payer.delete:"))).toBe(false);
    expect(h.dns.records.size).toBe(0);
  });

  it.each([
    "new",
    "accepted",
    "sealed",
  ])("missing helper digest stays pending for %s set", async (state) => {
    const h = harness({ environment: "preview" });
    const calls = installBundle(h);
    const { release } = await companionRelease(h);
    const publication = await h.images.resolveArtifactBundle?.({
      imageRepository: "ghcr.io/example/node",
      sourceSha: SHA_1,
    });
    if (!publication) throw new Error("fixture");
    if (state === "sealed")
      await h.store.pinResolvedBundle(
        release.id,
        selectReleaseBundle(release, publication)
      );
    if (state === "accepted") {
      const other = await h.store.recordRelease({
        ...release,
        env: "candidate-a",
      });
      await h.store.pinResolvedBundle(
        other.release.id,
        selectReleaseBundle(other.release, publication)
      );
    }
    const checks: readonly string[][] = [];
    h.images.checkImageManifests = async (images) => {
      (checks as string[][]).push([...images]);
      return false;
    };
    calls.length = 0;
    expect(
      await h.seq.step({ ...h.key(POLY_ID, "canary"), env: "preview" })
    ).toBe("waiting_dependency");
    expect(checks).toContainEqual([PUBLIC_IMAGE, HELPER_IMAGE]);
    expect(h.store.attempts).toHaveLength(0);
    expect(h.payer.createRequests).toHaveLength(0);
    if (state === "accepted") expect(calls[0]?.acceptedDigest).toBe(BUNDLE_REF);
    if (state === "sealed") expect(calls).toHaveLength(0);
  });

  it("a planned attempt resumed after runner loss cannot create an unavailable accepted image", async () => {
    const h = harness({ environment: "preview" });
    installBundle(h);
    const { release } = await companionRelease(h);
    const publication = requiredFixture(
      await h.images.resolveArtifactBundle?.({
        imageRepository: "ghcr.io/example/node",
        sourceSha: SHA_1,
      })
    );
    await h.store.pinResolvedBundle(
      release.id,
      selectReleaseBundle(release, publication)
    );
    const planned = await h.store.insertAttempt(
      release.id,
      () => "resume-manifest-gate"
    );
    h.images.checkImageManifests = async () => false;
    h.clock.advance(DEFAULT_SEQUENCER_CONFIG.inflightGraceMs);
    const observes = h.payer.observeCalls;
    await h.seq.step({ ...h.key(POLY_ID, "canary"), env: "preview" });
    // The restart fence re-stamps an unmarked planned row (`ambiguous: network@now`): a paused native
    // create gets a full grace window from the restart before any observation (#3029).
    expect(h.payer.observeCalls - observes).toBe(0);
    h.clock.advance(DEFAULT_SEQUENCER_CONFIG.inflightGraceMs);
    await h
      .newSequencer()
      .step({ ...h.key(POLY_ID, "canary"), env: "preview" });
    // Native observation (and the orphan guard's confirming observe) precede any decision; an absent
    // effect settles the original key without a create, and the unavailable image admits no new one.
    expect(h.payer.createRequests).toHaveLength(0);
    expect(h.store.attempts).toHaveLength(1);
    expect(h.store.attempts[0]?.id).toBe(planned.id);
    expect(h.store.attempts[0]?.phase).toBe("failed");
    expect(h.payer.observeCalls - observes).toBe(2);
    expect(h.store.attempts[0]?.error).toBe(
      "ambiguous create resolved to nothing; next ordinal"
    );
  });

  it.each([
    "missing-B",
    "extra",
    "revision-B",
    "restart-B",
    "stale-ready",
    "failed-ready",
    "wrong-path",
    "wrong-port",
    "declared-failure",
    "pass",
  ])("handles %s while A proof passes and preserves blue", async (failure) => {
    const h = harness({ environment: "preview" });
    installBundle(h);
    await companionRelease(
      h,
      canaryApp({
        bindings: [],
        expose: { http: { host: "poly-preview.cognidao.org" } },
      })
    );
    const key = { ...h.key(POLY_ID, "canary"), env: "preview" };
    await h.seq.step(key);
    const blue = h.store.attempts[0];
    const edge = [...h.dns.records.values()].map((r) => r.content);
    const spec = companionSpec();
    const b = {
      ...requiredFixture(spec.companions?.[0]),
      name: "helper-b",
      port: 8282,
      ready:
        failure === "declared-failure"
          ? "/deliberately-failing"
          : "/declared-ready",
    };
    spec.companions = [...requiredFixture(spec.companions), b];
    requiredFixture(spec.artifactPlan).services = [
      ...requiredFixture(spec.artifactPlan).services,
      nodeServiceSpecSchema.parse({
        name: "helper-b",
        resources: { cpu_units: 0.25, memory_mi: 256, storage_mi: 256 },
        artifact: { name: "helper-b" },
        port: 8282,
        visibility: "private",
      }),
    ];
    const resolve = requiredFixture(h.images.resolveArtifactBundle);
    h.images.resolveArtifactBundle = async (input) => {
      const pub = await resolve(input);
      if (!pub) return null;
      const bundle = pub.bundle as {
        artifacts: unknown[];
        services: unknown[];
      };
      return {
        ...pub,
        bundle: {
          ...bundle,
          artifacts: [
            ...bundle.artifacts,
            {
              name: "helper-b",
              image: `ghcr.io/example/node-helper-b@sha256:${"e".repeat(64)}`,
            },
          ],
          services: [
            ...bundle.services,
            { name: "helper-b", artifact: "helper-b" },
          ],
        },
      };
    };
    proofResponder(h, (body, mode) => {
      const cs = body.companions as Record<
        string,
        {
          buildSha: string;
          bootId: string;
          ready: {
            port: number;
            path: string;
            status: number;
            observedAt: string;
          };
        }
      >;
      if (!cs["helper-b"])
        cs["helper-b"] = {
          buildSha: SHA_1,
          bootId: "boot-helper-b",
          ready: {
            port: 8282,
            path: "/declared-ready",
            status: 200,
            observedAt: new Date(h.clock.now()).toISOString(),
          },
        };
      if (
        failure === "declared-failure" &&
        requiredFixture(cs["helper-b"]).ready.path === "/deliberately-failing"
      )
        body.status = "failed";
      if (mode !== "readback") return;
      if (failure === "missing-B") delete cs["helper-b"];
      else if (failure === "extra")
        cs.extra = { ...requiredFixture(cs.helper) };
      else if (failure === "revision-B")
        requiredFixture(cs["helper-b"]).buildSha = "f".repeat(40);
      else if (failure === "restart-B")
        requiredFixture(cs["helper-b"]).bootId = "restarted-b";
      else if (failure === "stale-ready")
        requiredFixture(cs["helper-b"]).ready.observedAt = new Date(
          h.clock.now() - 61000
        ).toISOString();
      else if (failure === "failed-ready")
        requiredFixture(cs["helper-b"]).ready.status = 503;
      else if (failure === "wrong-path")
        requiredFixture(cs["helper-b"]).ready.path = "/healthy-but-undeclared";
      else if (failure === "wrong-port")
        requiredFixture(cs["helper-b"]).ready.port = 8181;
    });
    const { release } = await companionRelease(h, spec);
    await h.seq.step(key);
    expect(
      h.store.attempts.find((a) => a.releaseId === release.id)?.phase
    ).toBe(failure === "pass" ? "active" : "failed");
    if (failure !== "pass") {
      expect(h.store.attempts.find((a) => a.id === blue?.id)?.phase).toBe(
        "active"
      );
      expect([...h.dns.records.values()].map((r) => r.content)).toEqual(edge);
    }
  });

  it.each([
    "preview",
    "production",
  ])("validates private binding authority before pruning in %s", (env) => {
    const d = declarationInput();
    requiredFixture(d.spec.deployment).services.push(
      nodeServiceSpecSchema.parse({
        name: "helper-b",
        resources: { cpu_units: 0.25, memory_mi: 256, storage_mi: 256 },
        artifact: { name: "helper-b" },
        port: 8282,
        visibility: "private",
        envs: ["preview"],
      })
    );
    Object.assign(d.manifest.containers, {
      "helper-b": {
        ...d.manifest.containers.helper,
        readinessProbe: { httpGet: { path: "/readyz", port: 8282 } },
      },
    });
    requiredFixture(requiredFixture(d.spec.deployment).services[1]).bindings = {
      BACKEND_URL: "helper-b",
    };
    Object.assign(d.manifest.containers.app, {
      variables: { BACKEND_URL: "public-value" },
    });
    expect(
      d.resolve().companions?.find((c) => c.name === "helper")?.env.BACKEND_URL
    ).toBe("http://helper-b:8282");
    Object.assign(d.manifest.containers.helper, {
      variables: { BACKEND_URL: "conflict" },
    });
    expect(() => d.resolve(env)).toThrow(DeclarationError);
    Object.assign(d.manifest.containers.helper, { variables: {} });
    d.catalog = [{ name: "BACKEND_URL", workloads: ["helper"] }];
    expect(() => d.resolve(env)).toThrow(DeclarationError);
  });
});

describe("accepted bundle image identity", () => {
  it("refuses a node-built foreign repository but keeps explicit upstream digest semantics", async () => {
    const h = harness({ environment: "preview" });
    installBundle(h);
    const { release } = await companionRelease(h);
    const publication = await requiredFixture(h.images.resolveArtifactBundle)({
      imageRepository: "ghcr.io/example/node",
      sourceSha: SHA_1,
    });
    if (!publication) throw new Error("fixture");
    const foreign = `registry.example/upstream@sha256:${"e".repeat(64)}`;
    const bundle = publication.bundle as {
      artifacts: { name: string; image: string }[];
    };
    const changed = {
      ...publication,
      bundle: {
        ...bundle,
        artifacts: bundle.artifacts.map((a) =>
          a.name === "helper" ? { ...a, image: foreign } : a
        ),
      },
    };
    expect(() => selectReleaseBundle(release, changed)).toThrow(
      "repository mismatch"
    );
    const { imagePending: _pending, ...explicit } = requiredFixture(
      release.spec.companions?.[0]
    );
    const pinned = {
      ...release,
      spec: { ...release.spec, companions: [{ ...explicit, image: foreign }] },
    };
    expect(
      selectReleaseBundle(pinned, publication).artifactPlan?.selectedImages
        ?.helper
    ).toBe(foreign);
  });
});

describe("bundle selection prunes to this release's own services (bug.5666)", () => {
  const SANDBOX_IMAGE = `ghcr.io/example/node-sandbox@sha256:${"f".repeat(64)}`;
  const sandboxService = nodeServiceSpecSchema.parse({
    name: "sandbox",
    artifact: { name: "sandbox" },
    port: 8080,
    visibility: "private",
    resources: { cpu_units: 0.25, memory_mi: 256, storage_mi: 256 },
  });
  /** The release spec of the app workload when the repo-spec also lists a separate `sandbox` worker. */
  const withSandbox = () => {
    const base = companionSpec();
    return {
      ...base,
      artifactPlan: {
        ...requiredFixture(base.artifactPlan),
        services: [...SERVICE_DECLARATIONS, sandboxService],
      },
    };
  };
  const publication = async (h: H, withSandboxArtifact = true) => {
    installBundle(h);
    const published = await requiredFixture(h.images.resolveArtifactBundle)({
      imageRepository: "ghcr.io/example/node",
      sourceSha: SHA_1,
    });
    if (!published) throw new Error("fixture");
    const bundle = published.bundle as {
      artifacts: object[];
      services: object[];
    };
    return withSandboxArtifact
      ? {
          ...published,
          bundle: {
            ...bundle,
            artifacts: [
              ...bundle.artifacts,
              { name: "sandbox", image: SANDBOX_IMAGE },
            ],
            services: [
              ...bundle.services,
              { name: "sandbox", artifact: "sandbox" },
            ],
          },
        }
      : published;
  };

  it("selects only the app workload's services when the bundle also carries a separate worker", async () => {
    const h = harness({ environment: "preview" });
    const { release } = await companionRelease(h, withSandbox());
    const selected = selectReleaseBundle(release, await publication(h));
    expect(selected.artifactPlan?.selectedImages).toEqual({
      canary: PUBLIC_IMAGE,
      helper: HELPER_IMAGE,
    });
    // The whole frozen service list stays on the release; the worker is not part of this lease.
    expect(selected.artifactPlan?.services.map((s) => s.name)).toEqual([
      "canary",
      "helper",
      "sandbox",
    ]);
    expect(selected.companions?.map((c) => c.name)).toEqual(["helper"]);
    expect(selected.artifactPlan?.bundleDigest).toBe(BUNDLE_REF);
  });

  it("selects the public app alone in production, where the helper is gated out", async () => {
    const h = harness({ environment: "production" });
    const { companions: _gated, ...prod } = withSandbox();
    const { release } = await companionRelease(h, prod);
    const selected = selectReleaseBundle(
      { ...release, env: "production" },
      await publication(h)
    );
    expect(selected.artifactPlan?.selectedImages).toEqual({
      canary: PUBLIC_IMAGE,
    });
  });

  it("still validates the whole bundle: a missing worker artifact refuses the app release", async () => {
    const h = harness({ environment: "preview" });
    const { release } = await companionRelease(h, withSandbox());
    const bare = await publication(h, false);
    expect(() => selectReleaseBundle(release, bare)).toThrow(
      "Service coverage mismatch"
    );
  });

  it("refuses a release that names a companion the bundle does not carry", async () => {
    const h = harness({ environment: "preview" });
    const spec = withSandbox();
    const helper = requiredFixture(spec.companions?.[0]);
    const { release } = await companionRelease(h, {
      ...spec,
      companions: [helper, { ...helper, name: "ghost" }],
    });
    const published = await publication(h);
    expect(() => selectReleaseBundle(release, published)).toThrow(
      "selected service coverage mismatch"
    );
  });
});

describe("green migrates itself before it serves (task.5408)", () => {
  it.each([
    "bucket",
    "dedicated",
  ])("a declared companion release migrates the %s database only in its public app", async (database) => {
    const h = harness({ environment: "preview" });
    installBundle(h);
    const modes = proofResponder(h);
    const d = declarationInput();
    const manifest = {
      ...d.manifest,
      containers: {
        ...d.manifest.containers,
        app: {
          ...d.manifest.containers.app,
          ...(database === "dedicated"
            ? {
                variables: {
                  // biome-ignore lint/suspicious/noTemplateCurlyInString: Score resource reference resolved by the compiler.
                  DATABASE_URL: "${resources.db.url}",
                },
              }
            : {}),
        },
      },
      resources: {
        ...d.manifest.resources,
        ...(database === "dedicated"
          ? {
              db: {
                type: "postgres",
                class: "dedicated",
                id: "canary-db",
              },
            }
          : {}),
      },
    };
    const spec = resolveWorkloadDeclaration({
      workloadZone: WORKLOAD_ZONE,
      nodeSlug: "poly",
      catalogSlugs: ["poly"],
      repoSpecText: stringify(d.spec),
      secretsCatalogText: catalogText(d.catalog),
      manifests: [
        { path: ".cogni/workloads/canary.yaml", text: stringify(manifest) },
      ],
      nodeId: POLY_ID,
      env: "preview",
      workload: "canary",
      pendingImage: `ghcr.io/example/node:sha-${SHA_1}`,
      sourceRepository: "example/node",
    });
    if (database === "dedicated") {
      await h.store.recordRelease({
        nodeId: POLY_ID,
        env: "preview",
        workload: "canary-db",
        sourceSha: SHA_1,
        spec: canaryDb(),
        createdBy: "test",
      });
      expect(
        await h.seq.step({
          nodeId: POLY_ID,
          env: "preview",
          workload: "canary-db",
        })
      ).toBe("driven");
      // A dedicated binding must work without the unrelated shared migration credential.
      delete h.runtimeSecrets.bucket.DATABASE_MIGRATION_URL;
    }
    h.runtimeSecrets.reads.length = 0;
    const { release } = await companionRelease(h, spec);
    expect(
      await h.seq.step({ ...h.key(POLY_ID, "canary"), env: "preview" })
    ).toBe("driven");
    const services = requiredFixture(appCreates(h)[0]).spec.services;
    const app = requiredFixture(services.find((s) => s.name === "canary"));
    const helper = requiredFixture(services.find((s) => s.name === "helper"));
    const expectedMigration =
      database === "dedicated"
        ? "postgres://postgres:pw-1-s3cr3t%2Fwith%2Bchars@provider-1.example:31001/postgres?sslmode=require"
        : "value-of-DATABASE_MIGRATION_URL";
    expect(app.env?.DATABASE_MIGRATION_URL).toBe(expectedMigration);
    expect(app.env?.DATABASE_URL).toBe(
      database === "dedicated" ? expectedMigration : "value-of-DATABASE_URL"
    );
    expect(app.env?.AUTH_SECRET).toBe("value-of-AUTH_SECRET");
    expect(app.env?.HELPER_URL).toBe("http://helper:8181");
    expect(app.env).not.toHaveProperty("HELPER_ACCESS");
    expect(String(app.command?.[2])).toContain(
      "node /app/app/migrate.mjs /app/app/migrations"
    );
    expect(String(app.command?.[2])).toContain("unset DATABASE_MIGRATION_URL");
    expect(helper.env).toEqual({
      HOST: "0.0.0.0",
      PORT: "8181",
      DEPLOY_ENVIRONMENT: "preview",
      COGNI_REPO_SHA: SHA_1,
      HELPER_ACCESS: "helper-only",
    });
    expect(helper.command).toBeUndefined();
    expect(helper).not.toHaveProperty("volumes");
    expect(helper.expose).toEqual([{ port: 8181, as: 8181, global: false }]);
    for (const read of h.runtimeSecrets.reads) {
      expect(read.keys).toContain("AUTH_SECRET");
      expect(read.keys).toContain("HELPER_ACCESS");
      expect(read.keys.includes("DATABASE_MIGRATION_URL")).toBe(
        database === "bucket"
      );
      expect(read.keys.includes("DATABASE_URL")).toBe(database === "bucket");
    }
    expect(modes).toEqual(["qualify", "readback"]);
    expect(
      (await h.store.getRelease(release.id))?.spec.artifactPlan?.selectedImages
    ).toEqual({ canary: PUBLIC_IMAGE, helper: HELPER_IMAGE });
    expect(
      h.store.attempts.find((a) => a.releaseId === release.id)?.phase
    ).toBe("active");
  });

  it("a node app with no bound DATABASE_URL gets its migration DSN and a start command that migrates, then execs the app", async () => {
    const h = harness();
    await recordPending(h, SHA_1);
    h.images.published.set(SHA_1, POLY_DIGEST);
    expect(await h.seq.step(h.key(POLY_ID, "canary"))).toBe("driven");
    expect(h.runtimeSecrets.reads.at(-1)?.keys).toContain(
      "DATABASE_MIGRATION_URL"
    );
    const svc = appCreates(h)[0]?.spec.services[0];
    expect(svc?.env?.DATABASE_MIGRATION_URL).toBe(
      "value-of-DATABASE_MIGRATION_URL"
    );
    const script = String(svc?.command?.[2]);
    const migrate = script.indexOf(
      "node /app/app/migrate.mjs /app/app/migrations"
    );
    const doltgres = script.indexOf("node /app/app/migrate-doltgres.mjs");
    const unset = script.indexOf("unset DATABASE_MIGRATION_URL");
    const exec = script.indexOf('exec "$@"');
    expect(migrate).toBeGreaterThan(0);
    expect(doltgres).toBeGreaterThan(migrate);
    expect(unset).toBeGreaterThan(doltgres);
    expect(exec).toBeGreaterThan(unset);
  });

  it("a missing migration DSN waits as a dependency: nothing is created (NO_HALF_ENV)", async () => {
    const h = harness();
    delete h.runtimeSecrets.bucket.DATABASE_MIGRATION_URL;
    await recordPending(h, SHA_1);
    h.images.published.set(SHA_1, POLY_DIGEST);
    expect(await h.seq.step(h.key(POLY_ID, "canary"))).toBe(
      "waiting_dependency"
    );
    expect(appCreates(h)).toHaveLength(0);
  });

  it("a node app whose DATABASE_URL is bound to its own state lease migrates THAT database (OWN_STATE_MIGRATES_ITSELF)", async () => {
    const h = harness();
    await stateUp(h, POLY_ID);
    await releaseApp(h, POLY_ID);
    const svc = appCreates(h)[0]?.spec.services[0];
    // The migration DSN is the binding's own DSN, never the shared bucket's.
    expect(svc?.env?.DATABASE_MIGRATION_URL).toBe(svc?.env?.DATABASE_URL);
    expect(svc?.env?.DATABASE_MIGRATION_URL).not.toBe(
      h.runtimeSecrets.bucket.DATABASE_MIGRATION_URL
    );
    expect(String(svc?.command?.[2])).toContain("migrate.mjs");
  });
});

describe("terminal release admission", () => {
  it("keeps invalid bundle intent refused after replacement but admits a new release", async () => {
    const h = harness({ environment: "preview" });
    installBundle(h);
    const valid = requiredFixture(h.images.resolveArtifactBundle);
    const { release } = await companionRelease(h);
    const key = { ...h.key(POLY_ID, "canary"), env: "preview" };
    h.images.resolveArtifactBundle = async (input) => {
      const publication = requiredFixture(await valid(input));
      return {
        ...publication,
        bundle: { ...(publication.bundle as object), services: [] },
      };
    };
    expect(await h.seq.step(key)).toBe("parked");
    const refused = requiredFixture(await h.store.getRelease(release.id));
    expect(refused.admissionRefusal?.reason).toContain(
      "bundle identity or service coverage refused"
    );
    h.images.resolveArtifactBundle = valid;
    expect(await h.newSequencer().step(key)).toBe("parked");
    expect(h.store.attempts).toHaveLength(0);
    expect(h.payer.createRequests).toHaveLength(0);
    proofResponder(h);
    const replacement = await companionRelease(h);
    expect(await h.newSequencer().step(key)).toBe("driven");
    expect(h.store.attempts[0]?.releaseId).toBe(replacement.release.id);
    expect(h.store.attempts[0]?.phase).toBe("active");
    expect((await h.store.getRelease(release.id))?.admissionRefusal).toEqual(
      refused.admissionRefusal
    );
  });

  it.each([
    "absent",
    "unreadable",
  ])("leaves %s publication pending and admits it when available", async (kind) => {
    const h = harness({ environment: "preview" });
    installBundle(h);
    const valid = requiredFixture(h.images.resolveArtifactBundle);
    const { release } = await companionRelease(h);
    const key = { ...h.key(POLY_ID, "canary"), env: "preview" };
    h.images.resolveArtifactBundle = async () => {
      if (kind === "unreadable")
        throw new BuiltImageRegistryError("registry unavailable");
      return null;
    };
    expect(await h.seq.step(key)).toBe("waiting_dependency");
    expect(
      (await h.store.getRelease(release.id))?.admissionRefusal
    ).toBeUndefined();
    expect(h.store.attempts).toHaveLength(0);
    expect(h.payer.createRequests).toHaveLength(0);
    h.images.resolveArtifactBundle = valid;
    proofResponder(h);
    expect(await h.newSequencer().step(key)).toBe("driven");
    expect(h.store.attempts[0]?.phase).toBe("active");
  });
});

it.each([
  "lost-ack",
  "unwritten",
])("requires durable refusal readback after %s", async (failure) => {
  const h = harness({ environment: "preview" });
  installBundle(h);
  const { release } = await companionRelease(h);
  const refuse = h.store.refuseAdmission.bind(h.store);
  h.store.refuseAdmission = async (id, verdict) => {
    if (failure === "lost-ack") await refuse(id, verdict);
    throw new Error("store response lost");
  };
  h.images.checkImageManifests = async () => {
    throw new BuiltImageRegistryError("invalid manifest digest", true);
  };
  const key = { ...h.key(POLY_ID, "canary"), env: "preview" };
  if (failure === "lost-ack") {
    expect(await h.seq.step(key)).toBe("parked");
    expect(
      (await h.store.getRelease(release.id))?.admissionRefusal?.reason
    ).toContain("invalid manifest digest");
  } else {
    await expect(h.seq.step(key)).rejects.toThrow(
      "admission refusal outcome unknown"
    );
  }
  expect(h.store.attempts).toHaveLength(0);
  expect(h.payer.createRequests).toHaveLength(0);
});

describe("exclusive handover through nodeAppRuntime and companions (task.5519)", () => {
  it("injects COGNI_EXCLUSIVE_* into main container only (companions isolated) and passes pre-attempt resolveEnv + qualifyWithin", async () => {
    const h = harness({ environment: "preview" });
    installBundle(h);
    proofResponder(h);
    const key = { ...h.key(POLY_ID, "canary"), env: "preview" };
    await companionRelease(h, { ...companionSpec(), exclusive: true });
    await h.seq.step(key);

    const appReq = h.payer.createRequests[0];
    expect(appReq?.spec.services[0]?.env).toMatchObject({
      COGNI_EXCLUSIVE_MODE: "true",
      COGNI_EXCLUSIVE_EPOCH: "1",
    });
    const companionEnv = appReq?.spec.services[1]?.env ?? {};
    expect(companionEnv.COGNI_EXCLUSIVE_MODE).toBeUndefined();
    expect(companionEnv.COGNI_EXCLUSIVE_EPOCH).toBeUndefined();
    expect(h.store.attempts[0]?.phase).toBe("active");
    expect(h.store.attempts[0]?.exclusiveEpoch).toBe(1);

    // Separate exclusive worker gets COGNI_EXCLUSIVE_* via workerEnv (ignoring forged bucket values) and keeps databaseBinding: "none".
    h.runtimeSecrets.bucket.TRADER_SECRET = "trader-secret";
    h.runtimeSecrets.bucket.COGNI_EXCLUSIVE_EPOCH = "999";
    h.runtimeSecrets.bucket.COGNI_EXCLUSIVE_MODE = "false";
    const workerKey = { ...h.key(POLY_ID, "trader"), env: "preview" };
    await h.store.recordRelease({
      ...workerKey,
      sourceSha: SHA_1,
      spec: canaryApp({
        name: "trader",
        runtimeProfile: "worker",
        bindings: [],
        secretKeys: [
          "TRADER_SECRET",
          "COGNI_EXCLUSIVE_EPOCH",
          "COGNI_EXCLUSIVE_MODE",
        ],
        exclusive: true,
        expose: { http: { host: "poly-trader-preview.cognidao.org" } },
      }),
      createdBy: "test",
    });
    await h.seq.step(workerKey);
    const workerReq = h.payer.createRequests.at(-1);
    expect(workerReq?.spec.databaseBinding).toBe("none");
    expect(workerReq?.spec.services[0]?.env).toMatchObject({
      TRADER_SECRET: "trader-secret",
      COGNI_EXCLUSIVE_MODE: "true",
      COGNI_EXCLUSIVE_EPOCH: "1",
    });
  });
});

describe("workload identity env on create (task.5539)", () => {
  const ROOT = "w".repeat(64);
  const KEYS = [
    "COGNI_WORKLOAD_TOKEN",
    "COGNI_ATTEMPT_ID",
    "COGNI_SELECTION_URL",
  ] as const;
  type Rt = { workloadIdentityRoot?: string; selectionDomain?: string };

  async function releaseOpted(h: H, selection: boolean) {
    await stateUp(h, POLY_ID);
    await h.store.recordRelease({
      nodeId: POLY_ID,
      env: ENV,
      workload: "canary",
      sourceSha: SHA_1,
      spec: canaryApp({
        secretKeys: DECLARED,
        ...(selection ? { selection: true } : {}),
        expose: { http: { host: POLY_HOST } },
      }),
      createdBy: "test",
    });
    return h.seq.step(h.key(POLY_ID, "canary"));
  }

  it("gives an opted-in attempt its token, id and the issuing operator's URL; the root never reaches the lease", async () => {
    const h = harness();
    (h.runtime as Rt).workloadIdentityRoot = ROOT;
    (h.runtime as Rt).selectionDomain = "releasing.example";
    await releaseOpted(h, true);
    const env = appCreates(h)[0]?.spec.services[0]?.env ?? {};
    const attempt = (await h.store.attemptsFor(h.key(POLY_ID, "canary")))[0];
    expect(env.COGNI_ATTEMPT_ID).toBe(attempt?.id);
    expect(env.COGNI_WORKLOAD_TOKEN).toBe(
      mintWorkloadToken(ROOT, {
        nodeId: POLY_ID,
        env: ENV,
        workload: "canary",
        attemptId: attempt?.id ?? "",
      })
    );
    // the lane's DOMAIN is this env's issuer; the selection read host is the operator that holds the root
    expect(env.DOMAIN).toBe("operator.example");
    expect(env.COGNI_SELECTION_URL).toBe(
      "https://releasing.example/api/v1/deploy/workloads/selection"
    );
    expect(JSON.stringify(env)).not.toContain(ROOT);
  });

  it("gives an app that did not opt in none of the keys, root or not", async () => {
    const h = harness();
    (h.runtime as Rt).workloadIdentityRoot = ROOT;
    (h.runtime as Rt).selectionDomain = "releasing.example";
    await releaseOpted(h, false);
    const env = appCreates(h)[0]?.spec.services[0]?.env ?? {};
    for (const key of KEYS) expect(env).not.toHaveProperty(key);
  });

  it("waits unpaid with no create when an opted-in app has no root (fail closed), and never falls back to METRICS_TOKEN", async () => {
    const h = harness();
    (h.runtime as { metricsTokenRoot?: string }).metricsTokenRoot = "m".repeat(
      40
    );
    (h.runtime as Rt).selectionDomain = "releasing.example";
    await releaseOpted(h, true);
    expect(appCreates(h)).toHaveLength(0);
    const desired = await h.store.getDesired(h.key(POLY_ID, "canary"));
    const row = desired && (await h.store.getRelease(desired.releaseId));
    expect(row?.dependencyWait?.reason).toContain("selection_root_missing");
  });
});

describe("multi-host aliases in sequencer (task.5555)", () => {
  const PRIMARY = "poly.cognidao.org";
  const ALIAS = "poly-us.cognidao.org";
  const polySpec = (
    aliasHosts?: string[],
    extra: Partial<NodeWorkloadSpec> = {}
  ): NodeWorkloadSpec => ({
    name: "poly",
    kind: "app",
    image: `ghcr.io/cogni-dao/poly@${DIGEST}`,
    port: 3000,
    expose: {
      http: {
        host: PRIMARY,
        ...(aliasHosts ? { aliasHosts } : {}),
      },
    },
    cpu: 0.5,
    memoryMi: 512,
    storageMi: 512,
    env: {},
    bindings: [],
    exclusive: false,
    health: { version: "/version", ready: "/readyz" },
    secretKeys: DECLARED,
    ...extra,
  });

  function polyHarness(
    cfg: Partial<SequencerConfig> = {},
    slugs = ["poly", "toks5"]
  ) {
    const h = harness(
      { publicStreak: 1, hostNotRoutedMs: 60_000, ...cfg },
      WORKLOAD_ZONE,
      slugs
    );
    h.catalog.rows.set(POLY_ID, {
      slug: "poly",
      row: {
        name: "poly",
        source_repo: "https://github.com/cogni-dao/poly",
        required_placement_countries: { production: ["FI", "NL", "PT", "UA"] },
      },
    });
    return h;
  }

  async function runSteps(
    h: ReturnType<typeof polyHarness>,
    k: WorkloadKey,
    max = 30
  ) {
    for (let i = 0; i < max; i++) {
      await h.seq.step(k);
      const a = (await h.store.attemptsFor(k))[0];
      if (a && ["active", "failed"].includes(a.phase)) return a;
      h.clock.advance(5_000);
    }
    return (await h.store.attemptsFor(k))[0];
  }

  it("proves, moves, and reads back both primary and alias hosts on one lease", async () => {
    const h = polyHarness();
    const k = h.key(POLY_ID, "poly");
    const checked: string[] = [];
    const origFind = h.dns.findByName.bind(h.dns);
    h.dns.findByName = async (name) => {
      checked.push(name);
      return origFind(name);
    };
    const probed: string[] = [];
    const origHostRouted = h.probe.hostRouted.bind(h.probe);
    h.probe.hostRouted = async (ingress, host, p) => {
      probed.push(`${host}:${p}`);
      return origHostRouted(ingress, host, p);
    };
    await h.store.recordRelease({
      ...k,
      sourceSha: SHA_1,
      spec: polySpec([ALIAS]),
      createdBy: "user:test",
    });
    const active = await runSteps(h, k);
    expect(active?.phase).toBe("active");
    expect(h.payer.createRequests[0]?.spec.services[0]?.expose).toEqual([
      { port: 3000, as: 80, global: true, hosts: [PRIMARY, ALIAS] },
    ]);
    expect(checked).toEqual(expect.arrayContaining([PRIMARY, ALIAS]));
    expect(probed).toEqual(
      expect.arrayContaining([
        `${PRIMARY}:/version`,
        `${ALIAS}:/version`,
        `${PRIMARY}:/readyz`,
        `${ALIAS}:/readyz`,
      ])
    );
    const moved = h.log.lines.filter(
      (l) => l.msg === "node_deploy_step" && l.fields.step === "edge_moved"
    );
    expect(moved.map((m) => m.fields.host)).toEqual([PRIMARY, ALIAS]);
    expect(moved.every((m) => m.fields.record && m.fields.target)).toBe(true);
    const readback = h.log.lines.find(
      (l) => l.msg === "node_deploy_step" && l.fields.step === "public_readback"
    );
    expect(readback?.fields.host).toBe(PRIMARY);
    expect(readback?.fields.hosts).toEqual([PRIMARY, ALIAS]);
  });

  it("triggers host_not_routed on alias 404 /version, resets on non-404, and ignores /readyz failures", async () => {
    const h = polyHarness();
    const k = h.key(POLY_ID, "poly");
    const aliasStatus: number | undefined = 404;
    let primaryStatus: number | undefined;
    h.payer.onLease = (lease) => {
      lease.routeStatus = (_n, host) => {
        if (host === ALIAS) return aliasStatus;
        if (host === PRIMARY) return primaryStatus;
        return undefined;
      };
    };
    await h.store.recordRelease({
      ...k,
      sourceSha: SHA_1,
      spec: polySpec([ALIAS]),
      createdBy: "user:test",
    });
    // Start 404 clock on alias while primary serves 200.
    await h.seq.step(k); // create + lease_active
    await h.seq.step(k); // proving tick 0: alias 404 starts notRoutedSince
    h.clock.advance(45_000);
    // Non-404 /version failure on primary resets notRoutedSince.
    primaryStatus = 502;
    await h.seq.step(k);
    primaryStatus = undefined;
    h.clock.advance(30_000);
    await h.seq.step(k); // only 30s? no, reset -> restarts at 0s
    expect((await h.store.attemptsFor(k))[0]?.phase).toBe("proving");
    h.clock.advance(60_000);
    const failed = await runSteps(h, k, 3);
    expect(failed?.phase).toBe("failed");
    expect(failed?.error).toContain("host_not_routed:");
    expect(failed?.error).toContain(ALIAS);

    // /readyz failure never triggers host_not_routed.
    const h2 = polyHarness();
    const k2 = h2.key(POLY_ID, "poly");
    h2.payer.onLease = (lease) => {
      lease.notReady = true;
    };
    await h2.store.recordRelease({
      ...k2,
      sourceSha: SHA_1,
      spec: polySpec([ALIAS]),
      createdBy: "user:test",
    });
    await h2.seq.step(k2);
    await h2.seq.step(k2);
    h2.clock.advance(90_000);
    await h2.seq.step(k2);
    expect((await h2.store.attemptsFor(k2))[0]?.phase).toBe("proving");
  });

  it("rolls back only the moved primary when alias edge.point fails mid-cutover", async () => {
    const h = polyHarness();
    const k = h.key(POLY_ID, "poly");
    await h.store.recordRelease({
      ...k,
      sourceSha: SHA_1,
      spec: polySpec([ALIAS]),
      createdBy: "user:test",
    });
    const blue = await runSteps(h, k);
    expect(blue?.phase).toBe("active");
    const blueTarget = `ingress-${blue?.externalName}.${blue?.provider}.example`;

    const origUpdate = h.dns.update.bind(h.dns);
    let failAliasOnce = true;
    h.dns.update = async (id, input) => {
      if (failAliasOnce && input.name === ALIAS) {
        failAliasOnce = false;
        throw new Error("cloudflare alias write failed");
      }
      return origUpdate(id, input);
    };

    await h.store.recordRelease({
      ...k,
      sourceSha: SHA_2,
      spec: polySpec([ALIAS]),
      createdBy: "user:test",
    });
    const green = await runSteps(h, k);
    expect(green?.phase).toBe("failed");
    const restored = h.log.lines.filter(
      (l) => l.msg === "node_deploy_step" && l.fields.step === "edge_restored"
    );
    expect(restored.map((r) => [r.fields.host, r.fields.target])).toEqual([
      [PRIMARY, blueTarget],
    ]);
    const records = [...h.dns.records.values()];
    expect(records.find((r) => r.name === PRIMARY)?.content).toBe(blueTarget);
    expect(records.find((r) => r.name === ALIAS)?.content).toBe(blueTarget);
  });

  it("excludes blue aliases during rollback and fails closed with ROLLBACK_PENDING when getRelease throws", async () => {
    const h = polyHarness({ publicStreak: 1, publicMs: 1_000 });
    const k = h.key(POLY_ID, "poly");
    await h.store.recordRelease({
      ...k,
      sourceSha: SHA_1,
      spec: polySpec([ALIAS]),
      createdBy: "user:test",
    });
    const blue = await runSteps(h, k);
    expect(blue?.phase).toBe("active");
    const blueTarget = `ingress-${blue?.externalName}.${blue?.provider}.example`;
    // Put removed alias FIRST in blue.endpoints so naive ingressHostOf would pick it.
    if (blue) {
      await h.store.updateAttempt(blue.id, {
        endpoints: [ALIAS, blueTarget, PRIMARY],
      });
    }

    await h.store.recordRelease({
      ...k,
      sourceSha: SHA_2,
      spec: polySpec(), // alias removed in green
      createdBy: "user:test",
    });
    const origPublicRead = h.probe.publicRead.bind(h.probe);
    h.probe.publicRead = async (host, p) => {
      if (host === PRIMARY && p.startsWith("/version")) {
        return { status: 500, body: "boom", ms: 1 };
      }
      return origPublicRead(host, p);
    };
    const origGetRelease = h.store.getRelease.bind(h.store);
    let failBlueLookup = true;
    h.store.getRelease = async (id) => {
      if (failBlueLookup && id === blue?.releaseId) {
        throw new Error("release store down");
      }
      return origGetRelease(id);
    };
    // Advance until cutover hits rollback and throws on ambiguous blue endpoints.
    let threwAmbiguous = false;
    for (let i = 0; i < 20; i++) {
      try {
        await h.seq.step(k);
      } catch (error) {
        if (String(error).includes("ambiguous blue ingress")) {
          threwAmbiguous = true;
          break;
        }
        throw error;
      }
      h.clock.advance(5_000);
    }
    expect(threwAmbiguous).toBe(true);
    const pendingGreen = (await h.store.attemptsFor(k))[0];
    expect(pendingGreen?.phase).toBe("proven");
    expect(pendingGreen?.error).toMatch(/^rollback_pending: /);
    // Recover blue release lookup: next tick resolves real blueIngress (not ALIAS) and restores PRIMARY.
    failBlueLookup = false;
    await h.seq.step(k);
    expect((await h.store.attemptsFor(k))[0]?.phase).toBe("failed");
    expect(
      [...h.dns.records.values()].find((r) => r.name === PRIMARY)?.content
    ).toBe(blueTarget);
  });

  it("classifies alias /version failure as lease_bad even when primary /readyz returns 503", async () => {
    const h = polyHarness();
    const k = h.key(POLY_ID, "poly");
    await h.store.recordRelease({
      ...k,
      sourceSha: SHA_1,
      spec: polySpec([ALIAS]),
      createdBy: "user:test",
    });
    const blue = await runSteps(h, k);
    expect(blue?.phase).toBe("active");
    const origHostRouted = h.probe.hostRouted.bind(h.probe);
    h.probe.hostRouted = async (ingress, host, p) => {
      if (host === ALIAS && p === "/version")
        return { status: 500, body: "err", ms: 1 };
      if (host === PRIMARY && p === "/readyz")
        return { status: 503, body: "down", ms: 1 };
      return origHostRouted(ingress, host, p);
    };
    const outcome = await h.seq.reconcile(k);
    expect(outcome).toBe("unhealthy_waiting");
    const updated = (await h.store.attemptsFor(k))[0];
    expect(updated?.unhealthySince).toBeDefined();
    expect(h.log.alerts()).not.toContain("dependency_down");
  });

  it("refuses colliding or sibling aliasHosts before any paid create", async () => {
    const h = polyHarness({}, ["poly", "poly-us"]);
    h.catalog.rows.set("00000000-0000-4000-8000-000000000099", {
      slug: "poly-us",
      row: {
        name: "poly-us",
        source_repo: "https://github.com/cogni-dao/poly-us",
      },
    });
    const k = h.key(POLY_ID, "poly");
    await h.store.recordRelease({
      ...k,
      sourceSha: SHA_1,
      spec: polySpec([ALIAS]),
      createdBy: "user:test",
    });
    await h.seq.step(k);
    expect(h.payer.createRequests).toHaveLength(0);
    const attempt = (await h.store.attemptsFor(k))[0];
    expect(attempt?.error).toContain("edge_host_refused:");
  });

  it("injects no implicit APP_ALIAS_HOSTS for multi-host releases and keeps a single-host app's own plain value (task.5561)", async () => {
    const hSingle = polyHarness();
    const kSingle = hSingle.key(POLY_ID, "poly");
    await hSingle.store.recordRelease({
      ...kSingle,
      sourceSha: SHA_1,
      spec: polySpec(undefined, { env: { APP_ALIAS_HOSTS: "node-owned" } }),
      createdBy: "user:test",
    });
    await hSingle.seq.step(kSingle);
    expect(hSingle.payer.createRequests).toHaveLength(1);
    const singleEnv = hSingle.payer.createRequests[0]?.spec.services[0]?.env;
    expect(singleEnv?.APP_ALIAS_HOSTS).toBe("node-owned");

    const hOne = polyHarness();
    const kOne = hOne.key(POLY_ID, "poly");
    await hOne.store.recordRelease({
      ...kOne,
      sourceSha: SHA_1,
      spec: polySpec([ALIAS]),
      createdBy: "user:test",
    });
    await hOne.seq.step(kOne);
    expect(hOne.payer.createRequests).toHaveLength(1);
    expect(
      hOne.payer.createRequests[0]?.spec.services[0]?.env
    ).not.toHaveProperty("APP_ALIAS_HOSTS");

    const ALIAS_EU = "poly-eu.cognidao.org";
    const hMulti = polyHarness();
    const kMulti = hMulti.key(POLY_ID, "poly");
    await hMulti.store.recordRelease({
      ...kMulti,
      sourceSha: SHA_1,
      spec: polySpec([ALIAS, ALIAS_EU]),
      createdBy: "user:test",
    });
    await hMulti.seq.step(kMulti);
    expect(hMulti.payer.createRequests).toHaveLength(1);
    expect(
      hMulti.payer.createRequests[0]?.spec.services[0]?.env
    ).not.toHaveProperty("APP_ALIAS_HOSTS");
  });

  it("omits a bound APP_ALIAS_HOSTS on throwaway te<6 letters> testEnvs derived from a multi-host app", async () => {
    const h = polyHarness({ environment: TEST_ENV_ENV });
    const k: WorkloadKey = {
      nodeId: POLY_ID,
      env: TEST_ENV_ENV,
      workload: "teabcdef",
    };
    const teSpec = testEnvSpec(
      polySpec(["poly-us-test.cognidao.org"], {
        expose: {
          http: {
            host: "poly-test.cognidao.org",
            aliasHosts: ["poly-us-test.cognidao.org"],
          },
        },
        routeBindings: [{ env: "APP_ALIAS_HOSTS", output: "aliasHosts" }],
      }),
      { key: "teabcdef", slug: "poly", binding: WORKLOAD_ZONE }
    );
    await h.store.recordRelease({
      ...k,
      sourceSha: SHA_1,
      spec: teSpec,
      createdBy: "user:test",
    });
    await h.seq.step(k);
    expect(h.payer.createRequests).toHaveLength(1);
    const teEnv = h.payer.createRequests[0]?.spec.services[0]?.env;
    expect(teEnv).not.toHaveProperty("APP_ALIAS_HOSTS");
  });

  it("still refuses a state binding targeting a migrator key before any paid create", async () => {
    const h = polyHarness();
    const k = h.key(POLY_ID, "poly");
    await h.store.recordRelease({
      ...k,
      sourceSha: SHA_1,
      spec: polySpec([ALIAS], {
        bindings: [{ env: "MIGRATION_DIVERGENCE", workload: "canary-db" }],
      }),
      createdBy: "user:test",
    });
    expect(await h.seq.step(k)).toBe("waiting_dependency");
    expect(h.payer.createRequests).toHaveLength(0);
    expect(JSON.stringify(h.log.lines)).toContain(
      "MIGRATION_DIVERGENCE is reserved"
    );
  });

  it("resolves route bindings into the payer env from the same hosts the edge routes (task.5560)", async () => {
    const h = polyHarness();
    const k = h.key(POLY_ID, "poly");
    await h.store.recordRelease({
      ...k,
      sourceSha: SHA_1,
      spec: polySpec([ALIAS], {
        routeBindings: [
          { env: "PUBLIC_HOST", output: "host" },
          { env: "ALIAS_HOSTS", output: "aliasHosts" },
          { env: "APP_ALIAS_HOSTS", output: "aliasHosts" },
        ],
      }),
      createdBy: "user:test",
    });
    await h.seq.step(k);
    expect(h.payer.createRequests).toHaveLength(1);
    const env = h.payer.createRequests[0]?.spec.services[0]?.env;
    expect(env?.PUBLIC_HOST).toBe(PRIMARY);
    expect(env?.ALIAS_HOSTS).toBe(ALIAS);
    expect(env?.APP_ALIAS_HOSTS).toBe(ALIAS);
    expect(env?.APP_BASE_URL).toBe(`https://${PRIMARY}`);
  });

  it("a te<6 letters> test env copied from an app with route bindings gets its own host and no alias key", async () => {
    const h = polyHarness({ environment: TEST_ENV_ENV });
    const k: WorkloadKey = {
      nodeId: POLY_ID,
      env: TEST_ENV_ENV,
      workload: "teabcdef",
    };
    const teSpec = testEnvSpec(
      polySpec(["poly-us-test.cognidao.org"], {
        expose: {
          http: {
            host: "poly-test.cognidao.org",
            aliasHosts: ["poly-us-test.cognidao.org"],
          },
        },
        routeBindings: [
          { env: "PUBLIC_HOST", output: "host" },
          { env: "ALIAS_HOSTS", output: "aliasHosts" },
        ],
      }),
      { key: "teabcdef", slug: "poly", binding: WORKLOAD_ZONE }
    );
    await h.store.recordRelease({
      ...k,
      sourceSha: SHA_1,
      spec: teSpec,
      createdBy: "user:test",
    });
    await h.seq.step(k);
    expect(h.payer.createRequests).toHaveLength(1);
    const env = h.payer.createRequests[0]?.spec.services[0]?.env;
    expect(env?.PUBLIC_HOST).toBe(publicHostOf(teSpec));
    expect(env).not.toHaveProperty("ALIAS_HOSTS");
    expect(env).not.toHaveProperty("APP_ALIAS_HOSTS");
  });

  it("refuses a route binding onto an operator-owned key before any paid create", async () => {
    const h = polyHarness();
    const k = h.key(POLY_ID, "poly");
    await h.store.recordRelease({
      ...k,
      sourceSha: SHA_1,
      spec: polySpec(undefined, {
        routeBindings: [{ env: "DOMAIN", output: "host" }],
      }),
      createdBy: "user:test",
    });
    expect(await h.seq.step(k)).toBe("waiting_dependency");
    expect(h.payer.createRequests).toHaveLength(0);
    expect(JSON.stringify(h.log.lines)).toContain("route binding refused");
  });

  it("a lane without the node-app runtime waits instead of dropping its route bindings", async () => {
    const h = polyHarness();
    const k = h.key(OPERATOR_NODE_ID, "canary");
    await h.store.recordRelease({
      ...k,
      sourceSha: SHA_1,
      spec: canaryApp({
        expose: { http: { host: PUBLIC_HOST } },
        routeBindings: [{ env: "PUBLIC_HOST", output: "host" }],
      }),
      createdBy: "user:test",
    });
    expect(await h.seq.step(k)).toBe("waiting_dependency");
    expect(h.payer.createRequests).toHaveLength(0);
    expect(JSON.stringify(h.log.lines)).toContain(
      "route bindings need the node-app runtime"
    );
  });
});
