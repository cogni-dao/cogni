// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@shared/db/node-workloads`
 * Purpose: Operator-local Drizzle schema for the node-deploy sequencer's durable state: what a
 *   node WANTS running (`node_workload_desired`), the immutable releases it asked for
 *   (`node_workload_releases`), and every paid create attempt made for a release
 *   (`node_workload_attempts`). task.5400 / story.5127, design hub `node-service-delivery`.
 * Scope: Table definitions only. Holds no queries and no policy; the Postgres store adapter reads
 *   and writes them and the sequencer decides.
 * Invariants:
 *   - OPERATOR_LOCAL_NOT_SHARED: operator operational Postgres, never `@cogni/db-schema` and never
 *     Doltgres. These rows are system-of-record deploy history, not AI-refined knowledge.
 *   - RELEASE_IS_IMMUTABLE: a release row is written once. A new sha is a NEW release; nothing
 *     updates `spec` or `source_sha`. The one exception is `resolved_image`: written once, only while
 *     NULL, when the sequencer resolves a pending image (story.5137).
 *   - ATTEMPT_ROW_BEFORE_CREATE: an attempt row (phase `planned`) is durable BEFORE the paid
 *     create is sent, so a crash can never leak a paid lease nobody can find.
 *   - KEY_IS_NEVER_REUSED: `cogni_key` is globally unique and embeds `(release, attempt)`; every
 *     create gets a fresh ordinal, and `(release_id, attempt)` is unique too.
 *   - DESIRED_IS_ONE_ROW_PER_WORKLOAD: pk `(node_id, env, workload)`; only operator verbs write it.
 * Side-effects: none
 * Links: adapters/server/node-deploy/postgres-store.adapter.ts, features/node-deploy/sequencer.ts,
 *   https://node-template.cognidao.org/knowledge/database-migration-contract, task.5400
 * @public
 */

import {
  bigint,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

/** Lifecycle of one create attempt. See `features/node-deploy/types.ts` for the transitions. */
export const NODE_WORKLOAD_ATTEMPT_PHASES = [
  "planned",
  "created",
  "proving",
  "proven",
  "active",
  "retiring",
  "retired",
  "closing",
  "failed",
  "lost",
] as const;

export const NODE_WORKLOAD_DESIRED_STATES = ["running", "stopped"] as const;

export const nodeWorkloadReleases = pgTable(
  "node_workload_releases",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    /** Immutable repo-spec node UUID. Not a FK: deploy history must outlive a registry purge. */
    nodeId: uuid("node_id").notNull(),
    env: text("env").notNull(),
    workload: text("workload").notNull(),
    /** Full git sha the declaration was read at; injected into apps as RELEASE_SHA. */
    sourceSha: text("source_sha").notNull(),
    /** The resolved `NodeWorkloadSpec` as declared at `source_sha`. */
    spec: jsonb("spec").notNull(),
    /**
     * The `repo@sha256:<digest>` a pending-image release (`spec.imagePending`) deploys. The ONE mutable
     * release field: written once by the sequencer (`UPDATE ... WHERE resolved_image IS NULL`) when the
     * registry has the image, never changed after. NULL for a release whose spec was digest-pinned.
     */
    resolvedImage: text("resolved_image"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("node_workload_releases_workload_idx").on(
      table.nodeId,
      table.env,
      table.workload,
      table.createdAt
    ),
  ]
);

export const nodeWorkloadDesired = pgTable(
  "node_workload_desired",
  {
    nodeId: uuid("node_id").notNull(),
    env: text("env").notNull(),
    workload: text("workload").notNull(),
    /** `running` is reconciled; `stopped` is left alone by every loop. */
    state: text("state").notNull(),
    /** The release the sequencer converges this workload to. */
    releaseId: uuid("release_id")
      .notNull()
      .references(() => nodeWorkloadReleases.id),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /**
     * Durable GAME-DAY intent: set by `POST /deploy/workloads/game-day`, consumed (and cleared) by the
     * sequencer, which closes the active app lease through the actuator WITHOUT touching `state` or
     * `release_id`. Reconcile then detects the chain-confirmed close and recovers the same release.
     */
    gameDayRequestedAt: timestamp("game_day_requested_at", {
      withTimezone: true,
    }),
    /**
     * The stop record (task.5491), written ONLY by `DELETE /deploy/workloads` through `requestStop`:
     * who first asked to stop and when, and, for a destroy of retained state, who asked, which `dseq`
     * and when. NULL while `running`; a legacy row stopped by hand also reads NULL. `recordRelease`
     * resets it to NULL when the workload runs again. Nullable and additive.
     */
    stop: jsonb("stop").$type<{
      requestedBy: string;
      at: string;
      destroy?: { dseq: string; by: string; at: string } | undefined;
    }>(),
  },
  (table) => [
    primaryKey({
      name: "node_workload_desired_pkey",
      columns: [table.nodeId, table.env, table.workload],
    }),
  ]
);

export const nodeWorkloadAttempts = pgTable(
  "node_workload_attempts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    releaseId: uuid("release_id")
      .notNull()
      .references(() => nodeWorkloadReleases.id),
    /** Per-release ordinal, starting at 1. The actuator's `compositeGeneration`. */
    attempt: integer("attempt").notNull(),
    /** `nd:<namespace>:<nodeId>:<workload>:<releaseId>:<attempt>` — the actuator idempotency key. */
    cogniKey: text("cogni_key").notNull(),
    /** Opaque provider handle (Akash dseq) once the allocation is durable. */
    externalName: text("external_name"),
    provider: text("provider"),
    /** Provider endpoints as the actuator reported them (ingress hosts, `tcp://host:port`). */
    endpoints: jsonb("endpoints").$type<readonly string[]>().notNull(),
    phase: text("phase").notNull(),
    error: text("error"),
    /** First time the active lease failed its proof while live on chain; null while healthy. */
    unhealthySince: timestamp("unhealthy_since", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** When the lease was bound (phase `created`); the proof deadline counts from here. */
    leasedAt: timestamp("leased_at", { withTimezone: true }),
    /**
     * The instant this attempt first entered phase `active` (task.5442). Write-once: the store sets it
     * only while NULL, so a later phase change never moves it. Lead time reads it; the `activated`
     * step can fall off the 100-step timeline. NULL = never activated, or activated before the column.
     */
    activatedAt: timestamp("activated_at", { withTimezone: true }),
    /**
     * The instant the sequencer first recorded its park verdict on this attempt (the release's newest
     * attempt; task.5442). Write-once like `activated_at`: the `release_parked` alert repeats every
     * 10 min and its first step falls off the 100-step timeline, this column does not move.
     */
    parkedAt: timestamp("parked_at", { withTimezone: true }),
    /** Last phase change; the retention window of a `retiring` blue counts from here. */
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /**
     * Durable step timeline (oldest first, newest 100 kept), appended by the sequencer's single emit
     * helper next to the `node_deploy_step` log line. Nullable and additive: attempts that predate it
     * read as an empty timeline. Observability, with one exception (task.5491): the `retained_destroy`
     * step is the durable audit the sequencer writes before it closes retained state, and it reads that
     * step back so the audit is never repeated.
     */
    steps:
      jsonb("steps").$type<
        readonly {
          step: string;
          outcome: string;
          reason?: string | undefined;
          dseq?: string | undefined;
          provider?: string | undefined;
          elapsedMs?: number | undefined;
          at: string;
        }[]
      >(),
    /**
     * HR 18 (task.5431): how THIS attempt reaches the env's shared substrate, `egress` (source-IP
     * admission) or `mesh` (operator companions on the env tailnet). Decided once, before the paid create,
     * by `attemptTransport`; never changed. NULL = an attempt that predates the column (egress).
     */
    transport: text("transport"),
    /**
     * Mesh lifecycle of a `mesh` attempt (task.5431): the derived substrate ports, the device name, the
     * companion digests pinned for the release (CD3), the Headscale key id (`headscaleKeyId`, a provider
     * id, never a Cogni identity) and the revoke / Secret-delete instants. NEVER holds the key value: that
     * lives only in the attempt's create-once Secret.
     */
    mesh: jsonb("mesh").$type<{
      ports: readonly number[];
      deviceName: string;
      images: { mesh: string; substrate: string };
      headscaleKeyId?: string | undefined;
      headscaleEpoch?: string | undefined;
      headscaleKeyCreatedAt?: string | undefined;
      revokedAt?: string | undefined;
      secretDeletedAt?: string | undefined;
    }>(),
    /**
     * Monotonic per-workload fencing epoch (task.5519), allocated at insert time for `exclusive: true`
     * attempts under the workload's advisory transaction lock and passed as `COGNI_EXCLUSIVE_EPOCH`.
     * NULL for `exclusive: false` workloads and attempts that predate migration 0074.
     */
    exclusiveEpoch: integer("exclusive_epoch"),
  },
  (table) => [
    unique("node_workload_attempts_cogni_key_uniq").on(table.cogniKey),
    unique("node_workload_attempts_release_attempt_uniq").on(
      table.releaseId,
      table.attempt
    ),
    index("node_workload_attempts_phase_idx").on(table.phase),
    index("node_workload_attempts_phase_updated_idx").on(
      table.phase,
      table.updatedAt
    ),
  ]
);

/**
 * The sequencer's edge-selection designation (task.5539, hub `edge-selection-read`): which attempt of the
 * serving release the sequencer named as selected, one row per `(node_id, env, workload)`. Written ONLY by
 * the sequencer through `StorePort.selectAttempt`; nothing reads it for a decision. `seq` never goes back:
 * a change sets it to `max(seq + 1, sequencer clock ms)`, so a lost row restarts above every earlier value.
 * `selected_attempt_id` is deliberately not a FK: the row must outlive an attempt row. NULL = none selected.
 */
export const nodeWorkloadSelection = pgTable(
  "node_workload_selection",
  {
    nodeId: uuid("node_id").notNull(),
    env: text("env").notNull(),
    workload: text("workload").notNull(),
    selectedAttemptId: uuid("selected_attempt_id"),
    seq: bigint("seq", { mode: "number" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "node_workload_selection_pkey",
      columns: [table.nodeId, table.env, table.workload],
    }),
  ]
);
