// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@shared/db/candidate-reset-requests`
 * Purpose: Operator-local Drizzle schema for an explicit candidate-a database reset request (story.5036 cohort 0b,
 *   hub `candidate-data-follows-build` v12, "Operator reset request").
 * Scope: One row per request. The reset verb writes it from the still-serving operator pod; the operator's own
 *   `migrate` init container of the target build reads the newest row before it applies anything.
 * Invariants:
 *   - EXPLICIT_ONLY: a row is the only trigger of an operator candidate reset; nothing resets on divergence alone.
 *   - BOUND_TO_A_BUILD: `target_sha` is the 40-hex build the request is for; a different build never consumes it.
 *   - CONSUMED_BY_THE_WIPE: the reset drops this table with every other operator object, so a row is used once.
 * Side-effects: none
 * Links: scripts/db/migrate.mjs, app/api/v1/deploy/databases/reset/route.ts, story.5036
 * @public
 */

import { sql } from "drizzle-orm";
import { check, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

export const candidateResetRequests = pgTable(
  "candidate_reset_requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    actor: text("actor").notNull(),
    targetSha: text("target_sha").notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      "candidate_reset_requests_target_sha_check",
      sql`${t.targetSha} ~ '^[0-9a-f]{40}$'`
    ),
  ]
);
