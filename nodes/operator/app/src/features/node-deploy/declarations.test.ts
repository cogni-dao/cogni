// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Score `${resources...}` placeholders are literal manifest text

/**
 * Module: `@features/node-deploy/declarations.test`
 * Purpose: Prove that the operator's REAL checked-in canary workload manifest
 *   (`.cogni/workloads/canary.yaml`) resolves to its release spec for every environment, and that the
 *   resolver keeps the node-identity check and surfaces manifest refusals (task.5400, story.5137).
 *   The per-rule refusals and the byte-identical lowering are proven in packages/repo-spec/tests.
 * Side-effects: filesystem read of the root `.cogni/repo-spec.yaml` and `.cogni/workloads/canary.yaml`
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS,
  extractNodeServices,
  hasDeclaredNodeDeployment,
  nodeWorkloadSpecSchema,
  parseRepoSpec,
  RETIRED_SECRET_REFS_MESSAGE,
} from "@cogni/repo-spec";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { OFF_CLUSTER_WORKLOAD_DENIED_KEYS } from "@/shared/secrets/node-secrets-reserved.data";
import {
  ALIAS_ON_NON_PRIMARY,
  DeclarationError,
  declaresDatabaseReset,
  hostForEnv,
  REFUSAL,
  resolveWorkloadDeclaration,
} from "./declarations";
import {
  APP_ALIAS_HOST_KEY,
  isWorkerSecretKey,
  NODE_APP_MIGRATION_KEY,
} from "./node-app-env";
import { canaryApp, WORKLOAD_ZONE } from "./testing";

const NODE_ID = "4ff8eac1-4eba-4ed0-931b-b1fe4f64713d";
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "../../../../../..");
const ROOT_SPEC = readFileSync(
  path.join(ROOT, ".cogni/repo-spec.yaml"),
  "utf8"
);
const CANARY = {
  path: ".cogni/workloads/canary.yaml",
  text: readFileSync(path.join(ROOT, ".cogni/workloads/canary.yaml"), "utf8"),
};

const resolve = (
  over: Partial<Parameters<typeof resolveWorkloadDeclaration>[0]> = {}
) =>
  resolveWorkloadDeclaration({
    workloadZone: WORKLOAD_ZONE,
    nodeSlug: "operator",
    catalogSlugs: ["operator"],
    repoSpecText: ROOT_SPEC,
    manifests: [CANARY],
    nodeId: NODE_ID,
    env: "production",
    workload: "canary",
    ...over,
  });

describe("the operator's checked-in canary workload manifest", () => {
  it("repo-spec no longer declares workloads and is not an app-tier deployment", () => {
    const spec = parseRepoSpec(ROOT_SPEC);
    expect(hasDeclaredNodeDeployment(spec)).toBe(false);
    expect(extractNodeServices(spec).map((s) => s.name)).toEqual(["app"]);
  });

  it("canary-db: the dedicated postgres state, TLS on, 2Gi persistent, tcp 5432 global", () => {
    const w = resolve({ workload: "canary-db" });
    expect(w).toMatchObject({
      kind: "state",
      port: 5432,
      cpu: 0.5,
      memoryMi: 512,
      expose: { tcp: { global: true } },
      persistent: { sizeMi: 2048, mountPath: "/var/lib/postgresql/data" },
      exclusive: false,
    });
    expect(w.image).toMatch(/^postgres:16@sha256:[0-9a-f]{64}$/);
    expect(w.command?.join(" ")).toContain("ssl=on");
  });

  it("canary: port 8080 behind the route, bound to canary-db, health /version + /readyz", () => {
    const w = resolve();
    expect(w).toMatchObject({
      kind: "app",
      port: 8080,
      cpu: 0.25,
      memoryMi: 256,
      storageMi: 256,
      exclusive: false,
      bindings: [{ env: "DATABASE_URL", workload: "canary-db" }],
      health: { version: "/version", ready: "/readyz" },
    });
    expect(w.command?.[2]).toContain('("0.0.0.0", 8080)');
  });

  it("hosts follow the environment: production / -test / -preview / -dev", () => {
    const host = (env: string) => {
      const w = resolve({ env });
      return "http" in w.expose ? w.expose.http.host : undefined;
    };
    expect(host("production")).toBe("node-deploy-canary.cognidao.org");
    expect(host("candidate-a")).toBe("node-deploy-canary-test.cognidao.org");
    expect(host("preview")).toBe("node-deploy-canary-preview.cognidao.org");
    expect(host("dev")).toBe("node-deploy-canary-dev.cognidao.org");
    expect(() => hostForEnv("a.example.org", "mars")).toThrow(
      /unknown environment/
    );
  });

  it("a v1 request for a test env key is workload_not_declared: v1 cannot create a test env (story.5159)", () => {
    expect(() => resolve({ workload: "teqwkzmx" })).toThrow(
      expect.objectContaining({ code: "workload_not_declared" })
    );
  });

  it.each([
    "teqwkzmx",
    "main",
  ])('refuses a manifest that declares the reserved name "%s" (story.5159)', (name) => {
    const text = CANARY.text.replace(/^ {2}name: canary$/m, `  name: ${name}`);
    expect(text).not.toBe(CANARY.text);
    const manifests = [{ path: `.cogni/workloads/${name}.yaml`, text }];
    // whether or not the reserved workload is the one requested, the whole set is refused
    for (const workload of [name, "canary-db"])
      expect(() => resolve({ manifests, workload })).toThrow(
        expect.objectContaining({
          code: "workload_manifest_refused",
          message: expect.stringContaining(`"${name}"`),
        })
      );
  });

  it("an ordinary near-miss name still resolves (te-key shape is exact)", () => {
    for (const name of ["teqwkzm", "teqwkzmxy", "te-qwkzmx"]) {
      const text = CANARY.text.replace(
        /^ {2}name: canary$/m,
        `  name: ${name}`
      );
      expect(() =>
        resolve({
          manifests: [{ path: `.cogni/workloads/${name}.yaml`, text }],
          workload: name,
        })
      ).not.toThrow(
        expect.objectContaining({ code: "workload_manifest_refused" })
      );
    }
  });

  it('admits cogni.dev/exclusive: "true" on an app with a postgres dependency while keeping state exclusive: false', () => {
    const text = CANARY.text.replace(
      'cogni.dev/exclusive: "false"',
      'cogni.dev/exclusive: "true"'
    );
    expect(text).not.toBe(CANARY.text);
    const appSpec = resolve({ manifests: [{ ...CANARY, text }] });
    expect(appSpec.exclusive).toBe(true);
    const dbSpec = resolve({
      manifests: [{ ...CANARY, text }],
      workload: "canary-db",
    });
    expect(dbSpec.exclusive).toBe(false);
  });

  it("permanently refuses cogni.dev/handover-path and COGNI_EXCLUSIVE_* in manifest variables", () => {
    const withHandover = CANARY.text.replace(
      'cogni.dev/exclusive: "false"',
      'cogni.dev/exclusive: "false"\n    cogni.dev/handover-path: "/handover"'
    );
    expect(() =>
      resolve({ manifests: [{ ...CANARY, text: withHandover }] })
    ).toThrow(
      expect.objectContaining({
        code: "workload_manifest_refused",
        issues: [
          expect.objectContaining({
            code: "unknown_annotation",
            file: CANARY.path,
          }),
        ],
      })
    );
    for (const reserved of ["COGNI_EXCLUSIVE_EPOCH", "COGNI_EXCLUSIVE_MODE"]) {
      const withVar = CANARY.text.replace(
        "    variables:",
        `    variables:\n      ${reserved}: "999"`
      );
      expect(() =>
        resolve({ manifests: [{ ...CANARY, text: withVar }] })
      ).toThrow(
        expect.objectContaining({
          code: "workload_manifest_refused",
          issues: [
            expect.objectContaining({
              code: "reserved_variable",
              path: `containers.app.variables.${reserved}`,
            }),
          ],
        })
      );
    }
  });

  it('an image of "." lowers to the supplied built image, and is refused without one (story.5127)', () => {
    const built = {
      ...CANARY,
      text: CANARY.text.replace(/^ {4}image: .*$/m, '    image: "."'),
    };
    expect(built.text).not.toBe(CANARY.text);
    const digest = `ghcr.io/cogni-dao/toks5@sha256:${"ab".repeat(32)}`;
    expect(resolve({ manifests: [built], builtImage: digest }).image).toBe(
      digest
    );
    expect(() => resolve({ manifests: [built] })).toThrow(
      expect.objectContaining({
        code: "workload_manifest_refused",
        issues: [expect.objectContaining({ code: "built_image_unresolved" })],
      })
    );
    // ALWAYS_DEFER (story.5137): the caller can defer the digest; the app is then pending on its tag
    const tag = `ghcr.io/cogni-dao/toks5:sha-${"a".repeat(40)}`;
    const pending = resolve({ manifests: [built], pendingImage: tag });
    expect(pending.image).toBe(tag);
    expect(pending.imagePending).toBe(true);
    // a digest, when supplied, wins over a deferred ref and the spec is not pending
    const pinned = resolve({
      manifests: [built],
      builtImage: digest,
      pendingImage: tag,
    });
    expect(pinned.image).toBe(digest);
    expect(pinned.imagePending).toBeUndefined();
  });

  it("refuses another node's id, an undeclared workload, no manifests and an unparseable repo-spec", () => {
    expect(() =>
      resolve({ nodeId: "00000000-0000-4000-8000-000000000001" })
    ).toThrow(expect.objectContaining({ code: "node_mismatch" }));
    expect(() => resolve({ workload: "nope" })).toThrow(
      expect.objectContaining({ code: "workload_not_declared" })
    );
    expect(() => resolve({ manifests: [] })).toThrow(
      expect.objectContaining({ code: "workload_not_declared" })
    );
    expect(() => resolve({ repoSpecText: "{{ not yaml" })).toThrow(
      DeclarationError
    );
  });
});

describe("declared secret keys on an app release (task.5405, bug.5254)", () => {
  /** A node catalog entry (`source: human`) that names the app service, so the key reaches the app. */
  const catalogFor = (keys: string[]) =>
    `secrets:\n${keys
      .map(
        (key) => `  - name: ${key}
    tier: A2
    source: human
    workloads: [app]
    required: true
    category: Node
    description: Node-owned key.
    steps: []
`
      )
      .join("")}`;
  const PROFILE = [...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS];

  it("an app carries the profile keys; a state workload carries none", () => {
    expect(resolve().secretKeys).toEqual(PROFILE);
    expect(resolve({ workload: "canary-db" }).secretKeys).toBeUndefined();
  });

  it("a catalog key naming the app is added after the profile keys (poly's PAPER_ENFORCE_MODE)", () => {
    const w = resolve({
      secretsCatalogText: catalogFor(["PAPER_ENFORCE_MODE"]),
    });
    expect(w.secretKeys).toEqual([...PROFILE, "PAPER_ENFORCE_MODE"]);
    // a key merely present in some bucket is never listed: only declarations are
    expect(w.secretKeys).not.toContain("GH_WEBHOOK_SECRET");
  });

  it("refuses a catalog key that is an operator/fleet credential, naming the key", () => {
    for (const key of ["LITELLM_MASTER_KEY", "CLOUDFLARE_API_TOKEN"])
      expect(() => resolve({ secretsCatalogText: catalogFor([key]) })).toThrow(
        expect.objectContaining({
          code: "secrets_catalog_refused",
          message: expect.stringContaining(key),
        })
      );
  });

  it("refuses a repo-spec carrying secret_refs with the fixed catalog message (bug.5254)", () => {
    expect(() =>
      resolve({ repoSpecText: `${ROOT_SPEC}\nsecret_refs:\n  - key: X_KEY\n` })
    ).toThrow(
      expect.objectContaining({
        code: "secret_ref_refused",
        message: RETIRED_SECRET_REFS_MESSAGE,
      })
    );
  });
});

describe("service partition: an app workload with companions and its separate workers (bug.5666)", () => {
  const POLY_ID = "4b06359a-a859-4399-888e-a8c7a6696f7e";
  const service = (over: Record<string, unknown>) => ({
    artifact: { name: over.name, context: ".", dockerfile: "Dockerfile" },
    port: 3200,
    visibility: "private",
    bindings: {},
    bind_host: "0.0.0.0",
    resources: { cpu_units: 1, memory_mi: 512, storage_mi: 1024 },
    ...over,
  });
  const APP = service({
    name: "app",
    visibility: "public",
    runtime_profile: "cogni-node-app-v1",
  });
  const TRADER = service({ name: "paper-trader", port: 9100 });
  const SANDBOX = service({ name: "sandbox", port: 8080 });
  const specText = (services: Record<string, unknown>[]) =>
    stringify({
      ...(parse(ROOT_SPEC) as Record<string, unknown>),
      node_id: POLY_ID,
      deployment: { services },
    });
  const route = (host: string, port: number) => `service:
  ports:
    web: {port: 80, targetPort: ${port}}
resources:
  web:
    type: route
    params: {host: ${host}, path: /, port: 80}
`;
  const QUALIFIED = `    cogni.dev/qualification-path: /api/v1/deploy/qualification
    cogni.dev/qualification-timeout-ms: "20000"
`;
  const manifest = (
    name: string,
    containers: string,
    host: string,
    port: number,
    qualified = false
  ) => ({
    path: `.cogni/workloads/${name}.yaml`,
    text: `apiVersion: score.dev/v1b1
metadata:
  name: ${name}
  annotations:
    cogni.dev/exclusive: "false"
${qualified ? QUALIFIED : ""}containers:
${containers}${route(host, port)}`,
  });
  const container = (key: string, port: number, image = ".") => `  ${key}:
    image: ${image}
    resources:
      requests: {cpu: "1", memory: 512Mi}
    readinessProbe:
      httpGet: {path: /readyz, port: ${port}}
`;
  const DIGEST_IMAGE = `ghcr.io/cogni-dao/poly-sandbox@sha256:${"d".repeat(64)}`;
  /** The app workload: container `app` plus the private `paper-trader` companion, with a qualification. */
  const POLY = manifest(
    "poly",
    container("app", 3200) + container("paper-trader", 9100),
    "poly.cognidao.org",
    3200,
    true
  );
  /** A plain app workload (one container, no qualification). */
  const POLY_PLAIN = manifest(
    "poly",
    container("app", 3200),
    "poly.cognidao.org",
    3200
  );
  const SANDBOX_MANIFEST = manifest(
    "sandbox",
    container("sandbox", 8080, DIGEST_IMAGE),
    "poly-sandbox.cognidao.org",
    8080
  );
  /** node-template's shape: a second app workload (container `app`) that claims no repo-spec service. */
  const CANARY_MANIFEST = manifest(
    "canary",
    container("app", 3200, DIGEST_IMAGE),
    "poly-canary.cognidao.org",
    3200
  );
  const resolvePoly = (
    over: Partial<Parameters<typeof resolveWorkloadDeclaration>[0]> & {
      services?: Record<string, unknown>[];
    } = {}
  ) => {
    const { services, ...rest } = over;
    return resolveWorkloadDeclaration({
      workloadZone: WORKLOAD_ZONE,
      nodeSlug: "poly",
      catalogSlugs: ["poly"],
      repoSpecText: specText(services ?? [APP, TRADER, SANDBOX]),
      manifests: [POLY, SANDBOX_MANIFEST],
      nodeId: POLY_ID,
      env: "candidate-a",
      workload: "poly",
      pendingImage: `ghcr.io/cogni-dao/poly:sha-${"a".repeat(40)}`,
      sourceRepository: "cogni-dao/poly",
      ...rest,
    });
  };
  const refusal = (message: string) =>
    expect.objectContaining({ code: "workload_manifest_refused", message });

  it("app only: a plain app workload skips the check, so extra repo-spec services are not examined", () => {
    const w = resolvePoly({ manifests: [POLY_PLAIN] });
    expect(w.companions).toBeUndefined();
    expect(w.artifactPlan).toBeUndefined();
  });

  it("app + companion: the frozen plan lists the services and the companion ships in the lease", () => {
    const w = resolvePoly({ services: [APP, TRADER], manifests: [POLY] });
    expect(w.companions?.map((c) => c.name)).toEqual(["paper-trader"]);
    expect(w.artifactPlan?.services.map((s) => s.name)).toEqual([
      "app",
      "paper-trader",
    ]);
  });

  it.each([
    ["app workload first", [POLY, SANDBOX_MANIFEST]],
    ["worker first", [SANDBOX_MANIFEST, POLY]],
  ])("app + companion + worker, %s: both workloads resolve from declarations alone", (_label, manifests) => {
    const app = resolvePoly({ manifests });
    expect(app.companions?.map((c) => c.name)).toEqual(["paper-trader"]);
    // The whole frozen service list stays on the release; the worker is not in this lease.
    expect(app.artifactPlan?.services.map((s) => s.name)).toEqual([
      "app",
      "paper-trader",
      "sandbox",
    ]);
    const worker = resolvePoly({ manifests, workload: "sandbox" });
    expect(worker.name).toBe("sandbox");
    expect(worker.runtimeProfile).toBe("worker");
    expect(worker.artifactPlan).toBeUndefined();
    expect(worker.image).toBe(DIGEST_IMAGE);
    expect(worker.expose).toEqual({
      http: { host: "poly-sandbox-test.cognidao.org" },
    });
  });

  it("production gates the companion out but still admits the worker beside the app", () => {
    const app = resolvePoly({ env: "production" });
    expect(app.artifactPlan?.services).toHaveLength(3);
    expect(resolvePoly({ env: "production", workload: "sandbox" }).name).toBe(
      "sandbox"
    );
  });

  it("a plain second app workload that claims no service is accepted beside the app workload (canary)", () => {
    const manifests = [POLY, SANDBOX_MANIFEST, CANARY_MANIFEST];
    expect(resolvePoly({ manifests }).companions).toHaveLength(1);
    expect(resolvePoly({ manifests, workload: "canary" }).name).toBe("canary");
  });

  it("a plain `lane` workload (container `app`) on its own host is accepted beside the qualified companion app (bug.5692)", () => {
    // A workload named `app` may only own the node's host (siblingLabel), which the companion app holds,
    // so a distinct-host replica cannot be named `app` here.
    const lane = manifest(
      "lane",
      container("app", 3200),
      "poly-lane.cognidao.org",
      3200
    );
    const manifests = [POLY, SANDBOX_MANIFEST, lane];
    expect(resolvePoly({ manifests }).companions).toHaveLength(1);
    expect(resolvePoly({ manifests, workload: "lane" }).name).toBe("lane");
  });

  it("a workload named `app` whose container is not the main service is not a replica: still a double claim (bug.5692)", () => {
    const notReplica = manifest(
      "app",
      container("sandbox", 8080, DIGEST_IMAGE),
      "poly-app.cognidao.org",
      8080
    );
    expect(() =>
      resolvePoly({ manifests: [POLY, SANDBOX_MANIFEST, notReplica] })
    ).toThrow(refusal(REFUSAL.doubleClaim));
  });

  type PoyOver = Parameters<typeof resolvePoly>[0];
  const REFUSAL_CASES: [string, PoyOver, string][] = [
    [
      "an undeclared extra service",
      {
        services: [
          APP,
          TRADER,
          SANDBOX,
          service({ name: "stray", port: 7000 }),
        ],
      },
      REFUSAL.noWorkload,
    ],
    [
      "a worker service with no manifest",
      { manifests: [POLY] },
      REFUSAL.noWorkload,
    ],
    [
      "a workload named for neither its service nor any service",
      {
        manifests: [
          POLY,
          manifest(
            "sbx",
            container("sandbox", 8080, DIGEST_IMAGE),
            "poly-sbx.cognidao.org",
            8080
          ),
        ],
      },
      REFUSAL.noWorkload,
    ],
    [
      "a service in the app workload that another workload also claims",
      {
        manifests: [
          POLY,
          SANDBOX_MANIFEST,
          manifest(
            "paper-trader",
            container("paper-trader", 9100, DIGEST_IMAGE),
            "poly-paper-trader.cognidao.org",
            9100
          ),
        ],
      },
      REFUSAL.doubleClaim,
    ],
    [
      "a worker whose container key is not its service name",
      {
        manifests: [
          POLY,
          manifest(
            "sandbox",
            container("box", 8080, DIGEST_IMAGE),
            "poly-sandbox.cognidao.org",
            8080
          ),
        ],
      },
      REFUSAL.workerShape,
    ],
    [
      "a worker service that carries a sibling binding",
      {
        services: [
          APP,
          TRADER,
          service({
            name: "sandbox",
            port: 8080,
            bindings: { X: "paper-trader" },
          }),
        ],
      },
      REFUSAL.workerShape,
    ],
    [
      "an app binding that targets a separate worker",
      {
        services: [
          service({
            name: "app",
            visibility: "public",
            runtime_profile: "cogni-node-app-v1",
            bindings: { SANDBOX_URL: "sandbox" },
          }),
          TRADER,
          SANDBOX,
        ],
      },
      REFUSAL.bindingToWorker,
    ],
    [
      "a companion binding that targets a separate worker",
      {
        services: [
          APP,
          service({
            name: "paper-trader",
            port: 9100,
            bindings: { S: "sandbox" },
          }),
          SANDBOX,
        ],
      },
      REFUSAL.bindingToWorker,
    ],
    [
      "a second app workload with companions or a qualification",
      {
        manifests: [
          POLY,
          SANDBOX_MANIFEST,
          manifest(
            "canary",
            container("app", 3200, DIGEST_IMAGE),
            "poly-canary.cognidao.org",
            3200,
            true
          ),
        ],
      },
      REFUSAL.twoApps,
    ],
    [
      "a plain app lane on the same host as the qualified companion app (bug.5692)",
      {
        manifests: [
          POLY,
          SANDBOX_MANIFEST,
          manifest("app", container("app", 3200), "poly.cognidao.org", 3200),
        ],
      },
      REFUSAL.sharedHost,
    ],
  ];
  /** Requesting the worker also refuses (the whole set is checked), unless its manifest is the missing one. */
  const declaresSandbox = (over: PoyOver) =>
    (over?.manifests ?? [POLY, SANDBOX_MANIFEST]).some(
      (m) => m.path === ".cogni/workloads/sandbox.yaml"
    );

  it.each(
    REFUSAL_CASES
  )("refuses %s with its own fixed message, before any paid create", (_label, over, message) => {
    expect(() => resolvePoly(over)).toThrow(refusal(message));
    expect(() => resolvePoly({ ...over, workload: "sandbox" })).toThrow(
      declaresSandbox(over)
        ? refusal(message)
        : expect.objectContaining({ code: "workload_not_declared" })
    );
  });

  it("every refusal throws its own different message, and the one for an unowned service names it only in issues", () => {
    const thrown = REFUSAL_CASES.map(([, over]) => {
      try {
        resolvePoly(over);
      } catch (e) {
        return e as DeclarationError;
      }
      throw new Error("expected a refusal");
    });
    expect(new Set(thrown.map((e) => e.message)).size).toBe(
      Object.values(REFUSAL).length
    );
    expect([...new Set(thrown.map((e) => e.message))].sort()).toEqual(
      Object.values(REFUSAL).sort()
    );
    const stray = REFUSAL_CASES.findIndex(([l]) => l.includes("extra service"));
    const strayError = thrown[stray] as DeclarationError;
    expect(strayError.message).toBe(REFUSAL.noWorkload);
    expect(strayError.issues).toEqual([
      expect.objectContaining({
        path: "deployment.services[3]",
        message: expect.stringContaining('"stray"'),
      }),
    ]);
  });

  it("a worker beside an app that has no node-app profile is refused as a worker-shape error, not classified as a worker", () => {
    expect(() =>
      resolvePoly({
        services: [
          service({ name: "app", visibility: "public" }),
          TRADER,
          SANDBOX,
        ],
      })
    ).toThrow(refusal(REFUSAL.workerShape));
  });

  it("refuses service.bindings targeting COGNI_EXCLUSIVE_* on app or companion, while allowing exclusive: true on a separate worker", () => {
    for (const key of ["COGNI_EXCLUSIVE_EPOCH", "COGNI_EXCLUSIVE_MODE"]) {
      expect(() =>
        resolvePoly({
          services: [
            service({
              name: "app",
              visibility: "public",
              runtime_profile: "cogni-node-app-v1",
              bindings: { [key]: "paper-trader" },
            }),
            TRADER,
            SANDBOX,
          ],
        })
      ).toThrow(expect.objectContaining({ code: "workload_manifest_refused" }));
      const polyWithHelper = manifest(
        "poly",
        container("app", 3200) +
          container("paper-trader", 9100) +
          container("helper", 9101),
        "poly.cognidao.org",
        3200,
        true
      );
      expect(() =>
        resolvePoly({
          manifests: [polyWithHelper, SANDBOX_MANIFEST],
          services: [
            APP,
            service({
              name: "paper-trader",
              port: 9100,
              bindings: { [key]: "helper" },
            }),
            service({ name: "helper", port: 9101 }),
            SANDBOX,
          ],
        })
      ).toThrow(expect.objectContaining({ code: "workload_manifest_refused" }));
    }
    const exclusiveSandbox = {
      ...SANDBOX_MANIFEST,
      text: SANDBOX_MANIFEST.text.replace(
        'cogni.dev/exclusive: "false"',
        'cogni.dev/exclusive: "true"'
      ),
    };
    const lowered = resolvePoly({
      manifests: [POLY, exclusiveSandbox],
      workload: "sandbox",
    });
    expect(lowered.runtimeProfile).toBe("worker");
    expect(lowered.exclusive).toBe(true);
  });

  describe("secret isolation with a node secrets catalog", () => {
    const catalog = (entries: { name: string; workloads: string[] }[]) =>
      `secrets:\n${entries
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
    const KEYS = [
      { name: "SANDBOX_EXECD_TOKEN", workloads: ["sandbox"] },
      { name: "PAPER_ENFORCE_MODE", workloads: ["app"] },
      { name: "TRADER_ACCESS", workloads: ["paper-trader"] },
    ];

    it("the app release excludes the worker's key, and the worker gets only its own key", () => {
      const secretsCatalogText = catalog(KEYS);
      const app = resolvePoly({ secretsCatalogText });
      expect(app.secretKeys).toContain("PAPER_ENFORCE_MODE");
      expect(app.secretKeys).not.toContain("SANDBOX_EXECD_TOKEN");
      expect(app.secretKeys).not.toContain("TRADER_ACCESS");
      expect(app.companions?.[0]?.secretKeys).toEqual(["TRADER_ACCESS"]);
      const worker = resolvePoly({ secretsCatalogText, workload: "sandbox" });
      expect(worker.secretKeys).toEqual(["SANDBOX_EXECD_TOKEN"]);
      expect(worker.runtimeProfile).toBe("worker");
    });

    it("a fleet credential that names the worker refuses the app release too", () => {
      const secretsCatalogText = catalog([
        ...KEYS,
        { name: "OPENROUTER_API_KEY", workloads: ["sandbox"] },
      ]);
      const refused = expect.objectContaining({
        code: "secrets_catalog_refused",
        message: expect.stringContaining("OPENROUTER_API_KEY"),
      });
      expect(() => resolvePoly({ secretsCatalogText })).toThrow(refused);
      expect(() =>
        resolvePoly({ secretsCatalogText, workload: "sandbox" })
      ).toThrow(refused);
    });
  });

  describe("WORKER_SECRET_KEY: one predicate for a worker and a companion (bug.5670)", () => {
    const catalog = (name: string, workload: string) => `secrets:
  - name: ${name}
    tier: A2
    source: human
    workloads: [${workload}]
    required: true
    category: Node
    description: Node-owned key.
    steps: []
`;
    // Keys the operator mints or binds for the app: refused for a worker and for a companion.
    const REFUSED = [
      "DATABASE_URL",
      "DATABASE_SERVICE_URL",
      "DATABASE_MIGRATION_URL",
      "DATABASE_SSL_CA_CERT",
      "DOLTGRES_URL",
      "AUTH_SECRET",
      "LITELLM_VIRTUAL_KEY",
      "APP_DB_MIGRATION_PASSWORD",
      "APP_DB_PASSWORD",
      "AKASH_CONSOLE_API_KEY",
    ];
    // A fleet credential is stopped by the catalog check, an app key by the worker predicate: both are 422.
    const refusedKey = expect.objectContaining({
      code: expect.stringMatching(
        /^(secret_ref_refused|secrets_catalog_refused)$/
      ),
    });

    it.each(
      REFUSED
    )("%s is refused for a separate worker, before any paid call", (key) => {
      const secretsCatalogText = catalog(key, "sandbox");
      expect(() =>
        resolvePoly({ secretsCatalogText, workload: "sandbox" })
      ).toThrow(refusedKey);
      // the app workload's resolution examines the worker too
      expect(() => resolvePoly({ secretsCatalogText })).toThrow(refusedKey);
    });

    it.each(REFUSED)("%s is refused for a private companion", (key) => {
      expect(() =>
        resolvePoly({ secretsCatalogText: catalog(key, "paper-trader") })
      ).toThrow(refusedKey);
    });

    it("a human catalog entry that projects a node Postgres key is secret_ref_refused, naming the key", () => {
      for (const key of [
        "DATABASE_URL",
        "DATABASE_SERVICE_URL",
        "DATABASE_MIGRATION_URL",
      ]) {
        const refused = expect.objectContaining({
          code: "secret_ref_refused",
          message: expect.stringContaining(key),
        });
        expect(() =>
          resolvePoly({
            secretsCatalogText: catalog(key, "sandbox"),
            workload: "sandbox",
          })
        ).toThrow(refused);
        expect(() =>
          resolvePoly({ secretsCatalogText: catalog(key, "paper-trader") })
        ).toThrow(refused);
      }
    });

    it("a node-owned wallet or custody key the node's own catalog names still reaches a worker and a companion", () => {
      for (const key of ["POLY_WALLET_AEAD_KEY_HEX", "PRIVY_APP_SECRET"]) {
        expect(
          resolvePoly({
            secretsCatalogText: catalog(key, "sandbox"),
            workload: "sandbox",
          }).secretKeys
        ).toEqual([key]);
        expect(
          resolvePoly({ secretsCatalogText: catalog(key, "paper-trader") })
            .companions?.[0]?.secretKeys
        ).toEqual([key]);
      }
    });

    it("isWorkerSecretKey refuses the denylist, the app profile and the migration DSN, and allows node-owned keys", () => {
      // the migration role password joins its three sibling role passwords on the denylist
      for (const key of [
        "APP_DB_PASSWORD",
        "APP_DB_SERVICE_PASSWORD",
        "APP_DB_READONLY_PASSWORD",
        "APP_DB_MIGRATION_PASSWORD",
      ])
        expect(OFF_CLUSTER_WORKLOAD_DENIED_KEYS.has(key), key).toBe(true);
      for (const key of [
        ...OFF_CLUSTER_WORKLOAD_DENIED_KEYS,
        ...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS,
        NODE_APP_MIGRATION_KEY,
      ])
        expect(isWorkerSecretKey(key), key).toBe(false);
      for (const key of ["SANDBOX_EXECD_TOKEN", "POLY_WALLET_AEAD_KEY_HEX"])
        expect(isWorkerSecretKey(key), key).toBe(true);
    });
  });

  it("a second service with the node-app profile is refused by the repo-spec schema, so it never becomes a worker", () => {
    expect(() =>
      resolvePoly({
        services: [
          APP,
          TRADER,
          service({
            name: "sandbox",
            port: 8080,
            runtime_profile: "cogni-node-app-v1",
          }),
        ],
      })
    ).toThrow(expect.objectContaining({ code: "repo_spec_unparseable" }));
  });
});

describe("poly#338 as declared (bug.5666 fixture: the real poly.yaml, sandbox.yaml and repo-spec.yaml)", () => {
  const dir = path.join(
    ROOT,
    "nodes/operator/app/tests/_fixtures/node-deploy/poly-338"
  );
  const read = (f: string) => readFileSync(path.join(dir, f), "utf8");
  const POLY_ID = "4b06359a-a859-4399-888e-a8c7a6696f7e";
  const manifests = [
    { path: ".cogni/workloads/poly.yaml", text: read("poly.yaml") },
    { path: ".cogni/workloads/sandbox.yaml", text: read("sandbox.yaml") },
  ];
  const resolveReal = (
    workload: string,
    env: string,
    over: Partial<Parameters<typeof resolveWorkloadDeclaration>[0]> = {}
  ) =>
    resolveWorkloadDeclaration({
      workloadZone: WORKLOAD_ZONE,
      nodeSlug: "poly",
      catalogSlugs: ["poly"],
      repoSpecText: read("repo-spec.yaml"),
      manifests,
      nodeId: POLY_ID,
      env,
      workload,
      pendingImage: `ghcr.io/cogni-dao/poly:sha-${"b".repeat(40)}`,
      sourceRepository: "cogni-dao/poly",
      ...over,
    });

  it.each([
    "candidate-a",
    "preview",
    "production",
  ])("the poly workload and its sandbox worker both resolve in %s", (env) => {
    const app = resolveReal("poly", env);
    expect(app.serviceName).toBe("app");
    expect(app.artifactPlan?.services.map((s) => s.name)).toEqual([
      "app",
      "paper-trader",
      "sandbox",
    ]);
    // paper-trader is gated to candidate-a and preview by `envs` in the repo-spec.
    expect(app.companions?.map((c) => c.name) ?? []).toEqual(
      env === "production" ? [] : ["paper-trader"]
    );
    const sandbox = resolveReal("sandbox", env);
    expect(sandbox.runtimeProfile).toBe("worker");
    expect(sandbox.image).toMatch(/^ghcr\.io\/cogni-dao\/red-sandbox@sha256:/);
    expect(sandbox.expose).toEqual({
      http: { host: hostForEnv("poly-sandbox.cognidao.org", env) },
    });
  });

  it("a node-owned wallet key named for the sandbox still resolves app and sandbox; a node Postgres key does not (bug.5670)", () => {
    const catalog = (key: string) => `secrets:
  - name: ${key}
    tier: A2
    source: human
    workloads: [sandbox]
    required: true
    category: Node
    description: Node-owned key.
    steps: []
`;
    const secretsCatalogText = catalog("POLY_WALLET_AEAD_KEY_HEX");
    expect(
      resolveReal("sandbox", "production", { secretsCatalogText }).secretKeys
    ).toEqual(["POLY_WALLET_AEAD_KEY_HEX"]);
    expect(
      resolveReal("poly", "production", { secretsCatalogText }).serviceName
    ).toBe("app");
    for (const workload of ["poly", "sandbox"])
      expect(() =>
        resolveReal(workload, "production", {
          secretsCatalogText: catalog("DATABASE_URL"),
        })
      ).toThrow(expect.objectContaining({ code: "secret_ref_refused" }));
  });

  it("removing sandbox.yaml, or adding an unowned service, is refused", () => {
    expect(() =>
      resolveReal("poly", "candidate-a", { manifests: manifests.slice(0, 1) })
    ).toThrow(
      expect.objectContaining({
        code: "workload_manifest_refused",
        message: REFUSAL.noWorkload,
      })
    );
    const spec = parse(read("repo-spec.yaml")) as {
      deployment: { services: Record<string, unknown>[] };
    };
    const stray = structuredClone(spec.deployment.services[2] as object);
    spec.deployment.services.push({
      ...stray,
      name: "stray",
      artifact: { ...(stray as { artifact: object }).artifact, name: "stray" },
    });
    expect(() =>
      resolveReal("poly", "candidate-a", { repoSpecText: stringify(spec) })
    ).toThrow(
      expect.objectContaining({
        code: "workload_manifest_refused",
        message: REFUSAL.noWorkload,
      })
    );
  });
});

describe("node-template#542 as declared (bug.5692 fixture: the real app.yaml, canary.yaml, sandbox.yaml and repo-spec.yaml at ce1cd43d)", () => {
  const dir = path.join(
    ROOT,
    "nodes/operator/app/tests/_fixtures/node-deploy/node-template-542"
  );
  const read = (f: string) => readFileSync(path.join(dir, f), "utf8");
  const NODE_ID = "b927a9dd-6132-4fc9-a51e-e3cee2568e3c";
  const manifestOf = (name: string, text = read(`${name}.yaml`)) => ({
    path: `.cogni/workloads/${name}.yaml`,
    text,
  });
  const QUALIFICATION = `    cogni.dev/qualification-path: /api/v1/deploy/qualification
    cogni.dev/qualification-timeout-ms: "15000"
`;
  // The same app.yaml with the canary's release gate added.
  const qualifiedApp = () =>
    manifestOf(
      "app",
      read("app.yaml").replace(
        "    cogni.dev/ephemeral-storage: 4Gi\n",
        `    cogni.dev/ephemeral-storage: 4Gi\n${QUALIFICATION}`
      )
    );
  const secretsCatalogText = read("secrets-catalog.yaml");
  const resolveReal = (
    workload: string,
    env: string,
    manifests = [manifestOf("app"), manifestOf("canary"), manifestOf("sandbox")]
  ) =>
    resolveWorkloadDeclaration({
      workloadZone: WORKLOAD_ZONE,
      nodeSlug: "node-template",
      catalogSlugs: ["node-template"],
      repoSpecText: read("repo-spec.yaml"),
      manifests,
      nodeId: NODE_ID,
      env,
      workload,
      pendingImage: `ghcr.io/cogni-dao/node-template:sha-${"c".repeat(40)}`,
      sourceRepository: "cogni-dao/node-template",
      secretsCatalogText,
    });

  it.each([
    "candidate-a",
    "production",
  ])("the qualified canary resolves with an artifact plan beside the plain app and the sandbox worker in %s", (env) => {
    const canary = resolveReal("canary", env);
    expect(canary.serviceName).toBe("app");
    expect(canary.artifactPlan?.services.map((s) => s.name)).toEqual([
      "app",
      "sandbox",
    ]);
    expect(resolveReal("app", env).name).toBe("app");
    expect(resolveReal("sandbox", env).runtimeProfile).toBe("worker");
  });

  it("the sandbox gets only its catalog key and the canary carries the app keys", () => {
    expect(resolveReal("sandbox", "candidate-a").secretKeys).toEqual([
      "SANDBOX_EXECD_TOKEN",
    ]);
    const canary = resolveReal("canary", "candidate-a").secretKeys ?? [];
    expect(canary.length).toBeGreaterThan(0);
    expect(canary).toContain("SANDBOX_EXECD_TOKEN"); // catalog: workloads [app, sandbox]
    expect(canary).toEqual(resolveReal("app", "candidate-a").secretKeys);
  });

  it("qualifying app.yaml too resolves both lanes and the sandbox", () => {
    const manifests = [
      qualifiedApp(),
      manifestOf("canary"),
      manifestOf("sandbox"),
    ];
    for (const workload of ["app", "canary", "sandbox"])
      expect(resolveReal(workload, "candidate-a", manifests).name).toBe(
        workload
      );
    expect(
      resolveReal("app", "candidate-a", manifests).artifactPlan
    ).toBeDefined();
  });
});

describe("declaresDatabaseReset (story.5036 slice 2, the reset capability)", () => {
  const placement = { tier: "shared", budget_profile: "standard" };
  const withState = (database: Record<string, unknown>): string =>
    stringify({
      ...parse(ROOT_SPEC),
      state: {
        database: {
          environments: {
            "candidate-a": placement,
            preview: placement,
            production: placement,
          },
          ...database,
        },
      },
    });

  it("is true only for `state.database.reset: supported`", () => {
    expect(declaresDatabaseReset(withState({ reset: "supported" }))).toBe(true);
  });

  it("is false for an absent flag, an absent state block and a repo-spec that does not parse", () => {
    expect(declaresDatabaseReset(withState({}))).toBe(false);
    expect(declaresDatabaseReset(ROOT_SPEC)).toBe(false);
    expect(declaresDatabaseReset("not: [valid")).toBe(false);
  });

  it("a value other than `supported` does not parse, so it is unsupported", () => {
    expect(declaresDatabaseReset(withState({ reset: "yes" }))).toBe(false);
  });

  it("a node may state only `reset`, without declaring database placement", () => {
    const resetOnly = stringify({
      ...parse(ROOT_SPEC),
      state: { database: { reset: "supported" } },
    });
    expect(declaresDatabaseReset(resetOnly)).toBe(true);
  });

  it("placement, when present, still needs all three environments", () => {
    const partial = stringify({
      ...parse(ROOT_SPEC),
      state: {
        database: {
          environments: { "candidate-a": placement },
          reset: "supported",
        },
      },
    });
    expect(declaresDatabaseReset(partial)).toBe(false);
  });
});

describe("the stored release spec's reset request flag (story.5036 slice 2)", () => {
  it("round-trips `resetRequested: true`, absent by default, and refuses any other value", () => {
    expect(nodeWorkloadSpecSchema.parse(canaryApp())).not.toHaveProperty(
      "resetRequested"
    );
    expect(
      nodeWorkloadSpecSchema.parse({ ...canaryApp(), resetRequested: true })
        .resetRequested
    ).toBe(true);
    expect(() =>
      nodeWorkloadSpecSchema.parse({ ...canaryApp(), resetRequested: false })
    ).toThrow();
  });
});

describe("multi-host alias declarations (task.5555)", () => {
  const POLY_ID = "4b06359a-0000-4000-8000-000000000001";
  const IMAGE = `ghcr.io/cogni-dao/poly@sha256:${"a".repeat(64)}`;
  const specText = (withWorker = false) =>
    stringify({
      ...(parse(ROOT_SPEC) as Record<string, unknown>),
      node_id: POLY_ID,
      deployment: {
        services: [
          {
            name: "app",
            artifact: { name: "app" },
            port: 3000,
            visibility: "public",
            bindings: {},
            bind_host: "0.0.0.0",
            runtime_profile: "cogni-node-app-v1",
            resources: { cpu_units: 0.5, memory_mi: 512, storage_mi: 512 },
          },
          ...(withWorker
            ? [
                {
                  name: "sandbox",
                  artifact: { name: "sandbox" },
                  port: 8080,
                  visibility: "private",
                  bindings: {},
                  bind_host: "0.0.0.0",
                  resources: {
                    cpu_units: 0.5,
                    memory_mi: 512,
                    storage_mi: 512,
                  },
                },
              ]
            : []),
        ],
      },
    });
  const manifest = (name: string, host: string, aliasHosts?: string[]) => ({
    path: `.cogni/workloads/${name}.yaml`,
    text: stringify({
      apiVersion: "score.dev/v1b1",
      metadata: { name, annotations: { "cogni.dev/exclusive": "false" } },
      service: {
        ports: {
          web: { port: 80, targetPort: name === "sandbox" ? 8080 : 3000 },
        },
      },
      containers: {
        app: {
          image: IMAGE,
          resources: { limits: { cpu: "500m", memory: "512Mi" } },
          readinessProbe: {
            httpGet: {
              path: "/readyz",
              port: name === "sandbox" ? 8080 : 3000,
            },
          },
        },
      },
      resources: {
        web: {
          type: "route",
          params: {
            host,
            ...(aliasHosts ? { aliasHosts } : {}),
            path: "/",
            port: 80,
          },
        },
      },
    }),
  });

  it("derives aliasHosts via hostForEnv across envs and omits key when absent", () => {
    for (const [env, expected] of [
      ["production", ["poly-us.cognidao.org"]],
      ["candidate-a", ["poly-us-test.cognidao.org"]],
      ["preview", ["poly-us-preview.cognidao.org"]],
    ] as const) {
      const w = resolveWorkloadDeclaration({
        workloadZone: WORKLOAD_ZONE,
        nodeSlug: "poly",
        catalogSlugs: ["poly"],
        repoSpecText: specText(),
        manifests: [
          manifest("poly", "poly.cognidao.org", ["poly-us.cognidao.org"]),
        ],
        nodeId: POLY_ID,
        env,
        workload: "poly",
      });
      expect(w.expose).toEqual({
        http: {
          host: hostForEnv("poly.cognidao.org", env),
          aliasHosts: expected,
        },
      });
    }
    const plain = resolveWorkloadDeclaration({
      workloadZone: WORKLOAD_ZONE,
      nodeSlug: "poly",
      catalogSlugs: ["poly"],
      repoSpecText: specText(),
      manifests: [manifest("poly", "poly.cognidao.org")],
      nodeId: POLY_ID,
      env: "production",
      workload: "poly",
    });
    expect("aliasHosts" in (plain.expose as { http: object }).http).toBe(false);
  });

  it("refuses worker/sibling/operator aliases, cross-manifest shared host, and catalog collisions (NO_SOURCE_ECHO)", () => {
    expect(() =>
      resolveWorkloadDeclaration({
        workloadZone: WORKLOAD_ZONE,
        nodeSlug: "poly",
        catalogSlugs: ["poly"],
        repoSpecText: specText(true),
        manifests: [
          manifest("poly", "poly.cognidao.org"),
          manifest("sandbox", "poly-sandbox.cognidao.org", [
            "poly-us.cognidao.org",
          ]),
        ],
        nodeId: POLY_ID,
        env: "production",
        workload: "sandbox",
      })
    ).toThrow(ALIAS_ON_NON_PRIMARY);

    expect(() =>
      resolveWorkloadDeclaration({
        workloadZone: WORKLOAD_ZONE,
        nodeSlug: "poly",
        catalogSlugs: ["poly"],
        repoSpecText: specText(true),
        manifests: [
          manifest("poly", "poly.cognidao.org", ["poly-sandbox.cognidao.org"]),
          manifest("sandbox", "poly-sandbox.cognidao.org"),
        ],
        nodeId: POLY_ID,
        env: "production",
        workload: "poly",
      })
    ).toThrow(REFUSAL.sharedHost);

    expect(() =>
      resolveWorkloadDeclaration({
        workloadZone: WORKLOAD_ZONE,
        nodeSlug: "poly",
        catalogSlugs: ["poly", "poly-us"],
        repoSpecText: specText(),
        manifests: [
          manifest("poly", "poly.cognidao.org", ["poly-us.cognidao.org"]),
        ],
        nodeId: POLY_ID,
        env: "production",
        workload: "poly",
      })
    ).toThrow(/collides with node poly-us/);

    expect(() =>
      resolveWorkloadDeclaration({
        workloadZone: WORKLOAD_ZONE,
        nodeSlug: "operator",
        catalogSlugs: ["operator"],
        repoSpecText: ROOT_SPEC,
        manifests: [
          manifest("canary", "node-deploy-canary.cognidao.org", [
            "operator-us.cognidao.org",
          ]),
        ],
        nodeId: NODE_ID,
        env: "production",
        workload: "canary",
      })
    ).toThrow(/aliasHosts|operator/);

    const badHost = "poly-bad1sentinel.cognidao.org";
    try {
      resolveWorkloadDeclaration({
        workloadZone: WORKLOAD_ZONE,
        nodeSlug: "poly",
        catalogSlugs: ["poly"],
        repoSpecText: specText(),
        manifests: [manifest("poly", "poly.cognidao.org", [badHost])],
        nodeId: POLY_ID,
        env: "production",
        workload: "poly",
      });
      expect.unreachable("must refuse");
    } catch (error) {
      expect(error).toBeInstanceOf(DeclarationError);
      expect((error as Error).message).not.toContain(badHost);
    }
  });

  it("refuses APP_ALIAS_HOSTS in app manifest variables, state bindings, and sibling bindings (NO_SOURCE_ECHO)", () => {
    const withAppEnv = (aliasHosts: string[] | undefined, envValue: string) => {
      const m = parse(
        manifest("poly", "poly.cognidao.org", aliasHosts).text
      ) as {
        containers: { app: { variables?: Record<string, string> } };
      };
      m.containers.app.variables = { [APP_ALIAS_HOST_KEY]: envValue };
      return {
        path: ".cogni/workloads/poly.yaml",
        text: stringify(m),
      };
    };

    const sentinel = "forged-alias-sentinel.example";
    for (const aliases of [undefined, ["poly-us.cognidao.org"]]) {
      try {
        resolveWorkloadDeclaration({
          workloadZone: WORKLOAD_ZONE,
          nodeSlug: "poly",
          catalogSlugs: ["poly"],
          repoSpecText: specText(),
          manifests: [withAppEnv(aliases, sentinel)],
          nodeId: POLY_ID,
          env: "production",
          workload: "poly",
        });
        expect.unreachable("must refuse APP_ALIAS_HOSTS variable");
      } catch (error) {
        expect(error).toBeInstanceOf(DeclarationError);
        expect((error as DeclarationError).code).toBe(
          "workload_manifest_refused"
        );
        expect((error as Error).message).toContain(APP_ALIAS_HOST_KEY);
        expect((error as Error).message).not.toContain(sentinel);
      }
    }

    const withDbBinding = () => {
      const m = parse(manifest("poly", "poly.cognidao.org").text) as {
        containers: { app: { variables?: Record<string, string> } };
        resources: Record<string, unknown>;
      };
      m.containers.app.variables = {
        [APP_ALIAS_HOST_KEY]: "${resources.db.url}",
      };
      m.resources.db = { type: "postgres", class: "dedicated", id: "poly-db" };
      return {
        path: ".cogni/workloads/poly.yaml",
        text: stringify(m),
      };
    };
    expect(() =>
      resolveWorkloadDeclaration({
        workloadZone: WORKLOAD_ZONE,
        nodeSlug: "poly",
        catalogSlugs: ["poly"],
        repoSpecText: specText(),
        manifests: [withDbBinding()],
        nodeId: POLY_ID,
        env: "production",
        workload: "poly",
      })
    ).toThrow(
      expect.objectContaining({
        code: "workload_manifest_refused",
        message: expect.stringContaining(APP_ALIAS_HOST_KEY),
      })
    );

    const siblingRepo = parse(specText(true)) as {
      deployment: {
        services: Array<{ bindings: Record<string, string> }>;
      };
    };
    const appService = siblingRepo.deployment.services[0];
    if (!appService) expect.unreachable("missing app service");
    appService.bindings = {
      [APP_ALIAS_HOST_KEY]: "sandbox",
    };
    const qualified = parse(manifest("poly", "poly.cognidao.org").text) as {
      metadata: { annotations: Record<string, string> };
      containers: Record<string, unknown>;
    };
    qualified.metadata.annotations["cogni.dev/qualification-path"] =
      "/internal/qualify";
    qualified.metadata.annotations["cogni.dev/qualification-timeout-ms"] =
      "5000";
    qualified.containers.app = {
      ...(qualified.containers.app as object),
      image: ".",
    };
    qualified.containers.sandbox = {
      image: ".",
      resources: { limits: { cpu: "500m", memory: "512Mi" } },
      readinessProbe: { httpGet: { path: "/readyz", port: 8080 } },
    };
    expect(() =>
      resolveWorkloadDeclaration({
        workloadZone: WORKLOAD_ZONE,
        nodeSlug: "poly",
        catalogSlugs: ["poly"],
        repoSpecText: stringify(siblingRepo),
        manifests: [
          { path: ".cogni/workloads/poly.yaml", text: stringify(qualified) },
        ],
        nodeId: POLY_ID,
        env: "production",
        workload: "poly",
        pendingImage: `ghcr.io/cogni-dao/poly:sha-${"a".repeat(40)}`,
        sourceRepository: "cogni-dao/poly",
      })
    ).toThrow(
      expect.objectContaining({
        code: "workload_manifest_refused",
        message: expect.stringContaining(
          "sibling binding must target a different private service without conflicting env"
        ),
      })
    );
  });

  describe("route outputs as route bindings (task.5560)", () => {
    const withVariables = (
      variables: Record<string, string>,
      aliasHosts?: string[]
    ) => {
      const m = parse(
        manifest("poly", "poly.cognidao.org", aliasHosts).text
      ) as { containers: { app: { variables?: Record<string, string> } } };
      m.containers.app.variables = variables;
      return { path: ".cogni/workloads/poly.yaml", text: stringify(m) };
    };
    const resolve = (
      manifests: { path: string; text: string }[],
      env = "production",
      repoSpecText = specText()
    ) =>
      resolveWorkloadDeclaration({
        workloadZone: WORKLOAD_ZONE,
        nodeSlug: "poly",
        catalogSlugs: ["poly"],
        repoSpecText,
        manifests,
        nodeId: POLY_ID,
        env,
        workload: manifests[0]?.path.includes("sandbox") ? "sandbox" : "poly",
      });

    it("lowers ${resources.web.host|aliasHosts} to routeBindings with env-derived hosts, in every env", () => {
      for (const env of ["production", "preview", "candidate-a"]) {
        const w = resolve(
          [
            withVariables(
              {
                PUBLIC_HOST: "${resources.web.host}",
                [APP_ALIAS_HOST_KEY]: "${resources.web.aliasHosts}",
              },
              ["poly-us.cognidao.org"]
            ),
          ],
          env
        );
        expect(w.routeBindings).toEqual([
          { env: "PUBLIC_HOST", output: "host" },
          { env: APP_ALIAS_HOST_KEY, output: "aliasHosts" },
        ]);
        expect(w.env).not.toHaveProperty(APP_ALIAS_HOST_KEY);
        expect(w.env).not.toHaveProperty("PUBLIC_HOST");
        expect(w.expose).toEqual({
          http: {
            host: hostForEnv("poly.cognidao.org", env),
            aliasHosts: [hostForEnv("poly-us.cognidao.org", env)],
          },
        });
      }
      const plain = resolve([manifest("poly", "poly.cognidao.org")]);
      expect("routeBindings" in plain).toBe(false);
    });

    it("refuses aliasHosts on a single-host route and a literal APP_ALIAS_HOSTS", () => {
      expect(() =>
        resolve([withVariables({ ALIAS_HOSTS: "${resources.web.aliasHosts}" })])
      ).toThrow(expect.objectContaining({ code: "workload_manifest_refused" }));
      expect(() =>
        resolve([
          withVariables({ [APP_ALIAS_HOST_KEY]: "poly-us.cognidao.org" }, [
            "poly-us.cognidao.org",
          ]),
        ])
      ).toThrow(
        expect.objectContaining({
          code: "workload_manifest_refused",
          message: expect.stringContaining(APP_ALIAS_HOST_KEY),
        })
      );
    });

    it("refuses a route binding onto an operator-owned, secret or test-env key", () => {
      for (const key of [
        "DOMAIN",
        "MIGRATION_DIVERGENCE",
        "COGNI_EXCLUSIVE_EPOCH",
        "METRICS_TOKEN",
        "RELEASE_SHA",
        "DATABASE_URL",
        "AUTH_SECRET",
        "COGNI_TEST_ENV",
      ])
        expect(() =>
          resolve([withVariables({ [key]: "${resources.web.host}" })])
        ).toThrow(
          expect.objectContaining({
            code: "workload_manifest_refused",
            message: expect.stringContaining(key),
          })
        );
      expect(() =>
        resolve([
          withVariables({ [APP_ALIAS_HOST_KEY]: "${resources.web.host}" }, [
            "poly-us.cognidao.org",
          ]),
        ])
      ).toThrow(expect.objectContaining({ code: "workload_manifest_refused" }));
    });

    it("refuses route bindings on a worker workload", () => {
      const m = parse(
        manifest("sandbox", "poly-sandbox.cognidao.org").text
      ) as {
        containers: { app: { variables?: Record<string, string> } };
      };
      m.containers.app.variables = { PUBLIC_HOST: "${resources.web.host}" };
      expect(() =>
        resolve(
          [
            manifest("poly", "poly.cognidao.org"),
            { path: ".cogni/workloads/sandbox.yaml", text: stringify(m) },
          ].reverse(),
          "production",
          specText(true)
        )
      ).toThrow(
        expect.objectContaining({
          code: "workload_manifest_refused",
          message: expect.stringContaining("route outputs"),
        })
      );
    });
  });
});
