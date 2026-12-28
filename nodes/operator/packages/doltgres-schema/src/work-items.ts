// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/operator-doltgres-schema/work-items`
 * Purpose: Operator's Doltgres `work_items` and `work_item_artifacts` tables — pure re-export of the shared
 *   shape from @cogni-dao/knowledge-base. Promoted to base 2026-05-30 (spike.5004) so
 *   every knowledge-capable node owns its own work_items without re-defining the schema.
 * Scope: Re-exports only. Targets Doltgres via pg wire protocol (dialect: postgresql).
 * Invariants:
 *   - DB_PER_NODE: this schema applies to `knowledge_operator` only.
 *   - SCHEMA_GENERIC_CONTENT_SPECIFIC: per-node routing lives in row content
 *     (`node`, `labels`, `spec_refs`), not in column shape.
 *   - NODE_NOT_NULL: `node` column is NOT NULL with default 'shared'.
 *   - ID_RANGE_RESERVED: enforced in the adapter, not at the DB layer.
 *   - PATCH_ALLOWLIST: server-managed columns (`id`, `created_at`, `updated_at`)
 *     are not in the adapter's PATCH allowlist.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/work-items-port-contract, https://node-template.cognidao.org/knowledge/knowledge-data-plane, https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/research/dolt-baseline-port-syntropy.md
 * @public
 */

export {
  workItemArtifacts,
  workItems,
  type NewWorkItemArtifactRow,
  type NewWorkItemRow,
  type WorkItemArtifactRow,
  type WorkItemRow,
} from "@cogni-dao/knowledge-base";
