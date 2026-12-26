// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@adapters/server/db/doltgres/client`
 * Purpose: Lazy operator-Doltgres `Sql` singleton + adapter wiring for the work_items API.
 * Evaluation: the released work-items parser accepts any safe HTTPS source without host configuration.
 * Scope: Builds the injected Dolt content adapter; does not construct PostgreSQL coordination sessions.
 * Invariants: One writer; reader width two and generation budget four; lazy construction.
 *   CITE_READS_OFF_THE_WRITER (task.0086): cited atoms resolve on a separate lazy width-one pool.
 *   GATE_FACTS_ARE_INJECTED (task.0122): the status gates read a PR's head and merge state through the caller's `prFacts` port, and an
 *   inbox's head and merge state locally on the lock-free read pool (never the writer, whose width is one and whose lock the gate already holds).
 *   MOVES_BASELINE_IS_INJECTED (story.0033): the metric baseline port comes from the caller (the container binds it
 *   to the goal-metric service); this module never imports the metrics package.
 *   Missing DOLTGRES_URL throws DoltgresNotConfiguredError.
 *   OPERATOR_KEEPS_THE_5000_FLOOR: operator's store holds its imported pre-API
 *   markdown corpus below 5000, so its allocator must clear it. Nodes booting an
 *   empty store take the package default and start at 1.
 * Side-effects: IO (database connection on first access).
 * Links: https://node-template.cognidao.org/knowledge/work-items-port-contract, https://cognidao.org/knowledge/prove-node-agent-api
 * @internal
 */

import { buildDoltgresClient } from "@cogni/operator-knowledge-store/adapters/doltgres";
import {
  createDoltgresEntryResolver,
  createDoltgresInboxStates,
} from "@cogni/shared-knowledge-store/adapters/doltgres";
import type { MetricBaselinePort, PrFactsPort } from "@cogni/work-items";
import {
  createDoltgresWorkItemStore,
  type DoltgresWorkItemAdapter,
  OPERATOR_ID_FLOOR,
} from "@cogni/work-items/adapters/doltgres";
import type { Sql } from "postgres";

import { serverEnv } from "@/shared/env";
import type { Logger } from "@/shared/observability";

type InboxStates = ReturnType<typeof createDoltgresInboxStates>;

/** bug.5649: the gate answers a failed inbox read with 503 and drops its cause; log the cause here, then rethrow. */
function logInboxReadFailures(
  inboxes: InboxStates,
  logger?: Logger
): InboxStates {
  return {
    async stateOf(contributionId, signal) {
      try {
        return await inboxes.stateOf(contributionId, signal);
      } catch (err) {
        logger?.warn(
          { event: "work_items.inbox_read_failed", contributionId, err },
          "work_items inbox read failed"
        );
        throw err;
      }
    },
  };
}

export class DoltgresNotConfiguredError extends Error {
  constructor() {
    super(
      "Doltgres is not configured for this runtime. Set DOLTGRES_URL to enable the operator work-items API."
    );
    this.name = "DoltgresNotConfiguredError";
  }
}

let _sql: Sql | null = null;
let _readSql: Sql | null = null;
let _citesSql: Sql | null = null;
let _adapter: DoltgresWorkItemAdapter | null = null;

function createSql(): Sql {
  const env = serverEnv();
  if (!env.DOLTGRES_URL) {
    throw new DoltgresNotConfiguredError();
  }
  return buildDoltgresClient({
    connectionString: env.DOLTGRES_URL,
    applicationName: `cogni_work_items_${env.SERVICE_NAME ?? "app"}`,
    // SERIALIZED_WORK_ITEM_POOL: the shared adapter admits one operation at a
    // time behind its own FIFO queue and a cross-process advisory lock, so a
    // pool wider than 1 only adds connections that contend for that lock. This
    // also matches node-template's wiring, which is the reference.
    max: 1,
  });
}

export function getDoltgresSql(): Sql {
  if (!_sql) _sql = createSql();
  return _sql;
}

/**
 * READ_LANE_IS_NOT_THE_WRITE_LANE (https://node-template.cognidao.org/knowledge/work-items-port-contract § Concurrency Model).
 * A separate pool for the QUERY port. The write client is deliberately `max: 1`
 * because `dolt_checkout` is session state; routing reads through it made read
 * concurrency structurally 1, so the dashboard's concurrent `list` calls
 * serialized — measured here at avg 3705 ms / max 12339 ms per request, of
 * which `operation.queue` alone was avg 2660 ms against a 677 ms query.
 *
 * This pool never calls `dolt_checkout` and never takes the advisory lock, so
 * every read sees committed `main` and concurrency equals the pool width.
 * Operator is the node that actually needs it: it carries the fleet's work-item
 * traffic and serves the `/work` dashboard.
 */
function createReadSql(): Sql {
  const env = serverEnv();
  if (!env.DOLTGRES_URL) {
    throw new DoltgresNotConfiguredError();
  }
  return buildDoltgresClient({
    connectionString: env.DOLTGRES_URL,
    applicationName: `cogni_work_items_read_${env.SERVICE_NAME ?? "app"}`,
    max: 2,
  });
}

function getDoltgresReadSql(): Sql {
  if (!_readSql) _readSql = createReadSql();
  return _readSql;
}

/**
 * CITE_READS_OFF_THE_WRITER (task.0086): the entry resolver pins a patch's cites with `AS OF`
 * reads and never checks out a branch, so it runs on its own pool and never waits on the writer
 * lock a patch holds. Width one: a patch carries at most eight cites, resolved in a few reads.
 * Lazy: the client is built on the first cited patch, so a patch without cites costs no connection.
 */
function getDoltgresCitesSql(): Sql {
  if (!_citesSql) {
    const env = serverEnv();
    if (!env.DOLTGRES_URL) {
      throw new DoltgresNotConfiguredError();
    }
    _citesSql = buildDoltgresClient({
      connectionString: env.DOLTGRES_URL,
      applicationName: `cogni_work_items_cites_${env.SERVICE_NAME ?? "app"}`,
      max: 1,
    });
  }
  return _citesSql;
}

// NODE_IDENTITY_IS_THE_APP'S, NOT THIS MODULE'S. Work items are node-sovereign:
// this adapter only ever touches the emitting node's own `knowledge_<slug>`
// store, and no node serves another node's items. So this module must not
// resolve a node id — the caller passes the app logger, which already carries
// the emitter identity (`svcNode`, from `makeLogger({ nodeId })` in
// bootstrap/container.ts), and `component` is child-bound here so the fleet's
// existing `component="doltgres-work-items"` queries keep working. That is also
// exactly how node-template wires it.
//
// An earlier version of this file minted its own logger and called `getNodeId()`
// to stamp each line. It produced attributable lines, but by the wrong
// mechanism: it duplicated node-identity resolution inside a data-access module
// — the shape left over from when the operator brokered work items for the
// fleet — and it re-bound the mutable `nodeId` field that
// `observability/server/logger.ts` warns about, the one call sites override to a
// TARGET node and which then leaks an operator line into that node's per-node
// log view.
export function getDoltgresWorkItemsAdapter(
  logger?: Logger,
  deps: {
    readonly metricBaseline?: MetricBaselinePort;
    /** PR head and merge state for the status gates (task.0122). Without it the gated moves answer 503. */
    readonly prFacts?: PrFactsPort;
    /** `owner/repo` pin of the repositories whose PRs are code deliverables. Unset: a PR of any github.com repository is. */
    readonly prRepos?: readonly string[];
    /** This hub's own origin: a story validation must name it. Unset, a story validation is refused (fail closed). */
    readonly hubOrigin?: string;
  } = {}
): DoltgresWorkItemAdapter {
  if (!_adapter)
    _adapter = createDoltgresWorkItemStore(getDoltgresSql(), {
      idFloor: OPERATOR_ID_FLOOR,
      writerLockProtocol: "database",
      readConnectionBudget: 4,
      readClient: getDoltgresReadSql(),
      recreateReadClient: createReadSql,
      // Conditional spread, not `logger?.child(...)`: `exactOptionalPropertyTypes`
      // rejects an explicit `undefined` for an optional property.
      ...(logger
        ? { logger: logger.child({ component: "doltgres-work-items" }) }
        : {}),
      // RECONNECT_AFTER_DESTROYED_CONNECTION: a query that hits the deadline
      // destroys its reserved connection. Without a way to rebuild the client
      // the adapter stays latched on a dead pool — the 2026-10-03 poly incident
      // (bug.5358). The factory is the same one the singleton was built from.
      recreateClient: createSql,
      // task.0086: pins a patch's cites to commits with lock-free reads, never on the writer connection.
      entryResolver: createDoltgresEntryResolver({
        unsafe: (query) => getDoltgresCitesSql().unsafe(query),
      }),
      // story.0033: a `moves` entry pins the metric's latest good observation as its baseline.
      // Absent ⇒ a non-empty `moves` write is refused (`MovesUnsupportedError`), nothing written.
      metricBaseline: deps.metricBaseline ?? null,
      prFacts: deps.prFacts ?? null,
      // task.0122 gate facts, bug.5649: the inbox read rides the cites pool, never the read pool. The adapter retires and
      // replaces its read pool after a read error, but this closure kept the first pool, so every inbox read after the first
      // retirement hit an ended pool and each design-path move answered 503 gate_facts_unavailable.
      inboxes: logInboxReadFailures(
        createDoltgresInboxStates({
          unsafe: (query) => getDoltgresCitesSql().unsafe(query),
        }),
        logger
      ),
      ...(deps.prRepos?.length ? { prRepos: deps.prRepos } : {}),
      ...(deps.hubOrigin ? { hubOrigin: deps.hubOrigin } : {}),
    });
  return _adapter;
}
