// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/operator-doltgres-schema/knowledge`
 * Purpose: Operator's Doltgres knowledge schema — pure re-export of the shared
 *   syntropy seed bundle from @cogni-dao/knowledge-base. As of spike.5004, the
 *   contribution-flow tables (knowledge_contributions + knowledge_contribution_commits)
 *   are also shared base; this file no longer defines them locally.
 * Scope: Re-exports only. Targets Doltgres via pg wire protocol (dialect: postgresql).
 * Invariants:
 *   - DB_PER_NODE: this schema applies to `knowledge_operator` only.
 *   - SCHEMA_GENERIC_CONTENT_SPECIFIC: per-node specificity lives in row content
 *     (domain registry values, `tags` JSONB, `source_node`), not in column shape.
 *   - Dialect separation: this package is NOT globbed by nodes/operator/drizzle.config.ts
 *     (which targets Postgres); only by nodes/operator/drizzle.doltgres.config.ts.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-data-plane, https://node-template.cognidao.org/knowledge/knowledge-recall-path, https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/research/dolt-baseline-port-syntropy.md
 * @public
 */

// Syntropy seed bundle — all 6 knowledge-family tables shared via @cogni-dao/knowledge-base.
// Drizzle-kit walks this re-export when generating migrations for knowledge_operator.
export {
  citations,
  domains,
  knowledge,
  knowledgeContributions,
  knowledgeContributionCommits,
  sources,
} from "@cogni-dao/knowledge-base";
