// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@contracts/deploy.databases.reset.v1`
 * Purpose: Wire contract for `POST /api/v1/deploy/databases/reset` — the one control that asks a node's own
 *   migrator to reset its CANDIDATE database (story.5036 slice 2, design hub `candidate-data-follows-build`
 *   "Standard control").
 * Scope: Request/response schemas and the refusal codes only. The route records intent through the one
 *   release writer; it never opens a database connection and the node's migrator does the reset.
 * Invariants:
 *   - CANDIDATE_A_ONLY: `env` is any string at the wire, but only `candidate-a` is accepted: every other value is
 *     a 422 `env_not_resettable` and changes nothing. Preview and production keep the migrator's `refuse`.
 *   - STRICT_INPUT: unknown keys, a missing `nodeId` or `env`, and a non-string value are a 400.
 *   - INTENT_ONLY: a 200 means "a NEW release of the serving sha was recorded carrying a reset request", never
 *     "the database was reset". `resetRequestId` is that release's id; the migrator resets once per id.
 *   - NEVER_ACCEPT_A_FIELD_THAT_DOES_NOTHING (CD1): 409 `reset_unsupported` when the node's migrator does not
 *     declare reset (`state.database.reset: supported` in its repo-spec at the serving sha), and for the operator
 *     node until its request row ships (design cohort 0b).
 *   - SHARED_DATABASE_GUARD: 409 `reset_blocked_test_envs` while the node holds an open test env.
 *   - ONE_RESET_PER_10_MIN: 429 `reset_rate_limited` with `retryAfterSeconds`.
 * Side-effects: none (schemas only)
 * Links: src/app/api/v1/deploy/databases/reset/route.ts, src/app/_facades/deploy/record-node-release.server.ts,
 *   features/node-deploy/node-app-env.ts, hub `candidate-data-follows-build`
 * @public
 */

import { z } from "zod";

/** The only env a database reset exists on. */
export const DATABASE_RESET_ENV = "candidate-a" as const;

/** The workload whose release carries the request: the node's `app`, the one that migrates. */
export const DATABASE_RESET_WORKLOAD = "app" as const;

export const DeployDatabaseResetInputSchema = z.strictObject({
  nodeId: z.string().min(1).describe("Node UUID or unique slug"),
  env: z.string().min(1).describe("Must be candidate-a; any other env is 422"),
  sourceSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional()
    .describe(
      "Operator node only, and required there: the refused build to reset for. Any other node refuses it (400)."
    ),
});

/** The operator answer: one request row; the target build's own migrator resets on its next init retry. */
export const OperatorDatabaseResetRecordedSchema = z.object({
  requestId: z.string().uuid(),
  nodeId: z.string().uuid(),
  env: z.literal(DATABASE_RESET_ENV),
  sourceSha: z.string(),
});

export const DeployDatabaseResetRecordedSchema = z.object({
  releaseId: z.string().uuid(),
  /** Equal to `releaseId`; the value delivered as `MIGRATION_RESET_REQUEST_ID`. */
  resetRequestId: z.string().uuid(),
  nodeId: z.string().uuid(),
  env: z.literal(DATABASE_RESET_ENV),
  workload: z.literal(DATABASE_RESET_WORKLOAD),
  sourceSha: z.string(),
  desiredState: z.literal("running"),
});

/** Stable machine names of the refusals this verb adds to the deploy gate's own (403/404/409/503). */
export const DatabaseResetRefusalSchema = z.enum([
  "env_not_resettable",
  "reset_unsupported",
  "reset_blocked_test_envs",
  "reset_rate_limited",
  "reset_target_serving",
  "reset_wrong_operator",
  "workload_not_deployed",
  "workload_not_running",
]);

export type DeployDatabaseResetInput = z.infer<
  typeof DeployDatabaseResetInputSchema
>;
export type DeployDatabaseResetRecorded = z.infer<
  typeof DeployDatabaseResetRecordedSchema
>;
