// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/substrate-health/db-health-kpis`
 * Purpose: The operator's node-local goal-metric calculator for shared-substrate database health (task.5559):
 *   `substrate.db-health@1` reads the Doltgres container cAdvisor series and Postgres exporter series every
 *   substrate VM pushes to Grafana Cloud Mimir, and reports the worst host of one env. It makes Doltgres memory
 *   runaways (2026-12-28/29: 1,324 -> 8,661 MiB RSS, 66 operator 5xx), OOM kills, Postgres connection saturation,
 *   and Postgres downtime visible as failing goal readings instead of hiding behind green host/lane checks.
 *   Registered through `@cogni-dao/metrics` `createGoalMetrics({ nodeCalculators })`.
 * Scope: Pure query building, aggregation and the calculator object. The only IO is the injected
 *   `queryInstant` of `MetricsQueryPort` (the existing Mimir adapter), called through `ctx.read`.
 * Invariants:
 *   - ENV_AND_OUTPUT_FROM_ENUM: the PromQL `env` label comes only from a strict `^[a-z0-9-]{1,40}$` param and the
 *     metric name only from the output enum. No free text reaches a query.
 *   - WORST_HOST_WINS: a reading is the worst host/instance of the env (max Doltgres memory share, max OOM events,
 *     max Postgres connection %, min Postgres up), never a mean that hides one starved host. Per-host values go to
 *     the evidence refs.
 *   - ABSENCE_IS_FAILING: no series for the env is an incomplete sample, which the package assesses as failing.
 *     It is never 0 and never a pass.
 *   - SOURCE_ERROR_IS_UNAVAILABLE: a Mimir failure or a missing reader is an incomplete sample
 *     (`source_failed`, or `calculator_unavailable` plus `dbhealth:source_unconfigured`), never a fake 0.
 *   - ROUND_TOWARD_BREACH: "lower is better" values round up and "higher is better" values round down (3 decimals
 *     for `%`/`up`, integer ceil for `events`), so rounding never turns a breach into a pass.
 *   - IDS_USE_DASHES: the calculator id matches `MetricSpecSchema.calculatorId` (no underscores).
 * Side-effects: none (the calculator calls the injected reader)
 * Links: features/substrate-health/substrate-kpis.ts, bootstrap/capabilities/goal-metrics.ts, task.5559
 * @public
 */

import type {
  MetricCalculator,
  MetricSample,
} from "@cogni-dao/metrics/contracts";
import { z } from "zod";
import type { PrometheusInstantResult } from "@/ports";
import type { SubstrateCalculatorOptions } from "./substrate-kpis";

export const DB_HEALTH_ID = "substrate.db-health@1";

/** Evidence lists at most this many hosts. */
const MAX_EVIDENCE = 20;
/** Most series one query may return before the read counts as truncated. */
const MAX_SERIES = 200;
/** Window for Doltgres OOM event counter increases. */
const OOM_WINDOW = "1h";

export const DB_HEALTH_OUTPUTS = [
  "doltgres_memory_share",
  "doltgres_oom_events",
  "postgres_connections_pct",
  "postgres_up",
] as const;
export type DbHealthOutput = (typeof DB_HEALTH_OUTPUTS)[number];

const paramsSchema = z.strictObject({
  env: z.string().regex(/^[a-z0-9-]{1,40}$/),
  output: z.enum(DB_HEALTH_OUTPUTS),
});

interface DbHealthOutputSpec {
  readonly unit: string;
  /** The worst host: `high` means the largest value is worst, `low` means the smallest is. */
  readonly worst: "high" | "low";
  /** Primary Prometheus series the query reads, named in missing-series evidence. */
  readonly series: string;
  readonly query: (env: string) => string;
  /** Scale/round a raw host value toward breach. */
  readonly finish: (raw: number) => number;
}

// Round away float noise at 1e-6 first, so 30.000000000000004 does not become 30.001.
const ceil3 = (x: number) => Math.ceil(Math.round(x * 1e6) / 1e3) / 1e3;
const floor3 = (x: number) => Math.floor(Math.round(x * 1e6) / 1e3) / 1e3;
const ceilInt = (x: number) => Math.ceil(Math.round(x * 1e6) / 1e6);

/** Per-output query and arithmetic. Inputs are the validated env and the output enum only. */
export const DB_HEALTH_OUTPUT_SPECS: Readonly<
  Record<DbHealthOutput, DbHealthOutputSpec>
> = {
  // Separate sums by instance before adding so a missing or relabelled swap series cannot silently drop RSS.
  doltgres_memory_share: {
    unit: "%",
    worst: "high",
    series: "container_memory_rss",
    query: (env) =>
      `100 * (sum by (instance) (container_memory_rss{env="${env}",service="doltgres"}) + sum by (instance) (container_memory_swap{env="${env}",service="doltgres"})) / sum by (instance) (node_memory_MemTotal_bytes{env="${env}"})`,
    finish: ceil3,
  },
  // `increase(...[1h])` handles counter resets on container recreate.
  doltgres_oom_events: {
    unit: "events",
    worst: "high",
    series: "container_oom_events_total",
    query: (env) =>
      `sum by (instance) (increase(container_oom_events_total{env="${env}",service="doltgres"}[${OOM_WINDOW}]))`,
    finish: ceilInt,
  },
  postgres_connections_pct: {
    unit: "%",
    worst: "high",
    series: "pg_stat_database_numbackends",
    query: (env) =>
      `100 * sum by (instance) (pg_stat_database_numbackends{env="${env}"}) / max by (instance) (pg_settings_max_connections{env="${env}"})`,
    finish: ceil3,
  },
  postgres_up: {
    unit: "up",
    worst: "low",
    series: "pg_up",
    query: (env) => `min by (instance) (pg_up{env="${env}"})`,
    finish: floor3,
  },
};

const unknownSample = (
  unit: string,
  reason: NonNullable<MetricSample["reason"]>,
  asOf: string,
  evidenceRefs: string[]
): MetricSample => ({
  value: 0,
  unit,
  complete: false,
  reason,
  sourceWatermarks: [{ source: "prometheus", asOf }],
  evidenceRefs,
});

export function createDbHealthCalculators({
  prometheus,
}: SubstrateCalculatorOptions): MetricCalculator[] {
  const dbHealth: MetricCalculator = {
    id: DB_HEALTH_ID,
    unit: "%",
    unitFor: (params) =>
      DB_HEALTH_OUTPUT_SPECS[paramsSchema.parse(params).output].unit,
    display: "progress",
    paramsSchema,
    budget: {
      timeoutMs: 15_000,
      maxSourceCalls: 1,
      maxRows: MAX_SERIES,
      maxResponseBytes: 1_048_576,
    },
    async compute(params, ctx) {
      const p = paramsSchema.parse(params);
      const spec = DB_HEALTH_OUTPUT_SPECS[p.output];
      const head = `dbhealth:env=${p.env},output=${p.output}`;
      const endMs = new Date(ctx.window.end).getTime();
      const asOf = new Date(endMs).toISOString();
      if (!prometheus)
        return unknownSample(spec.unit, "calculator_unavailable", asOf, [
          head,
          "dbhealth:source_unconfigured",
        ]);

      let result: PrometheusInstantResult;
      try {
        result = await ctx.read((signal) => {
          signal.throwIfAborted();
          return prometheus.queryInstant({
            query: spec.query(p.env),
            time: new Date(endMs),
            signal,
          });
        });
      } catch {
        return unknownSample(spec.unit, "source_failed", asOf, [head]);
      }

      if (result.result.length > MAX_SERIES)
        return unknownSample(spec.unit, "incomplete_or_invalid_source", asOf, [
          head,
          `dbhealth:series>${MAX_SERIES}`,
        ]);
      // ABSENCE_IS_FAILING: nothing reported for this env means the fleet is blind here, not healthy.
      if (result.result.length === 0)
        return unknownSample(spec.unit, "incomplete_or_invalid_source", asOf, [
          head,
          "dbhealth:series_missing",
          `dbhealth:series=${spec.series}`,
        ]);

      const hosts = result.result.map((s) => ({
        host: s.metric.instance || "unknown",
        value: Number(s.value[1]),
      }));
      if (hosts.some((h) => !Number.isFinite(h.value)))
        return unknownSample(spec.unit, "incomplete_or_invalid_source", asOf, [
          head,
          "dbhealth:non_finite_value",
        ]);

      // WORST_HOST_WINS: sort worst first; ties break on host name for stable evidence.
      const sign = spec.worst === "high" ? -1 : 1;
      hosts.sort(
        (a, b) => sign * (a.value - b.value) || (a.host < b.host ? -1 : 1)
      );
      const worst = hosts[0] as { host: string; value: number };
      return {
        value: spec.finish(worst.value),
        unit: spec.unit,
        complete: true,
        sourceWatermarks: [{ source: "prometheus", asOf }],
        evidenceRefs: [
          `${head},hosts=${hosts.length},worst=${worst.host}`,
          ...hosts
            .slice(0, MAX_EVIDENCE)
            .map((h) => `host:${h.host}=${spec.finish(h.value)}${spec.unit}`),
        ],
      };
    },
  };
  return [dbHealth];
}
