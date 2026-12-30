// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/internal/graphs/[graphId]/runs`
 * Purpose: Internal API endpoint for graph execution (scheduled and API-triggered).
 * Scope: Auth-protected POST endpoint called by scheduler-worker (via Temporal activity). Handles both grant-backed scheduled runs and API-triggered runs with billing context in payload. Does not contain graph execution logic.
 * Invariants:
 *   - INTERNAL_API_SHARED_SECRET: Requires Bearer SCHEDULER_API_TOKEN
 *   - EXECUTION_IDEMPOTENCY_PERSISTED: Uses execution_requests table for deduplication
 *   - GRANT_VALIDATED_TWICE: Re-validates grant (defense-in-depth)
 *   - Per CREDITS_ENFORCED_AT_EXECUTION_PORT: preflight credit check via decorator (DI closure)
 *   - Uses AiExecutionErrorCode from ai-core (no parallel error system)
 *   - Per PUMP_TO_COMPLETION_VIA_REDIS: publishes AiEvents to Redis Stream as it drains the executor stream
 *   - Per STREAM_PUBLISH_IN_EXECUTION_LAYER: Redis publishing happens here, not in Temporal activity
 *   - Per PERSIST_AFTER_PUMP: persists assistant message to thread after full stream drain (disconnect-safe)
 *   - Per IDEMPOTENT_THREAD_PERSIST: assistant message ID = `assistant-{runId}` — skips if already persisted
 *   - Scheduled run stateKey = sha256(idempotencyKey) — one isolated thread per execution slot, not per schedule
 *   - VERDICT_SURVIVES_REPLAY (story.5102): finalize persists the run's structured output (≤64 KB JSON,
 *     else null) and BOTH cached replay branches return it, so a worker whose first attempt timed out
 *     reads the same verdict on retry. The live response returns the same bounded value.
 *   - REVIEW_SUBJECT_IS_HOST_BOUND (story.5102): `input.codeSubject` binds to the run scope only for
 *     catalog entries declaring `codeSubject` and only when owner/repo match `resolveNodeRepo(nodeId)`.
 * Side-effects: IO (HTTP request/response, database, graph execution, Redis stream publishing, thread persistence)
 * Links: https://node-template.cognidao.org/knowledge/scheduled-run-grant-contract, graphs.run.internal.v1.contract
 * @internal
 */

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type {
  AiEvent,
  AssistantFinalEvent,
  ToolCallResultEvent,
  ToolCallStartEvent,
} from "@cogni/ai-core";
import { RUN_STREAM_DEFAULT_TTL_SECONDS } from "@cogni/graph-execution-core";
import { toUserId } from "@cogni/ids";
import { SYSTEM_ACTOR } from "@cogni/ids/system";
import {
  InternalGraphRunInputSchema,
  type InternalGraphRunOutput,
} from "@cogni/node-contracts";
import { AnalyticsEvents, capture } from "@cogni/node-shared";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getContainer } from "@/bootstrap/container";
import {
  createGraphExecutor,
  createScopedGraphExecutor,
} from "@/bootstrap/graph-executor.factory";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { resolveRunCodeSubject } from "@/bootstrap/review/code-subject";
import {
  assembleAssistantMessage,
  executeStream,
  redactSecretsInMessages,
} from "@/features/ai/public.server";
import { commitUsageFact } from "@/features/ai/services/billing";
import { preflightCreditCheck } from "@/features/ai/services/preflight-credit-check";
import type { PreflightCreditCheckFn, RunStreamPort } from "@/ports";
import { isInsufficientCreditsPortError, ThreadConflictError } from "@/ports";
import {
  isGrantExpiredError,
  isGrantNotFoundError,
  isGrantRevokedError,
  isGrantScopeMismatchError,
} from "@/ports/server";
import { getNodeId } from "@/shared/config";
import { serverEnv } from "@/shared/env";
import { formatScalarErrorFields } from "@/shared/observability/server/logger";
import {
  DEFAULT_TRUNCATION_SUFFIX,
  safeJsonStringify,
  sliceUtf8,
  sliceUtf8WithSuffix,
} from "@/shared/util/utf8";

export { formatScalarErrorFields } from "@/shared/observability/server/logger";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Max auth header length to prevent DoS */
const MAX_AUTH_HEADER_LENGTH = 512;
/** Max token length after parsing (before hashing) */
const MAX_TOKEN_LENGTH = 256;

/**
 * Constant-time string comparison.
 * Both values are server-generated API tokens (not user passwords),
 * so we compare buffers directly — no key-stretching needed.
 */
function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Extract bearer token from Authorization header.
 */
function extractBearerToken(authHeader: string | null): string | null {
  if (!authHeader) return null;
  if (authHeader.length > MAX_AUTH_HEADER_LENGTH) return null;

  const trimmed = authHeader.trim();
  const lowerPrefix = trimmed.toLowerCase();

  if (!lowerPrefix.startsWith("bearer ")) return null;

  const token = trimmed.slice(7).trim();
  if (token.length > MAX_TOKEN_LENGTH) return null;

  return token;
}

/** Hash the exact authenticated request bytes plus path identity. */
function computeRequestHash(graphId: string, rawBody: string): string {
  return createHash("sha256")
    .update(graphId, "utf8")
    .update("\n", "utf8")
    .update(rawBody, "utf8")
    .digest("hex");
}

/** VERDICT_SURVIVES_REPLAY bound: larger structured outputs are not persisted or returned. */
export const MAX_STRUCTURED_OUTPUT_BYTES = 65_536;

/**
 * Bound a graph's structured output for persistence + response. Returns null when absent,
 * not a plain object, or larger than MAX_STRUCTURED_OUTPUT_BYTES of UTF-8 JSON.
 * @internal Exported for testing only.
 */
export function boundStructuredOutput(
  value: unknown
): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    return null;
  }
  return Buffer.byteLength(json, "utf8") <= MAX_STRUCTURED_OUTPUT_BYTES
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * The response body for a finalized (cached) execution request — identical for the
 * checkIdempotency and the claim-race branches.
 * @internal Exported for testing only.
 */
export function cachedRunResponse(cached: {
  readonly runId: string;
  readonly traceId: string | null;
  readonly ok: boolean | null;
  readonly errorCode: InternalGraphRunFailureCode | null;
  readonly structuredOutput?: Record<string, unknown> | null;
}): InternalGraphRunOutput {
  if (cached.ok) {
    return {
      ok: true,
      runId: cached.runId,
      traceId: cached.traceId,
      ...(cached.structuredOutput
        ? { structuredOutput: cached.structuredOutput }
        : {}),
    };
  }
  return {
    ok: false,
    runId: cached.runId,
    traceId: cached.traceId,
    error: cached.errorCode ?? "internal",
  };
}

type InternalGraphRunFailureCode = Extract<
  InternalGraphRunOutput,
  { ok: false }
>["error"];

const EXECUTION_LEASE_MS = 60_000;
const EXECUTION_HEARTBEAT_MS = 15_000;

/** Max accumulated event bytes retained in heap for thread persistence (256 KiB). */
export const MAX_ACCUMULATED_EVENTS_BYTES = 262_144;
/** Max UTF-8 serialized byte budget for a single persisted tool args/result payload (16 KiB). */
export const MAX_PERSISTED_TOOL_PAYLOAD_BYTES = 16_384;
/** Max UTF-8 byte budget for persisted `assistant_final` content (128 KiB). */
export const MAX_ASSISTANT_FINAL_BYTES = 131_072;
/** Headroom reserved per open `tool_call_start` so its paired fallback `tool_call_result` always fits. */
export const TOOL_RESULT_RESERVE_BYTES = 256;

const MAX_PERSISTED_TOOL_PREVIEW_BYTES = 2_048;

function jsonUtf8Bytes(value: unknown): number {
  const serialized = JSON.stringify(value);
  return serialized === undefined ? 0 : Buffer.byteLength(serialized, "utf8");
}

function boundPersistedToolPayload(
  payload: Record<string, unknown>,
  maxBytes = MAX_PERSISTED_TOOL_PAYLOAD_BYTES
): Record<string, unknown> {
  const serialized = safeJsonStringify(payload);
  const originalBytes = Buffer.byteLength(serialized, "utf8");
  if (originalBytes <= maxBytes) {
    return payload;
  }

  let lo = 0;
  let hi = Math.min(MAX_PERSISTED_TOOL_PREVIEW_BYTES, maxBytes);
  let best: Record<string, unknown> = {
    truncated: true,
    originalBytes,
    preview: "",
  };
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const candidate = {
      truncated: true,
      originalBytes,
      preview: sliceUtf8(serialized, mid),
    };
    if (jsonUtf8Bytes(candidate) <= maxBytes) {
      lo = mid;
      best = candidate;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/**
 * Bounded accumulator for persistence-relevant AiEvents.
 * Guarantees paired `tool_call_result` headroom for every admitted `tool_call_start`.
 * @internal Exported for testing only.
 */
export function createBoundedRunEventAccumulator(opts?: {
  maxAccumulatedBytes?: number;
  maxToolPayloadBytes?: number;
  maxAssistantFinalBytes?: number;
  toolResultReserveBytes?: number;
}) {
  const maxAccumulatedBytes =
    opts?.maxAccumulatedBytes ?? MAX_ACCUMULATED_EVENTS_BYTES;
  const maxToolPayloadBytes =
    opts?.maxToolPayloadBytes ?? MAX_PERSISTED_TOOL_PAYLOAD_BYTES;
  const maxAssistantFinalBytes =
    opts?.maxAssistantFinalBytes ?? MAX_ASSISTANT_FINAL_BYTES;
  const toolResultReserveBytes =
    opts?.toolResultReserveBytes ?? TOOL_RESULT_RESERVE_BYTES;

  const events: AiEvent[] = [];
  let accumulatedBytes = 0;
  const recordedToolCallIds = new Set<string>();
  const openToolCallIds = new Set<string>();

  const push = (event: AiEvent): void => {
    if (event.type === "tool_call_start") {
      const boundedStart: ToolCallStartEvent = {
        type: "tool_call_start",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: boundPersistedToolPayload(event.args, maxToolPayloadBytes),
      };
      const startBytes = jsonUtf8Bytes(boundedStart);
      const additionalOpen = openToolCallIds.has(event.toolCallId) ? 0 : 1;
      const reservedHeadroom =
        (openToolCallIds.size + additionalOpen) * toolResultReserveBytes;
      if (
        accumulatedBytes + startBytes + reservedHeadroom <=
        maxAccumulatedBytes
      ) {
        events.push(boundedStart);
        accumulatedBytes += startBytes;
        recordedToolCallIds.add(event.toolCallId);
        openToolCallIds.add(event.toolCallId);
      }
      return;
    }

    if (event.type === "tool_call_result") {
      if (!recordedToolCallIds.has(event.toolCallId)) {
        return;
      }
      openToolCallIds.delete(event.toolCallId);

      const boundedResultEvent: ToolCallResultEvent = {
        type: "tool_call_result",
        toolCallId: event.toolCallId,
        ...(event.isError !== undefined ? { isError: event.isError } : {}),
        result: boundPersistedToolPayload(event.result, maxToolPayloadBytes),
      };
      const resultBytes = jsonUtf8Bytes(boundedResultEvent);
      const remainingReserve = openToolCallIds.size * toolResultReserveBytes;
      if (
        accumulatedBytes + resultBytes + remainingReserve <=
        maxAccumulatedBytes
      ) {
        events.push(boundedResultEvent);
        accumulatedBytes += resultBytes;
        return;
      }

      const fallbackEvent: ToolCallResultEvent = {
        type: "tool_call_result",
        toolCallId: event.toolCallId,
        ...(event.isError !== undefined ? { isError: event.isError } : {}),
        result: { truncated: true, reason: "event_budget_exceeded" },
      };
      const fallbackBytes = jsonUtf8Bytes(fallbackEvent);
      events.push(fallbackEvent);
      accumulatedBytes += fallbackBytes;
      return;
    }

    if (event.type === "assistant_final") {
      const boundedFinal: AssistantFinalEvent = {
        type: "assistant_final",
        content: sliceUtf8WithSuffix(
          event.content,
          maxAssistantFinalBytes,
          DEFAULT_TRUNCATION_SUFFIX
        ),
      };
      const finalBytes = jsonUtf8Bytes(boundedFinal);
      events.push(boundedFinal);
      accumulatedBytes += finalBytes;
    }
  };

  return {
    push,
    getEvents: (): AiEvent[] => events,
    getAccumulatedBytes: (): number => accumulatedBytes,
    getOpenToolCallIds: (): ReadonlySet<string> => openToolCallIds,
  };
}

/**
 * Per-run Redis circuit breaker: disables further Redis stream operations after any failure
 * and keeps best-effort `expire()` isolated inside nested try/catch.
 * @internal Exported for testing only.
 */
export function createRunStreamPublisher(
  runStream: Pick<RunStreamPort, "publish" | "expire">,
  runId: string,
  log: { warn: (obj: Record<string, unknown>, msg: string) => void }
) {
  let runStreamDisabled = false;

  const tryExpireStream = async (context: string): Promise<void> => {
    if (runStreamDisabled) return;
    try {
      await runStream.expire(runId, RUN_STREAM_DEFAULT_TTL_SECONDS);
    } catch (expireErr) {
      runStreamDisabled = true;
      log.warn(
        { runId, context, ...formatScalarErrorFields(expireErr) },
        "Redis stream expire failed — stream degraded, execution continues"
      );
    }
  };

  const tryPublishStreamEvent = async (
    event: AiEvent,
    context: string
  ): Promise<void> => {
    if (runStreamDisabled) return;
    try {
      await runStream.publish(runId, event);
    } catch (publishErr) {
      runStreamDisabled = true;
      log.warn(
        {
          runId,
          eventType: event.type,
          context,
          ...formatScalarErrorFields(publishErr),
        },
        "Redis stream publish failed — stream degraded, execution continues"
      );
      try {
        await runStream.expire(runId, RUN_STREAM_DEFAULT_TTL_SECONDS);
      } catch (expireErr) {
        log.warn(
          {
            runId,
            context: `${context}_after_publish_error`,
            ...formatScalarErrorFields(expireErr),
          },
          "Redis stream expire failed after publish failure"
        );
      }
    }
  };

  return {
    tryPublishStreamEvent,
    tryExpireStream,
    isDisabled: (): boolean => runStreamDisabled,
  };
}

/**
 * Extract the stable schedule ID from an idempotency key.
 * Format: "{temporalScheduleId}:{ISO-8601 scheduledFor}"
 * Schedule IDs may contain colons (e.g. "governance:govern"), so we match
 * the ISO-8601 timestamp boundary (":YYYY-MM-DDT") rather than splitting naively.
 * @internal Exported for testing only.
 */
export function extractScheduleId(idempotencyKey: string): string {
  const isoSeparatorIdx = idempotencyKey.search(/:\d{4}-\d{2}-\d{2}T/);
  return isoSeparatorIdx > 0
    ? idempotencyKey.slice(0, isoSeparatorIdx)
    : idempotencyKey;
}

interface RouteParams {
  params: Promise<{ graphId: string }>;
}

/**
 * POST /api/internal/graphs/{graphId}/runs
 *
 * Internal endpoint for scheduled graph execution.
 * Called by scheduler-worker with Bearer SCHEDULER_API_TOKEN.
 *
 * Headers:
 * - Authorization: Bearer {SCHEDULER_API_TOKEN}
 * - Idempotency-Key: {scheduleId}:{scheduledFor}
 *
 * HTTP errors:
 * - 401: Missing/invalid SCHEDULER_API_TOKEN
 * - 403: Grant invalid/expired/revoked/scope mismatch
 * - 404: Graph not found (checked in catalog)
 * - 422: Idempotency conflict (hash mismatch)
 */
export const POST = wrapRouteHandlerWithLogging<RouteParams>(
  { routeId: "graphs.run.internal", auth: { mode: "none" } },
  async (ctx, request, _sessionUser, routeParams) => {
    const env = serverEnv();
    const container = getContainer();
    const log = ctx.log;

    // --- 1. Bearer token auth ---
    const configuredToken = env.SCHEDULER_API_TOKEN;
    if (!configuredToken) {
      log.error("SCHEDULER_API_TOKEN not configured");
      return NextResponse.json(
        { error: "Service not configured" },
        { status: 500 }
      );
    }

    const authHeader = request.headers.get("authorization");
    const providedToken = extractBearerToken(authHeader);

    if (!providedToken || !safeCompare(providedToken, configuredToken)) {
      log.warn("Invalid or missing SCHEDULER_API_TOKEN");
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // --- 2. Extract graphId from path ---
    if (!routeParams) {
      log.error("Route params missing");
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    const params = await routeParams.params;
    const rawGraphId = params.graphId;
    if (!rawGraphId || !rawGraphId.includes(":")) {
      log.warn(
        { graphId: rawGraphId },
        "Missing or invalid graphId in path (expected providerId:graphName)"
      );
      return NextResponse.json({ error: "Graph not found" }, { status: 404 });
    }
    const graphId = rawGraphId as `${string}:${string}`;

    // --- 3. Idempotency-Key header (required) ---
    const idempotencyKey = request.headers.get("idempotency-key");
    if (!idempotencyKey) {
      log.warn("Missing Idempotency-Key header");
      return NextResponse.json(
        { error: "Idempotency-Key header required" },
        { status: 400 }
      );
    }

    // --- 4. Parse request body ---
    let body: unknown;
    let rawBody: string;
    try {
      rawBody = await request.text();
      body = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const parseResult = InternalGraphRunInputSchema.safeParse(body);
    if (!parseResult.success) {
      log.warn({ errors: parseResult.error.issues }, "Invalid request body");
      return NextResponse.json(
        { error: "Invalid request body", details: parseResult.error.issues },
        { status: 400 }
      );
    }

    const {
      executionGrantId = null,
      input,
      runId: providedRunId,
    } = parseResult.data;
    let runId = providedRunId ?? randomUUID();

    // --- 5. Compute request hash for idempotency ---
    const requestHash = computeRequestHash(graphId, rawBody);

    // --- 6. Check idempotency ---
    const idempotencyResult =
      await container.executionRequestPort.checkIdempotency(
        idempotencyKey,
        requestHash
      );

    if (idempotencyResult.status === "cached") {
      // Already processed - return cached result with original outcome
      const cached = idempotencyResult.request;
      // The node execution path is the outcome truth-holder. Reconcile the run
      // ledger before returning so a lost worker response cannot leave a
      // successfully finalized execution_request paired with graph_runs=running.
      await container.graphRunRepository.markRunCompleted(
        SYSTEM_ACTOR,
        cached.runId,
        cached.ok ? "success" : "error",
        cached.ok ? undefined : "Graph execution failed",
        cached.ok ? undefined : (cached.errorCode ?? "internal")
      );
      log.info(
        { idempotencyKey, runId: cached.runId, ok: cached.ok },
        "Returning cached result"
      );
      // VERDICT_SURVIVES_REPLAY: the cached body carries the persisted structured output.
      return NextResponse.json(cachedRunResponse(cached), { status: 200 });
    }

    if (idempotencyResult.status === "pending") {
      // Execution in progress - return 409 Conflict to signal retry later
      const pending = idempotencyResult.request;
      log.info(
        { idempotencyKey, runId: pending.runId },
        "Execution already in progress"
      );
      return NextResponse.json(
        {
          error: "Execution in progress",
          message:
            "Request with this Idempotency-Key is currently being processed",
          runId: pending.runId,
        },
        { status: 409 }
      );
    }

    // A stale lease is eligible for atomic re-claim after validation below.
    // Preserve the first claimant's canonical run identity.
    if (idempotencyResult.status === "stale") {
      runId = idempotencyResult.request.runId;
    }

    if (idempotencyResult.status === "mismatch") {
      // Same idempotency key but different payload - reject
      log.warn(
        {
          idempotencyKey,
          existingHash: idempotencyResult.existingHash,
          providedHash: idempotencyResult.providedHash,
        },
        "Idempotency key conflict"
      );
      return NextResponse.json(
        {
          error: "Idempotency conflict",
          message:
            "Request with same Idempotency-Key but different payload already processed",
        },
        { status: 422 }
      );
    }

    // --- 7/8. Resolve execution identity ---
    let actorUserId: string;
    /** Validated execution grant (scheduled runs only) — threaded into tool authz audit. */
    let scheduledGrantId: string | undefined;
    let billingAccountId: string;
    let virtualKeyId: string;
    let stateKey: string | undefined;
    let sessionId: string | undefined;

    if (executionGrantId) {
      // Scheduled / grant-backed runs: validate grant (defense-in-depth)
      let grant: Awaited<
        ReturnType<
          typeof container.executionGrantWorkerPort.validateGrantForGraph
        >
      >;
      try {
        // M1 (task.5029): pass this node's own id so grant validation can
        // assert the grant↔node binding (a leaked grantId can't cross tenants).
        grant = await container.executionGrantWorkerPort.validateGrantForGraph(
          SYSTEM_ACTOR,
          getNodeId(),
          executionGrantId,
          graphId
        );
      } catch (error) {
        if (isGrantNotFoundError(error)) {
          log.warn({ executionGrantId }, "Grant not found");
          return NextResponse.json(
            { error: "Grant not found" },
            { status: 403 }
          );
        }
        if (isGrantExpiredError(error)) {
          log.warn({ executionGrantId }, "Grant expired");
          return NextResponse.json({ error: "Grant expired" }, { status: 403 });
        }
        if (isGrantRevokedError(error)) {
          log.warn({ executionGrantId }, "Grant revoked");
          return NextResponse.json({ error: "Grant revoked" }, { status: 403 });
        }
        if (isGrantScopeMismatchError(error)) {
          log.warn({ executionGrantId, graphId }, "Grant scope mismatch");
          return NextResponse.json(
            { error: "Grant scope mismatch" },
            { status: 403 }
          );
        }
        throw error;
      }

      const billingAccount =
        await container.serviceAccountService.getBillingAccountById(
          grant.billingAccountId
        );
      if (!billingAccount) {
        log.error(
          { billingAccountId: grant.billingAccountId },
          "Billing account not found"
        );
        return NextResponse.json(
          { error: "Billing account not found" },
          { status: 500 }
        );
      }

      actorUserId = grant.userId;
      scheduledGrantId = grant.id;
      billingAccountId = grant.billingAccountId;
      virtualKeyId = billingAccount.defaultVirtualKeyId;

      // Per bug.0197: hash the full idempotencyKey (scheduleId:scheduledFor) so each
      // execution slot gets its own isolated thread instead of accumulating in one.
      stateKey = createHash("sha256")
        .update(idempotencyKey, "utf8")
        .digest("hex");
      sessionId = `sched:${billingAccountId}:s:${stateKey.slice(0, 32)}`;
    } else {
      // API-triggered runs: execution context is provided in payload.
      const inputUserId =
        typeof input.actorUserId === "string" ? input.actorUserId : null;
      const inputBillingAccountId =
        typeof input.billingAccountId === "string"
          ? input.billingAccountId
          : null;
      const inputVirtualKeyId =
        typeof input.virtualKeyId === "string" ? input.virtualKeyId : null;
      if (!inputUserId || !inputBillingAccountId || !inputVirtualKeyId) {
        return NextResponse.json(
          {
            error:
              "API-originated run requires actorUserId, billingAccountId, and virtualKeyId in payload",
          },
          { status: 400 }
        );
      }

      actorUserId = inputUserId;
      billingAccountId = inputBillingAccountId;
      virtualKeyId = inputVirtualKeyId;
      stateKey =
        typeof input.stateKey === "string" && input.stateKey.length > 0
          ? input.stateKey
          : undefined;
      sessionId = stateKey
        ? `ba:${billingAccountId}:s:${createHash("sha256")
            .update(stateKey, "utf8")
            .digest("hex")
            .slice(0, 32)}`
        : `run:${runId}`;
    }

    // --- 9. Execute graph ---
    // Use OTel trace ID (same one passed to executor, used by Langfuse decorator)
    const traceId = ctx.traceId;

    log.info(
      { graphId, runId, executionGrantId, idempotencyKey, traceId },
      "Starting scheduled graph execution"
    );

    // --- 9b. Patch stateKey onto graph_runs record (bug.0197) ---
    // stateKey is derived here (internal API) but graph_runs was created by
    // createGraphRunActivity before this route is called. Patch it so dashboard
    // can link runs to their threads.
    if (stateKey && executionGrantId) {
      try {
        await container.graphRunRepository.patchRunStateKey(
          SYSTEM_ACTOR,
          runId,
          stateKey
        );
      } catch (patchErr) {
        log.warn(
          { runId, stateKey, ...formatScalarErrorFields(patchErr) },
          "Failed to patch stateKey on graph_runs — non-fatal"
        );
      }
    }

    capture({
      event: AnalyticsEvents.AGENT_RUN_REQUESTED,
      identity: {
        userId: actorUserId,
        sessionId: sessionId ?? runId,
        tenantId: billingAccountId,
        traceId,
      },
      properties: {
        run_id: runId,
        agent_type: graphId,
        entrypoint: "schedule",
      },
    });

    // Parse input for graph execution
    const messageDtos = Array.isArray(input.messages)
      ? input.messages
      : typeof input.message === "string"
        ? [{ role: "user", content: input.message }]
        : [];

    // ModelRef is required - parse from workflow input
    const modelRef = (() => {
      // New format: modelRef object
      if (input.modelRef && typeof input.modelRef === "object") {
        const ref = input.modelRef as {
          providerKey?: string;
          modelId?: string;
          connectionId?: string;
        };
        if (
          typeof ref.providerKey === "string" &&
          typeof ref.modelId === "string"
        ) {
          return {
            providerKey: ref.providerKey,
            modelId: ref.modelId,
            ...(typeof ref.connectionId === "string"
              ? { connectionId: ref.connectionId }
              : {}),
          };
        }
      }
      log.error("Missing required modelRef field");
      return null;
    })();
    if (!modelRef) {
      return NextResponse.json(
        { error: "modelRef field is required" },
        { status: 400 }
      );
    }

    log.info(
      {
        providerKey: modelRef.providerKey,
        modelId: modelRef.modelId,
        connectionId: modelRef.connectionId ?? null,
      },
      "Parsed modelRef for graph execution"
    );

    // REVIEW_SUBJECT_IS_HOST_BOUND: validate before claiming (permanent request validation).
    const codeSubjectDecision = await resolveRunCodeSubject(
      graphId,
      input.codeSubject
    );
    if (!codeSubjectDecision.ok) {
      log.warn(
        { graphId, runId, reason: codeSubjectDecision.error },
        "Graph run code subject refused"
      );
      return NextResponse.json(
        { error: codeSubjectDecision.error },
        { status: codeSubjectDecision.status }
      );
    }
    const codeSubject = codeSubjectDecision.codeSubject;

    // Claim only after permanent request validation. INSERT races are resolved
    // by ON CONFLICT + re-read; expired pending leases are reclaimed atomically.
    const claimResult =
      await container.executionRequestPort.createPendingRequest(
        idempotencyKey,
        requestHash,
        runId,
        traceId,
        new Date(Date.now() + EXECUTION_LEASE_MS).toISOString()
      );
    if (claimResult.status !== "claimed") {
      if (claimResult.status === "cached") {
        const cached = claimResult.request;
        await container.graphRunRepository.markRunCompleted(
          SYSTEM_ACTOR,
          cached.runId,
          cached.ok ? "success" : "error",
          cached.ok ? undefined : "Graph execution failed",
          cached.ok ? undefined : (cached.errorCode ?? "internal")
        );
        return NextResponse.json(cachedRunResponse(cached), { status: 200 });
      }
      if (claimResult.status === "mismatch") {
        return NextResponse.json(
          { error: "Idempotency conflict" },
          { status: 422 }
        );
      }
      if (claimResult.status === "new") {
        return NextResponse.json(
          { error: "Execution claim changed; retry request" },
          { status: 503 }
        );
      }
      return NextResponse.json(
        { error: "Execution in progress", runId: claimResult.request.runId },
        { status: 409 }
      );
    }
    runId = claimResult.request.runId;
    if (!stateKey) sessionId = `run:${runId}`;

    const accountService = container.accountsForUser(toUserId(actorUserId));

    // Create preflight credit check closure
    // Per CREDITS_ENFORCED_AT_EXECUTION_PORT: decorator handles all execution paths
    const preflightCheckFn: PreflightCreditCheckFn = (
      billingAccountId,
      m,
      msgs
    ) =>
      preflightCreditCheck({
        billingAccountId,
        messages: [...msgs],
        model: m,
        accountService,
      });

    // The run record names the run's kind (user_immediate, system_scheduled, system_webhook); every run write records it (task.0133).
    // An unreadable ledger never fails the run: its writes simply carry no `Run:` line.
    let ledgerRun: Awaited<
      ReturnType<typeof container.graphRunRepository.getRunByRunId>
    > = null;
    try {
      ledgerRun = await container.graphRunRepository.getRunByRunId(
        SYSTEM_ACTOR,
        runId
      );
    } catch (err) {
      log.warn(
        { runId, err },
        "Run record unreadable; the run's writes carry no run kind"
      );
    }

    // Create graph executor and run
    const executor = createGraphExecutor(executeStream, toUserId(actorUserId));
    const scopedExecutor = createScopedGraphExecutor({
      executor,
      preflightCheckFn,
      commitByoUsage: async (fact, log) => {
        await commitUsageFact(
          fact,
          {
            runId: fact.runId,
            attempt: fact.attempt,
            ingressRequestId: fact.runId,
          },
          accountService,
          log as import("pino").Logger
        );
      },
      billing: {
        billingAccountId,
        virtualKeyId,
      },
      resolver: container.providerResolver,
      actorId: actorUserId,
      runKind: ledgerRun?.runKind ?? undefined,
      ...(scheduledGrantId !== undefined ? { grantId: scheduledGrantId } : {}),
      ...(codeSubject ? { codeSubject } : {}),
      ...(container.connectionBroker
        ? { broker: container.connectionBroker }
        : {}),
    });
    const messages = (
      messageDtos as Array<{
        role: string;
        content: string;
        toolCalls?: Array<{ id: string; name: string; arguments: string }>;
        toolCallId?: string;
      }>
    ).map((m) => ({
      role: m.role as "user" | "assistant" | "system" | "tool",
      content: m.content,
      ...(m.toolCalls?.length ? { toolCalls: m.toolCalls } : {}),
      ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
    }));
    // Forward responseFormat if provided (enables structuredOutput in GraphRunResult).
    const responseFormat = resolveResponseFormat(input);

    const result = scopedExecutor.runGraph(
      {
        runId,
        graphId,
        messages,
        modelRef,
        ...(stateKey !== undefined && { stateKey }),
        ...(responseFormat !== undefined && { responseFormat }),
      },
      {
        actorUserId,
        requestId: runId,
        ...(sessionId ? { sessionId } : {}),
      }
    );

    const heartbeat = setInterval(() => {
      void container.executionRequestPort
        .heartbeatRequest(
          idempotencyKey,
          new Date(Date.now() + EXECUTION_LEASE_MS).toISOString()
        )
        .catch((err) =>
          log.warn(
            { runId, ...formatScalarErrorFields(err) },
            "Execution lease heartbeat failed"
          )
        );
    }, EXECUTION_HEARTBEAT_MS);
    heartbeat.unref();

    // Consume stream, publish events to Redis, and wait for final result.
    // Per PUMP_TO_COMPLETION_VIA_REDIS: events reach Redis regardless of SSE subscribers.
    // Per STREAM_PUBLISH_IN_EXECUTION_LAYER: Redis publishing happens here, not in Temporal activity.
    // Wrapped in try/catch so preflight credit failures (thrown during stream
    // iteration by PreflightCreditCheckDecorator) finalize the idempotency
    // record cleanly instead of leaving it "pending" forever.
    const { runStream } = container;
    const streamPublisher = createRunStreamPublisher(runStream, runId, log);
    let final: Awaited<typeof result.final>;
    // Hold back the done event — we enrich it with GraphFinal data after stream drain.
    let pendingDone: { type: "done" } | null = null;
    // Accumulate persistence-relevant events within bounded heap budget (SHARED_EVENT_ASSEMBLER).
    const eventAccumulator = createBoundedRunEventAccumulator();
    try {
      for await (const event of result.stream) {
        eventAccumulator.push(event);
        // Publish each event to Redis Stream for SSE subscribers.
        // Per REDIS_IS_STREAM_PLANE: Redis loss = stream interruption, not data loss.
        // Publish failures trigger the per-run circuit breaker — execution must complete for billing safety.
        if (event.type === "done") {
          // Buffer done — enrich after stream drain when result.final resolves.
          pendingDone = event;
        } else {
          await streamPublisher.tryPublishStreamEvent(event, "stream_event");
          if (event.type === "error") {
            await streamPublisher.tryExpireStream("stream_error");
          }
        }
      }

      final = await result.final;

      // Enrich and publish the buffered done event with usage from GraphFinal.
      if (pendingDone) {
        const enriched = {
          ...pendingDone,
          ...(final.ok && final.usage ? { usage: final.usage } : {}),
          ...(final.ok && final.finishReason
            ? { finishReason: final.finishReason }
            : {}),
        };
        await streamPublisher.tryPublishStreamEvent(enriched, "enriched_done");
        await streamPublisher.tryExpireStream("enriched_done");
      }

      // --- Thread persistence (PERSIST_AFTER_PUMP) ---
      // Per STATEKEY_NULLABLE: only persist when stateKey + user context present.
      // Per TERMINAL_ONLY_PERSIST: assembler returns null if no assistant_final.
      // Per IDEMPOTENT_THREAD_PERSIST: message ID = assistant-{runId}, skip if already in thread.
      if (stateKey && actorUserId) {
        try {
          const assistantMsg = assembleAssistantMessage(
            runId,
            eventAccumulator.getEvents()
          );
          if (assistantMsg) {
            const threadPersistence = container.threadPersistenceForUser(
              toUserId(actorUserId)
            );
            const existing = await threadPersistence.loadThread(
              actorUserId,
              stateKey
            );

            // Idempotent guard: skip if this run's assistant message is already persisted
            const alreadyPersisted = existing.some(
              (m) => m.id === assistantMsg.id
            );
            if (!alreadyPersisted) {
              const thread = [...existing, assistantMsg];
              try {
                await threadPersistence.saveThread(
                  actorUserId,
                  stateKey,
                  redactSecretsInMessages(thread),
                  existing.length
                );
                log.info(
                  { runId, stateKey, messageCount: thread.length },
                  "Thread persisted by execution layer"
                );
              } catch (persistErr) {
                if (persistErr instanceof ThreadConflictError) {
                  // Retry once with fresh load (concurrent write from chat route Phase 1)
                  const reloaded = await threadPersistence.loadThread(
                    actorUserId,
                    stateKey
                  );
                  if (!reloaded.some((m) => m.id === assistantMsg.id)) {
                    await threadPersistence.saveThread(
                      actorUserId,
                      stateKey,
                      redactSecretsInMessages([...reloaded, assistantMsg]),
                      reloaded.length
                    );
                    log.info(
                      { runId, stateKey },
                      "Thread persisted (retry after conflict)"
                    );
                  }
                } else {
                  throw persistErr;
                }
              }
            }
          }
        } catch (threadErr) {
          // Thread persistence failure must not block execution result.
          // Billing + run record are more critical; log and continue.
          log.error(
            { runId, stateKey, ...formatScalarErrorFields(threadErr) },
            "Thread persistence failed — execution result unaffected"
          );
        }
      }
    } catch (error) {
      const errorCode = isInsufficientCreditsPortError(error)
        ? "insufficient_credits"
        : "internal";

      log.warn(
        { runId, graphId, errorCode, ...formatScalarErrorFields(error) },
        "Graph execution rejected before start"
      );

      // Publish error to Redis so facade subscribers don't hang.
      await streamPublisher.tryPublishStreamEvent(
        {
          type: "error",
          error: errorCode,
        },
        "preflight_error"
      );
      await streamPublisher.tryExpireStream("preflight_error");

      capture({
        event: AnalyticsEvents.AGENT_RUN_FAILED,
        identity: {
          userId: actorUserId,
          sessionId: sessionId ?? runId,
          tenantId: billingAccountId,
          traceId,
        },
        properties: {
          run_id: runId,
          error_class: errorCode,
          error_code: errorCode,
        },
      });

      // --- 10a. Finalize idempotency record with failure ---
      try {
        await container.executionRequestPort.finalizeRequest(idempotencyKey, {
          ok: false,
          errorCode,
        });
        await container.graphRunRepository.markRunCompleted(
          SYSTEM_ACTOR,
          runId,
          "error",
          "Graph execution failed",
          errorCode
        );
      } finally {
        clearInterval(heartbeat);
      }

      const errorResponse: InternalGraphRunOutput = {
        ok: false,
        runId,
        traceId,
        error: errorCode,
      };
      return NextResponse.json(errorResponse, { status: 200 });
    }

    // --- 10. Finalize idempotency record with outcome ---
    // VERDICT_SURVIVES_REPLAY: persist the bounded structured output; the live response returns
    // the same bounded value so live and replay agree.
    const structuredOutput = final.ok
      ? boundStructuredOutput(final.structuredOutput)
      : null;
    if (final.ok && final.structuredOutput !== undefined && !structuredOutput) {
      log.warn(
        { runId, graphId, maxBytes: MAX_STRUCTURED_OUTPUT_BYTES },
        "Structured output dropped — over the replay bound"
      );
    }
    try {
      await container.executionRequestPort.finalizeRequest(idempotencyKey, {
        ok: final.ok,
        errorCode: final.error ?? null,
        structuredOutput,
      });
      await container.graphRunRepository.markRunCompleted(
        SYSTEM_ACTOR,
        runId,
        final.ok ? "success" : "error",
        final.ok ? undefined : "Graph execution failed",
        final.ok ? undefined : (final.error ?? "internal")
      );
    } finally {
      clearInterval(heartbeat);
    }

    // --- 11. Return result ---
    if (final.ok) {
      log.info({ runId, graphId }, "Scheduled graph execution completed");
      capture({
        event: AnalyticsEvents.AGENT_RUN_COMPLETED,
        identity: {
          userId: actorUserId,
          sessionId: sessionId ?? runId,
          tenantId: billingAccountId,
          traceId,
        },
        properties: {
          run_id: runId,
          success: true,
          agent_type: graphId,
        },
      });
      const successResponse: InternalGraphRunOutput = {
        ok: true,
        runId,
        traceId,
        ...(structuredOutput ? { structuredOutput } : {}),
      };
      return NextResponse.json(successResponse, { status: 200 });
    } else {
      log.warn(
        { runId, graphId, error: final.error },
        "Scheduled graph execution failed"
      );
      capture({
        event: AnalyticsEvents.AGENT_RUN_FAILED,
        identity: {
          userId: actorUserId,
          sessionId: sessionId ?? runId,
          tenantId: billingAccountId,
          traceId,
        },
        properties: {
          run_id: runId,
          error_class: final.error ?? "internal",
          error_code: final.error ?? "internal",
        },
      });
      const errorResponse: InternalGraphRunOutput = {
        ok: false,
        runId,
        traceId,
        error: final.error ?? "internal",
      };
      return NextResponse.json(errorResponse, { status: 200 });
    }
  }
);

// ---------------------------------------------------------------------------
// Response format resolution
// ---------------------------------------------------------------------------

/**
 * Known response format schemas, keyed by schemaId. `evaluation-output` is the MODEL schema of
 * the pr-review verdict: `citations` (hub entry ids per metric) and `insufficientEvidence` are
 * model fields; `evidence` / `uncited` / `buildSha` are host fields the graph adds and are
 * deliberately NOT here (story.5102).
 */
const RESPONSE_FORMAT_SCHEMAS: Record<string, z.ZodType> = {
  "evaluation-output": z.object({
    metrics: z.array(
      z.object({
        metric: z.string(),
        value: z.number().min(0).max(1),
        observations: z.array(z.string()),
        citations: z.array(z.string()).optional(),
      })
    ),
    summary: z.string(),
    insufficientEvidence: z.boolean().optional(),
  }),
};

/**
 * Resolve responseFormat from graph input.
 * Supports two modes:
 * 1. schemaId: resolves to a known Zod schema (for Temporal/HTTP callers that can't serialize Zod)
 * 2. schema: pass-through (for in-process callers that can provide Zod directly)
 */
function resolveResponseFormat(
  input: Record<string, unknown>
): { prompt?: string; schema: unknown } | undefined {
  if (
    input.responseFormat == null ||
    typeof input.responseFormat !== "object"
  ) {
    return undefined;
  }

  const rf = input.responseFormat as Record<string, unknown>;

  // Mode 1: schemaId lookup (Temporal/HTTP callers)
  if (typeof rf.schemaId === "string") {
    const schema = RESPONSE_FORMAT_SCHEMAS[rf.schemaId];
    if (!schema) return undefined;
    return {
      ...(typeof rf.prompt === "string" ? { prompt: rf.prompt } : {}),
      schema,
    };
  }

  // Mode 2: schema pass-through (in-process callers)
  if (rf.schema !== undefined) {
    return {
      ...(typeof rf.prompt === "string" ? { prompt: rf.prompt } : {}),
      schema: rf.schema,
    };
  }

  return undefined;
}
