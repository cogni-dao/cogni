// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/node-deploy/substrate-routes-kpis.test`
 * Purpose: Prove `fleet.substrate-routes@1` (task.5543) over fake lane and Mimir readers: healthy lanes read 0; a lane
 *   whose work-item or knowledge routes cross the floor, count and share reads failing and is named; a quiet lane or a
 *   low share never fails; undeclared series are ignored; a missing reader, a failed read, a truncated read or zero
 *   lanes is an incomplete sample and never 0; the query carries only the validated env and the store routes.
 * Side-effects: none
 */

import type {
  CalculatorContext,
  MetricCalculator,
  MetricSample,
} from "@cogni-dao/metrics/contracts";
import { describe, expect, it } from "vitest";
import type { InstantQueryParams, PrometheusInstantResult } from "@/ports";
import type {
  LaneMetricsLane,
  LaneMetricsLaneReader,
  LaneMetricsPrometheusReader,
} from "./lane-metrics-kpis";
import {
  createSubstrateRoutesCalculators,
  SUBSTRATE_ROUTES_ID,
  substrateRoutesQuery,
} from "./substrate-routes-kpis";

const NOW = Date.parse("2026-12-19T21:00:00.000Z");
const TEMPLATE = "b927a9dd-6132-4fc9-a51e-e3cee2568e3c";
const POLY = "4b06359a-a859-4399-888e-a8c7a6696f7e";

const lane = (nodeId: string, workload = "app"): LaneMetricsLane => ({
  nodeId,
  env: "production",
  workload,
});

/** Rows of [node, workload, status, value]. */
const vec = (
  ...rows: [string, string, string, string][]
): PrometheusInstantResult => ({
  resultType: "vector",
  result: rows.map(([node, workload, status, v]) => ({
    metric: { node, env: "production", workload, status },
    value: [NOW / 1000, v],
  })),
});

function mimir(result: PrometheusInstantResult | Error) {
  const queries: InstantQueryParams[] = [];
  const port: LaneMetricsPrometheusReader = {
    queryInstant: async (q) => {
      queries.push(q);
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return { port, queries };
}

const store =
  (
    lanes: readonly LaneMetricsLane[] | Error,
    truncated = false
  ): LaneMetricsLaneReader =>
  async () => {
    if (lanes instanceof Error) throw lanes;
    return { lanes, truncated };
  };

async function compute(
  lanes: LaneMetricsLaneReader,
  prometheus: LaneMetricsPrometheusReader | null,
  env = "production"
): Promise<MetricSample> {
  const calc = createSubstrateRoutesCalculators({
    lanes,
    prometheus,
  })[0] as MetricCalculator;
  const controller = new AbortController();
  let calls = 0;
  const ctx: CalculatorContext = {
    window: {
      start: new Date(NOW).toISOString(),
      end: new Date(NOW).toISOString(),
    },
    signal: controller.signal,
    budget: calc.budget,
    async read(fn) {
      if (++calls > calc.budget.maxSourceCalls)
        throw new Error("source_call_budget");
      return fn(controller.signal, calc.budget);
    },
  };
  return calc.compute(calc.paramsSchema.parse({ env }), ctx);
}

describe("fleet.substrate-routes@1", () => {
  it("registers one calculator with a dash id", () => {
    const [calc] = createSubstrateRoutesCalculators({
      lanes: store([]),
      prometheus: null,
    });
    expect(calc?.id).toBe(SUBSTRATE_ROUTES_ID);
    expect(calc?.id).not.toContain("_");
  });

  it("reads 0 when every lane serves its store routes", async () => {
    const { port, queries } = mimir(
      vec(
        [TEMPLATE, "app", "2xx", "40"],
        [TEMPLATE, "app", "5xx", "1"],
        [POLY, "poly", "2xx", "30"]
      )
    );
    const s = await compute(store([lane(TEMPLATE), lane(POLY, "poly")]), port);
    expect(s).toMatchObject({ value: 0, unit: "lanes", complete: true });
    expect(s.evidenceRefs?.[0]).toBe(
      "substrateroutes:env=production,declared=2,failing=0"
    );
    expect(queries[0]?.query).toBe(substrateRoutesQuery("production"));
    expect(queries[0]?.query).toContain('job="node-lanes",env="production"');
    expect(queries[0]?.query).toContain(
      'route=~"work\\\\.items\\\\..*|knowledge\\\\..*|edo\\\\..*"'
    );
    expect(queries[0]?.query).not.toContain("cognition");
  });

  it("fails poly's 2026-12-19 20:44Z window (28 of 64 requests 5xx) and names it", async () => {
    const { port } = mimir(
      vec(
        [POLY, "poly", "2xx", "30"],
        [POLY, "poly", "4xx", "6"],
        [POLY, "poly", "5xx", "28"],
        [TEMPLATE, "app", "2xx", "12"]
      )
    );
    const s = await compute(store([lane(TEMPLATE), lane(POLY, "poly")]), port);
    expect(s).toMatchObject({ value: 1, complete: true });
    expect(s.evidenceRefs).toContain(`failing:${POLY}/poly,5xx=28,total=64`);
  });

  it("never fails a quiet lane or a low 5xx share", async () => {
    const { port } = mimir(
      vec(
        // 5 of 9: under the total floor.
        [POLY, "poly", "2xx", "4"],
        [POLY, "poly", "5xx", "5"],
        // 3 of 40: under the share.
        [TEMPLATE, "app", "2xx", "37"],
        [TEMPLATE, "app", "5xx", "3"]
      )
    );
    const s = await compute(store([lane(TEMPLATE), lane(POLY, "poly")]), port);
    expect(s).toMatchObject({ value: 0, complete: true });
  });

  it("keys lanes by exact node, env and workload and ignores undeclared series", async () => {
    const { port } = mimir(
      vec(
        [POLY, "canary", "5xx", "50"],
        [TEMPLATE, "app", "5xx", "50"],
        [POLY, "poly", "2xx", "20"]
      )
    );
    const s = await compute(store([lane(POLY, "poly")]), port);
    expect(s).toMatchObject({ value: 0, complete: true });
  });

  it("is unknown, never 0, without a reader, on a failed or truncated read, or with no lanes", async () => {
    expect(await compute(store([lane(POLY)]), null)).toMatchObject({
      complete: false,
      reason: "calculator_unavailable",
    });
    expect(
      await compute(store([lane(POLY)]), mimir(new Error("mimir down")).port)
    ).toMatchObject({ complete: false, reason: "source_failed" });
    expect(
      await compute(store(new Error("store down")), mimir(vec()).port)
    ).toMatchObject({ complete: false, reason: "source_failed" });
    expect(
      await compute(store([lane(POLY)], true), mimir(vec()).port)
    ).toMatchObject({
      complete: false,
      reason: "incomplete_or_invalid_source",
    });
    expect(await compute(store([]), mimir(vec()).port)).toMatchObject({
      complete: false,
      reason: "incomplete_or_invalid_source",
    });
  });

  it("refuses an env that is not a plain slug", async () => {
    await expect(
      compute(store([lane(POLY)]), mimir(vec()).port, 'production"}')
    ).rejects.toThrow();
  });
});
