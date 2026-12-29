// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/node-deploy/sequencer.test`
 * Purpose: Prove the REAL blue/green state machine over fakes (payer, edge, store, clock): state up,
 *   v1 -> v2 -> v3 blue/green with ordering, failed proof, same-provider refusal, park-after-3,
 *   key hygiene, crash/ambiguity resolution, supersede, and reconcile loss handling (task.5400).
 * Side-effects: none
 */

import { describe, expect, it } from "vitest";
import type { NodeWorkloadSpec } from "@/ports";
import { PayerError } from "@/ports";
import { EdgeRouter } from "./edge";
import {
  accountUnfundedMarker,
  accountUnfundedSince,
  DEFAULT_SEQUENCER_CONFIG,
  NodeDeploySequencer,
  type SequencerConfig,
} from "./sequencer";
import {
  canaryApp,
  canaryDb,
  ENV,
  FakeChain,
  FakeClock,
  FakeDns,
  FakePayer,
  FakeProbe,
  MemoryLog,
  MemorySecrets,
  MemoryStore,
  NODE_ID,
  PUBLIC_HOST,
  SHA_1,
  SHA_2,
  SHA_3,
  WORKLOAD_ZONE,
} from "./testing";

const DB = { nodeId: NODE_ID, env: ENV, workload: "canary-db" };
const APP = { nodeId: NODE_ID, env: ENV, workload: "canary" };

function harness(
  cfg: Partial<SequencerConfig> = {},
  opts: { withEdge?: boolean } = {}
) {
  const events: string[] = [];
  const clock = new FakeClock();
  const store = new MemoryStore(clock);
  const payer = new FakePayer(events);
  const dns = new FakeDns(events);
  const probe = new FakeProbe(payer, dns, events);
  const secrets = new MemorySecrets();
  const chain = new FakeChain(payer);
  const log = new MemoryLog();
  const config: SequencerConfig = {
    ...DEFAULT_SEQUENCER_CONFIG,
    namespace: "cogni-production",
    environment: ENV,
    retainMs: 120_000,
    publicStreak: 1, // bug.5587: one public read per tick; sequencer.test.ts tests the 8-read streak
    ...cfg,
  };
  const deps = {
    store,
    payer,
    edge:
      opts.withEdge === false ? undefined : new EdgeRouter(dns, WORKLOAD_ZONE),
    probe,
    secrets,
    chain,
    clock,
    log,
    config,
  };
  const seq = new NodeDeploySequencer(deps);
  /** A new sequencer process over the same durable store (in-memory throttles start empty). */
  const restart = () => new NodeDeploySequencer(deps);
  const release = (w: NodeWorkloadSpec, sha: string) =>
    store.recordRelease({
      nodeId: NODE_ID,
      env: ENV,
      workload: w.name,
      sourceSha: sha,
      spec: w,
      createdBy: "test",
    });
  return {
    events,
    clock,
    store,
    payer,
    dns,
    probe,
    secrets,
    chain,
    log,
    seq,
    release,
    config,
    restart,
  };
}

type H = ReturnType<typeof harness>;

async function stateUp(h: H) {
  await h.release(canaryDb(), SHA_1);
  expect(await h.seq.step(DB)).toBe("driven");
}

async function deployApp(h: H, sha: string) {
  await h.release(canaryApp(), sha);
  return stepUntilSettled(h);
}

/** A new runner over the same durable state (store, payer, DNS) with none of the old one's memory. */
function restart(h: H) {
  return new NodeDeploySequencer({
    store: h.store,
    payer: h.payer,
    edge: new EdgeRouter(h.dns, WORKLOAD_ZONE),
    probe: h.probe,
    secrets: h.secrets,
    chain: h.chain,
    clock: h.clock,
    log: h.log,
    config: h.config,
  });
}

/**
 * bug.5587: a step makes ONE proof round or public read; step the workload `pollMs` apart (a tick) until
 * its newest attempt leaves `proving` / `proven`.
 */
async function stepUntilSettled(h: H, key = APP) {
  for (let i = 0; i < 10_000; i++) {
    const outcome = await h.seq.step(key);
    const phase = (await h.store.attemptsFor(key))[0]?.phase;
    if (phase !== "proving" && phase !== "proven") return outcome;
    h.clock.advance(h.config.pollMs);
  }
  throw new Error(`${key.workload} still proving`);
}

/**
 * story.5137: a past release of `workload` whose one attempt bound a lease on `provider` and was struck.
 * The desired release is left exactly as it was.
 */
async function pastStrike(
  h: H,
  provider: string,
  error = "proof_timeout: version 503",
  workload = "canary",
  lane: { nodeId?: string; env?: string } = {}
) {
  const desired = new Map(h.store.desired);
  const { release } = await h.store.recordRelease({
    nodeId: lane.nodeId ?? NODE_ID,
    env: lane.env ?? ENV,
    workload,
    sourceSha: SHA_2,
    spec: canaryApp(),
    createdBy: "test",
  });
  h.store.desired.clear();
  for (const [k, v] of desired) h.store.desired.set(k, v);
  const a = await h.store.insertAttempt(
    release.id,
    (n) => `past:${release.id}:${n}`
  );
  await h.store.updateAttempt(a.id, {
    phase: "failed",
    externalName: `past-${a.id}`,
    provider,
    error,
  });
  return release.id;
}

/** bug.5586: one more attempt of an existing past release, on `provider`, in `phase`. */
async function pastAttempt(
  h: H,
  releaseId: string,
  provider: string,
  phase: "retired" | "active" | "failed",
  error?: string
) {
  const a = await h.store.insertAttempt(
    releaseId,
    (n) => `past:${releaseId}:${n}`
  );
  await h.store.updateAttempt(a.id, {
    phase,
    externalName: `past-${a.id}`,
    provider,
    ...(error ? { error } : {}),
  });
}

describe("state workload", () => {
  it("creates the state lease once, proves tls, goes active, mints its password once", async () => {
    const h = harness();
    await stateUp(h);
    const [a] = await h.store.attemptsFor(DB);
    expect(a?.phase).toBe("active");
    expect(a?.endpoints[0]).toMatch(/^tcp:\/\//);
    expect(h.secrets.created).toHaveLength(1);
    const req = h.payer.createRequests[0];
    expect(req?.spec.services[0]?.env?.POSTGRES_PASSWORD).toMatch(/^pw-1/);
    expect(req?.spec.services[0]?.expose).toEqual([
      { port: 5432, as: 5432, global: true },
    ]);
    expect(req?.spec.services[0]?.volumes?.[0]?.mountPath).toBe(
      "/var/lib/postgresql/data"
    );
    // idempotent: another step creates nothing
    expect(await h.seq.step(DB)).toBe("converged");
    expect(h.payer.createRequests).toHaveLength(1);
  });

  it("is NEVER auto-replaced when its lease is lost; reconcile only alerts", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.byDseq("1001").state = "closed";
    expect(await h.seq.reconcile(DB)).toBe("lost_state_alert");
    expect(h.log.alerts()).toContain("state_lease_lost");
    expect(await h.seq.step(DB)).toBe("state_protected");
    expect(h.payer.createRequests).toHaveLength(1);
  });

  it("a state release is not recreated when a later release is recorded over a live lease", async () => {
    const h = harness();
    await stateUp(h);
    await h.release(canaryDb({ memoryMi: 1024 }), SHA_2);
    expect(await h.seq.step(DB)).toBe("state_protected");
    expect(h.payer.liveLeases()).toHaveLength(1);
  });
});

describe("app deploy", () => {
  it("waits (consumes no attempt) until its state workload is active", async () => {
    const h = harness();
    expect(await deployApp(h, SHA_1)).toBe("waiting_dependency");
    expect(h.payer.createRequests).toHaveLength(0);
    expect(await h.store.attemptsFor(APP)).toHaveLength(0);
  });

  it("first deploy: binding + RELEASE_SHA injected, host accepted, edge moved, public readback, active", async () => {
    const h = harness({ publicStreak: 8 });
    await stateUp(h);
    expect(await deployApp(h, SHA_1)).toBe("driven");
    const req = h.payer.createRequests.at(-1);
    const svc = req?.spec.services[0];
    expect(svc?.env?.RELEASE_SHA).toBe(SHA_1);
    expect(svc?.env?.DATABASE_URL).toMatch(
      /^postgres:\/\/postgres:pw-1-s3cr3t%2Fwith%2Bchars@provider-1\.example:31001\/postgres\?sslmode=require$/
    );
    expect(svc?.expose).toEqual([
      { port: 8080, as: 80, global: true, hosts: [PUBLIC_HOST] },
    ]);
    const [a] = await h.store.attemptsFor(APP);
    expect(a?.phase).toBe("active");
    const rec = [...h.dns.records.values()][0];
    expect(rec).toMatchObject({
      name: PUBLIC_HOST,
      type: "CNAME",
      proxied: true,
      content: "ingress-1002.provider-2.example",
    });
    expect(h.probe.publicReads).toHaveLength(8);
  });

  it("v1 -> v2 -> v3: green proven before the edge moves, blue retained then closed + confirmed", async () => {
    const h = harness();
    await stateUp(h);
    await deployApp(h, SHA_1);
    h.events.length = 0;

    expect(await deployApp(h, SHA_2)).toBe("driven");
    const idxCreate = h.events.indexOf("payer.create:1003");
    const idxIdentity = h.events.indexOf("dns.zone_identity");
    const idxMove = h.events.indexOf("dns.update");
    const idxFirstPublic = h.events.indexOf("public.read");
    expect(idxIdentity).toBeGreaterThanOrEqual(0);
    expect(idxCreate).toBeGreaterThan(idxIdentity);
    expect(idxMove).toBeGreaterThan(idxCreate);
    expect(idxFirstPublic).toBeGreaterThan(idxMove);
    // blue (1002) is still alive: retention window has not elapsed
    expect(h.payer.byDseq("1002").state).toBe("active");
    let attempts = await h.store.attemptsFor(APP);
    expect(attempts.map((a) => a.phase)).toEqual(["active", "retiring"]);
    expect(h.payer.byDseq("1003").provider).not.toBe(
      h.payer.byDseq("1002").provider
    );

    // before retention: step is converged and leaves blue alone
    expect(await h.seq.step(APP)).toBe("converged");
    expect(h.payer.byDseq("1002").state).toBe("active");

    h.clock.advance(h.config.retainMs + 1);
    expect(await h.seq.step(APP)).toBe("converged");
    expect(h.payer.byDseq("1002").state).toBe("closed");
    attempts = await h.store.attemptsFor(APP);
    expect(attempts.map((a) => a.phase)).toEqual(["active", "retired"]);
    expect(h.events.filter((e) => e === "payer.delete:1002")).toHaveLength(1);

    // v3
    expect(await deployApp(h, SHA_3)).toBe("driven");
    h.clock.advance(h.config.retainMs + 1);
    await h.seq.step(APP);
    expect(
      h.payer
        .liveLeases()
        .map((l) => l.dseq)
        .sort()
    ).toEqual(["1001", "1004"]);
    expect([...h.dns.records.values()][0]?.content).toBe(
      "ingress-1004.provider-4.example"
    );
    expect(h.log.steps()).toEqual(
      expect.arrayContaining([
        "edge_moved:ok",
        "public_readback:ok",
        "old_closed:ok",
      ])
    );
  });

  it("a failed proof closes the NEW lease, leaves blue serving and the edge untouched", async () => {
    const h = harness();
    await stateUp(h);
    await deployApp(h, SHA_1);
    const before = [...h.dns.records.values()][0]?.content;
    h.dns.ops.length = 0;
    h.payer.onLease = (l) => {
      l.serveSha = "f".repeat(40); // green serves the WRONG sha
    };
    await deployApp(h, SHA_2);
    const attempts = await h.store.attemptsFor(APP);
    expect(attempts[0]?.phase).toBe("failed");
    expect(attempts[0]?.error).toMatch(/proof_timeout/);
    expect(h.payer.byDseq("1003").state).toBe("closed");
    expect(h.payer.byDseq("1002").state).toBe("active");
    expect(h.dns.ops).toEqual([]);
    expect([...h.dns.records.values()][0]?.content).toBe(before);
    // the proof deadline was 10 minutes from lease creation
    const failedAt = attempts[0]?.updatedAt.getTime() ?? 0;
    const leasedAt = attempts[0]?.leasedAt?.getTime() ?? 0;
    expect(failedAt - leasedAt).toBeGreaterThanOrEqual(h.config.proofMs);
  });

  it("bug.5587: a pending proof does not hold the next tick; another workload converges while it proves, and the proof still fails at its bound", async () => {
    const h = harness();
    await stateUp(h);
    await deployApp(h, SHA_1);
    h.payer.onLease = (l) => {
      if (l.env.RELEASE_SHA === SHA_2) l.serveSha = "f".repeat(40); // A's green never proves
    };
    // Workload B's release arrives while A proves (A's first proof probe).
    const DB2 = { ...DB, workload: "canary-db-2" };
    const probe = h.probe.hostRouted.bind(h.probe);
    let bRecorded = false;
    h.probe.hostRouted = async (ingress, host, path) => {
      if (!bRecorded) {
        bRecorded = true;
        await h.release(canaryDb({ name: "canary-db-2" }), SHA_1);
      }
      return probe(ingress, host, path);
    };
    await h.release(canaryApp(), SHA_2);
    await h.seq.tick(); // A: create, lease, ONE probe round; B is recorded meanwhile
    await h.seq.tick(); // B converges on the very next tick
    const a = (await h.store.attemptsFor(APP))[0];
    const b = (await h.store.attemptsFor(DB2))[0];
    expect(b?.phase).toBe("active");
    expect(a?.phase).toBe("proving");
    const leasedAt = a?.leasedAt?.getTime() ?? 0;
    expect(h.clock.now() - leasedAt).toBeLessThan(h.config.proofMs);
    // A keeps proving tick by tick and still fails proof_timeout at its durable bound.
    await stepUntilSettled(h);
    const failed = (await h.store.attemptsFor(APP))[0];
    expect(failed?.id).toBe(a?.id);
    expect(failed?.error).toMatch(/^proof_timeout: version 200/);
    expect(
      (failed?.updatedAt.getTime() ?? 0) - leasedAt
    ).toBeGreaterThanOrEqual(h.config.proofMs);
    expect(h.payer.byDseq("1002").state).toBe("active"); // blue serves throughout
  });

  it("bug.5587: a pending public readback does not hold the next tick; activation still waits for the full streak", async () => {
    const h = harness({ publicStreak: 8 });
    await stateUp(h);
    await deployApp(h, SHA_1); // blue: lease 1002
    h.probe.publicReads.length = 0;
    h.probe.publicStaleReads = 5;
    h.probe.stale = "ingress-1002.provider-2.example"; // blue still answers the public host
    await h.release(canaryApp(), SHA_2);
    const start = h.clock.now();
    await h.seq.tick(); // A: create, prove, edge moved, ONE public read
    const DB2 = { ...DB, workload: "canary-db-2" };
    await h.release(canaryDb({ name: "canary-db-2" }), SHA_1);
    await h.seq.tick(); // B converges on the next tick while A's readback is pending
    expect((await h.store.attemptsFor(DB2))[0]?.phase).toBe("active");
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("proven");
    expect([...h.dns.records.values()][0]?.content).toBe(
      "ingress-1003.provider-3.example"
    );
    expect(h.payer.byDseq("1002").state).toBe("active"); // blue not retired before the streak
    expect(h.clock.now() - start).toBeLessThan(h.config.publicMs);
    await stepUntilSettled(h);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("active");
    expect(h.probe.publicReads).toHaveLength(5 + 8); // stale reads, then 8 consecutive exact reads
  });

  it("bug.5587 review B1: a restart between the edge move and the readback never closes green while the edge may point at it", async () => {
    const h = harness({ publicStreak: 8 });
    await stateUp(h);
    await deployApp(h, SHA_1); // blue: lease 1002
    const blueTarget = "ingress-1002.provider-2.example";
    const greenTarget = "ingress-1003.provider-3.example";
    await h.release(canaryApp(), SHA_2);
    await h.seq.step(APP); // green proven, edge moved, 1 of 8 public reads
    const green = (await h.store.attemptsFor(APP))[0];
    expect(green?.phase).toBe("proven");
    expect([...h.dns.records.values()][0]?.content).toBe(greenTarget);
    // The runner restarts (its memory is gone) and every DNS write now fails: the re-point AND the restore.
    const restarted = restart(h);
    const update = h.dns.update.bind(h.dns);
    let dnsDown = true;
    h.dns.update = async (id, input) => {
      if (dnsDown) throw new Error("dns write down");
      return update(id, input);
    };
    await restarted.step(APP);
    const phaseOfGreen = async () =>
      (await h.store.attemptsFor(APP)).find((a) => a.id === green?.id)?.phase;
    expect(await phaseOfGreen()).toBe("proven"); // NOT closed while the edge points at it
    expect(h.payer.byDseq("1003").state).toBe("active");
    expect([...h.dns.records.values()][0]?.content).toBe(greenTarget);
    expect(h.log.alerts()).toContain("edge_restore_failed");
    // The next tick retries only the restore; once it lands, green is closed and blue serves.
    dnsDown = false;
    await restarted.step(APP);
    expect([...h.dns.records.values()][0]?.content).toBe(blueTarget);
    expect(await phaseOfGreen()).toBe("failed");
    expect(h.payer.byDseq("1003").state).toBe("closed");
    expect(h.payer.byDseq("1002").state).toBe("active");
    expect(
      (await h.store.attemptsFor(APP)).find((a) => a.id === green?.id)?.error
    ).toMatch(/^cutover_failed: dns write down/);
  });

  it("bug.5587 re-review N1: a decided rollback is durable; a restarted runner never re-points the edge at the failed green", async () => {
    const h = harness({ publicStreak: 8, publicMs: 20_000 });
    await stateUp(h);
    await deployApp(h, SHA_1); // blue: lease 1002
    const blueTarget = "ingress-1002.provider-2.example";
    const greenTarget = "ingress-1003.provider-3.example";
    h.probe.publicStaleReads = 1_000;
    h.probe.stale = "ingress-9999.nowhere.example"; // the public host never serves green's sha
    await h.release(canaryApp(), SHA_2);
    await h.seq.step(APP); // green proven, edge moved
    const green = (await h.store.attemptsFor(APP))[0];
    expect([...h.dns.records.values()][0]?.content).toBe(greenTarget);
    // DNS writes fail from now on; every attempted target is recorded.
    const update = h.dns.update.bind(h.dns);
    const writes: string[] = [];
    let dnsDown = true;
    h.dns.update = async (id, input) => {
      writes.push(input.content);
      if (dnsDown) throw new Error("dns write down");
      return update(id, input);
    };
    const greenRow = async () =>
      (await h.store.attemptsFor(APP)).find((a) => a.id === green?.id);
    for (let i = 0; i < 20; i++) {
      h.clock.advance(h.config.pollMs);
      await h.seq.step(APP);
      if ((await greenRow())?.error?.startsWith("rollback_pending: ")) break;
    }
    // The readback window passed: rollback decided on the attempt, restore failed, green kept.
    expect((await greenRow())?.phase).toBe("proven");
    expect((await greenRow())?.error).toMatch(
      /^rollback_pending: cutover_failed: public host/
    );
    expect(h.payer.byDseq("1003").state).toBe("active");
    expect(h.log.alerts()).toContain("edge_restore_failed");
    // A new runner (no memory) retries ONLY the restore: it never writes green's target again.
    writes.length = 0;
    const restarted = restart(h);
    await restarted.step(APP);
    expect(writes).toEqual([blueTarget]);
    expect((await greenRow())?.phase).toBe("proven");
    dnsDown = false;
    await restarted.step(APP);
    expect(writes).toEqual([blueTarget, blueTarget]);
    expect([...h.dns.records.values()][0]?.content).toBe(blueTarget);
    expect((await greenRow())?.phase).toBe("failed");
    expect((await greenRow())?.error).toMatch(/^cutover_failed: public host/);
    expect(h.payer.byDseq("1003").state).toBe("closed");
    expect(h.payer.byDseq("1002").state).toBe("active");
  });

  it("bug.5587 re-review N3: after a restart an unreadable edge counts as pointing at green; blue is restored before green closes", async () => {
    const h = harness({ publicStreak: 8 });
    await stateUp(h);
    await deployApp(h, SHA_1);
    const blueTarget = "ingress-1002.provider-2.example";
    await h.release(canaryApp(), SHA_2);
    await h.seq.step(APP); // green proven, edge moved
    const green = (await h.store.attemptsFor(APP))[0];
    // The edge cannot be read twice: the restarted re-point's read, then rollBack's own read.
    const find = h.dns.findByName.bind(h.dns);
    let unreadable = 2;
    h.dns.findByName = async (name) => {
      if (unreadable-- > 0) throw new Error("edge read down");
      return find(name);
    };
    await restart(h).step(APP);
    expect([...h.dns.records.values()][0]?.content).toBe(blueTarget);
    const row = (await h.store.attemptsFor(APP)).find(
      (a) => a.id === green?.id
    );
    expect(row?.phase).toBe("failed");
    expect(row?.error).toMatch(/^cutover_failed: edge read down/);
    expect(h.payer.byDseq("1003").state).toBe("closed");
    expect(h.payer.byDseq("1002").state).toBe("active");
  });

  it("bug.5587: an unconfirmed close does not hold the next tick", async () => {
    const h = harness();
    await stateUp(h);
    await deployApp(h, SHA_1);
    h.payer.onLease = (l) => {
      if (l.env.RELEASE_SHA === SHA_2) l.serveSha = "f".repeat(40);
    };
    h.payer.failDelete = true;
    await deployApp(h, SHA_2); // A's green fails its proof and its close is not confirmed
    const a = (await h.store.attemptsFor(APP))[0];
    expect(a?.phase).toBe("closing");
    const DB2 = { ...DB, workload: "canary-db-2" };
    await h.release(canaryDb({ name: "canary-db-2" }), SHA_1);
    const start = h.clock.now();
    await h.seq.tick();
    expect((await h.store.attemptsFor(DB2))[0]?.phase).toBe("active");
    expect(
      (await h.store.attemptsFor(APP)).find((x) => x.id === a?.id)?.phase
    ).toBe("closing");
    expect(h.clock.now()).toBe(start); // no in-step close window ran
    h.payer.failDelete = false;
    h.clock.advance(h.config.closeConfirmMs); // the close is re-sent once per window
    await h.seq.step(APP);
    expect(
      (await h.store.attemptsFor(APP)).find((x) => x.id === a?.id)?.phase
    ).toBe("failed");
    expect(h.payer.byDseq("1003").state).toBe("closed");
  });

  it("bug.5587: the host_not_routed window survives across ticks and a restart only delays it", async () => {
    const h = harness();
    await stateUp(h);
    await deployApp(h, SHA_1);
    h.payer.onLease = (l) => {
      if (l.provider === "provider-3") l.routeStatus = () => 404;
    };
    await h.release(canaryApp(), SHA_2);
    await h.seq.step(APP); // first 404 starts the window
    h.clock.advance(h.config.hostNotRoutedMs - 1);
    await h.seq.step(APP);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("proving");
    // A restarted sequencer has no window yet: it never strikes early.
    const restarted = restart(h);
    h.clock.advance(1);
    await restarted.step(APP); // window restarts here
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("proving");
    h.clock.advance(h.config.hostNotRoutedMs);
    await restarted.step(APP);
    const failed = (await h.store.attemptsFor(APP))[0];
    expect(failed?.phase).toBe("failed");
    expect(failed?.error).toMatch(/^host_not_routed: version 404/);
  });

  it("bug.5569: /version 404 for 60s (host not routed) fails host_not_routed fast; green closed, blue and edge untouched; the provider is excluded next", async () => {
    const h = harness();
    await stateUp(h);
    await deployApp(h, SHA_1); // blue: lease 1002 on provider-2
    const before = [...h.dns.records.values()][0]?.content;
    h.dns.ops.length = 0;
    h.payer.onLease = (l) => {
      if (l.provider === "provider-3") l.routeStatus = () => 404;
    };
    await deployApp(h, SHA_2);
    const failed = (await h.store.attemptsFor(APP))[0];
    expect(failed?.phase).toBe("failed");
    expect(failed?.error).toMatch(/^host_not_routed: version 404/);
    expect(failed?.provider).toBe("provider-3");
    const leasedAt = failed?.leasedAt?.getTime() ?? 0;
    const spent = (failed?.updatedAt.getTime() ?? 0) - leasedAt;
    expect(spent).toBeGreaterThanOrEqual(h.config.hostNotRoutedMs);
    expect(spent).toBeLessThan(h.config.proofMs);
    expect(h.payer.byDseq("1003").state).toBe("closed");
    expect(h.payer.byDseq("1002").state).toBe("active");
    expect(h.dns.ops).toEqual([]);
    expect([...h.dns.records.values()][0]?.content).toBe(before);
    expect(
      h.log.lines.some(
        (l) =>
          l.msg === "node_deploy_provider_strike" &&
          l.fields.outcome === "host_not_routed"
      )
    ).toBe(true);
    // the next attempt of the release excludes the unrouted provider (and blue's)
    await h.seq.step(APP);
    const next = h.payer.createRequests.at(-1);
    expect(next?.excludeProviders).toEqual(
      expect.arrayContaining(["provider-2", "provider-3"])
    );
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("active");
  });

  it("bug.5569: a 404 run broken by any other answer keeps the full proof window; 503-then-200 still proves", async () => {
    const h = harness();
    await stateUp(h);
    await deployApp(h, SHA_1);
    // 404 for 15 probes (45s), one 503, 404 again for 15, then 503 until ~5 min, then serving.
    h.payer.onLease = (l) => {
      if (l.provider === "provider-3")
        l.routeStatus = (n) =>
          n <= 15 || (n > 16 && n <= 31) ? 404 : n <= 100 ? 503 : undefined;
    };
    await deployApp(h, SHA_2);
    const green = (await h.store.attemptsFor(APP))[0];
    expect(green?.provider).toBe("provider-3");
    expect(green?.phase).toBe("active");
    expect(green?.error ?? "").not.toMatch(/host_not_routed/);
  });

  it("a green lease that lands on blue's provider is a failed proof and is closed", async () => {
    const h = harness();
    await stateUp(h);
    await deployApp(h, SHA_1); // lease 1002 on provider-2
    h.payer.providerFor = () => "provider-2"; // green also lands on provider-2
    h.dns.ops.length = 0;
    await deployApp(h, SHA_2);
    const attempts = await h.store.attemptsFor(APP);
    expect(attempts[0]?.error).toBe("same_provider_as_blue");
    expect(h.payer.byDseq("1003").state).toBe("closed");
    expect(h.payer.byDseq("1002").state).toBe("active");
    expect(h.dns.ops).toEqual([]);
  });

  it("story.5174: a green avoids a still-retiring lease's provider, which keeps its claim on the host", async () => {
    const h = harness();
    await stateUp(h);
    await deployApp(h, SHA_1); // blue on provider-2
    await deployApp(h, SHA_2); // green becomes blue; SHA_1's lease retires but stays open
    const lane = await h.store.attemptsFor(APP);
    const retiring = lane.find((a) => a.phase === "retiring");
    const blue = lane.find((a) => a.phase === "active");
    expect(retiring?.provider).toBeDefined();
    expect(blue?.provider).not.toBe(retiring?.provider);
    const before = h.payer.createRequests.length;
    h.payer.providerFor = () => retiring?.provider ?? "none"; // the market offers the retiring provider
    await deployApp(h, SHA_3);
    const req = h.payer.createRequests
      .slice(before)
      .find((r) => r.spec.name === "canary");
    expect(req?.excludeProviders).toEqual(
      expect.arrayContaining([blue?.provider, retiring?.provider])
    );
    const green = (await h.store.attemptsFor(APP))[0];
    expect(green?.error ?? "").not.toMatch(/host_not_routed/);
  });

  it("refuses an http app BEFORE paying when no edge is configured", async () => {
    const h = harness({}, { withEdge: false });
    await stateUp(h);
    await deployApp(h, SHA_1);
    expect(h.payer.createRequests).toHaveLength(1); // only the state lease
    const attempts = await h.store.attemptsFor(APP);
    expect(attempts[0]?.error).toBe("edge_not_configured");
  });

  it("cutover failure (public host never serves the sha) restores blue's target and closes green", async () => {
    const h = harness({ publicMs: 20_000 });
    await stateUp(h);
    await deployApp(h, SHA_1);
    const blueTarget = [...h.dns.records.values()][0]?.content;
    // green proves through its ingress but the public edge keeps serving something else
    h.probe.publicStaleReads = 1_000;
    h.probe.stale = "ingress-9999.nowhere.example";
    await deployApp(h, SHA_2);
    const attempts = await h.store.attemptsFor(APP);
    expect(attempts[0]?.phase).toBe("failed");
    expect(attempts[0]?.error).toMatch(/cutover_failed/);
    expect(h.payer.byDseq("1003").state).toBe("closed");
    expect(h.payer.byDseq("1002").state).toBe("active");
    expect([...h.dns.records.values()][0]?.content).toBe(blueTarget);
    expect(h.dns.ops.at(-1)).toContain(blueTarget);
  });

  it("an unchanged streak requirement: one stale read mid-streak resets it", async () => {
    const h = harness({ publicStreak: 8 });
    await stateUp(h);
    await deployApp(h, SHA_1);
    h.probe.publicReads.length = 0;
    h.probe.publicStaleReads = 3;
    h.probe.stale = "ingress-1002.provider-2.example"; // blue still answers the first 3 reads
    await deployApp(h, SHA_2);
    // 3 stale reads (old sha) then 8 consecutive exact reads
    expect(h.probe.publicReads).toHaveLength(11);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("active");
  });
});

/** Moves every retiring app attempt to `retired`, as its `old_closed` would. */
async function retireAll(h: ReturnType<typeof harness>): Promise<void> {
  for (const a of await h.store.attemptsFor(APP))
    if (a.phase === "retiring")
      await h.store.updateAttempt(a.id, { phase: "retired" });
}

describe("provider exclusion and alert hygiene", () => {
  it("tells the payer to avoid blue's provider and every bound state provider for a create", async () => {
    const h = harness();
    await stateUp(h);
    await deployApp(h, SHA_1);
    const first = h.payer.createRequests.filter(
      (r) => r.spec.name === "canary"
    );
    // first deploy: no blue yet, but the bound state lease (provider-1) is still excluded
    expect(first[0]?.excludeProviders).toEqual(["provider-1"]);
    await deployApp(h, SHA_2);
    const second = h.payer.createRequests.filter(
      (r) => r.spec.name === "canary"
    );
    // blue first, then the state provider, deduped
    expect(second[1]?.excludeProviders).toEqual(["provider-2", "provider-1"]);
  });

  it("HAIRPIN_RULE: an app bound to a state on provider P never sends a create that allows P", async () => {
    const h = harness();
    await stateUp(h);
    const stateProvider = (await h.store.attemptsFor(DB))[0]?.provider;
    expect(stateProvider).toBe("provider-1");
    // every attempt (failed retries, then a later release) excludes the state's provider
    h.payer.onLease = (l) => {
      l.serveSha = "f".repeat(40);
    };
    await h.release(canaryApp(), SHA_1);
    await stepUntilSettled(h); // bug.5587: a failed proof spans ticks
    await stepUntilSettled(h);
    h.payer.onLease = undefined;
    await deployApp(h, SHA_2);
    const appCreates = h.payer.createRequests.filter(
      (r) => r.spec.name === "canary"
    );
    expect(appCreates.length).toBeGreaterThanOrEqual(3);
    for (const req of appCreates)
      expect(req.excludeProviders).toContain(stateProvider);
    // a state workload has no bindings: it excludes nothing
    expect(
      h.payer.createRequests.find((r) => r.spec.name === "canary-db")
        ?.excludeProviders
    ).toBeUndefined();
    // the exclusion is logged as a step with the list, and persisted on the attempt
    const logged = h.log.lines.find(
      (l) =>
        l.msg === "node_deploy_step" && l.fields.step === "providers_excluded"
    );
    expect(logged?.fields.providers).toEqual(["provider-1"]);
    const attempts = await h.store.attemptsFor(APP);
    const first = attempts[attempts.length - 1];
    expect(
      first?.steps.find((st) => st.step === "providers_excluded")?.reason
    ).toBe("provider-1");
  });

  it("dedupes exclusions and never exceeds the wire's 16", async () => {
    const h = harness();
    await stateUp(h);
    await deployApp(h, SHA_1);
    // blue sits on the state's provider: one entry, not two
    h.payer.providerFor = () => "provider-1";
    await deployApp(h, SHA_2);
    const req = h.payer.createRequests.filter(
      (r) => r.spec.name === "canary"
    )[1];
    expect(req?.excludeProviders).toEqual(["provider-2", "provider-1"]);
    expect(new Set(req?.excludeProviders).size).toBe(
      req?.excludeProviders?.length
    );
    expect(req?.excludeProviders?.length ?? 0).toBeLessThanOrEqual(16);
  });

  it("bug.5569: a provider that bound a lease and failed proof is excluded from the next attempt of the same release, with blue's provider", async () => {
    const h = harness();
    await stateUp(h); // provider-1
    await deployApp(h, SHA_1); // blue on provider-2
    h.payer.onLease = (l) => {
      l.serveSha = "f".repeat(40); // attempt 1 of SHA_2 binds a lease and fails proof
    };
    await deployApp(h, SHA_2);
    const failed = (await h.store.attemptsFor(APP)).find(
      (a) => a.phase === "failed"
    );
    expect(failed?.provider).toBeTruthy();
    const failedProvider = failed?.provider as string;
    h.payer.onLease = undefined;
    await h.seq.step(APP); // attempt 2 of the same release
    const reqs = h.payer.createRequests.filter((r) => r.spec.name === "canary");
    const second = reqs.at(-1)?.excludeProviders ?? [];
    expect(second).toContain(failedProvider);
    expect(second).toContain("provider-2");
    expect(second).toContain("provider-1");
    // the first attempt of SHA_2 did not exclude the provider it was about to land on
    expect(reqs.at(-2)?.excludeProviders ?? []).not.toContain(failedProvider);
  });

  it("bug.5569: providers of a different release are not excluded", async () => {
    const h = harness();
    await stateUp(h);
    await deployApp(h, SHA_1);
    h.payer.onLease = (l) => {
      l.serveSha = "f".repeat(40);
    };
    await deployApp(h, SHA_2); // SHA_2 attempt fails on some provider P
    const failedProvider = (await h.store.attemptsFor(APP)).find(
      (a) => a.phase === "failed"
    )?.provider as string;
    h.payer.onLease = undefined;
    await h.release(canaryApp(), SHA_3); // a newer release supersedes SHA_2
    await h.seq.step(APP);
    const last = h.payer.createRequests
      .filter((r) => r.spec.name === "canary")
      .at(-1);
    expect(last?.excludeProviders ?? []).not.toContain(failedProvider);
  });

  describe("story.5137: LANE_MEMORY remembers providers struck twice in 24h", () => {
    /** blue on provider-2 (state on provider-1); then `strikes`; then a new release's first create. */
    async function newReleaseAfter(h: H, strikes: () => Promise<void>) {
      await stateUp(h);
      await deployApp(h, SHA_1);
      await strikes();
      const before = h.payer.createRequests.length;
      await deployApp(h, SHA_3);
      const first = h.payer.createRequests[before];
      const line = h.log.lines.findLast(
        (l) =>
          l.msg === "node_deploy_step" && l.fields.step === "providers_excluded"
      );
      return { exclude: first?.excludeProviders ?? [], line };
    }

    it("(a) two prior releases struck X on this lane: the new release's first create excludes X, logged as memory", async () => {
      const h = harness();
      const { exclude, line } = await newReleaseAfter(h, async () => {
        await pastStrike(h, "provider-x", "proof_timeout: version 503");
        await pastStrike(h, "provider-x", "host_not_routed: version 404");
      });
      expect(exclude).toEqual(["provider-2", "provider-1", "provider-x"]);
      expect(line?.fields.remembered).toEqual(["provider-x"]);
      expect(String(line?.fields.reason)).toContain("memory: provider-x");
    });

    it("(b) one strike, or two with one older than 24h: not excluded", async () => {
      const h = harness();
      const { exclude, line } = await newReleaseAfter(h, async () => {
        await pastStrike(h, "provider-x");
        h.clock.advance(25 * 60 * 60_000);
        await pastStrike(h, "provider-x");
        await pastStrike(h, "provider-y"); // a lone strike
      });
      expect(exclude).not.toContain("provider-x");
      expect(exclude).not.toContain("provider-y");
      expect(line?.fields.remembered).toEqual([]);
    });

    it("(c) strikes on ANOTHER lane do not count; other errors do not count", async () => {
      const h = harness();
      const { exclude } = await newReleaseAfter(h, async () => {
        await pastStrike(h, "provider-x", undefined, "other-app");
        await pastStrike(h, "provider-x", undefined, "other-app");
        await pastStrike(h, "provider-z", "lease_not_ready");
        await pastStrike(h, "provider-z", "lease_not_ready");
      });
      expect(exclude).not.toContain("provider-x");
      expect(exclude).not.toContain("provider-z");
    });

    it("(d) blue's provider is never excluded by memory, even with no blue passed", async () => {
      const h = harness();
      let noBlue: string[] = [];
      const { exclude, line } = await newReleaseAfter(h, async () => {
        await pastStrike(h, "provider-2");
        await pastStrike(h, "provider-2");
        // Asked with NO blue (e.g. blue's lease was lost): memory still skips blue's provider.
        const { release } = await h.store.recordRelease({
          nodeId: NODE_ID,
          env: ENV,
          workload: "canary",
          sourceSha: SHA_2,
          spec: canaryApp(),
          createdBy: "test",
        });
        const seq = h.seq as unknown as {
          exclusion(
            k: typeof APP,
            r: typeof release,
            b: undefined,
            f: boolean
          ): Promise<{ providers: string[] }>;
        };
        noBlue = (await seq.exclusion(APP, release, undefined, true)).providers;
      });
      expect(noBlue).toEqual(["provider-1"]);
      expect(exclude).toEqual(["provider-2", "provider-1"]); // HAIRPIN_RULE, not memory
      expect(line?.fields.remembered).toEqual([]);
    });

    it("caps the memory so the whole exclusion stays within the wire's 16", async () => {
      const h = harness();
      const { exclude, line } = await newReleaseAfter(h, async () => {
        for (let i = 0; i < 20; i++) {
          await pastStrike(h, `provider-m${i}`);
          await pastStrike(h, `provider-m${i}`);
        }
      });
      expect(exclude).toHaveLength(16);
      expect(exclude.slice(0, 2)).toEqual(["provider-2", "provider-1"]);
      expect(line?.fields.remembered).toHaveLength(14);
    });

    it("NO LOCKOUT: a provider that served the lane in 24h is never remembered (retired, and lost with no blue)", async () => {
      const h = harness();
      await stateUp(h); // provider-1
      await deployApp(h, SHA_1); // provider-2
      await deployApp(h, SHA_2); // provider-3 active, provider-2 retiring
      await retireAll(h); // provider-2 retired: it no longer holds the host (story.5174)
      await pastStrike(h, "provider-2");
      await pastStrike(h, "provider-2");
      await pastStrike(h, "provider-3");
      await pastStrike(h, "provider-3");
      const blue = (await h.store.attemptsFor(APP)).find(
        (a) => a.phase === "active"
      );
      expect(blue?.provider).toBe("provider-3");
      await h.store.updateAttempt(blue?.id ?? "", { phase: "lost" }); // no blue now
      const before = h.payer.createRequests.length;
      await deployApp(h, SHA_3);
      const exclude = h.payer.createRequests[before]?.excludeProviders ?? [];
      expect(exclude).not.toContain("provider-2");
      expect(exclude).not.toContain("provider-3");
      expect(exclude).toEqual(["provider-1"]); // HAIRPIN state only
    });

    it("NO LOCKOUT: memory never excludes the last admitted provider (appProviders)", async () => {
      const h = harness({ appProviders: ["provider-x", "provider-y"] });
      const { exclude, line } = await newReleaseAfter(h, async () => {
        for (const p of ["provider-x", "provider-y"]) {
          await pastStrike(h, p);
          await pastStrike(h, p);
        }
      });
      // both admitted providers struck twice: memory takes one, the last one stays open
      const admitted = exclude.filter(
        (p) => p === "provider-x" || p === "provider-y"
      );
      expect(admitted).toHaveLength(1);
      expect(line?.fields.remembered).toEqual(admitted);
    });

    describe("bug.5586: FLEET_HOST_MEMORY excludes a CONFIRMED host_not_routed provider from every lane after ONE strike", () => {
      const OTHER_NODE = "11111111-2222-4333-8444-555555555555";
      const HNR = "host_not_routed: version 404 for 60s";

      /** A host_not_routed strike on `lane`, CONFIRMED: the same release later served on `confirmOn`. */
      async function confirmedStrike(
        h: H,
        provider: string,
        lane: { nodeId?: string; env?: string } = { nodeId: OTHER_NODE },
        confirmOn = "provider-ok"
      ) {
        const releaseId = await pastStrike(h, provider, HNR, "app", lane);
        await pastAttempt(h, releaseId, confirmOn, "retired");
        return releaseId;
      }

      for (const [name, lane] of [
        ["ANOTHER node's lane", { nodeId: OTHER_NODE }],
        ["ANOTHER env of this node", { env: "preview" }],
      ] as const)
        it(`a confirmed strike on ${name}: this lane's first create excludes it, logged as fleet with the confirming release`, async () => {
          const h = harness();
          let releaseId = "";
          const { exclude, line } = await newReleaseAfter(h, async () => {
            releaseId = await confirmedStrike(h, "provider-aes", lane);
          });
          expect(exclude).toEqual(["provider-2", "provider-1", "provider-aes"]);
          expect(line?.fields.fleetExcluded).toEqual(["provider-aes"]);
          expect(line?.fields.fleetConfirmedBy).toEqual({
            "provider-aes": releaseId,
          });
          expect(line?.fields.remembered).toEqual([]);
          expect(String(line?.fields.reason)).toContain(
            `fleet host_not_routed: provider-aes confirmed by release ${releaseId}`
          );
        });

      it("an UNCONFIRMED strike (its release never served elsewhere) does not cross lanes", async () => {
        const h = harness();
        const { exclude, line } = await newReleaseAfter(h, async () => {
          await pastStrike(h, "provider-aes", HNR, "app", {
            nodeId: OTHER_NODE,
            env: "preview",
          });
        });
        expect(exclude).not.toContain("provider-aes");
        expect(line?.fields.fleetExcluded).toEqual([]);
      });

      it("a broken flight (one release 404s on 2 providers and never proves) excludes nothing fleet-wide", async () => {
        const h = harness();
        const { exclude, line } = await newReleaseAfter(h, async () => {
          const releaseId = await pastStrike(h, "provider-a", HNR, "app", {
            nodeId: OTHER_NODE,
            env: "candidate-a",
          });
          await pastAttempt(h, releaseId, "provider-b", "failed", HNR);
        });
        expect(exclude).not.toContain("provider-a");
        expect(exclude).not.toContain("provider-b");
        expect(line?.fields.fleetExcluded).toEqual([]);
      });

      it("a confirming attempt on the SAME provider does not confirm", async () => {
        const h = harness();
        const { exclude } = await newReleaseAfter(h, async () => {
          await confirmedStrike(
            h,
            "provider-aes",
            { nodeId: OTHER_NODE },
            "provider-aes"
          );
        });
        expect(exclude).not.toContain("provider-aes");
      });

      it("proof_timeout keeps its per-lane rule; a confirmed strike older than 24h is forgotten", async () => {
        const h = harness();
        const { exclude, line } = await newReleaseAfter(h, async () => {
          await confirmedStrike(h, "provider-old");
          h.clock.advance(25 * 60 * 60_000);
          for (let i = 0; i < 2; i++)
            await pastStrike(h, "provider-slow", undefined, "app", {
              nodeId: OTHER_NODE,
            });
        });
        expect(exclude).not.toContain("provider-old");
        expect(exclude).not.toContain("provider-slow");
        expect(line?.fields.fleetExcluded).toEqual([]);
      });

      it("NO LOCKOUT: a provider that served THIS lane is never excluded by a fleet strike (retired, and lost with no blue)", async () => {
        const h = harness();
        await stateUp(h); // provider-1
        await deployApp(h, SHA_1); // provider-2
        await deployApp(h, SHA_2); // provider-3 active, provider-2 retiring
        await retireAll(h); // provider-2 retired: it no longer holds the host (story.5174)
        for (const p of ["provider-2", "provider-3"])
          await confirmedStrike(h, p);
        const blue = (await h.store.attemptsFor(APP)).find(
          (a) => a.phase === "active"
        );
        await h.store.updateAttempt(blue?.id ?? "", { phase: "lost" }); // no blue now
        const before = h.payer.createRequests.length;
        await deployApp(h, SHA_3);
        expect(h.payer.createRequests[before]?.excludeProviders).toEqual([
          "provider-1",
        ]);
      });

      it("NO LOCKOUT: fleet memory never excludes the last admitted provider (appProviders)", async () => {
        const h = harness({ appProviders: ["provider-x", "provider-y"] });
        const { exclude, line } = await newReleaseAfter(h, async () => {
          for (const p of ["provider-x", "provider-y"])
            await confirmedStrike(h, p);
        });
        const admitted = exclude.filter(
          (p) => p === "provider-x" || p === "provider-y"
        );
        expect(admitted).toHaveLength(1);
        expect(line?.fields.fleetExcluded).toEqual(admitted);
      });

      it("wire cap 16: blue and hairpin first, then the newest fleet strikes; lane memory is dropped first", async () => {
        const h = harness();
        const { exclude, line } = await newReleaseAfter(h, async () => {
          for (let i = 0; i < 2; i++) await pastStrike(h, "provider-lane"); // proof_timeout x2 on this lane
          for (let i = 0; i < 20; i++) {
            h.clock.advance(1_000);
            await confirmedStrike(h, `provider-f${i}`);
          }
        });
        expect(exclude).toHaveLength(16);
        expect(exclude.slice(0, 2)).toEqual(["provider-2", "provider-1"]);
        expect(exclude[2]).toBe("provider-f19"); // newest strike first
        expect(exclude).not.toContain("provider-f0"); // oldest dropped
        expect(exclude).not.toContain("provider-lane");
        expect(line?.fields.fleetExcluded).toHaveLength(14);
        expect(line?.fields.remembered).toEqual([]);
      });

      it("a state workload is not touched by fleet host memory (it is not routed by host)", async () => {
        const h = harness();
        await confirmedStrike(h, "provider-aes");
        await stateUp(h);
        expect(
          h.payer.createRequests.find((r) => r.spec.name === "canary-db")
            ?.excludeProviders
        ).toBeUndefined();
      });
    });
  });

  it("a parked release alerts once per 10 minutes, not once per tick", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.onLease = (l) => {
      l.serveSha = "f".repeat(40);
    };
    await h.release(canaryApp(), SHA_1);
    for (let i = 0; i < 3; i++) await stepUntilSettled(h); // bug.5587
    for (let i = 0; i < 50; i++) {
      await h.seq.step(APP);
      h.clock.advance(4_000);
    }
    expect(h.log.alerts().filter((a) => a === "release_parked")).toHaveLength(
      1
    );
    h.clock.advance(11 * 60_000);
    await h.seq.step(APP);
    expect(h.log.alerts().filter((a) => a === "release_parked")).toHaveLength(
      2
    );
  });
});

describe("environment binding (CD4)", () => {
  it("lists and acts only on desired rows of its own env", async () => {
    const h = harness();
    // a row written for ANOTHER environment must never be driven by this sequencer
    await h.store.recordRelease({
      nodeId: NODE_ID,
      env: "preview",
      workload: "canary-db",
      sourceSha: SHA_1,
      spec: canaryDb(),
      createdBy: "test",
    });
    await h.release(canaryDb(), SHA_1);
    expect((await h.store.listDesired(ENV)).map((d) => d.env)).toEqual([ENV]);
    expect((await h.store.listDesired("preview")).map((d) => d.env)).toEqual([
      "preview",
    ]);
    await h.seq.tick();
    await h.seq.reconcileAll();
    // exactly one paid create, for the served env
    expect(h.payer.createRequests).toHaveLength(1);
    expect(h.payer.createRequests[0]?.environment).toBe(ENV);
  });

  it("step/reconcile on a foreign-env key are inert even when called directly", async () => {
    const h = harness();
    await h.store.recordRelease({
      nodeId: NODE_ID,
      env: "preview",
      workload: "canary-db",
      sourceSha: SHA_1,
      spec: canaryDb(),
      createdBy: "test",
    });
    const foreign = { nodeId: NODE_ID, env: "preview", workload: "canary-db" };
    expect(await h.seq.step(foreign)).toBe("idle");
    expect(await h.seq.reconcile(foreign)).toBe("none");
    expect(h.payer.createRequests).toHaveLength(0);
  });
});

describe("orphan lease guard (CD8)", () => {
  it("create succeeded but the response was lost: a SUPERSEDE adopts the lease and closes it, never orphans it", async () => {
    const h = harness();
    await stateUp(h);
    // response lost AND observe down: the attempt cannot be resolved yet
    h.payer.loseResponseOn = (n) => n === 2;
    h.payer.observeThrows = true;
    await deployApp(h, SHA_1);
    let a = (await h.store.attemptsFor(APP))[0];
    expect(a?.phase).toBe("planned");
    expect(a?.externalName).toBeUndefined();
    expect(h.payer.byDseq("1002").state).toBe("active"); // the paid, unbound lease

    // a newer release arrives; observe is STILL down -> the old attempt must NOT be failed/superseded
    await h.release(canaryApp(), SHA_2);
    expect(await h.seq.step(APP)).toBe("superseded");
    a = (await h.store.attemptsFor(APP)).find(
      (x) => x.cogniKey === a?.cogniKey
    );
    expect(a?.phase).toBe("planned");
    expect(h.payer.byDseq("1002").state).toBe("active");
    expect(h.log.steps()).toContain("attempt_failed:deferred");

    // observe recovers: the lease is bound, closed and confirmed, THEN the attempt is failed
    h.payer.observeThrows = false;
    h.payer.loseResponseOn = undefined;
    await h.seq.step(APP);
    const old = (await h.store.attemptsFor(APP)).find(
      (x) => x.cogniKey === a?.cogniKey
    );
    expect(old?.phase).toBe("failed");
    expect(old?.externalName).toBe("1002");
    expect(h.payer.byDseq("1002").state).toBe("closed");
    expect(h.log.steps()).toContain("orphan_lease:adopted_to_close");

    // and the newer release proceeds on a fresh key; no live paid lease is left unowned
    await h.seq.step(APP);
    const live = h.payer.liveLeases().map((l) => l.dseq);
    const owned = (await h.store.attemptsFor(APP))
      .filter((x) => x.phase === "active")
      .map((x) => x.externalName);
    expect(live.filter((d) => d !== "1001").sort()).toEqual(owned.sort());
  });

  it("a failed attempt with a bound handle still closes normally (no extra observe-gate regression)", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.onLease = (l) => {
      l.serveSha = "f".repeat(40);
    };
    await deployApp(h, SHA_1);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("failed");
    expect(h.payer.byDseq("1002").state).toBe("closed");
  });
});

describe("in-flight create grace (observe would settle a still-running create)", () => {
  async function inflight() {
    const h = harness();
    await stateUp(h);
    // the HTTP call died in transit; the actuator is still creating the lease
    h.payer.loseResponseOn = (n) => n === 2;
    h.payer.loseResponseCode = "network";
    const before = h.payer.observeCalls;
    await deployApp(h, SHA_1);
    return { h, before };
  }

  it("a transport-level create failure is unresolved: NOT observed, not failed, not re-created, inside the grace window", async () => {
    const { h, before } = await inflight();
    const a = (await h.store.attemptsFor(APP))[0];
    expect(a?.phase).toBe("planned");
    expect(a?.error).toMatch(/^ambiguous: network@\d+$/);
    expect(h.payer.observeCalls).toBe(before);
    for (let i = 0; i < 5; i++) {
      h.clock.advance(60_000);
      await h.seq.step(APP);
    }
    expect(h.payer.observeCalls).toBe(before); // still no observe (it could settle the in-flight create)
    expect(
      h.payer.createRequests.filter((r) => r.spec.name === "canary")
    ).toHaveLength(1);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("planned");
    expect(h.log.steps()).toContain("create:inflight_grace");
  });

  it("a SUPERSEDE inside the grace window is deferred (never fails or supersedes while the create may be running)", async () => {
    const { h, before } = await inflight();
    await h.release(canaryApp(), SHA_2);
    expect(await h.seq.step(APP)).toBe("superseded");
    const old = (await h.store.attemptsFor(APP)).find(
      (x) => x.phase === "planned"
    );
    expect(old?.phase).toBe("planned");
    expect(h.payer.observeCalls).toBe(before);
    expect(h.payer.byDseq("1002").state).toBe("active"); // the unbound lease is still safe, not orphaned
  });

  it("after the grace window the attempt is resolved through observe and the lease adopted", async () => {
    const { h } = await inflight();
    h.clock.advance(h.config.inflightGraceMs + 1_000);
    await h.seq.step(APP);
    const a = (await h.store.attemptsFor(APP))[0];
    expect(a?.externalName).toBe("1002");
    expect(a?.phase).toBe("active");
    expect(
      h.payer.createRequests.filter((r) => r.spec.name === "canary")
    ).toHaveLength(1);
  });

  it("a superseded in-flight attempt is adopted and CLOSED once the grace window ends", async () => {
    const { h } = await inflight();
    await h.release(canaryApp(), SHA_2);
    await h.seq.step(APP);
    h.clock.advance(h.config.inflightGraceMs + 1_000);
    await h.seq.step(APP);
    expect(h.payer.byDseq("1002").state).toBe("closed");
    expect(h.log.steps()).toContain("orphan_lease:adopted_to_close");
  });
});

describe("in-flight grace anchoring and log throttle (follow-up)", () => {
  it("the grace window starts at the NETWORK FAILURE, not at the attempt's creation", async () => {
    const h = harness();
    await stateUp(h);
    // attempt row is created, then waits on a busy wallet for 200 s BEFORE the transport failure
    h.payer.createFault = (n) =>
      n === 2
        ? new PayerError("wallet_allocation_blocked", "busy", false)
        : undefined;
    h.payer.loseResponseOn = (n) => n === 3;
    h.payer.loseResponseCode = "network";
    await deployApp(h, SHA_1);
    const created =
      (await h.store.attemptsFor(APP))[0]?.createdAt.getTime() ?? 0;
    h.clock.advance(200_000);
    await h.seq.step(APP); // the create now goes out and dies in transit
    const a = (await h.store.attemptsFor(APP))[0];
    expect(a?.error).toBe(`ambiguous: network@${h.clock.now()}`);
    const failedAt = h.clock.now();
    expect(failedAt - created).toBe(200_000);

    // createdAt + grace has passed, failure + grace has NOT: still unresolved, still not observed
    const before = h.payer.observeCalls;
    h.clock.t = created + h.config.inflightGraceMs + 60_000;
    await h.seq.step(APP);
    expect(h.payer.observeCalls).toBe(before);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("planned");

    // after failure + grace: resolved through observe, lease adopted
    h.clock.t = failedAt + h.config.inflightGraceMs + 1_000;
    await h.seq.step(APP);
    const done = (await h.store.attemptsFor(APP))[0];
    expect(done?.externalName).toBe("1003");
    expect(done?.phase).toBe("active");
  });

  it("a legacy marker without a stamp falls back to the attempt's creation time", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.loseResponseOn = (n) => n === 2;
    h.payer.loseResponseCode = "network";
    await deployApp(h, SHA_1);
    const a = (await h.store.attemptsFor(APP))[0];
    if (!a) throw new Error("no attempt");
    await h.store.updateAttempt(a.id, { error: "ambiguous: network" }); // pre-follow-up row
    const before = h.payer.observeCalls;
    await h.seq.step(APP);
    expect(h.payer.observeCalls).toBe(before); // still inside createdAt + grace
    h.clock.advance(h.config.inflightGraceMs + 1_000);
    await h.seq.step(APP);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("active");
  });

  it("inflight_grace is logged once per 60 s per attempt, not once per tick", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.loseResponseOn = (n) => n === 2;
    h.payer.loseResponseCode = "network";
    await deployApp(h, SHA_1);
    const graceLines = () =>
      h.log.steps().filter((x) => x === "create:inflight_grace").length;
    expect(graceLines()).toBe(1);
    // 5 ticks inside the same minute add nothing
    for (let i = 0; i < 5; i++) {
      h.clock.advance(5_000);
      await h.seq.step(APP);
    }
    expect(graceLines()).toBe(1);
    // five minutes of 5 s ticks (60 ticks): about one line per minute, never one per tick
    for (let i = 0; i < 55; i++) {
      h.clock.advance(5_000);
      await h.seq.step(APP);
    }
    expect(graceLines()).toBeGreaterThanOrEqual(5);
    expect(graceLines()).toBeLessThanOrEqual(6);
  });
});

describe("game day (operator-requested kill; recovery is the ordinary reconcile path)", () => {
  async function live() {
    const h = harness();
    await stateUp(h);
    await deployApp(h, SHA_1); // app lease 1002 active
    return h;
  }
  const desiredOf = async (h: H, key = APP) => h.store.getDesired(key);

  it("kills the ACTIVE lease through the payer, leaves desired + release untouched, logs the kill, clears the intent", async () => {
    const h = await live();
    const before = await desiredOf(h);
    await h.store.requestGameDay(APP);
    h.events.length = 0;
    await h.seq.step(APP);
    expect(h.events).toContain("payer.delete:1002");
    expect(h.payer.byDseq("1002").state).toBe("closed");
    const kill = h.log.lines.find((l) => l.msg === "node_deploy_game_day_kill");
    expect(kill?.fields).toMatchObject({
      dseq: "1002",
      workload: "canary",
      step: "game_day_kill",
      sourceSha: SHA_1,
    });
    const after = await desiredOf(h);
    expect(after?.gameDayRequestedAt).toBeUndefined(); // intent consumed
    expect(after?.releaseId).toBe(before?.releaseId); // release untouched
    expect(after?.state).toBe("running"); // desired state untouched
    // the attempt is NOT marked by the kill: loss is the reconcile path's to find
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("active");
  });

  it("then the NORMAL reconcile detects the close and recovers the SAME release (no special-casing)", async () => {
    const h = await live();
    const releaseId = (await h.store.attemptsFor(APP))[0]?.releaseId;
    await h.store.requestGameDay(APP);
    await h.seq.step(APP); // the kill
    expect(await h.seq.reconcile(APP)).toBe("lost_app");
    expect(await h.seq.step(APP)).toBe("driven");
    const [newest, lost] = await h.store.attemptsFor(APP);
    expect(lost?.phase).toBe("lost");
    expect(newest?.phase).toBe("active");
    expect(newest?.releaseId).toBe(releaseId);
    expect(
      h.payer.createRequests.at(-1)?.spec.services[0]?.env?.RELEASE_SHA
    ).toBe(SHA_1);
    expect(
      h.payer
        .liveLeases()
        .map((l) => l.dseq)
        .sort()
    ).toEqual(["1001", newest?.externalName].sort());
    // exactly one kill happened, and recovery did not re-trigger it
    expect(
      h.log.lines.filter((l) => l.msg === "node_deploy_game_day_kill")
    ).toHaveLength(1);
  });

  it("refuses a state workload: nothing is deleted and the intent is dropped with an alert", async () => {
    const h = await live();
    await h.store.requestGameDay(DB);
    h.events.length = 0;
    await h.seq.step(DB);
    expect(h.events.filter((e) => e.startsWith("payer.delete"))).toEqual([]);
    expect(h.payer.byDseq("1001").state).toBe("active");
    expect(h.log.alerts()).toContain("game_day_refused_state");
    expect((await desiredOf(h, DB))?.gameDayRequestedAt).toBeUndefined();
  });

  it("waits while another attempt is in flight (a cutover may be moving the edge); the intent stays durable", async () => {
    const h = await live();
    h.payer.createFault = (n) =>
      n === 3
        ? new PayerError("wallet_allocation_blocked", "busy", false)
        : undefined;
    await deployApp(h, SHA_2); // v2 stuck in `planned`
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("planned");
    await h.store.requestGameDay(APP);
    h.events.length = 0;
    await h.seq.step(APP);
    expect(h.events.filter((e) => e.startsWith("payer.delete"))).toEqual([]);
    expect((await desiredOf(h))?.gameDayRequestedAt).toBeDefined();
  });

  it("a failed delete keeps the intent and retries on the next tick", async () => {
    const h = await live();
    await h.store.requestGameDay(APP);
    h.payer.failDelete = true;
    await h.seq.step(APP);
    expect((await desiredOf(h))?.gameDayRequestedAt).toBeDefined();
    expect(h.log.steps()).toContain("game_day_kill:delete_failed");
    expect(
      h.log.lines.filter((l) => l.msg === "node_deploy_game_day_kill")
    ).toHaveLength(0);
    h.payer.failDelete = false;
    await h.seq.step(APP);
    expect(h.payer.byDseq("1002").state).toBe("closed");
    expect((await desiredOf(h))?.gameDayRequestedAt).toBeUndefined();
  });

  it("no active lease: the intent is cleared as a no-op and nothing is deleted", async () => {
    const h = harness();
    await h.release(canaryApp(), SHA_1);
    await h.store.requestGameDay(APP);
    await h.seq.step(APP);
    expect(h.payer.liveLeases()).toEqual([]);
    expect(h.log.steps()).toContain("game_day_kill:no_active_lease");
    expect((await desiredOf(h))?.gameDayRequestedAt).toBeUndefined();
  });
});

describe("edge host guard before any paid create (task.5400 review)", () => {
  it("a declared host the edge guard refuses never reaches the payer; three refusals park the release", async () => {
    const h = harness();
    await stateUp(h);
    const bad = canaryApp({
      expose: { http: { host: "poly.cognidao.org" } },
    } as never);
    await h.release(bad, SHA_1);
    const outcomes: string[] = [];
    for (let i = 0; i < 4; i++) outcomes.push(await h.seq.step(APP));
    expect(outcomes).toEqual(["driven", "driven", "driven", "parked"]);
    expect(
      h.payer.createRequests.filter((r) => r.spec.name === "canary")
    ).toHaveLength(0);
    const attempts = await h.store.attemptsFor(APP);
    expect(attempts).toHaveLength(3);
    expect(
      attempts.every((a) => a.error?.startsWith("edge_host_refused"))
    ).toBe(true);
    expect(h.log.alerts()).toContain("release_parked");
    expect(h.dns.ops).toEqual([]);
  });
});

describe("observability hygiene (review)", () => {
  it("a same-provider refusal writes a provider_strike event naming the provider (no exclusion exists on the actuator wire)", async () => {
    const h = harness();
    await stateUp(h);
    await deployApp(h, SHA_1);
    h.payer.providerFor = () => "provider-2";
    await deployApp(h, SHA_2);
    const strikes = h.log.lines.filter(
      (l) => l.msg === "node_deploy_provider_strike"
    );
    expect(strikes).toHaveLength(1);
    expect(strikes[0]?.fields).toMatchObject({
      step: "provider_strike",
      outcome: "same_provider_as_blue",
      provider: "provider-2",
      workload: "canary",
      sourceSha: SHA_2,
    });
  });

  it("a proof timeout is also a strike", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.onLease = (l) => {
      l.serveSha = "f".repeat(40);
    };
    await deployApp(h, SHA_1);
    expect(
      h.log.lines.filter((l) => l.msg === "node_deploy_provider_strike")[0]
        ?.fields.outcome
    ).toBe("proof_timeout");
  });

  it("a tick-level failure that repeats every tick is logged once per 10 minutes", async () => {
    const h = harness();
    await h.release(canaryDb(), SHA_1);
    h.store.getDesired = async () => {
      throw new Error("database is down");
    };
    for (let i = 0; i < 20; i++) {
      await h.seq.tick();
      h.clock.advance(5_000);
    }
    const threw = () =>
      h.log.lines.filter(
        (l) => l.msg === "node_deploy_step" && l.fields.outcome === "threw"
      );
    expect(threw()).toHaveLength(1);
    h.clock.advance(11 * 60_000);
    await h.seq.tick();
    expect(threw()).toHaveLength(2);
  });
});

describe("keys and parking", () => {
  it("every create uses a fresh url-safe key; identity states the tuple", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.onLease = (l) => {
      l.serveSha = "f".repeat(40);
    };
    await deployApp(h, SHA_1);
    await h.seq.step(APP);
    const keys = h.payer.createRequests.map((r) => r.cogniKey);
    expect(new Set(keys).size).toBe(keys.length);
    const appReqs = h.payer.createRequests.filter(
      (r) => r.spec.name === "canary"
    );
    expect(appReqs.map((r) => r.identity.compositeGeneration)).toEqual([1, 2]);
    for (const r of appReqs) {
      expect(r.cogniKey).toMatch(
        new RegExp(
          `^nd:cogni-production:${NODE_ID}:canary:[0-9a-f-]{36}:[0-9]+$`
        )
      );
      expect(r.cogniKey).toMatch(/^[A-Za-z0-9._:/-]+$/);
      expect(r.identity).toEqual({
        nodeId: NODE_ID,
        compositeUid: `nd-${r.cogniKey.split(":")[4]}`,
        compositeGeneration: Number(r.cogniKey.split(":")[5]),
      });
    }
  });

  it("parks after 3 consecutive failed attempts and never pays a 4th time, however much time passes", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.onLease = (l) => {
      l.serveSha = "f".repeat(40);
    };
    await h.release(canaryApp(), SHA_1);
    const outcomes: string[] = [];
    for (let i = 0; i < 6; i++) {
      outcomes.push(await stepUntilSettled(h)); // bug.5587: one attempt's proof spans ticks
      h.clock.advance(24 * 3_600_000);
    }
    expect(outcomes).toEqual([
      "driven",
      "driven",
      "driven",
      "parked",
      "parked",
      "parked",
    ]);
    const appCreates = h.payer.createRequests.filter(
      (r) => r.spec.name === "canary"
    );
    expect(appCreates).toHaveLength(3);
    expect(h.log.alerts()).toContain("release_parked");
    expect(h.payer.liveLeases().map((l) => l.dseq)).toEqual(["1001"]);
    // a NEW release un-parks (a different release, its own attempt count)
    h.payer.onLease = undefined;
    await h.release(canaryApp(), SHA_2);
    expect(await h.seq.step(APP)).toBe("driven");
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("active");
  });
});

describe("a busy wallet waits without using an attempt (bug.5585)", () => {
  const busy = () => new PayerError("wallet_allocation_blocked", "busy", false);
  const walletAlerts = (h: H) =>
    h.log.alerts().filter((a) => a === "wallet_wait_exceeded");

  it("a long wait alerts once, never fails or parks, then lands on the same attempt", async () => {
    const h = harness();
    await stateUp(h);
    let walletBusy = true;
    h.payer.createFault = () => (walletBusy ? busy() : undefined);
    await h.release(canaryApp(), SHA_1);
    const since = h.clock.now();
    // 36 minutes of ticks: 9x leaseReadyMs (the old rule burned and parked all 3 attempts by ~13 min)
    const outcomes: string[] = [];
    for (let i = 0; i < 18; i++) {
      outcomes.push(await h.seq.step(APP));
      h.clock.advance(120_000);
    }
    expect(outcomes.every((o) => o === "driven")).toBe(true);
    const waiting = await h.store.attemptsFor(APP);
    expect(waiting.map((a) => [a.attempt, a.phase, a.error])).toEqual([
      [1, "planned", `unpaid: wallet_busy@${since}`],
    ]);
    expect(h.log.steps().some((s) => s.startsWith("attempt_failed:"))).toBe(
      false
    );
    expect(h.log.alerts()).not.toContain("release_parked");
    expect(walletAlerts(h)).toHaveLength(1);

    walletBusy = false;
    expect(await h.seq.step(APP)).toBe("driven");
    const landed = await h.store.attemptsFor(APP);
    expect(landed.map((a) => [a.attempt, a.phase])).toEqual([[1, "active"]]);
  });

  it("the wait starts at the first busy reply: an attempt that waited 30+ min on something else does not alert at once", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.createFault = () => busy();
    const { release } = await h.release(canaryApp(), SHA_1);
    // an attempt that waited 40 min, unpaid, for its mesh key (mesh_key_pending), then resumes its create
    const waited = await h.store.insertAttempt(
      release.id,
      (n) => `resumed:${release.id}:${n}`
    );
    await h.store.updateAttempt(waited.id, {
      error: "mesh_key_pending: minting closed",
    });
    h.clock.advance(40 * 60_000);
    expect(await h.seq.step(APP)).toBe("driven");
    const first = h.clock.now();
    const [a] = await h.store.attemptsFor(APP);
    expect([a?.attempt, a?.phase, a?.error]).toEqual([
      1,
      "planned",
      `unpaid: wallet_busy@${first}`,
    ]);
    expect(walletAlerts(h)).toHaveLength(0);
    h.clock.advance(h.config.walletWaitMs);
    await h.seq.step(APP);
    expect(walletAlerts(h)).toHaveLength(1);
    expect((await h.store.attemptsFor(APP)).map((x) => x.phase)).toEqual([
      "planned",
    ]);
  });

  it("a restart keeps the wait start; every per-retry line is one per minute per attempt", async () => {
    const h = harness({ appProviders: ["provider-x", "provider-y"] });
    await stateUp(h);
    await deployApp(h, SHA_1); // blue: its provider is excluded on every green create
    h.payer.createFault = () => busy();
    await h.release(canaryApp(), SHA_2);
    const since = h.clock.now();
    const from = h.log.lines.length;
    // 5 s ticks for 2 minutes: 25 tries, 3 lines of each per-retry step (0 s, 60 s, 120 s)
    for (let i = 0; i <= 24; i++) {
      await h.seq.step(APP);
      h.clock.advance(5_000);
    }
    const lines = (step: string) =>
      h.log.lines
        .slice(from)
        .filter((l) => l.msg === "node_deploy_step" && l.fields.step === step)
        .length;
    expect([
      lines("create"),
      lines("providers_excluded"),
      lines("placement_constrained"),
    ]).toEqual([3, 3, 3]);
    const green = async () =>
      (await h.store.attemptsFor(APP)).filter((x) => x.phase === "planned");
    h.clock.advance(20 * 60_000);
    const restarted = h.restart();
    await restarted.step(APP);
    expect((await green()).map((x) => [x.attempt, x.error])).toEqual([
      [1, `unpaid: wallet_busy@${since}`],
    ]);
    expect(walletAlerts(h)).toHaveLength(0);
    h.clock.advance(h.config.walletWaitMs - 20 * 60_000);
    await restarted.step(APP);
    expect(walletAlerts(h)).toHaveLength(1);
    expect((await green()).map((x) => x.attempt)).toEqual([1]);
  });

  it("observe blips spread over a long wait never fail the attempt as orphan_suspect", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.createFault = () => busy();
    await deployApp(h, SHA_1); // first busy reply
    h.clock.advance(60_000);
    h.payer.observeThrows = true; // blip
    await h.seq.step(APP);
    h.payer.observeThrows = false; // heal: 20 minutes of healthy observes, still busy
    for (let i = 0; i < 10; i++) {
      h.clock.advance(120_000);
      await h.seq.step(APP);
    }
    h.payer.observeThrows = true; // blip again, > observeUnavailableMs after the first
    await h.seq.step(APP);
    expect(
      (await h.store.attemptsFor(APP)).map((a) => [a.attempt, a.phase])
    ).toEqual([[1, "planned"]]);
    expect(h.log.alerts()).not.toContain("orphan_suspect");
    h.payer.observeThrows = false;
    h.payer.createFault = undefined;
    await h.seq.step(APP);
    expect(
      (await h.store.attemptsFor(APP)).map((a) => [a.attempt, a.phase])
    ).toEqual([[1, "active"]]);
  });
});

describe("an unfunded Akash account waits without using an attempt (bug.5685)", () => {
  /** What ActuatorPayer throws for the wire's 409 account_unfunded with nothingBilling: true. */
  const unfunded = () =>
    new PayerError(
      "account_unfunded",
      "actuator /v1/akash/create -> HTTP 409 account_unfunded: Console request failed with HTTP 402 (code=insufficient_balance)",
      false,
      true
    );
  const DB2 = { nodeId: NODE_ID, env: ENV, workload: "canary-db-2" };
  const db2 = () => canaryDb({ name: "canary-db-2" });
  const fundingAlerts = (h: H) =>
    h.log.lines.filter(
      (l) =>
        l.msg === "node_deploy_alert" && l.fields.outcome === "account_unfunded"
    );
  const attemptsOf = async (h: H, key: typeof APP) =>
    (await h.store.attemptsFor(key)).map((a) => [a.attempt, a.phase]);
  /** One 60 s tick over every key. */
  const tick = async (h: H, keys: (typeof APP)[]) => {
    for (const k of keys) await h.seq.step(k);
    h.clock.advance(60_000);
  };

  it("five refusals across two workloads, then success: zero failed attempts, no release_parked, ONE fleet alert, and each release lands on its same first attempt", async () => {
    const h = harness();
    let broke = true;
    h.payer.createFault = () => (broke ? unfunded() : undefined);
    await h.release(canaryDb(), SHA_1);
    await h.release(db2(), SHA_1);
    const since = h.clock.now();
    for (let i = 0; i < 5; i++) await tick(h, [DB, DB2]);
    // only ONE create per probe interval reaches the payer: the fleet shares one account
    expect(h.payer.createRequests).toHaveLength(5);
    const waiting = await h.store.attemptsFor(DB);
    expect(waiting.map((a) => [a.attempt, a.phase])).toEqual([[1, "planned"]]);
    // M2: the marker carries the first refusal AND the latest check; a peer that never reached the payer
    // carries the fleet's latest check too
    const last = since + 4 * 60_000;
    expect(waiting[0]?.error).toBe(
      `unpaid: account_unfunded@${since};last@${last}`
    );
    expect((await h.store.attemptsFor(DB2))[0]?.error).toBe(
      `unpaid: account_unfunded@${since};last@${last}`
    );
    expect(await attemptsOf(h, DB2)).toEqual([[1, "planned"]]);
    expect(h.log.steps().some((s) => s.startsWith("attempt_failed:"))).toBe(
      false
    );
    expect(h.log.alerts()).not.toContain("release_parked");
    expect(h.log.steps()).toContain("create:account_unfunded");
    // one page on the FIRST refusal, with the affected workloads
    expect(fundingAlerts(h)).toHaveLength(1);
    expect(fundingAlerts(h)[0]?.fields).toMatchObject({
      outcome: "account_unfunded",
      affectedWorkloads: [`${NODE_ID}/canary-db`],
    });

    broke = false; // the account is topped up
    await tick(h, [DB, DB2]);
    expect(await attemptsOf(h, DB)).toEqual([[1, "active"]]);
    expect(await attemptsOf(h, DB2)).toEqual([[1, "active"]]);
    expect(h.log.steps().some((s) => s.startsWith("attempt_failed:"))).toBe(
      false
    );
    expect(h.log.alerts()).not.toContain("release_parked");
    expect(fundingAlerts(h)).toHaveLength(1);
  });

  it("the page repeats every 10 min and then names every workload that waits", async () => {
    const h = harness();
    h.payer.createFault = () => unfunded();
    await h.release(canaryDb(), SHA_1);
    await h.release(db2(), SHA_1);
    for (let i = 0; i < 10; i++) await tick(h, [DB, DB2]);
    expect(fundingAlerts(h)).toHaveLength(1);
    await tick(h, [DB, DB2]); // 10 min after the first
    expect(fundingAlerts(h)).toHaveLength(2);
    expect(fundingAlerts(h)[1]?.fields.affectedWorkloads).toEqual([
      `${NODE_ID}/canary-db`,
      `${NODE_ID}/canary-db-2`,
    ]);
  });

  it("while the account is unfunded, a create reaches the payer once per 60 s probe interval, never once per tick", async () => {
    const h = harness();
    h.payer.createFault = () => unfunded();
    await h.release(canaryDb(), SHA_1);
    for (let i = 0; i <= 36; i++) {
      await h.seq.step(DB); // 5 s ticks for 3 minutes
      h.clock.advance(5_000);
    }
    expect(h.payer.createRequests).toHaveLength(4); // t = 0, 60, 120, 180 s
    expect(await attemptsOf(h, DB)).toEqual([[1, "planned"]]);
  });

  it("a restart keeps the wait start; the new process pages again and the release still lands on the same attempt", async () => {
    const h = harness();
    let broke = true;
    h.payer.createFault = () => (broke ? unfunded() : undefined);
    await h.release(canaryDb(), SHA_1);
    const since = h.clock.now();
    for (let i = 0; i < 3; i++) await tick(h, [DB]);
    expect(fundingAlerts(h)).toHaveLength(1);
    const restarted = h.restart(); // the in-memory latch is gone; the durable marker is not
    await restarted.step(DB);
    expect((await h.store.attemptsFor(DB))[0]?.error).toBe(
      `unpaid: account_unfunded@${since};last@${since + 3 * 60_000}`
    );
    expect(fundingAlerts(h)).toHaveLength(2);
    h.clock.advance(60_000);
    broke = false;
    await restarted.step(DB);
    expect(await attemptsOf(h, DB)).toEqual([[1, "active"]]);
    expect(h.log.alerts()).not.toContain("release_parked");
  });

  it("a newer release supersedes the waiting attempt without parking; the new release waits on the same account and lands", async () => {
    const h = harness();
    await stateUp(h);
    let broke = true;
    h.payer.createFault = (_n, req) =>
      broke && req.spec.name === "canary" ? unfunded() : undefined;
    await deployApp(h, SHA_1);
    for (let i = 0; i < 3; i++) await tick(h, [APP]);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("planned");
    await h.release(canaryApp(), SHA_2);
    expect(await h.seq.step(APP)).toBe("superseded");
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("failed");
    expect((await h.store.attemptsFor(APP))[0]?.error).toBe("superseded");
    h.clock.advance(60_000);
    expect(await h.seq.step(APP)).toBe("driven");
    const [newest, old] = await h.store.attemptsFor(APP);
    expect(newest?.phase).toBe("planned");
    expect(newest?.releaseId).not.toBe(old?.releaseId);
    expect(newest?.error).toMatch(/^unpaid: account_unfunded@\d+;last@\d+$/);
    expect(old?.phase).toBe("failed");
    // a superseded failure belongs to the OLD release: the new one starts with zero failures
    expect(h.log.alerts()).not.toContain("release_parked");
    broke = false;
    h.clock.advance(60_000);
    await h.seq.step(APP);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("active");
  });

  it("M1: a busy-wallet reply to a probe keeps the fleet latch: no extra probe within 60 s and no fresh first-refusal page", async () => {
    const h = harness();
    let mode: "funds" | "wallet" | "ok" = "funds";
    h.payer.createFault = () =>
      mode === "funds"
        ? unfunded()
        : mode === "wallet"
          ? new PayerError("wallet_allocation_blocked", "busy", false)
          : undefined;
    await h.release(canaryDb(), SHA_1);
    await h.release(db2(), SHA_1);
    await tick(h, [DB, DB2]); // the first refusal latches and pages once
    expect(h.payer.createRequests).toHaveLength(1);
    expect(fundingAlerts(h)).toHaveLength(1);
    mode = "wallet"; // the next probe meets a busy wallet slot, not an answer about funds
    await h.seq.step(DB);
    await h.seq.step(DB2); // the peer, same tick: must NOT become a second probe
    expect(h.payer.createRequests).toHaveLength(2);
    h.clock.advance(30_000);
    await h.seq.step(DB);
    await h.seq.step(DB2);
    expect(h.payer.createRequests).toHaveLength(2); // no probe burst inside the 60 s interval
    mode = "funds";
    h.clock.advance(30_000);
    await h.seq.step(DB);
    expect(h.payer.createRequests).toHaveLength(3);
    expect(fundingAlerts(h)).toHaveLength(1); // still the one first-refusal page
    expect(await attemptsOf(h, DB)).toEqual([[1, "planned"]]);
    expect(h.log.alerts()).not.toContain("release_parked");
    mode = "ok";
    h.clock.advance(60_000);
    await h.seq.step(DB);
    expect(await attemptsOf(h, DB)).toEqual([[1, "active"]]);
  });

  it("M2: `last@` is refreshed by an actual probe, not rewritten on every skipped tick", async () => {
    const h = harness();
    h.payer.createFault = () => unfunded();
    await h.release(canaryDb(), SHA_1);
    const since = h.clock.now();
    const marker = async () => (await h.store.attemptsFor(DB))[0]?.error;
    await h.seq.step(DB);
    expect(await marker()).toBe(
      `unpaid: account_unfunded@${since};last@${since}`
    );
    for (let i = 0; i < 11; i++) {
      h.clock.advance(5_000);
      await h.seq.step(DB); // skipped: the account is not asked, the marker is untouched
    }
    expect(await marker()).toBe(
      `unpaid: account_unfunded@${since};last@${since}`
    );
    h.clock.advance(5_000); // t = 60 s: the probe
    await h.seq.step(DB);
    expect(await marker()).toBe(
      `unpaid: account_unfunded@${since};last@${since + 60_000}`
    );
  });

  it("the marker never collides with the wallet-busy or ambiguous markers, in either direction", async () => {
    expect(
      [
        "unpaid: account_unfunded@5",
        "unpaid: account_unfunded@5;last@9",
        "unpaid: account_unfunded@5;last@",
        "unpaid: account_unfunded@5;last@9x",
        "unpaid: account_unfunded@5;last@9;last@10",
        "unpaid: account_unfunded@5;",
        "unpaid: wallet_busy@5",
        "ambiguous: network@5",
        "unpaid: account_unfunded@5x",
        "unpaid: account_unfunded@",
        "create refused: unpaid: account_unfunded@5",
        null,
      ].map((error) => accountUnfundedSince({ error }))
    ).toEqual([5, 5, ...Array.from({ length: 10 }, () => undefined)]);
    expect(
      accountUnfundedMarker({ error: "unpaid: account_unfunded@5;last@9" })
    ).toEqual({ since: 5, last: 9 });
    expect(
      accountUnfundedMarker({ error: "unpaid: account_unfunded@5" })
    ).toEqual({ since: 5, last: undefined });

    const h = harness();
    let mode: "funds" | "wallet" | "ok" = "funds";
    h.payer.createFault = () =>
      mode === "funds"
        ? unfunded()
        : mode === "wallet"
          ? new PayerError("wallet_allocation_blocked", "busy", false)
          : undefined;
    await h.release(canaryDb(), SHA_1);
    const marker = async () => (await h.store.attemptsFor(DB))[0]?.error;
    const first = h.clock.now();
    await h.seq.step(DB);
    expect(await marker()).toBe(
      `unpaid: account_unfunded@${first};last@${first}`
    );
    h.clock.advance(60_000);
    mode = "wallet";
    await h.seq.step(DB);
    expect(await marker()).toBe(`unpaid: wallet_busy@${h.clock.now()}`);
    h.clock.advance(60_000);
    mode = "funds";
    await h.seq.step(DB);
    expect(await marker()).toBe(
      `unpaid: account_unfunded@${h.clock.now()};last@${h.clock.now()}`
    );
    mode = "ok";
    h.clock.advance(60_000);
    await h.seq.step(DB);
    expect(await attemptsOf(h, DB)).toEqual([[1, "active"]]);
  });

  it("every retry observes the same key before it creates again, and never mints a new key", async () => {
    const h = harness();
    const order: string[] = [];
    const observe = h.payer.observe.bind(h.payer);
    h.payer.observe = async (req) => {
      order.push(`observe:${req.cogniKey}`);
      return observe(req);
    };
    h.payer.createFault = (_n, req) => {
      order.push(`create:${req.cogniKey}`);
      return unfunded();
    };
    await h.release(canaryDb(), SHA_1);
    for (let i = 0; i < 3; i++) await tick(h, [DB]);
    const key = (await h.store.attemptsFor(DB))[0]?.cogniKey ?? "";
    expect(key).not.toBe("");
    expect(order).toEqual([
      `create:${key}`, // the first create: nothing to observe yet
      `observe:${key}`,
      `create:${key}`,
      `observe:${key}`,
      `create:${key}`,
    ]);
    expect(await attemptsOf(h, DB)).toEqual([[1, "planned"]]);
  });

  it("a non-402 refusal is unchanged: provider_rejected still fails each attempt and parks after 3, with no funding page", async () => {
    const h = harness();
    h.payer.createFault = () =>
      new PayerError("provider_rejected", "rejected", false, true);
    await h.release(canaryDb(), SHA_1);
    for (let i = 0; i < 5; i++) await tick(h, [DB]);
    expect(h.payer.createRequests).toHaveLength(3);
    expect((await h.store.attemptsFor(DB)).map((a) => a.phase)).toEqual([
      "failed",
      "failed",
      "failed",
    ]);
    expect(h.log.alerts()).toContain("release_parked");
    expect(fundingAlerts(h)).toHaveLength(0);
  });

  it("an account_unfunded WITHOUT the nothingBilling proof is ambiguous: it is resolved through observe and counts as an attempt", async () => {
    const h = harness();
    h.payer.createFault = () =>
      new PayerError("account_unfunded", "no proof", true, false);
    await h.release(canaryDb(), SHA_1);
    await h.seq.step(DB);
    const [a] = await h.store.attemptsFor(DB);
    expect(a?.phase).toBe("failed");
    expect(a?.error).not.toMatch(/^unpaid: account_unfunded@/);
    expect(fundingAlerts(h)).toHaveLength(0);
  });
});

describe("crash safety", () => {
  it("persists the attempt row BEFORE the paid create", async () => {
    const h = harness();
    await stateUp(h);
    let rowsAtCreate = -1;
    let dispatchAtCreate: string | undefined;
    h.payer.createFault = (_n, req) => {
      if (req.spec.name === "canary") {
        rowsAtCreate = h.store.attempts.filter(
          (a) => a.releaseId && a.cogniKey === req.cogniKey
        ).length;
        dispatchAtCreate = h.store.attempts.find(
          (a) => a.cogniKey === req.cogniKey
        )?.error;
        return new PayerError("provider_rejected", "boom", false);
      }
      return undefined;
    };
    await deployApp(h, SHA_1);
    expect(rowsAtCreate).toBe(1);
    expect(dispatchAtCreate).toBe(`ambiguous: network@${h.clock.now()}`);
  });

  it("a lost create response is resolved through observe(cogniKey), not re-created", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.loseResponseOn = (n) => n === 2;
    await deployApp(h, SHA_1);
    const appCreates = h.payer.createRequests.filter(
      (r) => r.spec.name === "canary"
    );
    expect(appCreates).toHaveLength(1);
    expect(
      h.payer.leases.filter((l) => l.cogniKey === appCreates[0]?.cogniKey)
    ).toHaveLength(1);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("active");
  });

  it("an ambiguous create whose observe also fails stays planned, then adopts on the next tick", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.loseResponseOn = (n) => n === 2;
    h.payer.observeThrows = true;
    await deployApp(h, SHA_1);
    let a = (await h.store.attemptsFor(APP))[0];
    expect(a?.phase).toBe("planned");
    expect(a?.error).toMatch(/^ambiguous/);
    h.payer.observeThrows = false;
    await h.seq.step(APP);
    a = (await h.store.attemptsFor(APP))[0];
    expect(a?.phase).toBe("active");
    expect(
      h.payer.createRequests.filter((r) => r.spec.name === "canary")
    ).toHaveLength(1);
  });

  it("an ambiguous create that observes as nothing fails the attempt and uses a NEW key next", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.createFault = (n) =>
      n === 2 ? new PayerError("outcome_unknown", "lost", true) : undefined;
    await deployApp(h, SHA_1);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("failed");
    await h.seq.step(APP);
    const keys = h.payer.createRequests
      .filter((r) => r.spec.name === "canary")
      .map((r) => r.cogniKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("active");
  });

  it("a refused create (provider_rejected) is never replayed under the same key, even when observe is down (bug.5567)", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.createFault = (n) =>
      n === 2
        ? new PayerError("provider_rejected", "bid refused", false)
        : undefined;
    h.payer.observeThrows = true;
    await deployApp(h, SHA_1);
    const first = (await h.store.attemptsFor(APP))[0];
    expect(first?.phase).toBe("planned"); // failAttempt deferred: observe is down
    expect(first?.error).toMatch(/^create refused: provider_rejected/);
    await h.seq.step(APP);
    await h.seq.step(APP);
    // re-driven twice: the refused key was NOT created again
    expect(
      h.payer.createRequests.filter((r) => r.cogniKey === first?.cogniKey)
    ).toHaveLength(1);

    // observe recovers: attempt 1 fails, attempt 2 uses a NEW key and serves
    h.payer.observeThrows = false;
    h.payer.createFault = undefined;
    await h.seq.step(APP);
    const rows = await h.store.attemptsFor(APP);
    expect(rows.find((a) => a.attempt === 1)?.phase).toBe("failed");
    await h.seq.step(APP);
    const active = (await h.store.attemptsFor(APP)).find(
      (a) => a.phase === "active"
    );
    expect(active?.attempt).toBe(2);
    expect(active?.cogniKey).not.toBe(first?.cogniKey);
    expect(
      h.payer.createRequests.filter((r) => r.cogniKey === first?.cogniKey)
    ).toHaveLength(1);
  });

  it("bug.5569 (a): a definitive pre-deployment refusal runs the ONE cleanup chain in the same tick (observe, nothing found, failed); no grace; the next attempt proceeds", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.createFault = (n) =>
      n === 2
        ? new PayerError(
            "provider_rejected",
            "actuator /v1/akash/create -> HTTP 422 provider_rejected: Console request failed with HTTP 422",
            false,
            true
          )
        : undefined;
    const observesBefore = h.payer.observeCalls;
    await deployApp(h, SHA_1);
    const first = (await h.store.attemptsFor(APP))[0];
    expect(first?.phase).toBe("failed");
    expect(first?.error).toMatch(/^create refused: provider_rejected/);
    expect(first?.externalName ?? null).toBeNull();
    // the chain observed by key, in this tick (that observe settles the actuator receipt)
    expect(h.payer.observeCalls).toBe(observesBefore + 1);
    expect(h.log.steps()).toContain("attempt_failed:failed");
    expect(h.log.steps()).not.toContain("attempt_failed:deferred");
    expect(h.log.steps()).not.toContain("create:inflight_grace");
    // the very next tick takes a NEW key and serves
    await h.seq.step(APP);
    const active = (await h.store.attemptsFor(APP)).find(
      (a) => a.phase === "active"
    );
    expect(active?.attempt).toBe(2);
    expect(
      h.payer.createRequests.filter((r) => r.cogniKey === first?.cogniKey)
    ).toHaveLength(1);
  });

  it("bug.5569 (b): a definitive refusal whose rolled-back deployment is still under the key is bound, closed and confirmed in the same tick; no grace; the next attempt proceeds", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.createFault = (n, req) => {
      if (n !== 2) return undefined;
      // the actuator opened deployment 9009, found no eligible bid, closed it and read it back closed
      h.payer.leases.push({
        dseq: "9009",
        cogniKey: req.cogniKey,
        provider: "",
        state: "closed",
        endpoints: [],
        env: {},
      });
      return new PayerError(
        "provider_rejected",
        "none passed provider screening (deployment 9009 closed, escrow refunding)",
        false,
        true
      );
    };
    await deployApp(h, SHA_1);
    const first = (await h.store.attemptsFor(APP))[0];
    expect(first?.phase).toBe("failed");
    expect(first?.externalName).toBe("9009");
    expect(first?.error).toMatch(/^create refused: provider_rejected/);
    expect(h.log.steps()).toContain("orphan_lease:adopted_to_close");
    expect(h.log.steps()).toContain("new_closed:ok");
    expect(h.events).toContain("payer.delete:9009");
    expect(h.log.steps()).not.toContain("create:inflight_grace");
    expect(h.log.alerts()).not.toContain("close_unconfirmed");
    await h.seq.step(APP);
    const active = (await h.store.attemptsFor(APP)).find(
      (a) => a.phase === "active"
    );
    expect(active?.attempt).toBe(2);
  });

  it("observe unavailable is bounded: past 15 min the attempt fails orphan_suspect with an alert and the release moves on", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.loseResponseOn = (n) => n === 2;
    h.payer.observeThrows = true;
    await deployApp(h, SHA_1);
    const first = (await h.store.attemptsFor(APP))[0];
    expect(first?.phase).toBe("planned");
    h.clock.advance(14 * 60_000);
    await h.seq.step(APP);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("planned");
    expect(h.log.alerts()).not.toContain("orphan_suspect");
    h.clock.advance(61_000);
    await h.seq.step(APP);
    const failed = (await h.store.attemptsFor(APP)).find(
      (a) => a.attempt === 1
    );
    expect(failed?.phase).toBe("failed");
    expect(failed?.error).toMatch(/^orphan_suspect:/);
    expect(h.log.alerts()).toContain("orphan_suspect");
    // the paid lease is NOT claimed closed
    expect(h.payer.byDseq("1002").state).toBe("active");
    // later releases are unblocked: the next attempt takes a new ordinal
    h.payer.observeThrows = false;
    h.payer.loseResponseOn = undefined;
    await h.seq.step(APP);
    expect((await h.store.attemptsFor(APP)).some((a) => a.attempt === 2)).toBe(
      true
    );
  });

  it("supersede with observe down is bounded the same way", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.createFault = (n) =>
      n === 2
        ? new PayerError("wallet_allocation_blocked", "busy", false)
        : undefined;
    await deployApp(h, SHA_1);
    h.payer.observeThrows = true;
    await h.release(canaryApp(), SHA_2);
    expect(await h.seq.step(APP)).toBe("superseded");
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("planned");
    h.clock.advance(16 * 60_000);
    await h.seq.step(APP);
    const old = (await h.store.attemptsFor(APP)).find((a) => a.attempt === 1);
    expect(old?.phase).toBe("failed");
    expect(old?.error).toMatch(/^orphan_suspect:/);
    expect(h.log.alerts()).toContain("orphan_suspect");
  });

  it("a newer release supersedes an attempt not yet at the edge", async () => {
    const h = harness();
    await stateUp(h);
    // attempt 1 stalls in planned (wallet busy)
    h.payer.createFault = (n) =>
      n === 2
        ? new PayerError("wallet_allocation_blocked", "busy", false)
        : undefined;
    await deployApp(h, SHA_1);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("planned");
    await h.release(canaryApp(), SHA_2);
    expect(await h.seq.step(APP)).toBe("superseded");
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("failed");
    h.payer.createFault = undefined;
    expect(await h.seq.step(APP)).toBe("driven");
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("active");
  });

  it("a close that cannot be confirmed blocks any further paid create", async () => {
    const h = harness({ closeConfirmMs: 5_000 });
    await stateUp(h);
    h.payer.onLease = (l) => {
      l.serveSha = "f".repeat(40);
    };
    h.payer.failDelete = true;
    await deployApp(h, SHA_1);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("closing");
    // bug.5587: one confirm read per tick; the alert waits for a full closeConfirmMs window
    expect(h.log.alerts()).not.toContain("close_unconfirmed");
    h.clock.advance(h.config.closeConfirmMs);
    expect(await h.seq.step(APP)).toBe("close_pending");
    expect(h.log.alerts()).toContain("close_unconfirmed");
    expect(
      h.payer.createRequests.filter((r) => r.spec.name === "canary")
    ).toHaveLength(1);
    h.payer.failDelete = false;
    h.clock.advance(h.config.closeConfirmMs); // bug.5587: the close is re-sent once per window
    expect(await h.seq.step(APP)).toBe("driven"); // janitor confirmed, a fresh attempt follows
  });

  it("a stopped workload is never driven or recreated (STOPPED_HAS_NO_LEASE closes only an open lease, see sequencer-stop.test.ts)", async () => {
    const h = harness();
    await h.release(canaryDb(), SHA_1);
    h.store.setDesiredState(DB, "stopped");
    expect(await h.seq.step(DB)).toBe("stopped");
    expect(await h.seq.reconcile(DB)).toBe("none");
    expect(h.payer.createRequests).toHaveLength(0);
  });
});

describe("reconcile", () => {
  async function liveApp() {
    const h = harness();
    await stateUp(h);
    await deployApp(h, SHA_1);
    return h;
  }

  it("a healthy lease is left alone", async () => {
    const h = await liveApp();
    expect(await h.seq.reconcile(APP)).toBe("healthy");
    expect(h.payer.createRequests).toHaveLength(2);
  });

  it("a lease closed on chain is lost: the next step is a new attempt of the SAME release at the same sha", async () => {
    const h = await liveApp();
    const releaseId = (await h.store.attemptsFor(APP))[0]?.releaseId;
    h.payer.byDseq("1002").state = "closed";
    expect(await h.seq.reconcile(APP)).toBe("lost_app");
    expect(await h.seq.step(APP)).toBe("driven");
    const [newest, lost] = await h.store.attemptsFor(APP);
    expect(lost?.phase).toBe("lost");
    expect(newest?.phase).toBe("active");
    expect(newest?.releaseId).toBe(releaseId);
    expect(newest?.attempt).toBe(2);
    expect(
      h.payer.createRequests.at(-1)?.spec.services[0]?.env?.RELEASE_SHA
    ).toBe(SHA_1);
    expect(h.payer.createRequests.at(-1)?.cogniKey).not.toBe(lost?.cogniKey);
    // the edge was never withdrawn: it was re-pointed at the new lease
    expect([...h.dns.records.values()]).toHaveLength(1);
  });

  it("insufficient_funds on chain is a loss even when the actuator still says active", async () => {
    const h = await liveApp();
    h.chain.override.set("1002", "insufficient_funds");
    expect(await h.seq.reconcile(APP)).toBe("lost_app");
  });

  it("an observe blip is NOT a loss", async () => {
    const h = await liveApp();
    h.payer.observeThrows = true;
    expect(await h.seq.reconcile(APP)).toBe("healthy");
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("active");
  });

  it("a live lease failing its proof is only an alert until 15 consecutive minutes, then closed + replaced", async () => {
    const h = await liveApp();
    h.payer.byDseq("1002").down = true;
    expect(await h.seq.reconcile(APP)).toBe("unhealthy_waiting");
    expect(h.log.alerts()).toContain("proof_failing");
    h.clock.advance(14 * 60_000);
    expect(await h.seq.reconcile(APP)).toBe("unhealthy_waiting");
    expect(h.payer.byDseq("1002").state).toBe("active");
    h.clock.advance(61_000);
    expect(await h.seq.reconcile(APP)).toBe("lost_app");
    expect(h.payer.byDseq("1002").state).toBe("closed"); // closed + confirmed first
    expect(await h.seq.step(APP)).toBe("driven");
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("active");
  });

  it("a serving lease whose /readyz fails (dependency down) is kept after 15 min: alert, no close, no redeploy", async () => {
    const h = await liveApp();
    h.payer.byDseq("1002").notReady = true; // /version still answers the exact sha
    expect(await h.seq.reconcile(APP)).toBe("unhealthy_waiting");
    h.clock.advance(16 * 60_000);
    expect(await h.seq.reconcile(APP)).toBe("unhealthy_waiting");
    expect(h.log.alerts()).toContain("dependency_down");
    expect(h.payer.byDseq("1002").state).toBe("active");
    expect(h.events).not.toContain("payer.delete:1002");
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("active");
    expect(await h.seq.step(APP)).toBe("converged");
    expect(h.payer.createRequests).toHaveLength(2);
    // /version fails too: the 15 min for a BAD lease start now; one blip never closes the lease
    h.payer.byDseq("1002").down = true;
    expect(await h.seq.reconcile(APP)).toBe("unhealthy_waiting");
    expect(h.payer.byDseq("1002").state).toBe("active");
    expect(h.events).not.toContain("payer.delete:1002");
    h.clock.advance(14 * 60_000);
    expect(await h.seq.reconcile(APP)).toBe("unhealthy_waiting");
    expect(h.payer.byDseq("1002").state).toBe("active");
    h.clock.advance(61_000);
    expect(await h.seq.reconcile(APP)).toBe("lost_app");
    expect(h.payer.byDseq("1002").state).toBe("closed");
  });

  it("recovering after a dependency outage clears its marker", async () => {
    const h = await liveApp();
    h.payer.byDseq("1002").notReady = true;
    await h.seq.reconcile(APP);
    await h.seq.reconcile(APP);
    expect((await h.store.attemptsFor(APP))[0]?.error).toBe("dependency_down");
    h.payer.byDseq("1002").notReady = false;
    expect(await h.seq.reconcile(APP)).toBe("healthy");
    const a = (await h.store.attemptsFor(APP))[0];
    expect(a?.error).toBeUndefined();
    expect(a?.unhealthySince).toBeUndefined();
  });

  it("a thrown non-PayerError from create is not replayed under the same key", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.createFault = (n) => {
      if (n === 2) throw new Error("boom");
      return undefined;
    };
    h.payer.observeThrows = true;
    await deployApp(h, SHA_1);
    await h.seq.step(APP);
    const key = (await h.store.attemptsFor(APP))[0]?.cogniKey;
    expect(
      h.payer.createRequests.filter((r) => r.cogniKey === key)
    ).toHaveLength(1);
  });

  it("recovering inside the window clears the unhealthy clock", async () => {
    const h = await liveApp();
    h.payer.byDseq("1002").down = true;
    await h.seq.reconcile(APP);
    h.clock.advance(10 * 60_000);
    h.payer.byDseq("1002").down = false;
    expect(await h.seq.reconcile(APP)).toBe("healthy");
    expect((await h.store.attemptsFor(APP))[0]?.unhealthySince).toBeUndefined();
    h.payer.byDseq("1002").down = true;
    await h.seq.reconcile(APP);
    h.clock.advance(10 * 60_000);
    expect(await h.seq.reconcile(APP)).toBe("unhealthy_waiting");
  });

  it("step and reconcile never overlap for one workload", async () => {
    const h = await liveApp();
    const slow = h.seq.step(APP);
    const second = await h.seq.reconcile(APP);
    await slow;
    expect(["busy", "healthy", "none"]).toContain(second);
  });
});

describe("logging", () => {
  it("every step carries the observability fields Loki is queried by", async () => {
    const h = harness();
    await stateUp(h);
    await deployApp(h, SHA_1);
    const line = h.log.lines.find(
      (l) =>
        l.msg === "node_deploy_step" &&
        l.fields.step === "activated" &&
        l.fields.workload === "canary"
    );
    expect(line?.fields).toMatchObject({
      component: "node-deploy-sequencer",
      nodeId: NODE_ID,
      env: ENV,
      workload: "canary",
      attempt: 1,
      dseq: "1002",
      step: "activated",
      outcome: "ok",
      sourceSha: SHA_1,
    });
    expect(typeof line?.fields.releaseId).toBe("string");
  });
});

describe("blue keeps serving when blue's provider is the only screened bidder (bug.5582)", () => {
  /** The actuator's NO_ELIGIBLE_BIDS text (akash-compute.adapter.ts awaitScreenedBid). */
  const refusal = (counts: string, roster: string) =>
    `bids arrived for dseq 9999 but none passed provider screening [refused: ${counts}] [bids: ${roster}]`;
  const ONLY = "provider-2";
  const noState = () => canaryApp({ bindings: [] });

  it("every green create is refused, the release parks after maxFailedAttempts, blue is never closed, the edge is unchanged", async () => {
    const h = harness();
    // One admitted provider: every create lands on it; a create that excludes it is refused.
    h.payer.providerFor = () => ONLY;
    h.payer.createFault = (_n, req) =>
      req.excludeProviders?.includes(ONLY)
        ? new PayerError(
            "provider_rejected",
            refusal(
              "not_allowlisted=9, already_tried=1",
              `${ONLY} US 1.00 already_tried, provider-9 DE 1.00 not_allowlisted`
            ),
            false
          )
        : undefined;
    await h.release(noState(), SHA_1);
    expect(await h.seq.step(APP)).toBe("driven");
    const [blue] = await h.store.attemptsFor(APP);
    expect(blue?.phase).toBe("active");
    expect(blue?.provider).toBe(ONLY);
    const edgeBefore = [...h.dns.records.values()].map((r) => r.content);

    const { release } = await h.release(noState(), SHA_2);
    const max = DEFAULT_SEQUENCER_CONFIG.maxFailedAttempts;
    for (let i = 0; i < max; i++) expect(await h.seq.step(APP)).toBe("driven"); // each green create refused
    expect(await h.seq.step(APP)).toBe("parked");
    expect(await h.seq.step(APP)).toBe("parked");

    const rows = await h.store.attemptsFor(APP);
    const greens = rows.filter((a) => a.releaseId === release.id);
    expect(greens).toHaveLength(max);
    expect(greens.every((a) => a.phase === "failed")).toBe(true);
    expect(
      greens.every((a) =>
        a.error?.startsWith("create refused: provider_rejected")
      )
    ).toBe(true);
    // Every create kept excluding blue's provider: blue was never retired to make room.
    expect(
      h.payer.createRequests
        .slice(1)
        .every((r) => r.excludeProviders?.includes(ONLY))
    ).toBe(true);
    expect(h.log.alerts()).toContain("release_parked");
    expect(rows.find((a) => a.id === blue?.id)?.phase).toBe("active");
    expect(h.payer.byDseq(blue?.externalName ?? "").state).toBe("active");
    expect(h.events.some((e) => e.startsWith("payer.delete"))).toBe(false);
    expect([...h.dns.records.values()].map((r) => r.content)).toEqual(
      edgeBefore
    );
  });

  it("a state workload is never stopped", async () => {
    const h = harness();
    await stateUp(h);
    await h.release(canaryDb({ memoryMi: 1024 }), SHA_2);
    expect(await h.seq.step(DB)).toBe("state_protected");
    expect(h.events.some((e) => e.startsWith("payer.delete"))).toBe(false);
  });

  it("a refused create whose observe stays down fails as plain `create refused:`, not orphan_suspect (bug.5567)", async () => {
    const h = harness();
    await stateUp(h);
    h.payer.createFault = (n) =>
      n === 2
        ? new PayerError("provider_rejected", "bid refused", false)
        : undefined;
    h.payer.observeThrows = true;
    await deployApp(h, SHA_1);
    await h.seq.step(APP); // the observe-unavailable clock is running
    h.clock.advance(16 * 60_000);
    await h.seq.step(APP);
    const first = (await h.store.attemptsFor(APP)).find((a) => a.attempt === 1);
    expect(first?.phase).toBe("failed");
    expect(first?.error).toMatch(/^create refused: provider_rejected/);
    expect(
      h.payer.createRequests.filter((r) => r.cogniKey === first?.cogniKey)
    ).toHaveLength(1);
  });
});

describe("a release waits for the lane's own retiring lease instead of parking (bug.5653)", () => {
  const PLACED: Partial<NodeWorkloadSpec> = {
    placement: { requiredCountryCodes: ["FI", "PT"] },
  };
  const noBidder = (req: {
    excludeProviders?: readonly string[] | undefined;
  }) =>
    req.excludeProviders?.includes("provider-2") &&
    req.excludeProviders?.includes("provider-3")
      ? new PayerError(
          "provider_rejected",
          "none passed provider screening",
          false
        )
      : undefined;

  /**
   * Two in-country providers: blue on provider-3, SHA_1's lease retiring on provider-2 for 2 minutes. The
   * market has no other bidder, so a create that excludes both is refused `provider_rejected`.
   */
  async function twoProviderLane(cfg: Partial<SequencerConfig> = {}) {
    const h = harness({
      retainMs: 600_000,
      selfHoldDrainMs: 300_000,
      holdWaitMs: 600_000,
      ...cfg,
    });
    await stateUp(h);
    await deployApp(h, SHA_1); // provider-2
    await deployApp(h, SHA_2); // provider-3 active, provider-2 retiring
    const lane = await h.store.attemptsFor(APP);
    expect(lane.find((a) => a.phase === "active")?.provider).toBe("provider-3");
    expect(lane.find((a) => a.phase === "retiring")?.provider).toBe(
      "provider-2"
    );
    h.clock.advance(120_000);
    h.payer.createFault = (_n, req) => noBidder(req);
    h.payer.providerFor = () => "provider-2";
    return h;
  }

  it("holds before any attempt row, drains the retiring lease at the floor, then creates once and activates", async () => {
    const h = await twoProviderLane();
    const { release: r2 } = await h.release(canaryApp(PLACED), SHA_3);
    const before = h.payer.createRequests.length;
    const rowsBefore = (await h.store.attemptsFor(APP)).length;

    // 2 minutes into the 5 minute floor: waits, no row, no create, nothing closed
    for (let i = 0; i < 3; i++) {
      expect(await h.seq.step(APP)).toBe("waiting_old_close");
      h.clock.advance(30_000);
    }
    expect(h.payer.createRequests).toHaveLength(before);
    expect(await h.store.attemptsFor(APP)).toHaveLength(rowsBefore);
    expect(h.payer.deleteRequests).toEqual([]);

    // past the floor (age 300 s): the janitor retires it (old_closed) and the SAME step creates
    h.clock.advance(120_000);
    expect(await h.seq.step(APP)).toBe("driven");
    const lane = await h.store.attemptsFor(APP);
    expect(lane.find((a) => a.externalName === "1002")?.phase).toBe("retired");
    expect(h.payer.byDseq("1002").state).toBe("closed");
    expect(h.log.steps()).toContain("old_closed:ok");
    const ofR2 = lane.filter((a) => a.releaseId === r2.id);
    expect(ofR2.map((a) => [a.attempt, a.provider])).toEqual([
      [1, "provider-2"],
    ]);
    expect(ofR2.filter((a) => a.phase === "failed")).toEqual([]);
    expect(h.log.alerts()).not.toContain("release_parked");

    await stepUntilSettled(h);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("active");
    expect((await h.store.attemptsFor(APP))[0]?.releaseId).toBe(r2.id);
  });

  it("a close that never confirms alerts and falls through at holdWaitMs, which a restart cannot reset", async () => {
    const h = await twoProviderLane();
    h.payer.failDelete = true; // the close is sent, the lease stays open
    const { release: r2 } = await h.release(canaryApp(PLACED), SHA_3);
    const created = h.clock.now();
    h.clock.advance(300_000); // past the drain floor, close sent and unconfirmed
    expect(await h.seq.step(APP)).toBe("waiting_old_close");
    expect(h.payer.deleteRequests.length).toBeGreaterThan(0);
    h.clock.advance(250_000); // 550 s after R2 was recorded
    expect(await h.seq.step(APP)).toBe("waiting_old_close");
    expect(h.log.alerts()).not.toContain("close_unconfirmed");

    // a fresh process (no in-memory state) must not restart the clock: the bound is createdAt + holdWaitMs
    const fresh = h.restart();
    h.clock.advance(60_000);
    expect(h.clock.now() - created).toBeGreaterThanOrEqual(h.config.holdWaitMs);
    expect(await fresh.step(APP)).toBe("driven");
    expect(h.log.alerts()).toContain("close_unconfirmed");
    expect(h.payer.byDseq("1002").state).toBe("active"); // never assumed closed
    const req = h.payer.createRequests.at(-1);
    expect(req?.excludeProviders).toEqual(
      expect.arrayContaining(["provider-2", "provider-3"])
    );
    const ofR2 = (await h.store.attemptsFor(APP)).filter(
      (a) => a.releaseId === r2.id
    );
    expect(ofR2).toHaveLength(1);
    expect(ofR2[0]?.attempt).toBe(1);
  });

  it("an open-market lane (no declared countries) keeps today's create path and the retainMs retention", async () => {
    const h = await twoProviderLane();
    h.payer.createFault = undefined;
    h.payer.providerFor = () => "provider-4";
    const before = h.payer.createRequests.length;
    await h.release(canaryApp(), SHA_3);
    expect(await h.seq.step(APP)).not.toBe("waiting_old_close");
    expect(h.payer.createRequests.length).toBe(before + 1);
    expect(h.payer.createRequests.at(-1)?.excludeProviders).toEqual(
      expect.arrayContaining(["provider-2", "provider-3"])
    );
    // the 2 minute old retiring lease is untouched, and the floor is not used even past it
    h.clock.advance(200_000);
    await h.seq.step(APP);
    expect(
      (await h.store.attemptsFor(APP)).find((a) => a.externalName === "1002")
        ?.phase
    ).toBe("retiring");
    expect(h.payer.deleteRequests).toEqual([]);
  });

  it("a superseding release during the wait is not stuck and sends one close per closeConfirmMs", async () => {
    const h = await twoProviderLane();
    h.payer.failDelete = true;
    await h.release(canaryApp(PLACED), SHA_3);
    expect(await h.seq.step(APP)).toBe("waiting_old_close");
    // a newer release replaces the waiting one; it creates no attempt either
    const { release: r3 } = await h.release(canaryApp(PLACED), "4".repeat(40));
    expect(await h.seq.step(APP)).toBe("waiting_old_close");
    expect(
      (await h.store.attemptsFor(APP)).map((a) => a.releaseId)
    ).not.toContain(r3.id);

    h.clock.advance(180_000); // floor reached (age 300 s): the first close goes out
    await h.seq.step(APP);
    const sent = () =>
      h.payer.deleteRequests.filter((d) => d.externalName === "1002").length;
    expect(sent()).toBe(1);
    h.clock.advance(30_000);
    await h.seq.step(APP);
    expect(sent()).toBe(1); // inside closeConfirmMs: no resend
    h.clock.advance(h.config.closeConfirmMs);
    await h.seq.step(APP);
    expect(sent()).toBe(2);

    h.payer.failDelete = false;
    h.clock.advance(h.config.closeConfirmMs);
    await h.seq.step(APP);
    await stepUntilSettled(h);
    const lane = await h.store.attemptsFor(APP);
    expect(lane[0]?.releaseId).toBe(r3.id);
    expect(lane[0]?.phase).toBe("active");
    expect(
      lane.filter((a) => a.releaseId === r3.id && a.phase === "failed")
    ).toEqual([]);
  });

  it("a parked release on a constrained lane keeps retainMs retention: no early close", async () => {
    const h = await twoProviderLane();
    const { release: r2 } = await h.release(canaryApp(PLACED), SHA_3);
    for (let n = 1; n <= 3; n++) {
      const a = await h.store.insertAttempt(r2.id, (i) => `past:${r2.id}:${i}`);
      await h.store.updateAttempt(a.id, {
        phase: "failed",
        error: "create refused: provider_rejected",
      });
    }
    h.clock.advance(200_000); // retiring lease age 320 s: past the 300 s floor, inside retainMs
    expect(await h.seq.step(APP)).toBe("parked");
    expect(h.payer.deleteRequests).toEqual([]);
    expect(
      (await h.store.attemptsFor(APP)).find((a) => a.externalName === "1002")
        ?.phase
    ).toBe("retiring");
    // retention still closes it at retainMs (age 600 s)
    h.clock.advance(300_000);
    await h.seq.step(APP);
    expect(
      (await h.store.attemptsFor(APP)).find((a) => a.externalName === "1002")
        ?.phase
    ).toBe("retired");
  });

  it("a release already past the bound when it reaches the gate falls through without the wait alert", async () => {
    const h = await twoProviderLane({ holdWaitMs: 60_000 });
    await h.release(canaryApp(PLACED), SHA_3);
    h.clock.advance(130_000); // past createdAt + holdWaitMs, retiring age 250 s: no close sent, never held
    expect(await h.seq.step(APP)).toBe("driven");
    expect(h.log.alerts()).not.toContain("close_unconfirmed");
    expect(h.payer.deleteRequests).toEqual([]);
    expect(h.payer.createRequests.at(-1)?.excludeProviders).toEqual(
      expect.arrayContaining(["provider-2", "provider-3"])
    );
  });
});

describe("exclusive singleton handover (task.5519)", () => {
  it("injects COGNI_EXCLUSIVE_MODE and monotonic COGNI_EXCLUSIVE_EPOCH only on exclusive: true creates and fails fast if epoch missing", async () => {
    const h = harness({ retainMs: 600_000, exclusiveRetainMs: 5_000 });
    await stateUp(h);

    await h.release(canaryApp({ exclusive: true }), SHA_1);
    await stepUntilSettled(h);
    const firstReq = h.payer.createRequests.at(-1);
    expect(firstReq?.spec.services[0]?.env).toMatchObject({
      COGNI_EXCLUSIVE_MODE: "true",
      COGNI_EXCLUSIVE_EPOCH: "1",
    });
    expect((await h.store.attemptsFor(APP))[0]?.exclusiveEpoch).toBe(1);

    await h.release(canaryApp({ exclusive: true }), SHA_2);
    await stepUntilSettled(h);
    const secondReq = h.payer.createRequests.at(-1);
    expect(secondReq?.spec.services[0]?.env).toMatchObject({
      COGNI_EXCLUSIVE_MODE: "true",
      COGNI_EXCLUSIVE_EPOCH: "2",
    });
    expect((await h.store.attemptsFor(APP))[0]?.exclusiveEpoch).toBe(2);

    // Non-exclusive workload omits COGNI_EXCLUSIVE_* and exclusiveEpoch.
    const plainKey = { nodeId: NODE_ID, env: ENV, workload: "plain-web" };
    await h.release(
      canaryApp({
        name: "plain-web",
        exclusive: false,
        expose: { http: { host: "node-deploy-canary-plain.cognidao.org" } },
      }),
      SHA_1
    );
    await stepUntilSettled(h, plainKey);
    expect((await h.store.attemptsFor(plainKey))[0]?.phase).toBe("active");
    const plainEnv = h.payer.createRequests.at(-1)?.spec.services[0]?.env ?? {};
    expect(plainEnv.COGNI_EXCLUSIVE_MODE).toBeUndefined();
    expect(plainEnv.COGNI_EXCLUSIVE_EPOCH).toBeUndefined();
    expect(
      (await h.store.attemptsFor(plainKey))[0]?.exclusiveEpoch
    ).toBeUndefined();

    // Missing exclusiveEpoch on an exclusive attempt fails fast before any paid create.
    const missingKey = { nodeId: NODE_ID, env: ENV, workload: "missing-epoch" };
    await h.release(
      canaryApp({
        name: "missing-epoch",
        exclusive: true,
        expose: { http: { host: "node-deploy-canary-missing.cognidao.org" } },
      }),
      SHA_1
    );
    const origInsert = h.store.insertAttempt.bind(h.store);
    h.store.insertAttempt = (relId, mk) => {
      h.store.insertAttempt = origInsert;
      return origInsert(relId, mk, { exclusive: false });
    };
    const beforeCreates = h.payer.createRequests.length;
    await h.seq.step(missingKey);
    expect(h.payer.createRequests.length).toBe(beforeCreates);
    const [failed] = await h.store.attemptsFor(missingKey);
    expect(failed?.phase).toBe("failed");
    expect(failed?.error).toContain("exclusive_epoch_missing");
  });

  it("refuses state bindings targeting COGNI_EXCLUSIVE_* before any attempt or payment", async () => {
    const h = harness();
    await stateUp(h);
    const badKey = { nodeId: NODE_ID, env: ENV, workload: "bad-bind" };
    const { release } = await h.release(
      canaryApp({
        name: "bad-bind",
        exclusive: true,
        expose: { http: { host: "node-deploy-canary-bad.cognidao.org" } },
        bindings: [{ env: "COGNI_EXCLUSIVE_EPOCH", workload: "canary-db" }],
      }),
      SHA_1
    );
    expect(await h.seq.step(badKey)).toBe("waiting_dependency");
    expect(h.payer.createRequests.length).toBe(1); // stateUp only
    expect(
      (await h.store.attemptsFor(badKey)).filter(
        (a) => a.releaseId === release.id
      )
    ).toEqual([]);
  });

  it("closes retiring exclusive blue after exclusiveRetainMs (5s prod/preview, 0s candidate-a) and keeps state untouched", async () => {
    const h = harness({ retainMs: 600_000, exclusiveRetainMs: 5_000 });
    await stateUp(h);
    await h.release(canaryApp({ exclusive: true }), SHA_1);
    await stepUntilSettled(h);
    const blue = (await h.store.attemptsFor(APP))[0];
    expect(blue?.externalName).toBe("1002");

    await h.release(canaryApp({ exclusive: true }), SHA_2);
    await stepUntilSettled(h);
    const retiringStep = (await h.store.attemptsFor(APP))
      .find((a) => a.id === blue?.id)
      ?.steps.find((s) => s.step === "blue_retiring");
    expect(retiringStep?.reason).toBeUndefined();
    const retiringLog = h.log.lines.find(
      (l) => l.msg === "node_deploy_step" && l.fields.step === "blue_retiring"
    );
    expect(retiringLog?.fields.retainMs).toBe(5_000);

    // At 4999ms retiring Blue stays alive.
    h.clock.advance(4_999);
    await h.seq.step(APP);
    expect(
      (await h.store.attemptsFor(APP)).find((a) => a.id === blue?.id)?.phase
    ).toBe("retiring");
    expect(h.payer.deleteRequests).toEqual([]);

    // At 5000ms janitor closes retiring Blue.
    h.clock.advance(1);
    await h.seq.step(APP);
    expect(
      (await h.store.attemptsFor(APP)).find((a) => a.id === blue?.id)?.phase
    ).toBe("retired");
    expect(h.payer.byDseq("1002").state).toBe("closed");
    expect(h.payer.byDseq("1001").state).toBe("active"); // state untouched

    // candidate-a (exclusiveRetainMs = 0): closes on next tick without clock advance.
    const candKey = {
      nodeId: NODE_ID,
      env: "candidate-a",
      workload: "canary",
    };
    const hc = harness({
      environment: "candidate-a",
      retainMs: 30_000,
      exclusiveRetainMs: 0,
    });
    await hc.store.recordRelease({
      ...candKey,
      sourceSha: SHA_1,
      spec: canaryApp({ exclusive: true, bindings: [] }),
      createdBy: "test",
    });
    await stepUntilSettled(hc, candKey);
    const candBlue = (await hc.store.attemptsFor(candKey))[0];
    await hc.store.recordRelease({
      ...candKey,
      sourceSha: SHA_2,
      spec: canaryApp({ exclusive: true, bindings: [] }),
      createdBy: "test",
    });
    await stepUntilSettled(hc, candKey);
    const candLog = hc.log.lines.find(
      (l) => l.msg === "node_deploy_step" && l.fields.step === "blue_retiring"
    );
    expect(candLog?.fields.retainMs).toBe(0);
    await hc.seq.step(candKey);
    expect(
      (await hc.store.attemptsFor(candKey)).find((a) => a.id === candBlue?.id)
        ?.phase
    ).toBe("retired");
  });

  it("exclusive: false -> true upgrade preserves retiring Blue's full 600s HTTP rollback soak", async () => {
    const h = harness({ retainMs: 600_000, exclusiveRetainMs: 5_000 });
    await stateUp(h);
    await h.release(canaryApp({ exclusive: false }), SHA_1);
    await stepUntilSettled(h);
    const blue = (await h.store.attemptsFor(APP))[0];
    expect(blue?.exclusiveEpoch).toBeUndefined();

    await h.release(canaryApp({ exclusive: true }), SHA_2);
    await stepUntilSettled(h);
    const green = (await h.store.attemptsFor(APP))[0];
    expect(green?.exclusiveEpoch).toBe(1);
    const retiringLog = h.log.lines.find(
      (l) => l.msg === "node_deploy_step" && l.fields.step === "blue_retiring"
    );
    expect(retiringLog?.fields.retainMs).toBe(600_000);

    // Past exclusiveRetainMs (5s) and even 599_999ms, retiring non-exclusive Blue stays open.
    h.clock.advance(599_999);
    await h.seq.step(APP);
    expect(
      (await h.store.attemptsFor(APP)).find((a) => a.id === blue?.id)?.phase
    ).toBe("retiring");
    expect(h.payer.deleteRequests).toEqual([]);

    // At 600s Blue finally closes.
    h.clock.advance(1);
    await h.seq.step(APP);
    expect(
      (await h.store.attemptsFor(APP)).find((a) => a.id === blue?.id)?.phase
    ).toBe("retired");
  });

  it("CD6 failed qualification or cutover rollback leaves active Blue (epoch=1) serving and intact", async () => {
    const h = harness({ retainMs: 600_000, exclusiveRetainMs: 5_000 });
    await stateUp(h);
    await h.release(canaryApp({ exclusive: true }), SHA_1);
    await stepUntilSettled(h);
    const blue = (await h.store.attemptsFor(APP))[0];
    expect(blue?.phase).toBe("active");
    expect(blue?.exclusiveEpoch).toBe(1);
    const blueDseq = blue?.externalName ?? "";
    const blueIngress = h.payer.byDseq(blueDseq).endpoints[0];

    // Case A: green fails proof -> blue stays active and edge never leaves blue.
    h.payer.onLease = (l) => {
      if (l.dseq !== blueDseq) l.serveSha = "f".repeat(40);
    };
    await h.release(canaryApp({ exclusive: true }), SHA_2);
    await stepUntilSettled(h);
    const afterProofFail = await h.store.attemptsFor(APP);
    expect(afterProofFail[0]?.exclusiveEpoch).toBe(2);
    expect(afterProofFail[0]?.phase).toBe("failed");
    expect(afterProofFail.find((a) => a.id === blue?.id)?.phase).toBe("active");
    expect(h.payer.byDseq(blueDseq).state).toBe("active");
    expect([...h.dns.records.values()][0]?.content).toBe(blueIngress);

    // Case B: green passes proof, moves edge, then fails cutover readback -> edge restored to blue, blue stays active.
    h.payer.onLease = undefined;
    h.probe.publicStaleReads = 1_000;
    h.probe.stale = blueIngress;
    await h.release(canaryApp({ exclusive: true }), SHA_3);
    await stepUntilSettled(h);
    const afterRollback = await h.store.attemptsFor(APP);
    expect(afterRollback[0]?.exclusiveEpoch).toBe(3);
    expect(afterRollback[0]?.phase).toBe("failed");
    expect(afterRollback[0]?.error).toContain("cutover_failed");
    expect(afterRollback.find((a) => a.id === blue?.id)?.phase).toBe("active");
    expect(h.payer.byDseq(blueDseq).state).toBe("active");
    expect([...h.dns.records.values()][0]?.content).toBe(blueIngress);
  });
});

describe("task.5562: close confirmation avoids redundant DELETEs and logs diagnostics", () => {
  it("skips re-sending payer.delete when observe reports closed while chain lags, and reports observeState/chainState on close_unconfirmed", async () => {
    const h = harness({ closeConfirmMs: 5_000 });
    await stateUp(h);
    h.payer.onLease = (l) => {
      l.serveSha = "f".repeat(40);
    };
    const seenChainOpts: (boolean | undefined)[] = [];
    const origDeploymentState = h.chain.deploymentState.bind(h.chain);
    h.chain.deploymentState = async (externalName, options) => {
      seenChainOpts.push(options?.expectClosed);
      return origDeploymentState(externalName, options);
    };
    // Delete closes on payer immediately, while chain truth lags as "active".
    h.chain.override.set("1002", "active");
    await deployApp(h, SHA_1);
    const attempt = (await h.store.attemptsFor(APP))[0];
    expect(attempt?.phase).toBe("closing");
    expect(attempt?.externalName).toBe("1002");
    expect(h.payer.byDseq("1002").state).toBe("closed");
    expect(h.payer.deleteRequests).toHaveLength(1);
    expect(seenChainOpts).toEqual([true]);

    // Advance past closeConfirmMs: observe is already closed, so DELETE must NOT be re-sent,
    // checkClose runs once, throttle lastAt advances, and close_unconfirmed carries diagnostics.
    const observeBefore = h.payer.observeCalls;
    h.clock.advance(h.config.closeConfirmMs);
    expect(await h.seq.step(APP)).toBe("close_pending");
    expect(h.payer.deleteRequests).toHaveLength(1);
    expect(h.payer.observeCalls - observeBefore).toBe(1);
    const alertLine = h.log.lines.find(
      (l) =>
        l.msg === "node_deploy_alert" &&
        l.fields.outcome === "close_unconfirmed"
    );
    expect(alertLine?.fields.observeState).toBe("closed");
    expect(alertLine?.fields.chainState).toBe("active");
    expect(alertLine?.fields.closeError).toBeUndefined();

    // Once chain catches up, next tick confirms closed with no extra DELETE.
    h.chain.override.set("1002", "closed");
    expect(await h.seq.step(APP)).toBe("driven");
    expect(h.payer.deleteRequests).toHaveLength(1);
  });

  it("includes closeError when observe throws before close_unconfirmed", async () => {
    const h = harness({ closeConfirmMs: 5_000 });
    await stateUp(h);
    h.payer.onLease = (l) => {
      l.serveSha = "f".repeat(40);
    };
    h.payer.failDelete = true;
    await deployApp(h, SHA_1);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("closing");

    h.payer.observeThrows = true;
    h.clock.advance(h.config.closeConfirmMs);
    expect(await h.seq.step(APP)).toBe("close_pending");
    const alertLine = h.log.lines.find(
      (l) =>
        l.msg === "node_deploy_alert" &&
        l.fields.outcome === "close_unconfirmed"
    );
    expect(alertLine?.fields.observeState).toBe("error");
    expect(alertLine?.fields.chainState).toBe("skipped");
    expect(String(alertLine?.fields.closeError)).toContain("observe down");
  });
});
