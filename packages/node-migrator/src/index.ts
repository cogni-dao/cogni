// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni-dao/node-migrator`
 * Purpose: Public surface of the published node Postgres migrator.
 * Scope: Re-exports only; does not hold logic.
 * Invariants: Pure decisions (`divergence`) and line formats (`receipt`) stay importable on their own.
 * Side-effects: none
 * Links: https://cognidao.org/work/items/story.5036
 * @public
 */

export * from "./divergence";
export * from "./receipt";
export {
  ACCEPTED_HASHES_PATH,
  diagnosticCode,
  type RunMigrationsOptions,
  type RunMigrationsResult,
  runMigrations,
} from "./run";
