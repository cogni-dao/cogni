// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/node-streams/redis-node-stream.adapter`
 * Purpose: Redis Streams implementation of NodeStreamPort for continuous node-level events.
 * Scope: XADD with MAXLEN for publish, XRANGE+XREAD for subscribe. Does not manage Redis connections or TTL policies.
 * Invariants:
 *   - REDIS_MAXLEN_ENFORCED: Every XADD includes MAXLEN ~2000
 *   - NODE_STREAM_NOT_RUN_STREAM: No terminal events — streams are continuous
 * Side-effects: IO (Redis commands via ioredis)
 * Links: NodeStreamPort, node-stream.port, ioredis
 * @public
 */

import type Redis from "ioredis";
import type { NodeEventBase, NodeEventTruncatedEvent } from "./node-event.js";
import {
  NODE_STREAM_BLOCK_MS,
  NODE_STREAM_MAX_EVENT_BYTES,
  NODE_STREAM_MAXLEN,
  type NodeStreamEntry,
  type NodeStreamPort,
} from "./node-stream.port.js";

const MAX_PROSE_FIELD_BYTES = 512;
const MAX_REDIS_ERROR_BYTES = 512;

/**
 * Structural fields preserved before falling back to `node_event_truncated`.
 * Prose fields (e.g. `commitMessage`, custom messages/details) are clipped first.
 */
const STRUCTURAL_EVENT_FIELDS = new Set<string>([
  "type",
  "timestamp",
  "source",
  "commitSha",
  "branch",
  "workflowName",
  "runUrl",
  "environment",
  "status",
  "actor",
  "url",
  "conclusion",
  "httpStatus",
  "latencyMs",
  "heapUsedMb",
  "rssMb",
  "uptimeSeconds",
  "eventLoopDelayMs",
]);

function sliceUtf8(str: string, maxBytes: number): string {
  if (maxBytes <= 0 || str.length === 0) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;

  let lo = 0;
  let hi = Math.min(str.length, maxBytes);
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(str.slice(0, mid), "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  if (lo > 0) {
    const code = str.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      lo -= 1;
    }
  }
  return str.slice(0, lo);
}

function sliceUtf8WithSuffix(
  str: string,
  maxBytes: number,
  suffix = "…"
): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;

  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (maxBytes <= suffixBytes) {
    return sliceUtf8(suffix, maxBytes);
  }
  return `${sliceUtf8(str, maxBytes - suffixBytes)}${suffix}`;
}

function fitBoundedJson<E>(
  buildEvent: (budgetBytes: number) => E,
  initialBudget: number,
  maxBytes: number
): { event: E; data: string; fits: boolean } {
  const startBudget = Math.max(0, initialBudget);
  const initialEvent = buildEvent(startBudget);
  const initialData = JSON.stringify(initialEvent);
  if (Buffer.byteLength(initialData, "utf8") <= maxBytes) {
    return { event: initialEvent, data: initialData, fits: true };
  }

  let lo = 0;
  let hi = startBudget;
  let bestEvent = buildEvent(0);
  let bestData = JSON.stringify(bestEvent);
  let fits = Buffer.byteLength(bestData, "utf8") <= maxBytes;

  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const candidate = buildEvent(mid);
    const data = JSON.stringify(candidate);
    if (Buffer.byteLength(data, "utf8") <= maxBytes) {
      lo = mid;
      bestEvent = candidate;
      bestData = data;
      fits = true;
    } else {
      hi = mid - 1;
    }
  }

  return { event: bestEvent, data: bestData, fits };
}

/**
 * Bound a NodeEvent so its JSON-serialized UTF-8 payload never exceeds `maxBytes`.
 * Keeps the fast path untouched; clips prose fields first, then falls back to `node_event_truncated`.
 */
export function boundNodeEventForStream<T extends NodeEventBase>(
  event: T,
  maxBytes = NODE_STREAM_MAX_EVENT_BYTES
): { event: T | NodeEventTruncatedEvent; data: string } {
  const json = JSON.stringify(event);
  const originalBytes = Buffer.byteLength(json, "utf8");
  if (originalBytes <= maxBytes) {
    return { event, data: json };
  }

  const eventRecord = event as unknown as Record<string, unknown>;
  const proseKeys = Object.keys(eventRecord).filter(
    (key) =>
      !STRUCTURAL_EVENT_FIELDS.has(key) && typeof eventRecord[key] === "string"
  );

  if (proseKeys.length > 0) {
    const clipped = fitBoundedJson(
      (budget) => {
        const clone: Record<string, unknown> = { ...eventRecord };
        for (const key of proseKeys) {
          const val = clone[key];
          if (typeof val === "string") {
            clone[key] = sliceUtf8WithSuffix(val, budget, "…");
          }
        }
        return clone as T;
      },
      Math.min(MAX_PROSE_FIELD_BYTES, maxBytes),
      maxBytes
    );
    if (clipped.fits) {
      return { event: clipped.event, data: clipped.data };
    }
  }

  const fallbackResult = fitBoundedJson<NodeEventTruncatedEvent>(
    (budget) => ({
      type: "node_event_truncated",
      originalType: sliceUtf8(event.type, Math.max(16, budget)),
      timestamp: sliceUtf8(event.timestamp, Math.max(32, budget)),
      source: sliceUtf8WithSuffix(event.source, budget, "…"),
      truncated: true,
      originalBytes,
    }),
    maxBytes,
    maxBytes
  );
  return { event: fallbackResult.event, data: fallbackResult.data };
}

function extractRedisErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    if (err.message.trim().length > 0) {
      return err.message;
    }
    const maybeAgg = err as Error & { errors?: unknown[] };
    if (Array.isArray(maybeAgg.errors) && maybeAgg.errors.length > 0) {
      const inner = maybeAgg.errors
        .map((item) => (item instanceof Error ? item.message : String(item)))
        .filter((msg) => msg.trim().length > 0)
        .join("; ");
      if (inner.length > 0) return inner;
    }
    return err.name || "Unknown Redis error";
  }
  if (typeof err === "string" && err.trim().length > 0) {
    return err;
  }
  return "Unknown Redis error";
}

function extractRedisErrorCode(err: unknown): string | undefined {
  if (err && typeof err === "object") {
    const directCode = (err as { code?: unknown }).code;
    if (typeof directCode === "string" && directCode.length > 0) {
      return directCode;
    }
    const nested = (err as { errors?: unknown }).errors;
    if (Array.isArray(nested)) {
      for (const item of nested) {
        if (item && typeof item === "object") {
          const itemCode = (item as { code?: unknown }).code;
          if (typeof itemCode === "string" && itemCode.length > 0) {
            return itemCode;
          }
        }
      }
    }
  }
  return undefined;
}

/**
 * Strip heavy ioredis `command`/`cause`/AggregateError arrays from Redis errors and cap message bytes.
 */
export function sanitizeRedisError(err: unknown, context: string): Error {
  const rawMessage = extractRedisErrorMessage(err);
  const cappedMessage = sliceUtf8WithSuffix(
    `Redis ${context} failed: ${rawMessage}`,
    MAX_REDIS_ERROR_BYTES,
    "…"
  );
  const sanitized = new Error(cappedMessage);
  if (err instanceof Error && err.name) {
    sanitized.name = err.name;
  }
  const code = extractRedisErrorCode(err);
  if (code !== undefined) {
    (sanitized as Error & { code?: string }).code = code;
  }
  return sanitized;
}

function parseEntry<T extends NodeEventBase>(
  raw: [string, string[]]
): NodeStreamEntry<T> {
  const [id, fields] = raw;
  let data: string | undefined;
  for (let i = 0; i < fields.length; i += 2) {
    if (fields[i] === "data") {
      data = fields[i + 1];
      break;
    }
  }
  if (!data) throw new Error(`Stream entry ${id} missing 'data' field`);
  return { id, event: JSON.parse(data) as T };
}

export class RedisNodeStreamAdapter<T extends NodeEventBase = NodeEventBase>
  implements NodeStreamPort<T>
{
  private readonly maxlen: number;

  constructor(
    private readonly redis: Redis,
    opts?: { maxlen?: number }
  ) {
    this.maxlen = opts?.maxlen ?? NODE_STREAM_MAXLEN;
  }

  async publish(streamKey: string, event: T): Promise<void> {
    const { data } = boundNodeEventForStream(event);
    try {
      await this.redis.xadd(
        streamKey,
        "MAXLEN",
        "~",
        String(this.maxlen),
        "*",
        "data",
        data
      );
    } catch (err) {
      throw sanitizeRedisError(err, "xadd");
    }
  }

  async *subscribe(
    streamKey: string,
    signal: AbortSignal,
    fromId?: string
  ): AsyncIterable<NodeStreamEntry<T>> {
    // Phase 1: Replay from cursor via XRANGE
    let cursor = fromId ?? "0-0";

    if (fromId) {
      let replayEntries: Array<[string, string[]]>;
      try {
        replayEntries = await this.redis.xrange(streamKey, fromId, "+");
      } catch (err) {
        throw sanitizeRedisError(err, "xrange");
      }
      for (const raw of replayEntries) {
        if (signal.aborted) return;
        if (raw[0] === fromId) continue; // XRANGE is inclusive, skip cursor entry
        const entry = parseEntry<T>(raw);
        cursor = entry.id;
        yield entry;
      }
    }

    // Phase 2: Live reads via XREAD BLOCK (dedicated client to avoid blocking shared pool)
    let blockClient: Redis;
    try {
      blockClient = this.redis.duplicate();
    } catch (err) {
      throw sanitizeRedisError(err, "duplicate");
    }
    try {
      while (!signal.aborted) {
        let result: Array<[string, Array<[string, string[]]>]> | null;
        try {
          result = await blockClient.xread(
            "COUNT",
            100,
            "BLOCK",
            NODE_STREAM_BLOCK_MS,
            "STREAMS",
            streamKey,
            cursor
          );
        } catch (err) {
          throw sanitizeRedisError(err, "xread");
        }

        if (signal.aborted) return;
        if (!result) continue;

        for (const [, entries] of result) {
          for (const raw of entries) {
            if (signal.aborted) return;
            const entry = parseEntry<T>(raw);
            cursor = entry.id;
            yield entry;
          }
        }
      }
    } finally {
      blockClient.disconnect();
    }
  }

  async streamLength(streamKey: string): Promise<number> {
    try {
      return await this.redis.xlen(streamKey);
    } catch (err) {
      throw sanitizeRedisError(err, "xlen");
    }
  }
}
