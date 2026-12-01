// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@scripts/db/migration-divergence`
 * Purpose: The pure decisions behind the candidate-a "database follows the flighted build" reset: is the ledger a prefix of the image journal, which mode is honored, what the wipe drops, and which open allocations block it.
 * Scope: Pure functions only; does not do IO, hold a database client or read process.env. `scripts/db/migrate.mjs` owns every effect and sibling-imports this file.
 * Invariants:
 *   - PREFIX_NEVER_RESETS: a ledger that is a prefix of the journal (including an empty one) is never divergent.
 *   - AHEAD_IS_SERVED (design v13, candidate-a only): a ledger that is the whole journal plus newer rows
 *     (another build's unmerged migration) is served as is; drizzle applies nothing there. Only a true
 *     mismatch diverges. Preview and production keep refusing a newer ledger (a rollback).
 *   - EXPLICIT_ONLY (design v12): the modes are `refuse` and `report`; any other value, including the retired `reset`, resolves to `refuse`. A reset happens only through a request (`planRequestedReset`).
 *   - REQUEST_IS_BOUND: a request resets only on candidate-a, only for the build whose SHA it names, and only within REQUEST_MAX_AGE_MS.
 *   - NO_DROP_OWNED: the wipe is one DROP per object owned by the app role. Grants and default privileges live on schema `public`, which is kept.
 *   - ONE_KNOWN_FOREIGN_OBJECT: only `public.database_recovery_probe()` (provisioned, owned by the PG user) is skipped; any other foreign owner refuses.
 * Side-effects: none
 * Links: https://cognidao.org/work/items/story.5036, scripts/db/migrate.mjs, infra/compose/runtime/postgres-init/provision.sh
 * @internal
 */

export const DIVERGENCE_MODES = ["refuse", "report"];
export const RESET_ENVIRONMENT = "candidate-a";
export const ABANDON_ALLOCATIONS_BINDING = "test-fleet";
export const OPEN_ALLOCATION_STATES = ["preparing", "allocated"];
export const WIPE_LOCK_TIMEOUT = "30s";
export const WIPE_MAX_TRIES = 3;
/** A reset request older than this is ignored (design v12 "Operator reset request"). */
export const REQUEST_MAX_AGE_MS = 60 * 60 * 1000;
export const RESET_WIPE = {
  keepSchema: "public",
  dropSchemas: ["drizzle"],
  lockTimeout: WIPE_LOCK_TIMEOUT,
  maxTries: WIPE_MAX_TRIES,
};
/** The single provisioned object a reset leaves alone (provision.sh owns it as the PG user). */
export const PRESERVED_FOREIGN_FUNCTION = "database_recovery_probe";

function refuse(code) {
  return Object.assign(new Error(code), { code });
}

/** `report` is the only non-default mode; anything else, including the retired `reset`, fails closed to `refuse`. */
export function resolveDivergenceMode(raw) {
  const mode = typeof raw === "string" ? raw.trim() : "";
  return mode === "report" ? "report" : "refuse";
}

/**
 * The explicit reset decision: the newest `candidate_reset_requests` row resets only on candidate-a, only for the
 * build it names (`target_sha` equals this image's `APP_BUILD_SHA`), and only while it is young. Returns the
 * request id to reset under, or null.
 */
export function planRequestedReset({
  row,
  buildSha,
  deployEnvironment,
  nowMs,
}) {
  if (deployEnvironment !== RESET_ENVIRONMENT || !row) return null;
  const sha = typeof buildSha === "string" ? buildSha.trim() : "";
  if (!/^[0-9a-f]{40}$/.test(sha) || String(row.targetSha) !== sha) return null;
  const at = new Date(row.requestedAt).getTime();
  if (!Number.isFinite(at) || nowMs - at > REQUEST_MAX_AGE_MS) return null;
  return { requestId: String(row.id) };
}

/**
 * Index of the first ledger row that is not the journal's migration at the same position, or null
 * when the ledger is a prefix of the journal. A ledger longer than the journal diverges at
 * `journal.length` (the extra rows are another build's migrations).
 *
 * `accepted` maps a journal `when` to the set of ledger hashes also accepted at that slot (the
 * exercised 0063 variants that differ only in comments).
 */
export function firstDivergentIndex(ledger, journal, accepted = new Map()) {
  for (let i = 0; i < ledger.length; i++) {
    const row = ledger[i];
    const entry = journal[i];
    if (!entry) return i;
    if (row.hash === entry.hash) continue;
    if (
      row.when === entry.when &&
      accepted.get(entry.when)?.has(row.hash) === true
    )
      continue;
    return i;
  }
  return null;
}

/**
 * Rows the ledger holds beyond the journal, when the ledger is AHEAD: every journal row is applied in
 * order and each extra row is newer than the journal's last one (another build's unmerged migration).
 * Returns 0 otherwise. Ahead is safe to serve: drizzle compares only the newest ledger row and the
 * journal holds no row the ledger lacks, so nothing is skipped and nothing is applied.
 */
export function ledgerAheadBy(ledger, journal, accepted = new Map()) {
  if (journal.length === 0 || ledger.length <= journal.length) return 0;
  if (
    firstDivergentIndex(ledger.slice(0, journal.length), journal, accepted) !==
    null
  )
    return 0;
  const last = journal[journal.length - 1].when;
  const extra = ledger.slice(journal.length);
  return extra.every((row) => row.when > last) ? extra.length : 0;
}

/**
 * The decision. `index` is `firstDivergentIndex`'s result.
 * prefix -> none; divergent + refuse -> throws migration_history_unknown;
 * divergent + report -> report. A reset never comes from here (EXPLICIT_ONLY).
 */
export function planDivergence({ mode, index }) {
  if (index === null) return { action: "none" };
  if (mode === "report")
    return { action: "report", firstDivergentIndex: index };
  throw refuse("migration_history_unknown");
}

/**
 * Open paid-lease receipts block a reset unless the binding names the test fleet.
 * Returns the allocations to print as abandoned, or throws migration_reset_open_allocations.
 */
export function planAllocations(open, abandonBinding) {
  if (open.length === 0) return [];
  if (abandonBinding?.trim() !== ABANDON_ALLOCATIONS_BINDING)
    throw refuse("migration_reset_open_allocations");
  return open.map((row) => ({
    walletScope: String(row.walletScope),
    cogniKey: String(row.cogniKey),
    // `akash_tx_allocations.external_name` is the provider handle (dseq); it exists for every
    // allocation that reached the provider, unlike compute_provider_outcomes.lease_id (boot outcomes only).
    externalName: row.externalName == null ? null : String(row.externalName),
  }));
}

export const quoteIdent = (name) => `"${String(name).replaceAll('"', '""')}"`;

const isPreserved = (o) =>
  o.schema === "public" &&
  o.kind === "function" &&
  o.name === PRESERVED_FOREIGN_FUNCTION &&
  (o.args ?? "") === "";

const DROP_ORDER = [
  ["view", "matview", "foreign_table", "table", "sequence"],
  ["function", "procedure", "aggregate"],
  ["type", "domain"],
];

function dropStatement(o) {
  const name = `public.${quoteIdent(o.name)}`;
  switch (o.kind) {
    case "table":
      return `DROP TABLE IF EXISTS ${name} CASCADE`;
    case "view":
      return `DROP VIEW IF EXISTS ${name} CASCADE`;
    case "matview":
      return `DROP MATERIALIZED VIEW IF EXISTS ${name} CASCADE`;
    case "foreign_table":
      return `DROP FOREIGN TABLE IF EXISTS ${name} CASCADE`;
    case "sequence":
      return `DROP SEQUENCE IF EXISTS ${name} CASCADE`;
    case "function":
      return `DROP FUNCTION IF EXISTS ${name}(${o.args ?? ""}) CASCADE`;
    case "procedure":
      return `DROP PROCEDURE IF EXISTS ${name}(${o.args ?? ""}) CASCADE`;
    case "aggregate":
      return `DROP AGGREGATE IF EXISTS ${name}(${o.args || "*"}) CASCADE`;
    case "type":
      return `DROP TYPE IF EXISTS ${name} CASCADE`;
    case "domain":
      return `DROP DOMAIN IF EXISTS ${name} CASCADE`;
    default:
      throw refuse("migration_reset_unknown_object");
  }
}

/**
 * Turn the catalog enumeration of schemas `public` and `drizzle` into the exact statements of T1.
 *
 * Every non-preserved object must be owned by `appRole` (the migrator's effective role after its
 * provisioned SET ROLE), else throws migration_reset_foreign_owner BEFORE any statement runs.
 * Objects that a drop of their owner cascades (`dependent`: owned sequences, partitions) are
 * owner-checked but not dropped by name. Schema `drizzle` goes with one DROP SCHEMA ... CASCADE;
 * schema `public` is never dropped, so its grants and default privileges stay.
 */
export function planWipe(objects, appRole) {
  const live = objects.filter((o) => !isPreserved(o));
  if (live.some((o) => o.owner !== appRole))
    throw refuse("migration_reset_foreign_owner");
  const publicDrops = live.filter(
    (o) => o.schema === "public" && o.dependent !== true
  );
  const statements = DROP_ORDER.flat().flatMap((kind) =>
    publicDrops.filter((o) => o.kind === kind).map(dropStatement)
  );
  if (live.some((o) => o.schema === "drizzle"))
    statements.push("DROP SCHEMA IF EXISTS drizzle CASCADE");
  return statements;
}

/** Lock contention and deadlocks retry; everything else is final. */
export const isRetryableWipeError = (error) =>
  error?.code === "55P03" || error?.code === "40P01";

/** Run `attempt` up to `maxTries` times, retrying only retryable errors. */
export async function withWipeRetries(
  attempt,
  {
    maxTries = WIPE_MAX_TRIES,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  } = {}
) {
  let last;
  for (let tryNo = 1; tryNo <= maxTries; tryNo++) {
    try {
      return await attempt(tryNo);
    } catch (error) {
      last = error;
      if (!isRetryableWipeError(error) || tryNo === maxTries) throw error;
      await sleep(1000 * tryNo);
    }
  }
  throw last;
}
