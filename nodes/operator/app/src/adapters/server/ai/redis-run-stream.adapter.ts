// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@adapters/server/ai/redis-run-stream.adapter`
 * Purpose: Redis Streams implementation of RunStreamPort for ephemeral event streaming.
 * Scope: Publishes AiEvents via XADD, subscribes via XRANGE+XREAD with cursor-based replay.
 * Invariants:
 *   - REDIS_IS_STREAM_PLANE: Only ephemeral stream data, not durable state
 *   - PUMP_TO_COMPLETION_VIA_REDIS: Publisher pumps all events regardless of subscriber count
 *   - SSE_FROM_REDIS_NOT_MEMORY: Subscribers read from Redis Streams, not in-process memory
 * Side-effects: Redis I/O
 * Links: https://node-template.cognidao.org/knowledge/graph-run-launch-contract §7-10
 * @public
 */

import type { AiEvent } from "@cogni/ai-core";
import type Redis from "ioredis";

import {
  RUN_STREAM_BLOCK_MS,
  RUN_STREAM_DEFAULT_TTL_SECONDS,
  RUN_STREAM_KEY_PREFIX,
  RUN_STREAM_MAX_EVENT_BYTES,
  RUN_STREAM_MAXLEN,
  type RunStreamEntry,
  type RunStreamPort,
} from "@/ports";
import { formatScalarErrorFields } from "@/shared/observability/server/logger";
import {
  DEFAULT_TRUNCATION_SUFFIX,
  safeJsonStringify,
  sliceUtf8,
  sliceUtf8WithSuffix,
} from "@/shared/util/utf8";

export { sliceUtf8, sliceUtf8WithSuffix } from "@/shared/util/utf8";

/** Terminal event types that signal stream completion. */
const TERMINAL_EVENT_TYPES = new Set<string>(["done", "error"]);

/** Maximum number of run IDs cached in ttlAppliedRunIds to bound adapter memory. */
const MAX_TTL_TRACKED_RUNS = 10_000;

/** Maximum UTF-8 byte length for sanitized Redis error messages. */
const MAX_REDIS_ERROR_BYTES = 512;

/** Maximum UTF-8 byte preview length for truncated tool args/results on the stream. */
const MAX_STREAM_TOOL_PREVIEW_BYTES = 2_048;

/** Maximum UTF-8 byte length for truncated status labels on the stream. */
const MAX_STREAM_STATUS_LABEL_BYTES = 256;

const TRUNCATION_SUFFIX = DEFAULT_TRUNCATION_SUFFIX;

function streamKey(runId: string): string {
  return `${RUN_STREAM_KEY_PREFIX}${runId}`;
}

function fitBoundedEvent<E extends AiEvent>(
  buildEvent: (budgetBytes: number) => E,
  initialBudget: number,
  maxBytes: number
): { event: E; data: string } {
  const startBudget = Math.max(0, initialBudget);
  const initialEvent = buildEvent(startBudget);
  const initialData = JSON.stringify(initialEvent);
  if (Buffer.byteLength(initialData, "utf8") <= maxBytes) {
    return { event: initialEvent, data: initialData };
  }

  let lo = 0;
  let hi = startBudget;
  let bestEvent = buildEvent(0);
  let bestData = JSON.stringify(bestEvent);

  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const candidate = buildEvent(mid);
    const data = JSON.stringify(candidate);
    if (Buffer.byteLength(data, "utf8") <= maxBytes) {
      lo = mid;
      bestEvent = candidate;
      bestData = data;
    } else {
      hi = mid - 1;
    }
  }

  return { event: bestEvent, data: bestData };
}

/**
 * Bound an AiEvent so its JSON-serialized UTF-8 payload never exceeds `maxBytes`.
 * Returns the original event untouched on the fast path when already within budget.
 */
export function boundAiEventForStream(
  event: AiEvent,
  maxBytes = RUN_STREAM_MAX_EVENT_BYTES
): { event: AiEvent; data: string } {
  const json = JSON.stringify(event);
  if (Buffer.byteLength(json, "utf8") <= maxBytes) {
    return { event, data: json };
  }

  switch (event.type) {
    case "text_delta":
      return fitBoundedEvent(
        (budget) => ({
          type: "text_delta",
          delta: sliceUtf8(event.delta, budget),
        }),
        maxBytes,
        maxBytes
      );

    case "assistant_final":
      return fitBoundedEvent(
        (budget) => ({
          type: "assistant_final",
          content: sliceUtf8WithSuffix(
            event.content,
            budget,
            TRUNCATION_SUFFIX
          ),
        }),
        maxBytes,
        maxBytes
      );

    case "tool_call_start": {
      const serializedArgs = safeJsonStringify(event.args);
      const originalBytes = Buffer.byteLength(serializedArgs, "utf8");
      return fitBoundedEvent(
        (budget) => ({
          type: "tool_call_start",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: {
            truncated: true,
            originalBytes,
            preview: sliceUtf8(serializedArgs, budget),
          },
        }),
        Math.min(MAX_STREAM_TOOL_PREVIEW_BYTES, maxBytes),
        maxBytes
      );
    }

    case "tool_call_result": {
      const serializedResult = safeJsonStringify(event.result);
      const originalBytes = Buffer.byteLength(serializedResult, "utf8");
      return fitBoundedEvent(
        (budget) => ({
          type: "tool_call_result",
          toolCallId: event.toolCallId,
          ...(event.isError !== undefined ? { isError: event.isError } : {}),
          result: {
            truncated: true,
            originalBytes,
            preview: sliceUtf8(serializedResult, budget),
          },
        }),
        Math.min(MAX_STREAM_TOOL_PREVIEW_BYTES, maxBytes),
        maxBytes
      );
    }

    case "status":
      return fitBoundedEvent(
        (budget) => ({
          type: "status",
          phase: event.phase,
          ...(event.label !== undefined
            ? { label: sliceUtf8(event.label, budget) }
            : {}),
        }),
        Math.min(MAX_STREAM_STATUS_LABEL_BYTES, maxBytes),
        maxBytes
      );

    case "done": {
      const minimal: AiEvent = { type: "done" };
      const minimalData = JSON.stringify(minimal);
      return { event: minimal, data: minimalData };
    }

    default:
      return { event, data: json };
  }
}

/**
 * Strip heavy ioredis `command`/`cause`/AggregateError arrays from Redis errors and cap message bytes.
 */
export function sanitizeRedisError(err: unknown, context: string): Error {
  const { errorName, errorCode, errorMessage } = formatScalarErrorFields(err);
  const cappedMessage = sliceUtf8WithSuffix(
    `Redis ${context} failed: ${errorMessage}`,
    MAX_REDIS_ERROR_BYTES,
    "…"
  );
  const sanitized = new Error(cappedMessage);
  sanitized.name = errorName;
  if (errorCode !== undefined) {
    (sanitized as Error & { code?: string }).code = errorCode;
  }
  return sanitized;
}

/**
 * Parse a Redis stream entry [id, fields[]] into a RunStreamEntry.
 * Fields are flat arrays: ["data", "{json}", ...].
 */
function parseEntry(raw: [string, string[]]): RunStreamEntry {
  const [id, fields] = raw;
  // Fields is a flat array of key-value pairs: [key1, val1, key2, val2, ...]
  let data: string | undefined;
  for (let i = 0; i < fields.length; i += 2) {
    if (fields[i] === "data") {
      data = fields[i + 1];
      break;
    }
  }
  if (!data) {
    throw new Error(`Stream entry ${id} missing 'data' field`);
  }
  return { id, event: JSON.parse(data) as AiEvent };
}

export class RedisRunStreamAdapter implements RunStreamPort {
  private readonly ttlAppliedRunIds = new Set<string>();

  constructor(private readonly redis: Redis) {}

  async publish(runId: string, event: AiEvent): Promise<void> {
    const key = streamKey(runId);
    const { data } = boundAiEventForStream(event);
    try {
      await this.redis.xadd(
        key,
        "MAXLEN",
        "~",
        String(RUN_STREAM_MAXLEN),
        "*",
        "data",
        data
      );
    } catch (err) {
      throw sanitizeRedisError(err, "xadd");
    }

    if (!this.ttlAppliedRunIds.has(runId)) {
      try {
        await this.redis.expire(key, RUN_STREAM_DEFAULT_TTL_SECONDS);
        if (this.ttlAppliedRunIds.size >= MAX_TTL_TRACKED_RUNS) {
          const oldest = this.ttlAppliedRunIds.values().next().value;
          if (oldest !== undefined) {
            this.ttlAppliedRunIds.delete(oldest);
          }
        }
        this.ttlAppliedRunIds.add(runId);
      } catch (err) {
        this.ttlAppliedRunIds.delete(runId);
        throw sanitizeRedisError(err, "expire");
      }
    }
  }

  async *subscribe(
    runId: string,
    signal: AbortSignal,
    fromId?: string
  ): AsyncIterable<RunStreamEntry> {
    const key = streamKey(runId);

    // Phase 1: Replay — catch up from cursor via XRANGE
    // Track last yielded ID so Phase 2 XREAD starts after the last replayed entry.
    let cursor = fromId ?? "0-0";

    if (fromId) {
      let replayEntries: Array<[string, string[]]>;
      try {
        replayEntries = await this.redis.xrange(key, fromId, "+");
      } catch (err) {
        throw sanitizeRedisError(err, "xrange");
      }
      for (const raw of replayEntries) {
        if (signal.aborted) return;
        // Skip the fromId entry itself (XRANGE is inclusive)
        if (raw[0] === fromId) continue;
        const entry = parseEntry(raw);
        cursor = entry.id;
        yield entry;
        if (TERMINAL_EVENT_TYPES.has(entry.event.type)) return;
      }
    }

    // Phase 2: Live reads — block-wait for new events via XREAD
    // Use a dedicated client for blocking reads to avoid blocking the shared connection.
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
            RUN_STREAM_BLOCK_MS,
            "STREAMS",
            key,
            cursor
          );
        } catch (err) {
          throw sanitizeRedisError(err, "xread");
        }

        if (signal.aborted) return;
        if (!result) continue; // timeout, retry

        for (const [, entries] of result) {
          for (const raw of entries) {
            if (signal.aborted) return;
            const entry = parseEntry(raw);
            cursor = entry.id;
            yield entry;
            if (TERMINAL_EVENT_TYPES.has(entry.event.type)) return;
          }
        }
      }
    } finally {
      blockClient.disconnect();
    }
  }

  async expire(runId: string, ttlSeconds: number): Promise<void> {
    const key = streamKey(runId);
    try {
      await this.redis.expire(key, ttlSeconds);
      this.ttlAppliedRunIds.delete(runId);
    } catch (err) {
      this.ttlAppliedRunIds.delete(runId);
      throw sanitizeRedisError(err, "expire");
    }
  }

  async streamLength(runId: string): Promise<number> {
    const key = streamKey(runId);
    try {
      return await this.redis.xlen(key);
    } catch (err) {
      throw sanitizeRedisError(err, "xlen");
    }
  }
}
