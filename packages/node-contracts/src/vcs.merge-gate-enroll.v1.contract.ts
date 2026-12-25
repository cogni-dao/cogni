// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/node-contracts/vcs.merge-gate-enroll.v1`
 * Purpose: Zod contract for the one-time merge-gate service-enrollment bootstrap endpoint.
 * Scope: Input and output schemas only. Does not perform network calls, signing, or enrollment IO.
 * Invariants:
 *   - CONTRACTS_ARE_TRUTH: wire shape owned by this contract.
 *   - ZERO_SHARED_SECRET: enrollment uses an EdDSA service assertion (`sub: "merge-gate"`,
 *     `scope: "work_item:read"`) against the target node's public service-enrollments endpoint.
 * Side-effects: none
 * Links: nodes/operator/app/src/app/api/v1/nodes/[id]/merge-gate/enroll/route.ts
 * @public
 */

import { z } from "zod";

export const mergeGateEnrollOperation = {
  input: z.object({}).strict().default({}),
  output: z.object({
    nodeId: z.string().min(1),
    slug: z.string().min(1),
    targetOrigin: z.string().url().nullable(),
    service: z.literal("merge-gate"),
    scope: z.literal("work_item:read"),
    enrollmentStatus: z.enum(["pending", "granted", "in_process"]),
    nextAction: z.string().min(1),
  }),
} as const;

export type MergeGateEnrollInput = z.infer<
  typeof mergeGateEnrollOperation.input
>;
export type MergeGateEnrollOutput = z.infer<
  typeof mergeGateEnrollOperation.output
>;
