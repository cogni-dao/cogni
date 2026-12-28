// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/operator-doltgres-schema/seeds`
 * Purpose: Operator's own knowledge seeds — the domain registry rows and base knowledge entries that `scripts/db/seed-doltgres.mts` upserts into `knowledge_operator`.
 * Scope: Seed data only. The published `@cogni-dao/knowledge-base` seeds are not applied to the operator.
 * Invariants: Operator content differs from the published base (cogni-architect seed, extra shelves, base text); keep it here.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-data-plane
 * @public
 */

export { BASE_KNOWLEDGE_SEEDS } from "./base";
export { BASE_DOMAIN_SEEDS } from "./domains";
