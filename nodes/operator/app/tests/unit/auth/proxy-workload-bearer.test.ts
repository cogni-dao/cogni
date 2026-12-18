// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/auth/proxy-workload-bearer`
 * Purpose: The perimeter admits a workload identity bearer (`cogni_wl_v1_`) ONLY for GET on the exact path
 *   `/api/v1/deploy/workloads/selection` (task.5539). Every other /api/v1 path, method or path shape gets 401, with or
 *   without a session. An agent bearer keeps its own behaviour.
 * Side-effects: none (mocked getToken)
 * Links: src/proxy.ts
 * @public
 */

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockGetToken = vi.fn();

vi.mock("next-auth/jwt", () => ({
  getToken: (...args: unknown[]) => mockGetToken(...args),
}));
vi.mock("@/auth", () => ({
  authSecret: "test-secret",
  authOptions: { secret: "test-secret" },
}));
const mockLoggerInfo = vi.fn();
vi.mock("@/shared/observability", () => ({
  EVENT_NAMES: { AUTH_PERIMETER_DENIED: "auth.perimeter.denied" },
  makeLogger: () => ({ info: mockLoggerInfo }),
}));
vi.mock("@/shared/config", () => ({ getNodeId: () => "test-node" }));

import { proxy } from "@/proxy";

const WL = "Bearer cogni_wl_v1_node.env.workload.attempt.mac";
const SELECTION = "/api/v1/deploy/workloads/selection";

const call = (path: string, authorization: string, method = "GET") =>
  proxy(
    new NextRequest(new URL(path, "http://localhost:3000"), {
      method,
      headers: { authorization },
    })
  );

beforeEach(() => {
  mockGetToken.mockReset();
  mockGetToken.mockResolvedValue(null);
  mockLoggerInfo.mockReset();
});

describe("workload bearer at the perimeter (task.5539)", () => {
  it("admits GET on the exact selection path, without resolving a session", async () => {
    const res = await call(SELECTION, WL);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-middleware-next")).toBe("1");
    expect(mockGetToken).not.toHaveBeenCalled();
  });

  it.each([
    "/api/v1/deploy/workloads",
    "/api/v1/deploy/workloads/lanes",
    "/api/v1/deploy/workloads/releases/abc",
    "/api/v1/knowledge",
    "/api/v1/deploy/workloads/selection/",
    "/api/v1/deploy/workloads/selection/extra",
    "/api/v1/deploy/workloads/selectio%6E",
    "/api/v1/public/anything",
    "/api/v1/agent/register",
  ])("401 on %s", async (path) => {
    const res = await call(path, WL);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });
    expect(mockLoggerInfo).toHaveBeenCalledTimes(1);
  });

  it.each([
    "POST",
    "PUT",
    "PATCH",
    "DELETE",
    "HEAD",
  ])("401 on %s to the selection path", async (method) => {
    expect((await call(SELECTION, WL, method)).status).toBe(401);
  });

  it("401 on another path even with a valid session cookie", async () => {
    mockGetToken.mockResolvedValue({ sub: "user-1" });
    expect((await call("/api/v1/knowledge", WL)).status).toBe(401);
  });

  it("does not change the agent bearer: it still passes on any /api/v1 path", async () => {
    const res = await call(
      "/api/v1/knowledge",
      "Bearer cogni_ag_sk_v1_test.payload.signature"
    );
    expect(res.status).toBe(200);
  });

  it("leaves a request with no bearer and no session at 401", async () => {
    const res = await proxy(
      new NextRequest(new URL(SELECTION, "http://localhost:3000"))
    );
    expect(res.status).toBe(401);
  });
});
