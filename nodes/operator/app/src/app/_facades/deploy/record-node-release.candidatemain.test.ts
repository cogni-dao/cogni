// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/_facades/deploy/record-node-release` (candidate contains main)
 * Purpose: Pin CANDIDATE_CONTAINS_MAIN (bug.5684) in the one release writer. A candidate-a node-lane POST whose
 *   head lacks the repo's default-branch head is refused 409 `head_behind_main` BEFORE any secret is generated
 *   or any row written; a head that contains main deploys; a failed compare fails closed (502, no row); the
 *   node's opt-out counts only when read at the default-branch head; test envs, database resets, preview,
 *   production and a same-sha re-POST are exempt; and nothing is cached between POSTs.
 * Scope: The REAL facade, the REAL pure guard and the in-memory store fake; mocked IO (source resolver,
 *   declaration reader and its compare, declaration resolution, catalog, secrets plane, env).
 * Side-effects: none
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  canaryApp,
  FakeClock,
  MemoryStore,
  NODE_ID,
} from "@/features/node-deploy/testing";

const SHA = "a".repeat(40);
const MAIN = "b".repeat(40);
const NODE = { id: NODE_ID, slug: "red" };
const ENV = "candidate-a";
const OPTS_OUT = "repo-spec-that-opts-out";
const PLAIN = "repo-spec-without-opt-out";

const clock = new FakeClock();
const state = vi.hoisted(() => ({
  store: undefined as unknown,
  headSpec: "" as string,
  /** repo-spec text per `ref` the opt-out read asks for; a missing ref reads as absent. */
  specAtRef: new Map<string, string>(),
}));
const compare = vi.hoisted(() => vi.fn());
const fetchFileText = vi.hoisted(() => vi.fn());
const ensureGeneratedKeys = vi.hoisted(() => vi.fn());
const resolveDecl = vi.hoisted(() => vi.fn());

vi.mock("@/shared/env", () => ({
  serverEnv: () => ({
    NODE_SUBMODULE_PARENT_OWNER: "cogni-dao",
    NODE_SUBMODULE_PARENT_REPO: "cogni",
    NODE_DEPLOY_WORKLOAD_ZONE: "cognidao.org",
    DEPLOY_ENVIRONMENT: "candidate-a",
  }),
}));
vi.mock("@/shared/config", () => ({ getNodeId: () => "other-operator-id" }));
vi.mock("@/shared/secrets/secrets-lane-trust.data", () => ({
  canWriteSecretsLane: () => true,
}));
vi.mock("@/bootstrap/capabilities/node-deploy-store", () => ({
  createNodeDeployStore: () => state.store,
}));
vi.mock("@/bootstrap/capabilities/node-catalog", () => ({
  createNodeCatalog: () => ({
    entryFor: async () => ({ slug: "red", row: {} }),
  }),
}));
vi.mock("@/bootstrap/capabilities/node-source-resolver", () => ({
  createNodeSourceResolver: () => ({
    resolveNodeSource: async () => ({
      owner: "cogni-dao",
      repo: "red",
      imageRepository: "ghcr.io/cogni-dao/red",
    }),
  }),
  createDeclarationReader: () => ({
    compareHeadToDefaultBranch: compare,
    fetchFileText,
  }),
}));
vi.mock("@/bootstrap/capabilities/operator-secrets-plane", () => ({
  createOperatorSecretsPlane: () => ({ ensureGeneratedKeys }),
}));
vi.mock("@/features/node-deploy/read-declarations", () => ({
  readWorkloadDeclarations: async () => ({
    kind: "ok",
    repoSpecText: state.headSpec,
    manifests: [],
    secretsCatalogText: null,
  }),
}));
vi.mock("@/features/node-deploy/declarations", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/node-deploy/declarations")
  >()),
  resolveWorkloadDeclaration: (...args: unknown[]) => resolveDecl(...args),
  // A generated key makes `ensureGeneratedKeys` observable: it must run on an admitted POST and never on a refusal.
  generatedSecretRecipes: () => ({ TOKEN: { kind: "hex", bytes: 16 } }),
  declaresDatabaseReset: () => true,
  allowsBehindMain: (text: string) => text === OPTS_OUT,
}));

import { recordNodeRelease } from "./record-node-release.server";

const log = { warn: vi.fn(), info: vi.fn() };
let store: MemoryStore;

const app = () =>
  canaryApp({
    name: "app",
    bindings: [],
    expose: { http: { host: "red-test.cognidao.org" } },
  });

const compared = (
  status: "ahead" | "behind" | "diverged" | "identical",
  aheadBy: number,
  behindBy: number
) => ({
  kind: "compared" as const,
  defaultBranch: "main",
  mainSha: MAIN,
  status,
  aheadBy,
  behindBy,
});

const record = (over: Record<string, unknown> = {}) =>
  recordNodeRelease({
    node: NODE,
    env: ENV,
    workload: "app",
    sourceSha: SHA,
    createdBy: "user:u1",
    mayGenerateSecrets: async () => true,
    log,
    ...over,
  } as Parameters<typeof recordNodeRelease>[0]);

const guardEvents = () =>
  [...log.info.mock.calls, ...log.warn.mock.calls]
    .map(([fields]) => fields as { event?: string; outcome?: string })
    .filter((f) => f.event === "feature.node_deploy.candidate_main_guard");

beforeEach(() => {
  vi.clearAllMocks();
  store = new MemoryStore(clock);
  state.store = store;
  state.headSpec = PLAIN;
  state.specAtRef = new Map([[MAIN, PLAIN]]);
  resolveDecl.mockReturnValue(app());
  ensureGeneratedKeys.mockResolvedValue({ generated: [], version: 1 });
  compare.mockResolvedValue(compared("identical", 0, 0));
  fetchFileText.mockImplementation(async (input: { ref: string }) => {
    return state.specAtRef.get(input.ref) ?? null;
  });
});

describe("recordNodeRelease: CANDIDATE_CONTAINS_MAIN on candidate-a", () => {
  it("refuses a head behind main with 409 head_behind_main and the numbers; zero rows and zero ensureGeneratedKeys calls", async () => {
    compare.mockResolvedValue(compared("behind", 0, 2));
    const result = await record();
    expect(result).toEqual({
      ok: false,
      status: 409,
      body: {
        error: "head_behind_main",
        defaultBranch: "main",
        mainSha: MAIN,
        behindBy: 2,
        aheadBy: 0,
        message: expect.stringContaining("rebase onto main"),
      },
    });
    expect(store.releases.size).toBe(0);
    expect(store.desired.size).toBe(0);
    expect(ensureGeneratedKeys).not.toHaveBeenCalled();
    expect(compare).toHaveBeenCalledWith({
      owner: "cogni-dao",
      repo: "red",
      head: SHA,
      timeoutMs: 8000,
    });
    expect(guardEvents()).toEqual([
      expect.objectContaining({
        outcome: "refused",
        nodeId: NODE_ID,
        sourceSha: SHA,
        mainSha: MAIN,
        behindBy: 2,
      }),
    ]);
  });

  it("control: a head that contains main records a row and DOES generate keys (the spy can fire)", async () => {
    const result = await record();
    expect(result).toMatchObject({ ok: true, desiredState: "running" });
    expect(store.releases.size).toBe(1);
    expect(ensureGeneratedKeys).toHaveBeenCalledTimes(1);
    expect(guardEvents()).toEqual([
      expect.objectContaining({ outcome: "admitted", behindBy: 0 }),
    ]);
  });

  it("refuses a diverged head (it has its own commits but lacks main's)", async () => {
    compare.mockResolvedValue(compared("diverged", 3, 1));
    const result = await record();
    expect(result).toMatchObject({
      ok: false,
      status: 409,
      body: { error: "head_behind_main", behindBy: 1, aheadBy: 3 },
    });
    expect(store.releases.size).toBe(0);
    expect(ensureGeneratedKeys).not.toHaveBeenCalled();
  });

  it.each([
    compared("ahead", 4, 0),
    compared("identical", 0, 0),
  ])("admits a head that is $status main", async (verdict) => {
    compare.mockResolvedValue(verdict);
    expect(await record()).toMatchObject({ ok: true });
    expect(store.releases.size).toBe(1);
  });

  it("a compare that fails twice is 502 main_compare_failed with no row, no keys and no source echo; it retried once", async () => {
    compare.mockRejectedValue(new Error("Bad credentials: ghs_secret"));
    const result = await record();
    expect(result).toMatchObject({
      ok: false,
      status: 502,
      body: { error: "main_compare_failed" },
    });
    expect(JSON.stringify(result)).not.toContain("ghs_secret");
    expect(compare).toHaveBeenCalledTimes(2);
    expect(store.releases.size).toBe(0);
    expect(ensureGeneratedKeys).not.toHaveBeenCalled();
    expect(guardEvents()).toEqual([
      expect.objectContaining({ outcome: "compare_failed" }),
    ]);
  });

  it("one transient compare failure is retried and the head then decides", async () => {
    compare
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce(compared("behind", 0, 1));
    expect(await record()).toMatchObject({
      ok: false,
      status: 409,
      body: { error: "head_behind_main" },
    });
    expect(compare).toHaveBeenCalledTimes(2);
  });

  it("a head GitHub cannot compare is 404 head_not_comparable with no row and no keys", async () => {
    compare.mockResolvedValue({ kind: "head_not_found" });
    const result = await record();
    expect(result).toMatchObject({
      ok: false,
      status: 404,
      body: { error: "head_not_comparable" },
    });
    expect(store.releases.size).toBe(0);
    expect(ensureGeneratedKeys).not.toHaveBeenCalled();
  });

  describe("the node-owned opt-out", () => {
    beforeEach(() => {
      compare.mockResolvedValue(compared("behind", 0, 5));
    });

    it("an opt-out declared at the DEFAULT-BRANCH head admits a behind head (read at mainSha, not the release sha)", async () => {
      state.specAtRef.set(MAIN, OPTS_OUT);
      const result = await record();
      expect(result).toMatchObject({ ok: true });
      expect(store.releases.size).toBe(1);
      expect(fetchFileText).toHaveBeenCalledWith({
        owner: "cogni-dao",
        repo: "red",
        path: ".cogni/repo-spec.yaml",
        ref: MAIN,
        timeoutMs: 8000,
      });
      expect(guardEvents()).toEqual([
        expect.objectContaining({ outcome: "opted_out", behindBy: 5 }),
      ]);
    });

    it("an opt-out only in the HEAD's own repo-spec does not waive the rule", async () => {
      state.headSpec = OPTS_OUT;
      state.specAtRef.set(SHA, OPTS_OUT);
      state.specAtRef.set(MAIN, PLAIN);
      const result = await record();
      expect(result).toMatchObject({
        ok: false,
        status: 409,
        body: { error: "head_behind_main" },
      });
      expect(store.releases.size).toBe(0);
      for (const call of fetchFileText.mock.calls)
        expect(call[0].ref).not.toBe(SHA);
    });

    it("an unreadable default-branch repo-spec enforces", async () => {
      fetchFileText.mockRejectedValue(new Error("boom"));
      expect(await record()).toMatchObject({ ok: false, status: 409 });
      state.specAtRef.clear();
      fetchFileText.mockImplementation(async () => null);
      expect(await record()).toMatchObject({ ok: false, status: 409 });
      expect(store.releases.size).toBe(0);
    });

    it("the opt-out is not even read for a head that already contains main", async () => {
      compare.mockResolvedValue(compared("ahead", 1, 0));
      await record();
      expect(fetchFileText).not.toHaveBeenCalled();
    });
  });

  describe("exemptions never compare", () => {
    beforeEach(() => {
      compare.mockResolvedValue(compared("behind", 0, 9));
    });

    it("a database reset", async () => {
      expect(await record({ databaseReset: true })).toMatchObject({
        ok: true,
      });
      expect(compare).not.toHaveBeenCalled();
      expect(guardEvents()).toEqual([
        expect.objectContaining({ outcome: "exempt_reset" }),
      ]);
    });

    it("a test env (per-dev lane)", async () => {
      expect(
        await record({
          workload: "teqwkzmx",
          testEnv: { key: "teqwkzmx", cap: 2 },
        })
      ).toMatchObject({ ok: true });
      expect(compare).not.toHaveBeenCalled();
      expect(guardEvents()).toEqual([
        expect.objectContaining({ outcome: "exempt_test_env" }),
      ]);
    });

    it.each([
      "preview",
      "production",
    ])("%s is not guarded: no compare, no lane read, no event", async (env) => {
      expect(await record({ env })).toMatchObject({ ok: true });
      expect(compare).not.toHaveBeenCalled();
      expect(guardEvents()).toEqual([]);
    });

    it("a same-sha re-POST of the lane's running sha (self-heal after lease_lost), even though main has since moved", async () => {
      compare.mockResolvedValueOnce(compared("identical", 0, 0));
      expect(await record()).toMatchObject({ ok: true });
      expect(compare).toHaveBeenCalledTimes(1);
      // main moves on; the same head is POSTed again to heal the lane
      expect(await record()).toMatchObject({ ok: true });
      expect(compare).toHaveBeenCalledTimes(1);
      expect(store.releases.size).toBe(2);
      expect(guardEvents().map((e) => e.outcome)).toEqual([
        "admitted",
        "exempt_same_sha",
      ]);
    });

    it("a different sha is still refused, and so is the same sha when only ANOTHER node's lane serves it", async () => {
      compare.mockResolvedValueOnce(compared("identical", 0, 0));
      await record();
      expect(await record({ sourceSha: "c".repeat(40) })).toMatchObject({
        ok: false,
        status: 409,
      });
      const other = new MemoryStore(clock);
      await other.recordRelease({
        nodeId: "11111111-1111-4111-8111-111111111111",
        env: ENV,
        workload: "app",
        sourceSha: "d".repeat(40),
        spec: app(),
        createdBy: "t",
      });
      state.store = other;
      expect(await record({ sourceSha: "d".repeat(40) })).toMatchObject({
        ok: false,
        status: 409,
      });
    });

    it("a test env at the stale sha does not exempt a POST for `app` at that sha", async () => {
      await store.recordRelease({
        nodeId: NODE_ID,
        env: ENV,
        workload: "teqwkzmx",
        sourceSha: SHA,
        spec: app(),
        createdBy: "t",
      });
      const result = await record();
      expect(result).toMatchObject({
        ok: false,
        status: 409,
        body: { error: "head_behind_main", behindBy: 9 },
      });
      expect(compare).toHaveBeenCalledTimes(1);
      expect(store.releases.size).toBe(1);
      expect(ensureGeneratedKeys).not.toHaveBeenCalled();
    });

    it("a sibling workload at the stale sha does not exempt this workload", async () => {
      await store.recordRelease({
        nodeId: NODE_ID,
        env: ENV,
        workload: "worker",
        sourceSha: SHA,
        spec: app(),
        createdBy: "t",
      });
      const result = await record();
      expect(result).toMatchObject({
        ok: false,
        status: 409,
        body: { error: "head_behind_main", behindBy: 9 },
      });
      expect(compare).toHaveBeenCalledTimes(1);
      expect(store.releases.size).toBe(1);
      expect(ensureGeneratedKeys).not.toHaveBeenCalled();
    });

    it("a stopped lane does not exempt its old sha", async () => {
      compare.mockResolvedValueOnce(compared("identical", 0, 0));
      const first = await record();
      if (!first.ok) throw new Error("unreachable");
      await store.requestStop(
        { nodeId: NODE_ID, env: ENV, workload: "app" },
        { by: "t", releaseId: first.releaseId }
      );
      expect(await record()).toMatchObject({ ok: false, status: 409 });
    });
  });

  it("caches nothing between POSTs: the verdict follows the compare each time", async () => {
    compare.mockResolvedValueOnce(compared("behind", 0, 1));
    const refusedFirst = await record({ sourceSha: "e".repeat(40) });
    compare.mockResolvedValueOnce(compared("ahead", 1, 0));
    const admittedSecond = await record({ sourceSha: "e".repeat(40) });
    compare.mockResolvedValueOnce(compared("diverged", 1, 1));
    const refusedThird = await record({ sourceSha: "f".repeat(40) });
    expect([refusedFirst.ok, admittedSecond.ok, refusedThird.ok]).toEqual([
      false,
      true,
      false,
    ]);
    expect(compare).toHaveBeenCalledTimes(3);
  });
});
