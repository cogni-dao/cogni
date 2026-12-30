// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@adapters/server/ai/thread-persistence.adapter`
 * Purpose: Drizzle implementation of ThreadPersistencePort with RLS enforcement.
 * Scope: CRUD operations on ai_threads table within tenant-scoped transactions. Does not contain business logic or query optimization.
 * Invariants:
 *   - OPTIMISTIC_APPEND: UPDATE checks jsonb_array_length(messages) = expectedMessageCount
 *   - MAX_THREAD_MESSAGES: rejects saves exceeding 200 messages
 *   - TENANT_SCOPED: SET LOCAL app.current_user_id in every transaction
 *   - SOFT_DELETE_DEFAULT: all reads filter deleted_at IS NULL
 * Side-effects: IO (database transactions)
 * Links: https://node-template.cognidao.org/knowledge/thread-persistence-contract, ThreadPersistencePort
 * @public
 */

import type { ActorId } from "@cogni/ids";
import type { UIMessage } from "ai";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { Database } from "@/adapters/server/db/client";
import { setTenantContext } from "@/adapters/server/db/client";
import {
  ThreadConflictError,
  type ThreadPersistencePort,
  type ThreadSummary,
} from "@/ports";
import { aiThreads } from "@/shared/db/schema";
import {
  DEFAULT_TRUNCATION_SUFFIX,
  sliceUtf8WithSuffix,
} from "@/shared/util/utf8";

/** Maximum messages per thread — per MAX_THREAD_MESSAGES invariant. */
export const MAX_THREAD_MESSAGES = 200;

/** Maximum serialized UTF-8 byte budget for a persisted thread payload (512 KiB). */
export const MAX_THREAD_PAYLOAD_BYTES = 524_288;

/** Thrown when even a single trimmed final message exceeds MAX_THREAD_PAYLOAD_BYTES. */
export class ThreadPayloadTooLargeError extends Error {
  constructor(
    public readonly maxBytes: number,
    public readonly actualBytes: number
  ) {
    super(
      `Thread payload exceeds MAX_THREAD_PAYLOAD_BYTES (${maxBytes} bytes): ${actualBytes} bytes remain after trimming.`
    );
    this.name = "ThreadPayloadTooLargeError";
  }
}

function jsonUtf8Bytes(value: unknown): number {
  const serialized = JSON.stringify(value);
  return serialized === undefined ? 0 : Buffer.byteLength(serialized, "utf8");
}

function trimDynamicToolPayloads(
  msg: UIMessage,
  cloned: UIMessage[],
  maxBytes: number
): boolean {
  if (!Array.isArray(msg.parts)) return false;

  for (const part of msg.parts) {
    if (!part || typeof part !== "object") continue;
    const toolPart = part as Record<string, unknown>;
    if (toolPart.type !== "dynamic-tool") continue;

    for (const field of ["input", "output"] as const) {
      const value = toolPart[field];
      if (value === undefined) continue;
      const originalBytes = jsonUtf8Bytes(value);
      const stub = { truncated: true, originalBytes };
      const stubBytes = jsonUtf8Bytes(stub);
      if (originalBytes > stubBytes) {
        toolPart[field] = stub;
        if (jsonUtf8Bytes(cloned) <= maxBytes) {
          return true;
        }
      }
    }
  }
  return false;
}

function clipFinalMessageTextParts(
  finalMsg: UIMessage,
  cloned: UIMessage[],
  maxBytes: number
): boolean {
  if (!Array.isArray(finalMsg.parts)) return false;

  for (const part of finalMsg.parts) {
    if (!part || typeof part !== "object") continue;
    const candidate = part as { type?: unknown; text?: unknown };
    if (candidate.type !== "text" || typeof candidate.text !== "string") {
      continue;
    }

    const originalText = candidate.text;
    const originalTextBytes = Buffer.byteLength(originalText, "utf8");
    const suffixBytes = Buffer.byteLength(DEFAULT_TRUNCATION_SUFFIX, "utf8");
    if (originalTextBytes <= suffixBytes) continue;

    candidate.text = DEFAULT_TRUNCATION_SUFFIX;
    if (jsonUtf8Bytes(cloned) <= maxBytes) {
      // Binary search for largest prefix that keeps total payload <= maxBytes
      let lo = suffixBytes;
      let hi = originalTextBytes;
      let bestText = DEFAULT_TRUNCATION_SUFFIX;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        const nextText = sliceUtf8WithSuffix(
          originalText,
          mid,
          DEFAULT_TRUNCATION_SUFFIX
        );
        candidate.text = nextText;
        if (jsonUtf8Bytes(cloned) <= maxBytes) {
          lo = mid;
          bestText = nextText;
        } else {
          hi = mid - 1;
        }
      }
      candidate.text = bestText;
      return true;
    }
  }

  return jsonUtf8Bytes(cloned) <= maxBytes;
}

/**
 * Bound a thread message array within `maxBytes` UTF-8 JSON bytes without mutating `messages`.
 * Returns the original array untouched when already within budget.
 */
export function fitThreadMessagesWithinByteBudget(
  messages: UIMessage[],
  maxBytes = MAX_THREAD_PAYLOAD_BYTES
): UIMessage[] {
  if (jsonUtf8Bytes(messages) <= maxBytes) {
    return messages;
  }

  const cloned = structuredClone(messages);

  // Step 1: Trim dynamic-tool input/output on non-final messages (oldest first)
  for (let i = 0; i < cloned.length - 1; i++) {
    const msg = cloned[i];
    if (msg && trimDynamicToolPayloads(msg, cloned, maxBytes)) {
      return cloned;
    }
  }

  // Step 2: Drop oldest non-final messages while preserving the final message
  while (cloned.length > 1 && jsonUtf8Bytes(cloned) > maxBytes) {
    cloned.shift();
  }
  if (jsonUtf8Bytes(cloned) <= maxBytes) {
    return cloned;
  }

  // Step 3: Trim dynamic-tool payloads & text parts on the single remaining final message
  const finalMsg = cloned[0];
  if (finalMsg) {
    if (trimDynamicToolPayloads(finalMsg, cloned, maxBytes)) {
      return cloned;
    }
    if (clipFinalMessageTextParts(finalMsg, cloned, maxBytes)) {
      return cloned;
    }
  }

  const remainingBytes = jsonUtf8Bytes(cloned);
  if (remainingBytes > maxBytes) {
    throw new ThreadPayloadTooLargeError(maxBytes, remainingBytes);
  }
  return cloned;
}

/**
 * Drizzle-based implementation of ThreadPersistencePort.
 *
 * All operations run inside tenant-scoped transactions with
 * SET LOCAL app.current_user_id for RLS enforcement.
 */
export class DrizzleThreadPersistenceAdapter implements ThreadPersistencePort {
  constructor(
    private readonly db: Database,
    private readonly actorId: ActorId
  ) {}

  async loadThread(
    ownerUserId: string,
    stateKey: string
  ): Promise<UIMessage[]> {
    return this.db.transaction(async (tx) => {
      await setTenantContext(tx, this.actorId);

      const rows = await tx
        .select({ messages: aiThreads.messages })
        .from(aiThreads)
        .where(
          and(
            eq(aiThreads.ownerUserId, ownerUserId),
            eq(aiThreads.stateKey, stateKey),
            isNull(aiThreads.deletedAt)
          )
        )
        .limit(1);

      const row = rows[0];
      if (!row) return [];
      return row.messages as UIMessage[];
    });
  }

  async saveThread(
    ownerUserId: string,
    stateKey: string,
    messages: UIMessage[],
    expectedMessageCount: number,
    metadata?: Record<string, unknown>
  ): Promise<void> {
    // MAX_THREAD_MESSAGES enforcement
    if (messages.length > MAX_THREAD_MESSAGES) {
      throw new Error(
        `Thread exceeds MAX_THREAD_MESSAGES (${MAX_THREAD_MESSAGES}). ` +
          `Got ${messages.length}. Soft delete the thread and start a new one.`
      );
    }

    const boundedMessages = fitThreadMessagesWithinByteBudget(messages);
    const serializedMessages = JSON.stringify(boundedMessages);

    await this.db.transaction(async (tx) => {
      await setTenantContext(tx, this.actorId);

      // OPTIMISTIC_APPEND: UPDATE only if stored count matches expected
      const updated = await tx
        .update(aiThreads)
        .set({
          messages: sql`${serializedMessages}::jsonb`,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(aiThreads.ownerUserId, ownerUserId),
            eq(aiThreads.stateKey, stateKey),
            isNull(aiThreads.deletedAt),
            sql`jsonb_array_length(${aiThreads.messages}) = ${expectedMessageCount}`
          )
        )
        .returning({ id: aiThreads.id });

      if (updated.length > 0) return; // Success

      // No rows updated — either thread doesn't exist or count mismatch
      if (expectedMessageCount === 0) {
        // Thread doesn't exist yet — INSERT (race handled by unique constraint)
        const inserted = await tx
          .insert(aiThreads)
          .values({
            ownerUserId,
            stateKey,
            messages: sql`${serializedMessages}::jsonb`,
            ...(metadata
              ? { metadata: sql`${JSON.stringify(metadata)}::jsonb` }
              : {}),
          })
          .onConflictDoNothing({
            target: [aiThreads.ownerUserId, aiThreads.stateKey],
          })
          .returning({ id: aiThreads.id });

        if (inserted.length === 0) {
          throw new ThreadConflictError(stateKey);
        }
        return;
      }

      // Count mismatch — concurrent modification
      throw new ThreadConflictError(stateKey);
    });
  }

  async softDelete(ownerUserId: string, stateKey: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await setTenantContext(tx, this.actorId);

      await tx
        .update(aiThreads)
        .set({ deletedAt: sql`now()` })
        .where(
          and(
            eq(aiThreads.ownerUserId, ownerUserId),
            eq(aiThreads.stateKey, stateKey),
            isNull(aiThreads.deletedAt)
          )
        );
    });
  }

  async listThreads(
    ownerUserId: string,
    opts?: { limit?: number; offset?: number }
  ): Promise<ThreadSummary[]> {
    const limit = opts?.limit ?? 50;
    const offset = opts?.offset ?? 0;

    return this.db.transaction(async (tx) => {
      await setTenantContext(tx, this.actorId);

      const rows = await tx
        .select({
          stateKey: aiThreads.stateKey,
          updatedAt: aiThreads.updatedAt,
          messageCount: sql<number>`jsonb_array_length(${aiThreads.messages})`,
          metadata: aiThreads.metadata,
          title: sql<string | null>`COALESCE(
            ${aiThreads.metadata}->>'title',
            LEFT(
              (jsonb_path_query_first(${aiThreads.messages}, '$[*] ? (@.role == "user").parts[*] ? (@.type == "text").text') #>> '{}'),
              100
            )
          )`,
        })
        .from(aiThreads)
        .where(
          and(
            eq(aiThreads.ownerUserId, ownerUserId),
            isNull(aiThreads.deletedAt)
          )
        )
        .orderBy(desc(aiThreads.updatedAt))
        .limit(limit)
        .offset(offset);

      return rows.map((row) => ({
        stateKey: row.stateKey,
        title: row.title ?? undefined,
        updatedAt: row.updatedAt,
        messageCount: row.messageCount,
        metadata: row.metadata ?? undefined,
      }));
    });
  }
}
