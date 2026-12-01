// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/metrics-goals-route`
 * Purpose: Prove GET /api/v1/metrics/goals forwards its query string to the published metrics handler. The route once called `goals()` with no argument, so `?history=none` was ignored and `?history=x` answered 200 with the full read (subtask.0009).
 * Scope: Real route, real facade, real published handler over a stubbed container. Auth and logging wrapper mocked. No DB, no network.
 * Invariants: HISTORY_QUERY_FORWARDED (none -> historyMode none; absent -> full; invalid -> 400)
 * Side-effects: none
 * Links: src/app/api/v1/metrics/goals/route.ts, src/app/_facades/metrics.server.ts
 */

import { describe, expect, it, vi } from "vitest";

const container = vi.hoisted(() => ({
  log: { error: vi.fn() },
  goalMetrics: undefined as unknown,
  goalProgress: vi.fn(),
  knowledgeStorePort: undefined as unknown,
}));
const log = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@/app/_lib/auth/session", () => ({ getSessionUser: vi.fn() }));
vi.mock("@/bootstrap/container", () => ({ getContainer: () => container }));
vi.mock("@/bootstrap/http", () => ({
  wrapRouteHandlerWithLogging:
    (
      _options: unknown,
      handler: (
        ctx: { log: typeof log; reqId: string; routeId: string },
        request: Request,
        user: { userId: string }
      ) => Promise<Response>
    ) =>
    (request: Request) =>
      handler({ log, reqId: "req-1", routeId: "metrics.goalsRead" }, request, {
        userId: "agent-1",
      }),
}));

import { GET } from "@/app/api/v1/metrics/goals/route";

function call(query: string): Promise<Response> {
  return (GET as unknown as (request: Request) => Promise<Response>)(
    new Request(`https://test.cognidao.org/api/v1/metrics/goals${query}`)
  );
}

describe("GET /api/v1/metrics/goals: history query forwarded to the handler", () => {
  container.goalProgress.mockResolvedValue({
    asOf: "2026-12-01T00:00:00.000Z",
    environment: "local",
    goals: [],
  });

  it("serves historyMode none for ?history=none (route once dropped the query)", async () => {
    const res = await call("?history=none");
    expect(res.status).toBe(200);
    expect((await res.json()).historyMode).toBe("none");
  });

  it("keeps historyMode full for a plain read with no query", async () => {
    const res = await call("");
    expect(res.status).toBe(200);
    expect((await res.json()).historyMode).toBe("full");
  });

  it("answers 400 for ?history=x (route once answered 200 full)", async () => {
    const res = await call("?history=x");
    expect(res.status).toBe(400);
  });
});
