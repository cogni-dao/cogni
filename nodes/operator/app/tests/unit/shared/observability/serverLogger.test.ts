// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/unit/shared/observability/serverLogger`
 * Purpose: Unit tests for boundErrorSerializer and server logger error bounding (bug.5518).
 * Scope: Strips command/args, redacts secrets, caps cause/AggregateError depth and string length <= 2048.
 * Invariants: Logs never dump multi-MB Redis payloads or unredacted secrets; caller Error is not mutated.
 * Side-effects: none
 * Links: src/shared/observability/server/logger.ts
 * @internal
 */

import { Writable } from "node:stream";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { boundErrorSerializer } from "@/shared/observability/server/logger";
import { REDACT_PATHS } from "@/shared/observability/server/redact";

describe("boundErrorSerializer", () => {
  it("strips command/args and redacts secret fields without mutating caller error", () => {
    const err = Object.assign(new Error("OOM command not allowed"), {
      name: "ReplyError",
      code: "OOM",
      command: { name: "xadd", args: ["run:1", "data", "x".repeat(50_000)] },
      args: ["secret-arg"],
      token: "super-secret-token",
      apiKey: "sk-12345",
      safeField: "keep-me",
    });

    const serialized = boundErrorSerializer(err) as Record<string, unknown>;

    expect(serialized.message).toBe("OOM command not allowed");
    expect(serialized.code).toBe("OOM");
    expect(serialized.safeField).toBe("keep-me");
    expect("command" in serialized).toBe(false);
    expect("args" in serialized).toBe(false);
    expect(serialized.token).toBe("[REDACTED]");
    expect(serialized.apiKey).toBe("[REDACTED]");
    // Caller error remained untouched
    expect(err.command).toBeDefined();
    expect(err.args).toBeDefined();
    expect(err.token).toBe("super-secret-token");
  });

  it("bounds cause chain depth and AggregateError nested errors", () => {
    let deep: Error = new Error("depth-6-leaf");
    for (let i = 5; i >= 1; i--) {
      deep = new Error(`depth-${i}`, { cause: deep });
    }

    const serializedDeep = boundErrorSerializer(deep) as {
      message: string;
      stack: string;
    };
    expect(serializedDeep.message).toContain("depth-1");
    expect(serializedDeep.message).toContain("depth-4");
    expect(serializedDeep.message).not.toContain("depth-5");
    expect(serializedDeep.message).not.toContain("depth-6-leaf");

    const nestedErr = Object.assign(new Error("nested failure"), {
      command: { name: "xread", args: ["big"] },
      token: "nested-secret",
    });
    const agg = new AggregateError([nestedErr], "aggregate failure");
    const serializedAgg = boundErrorSerializer(agg) as {
      aggregateErrors?: Array<Record<string, unknown>>;
    };
    expect(serializedAgg.aggregateErrors).toHaveLength(1);
    const firstInner = serializedAgg.aggregateErrors?.[0];
    expect(firstInner?.message).toBe("nested failure");
    expect("command" in (firstInner ?? {})).toBe(false);
    expect(firstInner?.token).toBe("[REDACTED]");
  });

  it("truncates oversized message, stack, and string properties to <= 2048 chars", () => {
    const bigMessage = "m".repeat(10_000);
    const bigProp = "p".repeat(10_000);
    const err = Object.assign(new Error(bigMessage), {
      payload: bigProp,
      nested: {
        detail: "d".repeat(5_000),
        command: { name: "set", args: ["giant"] },
      },
    });
    err.stack = `Error: ${"s".repeat(10_000)}`;

    const serialized = boundErrorSerializer(err) as {
      message: string;
      stack: string;
      payload: string;
      nested: { detail: string; command?: unknown };
    };

    expect(serialized.message.length).toBeLessThanOrEqual(2048);
    expect(serialized.message).toContain("…[truncated]");
    expect(serialized.stack.length).toBeLessThanOrEqual(2048);
    expect(serialized.payload.length).toBeLessThanOrEqual(2048);
    expect(serialized.nested.detail.length).toBeLessThanOrEqual(2048);
    expect("command" in serialized.nested).toBe(false);
  });

  it("handles circular references and works end-to-end inside pino logger", () => {
    const circularObj: Record<string, unknown> = { ok: true };
    circularObj.self = circularObj;
    const err = Object.assign(new Error("circular err"), {
      meta: circularObj,
      command: { args: ["huge"] },
    });

    const chunks: string[] = [];
    const dest = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });

    const logger = pino(
      {
        redact: { paths: REDACT_PATHS, censor: "[REDACTED]" },
        serializers: { err: boundErrorSerializer },
      },
      dest
    );

    logger.warn({ err }, "failed op");
    expect(chunks).toHaveLength(1);
    const parsed = JSON.parse(chunks[0] ?? "{}") as {
      err: {
        message: string;
        meta: { ok: boolean; self: string };
        command?: unknown;
      };
    };
    expect(parsed.err.message).toBe("circular err");
    expect(parsed.err.meta.self).toBe("[Circular]");
    expect("command" in parsed.err).toBe(false);
  });
});
