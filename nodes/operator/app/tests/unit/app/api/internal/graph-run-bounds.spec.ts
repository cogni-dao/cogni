// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/internal/graph-run-bounds.spec`
 * Purpose: Unit tests for bounded run event accumulation, paired tool reservation, Redis circuit breaker, and scalar error fields (bug.5518).
 * Scope: Pure helpers exported by internal graphs/[graphId]/runs/route.ts + assembleAssistantMessage pairing invariant.
 * Invariants:
 *   - Bounded accumulatedEvents never admits an orphan tool_call_start without TOOL_RESULT_RESERVE_BYTES headroom
 *   - Redis stream circuit breaker disables subsequent publish/expire calls after any publish() failure and keeps expire() inside nested try/catch
 *   - Scalar error fields never expose raw command/args/cause
 * Side-effects: none
 * Links: src/app/api/internal/graphs/[graphId]/runs/route.ts, assembleAssistantMessage
 * @internal
 */

import type { AiEvent } from "@cogni/ai-core";
import { describe, expect, it, vi } from "vitest";
import {
  createBoundedRunEventAccumulator,
  createRunStreamPublisher,
  formatScalarErrorFields,
  MAX_ACCUMULATED_EVENTS_BYTES,
  MAX_ASSISTANT_FINAL_BYTES,
  MAX_PERSISTED_TOOL_PAYLOAD_BYTES,
  TOOL_RESULT_RESERVE_BYTES,
} from "@/app/api/internal/graphs/[graphId]/runs/route";
import { assembleAssistantMessage } from "@/features/ai/services/assemble-assistant-message";

describe("formatScalarErrorFields", () => {
  it("extracts scalar errorName/errorCode/errorMessage and handles AggregateError with empty message", () => {
    const agg = new AggregateError(
      [
        Object.assign(new Error("connect ECONNREFUSED ::1:6379"), {
          code: "ECONNREFUSED",
        }),
      ],
      ""
    );
    Object.assign(agg, {
      command: { name: "xadd", args: ["huge", "x".repeat(50_000)] },
      cause: new Error("root"),
    });

    const fields = formatScalarErrorFields(agg);
    expect(fields.errorName).toBe("AggregateError");
    expect(fields.errorCode).toBe("ECONNREFUSED");
    expect(fields.errorMessage).toContain("ECONNREFUSED");
    expect("command" in fields).toBe(false);
    expect("cause" in fields).toBe(false);

    const long = formatScalarErrorFields(new Error("a".repeat(2_000)));
    expect(Buffer.byteLength(long.errorMessage, "utf8")).toBeLessThanOrEqual(
      512
    );
  });
});

describe("createBoundedRunEventAccumulator", () => {
  it("bounds individual tool args/results at 16 KiB and assistant_final at 128 KiB", () => {
    expect(MAX_ACCUMULATED_EVENTS_BYTES).toBe(262_144);
    expect(MAX_PERSISTED_TOOL_PAYLOAD_BYTES).toBe(16_384);
    expect(MAX_ASSISTANT_FINAL_BYTES).toBe(131_072);
    expect(TOOL_RESULT_RESERVE_BYTES).toBe(256);

    const acc = createBoundedRunEventAccumulator();
    acc.push({
      type: "tool_call_start",
      toolCallId: "tc-1",
      toolName: "core__knowledge_read",
      args: { query: "q".repeat(50_000) },
    });
    acc.push({
      type: "tool_call_result",
      toolCallId: "tc-1",
      result: { body: "r".repeat(50_000) },
    });
    acc.push({
      type: "assistant_final",
      content: "f".repeat(200_000),
    });

    const events = acc.getEvents();
    expect(events).toHaveLength(3);
    const startEv = events[0] as Extract<AiEvent, { type: "tool_call_start" }>;
    const resultEv = events[1] as Extract<
      AiEvent,
      { type: "tool_call_result" }
    >;
    const finalEv = events[2] as Extract<AiEvent, { type: "assistant_final" }>;

    expect(
      Buffer.byteLength(JSON.stringify(startEv.args), "utf8")
    ).toBeLessThanOrEqual(MAX_PERSISTED_TOOL_PAYLOAD_BYTES);
    expect(
      Buffer.byteLength(JSON.stringify(resultEv.result), "utf8")
    ).toBeLessThanOrEqual(MAX_PERSISTED_TOOL_PAYLOAD_BYTES);
    expect(Buffer.byteLength(finalEv.content, "utf8")).toBeLessThanOrEqual(
      MAX_ASSISTANT_FINAL_BYTES
    );
    expect(finalEv.content).toContain("\n…[truncated]");
  });

  it("reserves TOOL_RESULT_RESERVE_BYTES for open tool calls and guarantees zero unpaired dynamic-tool parts", () => {
    const acc = createBoundedRunEventAccumulator({
      maxAccumulatedBytes: 1_000,
      maxToolPayloadBytes: 600,
      toolResultReserveBytes: 256,
    });

    // Two concurrent tool calls start (~220 bytes each -> 440 bytes + 2*256 = 952 <= 1000)
    acc.push({
      type: "tool_call_start",
      toolCallId: "tc-a",
      toolName: "tool_a",
      args: { payload: "a".repeat(120) },
    });
    acc.push({
      type: "tool_call_start",
      toolCallId: "tc-b",
      toolName: "tool_b",
      args: { payload: "b".repeat(120) },
    });
    expect(acc.getOpenToolCallIds().size).toBe(2);

    // Third tool call cannot fit with (2 + 1) * 256 reserve -> dropped cleanly (plus its later result)
    acc.push({
      type: "tool_call_start",
      toolCallId: "tc-c",
      toolName: "tool_c",
      args: { payload: "c".repeat(120) },
    });
    expect(acc.getOpenToolCallIds().size).toBe(2);

    // Large result for tc-a would eat into tc-b's 256 reserve -> emits fallback result and adds fallbackBytes
    const bytesBeforeFallback = acc.getAccumulatedBytes();
    acc.push({
      type: "tool_call_result",
      toolCallId: "tc-a",
      isError: false,
      result: { data: "x".repeat(400) },
    });
    const bytesAfterFallback = acc.getAccumulatedBytes();
    expect(bytesAfterFallback).toBeGreaterThan(bytesBeforeFallback);

    // Result for dropped tc-c is ignored
    acc.push({
      type: "tool_call_result",
      toolCallId: "tc-c",
      result: { data: "ignored" },
    });

    // Result for tc-b fits cleanly using its reserved headroom
    acc.push({
      type: "tool_call_result",
      toolCallId: "tc-b",
      result: { data: "y".repeat(300) },
    });
    acc.push({
      type: "assistant_final",
      content: "done",
    });

    const events = acc.getEvents();
    const resA = events.find(
      (e): e is Extract<AiEvent, { type: "tool_call_result" }> =>
        e.type === "tool_call_result" && e.toolCallId === "tc-a"
    );
    expect(resA?.result).toEqual({
      truncated: true,
      reason: "event_budget_exceeded",
    });
    expect(
      events.some(
        (e) =>
          (e.type === "tool_call_start" || e.type === "tool_call_result") &&
          e.toolCallId === "tc-c"
      )
    ).toBe(false);

    const msg = assembleAssistantMessage("run-1", events);
    expect(msg).not.toBeNull();
    const dynamicTools = (msg?.parts ?? []).filter(
      (p) => p.type === "dynamic-tool"
    ) as Array<{ state: string; toolCallId: string }>;
    expect(dynamicTools).toHaveLength(2);
    expect(dynamicTools.every((p) => p.state === "output-available")).toBe(
      true
    );
  });
});

describe("createRunStreamPublisher circuit breaker", () => {
  it("trips on first publish() failure, isolates nested expire() error, and skips subsequent calls", async () => {
    const publishErr = Object.assign(new Error("OOM command not allowed"), {
      name: "ReplyError",
      code: "OOM",
      command: { name: "xadd", args: ["huge-payload"] },
    });
    const expireErr = new Error("redis down during expire");
    const runStream = {
      publish: vi.fn().mockRejectedValueOnce(publishErr),
      expire: vi.fn().mockRejectedValueOnce(expireErr),
    };
    const log = { warn: vi.fn() };

    const publisher = createRunStreamPublisher(runStream, "run-xyz", log);

    await publisher.tryPublishStreamEvent(
      { type: "text_delta", delta: "hello" },
      "stream_event"
    );
    expect(publisher.isDisabled()).toBe(true);
    expect(runStream.publish).toHaveBeenCalledTimes(1);
    expect(runStream.expire).toHaveBeenCalledTimes(1);

    // Subsequent publish & expire calls are immediate no-ops
    await publisher.tryPublishStreamEvent({ type: "done" }, "enriched_done");
    await publisher.tryExpireStream("enriched_done");
    await publisher.tryPublishStreamEvent(
      { type: "error", error: "internal" },
      "preflight_error"
    );
    await publisher.tryExpireStream("preflight_error");

    expect(runStream.publish).toHaveBeenCalledTimes(1);
    expect(runStream.expire).toHaveBeenCalledTimes(1);

    // Logged payloads contain scalar fields only, never raw err or command
    expect(log.warn).toHaveBeenCalledTimes(2);
    const firstLogObj = log.warn.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(firstLogObj.errorName).toBe("ReplyError");
    expect(firstLogObj.errorCode).toBe("OOM");
    expect(firstLogObj.errorMessage).toContain("OOM command not allowed");
    expect("err" in firstLogObj).toBe(false);
    expect("command" in firstLogObj).toBe(false);
  });

  it("trips circuit breaker if standalone expire() fails without throwing", async () => {
    const runStream = {
      publish: vi.fn().mockResolvedValue(undefined),
      expire: vi.fn().mockRejectedValueOnce(new Error("expire failed")),
    };
    const log = { warn: vi.fn() };

    const publisher = createRunStreamPublisher(runStream, "run-abc", log);
    await publisher.tryPublishStreamEvent({ type: "done" }, "enriched_done");
    await publisher.tryExpireStream("enriched_done");

    expect(publisher.isDisabled()).toBe(true);
    await publisher.tryPublishStreamEvent(
      { type: "error", error: "internal" },
      "preflight_error"
    );
    expect(runStream.publish).toHaveBeenCalledTimes(1);
  });
});
