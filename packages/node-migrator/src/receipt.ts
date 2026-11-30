// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni-dao/node-migrator/receipt`
 * Purpose: The two stdout lines a node migrator prints, as pure formatters: the V1 declared-vs-applied receipt and the reset line.
 * Scope: String shapes and markers only; does not do IO. The operator parses both lines (`migration-receipt.ts`, the parser twin).
 * Invariants:
 *   - RECEIPT_SHAPE_STAYS: V1 keeps `{node, declared, applied}`; `capabilities` is an optional addition, not a new marker.
 *   - NO_SECRETS: neither line carries a credential, a DSN or SQL.
 * Side-effects: none
 * Links: https://cognidao.org/work/items/story.5036, nodes/operator/app/src/shared/migrations/migration-receipt.ts
 * @public
 */

import type { OpenAllocation } from "./divergence";

export const RECEIPT_MARKER = "COGNI_MIGRATION_RECEIPT_V1";
export const RESET_MARKER = "COGNI_MIGRATION_RESET_V1";

/** What this migrator can do, advertised on the V1 receipt so a reset request is never silently ignored. */
export const MIGRATOR_CAPABILITIES = ["reset"] as const;

export interface AppliedRow {
  readonly tag: string;
  readonly hash: string;
  readonly appliedAtMs: number;
}

export function formatReceiptLine(input: {
  node: string;
  declared: readonly string[];
  applied: readonly AppliedRow[];
}): string {
  return `${RECEIPT_MARKER} ${JSON.stringify({
    node: input.node,
    declared: input.declared,
    applied: input.applied,
    capabilities: MIGRATOR_CAPABILITIES,
  })}`;
}

export function formatResetLine(input: {
  node: string;
  firstDivergentIndex: number;
  abandonedAllocations: readonly OpenAllocation[];
}): string {
  return `${RESET_MARKER} ${JSON.stringify({
    node: input.node,
    reason: "divergent",
    firstDivergentIndex: input.firstDivergentIndex,
    abandonedAllocations: input.abandonedAllocations,
  })}`;
}
