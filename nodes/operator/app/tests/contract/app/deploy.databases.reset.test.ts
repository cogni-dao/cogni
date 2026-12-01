// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/contract/app/deploy.databases.reset`
 * Purpose: Contract tests for `POST /api/v1/deploy/databases/reset` (story.5036 slice 2): the SAME authorization
 *   gate as `POST /api/v1/deploy/workloads` on candidate-a, 422 for every other env before any read or write, 409
 *   `reset_unsupported` for the operator node and for a node whose migrator does not declare reset, and a NEW
 *   release id through the one release writer on every call.
 * Invariants:
 *   - SAME_GATE_AS_V1: the authz actions checked are exactly `authzActionsForEnv("candidate-a")`, in order.
 *   - AUTHZ_BEFORE_READ_OR_WRITE: a denial reads no desired row and never calls the release writer.
 *   - CANDIDATE_A_ONLY: preview, production and an unknown env are 422 and touch neither authz nor the writer.
 *   - NEW_RELEASE_EVERY_CALL: each 200 carries the writer's fresh release id as `resetRequestId`.
 * Side-effects: none
 */

import { TEST_SESSION_USER_1 } from "@tests/_fakes/ids";
import { testApiHandler } from "next-test-api-route-handler";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authzActionsForEnv } from "@/app/api/v1/deploy/workloads/_lib/authz";
import { DeployDatabaseResetRecordedSchema } from "@/contracts/deploy.databases.reset.v1.contract";

const OPERATOR_ID = "4ff8eac1-4eba-4ed0-931b-b1fe4f64713d";
const NODE_ID = "b927a9dd-0000-4000-8000-0000000000aa";
const SHA = "a".repeat(40);
const REL_1 = "00000000-0000-4000-8000-000000000001";
const REL_2 = "00000000-0000-4000-8000-000000000002";
const SERVING_REL = "00000000-0000-4000-8000-0000000000ff";

const store = vi.hoisted(() => ({
  getDesired: vi.fn(),
  getRelease: vi.fn(),
  listDesired: vi.fn(),
  attemptsFor: vi.fn(),
}));
const record = vi.hoisted(() => vi.fn());
const operatorReset = vi.hoisted(() => vi.fn());
const authz = vi.hoisted(() => ({ check: vi.fn(), present: true }));
const dbState = vi.hoisted(() => ({
  call: 0,
  node: { id: "", slug: "toks5" } as { id: string; slug: string } | null,
}));
const envState = vi.hoisted(() => ({
  DEPLOY_ENVIRONMENT: "production" as string | undefined,
  NODE_DEPLOY_ENVS: "candidate-a,preview,production" as string | undefined,
  NODE_SUBMODULE_PARENT_OWNER: "cogni-dao",
  NODE_DEPLOY_WORKLOAD_ZONE: "cognidao.org" as string | undefined,
  FLEET_CONTROL_ENV: "production",
  APP_BUILD_SHA: undefined as string | undefined,
}));
const catalog = vi.hoisted(() => ({ row: {} as Record<string, unknown> }));
const mockGetSessionUser = vi.hoisted(() => vi.fn());
const mockLog = vi.hoisted(() => ({
  child: vi.fn().mockReturnThis(),
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("@/bootstrap/capabilities/node-catalog", () => ({
  createNodeCatalog: () => ({
    entryFor: async () => ({ slug: "toks5", row: catalog.row }),
  }),
}));
vi.mock("@/bootstrap/capabilities/node-deploy-store", () => ({
  createNodeDeployStore: () => store,
}));
vi.mock("@/app/_facades/deploy/record-node-release.server", () => ({
  recordNodeRelease: (...args: unknown[]) => record(...args),
}));
vi.mock("@/app/_facades/deploy/operator-candidate-reset.server", () => ({
  requestOperatorCandidateReset: (...args: unknown[]) => operatorReset(...args),
}));
vi.mock("@/bootstrap/container", () => ({
  getContainer: () => ({
    log: mockLog,
    clock: { now: () => new Date("2026-11-02T00:00:00Z") },
    config: { unhandledErrorPolicy: "rethrow" },
    authorization: authz.present ? { check: authz.check } : undefined,
  }),
  resolveServiceDb: () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => {
            const first = dbState.call === 0;
            dbState.call += 1;
            if (first) return dbState.node ? [dbState.node] : [];
            return [{ id: "billing-1" }];
          },
        }),
      }),
    }),
  }),
}));
vi.mock("@/bootstrap/otel", () => ({
  withRootSpan: async (
    _name: string,
    _attrs: Record<string, string>,
    handler: (ctx: {
      traceId: string;
      span: { setAttribute: () => void };
    }) => Promise<unknown>
  ) => handler({ traceId: "trace-1", span: { setAttribute: vi.fn() } }),
}));
vi.mock("@/shared/env", () => ({ serverEnv: () => envState }));
vi.mock("@/shared/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/config")>();
  return { ...actual, getNodeId: () => OPERATOR_ID };
});
vi.mock("@/app/_lib/auth/session", () => ({
  getSessionUser: () => mockGetSessionUser(),
}));
vi.mock("@/shared/observability", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/shared/observability")>();
  return {
    ...actual,
    createRequestContext: () => ({
      log: mockLog,
      reqId: "req-1",
      routeId: "deploy.databases.reset",
    }),
    logRequestEnd: vi.fn(),
    logRequestStart: vi.fn(),
    logRequestWarn: vi.fn(),
  };
});

import * as appHandler from "@/app/api/v1/deploy/databases/reset/route";

const allow = { decision: "allow", code: "authz_allowed" };
const deny = { decision: "deny", code: "authz_denied" };

async function post(body: unknown): Promise<Response> {
  let res!: Response;
  await testApiHandler({
    appHandler,
    url: "/api/v1/deploy/databases/reset",
    async test({ fetch }) {
      res = await fetch({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    },
  });
  return res;
}

/** A canonical Akash node whose candidate-a lane is handed to the node-deploy verb. */
const AKASH_ROW = {
  name: "toks5",
  source_repo: "https://github.com/cogni-dao/toks5.git",
  deployment_provider: { "candidate-a": "akash" },
  compute_api: { "candidate-a": "node-deploy" },
};
const GOOD = { nodeId: NODE_ID, env: "candidate-a" };

beforeEach(() => {
  vi.clearAllMocks();
  dbState.call = 0;
  dbState.node = { id: NODE_ID, slug: "toks5" };
  authz.present = true;
  authz.check.mockResolvedValue(allow);
  mockGetSessionUser.mockResolvedValue(TEST_SESSION_USER_1);
  catalog.row = { ...AKASH_ROW };
  envState.DEPLOY_ENVIRONMENT = "production";
  store.getDesired.mockResolvedValue({
    state: "running",
    releaseId: SERVING_REL,
  });
  store.getRelease.mockResolvedValue({
    id: SERVING_REL,
    sourceSha: SHA,
    spec: {},
    createdBy: "user:serving",
    createdAt: new Date(Date.now() - 60 * 60 * 1000),
  });
  store.listDesired.mockResolvedValue([]);
  store.attemptsFor.mockResolvedValue([]);
  record.mockResolvedValue({
    ok: true,
    releaseId: REL_1,
    desiredState: "running",
  });
});

describe("POST /api/v1/deploy/databases/reset", () => {
  it("401 when unauthenticated; nothing is recorded", async () => {
    mockGetSessionUser.mockResolvedValue(null);
    expect((await post(GOOD)).status).toBe(401);
    expect(record).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty body", {}],
    ["a missing env", { nodeId: NODE_ID }],
    ["a missing nodeId", { env: "candidate-a" }],
    ["an unknown key", { ...GOOD, workload: "app" }],
    ["a non-string env", { ...GOOD, env: 1 }],
  ])("400 for %s, before the gate", async (_name, body) => {
    expect((await post(body)).status).toBe(400);
    expect(authz.check).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it.each([
    "preview",
    "production",
    "dev",
  ])("422 for env %s, before any authz read, desired read or write", async (env) => {
    const res = await post({ ...GOOD, env });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: "env_not_resettable" });
    expect(authz.check).not.toHaveBeenCalled();
    expect(store.getDesired).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it("404 for an unknown node", async () => {
    dbState.node = null;
    const res = await post(GOOD);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "node_not_found" });
  });

  it("403 and no desired read, no write when authz denies", async () => {
    authz.check.mockResolvedValue(deny);
    const res = await post(GOOD);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "authz_denied" });
    expect(store.getDesired).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it("503 when authorization is unavailable (fail closed)", async () => {
    authz.present = false;
    expect((await post(GOOD)).status).toBe(503);
    expect(record).not.toHaveBeenCalled();
  });

  it("authz parity with v1 POST: candidate-a is node.flight OR node.manage_envs, in the shared order", async () => {
    await post(GOOD);
    expect(authz.check.mock.calls.map((c) => c[0].action)).toEqual([
      authzActionsForEnv("candidate-a")[0],
    ]);
    expect(authz.check).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "node.flight",
        resource: `node:${NODE_ID}`,
      })
    );

    // env_manager only: node.flight denied falls through to node.manage_envs (additive).
    dbState.call = 0;
    authz.check.mockClear();
    authz.check.mockImplementation(async ({ action }) =>
      action === "node.manage_envs" ? allow : deny
    );
    expect((await post(GOOD)).status).toBe(200);
    expect(authz.check.mock.calls.map((c) => c[0].action)).toEqual(
      authzActionsForEnv("candidate-a")
    );
  });

  it("409 env_not_served when this deployment does not serve candidate-a", async () => {
    envState.NODE_DEPLOY_ENVS = "production";
    const res = await post(GOOD);
    envState.NODE_DEPLOY_ENVS = "candidate-a,preview,production";
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "env_not_served" });
    expect(record).not.toHaveBeenCalled();
  });

  it("409 node_not_on_deploy_verb when the catalog has not handed the lane to the verb", async () => {
    catalog.row = { ...AKASH_ROW, compute_api: {} };
    const res = await post(GOOD);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: "node_not_on_deploy_verb",
    });
    expect(record).not.toHaveBeenCalled();
  });

  describe("operator node (cohort 0b request row)", () => {
    const REQUEST = "00000000-0000-4000-8000-0000000000ab";
    beforeEach(() => {
      dbState.node = { id: OPERATOR_ID, slug: "operator" };
      envState.DEPLOY_ENVIRONMENT = "candidate-a";
      operatorReset.mockResolvedValue({ ok: true, requestId: REQUEST });
    });

    it.each([
      "production",
      "preview",
    ])("409 reset_wrong_operator on a %s operator, before any write", async (own) => {
      envState.DEPLOY_ENVIRONMENT = own;
      const res = await post({
        nodeId: OPERATOR_ID,
        env: "candidate-a",
        sourceSha: SHA,
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        error: "reset_wrong_operator",
      });
      expect(operatorReset).not.toHaveBeenCalled();
    });

    it("400 without sourceSha; nothing is written", async () => {
      const res = await post({ nodeId: OPERATOR_ID, env: "candidate-a" });
      expect(res.status).toBe(400);
      expect(operatorReset).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    });

    it("records one request for the named build through the facade, never the release writer", async () => {
      const res = await post({
        nodeId: OPERATOR_ID,
        env: "candidate-a",
        sourceSha: SHA,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        requestId: REQUEST,
        nodeId: OPERATOR_ID,
        env: "candidate-a",
        sourceSha: SHA,
      });
      expect(operatorReset).toHaveBeenCalledWith({
        actor: `user:${TEST_SESSION_USER_1.id}`,
        targetSha: SHA,
      });
      expect(record).not.toHaveBeenCalled();
      expect(store.getDesired).not.toHaveBeenCalled();
      expect(mockLog.info).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "deploy.database.reset_requested",
          targetSha: SHA,
          requestId: REQUEST,
        }),
        expect.anything()
      );
    });

    it("429 when the same build was requested under 10 minutes ago", async () => {
      operatorReset.mockResolvedValue({
        ok: false,
        error: "reset_rate_limited",
        retryAfterSeconds: 120,
      });
      const res = await post({
        nodeId: OPERATOR_ID,
        env: "candidate-a",
        sourceSha: SHA,
      });
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({
        error: "reset_rate_limited",
        retryAfterSeconds: 120,
      });
    });

    it("409 reset_unsupported when the serving build predates the request table", async () => {
      operatorReset.mockResolvedValue({
        ok: false,
        error: "reset_unsupported",
      });
      const res = await post({
        nodeId: OPERATOR_ID,
        env: "candidate-a",
        sourceSha: SHA,
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: "reset_unsupported" });
    });

    it("409 reset_target_serving when sourceSha is the build already serving (it would sit armed)", async () => {
      envState.APP_BUILD_SHA = SHA;
      try {
        const res = await post({
          nodeId: OPERATOR_ID,
          env: "candidate-a",
          sourceSha: SHA,
        });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({
          error: "reset_target_serving",
        });
        expect(operatorReset).not.toHaveBeenCalled();
      } finally {
        envState.APP_BUILD_SHA = undefined;
      }
    });

    it("400 for a malformed sourceSha before any authz read", async () => {
      const res = await post({
        nodeId: OPERATOR_ID,
        env: "candidate-a",
        sourceSha: "abc",
      });
      expect(res.status).toBe(400);
      expect(operatorReset).not.toHaveBeenCalled();
    });
  });

  it("400 when a deploy-verb node sends sourceSha (it resets its desired build)", async () => {
    const res = await post({ ...GOOD, sourceSha: SHA });
    expect(res.status).toBe(400);
    expect(record).not.toHaveBeenCalled();
  });

  it("404 workload_not_deployed when the node's app has no serving release", async () => {
    store.getDesired.mockResolvedValue(undefined);
    const res = await post(GOOD);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "workload_not_deployed" });
    expect(record).not.toHaveBeenCalled();
  });

  it("409 workload_not_running when the app is stopped (a reset never restarts it)", async () => {
    store.getDesired.mockResolvedValue({
      state: "stopped",
      releaseId: SERVING_REL,
    });
    const res = await post(GOOD);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "workload_not_running" });
    expect(record).not.toHaveBeenCalled();
  });

  it("409 reset_blocked_test_envs while the node holds an open test env (shared database), writing nothing", async () => {
    store.listDesired.mockResolvedValue([
      {
        nodeId: NODE_ID,
        env: "candidate-a",
        workload: "teqwkzmx",
        state: "running",
        releaseId: REL_2,
      },
    ]);
    store.getRelease.mockImplementation(async (id: string) =>
      id === REL_2
        ? {
            id: REL_2,
            sourceSha: SHA,
            spec: {},
            createdBy: "user:other-dev",
            createdAt: new Date(),
          }
        : {
            id: SERVING_REL,
            sourceSha: SHA,
            spec: {},
            createdBy: "user:serving",
            createdAt: new Date(0),
          }
    );
    const res = await post(GOOD);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: "reset_blocked_test_envs",
      testEnvs: [{ testEnvId: "teqwkzmx", owner: "user:other-dev" }],
    });
    expect(record).not.toHaveBeenCalled();
  });

  it("429 reset_rate_limited when the lane's current release is a reset under 10 minutes old", async () => {
    store.getRelease.mockResolvedValue({
      id: SERVING_REL,
      sourceSha: SHA,
      spec: { resetRequested: true },
      createdBy: "user:serving",
      createdAt: new Date(Date.now() - 60 * 1000),
    });
    const res = await post(GOOD);
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error).toBe("reset_rate_limited");
    expect(body.retryAfterSeconds).toBeGreaterThan(0);
    expect(body.retryAfterSeconds).toBeLessThanOrEqual(600);
    expect(record).not.toHaveBeenCalled();
  });

  it("an older reset release does not rate-limit a new call", async () => {
    store.getRelease.mockResolvedValue({
      id: SERVING_REL,
      sourceSha: SHA,
      spec: { resetRequested: true },
      createdBy: "user:serving",
      createdAt: new Date(Date.now() - 11 * 60 * 1000),
    });
    const res = await post(GOOD);
    expect(res.status).toBe(200);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("relays the release writer's 409 reset_unsupported (the migrator does not declare reset)", async () => {
    record.mockResolvedValue({
      ok: false,
      status: 409,
      body: { error: "reset_unsupported", message: "not declared" },
    });
    const res = await post(GOOD);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "reset_unsupported" });
    expect(mockLog.info).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "deploy.database.reset_requested" }),
      expect.anything()
    );
  });

  it("records through the one writer for the SERVING sha of the app, and answers the contract shape", async () => {
    const res = await post(GOOD);
    expect(res.status).toBe(200);
    const body = DeployDatabaseResetRecordedSchema.parse(await res.json());
    expect(body).toEqual({
      releaseId: REL_1,
      resetRequestId: REL_1,
      nodeId: NODE_ID,
      env: "candidate-a",
      workload: "app",
      sourceSha: SHA,
      desiredState: "running",
    });
    expect(store.getDesired).toHaveBeenCalledWith({
      nodeId: NODE_ID,
      env: "candidate-a",
      workload: "app",
    });
    expect(store.getRelease).toHaveBeenCalledWith(SERVING_REL);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]?.[0]).toMatchObject({
      node: { id: NODE_ID },
      env: "candidate-a",
      workload: "app",
      sourceSha: SHA,
      createdBy: `user:${TEST_SESSION_USER_1.id}`,
      databaseReset: true,
    });
  });

  it("logs deploy.database.reset_requested {nodeId, env, actor} after the release is recorded", async () => {
    await post(GOOD);
    expect(mockLog.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "deploy.database.reset_requested",
        nodeId: NODE_ID,
        env: "candidate-a",
        actor: `user:${TEST_SESSION_USER_1.id}`,
      }),
      "deploy.database.reset_requested"
    );
  });

  it("every call is a new request: two calls carry the writer's two distinct release ids", async () => {
    record
      .mockResolvedValueOnce({
        ok: true,
        releaseId: REL_1,
        desiredState: "running",
      })
      .mockResolvedValueOnce({
        ok: true,
        releaseId: REL_2,
        desiredState: "running",
      });
    const a = await (await post(GOOD)).json();
    dbState.call = 0;
    const b = await (await post(GOOD)).json();
    expect(a.resetRequestId).toBe(REL_1);
    expect(b.resetRequestId).toBe(REL_2);
    expect(a.resetRequestId).not.toBe(b.resetRequestId);
    expect(record).toHaveBeenCalledTimes(2);
  });
});
