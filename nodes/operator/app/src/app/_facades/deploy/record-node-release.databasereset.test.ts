// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/_facades/deploy/record-node-release` (database reset)
 * Purpose: Pin how the one release writer records a candidate database reset request (story.5036 slice 2): a
 *   node whose repo-spec at the serving sha does not declare `state.database.reset: supported` is refused 409
 *   `reset_unsupported` and nothing is written; a node that declares it gets a NEW release carrying
 *   `resetRequested: true` on every call; the v1 path (no `databaseReset`) never carries the flag.
 * Scope: The REAL facade and the in-memory store fake; mocked IO (source resolver, declaration reader,
 *   declaration resolution, catalog, secrets plane, env).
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
const NODE = { id: NODE_ID, slug: "red" };
const ENV = "candidate-a";

const clock = new FakeClock();
const state = vi.hoisted(() => ({
  store: undefined as unknown,
  supported: true,
}));

vi.mock("@/shared/env", () => ({
  serverEnv: () => ({
    NODE_SUBMODULE_PARENT_OWNER: "cogni-dao",
    NODE_SUBMODULE_PARENT_REPO: "cogni",
    NODE_DEPLOY_WORKLOAD_ZONE: "cognidao.org",
    DEPLOY_ENVIRONMENT: "candidate-a",
  }),
}));
vi.mock("@/shared/config", () => ({ getNodeId: () => "other-operator-id" }));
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
  // The v1 candidate-a path compares to main (bug.5684); a head that contains it is admitted.
  createDeclarationReader: () => ({
    compareHeadToDefaultBranch: async () => ({
      kind: "compared",
      defaultBranch: "main",
      mainSha: "9".repeat(40),
      status: "identical",
      aheadBy: 0,
      behindBy: 0,
    }),
  }),
}));
vi.mock("@/bootstrap/capabilities/operator-secrets-plane", () => ({
  createOperatorSecretsPlane: () => ({ ensureGeneratedKeys: vi.fn() }),
}));
vi.mock("@/features/node-deploy/read-declarations", () => ({
  readWorkloadDeclarations: async () => ({
    kind: "ok",
    repoSpecText: "repo-spec-at-the-sha",
    manifests: [],
    secretsCatalogText: null,
  }),
}));
vi.mock("@/features/node-deploy/declarations", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/node-deploy/declarations")
  >()),
  resolveWorkloadDeclaration: () =>
    canaryApp({
      name: "app",
      bindings: [],
      expose: { http: { host: "red-test.cognidao.org" } },
    }),
  generatedSecretRecipes: () => ({}),
  declaresDatabaseReset: (text: string) =>
    text === "repo-spec-at-the-sha" && state.supported,
}));

import { recordNodeRelease } from "./record-node-release.server";

const log = { warn: vi.fn(), info: vi.fn() };
let store: MemoryStore;

const record = (over: Record<string, unknown> = {}) =>
  recordNodeRelease({
    node: NODE,
    env: ENV,
    workload: "app",
    sourceSha: SHA,
    createdBy: "user:u1",
    log,
    databaseReset: true,
    ...over,
  });

beforeEach(() => {
  vi.clearAllMocks();
  store = new MemoryStore(clock);
  state.store = store;
  state.supported = true;
});

describe("recordNodeRelease with databaseReset", () => {
  it("409 reset_unsupported and no row when the repo-spec does not declare reset", async () => {
    state.supported = false;
    const result = await record();
    expect(result).toMatchObject({
      ok: false,
      status: 409,
      body: { error: "reset_unsupported" },
    });
    expect(store.releases.size).toBe(0);
    expect(store.desired.size).toBe(0);
  });

  it("records a release carrying resetRequested for the given sha when the node declares reset", async () => {
    const result = await record();
    expect(result).toMatchObject({ ok: true, desiredState: "running" });
    if (!result.ok) throw new Error("unreachable");
    const release = await store.getRelease(result.releaseId);
    expect(release?.sourceSha).toBe(SHA);
    expect(release?.workload).toBe("app");
    expect(release?.spec.resetRequested).toBe(true);
  });

  it("every call is a NEW release id, and desired follows the newest", async () => {
    const a = await record();
    const b = await record();
    if (!a.ok || !b.ok) throw new Error("unreachable");
    expect(a.releaseId).not.toBe(b.releaseId);
    expect(store.releases.size).toBe(2);
    const desired = await store.getDesired({
      nodeId: NODE_ID,
      env: ENV,
      workload: "app",
    });
    expect(desired?.releaseId).toBe(b.releaseId);
  });

  it("a plain v1 release never carries the flag, whatever the repo-spec declares", async () => {
    const result = await record({ databaseReset: undefined });
    if (!result.ok) throw new Error("unreachable");
    const release = await store.getRelease(result.releaseId);
    expect(release?.spec.resetRequested).toBeUndefined();
  });

  it("refuses a database reset combined with a test env (422), writing nothing", async () => {
    const result = await record({ testEnv: { key: "teqwkzmx", cap: 2 } });
    expect(result).toMatchObject({
      ok: false,
      status: 422,
      body: { error: "database_reset_requires_app" },
    });
    expect(store.releases.size).toBe(0);
  });
});
