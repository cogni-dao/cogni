// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/node-deploy/substrate-routes-kpis`
 * Purpose: The goal-metric calculator that turns red when a node's work-item, knowledge, or EDO routes refuse agents
 *   (task.5543, task.5559): `fleet.substrate-routes@1` counts the serving node-app lanes of one env whose `work.items.*`,
 *   `knowledge.*`, and `edo.*` routes answered too many 5xx over the last 15 minutes. The goal binding (`breach: failing`) is the
 *   alert; there is no Grafana rule (CEO, #3190). Design: fleet-uptime-metrics-design D6.
 * Scope: Pure classification and the calculator object. IO is the injected release-store lane read and the
 *   injected `queryInstant` of `MetricsQueryPort`, both called through `ctx.read`.
 * Invariants:
 *   - DECLARED_LANES: the denominator is the release store's serving node-app lanes, keyed by exact
 *     `node/env/workload` (poly's workload is `poly`). Series for undeclared lanes are ignored.
 *   - FAILING_NEEDS_TRAFFIC: a lane fails only when its substrate requests total at least MIN_TOTAL, at least
 *     MIN_FAILURES are 5xx, and the 5xx share is at least MIN_SHARE. A lane with no substrate traffic is not failing:
 *     no agent was refused. A dead lane is `fleet.lanes-down@1`'s job.
 *   - ROUTES_ARE_STORES: only `work.items.*`, `knowledge.*`, and `edo.*` count. `cognition.*` bundle reads would dilute the
 *     share (43 poly windows on 2026-12-12..19).
 *   - UNKNOWN_IS_A_RESULT: no Mimir reader, a store or Mimir failure, a truncated read or zero lanes is an incomplete
 *     sample with a reason, never 0 and never a pass.
 *   - ENV_FROM_SCHEMA: the PromQL `env` value comes only from a strict `^[a-z0-9-]{1,40}$` param.
 *   - IDS_USE_DASHES: the calculator id matches `MetricSpecSchema.calculatorId`.
 * Side-effects: none (the calculator calls the injected readers)
 * Links: features/node-deploy/lane-metrics-kpis.ts, bootstrap/capabilities/goal-metrics.ts,
 *   https://cognidao.org/knowledge/fleet-uptime-metrics-design, task.5543, node-template bug.0115
 * @public
 */

import type {
  MetricCalculator,
  MetricSample,
} from "@cogni-dao/metrics/contracts";
import { z } from "zod";
import type { PrometheusInstantResult } from "@/ports";
import type {
  LaneMetricsLane,
  LaneMetricsLaneReader,
  LaneMetricsPrometheusReader,
} from "./lane-metrics-kpis";
import { MAX_LEASE_LANES } from "./lease-metrics";

export const SUBSTRATE_ROUTES_ID = "fleet.substrate-routes@1";

/** The window each reading covers. */
const WINDOW = "15m";
/** A lane fails only with at least this many substrate requests in the window. */
export const MIN_TOTAL = 10;
/** ...at least this many of them 5xx... */
export const MIN_FAILURES = 3;
/** ...and at least this share of them 5xx. */
export const MIN_SHARE = 0.2;
/** Evidence names at most this many failing lanes. */
const MAX_EVIDENCE = 20;

const paramsSchema = z.strictObject({
  env: z.string().regex(/^[a-z0-9-]{1,40}$/),
});

/** 15-minute substrate request counts per lane and status bucket (`2xx`..`5xx`). */
export const substrateRoutesQuery = (env: string): string =>
  `sum by (node, env, workload, status) (increase(http_requests_total{job="node-lanes",env="${env}",route=~"work\\\\.items\\\\..*|knowledge\\\\..*|edo\\\\..*"}[${WINDOW}]))`;

export interface SubstrateLaneCounts {
  readonly lane: LaneMetricsLane;
  readonly failures: number;
  readonly total: number;
}

const laneKey = (node: string, env: string, workload: string) =>
  `${node}/${env}/${workload}`;

/** Counts per declared lane; a lane with no series has total 0. */
export function laneCounts(
  lanes: readonly LaneMetricsLane[],
  series: PrometheusInstantResult["result"]
): SubstrateLaneCounts[] {
  const totals = new Map<string, { failures: number; total: number }>();
  for (const s of series) {
    const v = Number(s.value[1]);
    if (!Number.isFinite(v) || v < 0) continue;
    const key = laneKey(
      s.metric.node ?? "",
      s.metric.env ?? "",
      s.metric.workload ?? ""
    );
    const t = totals.get(key) ?? { failures: 0, total: 0 };
    t.total += v;
    if (s.metric.status === "5xx") t.failures += v;
    totals.set(key, t);
  }
  return lanes.map((lane) => ({
    lane,
    ...(totals.get(laneKey(lane.nodeId, lane.env, lane.workload)) ?? {
      failures: 0,
      total: 0,
    }),
  }));
}

export const isFailing = (c: SubstrateLaneCounts): boolean =>
  c.total >= MIN_TOTAL &&
  c.failures >= MIN_FAILURES &&
  c.failures / c.total >= MIN_SHARE;

const unknown = (
  reason: NonNullable<MetricSample["reason"]>,
  asOf: string,
  evidenceRefs: string[]
): MetricSample => ({
  value: 0,
  unit: "lanes",
  complete: false,
  reason,
  sourceWatermarks: [{ source: "prometheus", asOf }],
  evidenceRefs,
});

export function createSubstrateRoutesCalculators(deps: {
  readonly lanes: LaneMetricsLaneReader;
  /** The Mimir reader; absent when the operator has no Grafana read credential. */
  readonly prometheus: LaneMetricsPrometheusReader | undefined | null;
}): MetricCalculator[] {
  const substrateRoutes: MetricCalculator = {
    id: SUBSTRATE_ROUTES_ID,
    unit: "lanes",
    display: "volume",
    paramsSchema,
    budget: {
      timeoutMs: 15_000,
      maxSourceCalls: 2,
      maxRows: MAX_LEASE_LANES,
      maxResponseBytes: 1_048_576,
    },
    async compute(params, ctx) {
      const p = paramsSchema.parse(params);
      const head = `substrateroutes:env=${p.env}`;
      const endMs = new Date(ctx.window.end).getTime();
      const asOf = new Date(endMs).toISOString();
      if (!deps.prometheus)
        return unknown("calculator_unavailable", asOf, [
          head,
          "substrateroutes:source_unconfigured",
        ]);
      const prometheus = deps.prometheus;

      let declared: Awaited<ReturnType<LaneMetricsLaneReader>>;
      let result: PrometheusInstantResult;
      try {
        declared = await ctx.read((signal) => deps.lanes(p.env, signal));
        result = await ctx.read((signal) => {
          signal.throwIfAborted();
          return prometheus.queryInstant({
            query: substrateRoutesQuery(p.env),
            time: new Date(endMs),
            signal,
          });
        });
      } catch {
        return unknown("source_failed", asOf, [head]);
      }
      if (declared.truncated)
        return unknown("incomplete_or_invalid_source", asOf, [
          head,
          "substrateroutes:lanes_truncated",
        ]);
      if (declared.lanes.length === 0)
        return unknown("incomplete_or_invalid_source", asOf, [
          head,
          "substrateroutes:no_lanes",
        ]);

      const failing = laneCounts(declared.lanes, result.result).filter(
        isFailing
      );
      return {
        value: failing.length,
        unit: "lanes",
        complete: true,
        sourceWatermarks: [{ source: "prometheus", asOf }],
        evidenceRefs: [
          `${head},declared=${declared.lanes.length},failing=${failing.length}`,
          ...failing
            .slice(0, MAX_EVIDENCE)
            .map(
              (c) =>
                `failing:${c.lane.nodeId}/${c.lane.workload},5xx=${Math.round(c.failures)},total=${Math.round(c.total)}`
            ),
        ],
      };
    },
  };
  return [substrateRoutes];
}
