// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/contract/app/nodes.merge-gate-enroll`
 * Purpose: Contract tests for POST /api/v1/nodes/[id]/merge-gate/enroll.
 * Scope: Covers operator self `in_process`, unlisted node 422, signed EdDSA assertion
 *   sent to target `/api/v1/public/agent/service-enrollments` returning `pending`/`granted`,
 *   and ensures raw JWTs never appear in logs.
 * Side-effects: none (fetch mocked)
 * @internal
 */

import { FakeAuthorizationAdapter } from "@cogni/authorization-core";
import { mergeGateEnrollOperation } from "@cogni/node-contracts";
import { TEST_SESSION_USER_1 } from "@tests/_fakes/ids";
import { testApiHandler } from "next-test-api-route-handler";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const OPERATOR_NODE_ID = "00000000-0000-4000-a000-0000000000aa";
const TARGET_NODE_ID = "11111111-1111-4111-8111-111111111111";
const UNLISTED_NODE_ID = "22222222-2222-4222-8222-222222222222";
const TEST_SEED_HEX = "ab".repeat(32);

const authzHolder = vi.hoisted(
  () =>
    ({ current: null }) as {
      current: InstanceType<typeof FakeAuthorizationAdapter> | null;
    }
);
const dbState = vi.hoisted(() => ({
  byId: {} as Record<string, { nodeId: string; slug: string }>,
}));
const serviceLinks = vi.hoisted(() => ({
  byNodeId: {} as Record<
    string,
    { alias: string; nodeId: string; origin: string }
  >,
}));
const mockGetSessionUser = vi.hoisted(() => vi.fn());
const mockLog = vi.hoisted(() => ({
  child: vi.fn().mockReturnThis(),
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("@/bootstrap/container", () => ({
  getContainer: () => ({
    log: mockLog,
    clock: { now: () => new Date("2026-12-24T00:00:00Z") },
    config: { unhandledErrorPolicy: "rethrow" },
    authorization: authzHolder.current,
  }),
  resolveServiceDb: () => ({}),
}));

vi.mock("@/features/nodes/node-lookup", () => ({
  resolveNodeRef: (_db: unknown, id: string) => dbState.byId[id] ?? null,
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

vi.mock("@/shared/observability", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/shared/observability")>();
  return {
    ...actual,
    createRequestContext: () => ({
      log: mockLog,
      reqId: "req-1",
      routeId: "nodes.merge_gate.enroll",
    }),
    logRequestEnd: vi.fn(),
    logRequestStart: vi.fn(),
    logRequestWarn: vi.fn(),
  };
});

vi.mock("@/shared/config", () => ({
  getNodeId: () => OPERATOR_NODE_ID,
  findServiceLinkTarget: (nodeId: string) => serviceLinks.byNodeId[nodeId],
}));

vi.mock("@/shared/env", () => ({
  serverEnv: () => ({
    APP_BASE_URL: "https://cognidao.org",
    GIT_REVIEW_SIGNING_SEED: TEST_SEED_HEX,
    MERGE_GATE_SIGNING_SEED: undefined,
  }),
}));

vi.mock("@/app/_lib/auth/session", () => ({
  getSessionUser: () => mockGetSessionUser(),
}));

import * as appHandler from "@/app/api/v1/nodes/[id]/merge-gate/enroll/route";

async function postEnroll(id: string, body = {}): Promise<Response> {
  let res!: Response;
  await testApiHandler({
    appHandler,
    params: { id },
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

describe("POST /api/v1/nodes/[id]/merge-gate/enroll", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    authzHolder.current = new FakeAuthorizationAdapter();
    for (const k of Object.keys(dbState.byId)) delete dbState.byId[k];
    for (const k of Object.keys(serviceLinks.byNodeId))
      delete serviceLinks.byNodeId[k];

    dbState.byId.operator = { nodeId: OPERATOR_NODE_ID, slug: "operator" };
    dbState.byId[TARGET_NODE_ID] = {
      nodeId: TARGET_NODE_ID,
      slug: "node-template",
    };
    dbState.byId[UNLISTED_NODE_ID] = {
      nodeId: UNLISTED_NODE_ID,
      slug: "unlisted",
    };
    serviceLinks.byNodeId[TARGET_NODE_ID] = {
      alias: "node-template",
      nodeId: TARGET_NODE_ID,
      origin: "https://node-template-test.cognidao.org",
    };
    mockGetSessionUser.mockResolvedValue(TEST_SESSION_USER_1);
    for (const id of [OPERATOR_NODE_ID, TARGET_NODE_ID, UNLISTED_NODE_ID]) {
      authzHolder.current.allow({
        actorId: `user:${TEST_SESSION_USER_1.id}`,
        action: "node.flight",
        resource: `node:${id}`,
        context: { tenantId: id, nodeId: id },
      });
    }
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns 200 in_process for operator self without calling fetch", async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy;
    const res = await postEnroll("operator");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(mergeGateEnrollOperation.output.parse(body).enrollmentStatus).toBe(
      "in_process"
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns 422 merge_gate_target_unlisted when node is not in service-links.yaml", async () => {
    const res = await postEnroll(UNLISTED_NODE_ID);
    expect(res.status).toBe(422);
    expect((await res.json()).errorCode).toBe("merge_gate_target_unlisted");
  });

  it("signs an EdDSA assertion, posts service-enrollments, returns pending, and never logs the JWT", async () => {
    let capturedAuth = "";
    let capturedUrl = "";
    let capturedBody = "";
    let capturedRedirect: RequestRedirect | undefined;
    globalThis.fetch = vi.fn(async (input, init) => {
      capturedUrl = String(input);
      capturedAuth = new Headers(init?.headers).get("authorization") ?? "";
      capturedBody = String(init?.body ?? "");
      capturedRedirect = init?.redirect;
      return new Response(JSON.stringify({ status: "pending" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    });

    const res = await postEnroll(TARGET_NODE_ID);
    expect(res.status).toBe(201);
    expect(capturedRedirect).toBe("error");
    const body = await res.json();
    expect(mergeGateEnrollOperation.output.parse(body)).toEqual(
      expect.objectContaining({
        nodeId: TARGET_NODE_ID,
        slug: "node-template",
        service: "merge-gate",
        scope: "work_item:read",
        enrollmentStatus: "pending",
      })
    );
    expect(body.nextAction).toContain("/admin/ai-access");
    expect(capturedUrl).toBe(
      "https://node-template-test.cognidao.org/api/v1/public/agent/service-enrollments"
    );
    expect(JSON.parse(capturedBody)).toEqual({ scope: "work_item:read" });
    expect(capturedAuth.startsWith("Bearer ")).toBe(true);

    const jwt = capturedAuth.slice("Bearer ".length);
    const payload = JSON.parse(
      Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")
    ) as Record<string, unknown>;
    expect(payload.sub).toBe("merge-gate");
    expect(payload.aud).toBe(`urn:cogni:node:${TARGET_NODE_ID}`);
    expect(payload.scope).toBe("work_item:read");
    expect(payload.iss).toBe("https://cognidao.org");

    const serializedLogs = JSON.stringify([
      mockLog.info.mock.calls,
      mockLog.warn.mock.calls,
      mockLog.error.mock.calls,
    ]);
    expect(serializedLogs).not.toContain(jwt);
    expect(serializedLogs).not.toContain(TEST_SEED_HEX);
  });

  it("parses upstream body on HTTP 409 instead of forcing pending", async () => {
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ status: "granted" }), {
        status: 409,
        headers: { "Content-Type": "application/json" },
      });
    });
    const res = await postEnroll(TARGET_NODE_ID);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.enrollmentStatus).toBe("granted");
  });
});
