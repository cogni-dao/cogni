// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/ai-tools/tests/knowledge-read`
 * Purpose: core__knowledge_read keeps `mode: "get"` exact while bounding `mode: "list"` per-entry and total chars (bug.5518).
 * Scope: Tool implementation over a fake KnowledgeCapability + schema/allowlist checks. Does not touch a store or the network.
 * Invariants: BOUNDED_RESULTS for list mode; exact fidelity for get mode; `truncated` omitted when false.
 * Side-effects: none
 * Links: src/tools/knowledge-read.ts
 * @internal
 */

import { describe, expect, it } from "vitest";

import type {
  KnowledgeCapability,
  KnowledgeEntry,
} from "../src/capabilities/knowledge";
import {
  createKnowledgeReadImplementation,
  KNOWLEDGE_READ_LIST_ENTRY_MAX_CHARS,
  KNOWLEDGE_READ_LIST_TOTAL_MAX_CHARS,
  KnowledgeReadOutputSchema,
  knowledgeReadContract,
} from "../src/tools/knowledge-read";

const unused = () => {
  throw new Error("not used");
};

const makeEntry = (id: string, content: string): KnowledgeEntry => ({
  id,
  domain: "strategy",
  entityId: null,
  title: id,
  content,
  useWhen: null,
  entryType: "atom",
  metricSpec: null,
  kpiBindings: null,
  confidencePct: null,
  sourceType: "agent",
  sourceRef: null,
  tags: null,
  evaluateAt: null,
  resolutionStrategy: null,
  createdAt: null,
});

describe("core__knowledge_read", () => {
  it("mode 'get' returns exact untruncated content and omits truncated", async () => {
    const exactContent = "x".repeat(50_000);
    const capability: KnowledgeCapability = {
      get: async () => makeEntry("exact-doc", exactContent),
      list: unused,
      search: unused,
      write: unused,
    };

    const out = await createKnowledgeReadImplementation({
      knowledgeCapability: capability,
    }).execute({ id: "exact-doc" });

    expect(out.mode).toBe("get");
    expect(out.entries).toHaveLength(1);
    expect(out.entries[0]?.content).toBe(exactContent);
    expect(out.totalFound).toBe(1);
    expect("truncated" in out).toBe(false);
    expect(KnowledgeReadOutputSchema.safeParse(out).success).toBe(true);
  });

  it("mode 'list' omits truncated when all entries fit within per-entry and total caps", async () => {
    const capability: KnowledgeCapability = {
      get: unused,
      list: async () => [makeEntry("a", "hello"), makeEntry("b", "world")],
      search: unused,
      write: unused,
    };

    const out = await createKnowledgeReadImplementation({
      knowledgeCapability: capability,
    }).execute({ domain: "strategy" });

    expect(out.mode).toBe("list");
    expect(out.entries).toHaveLength(2);
    expect(out.totalFound).toBe(2);
    expect("truncated" in out).toBe(false);
    expect(KnowledgeReadOutputSchema.safeParse(out).success).toBe(true);
  });

  it("mode 'list' truncates individual oversized entries and sets truncated=true", async () => {
    expect(KNOWLEDGE_READ_LIST_ENTRY_MAX_CHARS).toBe(2_000);
    expect(KNOWLEDGE_READ_LIST_TOTAL_MAX_CHARS).toBe(32_000);

    const capability: KnowledgeCapability = {
      get: unused,
      list: async () => [
        makeEntry("big", "a".repeat(10_000)),
        makeEntry("small", "ok"),
      ],
      search: unused,
      write: unused,
    };

    const out = await createKnowledgeReadImplementation({
      knowledgeCapability: capability,
    }).execute({ domain: "strategy" });

    expect(out.entries).toHaveLength(2);
    expect(out.entries[0]?.content.length).toBe(
      KNOWLEDGE_READ_LIST_ENTRY_MAX_CHARS
    );
    expect(out.entries[0]?.content.endsWith("…")).toBe(true);
    expect(out.entries[1]?.content).toBe("ok");
    expect(out.totalFound).toBe(2);
    expect(out.truncated).toBe(true);
    expect(knowledgeReadContract.allowlist).toContain("truncated");
    expect(KnowledgeReadOutputSchema.safeParse(out).success).toBe(true);
  });

  it("mode 'list' enforces total char cap across many entries while keeping totalFound intact", async () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      makeEntry(`doc-${i}`, "b".repeat(2_000))
    );
    const capability: KnowledgeCapability = {
      get: unused,
      list: async () => many,
      search: unused,
      write: unused,
    };

    const out = await createKnowledgeReadImplementation({
      knowledgeCapability: capability,
    }).execute({ domain: "strategy", limit: 30 });

    expect(out.totalFound).toBe(30);
    expect(out.entries.length).toBeGreaterThan(0);
    expect(out.entries.length).toBeLessThan(30);
    const totalContentChars = out.entries.reduce(
      (sum, e) => sum + e.content.length,
      0
    );
    expect(totalContentChars).toBeLessThanOrEqual(
      KNOWLEDGE_READ_LIST_TOTAL_MAX_CHARS
    );
    expect(out.truncated).toBe(true);
  });
});
