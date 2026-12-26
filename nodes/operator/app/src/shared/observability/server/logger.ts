// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@shared/observability/logging/logger`
 * Purpose: Pino logger factory - JSON-only stdout emission.
 * Scope: Create configured pino loggers. Does not handle request-scoped logging.
 * Invariants: Always emits JSON to stdout; no worker transports; env label added by Alloy. Safe to call at module scope (no env validation).
 * Side-effects: none
 * Notes: Use makeLogger for app logger; use makeNoopLogger for tests. Formatting via external pipe (pino-pretty).
 * Notes: Reads logging-specific env vars directly (NODE_ENV, PINO_LOG_LEVEL, SERVICE_NAME) without serverEnv() to avoid triggering full env validation at module load time.
 * Links: Initializes redaction paths via REDACT_PATHS; used by container and route handlers.
 * @public
 */

import type { Logger } from "pino";
import pino from "pino";

import { sliceUtf8WithSuffix } from "@/shared/util/utf8";
import { REDACT_PATHS } from "./redact";

export type { Logger } from "pino";

const MAX_LOG_ERROR_MESSAGE_BYTES = 512;

/**
 * Extract safe scalar error fields for structured logging (never emits raw `command`/`args`/`cause`).
 */
export function formatScalarErrorFields(err: unknown): {
  errorName: string;
  errorCode?: string;
  errorMessage: string;
} {
  let errorName = "Error";
  let rawMessage = "Unknown error";
  let errorCode: string | undefined;

  if (err instanceof Error) {
    errorName = err.name || "Error";
    if (err.message.trim().length > 0) {
      rawMessage = err.message;
    } else {
      const maybeAgg = err as Error & { errors?: unknown[] };
      if (Array.isArray(maybeAgg.errors) && maybeAgg.errors.length > 0) {
        const inner = maybeAgg.errors
          .map((item) => (item instanceof Error ? item.message : String(item)))
          .filter((msg) => msg.trim().length > 0)
          .join("; ");
        rawMessage = inner || errorName;
      } else {
        rawMessage = errorName;
      }
    }
  } else if (typeof err === "string" && err.trim().length > 0) {
    rawMessage = err;
  }

  if (err && typeof err === "object") {
    const directCode = (err as { code?: unknown }).code;
    if (typeof directCode === "string" && directCode.length > 0) {
      errorCode = directCode;
    } else {
      const nested = (err as { errors?: unknown }).errors;
      if (Array.isArray(nested)) {
        for (const item of nested) {
          if (item && typeof item === "object") {
            const itemCode = (item as { code?: unknown }).code;
            if (typeof itemCode === "string" && itemCode.length > 0) {
              errorCode = itemCode;
              break;
            }
          }
        }
      }
    }
  }

  return {
    errorName,
    ...(errorCode !== undefined ? { errorCode } : {}),
    errorMessage: sliceUtf8WithSuffix(
      rawMessage,
      MAX_LOG_ERROR_MESSAGE_BYTES,
      "…"
    ),
  };
}

const MAX_ERROR_SERIALIZER_DEPTH = 3;
const MAX_ERROR_SERIALIZER_STRING_CHARS = 2_048;
const MAX_ERROR_AGGREGATE_ITEMS = 10;
const STRIPPED_ERROR_KEYS = new Set(["command", "args", "raw"]);
const REDACTED_KEYS_LOWER = new Set(REDACT_PATHS.map((p) => p.toLowerCase()));

function truncateBoundedString(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const suffix = "…[truncated]";
  if (maxChars <= suffix.length) return value.slice(0, maxChars);
  return `${value.slice(0, maxChars - suffix.length)}${suffix}`;
}

function isErrorLike(value: unknown): value is Error & Record<string, unknown> {
  if (value instanceof Error) return true;
  if (!value || typeof value !== "object") return false;
  const candidate = value as { message?: unknown; stack?: unknown };
  return (
    typeof candidate.message === "string" && typeof candidate.stack === "string"
  );
}

function sanitizeValueForErrorLog(
  value: unknown,
  depth: number,
  seen: WeakSet<object>
): unknown {
  if (typeof value === "string") {
    return truncateBoundedString(value, MAX_ERROR_SERIALIZER_STRING_CHARS);
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value !== "object") {
    return String(value);
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  if (depth > MAX_ERROR_SERIALIZER_DEPTH) {
    return "[Truncated]";
  }
  seen.add(value);

  if (isErrorLike(value)) {
    return sanitizeErrorBeforePino(value, depth, seen);
  }

  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_ERROR_AGGREGATE_ITEMS)
      .map((item) => sanitizeValueForErrorLog(item, depth + 1, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, propVal] of Object.entries(value)) {
    if (STRIPPED_ERROR_KEYS.has(key)) continue;
    if (REDACTED_KEYS_LOWER.has(key.toLowerCase())) {
      out[key] = "[REDACTED]";
      continue;
    }
    out[key] = sanitizeValueForErrorLog(propVal, depth + 1, seen);
  }
  return out;
}

function sanitizeErrorBeforePino(
  err: Error & Record<string, unknown>,
  depth: number,
  seen: WeakSet<object>
): Error {
  const safeMessage = truncateBoundedString(
    typeof err.message === "string" ? err.message : "",
    MAX_ERROR_SERIALIZER_STRING_CHARS
  );
  const bounded = new Error(safeMessage);

  if (typeof err.name === "string" && err.name.length > 0) {
    bounded.name = truncateBoundedString(
      err.name,
      MAX_ERROR_SERIALIZER_STRING_CHARS
    );
  }
  if (typeof err.stack === "string") {
    bounded.stack = truncateBoundedString(
      err.stack,
      MAX_ERROR_SERIALIZER_STRING_CHARS
    );
  }

  const boundedRec = bounded as Error & Record<string, unknown>;

  if (depth < MAX_ERROR_SERIALIZER_DEPTH) {
    if ("cause" in err && err.cause !== undefined) {
      boundedRec.cause = sanitizeValueForErrorLog(err.cause, depth + 1, seen);
    }
    if (Array.isArray(err.errors)) {
      boundedRec.errors = err.errors
        .slice(0, MAX_ERROR_AGGREGATE_ITEMS)
        .map((item) => sanitizeValueForErrorLog(item, depth + 1, seen));
    }
  }

  for (const [key, val] of Object.entries(err)) {
    if (
      key === "message" ||
      key === "stack" ||
      key === "name" ||
      key === "cause" ||
      key === "errors" ||
      STRIPPED_ERROR_KEYS.has(key)
    ) {
      continue;
    }
    if (REDACTED_KEYS_LOWER.has(key.toLowerCase())) {
      boundedRec[key] = "[REDACTED]";
      continue;
    }
    boundedRec[key] = sanitizeValueForErrorLog(val, depth + 1, seen);
  }

  return bounded;
}

/**
 * Pino error serializer that strips `command`/`args` payloads and bounds
 * `cause`/`errors` depth and string property lengths before `pino.stdSerializers.err`.
 */
export function boundErrorSerializer(err: unknown): unknown {
  if (!isErrorLike(err)) {
    return sanitizeValueForErrorLog(err, 0, new WeakSet<object>());
  }
  const seen = new WeakSet<object>();
  seen.add(err);
  const originalType =
    typeof err.constructor === "function" && err.constructor.name
      ? truncateBoundedString(
          err.constructor.name,
          MAX_ERROR_SERIALIZER_STRING_CHARS
        )
      : undefined;
  const sanitized = sanitizeErrorBeforePino(err, 0, seen);
  const serialized = pino.stdSerializers.err(sanitized) as Record<
    string,
    unknown
  >;
  if (originalType && serialized && typeof serialized === "object") {
    serialized.type = originalType;
  }
  return serialized;
}

export function makeLogger(bindings?: Record<string, unknown>): Logger {
  const isVitest = process.env.VITEST === "true";
  const nodeEnv = process.env.NODE_ENV ?? "development";
  const configuredLevel = process.env.PINO_LOG_LEVEL ?? "info";
  const pinoLogLevel = ["trace", "debug", "info", "warn", "error"].includes(
    configuredLevel
  )
    ? configuredLevel
    : "info";
  const serviceName = process.env.SERVICE_NAME ?? "app";

  // Silence logs in test tooling (VITEST or NODE_ENV=test)
  const isTestTooling = isVitest || nodeEnv === "test";

  // Reserved emitter identity for the `node` Loki stream label. The mutable `nodeId`
  // field gets overridden at call time by operator control-plane events that set it to
  // the TARGET node they act on (e.g. approving a developer on node X) — Alloy/Loki then
  // mislabel that operator line `node=X`, leaking it into X's per-node log view. `svcNode`
  // is bound once from the emitter and never set by a call site, so Alloy derives a
  // leak-proof `node` label from it (with a legacy `nodeId` fallback). See alloy-config.alloy.
  const emitterNode = bindings?.nodeId;

  const config = {
    level: pinoLogLevel,
    enabled: !isTestTooling,
    // Stable base: bindings first, then reserved keys (prevents overwrite)
    // env label added by Alloy from DEPLOY_ENVIRONMENT, not in app logs
    base: {
      ...bindings,
      app: "cogni-template",
      service: serviceName,
      ...(typeof emitterNode === "string" ? { svcNode: emitterNode } : {}),
    },
    messageKey: "msg",
    timestamp: pino.stdTimeFunctions.isoTime, // RFC3339 format (matches Alloy stage.timestamp)
    redact: { paths: REDACT_PATHS, censor: "[REDACTED]" },
    serializers: { err: boundErrorSerializer },
  };

  // Always emit JSON to stdout (fd 1)
  // Sync mode + zero buffering until proven stable (prevents delayed/missing logs under SSE)
  // Formatting happens externally (pipe to pino-pretty if desired)
  return pino(
    config,
    pino.destination({
      dest: 1,
      sync: true,
      minLength: 0,
    })
  );
}

/**
 * For tests - pino with enabled:false (preserves type, silences output)
 */
export function makeNoopLogger(): Logger {
  return pino({ enabled: false });
}
