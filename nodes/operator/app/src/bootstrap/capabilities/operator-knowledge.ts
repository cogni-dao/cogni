// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/operator-knowledge`
 * Purpose: The operator's tool-facing knowledge capability: the published capability plus the three
 *   things the operator's tool contract carries that the published factory does not.
 * Scope: Thin wrapper over `createKnowledgeCapability` from `@cogni-dao/knowledge-store`. It adds
 *   `includeEdo` on search and list, `listGoverningIndex` (core__knowledge_index) and outgoing
 *   `citations` on write. Reads and every other write delegate to the published capability.
 * Invariants:
 *   - ONE_SOURCE_SEPARATE_ADAPTERS: the governing index is the store's own `listGoverningIndex`,
 *     never filtered or re-ranked here.
 *   - EDGES_IN_THE_SAME_COMMIT: a write with citations lands the entry and its edges in one commit.
 *   - PUBLISHED_WRITE_RULES: the goal and EDO write refusals, gates and confidence default are the
 *     published capability's; a write without citations is exactly its write.
 * Side-effects: IO (through the injected store)
 * Links: https://cognidao.org/knowledge/guidance-routing-design, packages/ai-tools/src/capabilities/knowledge.ts
 * @internal
 */

import type {
  KnowledgeCapability,
  KnowledgeEntry,
  KnowledgeWriteParams,
} from "@cogni/ai-tools";
import {
  createKnowledgeCapability,
  EdoEntryTypeRequiresAtomicToolError,
  GoalRequiresContributionError,
  isGoalRowId,
  KnowledgeGateError,
  type KnowledgeStorePort,
  KnowledgeWriteConflictError,
  RAW_WRITE_REJECTS_TYPES,
  runGateChain,
  toKnowledgeRow,
  V0_DETERMINISTIC_GATES,
} from "@cogni-dao/knowledge-store";

const CONFIDENCE_DRAFT = 30;

function edgeKey(edge: {
  citedId: string;
  citationType: string;
  context?: string | null | undefined;
}): string {
  return JSON.stringify([
    edge.citedId,
    edge.citationType,
    edge.context ?? null,
  ]);
}

export function createOperatorKnowledgeCapability(
  port: KnowledgeStorePort
): KnowledgeCapability {
  const published = createKnowledgeCapability(port);

  async function writeWithCitations(
    params: KnowledgeWriteParams
  ): Promise<KnowledgeEntry> {
    const citations = params.citations ?? [];
    // The published capability's refusals, kept ahead of the gate chain as it orders them.
    if (isGoalRowId(params.id))
      throw new GoalRequiresContributionError(params.id);
    const rawType = (params as { entryType?: string }).entryType;
    if (rawType === "goal") throw new GoalRequiresContributionError(params.id);
    if (
      rawType &&
      (RAW_WRITE_REJECTS_TYPES as readonly string[]).includes(rawType)
    )
      throw new EdoEntryTypeRequiresAtomicToolError(rawType);
    const gateResult = await runGateChain(
      V0_DETERMINISTIC_GATES,
      {
        id: params.id,
        domain: params.domain,
        title: params.title,
        content: params.content,
        sourceType: params.sourceType,
        ...(params.sourceRef != null ? { sourceRef: params.sourceRef } : {}),
        ...(params.entityId != null ? { entityId: params.entityId } : {}),
        ...(params.tags != null ? { tags: params.tags } : {}),
      },
      {}
    );
    if (!gateResult.ok) throw new KnowledgeGateError(gateResult.errors);
    const c = gateResult.candidate;
    return port.withWrite(
      {
        operationId: `knowledge.write:${c.id ?? params.id}`,
        message: `knowledge: ${params.sourceType} — ${c.title}`,
      },
      async (write) => {
        const previous = await write.getKnowledge(c.id ?? params.id);
        if (previous) {
          const expected = [...new Set(citations.map(edgeKey))].sort();
          const actual = [
            ...new Set(
              (await write.listCitationsByCitingId(previous.id)).map(edgeKey)
            ),
          ].sort();
          if (JSON.stringify(actual) !== JSON.stringify(expected))
            throw new KnowledgeWriteConflictError(previous.id);
        }
        const entry = await write.upsertKnowledge({
          id: c.id ?? params.id,
          domain: c.domain,
          title: c.title,
          content: c.content,
          sourceType: params.sourceType,
          entityId: c.entityId ?? null,
          confidencePct: params.confidencePct ?? CONFIDENCE_DRAFT,
          sourceRef: c.sourceRef ?? null,
          tags: c.tags ?? null,
        });
        for (const cite of citations) {
          await write.addCitation({
            citingId: entry.id,
            citedId: cite.citedId,
            citationType: cite.citationType,
            context: cite.context ?? null,
          });
        }
        return toKnowledgeRow(entry);
      }
    );
  }

  return {
    ...published,
    async search(params) {
      const results = await port.searchKnowledge(params.domain, params.query, {
        ...(params.limit != null ? { limit: params.limit } : {}),
        ...(params.includeEdo ? { includeEdo: true } : {}),
      });
      return results.map(toKnowledgeRow);
    },
    async list(params) {
      const results = await port.listKnowledge(params.domain, {
        ...(params.tags != null ? { tags: params.tags } : {}),
        ...(params.limit != null ? { limit: params.limit } : {}),
        ...(params.includeEdo ? { includeEdo: true } : {}),
      });
      return results.map(toKnowledgeRow);
    },
    async listGoverningIndex() {
      return port.listGoverningIndex();
    },
    async write(params) {
      if (!params.citations?.length) return published.write(params);
      return writeWithCitations(params);
    },
  };
}
