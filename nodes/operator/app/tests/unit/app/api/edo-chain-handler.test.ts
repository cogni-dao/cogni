// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/edo-chain-handler`
 * Purpose: Prove `handleChainGet` (task.5559) enforces bounded traversal (`default maxDepth=2`, `max=5`),
 *   rejects invalid depth/direction with 400, rejects unauthenticated callers with 401, maps missing roots to 404,
 *   and preserves existing `KnowledgeBusyError` -> HTTP 503 with `Retry-After: 2` and `retryable: true`.
 * Side-effects: none (mocked container)
 * Links: src/app/api/v1/edo/_handlers.ts, task.5559
 * @internal
 */

import { KnowledgeBusyError } from "@cogni-dao/knowledge-store";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getChain = vi.fn();
const logInfo = vi.fn();

vi.mock("@/bootstrap/container", () => ({
  getContainer: () => ({
    edoCapability: { getChain },
    log: { info: logInfo, warn: vi.fn() },
  }),
}));

import { handleChainGet } from "@/app/api/v1/edo/_handlers";

const session = {
  id: "user-1",
  walletAddress: "0x070075F1389Ae1182aBac722B36CA12285d0c949",
  displayName: null,
} as never;

describe("GET /api/v1/edo/chain/:id handler (task.5559)", () => {
  beforeEach(() => {
    getChain.mockReset();
    logInfo.mockReset();
  });

  it("defaults maxDepth to 2 and accepts explicit ?direction=out&maxDepth=5", async () => {
    getChain.mockResolvedValue({ root: { id: "r1" }, chain: [{ id: "r1" }] });

    const defRes = await handleChainGet(
      new Request("http://x/api/v1/edo/chain/r1"),
      session,
      "r1"
    );
    expect(defRes.status).toBe(200);
    expect(getChain).toHaveBeenCalledWith({
      rootId: "r1",
      direction: "both",
      maxDepth: 2,
    });

    const maxRes = await handleChainGet(
      new Request("http://x/api/v1/edo/chain/r1?direction=out&maxDepth=5"),
      session,
      "r1"
    );
    expect(maxRes.status).toBe(200);
    expect(getChain).toHaveBeenCalledWith({
      rootId: "r1",
      direction: "out",
      maxDepth: 5,
    });
  });

  it.each([
    "6",
    "10",
    "0",
    "2.5",
  ])("rejects out-of-range or non-integer maxDepth=%s with 400", async (maxDepth) => {
    const res = await handleChainGet(
      new Request(`http://x/api/v1/edo/chain/r1?maxDepth=${maxDepth}`),
      session,
      "r1"
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(
      "invalid maxDepth; expected integer 1..5"
    );
    expect(getChain).not.toHaveBeenCalled();
  });

  it("maps KnowledgeBusyError to HTTP 503 with Retry-After: 2", async () => {
    getChain.mockRejectedValue(new KnowledgeBusyError("doltgres busy"));
    const res = await handleChainGet(
      new Request("http://x/api/v1/edo/chain/r1?direction=out&maxDepth=2"),
      session,
      "r1"
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("2");
    expect(await res.json()).toMatchObject({
      error: "doltgres busy",
      retryable: true,
    });
  });

  it("returns 404 when root entry is missing and 401 when unauthenticated", async () => {
    const unauth = await handleChainGet(
      new Request("http://x/api/v1/edo/chain/r1"),
      null,
      "r1"
    );
    expect(unauth.status).toBe(401);

    getChain.mockRejectedValue(
      new Error("getChain: root entry 'r1' not found")
    );
    const miss = await handleChainGet(
      new Request("http://x/api/v1/edo/chain/r1"),
      session,
      "r1"
    );
    expect(miss.status).toBe(404);
  });
});
