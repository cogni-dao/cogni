// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@contracts/deploy.workloads.selection.v1`
 * Purpose: Wire contract for `GET /api/v1/deploy/workloads/selection` (task.5539): an opted-in allocation reads which
 *   attempt of its workload the sequencer designated as selected. The bearer is the workload identity token, so the
 *   request has no query and no body.
 * Scope: Response and error schemas only.
 * Invariants:
 *   - TOKEN_NAMES_THE_CALLER: node, env, workload and attempt come from the verified token, never from a parameter.
 *   - SEQ_IS_A_FENCE: `seq` never decreases for a workload; a client applies an answer only when `seq` is higher than
 *     the one it holds. No row yet answers `seq: 0` with `selectedAttemptId: null`.
 *   - SELECTED_IS_DERIVED: `selected` is `selectedAttemptId === attemptId`, so no per-allocation flag is stored.
 *   - NO_STORE: the answer is never cached.
 * Side-effects: none (schemas only)
 * Links: src/app/api/v1/deploy/workloads/selection/route.ts, src/features/node-deploy/workload-identity.ts,
 *   https://cognidao.org/knowledge/edge-selection-read
 * @public
 */

import { z } from "zod";

export const DeploySelectionReadSchema = z.object({
  nodeId: z.string().uuid(),
  env: z.string(),
  workload: z.string(),
  /** The caller's own attempt id, from the token. */
  attemptId: z.string().uuid(),
  /** The sequencer's change counter for this workload (ms-clock based, never decreases). 0 = no row yet. */
  seq: z.number().int().nonnegative(),
  /** The attempt the sequencer designated, or null when none is. */
  selectedAttemptId: z.string().uuid().nullable(),
  /** `selectedAttemptId === attemptId`. */
  selected: z.boolean(),
});

/** The refusal bodies. The route sends no other error shape. */
export const DeploySelectionErrorSchema = z.object({
  error: z.enum([
    "workload_unauthorized",
    "selection_unavailable",
    "selection_not_configured",
  ]),
});

export type DeploySelectionRead = z.infer<typeof DeploySelectionReadSchema>;
export type DeploySelectionError = z.infer<typeof DeploySelectionErrorSchema>;
