// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni-dao/node-migrator/run`
 * Purpose: The node Postgres migrator. Under one advisory lock it checks the ledger against the image journal, applies the configured divergence mode (refuse, report, or the candidate-a reset), runs drizzle `migrate()`, and prints the V1 receipt.
 * Scope: Per-node Postgres only. Does not migrate Doltgres, run drizzle-kit, seed data or touch Temporal schedules. Does not read process.env or call process.exit unless asked (`exitOnSessionLoss`).
 * Invariants:
 *   - ONE_SESSION_OWNS_THE_LOCK: one connection holds the advisory lock; losing it exits before any queued work reconnects.
 *   - REFUSE_IS_DEFAULT: a non-prefix ledger fails `migration_history_unknown` unless the mode is `report`, or `reset` on candidate-a.
 *   - RESET_IS_TWO_TRANSACTIONS: T1 wipes the app-owned objects (and schema drizzle); T2 is the normal `migrate()`. A crash between them leaves an empty ledger, which the next start migrates from zero.
 *   - ALLOCATION_GUARD_IS_OPTIONAL: a node with no `akash_tx_allocations` table has nothing to guard.
 *   - DIAGNOSTICS_CARRY_ONLY_A_CODE: driver errors can carry SQL and parameters, so a failure prints a code, never its message.
 * Side-effects: IO (Postgres connect, advisory lock, catalog reads, DROPs in reset, migrate, ledger read, stdout)
 * Links: https://cognidao.org/work/items/story.5036, https://cognidao.org/knowledge/candidate-data-follows-build, ./divergence.ts
 * @public
 */

// biome-ignore-all lint/suspicious/noConsole: container migrator; stdout and stderr are its only log surface (callers may inject sinks)

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

import {
  firstDivergentIndex,
  type LedgerRow,
  OPEN_ALLOCATION_STATES,
  type OpenAllocation,
  parseAcceptedHashes,
  planAllocations,
  planDivergence,
  planWipe,
  refuse,
  resolveDivergenceMode,
  type WipeObject,
  withWipeRetries,
} from "./divergence";
import { formatReceiptLine, formatResetLine } from "./receipt";

type Sql = postgres.Sql;
type Tx = postgres.TransactionSql;

/** Where a node keeps accepted earlier hashes, relative to its migrations folder. */
export const ACCEPTED_HASHES_PATH = join("meta", "accepted-hashes.json");

export interface RunMigrationsOptions {
  readonly databaseUrl: string;
  readonly migrationsFolder: string;
  readonly nodeName: string;
  /** The process environment, passed in: `MIGRATION_DIVERGENCE`, `DEPLOY_ENVIRONMENT`, `MIGRATION_RESET_ABANDON_ALLOCATIONS`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Stdout and stderr sinks. Default: console. */
  readonly log?: (line: string) => void;
  readonly error?: (line: string) => void;
  /** Default true: a lost lock session exits the process (synchronously, before postgres.js reconnects queued work). */
  readonly exitOnSessionLoss?: boolean;
}

export interface RunMigrationsResult {
  readonly reset: boolean;
  readonly durationMs: number;
}

/** The short, safe code a failure may print. Never a message, SQL or parameter. */
export function diagnosticCode(error: unknown): string {
  // Only known Drizzle wrappers may expose a native cause. Never traverse an
  // arbitrary object graph or read SQL/message/detail from either error.
  let cause: unknown = error;
  for (let depth = 0; depth < 3 && cause instanceof DrizzleQueryError; depth++)
    cause = cause.cause;
  if (
    cause instanceof postgres.PostgresError &&
    typeof cause.code === "string" &&
    /^[0-9A-Z]{5}$/.test(cause.code)
  )
    return cause.code;
  const code = (error as { code?: unknown } | null | undefined)?.code;
  // Our explicit refusals and direct connection codes keep their existing names.
  return typeof code === "string" && /^[a-zA-Z0-9_]{1,64}$/.test(code)
    ? code
    : "migration_failed";
}

/** Journal tags this image DECLARES, in journal order, with their `when` for the ledger join. */
function readJournal(folder: string): { tag: string; when: number }[] {
  const journal = JSON.parse(
    readFileSync(join(folder, "meta", "_journal.json"), "utf8")
  ) as { entries?: { tag: unknown; when: unknown }[] };
  return (journal.entries ?? []).map((entry) => ({
    tag: String(entry.tag),
    when: Number(entry.when),
  }));
}

function readAccepted(
  folder: string,
  journalWhens: readonly number[]
): Map<number, Set<string>> {
  const path = join(folder, ACCEPTED_HASHES_PATH);
  if (!existsSync(path)) return new Map();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw refuse("migration_accepted_hashes_invalid");
  }
  return parseAcceptedHashes(raw, journalWhens);
}

async function readLedger(client: Sql): Promise<LedgerRow[]> {
  const relation = await client`
    SELECT c.relkind FROM pg_catalog.pg_class c
    WHERE c.oid = pg_catalog.to_regclass('drizzle.__drizzle_migrations')`;
  if (relation.length === 0) return [];
  if (relation[0]?.relkind !== "r") throw refuse("migration_ledger_not_table");
  const rows = await client`
    SELECT hash, created_at FROM drizzle.__drizzle_migrations
    ORDER BY created_at ASC, id ASC`;
  return rows.map((row) => ({
    hash: String(row.hash),
    when: Number(row.created_at),
  }));
}

async function detectDivergence(
  client: Sql,
  folder: string
): Promise<number | null> {
  const journal = readMigrationFiles({ migrationsFolder: folder }).map((m) => ({
    hash: m.hash,
    when: m.folderMillis,
  }));
  return firstDivergentIndex(
    await readLedger(client),
    journal,
    readAccepted(
      folder,
      journal.map((entry) => entry.when)
    )
  );
}

/**
 * Open paid-lease receipts, read INSIDE a T1 attempt after the table is locked ACCESS EXCLUSIVE:
 * a writer mid-transaction finishes first and a new one waits for commit, so no allocation opens
 * between this read and the wipe. A node without the table has none. Fail closed: a table that
 * exists but cannot be read refuses.
 */
async function readOpenAllocations(tx: Tx): Promise<OpenAllocation[]> {
  const [present] = await tx`
    SELECT pg_catalog.to_regclass('public.akash_tx_allocations') IS NOT NULL AS present`;
  if (!present?.present) return [];
  await tx.unsafe(
    "LOCK TABLE public.akash_tx_allocations IN ACCESS EXCLUSIVE MODE"
  );
  const rows = await tx`
    SELECT wallet_scope AS "walletScope", cogni_key AS "cogniKey", external_name AS "externalName"
    FROM public.akash_tx_allocations
    WHERE state IN ${tx(OPEN_ALLOCATION_STATES)}
    ORDER BY created_at ASC, cogni_key ASC`;
  return rows as unknown as OpenAllocation[];
}

/** Catalog enumeration of schemas public + drizzle: every object plus its owner. */
async function readWipeObjects(tx: Tx): Promise<WipeObject[]> {
  const rows = await tx`
    SELECT n.nspname AS schema,
      CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'matview'
        WHEN 'f' THEN 'foreign_table' WHEN 'S' THEN 'sequence' ELSE 'table' END AS kind,
      c.relname AS name, '' AS args,
      pg_catalog.pg_get_userbyid(c.relowner) AS owner,
      (c.relispartition OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid
          AND d.deptype IN ('a', 'i'))) AS dependent
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'drizzle') AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
    UNION ALL
    SELECT n.nspname,
      CASE p.prokind WHEN 'p' THEN 'procedure' WHEN 'a' THEN 'aggregate' ELSE 'function' END,
      p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid),
      pg_catalog.pg_get_userbyid(p.proowner), false
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname IN ('public', 'drizzle')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
    UNION ALL
    SELECT n.nspname, CASE t.typtype WHEN 'd' THEN 'domain' ELSE 'type' END,
      t.typname, '', pg_catalog.pg_get_userbyid(t.typowner), false
    FROM pg_catalog.pg_type t
    JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname IN ('public', 'drizzle')
      AND (t.typtype IN ('e', 'd', 'r') OR (t.typtype = 'c' AND EXISTS (
        SELECT 1 FROM pg_catalog.pg_class k WHERE k.oid = t.typrelid AND k.relkind = 'c')))
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
    UNION ALL
    SELECT 'drizzle', 'schema', 'drizzle', '', pg_catalog.pg_get_userbyid(nspowner), false
    FROM pg_catalog.pg_namespace WHERE nspname = 'drizzle'`;
  return rows as unknown as WipeObject[];
}

/**
 * T1. One transaction under the advisory lock: lock_timeout 30s, at most 3 tries. Plans the drops
 * (a foreign owner refuses before any lock or DROP), locks and reads the open allocations
 * (refusing unless the test-fleet binding is set), then drops each app-owned object by name
 * (never DROP OWNED BY: that would erase grants and default privileges) and schema drizzle;
 * schema public stays. Returns the abandoned allocations of the committed attempt.
 */
async function wipeOwnedObjects(
  client: Sql,
  wipe: { lockTimeout: string; maxTries: number },
  abandonBinding: string | undefined
): Promise<OpenAllocation[]> {
  return await withWipeRetries(
    () =>
      client.begin(async (tx) => {
        await tx`SELECT pg_catalog.set_config('lock_timeout', ${wipe.lockTimeout}, true)`;
        const [row] = await tx`SELECT current_user AS role`;
        const statements = planWipe(
          await readWipeObjects(tx),
          String(row?.role)
        );
        const abandoned = planAllocations(
          await readOpenAllocations(tx),
          abandonBinding
        );
        for (const statement of statements) await tx.unsafe(statement);
        return abandoned;
      }) as Promise<OpenAllocation[]>,
    { maxTries: wipe.maxTries }
  );
}

/**
 * Print the declared-vs-applied receipt for the database this process just migrated.
 *
 * Reads drizzle's OWN ledger with the node's OWN DSN. Best-effort by construction: a receipt is
 * deployment METADATA, and failing to describe a successful migration must never turn it into a
 * failed one.
 */
async function reportReceipt(
  client: Sql,
  folder: string,
  node: string,
  log: (line: string) => void,
  error: (line: string) => void
): Promise<void> {
  try {
    const declared = readJournal(folder);
    const byWhen = new Map(declared.map((e) => [e.when, e.tag]));
    const rows = await client`
      SELECT hash, created_at
        FROM drizzle.__drizzle_migrations
       ORDER BY created_at ASC`;
    const applied = rows.map((row) => {
      const appliedAtMs = Number(row.created_at);
      return {
        tag: byWhen.get(appliedAtMs) ?? `unknown:${appliedAtMs}`,
        hash: String(row.hash),
        appliedAtMs,
      };
    });
    log(
      formatReceiptLine({ node, declared: declared.map((e) => e.tag), applied })
    );
  } catch (err) {
    // Never fatal, and deliberately loud: a missing receipt means the schema readout will say
    // "never reported" rather than silently implying success.
    error(
      `WARN(${node}): migration receipt not emitted: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

// Postgres advisory lock: single-writer guard so concurrent initContainers (replicas > 1, HPA
// scale-out, rolling-update overlap) don't race the same migration. Blocking acquire: a peer waits,
// then drizzle's journal makes the inner migrate() a no-op when the schema is already current.
// Same key as the per-fork migrators it replaces, so mixed-version peers still serialize.
const LOCK_KEY = "74145755719937"; // 0x436f676e6901, passed as text and cast to bigint server-side

/**
 * Run a node's migrations. Resolves on success; throws an Error whose `code` is a safe diagnostic
 * on any failure (callers print `diagnosticCode(err)`, never `err.message`).
 */
export async function runMigrations(
  options: RunMigrationsOptions
): Promise<RunMigrationsResult> {
  const { databaseUrl, migrationsFolder, nodeName } = options;
  const env = options.env ?? {};
  const log = options.log ?? ((line: string) => console.log(line));
  const error = options.error ?? ((line: string) => console.error(line));
  const mode = resolveDivergenceMode(
    env.MIGRATION_DIVERGENCE,
    env.DEPLOY_ENVIRONMENT?.trim()
  );
  const deployEnvironment = env.DEPLOY_ENVIRONMENT?.trim() || "unknown";
  const t0 = Date.now();

  let sql: Sql | undefined;
  let protectedSession = true;
  let locked = false;
  let reset = false;
  try {
    sql = postgres(databaseUrl, {
      max: 1,
      onnotice: (n) => log(String(n.message)),
      onclose() {
        if (!protectedSession || options.exitOnSessionLoss === false) return;
        // postgres.js 3.4.7 invokes this SYNCHRONOUSLY before reconnecting
        // queued work. Async end/rejection/exitCode would allow that branch.
        try {
          process.stderr.write("FATAL: migration_session_lost\n");
        } finally {
          process.exit(1);
        }
      },
    });
    await sql`SELECT pg_catalog.pg_advisory_lock(${LOCK_KEY}::bigint)`;
    locked = true;
    try {
      const index = await detectDivergence(sql, migrationsFolder);
      if (index !== null && mode === "refuse") {
        error(
          `ERROR(${nodeName}): migration_history_unknown mode=refuse env=${deployEnvironment} firstDivergentIndex=${index}`
        );
      }
      const plan = planDivergence({ mode, index });
      if (plan.action === "report") {
        error(
          `WARN(${nodeName}): migration_history_unknown mode=report env=${deployEnvironment} firstDivergentIndex=${plan.firstDivergentIndex}`
        );
      } else if (plan.action === "reset") {
        const abandoned = await wipeOwnedObjects(
          sql,
          plan.wipe,
          env.MIGRATION_RESET_ABANDON_ALLOCATIONS
        );
        // Printed once, right after the wipe commits, so a reset is evidenced even if T2 fails.
        log(
          formatResetLine({
            node: nodeName,
            firstDivergentIndex: plan.firstDivergentIndex,
            abandonedAllocations: abandoned,
          })
        );
        reset = true;
      }
      // T2: the normal migrate (its own transaction). On an empty ledger it applies from zero.
      await migrate(drizzle(sql), { migrationsFolder });
      // Report what landed. Inside the lock, on the same session that proved it.
      await reportReceipt(sql, migrationsFolder, nodeName, log, error);
    } finally {
      const [released] = await sql`
        SELECT pg_catalog.pg_advisory_unlock(${LOCK_KEY}::bigint) AS released`;
      if (released?.released === true) locked = false;
    }
    if (locked) throw refuse("migration_unlock_failed");
  } finally {
    // Never disarm a possibly still-owned lock. No SQL follows planned shutdown.
    if (locked && options.exitOnSessionLoss !== false) process.exit(1);
    protectedSession = false;
    if (sql) await sql.end({ timeout: 5 });
  }
  const durationMs = Date.now() - t0;
  log(`✅ ${nodeName} migrations applied in ${durationMs}ms`);
  return { reset, durationMs };
}
