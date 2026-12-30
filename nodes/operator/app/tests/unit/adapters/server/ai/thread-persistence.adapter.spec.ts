// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/ai/thread-persistence.adapter.spec`
 * Purpose: Unit tests for non-mutating thread payload byte budget enforcement (bug.5518).
 * Scope: fitThreadMessagesWithinByteBudget, MAX_THREAD_PAYLOAD_BYTES, ThreadPayloadTooLargeError.
 * Invariants:
 *   - Fast path returns original array untouched when <= 512 KiB
 *   - Input array and nested part objects are never mutated when over budget
 *   - Trims defined non-final dynamic-tool payloads > stub -> drops oldest non-final -> clips final tool & text
 *   - Throws ThreadPayloadTooLargeError mentioning MAX_THREAD_PAYLOAD_BYTES when final message remains untrimmable
 * Side-effects: none
 * Links: src/adapters/server/ai/thread-persistence.adapter.ts
 * @internal
 */

import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import {
  fitThreadMessagesWithinByteBudget,
  MAX_THREAD_PAYLOAD_BYTES,
  ThreadPayloadTooLargeError,
} from "@/adapters/server/ai/thread-persistence.adapter";

function makeTextMessage(
  id: string,
  role: "user" | "assistant",
  text: string
): UIMessage {
  return {
    id,
    role,
    parts: [{ type: "text", text }],
  };
}

function makeToolMessage(
  id: string,
  input: unknown,
  output: unknown,
  text = "ok"
): UIMessage {
  return {
    id,
    role: "assistant",
    parts: [
      { type: "text", text },
      {
        type: "dynamic-tool",
        toolCallId: `tc-${id}`,
        toolName: "core__knowledge_read",
        state: output === undefined ? "input-available" : "output-available",
        input,
        ...(output !== undefined ? { output } : {}),
      } as UIMessage["parts"][number],
    ],
  };
}

describe("fitThreadMessagesWithinByteBudget", () => {
  it("returns original array reference untouched on fast path when within budget", () => {
    expect(MAX_THREAD_PAYLOAD_BYTES).toBe(524_288);
    const messages = [
      makeTextMessage("u1", "user", "hi"),
      makeTextMessage("a1", "assistant", "hello"),
    ];
    const result = fitThreadMessagesWithinByteBudget(messages);
    expect(result).toBe(messages);
  });

  it("deep-clones before trimming non-final dynamic-tool payloads without mutating input", () => {
    const smallInput = { k: 1 };
    const hugeOutput = { data: "x".repeat(4_000) };
    const msg0 = makeToolMessage("a0", smallInput, hugeOutput, "non-final");
    const msg1 = makeToolMessage("a1", { q: 1 }, undefined, "pending-tool");
    const finalMsg = makeTextMessage("a2", "assistant", "final reply");
    const messages = [msg0, msg1, finalMsg];

    const fitted = fitThreadMessagesWithinByteBudget(messages, 1_500);
    expect(fitted).not.toBe(messages);
    expect(
      Buffer.byteLength(JSON.stringify(fitted), "utf8")
    ).toBeLessThanOrEqual(1_500);

    // Caller's input remains completely unmutated
    const origPart0 = msg0.parts[1] as { input: unknown; output: unknown };
    expect(origPart0.output).toEqual(hugeOutput);

    // In fitted output: small input (< stub size) kept intact; huge output stubbed; undefined output untouched
    const fittedPart0 = fitted[0]?.parts[1] as {
      input: unknown;
      output: { truncated?: boolean; originalBytes?: number };
    };
    expect(fittedPart0.input).toEqual(smallInput);
    expect(fittedPart0.output.truncated).toBe(true);
    expect(fittedPart0.output.originalBytes).toBeGreaterThan(4_000);

    const fittedPart1 = fitted[1]?.parts[1] as Record<string, unknown>;
    expect("output" in fittedPart1).toBe(false);
  });

  it("drops oldest non-final messages when tool trimming alone is insufficient", () => {
    const messages = [
      makeTextMessage("m0", "user", "a".repeat(600)),
      makeTextMessage("m1", "assistant", "b".repeat(600)),
      makeTextMessage("m2", "user", "final question"),
    ];

    const fitted = fitThreadMessagesWithinByteBudget(messages, 900);
    expect(fitted.length).toBeLessThan(messages.length);
    expect(fitted.at(-1)?.id).toBe("m2");
    expect(
      Buffer.byteLength(JSON.stringify(fitted), "utf8")
    ).toBeLessThanOrEqual(900);
  });

  it("clips final message tool payloads and text parts with truncation suffix when alone over budget", () => {
    const messages = [
      makeTextMessage("old", "user", "a".repeat(2_000)),
      {
        id: "final",
        role: "assistant" as const,
        parts: [
          { type: "text" as const, text: "y".repeat(3_000) },
          {
            type: "dynamic-tool",
            toolCallId: "tc-final",
            toolName: "core__knowledge_read",
            state: "output-available",
            input: { query: "z".repeat(2_000) },
            output: { content: "w".repeat(2_000) },
          } as UIMessage["parts"][number],
        ],
      },
    ];

    const fitted = fitThreadMessagesWithinByteBudget(messages, 800);
    expect(fitted).toHaveLength(1);
    expect(fitted[0]?.id).toBe("final");
    expect(
      Buffer.byteLength(JSON.stringify(fitted), "utf8")
    ).toBeLessThanOrEqual(800);
    const textPart = fitted[0]?.parts[0] as { text: string };
    expect(textPart.text).toContain("\n…[truncated]");
  });

  it("throws ThreadPayloadTooLargeError mentioning MAX_THREAD_PAYLOAD_BYTES if final message remains untrimmable", () => {
    const untrimmable: UIMessage[] = [
      {
        id: "final",
        role: "assistant",
        parts: [
          {
            type: "file",
            mediaType: "application/octet-stream",
            url: `data:application/octet-stream;base64,${"A".repeat(2_000)}`,
          },
        ],
      },
    ];

    expect(() => fitThreadMessagesWithinByteBudget(untrimmable, 500)).toThrow(
      ThreadPayloadTooLargeError
    );
    expect(() => fitThreadMessagesWithinByteBudget(untrimmable, 500)).toThrow(
      /MAX_THREAD_PAYLOAD_BYTES/
    );
  });
});
