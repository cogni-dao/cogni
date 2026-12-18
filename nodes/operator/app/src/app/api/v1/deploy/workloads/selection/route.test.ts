// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/deploy/workloads/selection` (test)
 * Purpose: Pin the selection read (task.5539): 200 selected and not selected, 200 with no row, 401 for every refusal
 *   class (no bearer, malformed, forged, cross-workload, closed or unknown attempt), 503 with no root and on a store
 *   error, and no token material in any log.
 * Scope: Unit tests over a mocked env, store and logging wrapper. No IO.
 * Side-effects: none
 * Links: src/app/api/v1/deploy/workloads/selection/route.ts
 * @public
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { mintWorkloadToken } from "@/features/node-deploy/workload-identity";

const ROOT = "a".repeat(64);
const NODE = "4b06359a-0000-4000-8000-000000000001";
const ATTEMPT = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";
const claims = {
  nodeId: NODE,
  env: "candidate-a",
  workload: "app",
  attemptId: ATTEMPT,
};

const env: { WORKLOAD_IDENTITY_ROOT: string | undefined } = {
  WORKLOAD_IDENTITY_ROOT: ROOT,
};
const attemptFor = vi.fn();
const storeOverride: { current: unknown } = { current: undefined };
const getSelection = vi.fn();
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

vi.mock("@/shared/env", () => ({ serverEnv: () => env }));
vi.mock("@/bootstrap/capabilities/node-deploy-store", () => ({
  createNodeDeployStore: () =>
    storeOverride.current ?? { attemptFor, getSelection },
}));
vi.mock("@/bootstrap/http", () => ({
  wrapRouteHandlerWithLogging:
    (_config: unknown, handler: (...args: unknown[]) => Promise<Response>) =>
    (request: Request) =>
      handler({ log, reqId: "req-1", routeId: "test" }, request, undefined),
}));

const get = async (authorization?: string): Promise<Response> => {
  const { GET } = await import("./route");
  return GET(
    new Request("https://operator.example/api/v1/deploy/workloads/selection", {
      headers: authorization ? { authorization } : {},
    }) as never
  );
};
const bearer = (c = claims, root = ROOT) =>
  `Bearer ${mintWorkloadToken(root, c)}`;
const attempt = (phase: string, id = ATTEMPT) => ({ id, phase });
const row = (selectedAttemptId: string | null, seq = 1_700_000_000_000) => ({
  nodeId: NODE,
  env: "candidate-a",
  workload: "app",
  selectedAttemptId,
  seq,
  updatedAt: new Date(),
});

beforeEach(() => {
  storeOverride.current = undefined;
  env.WORKLOAD_IDENTITY_ROOT = ROOT;
  attemptFor.mockReset();
  getSelection.mockReset();
  for (const fn of Object.values(log)) fn.mockReset();
  attemptFor.mockResolvedValue(attempt("active"));
  getSelection.mockResolvedValue(row(ATTEMPT));
});

describe("GET /api/v1/deploy/workloads/selection", () => {
  it("200 selected: the caller's attempt is the selected one", async () => {
    const res = await get(bearer());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      nodeId: NODE,
      env: "candidate-a",
      workload: "app",
      attemptId: ATTEMPT,
      seq: 1_700_000_000_000,
      selectedAttemptId: ATTEMPT,
      selected: true,
    });
    expect(attemptFor).toHaveBeenCalledWith(
      { nodeId: NODE, env: "candidate-a", workload: "app" },
      ATTEMPT
    );
  });

  it("200 for the live attempt even with more than 200 newer attempts of the workload", async () => {
    const { MemoryStore, FakeClock, canaryApp } = await import(
      "@/features/node-deploy/testing"
    );
    const store = new MemoryStore(new FakeClock());
    const { release } = await store.recordRelease({
      nodeId: NODE,
      env: "candidate-a",
      workload: "app",
      sourceSha: "a".repeat(40),
      spec: canaryApp(),
      createdBy: "test",
    });
    const live = await store.insertAttempt(release.id, (n) => `k-${n}`);
    await store.updateAttempt(live.id, { phase: "active" });
    for (let i = 0; i < 250; i++) {
      const a = await store.insertAttempt(release.id, (n) => `k-${n}`);
      await store.updateAttempt(a.id, { phase: "failed" });
    }
    await store.selectAttempt(
      { nodeId: NODE, env: "candidate-a", workload: "app" },
      live.id,
      1_700_000_000_000
    );
    storeOverride.current = store;
    const res = await get(bearer({ ...claims, attemptId: live.id }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ selected: true });
  });

  it("200 not selected: another attempt is selected", async () => {
    getSelection.mockResolvedValue(row(OTHER));
    const body = await (await get(bearer())).json();
    expect(body).toMatchObject({ selectedAttemptId: OTHER, selected: false });
  });

  it("200 with no row yet: seq 0, nothing selected, not selected", async () => {
    getSelection.mockResolvedValue(undefined);
    const res = await get(bearer());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      seq: 0,
      selectedAttemptId: null,
      selected: false,
    });
  });

  it.each([
    "proving",
    "proven",
    "active",
    "retiring",
  ])("reads in phase %s", async (phase) => {
    attemptFor.mockResolvedValue(attempt(phase));
    expect((await get(bearer())).status).toBe(200);
  });

  it.each([
    "planned",
    "created",
    "closing",
    "retired",
    "failed",
    "lost",
  ])("401 for an attempt in phase %s, with no selection read", async (phase) => {
    attemptFor.mockResolvedValue(attempt(phase));
    const res = await get(bearer());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "workload_unauthorized" });
    expect(getSelection).not.toHaveBeenCalled();
  });

  it("401 for an attempt the workload does not have (cross-workload or unknown)", async () => {
    attemptFor.mockResolvedValue(undefined);
    const res = await get(bearer());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "workload_unauthorized" });
    expect(getSelection).not.toHaveBeenCalled();
  });

  it("401 for a token of another workload: the lookup is scoped to the token's workload, so it never finds this one's", async () => {
    attemptFor.mockImplementation(async (key: { workload: string }) =>
      key.workload === "app" ? attempt("active") : undefined
    );
    const res = await get(bearer({ ...claims, workload: "worker" }));
    expect(res.status).toBe(401);
  });

  it.each([
    ["no header", undefined],
    ["not a bearer", "Basic abc"],
    ["malformed token", "Bearer cogni_wl_v1_nope"],
    ["agent token", "Bearer cogni_ag_sk_v1_a.b.c"],
  ])("401 and no store read: %s", async (_name, header) => {
    const res = await get(header);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "workload_unauthorized" });
    expect(attemptFor).not.toHaveBeenCalled();
  });

  it("401 and no store read for a token minted under another root (forged)", async () => {
    const res = await get(bearer(claims, "b".repeat(64)));
    expect(res.status).toBe(401);
    expect(attemptFor).not.toHaveBeenCalled();
  });

  it("503 with no root for a well-formed token, never reading the store; a malformed one stays 401", async () => {
    env.WORKLOAD_IDENTITY_ROOT = undefined;
    const res = await get(bearer());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "selection_not_configured" });
    expect(attemptFor).not.toHaveBeenCalled();
    expect((await get("Bearer cogni_wl_v1_nope")).status).toBe(401);
  });

  it("503 on a store error, so the node keeps its last state", async () => {
    attemptFor.mockRejectedValue(new Error("db down"));
    const res = await get(bearer());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "selection_unavailable" });
  });

  it("logs the read with attempt and seq, and no log ever carries the token", async () => {
    const authorization = bearer();
    await get(authorization);
    await get("Bearer cogni_wl_v1_nope");
    attemptFor.mockRejectedValue(new Error("db down"));
    await get(authorization);
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "node_deploy_selection_read",
        attemptId: ATTEMPT,
        seq: 1_700_000_000_000,
        selected: true,
      }),
      "node_deploy_selection_read"
    );
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "node_deploy_selection_refused",
        reason: "malformed",
      }),
      "node_deploy_selection_refused"
    );
    const everything = JSON.stringify([
      log.info.mock.calls,
      log.warn.mock.calls,
      log.error.mock.calls,
    ]);
    expect(everything).not.toContain(authorization.slice("Bearer ".length));
    expect(everything).not.toContain(ROOT);
  });
});
