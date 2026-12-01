// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@ports/attribution-store`
 * Purpose: Re-exports AttributionStore port and related types from @cogni/operator-attribution-ledger.
 * Scope: Type re-exports only. Does not contain implementations.
 * Invariants: Named exports only, no runtime coupling.
 * Side-effects: none
 * Links: packages/attribution-ledger/src/store.ts, https://node-template.cognidao.org/knowledge/attribution-epoch-ledger
 * @public
 */

export type {
  AttributionEpoch,
  AttributionPoolComponent,
  AttributionSelection,
  AttributionStatement,
  AttributionStatementSignature,
  AttributionStore,
  DistributionClaimRecord,
  DistributionLeafRecord,
  DistributionManifestRecord,
  EpochUserProjection,
  IngestionCursor,
  IngestionReceipt,
  InsertDistributionManifestParams,
  InsertPoolComponentParams,
  InsertReceiptParams,
  InsertSignatureParams,
  InsertStatementParams,
  InsertUserProjectionParams,
  UpsertSelectionParams,
} from "@cogni/operator-attribution-ledger";
