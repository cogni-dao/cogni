// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/node-deploy/sequencer-selection.test`
 * Purpose: Prove the sequencer's edge-selection hooks over the real state machine and fakes (task.5539,
 *   hub `edge-selection-read`): select green at `edge_moved`, reselect blue in `rollBack` before
 *   `failAttempt` (and retry it after a crash), clear with no blue, fail-safe on a store error, the
 *   opted-out-over-opted-in case, and no row or log for a workload that never opted in.
 * Side-effects: none
 */

import { describe, expect, it } from "vitest";
import { DeployWorkloadViewSchema } from "@/contracts/deploy.workloads.v1.contract";
import type { NodeWorkloadSpec } from "@/ports";
import { EdgeRouter } from "./edge";
import { readNodeDeployWorkloads } from "./release-view";
import {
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
  SHA_1,
  SHA_2,
  WORKLOAD_ZONE,
} from "./testing";

const DB = { nodeId: NODE_ID, env: ENV, workload: "canary-db" };
const APP = { nodeId: NODE_ID, env: ENV, workload: "canary" };
const BLUE_TARGET = "ingress-1002.provider-2.example";
const GREEN_TARGET = "ingress-1003.provider-3.example";

function harness(cfg: Partial<SequencerConfig> = {}) {
  const events: string[] = [];
  const clock = new FakeClock();
  const store = new MemoryStore(clock);
  const payer = new FakePayer(events);
  const dns = new FakeDns(events);
  const probe = new FakeProbe(payer, dns, events);
  const log = new MemoryLog();
  const config: SequencerConfig = {
    ...DEFAULT_SEQUENCER_CONFIG,
    namespace: "cogni-production",
    environment: ENV,
    retainMs: 120_000,
    publicStreak: 1,
    ...cfg,
  };
  const seq = new NodeDeploySequencer({
    store,
    payer,
    edge: new EdgeRouter(dns, WORKLOAD_ZONE),
    probe,
    secrets: new MemorySecrets(),
    chain: new FakeChain(payer),
    clock,
    log,
    config,
  });
  const release = (w: NodeWorkloadSpec, sha: string) =>
    store.recordRelease({
      nodeId: NODE_ID,
      env: ENV,
      workload: w.name,
      sourceSha: sha,
      spec: w,
      createdBy: "test",
    });
  return { clock, store, payer, dns, probe, log, seq, release, config };
}
type H = ReturnType<typeof harness>;

const opted = (on: boolean) => canaryApp(on ? { selection: true } : {});

async function settle(h: H) {
  for (let i = 0; i < 10_000; i++) {
    await h.seq.step(APP);
    const phase = (await h.store.attemptsFor(APP))[0]?.phase;
    if (phase !== "proving" && phase !== "proven") return;
    h.clock.advance(h.config.pollMs);
  }
  throw new Error("still proving");
}

/** State up, then blue = release 1 (opted per `blue`). */
async function withBlue(h: H, blue: boolean) {
  await h.release(canaryDb(), SHA_1);
  await h.seq.step(DB);
  await h.release(opted(blue), SHA_1);
  await settle(h);
}

const selection = (h: H) => h.store.getSelection(APP);
const changes = (h: H) =>
  h.log.lines.filter((l) => l.msg === "node_deploy_selection_changed");

/** The public host never serves green's sha: the readback window passes and the cutover rolls back. */
function breakGreen(h: H) {
  h.probe.publicStaleReads = 1_000;
  h.probe.stale = "ingress-9999.nowhere.example";
}

describe("edge selection hooks (task.5539)", () => {
  it("a workload that never opted in writes no row and no event", async () => {
    const h = harness();
    await withBlue(h, false);
    await h.release(opted(false), SHA_2);
    await settle(h);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("active");
    expect(h.store.selections.size).toBe(0);
    expect(h.store.selectCalls).toBe(0);
    expect(changes(h)).toHaveLength(0);
  });

  it("a failing blue lookup never changes a non-opted cutover: it activates, writes no row, warns once", async () => {
    const h = harness();
    await withBlue(h, false);
    const blue = (await h.store.attemptsFor(APP))[0];
    const getRelease = h.store.getRelease.bind(h.store);
    let fail = true; // only the selection lookup (first blue read in cutover); later reads are the sequencer's own
    h.store.getRelease = async (id) => {
      if (fail && id === blue?.releaseId) {
        fail = false;
        throw new Error("release read down");
      }
      return getRelease(id);
    };
    await h.release(opted(false), SHA_2);
    await settle(h);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("active");
    expect(h.store.selectCalls).toBe(0);
    expect(h.store.selections.size).toBe(0);
    expect(
      h.log.lines.filter((l) => l.msg === "node_deploy_selection_lookup_failed")
    ).not.toHaveLength(0);
  });

  it("a failing blue lookup never blocks a non-opted rollback: the edge returns to blue and green closes", async () => {
    const h = harness({ publicStreak: 8, publicMs: 20_000 });
    await withBlue(h, false);
    const blue = (await h.store.attemptsFor(APP))[0];
    const getRelease = h.store.getRelease.bind(h.store);
    h.store.getRelease = async (id) => {
      if (id === blue?.releaseId) throw new Error("release read down");
      return getRelease(id);
    };
    breakGreen(h);
    await h.release(opted(false), SHA_2);
    for (let i = 0; i < 40; i++) {
      h.clock.advance(h.config.pollMs);
      await h.seq.step(APP).catch(() => undefined);
      if ((await h.store.attemptsFor(APP))[0]?.phase === "failed") break;
    }
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("failed");
    expect([...h.dns.records.values()][0]?.content).toBe(BLUE_TARGET);
    expect(h.store.selectCalls).toBe(0);
    expect(h.store.selections.size).toBe(0);
  });

  it("a non-opted release over a non-opted blue that rolls back writes no row", async () => {
    const h = harness({ publicStreak: 8, publicMs: 20_000 });
    await withBlue(h, false);
    breakGreen(h);
    await h.release(opted(false), SHA_2);
    for (let i = 0; i < 40; i++) {
      h.clock.advance(h.config.pollMs);
      await h.seq.step(APP).catch(() => undefined);
      if ((await h.store.attemptsFor(APP))[0]?.phase === "failed") break;
    }
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("failed");
    expect(h.store.selectCalls).toBe(0);
    expect(h.store.selections.size).toBe(0);
  });

  it("selects green at edge_moved, once per change, with seq above the clock", async () => {
    const h = harness();
    await withBlue(h, true);
    const blue = (await h.store.attemptsFor(APP))[0];
    expect((await selection(h))?.selectedAttemptId).toBe(blue?.id);
    h.clock.advance(60_000);
    await h.release(opted(true), SHA_2);
    await settle(h);
    const green = (await h.store.attemptsFor(APP))[0];
    const row = await selection(h);
    expect(green?.id).not.toBe(blue?.id);
    expect(row?.selectedAttemptId).toBe(green?.id);
    expect(row?.seq).toBeGreaterThanOrEqual(h.clock.now() - 60_000);
    expect(changes(h)).toHaveLength(2); // blue at its own edge_moved, then green
  });

  it("an opted-out release over an opted-in blue still names itself selected", async () => {
    const h = harness();
    await withBlue(h, true);
    await h.release(opted(false), SHA_2);
    await settle(h);
    const green = (await h.store.attemptsFor(APP))[0];
    expect((await selection(h))?.selectedAttemptId).toBe(green?.id);
  });

  it("a store error in cutover rolls back: edge to blue, green closed, blue selected", async () => {
    const h = harness();
    await withBlue(h, true);
    const blue = (await h.store.attemptsFor(APP))[0];
    await h.release(opted(true), SHA_2);
    h.store.failSelectWrites = 1; // the select after edge_moved
    await settle(h);
    const green = (await h.store.attemptsFor(APP))[0];
    expect(green?.phase).toBe("failed");
    expect(green?.error).toMatch(/^cutover_failed: selection store down/);
    expect([...h.dns.records.values()][0]?.content).toBe(BLUE_TARGET);
    expect((await selection(h))?.selectedAttemptId).toBe(blue?.id);
  });

  it("a crash after edge_restored and before failAttempt reselects blue on the next tick", async () => {
    const h = harness({ publicStreak: 8, publicMs: 20_000 });
    await withBlue(h, true);
    const blue = (await h.store.attemptsFor(APP))[0];
    breakGreen(h);
    await h.release(opted(true), SHA_2);
    await h.seq.step(APP); // green proven, edge moved, green selected
    const green = (await h.store.attemptsFor(APP))[0];
    expect((await selection(h))?.selectedAttemptId).toBe(green?.id);
    expect([...h.dns.records.values()][0]?.content).toBe(GREEN_TARGET);
    h.store.failSelectWrites = 1; // the reselect of blue in rollBack
    let seenRestore = false;
    for (let i = 0; i < 40 && !seenRestore; i++) {
      h.clock.advance(h.config.pollMs);
      await h.seq.step(APP).catch(() => undefined);
      seenRestore = [...h.dns.records.values()][0]?.content === BLUE_TARGET;
    }
    expect(seenRestore).toBe(true);
    const stuck = (await h.store.attemptsFor(APP))[0];
    expect(stuck?.phase).toBe("proven"); // failAttempt did not run
    expect(stuck?.error).toMatch(/^rollback_pending: /);
    expect((await selection(h))?.selectedAttemptId).toBe(green?.id);
    await h.seq.step(APP); // next tick: the pending rollback repeats the reselect, then closes green
    expect((await selection(h))?.selectedAttemptId).toBe(blue?.id);
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("failed");
  });

  it("with no blue ingress to return to, the selection is cleared", async () => {
    const h = harness({ publicStreak: 8, publicMs: 20_000 });
    await h.release(canaryDb(), SHA_1);
    await h.seq.step(DB);
    breakGreen(h);
    await h.release(opted(true), SHA_1);
    await h.seq.step(APP); // first release: green selected at edge_moved
    expect((await selection(h))?.selectedAttemptId).toBeTruthy();
    const seq = (await selection(h))?.seq ?? 0;
    for (let i = 0; i < 40; i++) {
      h.clock.advance(h.config.pollMs);
      await h.seq.step(APP).catch(() => undefined);
      if ((await h.store.attemptsFor(APP))[0]?.phase === "failed") break;
    }
    expect((await h.store.attemptsFor(APP))[0]?.phase).toBe("failed");
    const row = await selection(h);
    expect(row?.selectedAttemptId).toBeNull();
    expect(row?.seq).toBeGreaterThan(seq);
  });
});

describe("release view", () => {
  it("exposes the selection row and seq only for a workload that has one", async () => {
    const h = harness();
    await withBlue(h, true);
    const [read] = await readNodeDeployWorkloads(h.store, NODE_ID, [ENV]);
    const app = read?.workloads.find((w) => w.workload === "canary");
    const row = await selection(h);
    expect(DeployWorkloadViewSchema.parse(app).selection).toEqual({
      selectedAttemptId: row?.selectedAttemptId,
      seq: row?.seq,
      updatedAt: row?.updatedAt.toISOString(),
    });
    const db = read?.workloads.find((w) => w.workload === "canary-db");
    expect(db).not.toHaveProperty("selection");
  });
});

describe("selectAttempt (memory store parity with the Postgres upsert)", () => {
  it("is idempotent for the same attempt, and seq never goes back after the row is lost", async () => {
    const clock = new FakeClock();
    const store = new MemoryStore(clock);
    const first = await store.selectAttempt(APP, "a1", clock.now());
    expect(first.changed).toBe(true);
    const again = await store.selectAttempt(APP, "a1", clock.now() + 5);
    expect(again.changed).toBe(false);
    expect(again.row.seq).toBe(first.row.seq);
    const bumped = await store.selectAttempt(APP, "a2", clock.now());
    expect(bumped.row.seq).toBe(first.row.seq + 1); // clock did not move: +1 wins
    store.selections.clear(); // the row is lost
    clock.advance(1_000);
    const reborn = await store.selectAttempt(APP, "a3", clock.now());
    expect(reborn.row.seq).toBeGreaterThan(bumped.row.seq);
  });
});
