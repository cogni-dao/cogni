// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@shared/db/schema`
 * Purpose: Barrel re-export of all database schema — the shared @cogni/db-schema package plus the operator-local tables.
 * Scope: Re-exports only. Does not define any tables - shared definitions live in packages/db-schema,
 *   operator-local ones in sibling files here.
 * Invariants: This file must not define any tables - only re-export from the package.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/package-isolation-rules
 * @public
 */

export * from "@cogni/db-schema/ai";
export * from "@cogni/db-schema/ai-threads";
export * from "@cogni/db-schema/attribution";
// Domain slices
export * from "@cogni/db-schema/auth";
export * from "@cogni/db-schema/billing";
export * from "@cogni/db-schema/compute";
export * from "@cogni/db-schema/identity";
export * from "@cogni/db-schema/profile";
// Core FK targets (users, billingAccounts)
export * from "@cogni/db-schema/refs";
export * from "@cogni/db-schema/scheduling";
export * from "./akash-tx-allocations";
export * from "./candidate-reset-requests";
export * from "./compute-cost-intervals";
export * from "./metric-observations";
export * from "./node-migration-reports";
export * from "./node-workloads";
export * from "./nodes";
export * from "./work-item-sessions";
