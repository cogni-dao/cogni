// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/operator-knowledge`
 * Purpose: Prove the operator's tool-facing knowledge capability keeps what its tool contract carries
 *   beyond the published capability: `includeEdo`, the governing index and write citations.
 * Scope: The wrapper over the published fake store. Does not connect to a database.
 * Invariants: EDGES_IN_THE_SAME_COMMIT; a write without citations is the published write.
 * Side-effects: none
 * Links: src/bootstrap/capabilities/operator-knowledge.ts
 * @internal
 */

import { FakeKnowledgeStoreAdapter } from "@cogni-dao/knowledge-store/adapters/fake";
import { describe, expect, it, vi } from "vitest";
import { createOperatorKnowledgeCapability } from "@/bootstrap/capabilities/operator-knowledge";

async function setup() {
  const store = new FakeKnowledgeStoreAdapter();
  await store.registerDomain({ id: "meta", name: "Meta" });
  return { store, capability: createOperatorKnowledgeCapability(store) };
}

const BASE = {
  domain: "meta",
  title: "A finding",
  content: "Body",
  sourceType: "analysis_signal" as const,
};

describe("createOperatorKnowledgeCapability", () => {
  it("passes includeEdo to search and list only when asked", async () => {
    const { store, capability } = await setup();
    const search = vi.spyOn(store, "searchKnowledge");
    const list = vi.spyOn(store, "listKnowledge");
    await capability.search({ domain: "meta", query: "x" });
    await capability.search({ domain: "meta", query: "x", includeEdo: true });
    await capability.list({ domain: "meta" });
    await capability.list({ domain: "meta", includeEdo: true });
    expect(search.mock.calls.map((c) => c[2])).toEqual([
      {},
      { includeEdo: true },
    ]);
    expect(list.mock.calls.map((c) => c[1])).toEqual([
      {},
      { includeEdo: true },
    ]);
  });

  it("serves the store's governing index unchanged", async () => {
    const { store, capability } = await setup();
    const rows = [
      { id: "g", domain: "meta", entryType: "guide", useWhen: "when asked" },
    ];
    vi.spyOn(store, "listGoverningIndex").mockResolvedValue(rows);
    expect(await capability.listGoverningIndex?.()).toEqual(rows);
  });

  it("commits the entry and its citations together", async () => {
    const { store, capability } = await setup();
    await capability.write({ ...BASE, id: "target" });
    const commits = store.commitLog.length;
    await capability.write({
      ...BASE,
      id: "synthesis",
      citations: [{ citedId: "target", citationType: "supports" }],
    });
    expect(store.commitLog).toHaveLength(commits + 1);
    expect(await store.listCitationsByCitingId("synthesis")).toMatchObject([
      { citedId: "target", citationType: "supports" },
    ]);
  });

  it("refuses a goal row id even when citations are given", async () => {
    const { capability } = await setup();
    await expect(
      capability.write({
        ...BASE,
        id: "goal-x",
        citations: [{ citedId: "target", citationType: "supports" }],
      })
    ).rejects.toThrow(/goal/);
  });
});
