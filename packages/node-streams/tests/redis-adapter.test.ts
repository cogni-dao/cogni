// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/node-streams/tests/redis-adapter`
 * Purpose: Unit tests for RedisNodeStreamAdapter — publish args, parseEntry, subscribe replay.
 * Scope: Mocked ioredis. Does not connect to real Redis.
 * Invariants:
 *   - REDIS_MAXLEN_ENFORCED: Every XADD includes MAXLEN
 * Side-effects: none (mocked Redis)
 * Links: src/redis-node-stream.adapter.ts
 * @internal
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CiStatusEvent,
  NodeEventBase,
  NodeEventTruncatedEvent,
} from "../src/node-event.js";
import {
  NODE_STREAM_MAX_EVENT_BYTES,
  NODE_STREAM_MAXLEN,
} from "../src/node-stream.port.js";
import {
  boundNodeEventForStream,
  RedisNodeStreamAdapter,
  sanitizeRedisError,
} from "../src/redis-node-stream.adapter.js";

// -- Mock helpers (pattern from redis-run-stream.adapter.spec.ts) --

function createMockRedis() {
  const mock = {
    xadd: vi.fn().mockResolvedValue("1-0"),
    xrange: vi.fn().mockResolvedValue([]),
    xread: vi.fn().mockResolvedValue(null),
    xlen: vi.fn().mockResolvedValue(0),
    duplicate: vi.fn(),
    disconnect: vi.fn(),
  };
  const blockMock = {
    xread: vi.fn().mockResolvedValue(null),
    disconnect: vi.fn(),
  };
  mock.duplicate.mockReturnValue(blockMock);
  return { mock, blockMock };
}

function makeEvent(type: string): NodeEventBase {
  return { type, timestamp: "2026-04-05T00:00:00.000Z", source: "test" };
}

function encodeEntry(id: string, event: NodeEventBase): [string, string[]] {
  return [id, ["data", JSON.stringify(event)]];
}

async function collectAsync<T>(
  iter: AsyncIterable<T>,
  max = 100
): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iter) {
    items.push(item);
    if (items.length >= max) break;
  }
  return items;
}

// -- Tests --

describe("RedisNodeStreamAdapter", () => {
  const streamKey = "node:test-node:events";
  let redisMock: ReturnType<typeof createMockRedis>["mock"];
  let blockMock: ReturnType<typeof createMockRedis>["blockMock"];
  let adapter: RedisNodeStreamAdapter;

  beforeEach(() => {
    vi.clearAllMocks();
    const mocks = createMockRedis();
    redisMock = mocks.mock;
    blockMock = mocks.blockMock;
    adapter = new RedisNodeStreamAdapter(redisMock as never);
  });

  describe("publish", () => {
    it("calls xadd with MAXLEN and serialized event", async () => {
      const event = makeEvent("health");
      await adapter.publish(streamKey, event);

      expect(redisMock.xadd).toHaveBeenCalledWith(
        streamKey,
        "MAXLEN",
        "~",
        String(NODE_STREAM_MAXLEN),
        "*",
        "data",
        JSON.stringify(event)
      );
    });

    it("respects custom maxlen option", async () => {
      const customAdapter = new RedisNodeStreamAdapter(redisMock as never, {
        maxlen: 500,
      });
      await customAdapter.publish(streamKey, makeEvent("health"));

      expect(redisMock.xadd).toHaveBeenCalledWith(
        streamKey,
        "MAXLEN",
        "~",
        "500",
        "*",
        "data",
        expect.any(String)
      );
    });

    it("clips long commitMessage with multi-byte UTF-8 and JSON escaping while preserving commitSha", async () => {
      const event: CiStatusEvent = {
        type: "ci_status",
        timestamp: "2026-04-05T00:00:00.000Z",
        source: "github-actions",
        branch: "main",
        conclusion: "success",
        workflowName: "CI",
        runUrl: "https://github.com/org/repo/actions/runs/1",
        commitSha: "abcdef1234567890",
        commitMessage: Array.from(
          { length: 20_000 },
          () => '"\\\n\u0001😀'
        ).join(""),
      };

      await adapter.publish(streamKey, event);

      const xaddCall = redisMock.xadd.mock.calls[0];
      const payload = xaddCall?.[6] as string;
      expect(Buffer.byteLength(payload, "utf8")).toBeLessThanOrEqual(
        NODE_STREAM_MAX_EVENT_BYTES
      );
      const parsed = JSON.parse(payload) as CiStatusEvent;
      expect(parsed.type).toBe("ci_status");
      expect(parsed.commitSha).toBe("abcdef1234567890");
      expect(parsed.source).toBe("github-actions");
      expect(parsed.commitMessage).toContain("…");
    });

    it("falls back to node_event_truncated when non-prose fields exceed budget", async () => {
      const hugeEvent = {
        ...makeEvent("health"),
        extraArray: Array.from({ length: 10_000 }, (_, i) => `item-${i}`),
      } as NodeEventBase & { extraArray: string[] };

      const bounded = boundNodeEventForStream(hugeEvent);
      expect(Buffer.byteLength(bounded.data, "utf8")).toBeLessThanOrEqual(
        NODE_STREAM_MAX_EVENT_BYTES
      );
      const fallback = bounded.event as NodeEventTruncatedEvent;
      expect(fallback.type).toBe("node_event_truncated");
      expect(fallback.originalType).toBe("health");
      expect(fallback.truncated).toBe(true);
      expect(fallback.originalBytes).toBeGreaterThan(
        NODE_STREAM_MAX_EVENT_BYTES
      );

      await adapter.publish(streamKey, hugeEvent);
      const xaddPayload = redisMock.xadd.mock.calls[0]?.[6] as string;
      expect(Buffer.byteLength(xaddPayload, "utf8")).toBeLessThanOrEqual(
        NODE_STREAM_MAX_EVENT_BYTES
      );
    });

    it("sanitizes Redis errors on publish, subscribe, and streamLength", async () => {
      const agg = new AggregateError(
        [
          Object.assign(new Error("connect ECONNREFUSED"), {
            code: "ECONNREFUSED",
          }),
        ],
        ""
      );
      Object.assign(agg, {
        command: { name: "xadd", args: ["huge".repeat(10_000)] },
        cause: new Error("root"),
      });

      const direct = sanitizeRedisError(agg, "xadd") as Error & {
        command?: unknown;
        cause?: unknown;
        code?: string;
      };
      expect("command" in direct).toBe(false);
      expect("cause" in direct).toBe(false);
      expect(direct.code).toBe("ECONNREFUSED");
      expect(Buffer.byteLength(direct.message, "utf8")).toBeLessThanOrEqual(
        512
      );

      redisMock.xadd.mockRejectedValueOnce(agg);
      await expect(
        adapter.publish(streamKey, makeEvent("health"))
      ).rejects.toSatisfy(
        (e: Error & { command?: unknown; cause?: unknown; code?: string }) =>
          e.message.includes("Redis xadd failed") &&
          e.code === "ECONNREFUSED" &&
          !("command" in e) &&
          !("cause" in e)
      );

      redisMock.xrange.mockRejectedValueOnce(agg);
      await expect(
        collectAsync(
          adapter.subscribe(streamKey, new AbortController().signal, "0-0")
        )
      ).rejects.toThrow("Redis xrange failed");

      redisMock.duplicate.mockImplementationOnce(() => {
        throw agg;
      });
      await expect(
        collectAsync(adapter.subscribe(streamKey, new AbortController().signal))
      ).rejects.toThrow("Redis duplicate failed");

      blockMock.xread.mockRejectedValueOnce(agg);
      await expect(
        collectAsync(adapter.subscribe(streamKey, new AbortController().signal))
      ).rejects.toThrow("Redis xread failed");

      redisMock.xlen.mockRejectedValueOnce(agg);
      await expect(adapter.streamLength(streamKey)).rejects.toThrow(
        "Redis xlen failed"
      );
    });
  });

  describe("subscribe", () => {
    it("replays entries from cursor via XRANGE", async () => {
      const event1 = makeEvent("health");
      const event2 = makeEvent("ci_status");
      redisMock.xrange.mockResolvedValue([
        encodeEntry("100-0", event1), // cursor entry — should be skipped
        encodeEntry("101-0", event2),
      ]);

      const controller = new AbortController();
      // After replay, abort to stop live reads
      blockMock.xread.mockImplementation(async () => {
        controller.abort();
        return null;
      });

      const items = await collectAsync(
        adapter.subscribe(streamKey, controller.signal, "100-0")
      );

      // Should skip the cursor entry (100-0) and yield only 101-0
      expect(items).toHaveLength(1);
      expect(items[0]?.id).toBe("101-0");
      expect(items[0]?.event.type).toBe("ci_status");
    });

    it("throws on missing data field", async () => {
      redisMock.xrange.mockResolvedValue([
        ["200-0", ["other_field", "value"]], // no "data" field
      ]);

      const controller = new AbortController();

      await expect(
        collectAsync(adapter.subscribe(streamKey, controller.signal, "199-0"))
      ).rejects.toThrow("missing 'data' field");
    });

    it("disconnects blockClient on abort", async () => {
      const controller = new AbortController();
      blockMock.xread.mockImplementation(async () => {
        controller.abort();
        return null;
      });

      await collectAsync(adapter.subscribe(streamKey, controller.signal));

      expect(blockMock.disconnect).toHaveBeenCalled();
    });
  });

  describe("streamLength", () => {
    it("returns xlen result", async () => {
      redisMock.xlen.mockResolvedValue(42);
      const len = await adapter.streamLength(streamKey);
      expect(len).toBe(42);
    });
  });
});
