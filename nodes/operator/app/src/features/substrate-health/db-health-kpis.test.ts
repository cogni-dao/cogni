// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/substrate-health/db-health-kpis.test`
 * Purpose: Prove `substrate.db-health@1` (task.5559) over a fake Mimir reader: all 4 outputs read healthy and
 *   breach values, worst host wins with deterministic tie-breaks and 20-host cap, rounding goes toward breach,
 *   missing/truncated/non-finite series are incomplete (never 0), Mimir errors are `source_failed` without leaking
 *   raw errors, missing reader is `calculator_unavailable`, and queries accept only validated env/output enums.
 * Side-effects: none
 */

import type {
  CalculatorContext,
  MetricCalculator,
  MetricSample,
} from "@cogni-dao/metrics/contracts";
import { describe, expect, it } from "vitest";
import type { InstantQueryParams, PrometheusInstantResult } from "@/ports";
import {
  createDbHealthCalculators,
  DB_HEALTH_ID,
  DB_HEALTH_OUTPUT_SPECS,
} from "./db-health-kpis";
import type { SubstratePrometheusReader } from "./substrate-kpis";

const NOW = Date.parse("2026-12-29T17:49:00.000Z");

const vec = (...rows: [string, string][]): PrometheusInstantResult => ({
  resultType: "vector",
  result: rows.map(([instance, v]) => ({
    metric: { instance, env: "production" },
    value: [NOW / 1000, v],
  })),
});

function reader(result: PrometheusInstantResult | Error) {
  const queries: InstantQueryParams[] = [];
  const port: SubstratePrometheusReader = {
    queryInstant: async (q) => {
      queries.push(q);
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return { port, queries };
}

async function compute(
  prometheus: SubstratePrometheusReader | undefined | null,
  params: Record<string, unknown>
): Promise<MetricSample> {
  const calc = createDbHealthCalculators({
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
  return calc.compute(calc.paramsSchema.parse(params), ctx);
}

const p = (output: string, env = "production") => ({ env, output });

describe("substrate.db-health@1", () => {
  it("registers one calculator with a dash id and per-output units", () => {
    const [calc] = createDbHealthCalculators({ prometheus: null });
    expect(calc?.id).toBe(DB_HEALTH_ID);
    expect(calc?.id).not.toContain("_");
    expect(calc?.unitFor?.(p("doltgres_memory_share"))).toBe("%");
    expect(calc?.unitFor?.(p("doltgres_oom_events"))).toBe("events");
    expect(calc?.unitFor?.(p("postgres_connections_pct"))).toBe("%");
    expect(calc?.unitFor?.(p("postgres_up"))).toBe("up");
  });

  it("reads healthy values across all four outputs", async () => {
    expect(
      await compute(
        reader(vec(["8bcc2e706801", "15.7847"])).port,
        p("doltgres_memory_share")
      )
    ).toMatchObject({ value: 15.785, unit: "%", complete: true });
    expect(
      await compute(
        reader(vec(["8bcc2e706801", "0"])).port,
        p("doltgres_oom_events")
      )
    ).toMatchObject({ value: 0, unit: "events", complete: true });
    expect(
      await compute(
        reader(vec(["postgresql://postgres:5432/postgres", "22"])).port,
        p("postgres_connections_pct")
      )
    ).toMatchObject({ value: 22, unit: "%", complete: true });
    expect(
      await compute(
        reader(vec(["postgresql://postgres:5432/postgres", "1"])).port,
        p("postgres_up")
      )
    ).toMatchObject({ value: 1, unit: "up", complete: true });
  });

  it("reports worst host wins with stable tie breaking", async () => {
    const share = await compute(
      reader(vec(["a", "10"], ["c", "54.2"], ["b", "54.2"])).port,
      p("doltgres_memory_share")
    );
    expect(share.value).toBe(54.2);
    expect(share.evidenceRefs[0]).toBe(
      "dbhealth:env=production,output=doltgres_memory_share,hosts=3,worst=b"
    );
    expect(share.evidenceRefs[1]).toBe("host:b=54.2%");

    const up = await compute(
      reader(vec(["pg-a", "1"], ["pg-b", "0"], ["pg-c", "1"])).port,
      p("postgres_up")
    );
    expect(up.value).toBe(0);
    expect(up.evidenceRefs[0]).toContain("hosts=3,worst=pg-b");
  });

  it("rounds toward breach on all four outputs", async () => {
    expect(
      await compute(
        reader(vec(["h", "30.0004"])).port,
        p("doltgres_memory_share")
      )
    ).toMatchObject({ value: 30.001 });
    expect(
      await compute(
        reader(vec(["h", "30.000000000000004"])).port,
        p("doltgres_memory_share")
      )
    ).toMatchObject({ value: 30 });
    expect(
      await compute(reader(vec(["h", "0.0001"])).port, p("doltgres_oom_events"))
    ).toMatchObject({ value: 1 });
    expect(
      await compute(reader(vec(["h", "0"])).port, p("doltgres_oom_events"))
    ).toMatchObject({ value: 0 });
    expect(
      await compute(
        reader(vec(["pg", "60.0001"])).port,
        p("postgres_connections_pct")
      )
    ).toMatchObject({ value: 60.001 });
    expect(
      await compute(reader(vec(["pg", "0.9996"])).port, p("postgres_up"))
    ).toMatchObject({ value: 0.999 });
    expect(
      await compute(reader(vec(["pg", "1"])).port, p("postgres_up"))
    ).toMatchObject({ value: 1 });
  });

  it("treats missing series as incomplete and never 0", async () => {
    for (const output of Object.keys(DB_HEALTH_OUTPUT_SPECS)) {
      const s = await compute(reader(vec()).port, p(output));
      expect(s).toMatchObject({
        complete: false,
        reason: "incomplete_or_invalid_source",
      });
      expect(s.evidenceRefs).toContain("dbhealth:series_missing");
      expect(s.evidenceRefs).toContain(
        `dbhealth:series=${DB_HEALTH_OUTPUT_SPECS[output as keyof typeof DB_HEALTH_OUTPUT_SPECS].series}`
      );
    }
  });

  it("treats non-finite values and truncated results (>200 series) as incomplete", async () => {
    for (const bad of ["NaN", "+Inf"]) {
      const s = await compute(
        reader(vec(["a", "1"], ["b", bad])).port,
        p("postgres_up")
      );
      expect(s).toMatchObject({
        complete: false,
        reason: "incomplete_or_invalid_source",
      });
      expect(s.evidenceRefs).toContain("dbhealth:non_finite_value");
    }

    const tooMany = Array.from(
      { length: 201 },
      (_, i) => [`h${i}`, "1"] as [string, string]
    );
    const trunc = await compute(
      reader(vec(...tooMany)).port,
      p("postgres_connections_pct")
    );
    expect(trunc).toMatchObject({
      complete: false,
      reason: "incomplete_or_invalid_source",
    });
    expect(trunc.evidenceRefs).toContain("dbhealth:series>200");
  });

  it("treats Mimir errors as source_failed without leaking error detail", async () => {
    const s = await compute(
      reader(new Error("Mimir query failed: 502 Bad Gateway")).port,
      p("doltgres_memory_share")
    );
    expect(s).toMatchObject({
      complete: false,
      reason: "source_failed",
      value: 0,
    });
    expect(JSON.stringify(s)).not.toContain("502");
  });

  it("treats a missing reader as calculator_unavailable", async () => {
    for (const port of [null, undefined]) {
      const s = await compute(port, p("postgres_up"));
      expect(s).toMatchObject({
        complete: false,
        reason: "calculator_unavailable",
      });
      expect(s.evidenceRefs).toContain("dbhealth:source_unconfigured");
    }
  });

  it("emits bounded queries for the validated env and rejects injection", async () => {
    const { port, queries } = reader(vec(["h1", "5"]));
    await compute(port, p("doltgres_memory_share", "candidate-a"));
    expect(queries).toHaveLength(1);
    expect(queries[0]?.time?.getTime()).toBe(NOW);
    expect(queries[0]?.signal).toBeDefined();
    expect(queries[0]?.query).toBe(
      '100 * (sum by (instance) (container_memory_rss{env="candidate-a",service="doltgres"}) + sum by (instance) (container_memory_swap{env="candidate-a",service="doltgres"})) / sum by (instance) (node_memory_MemTotal_bytes{env="candidate-a"})'
    );
    expect(DB_HEALTH_OUTPUT_SPECS.doltgres_oom_events.query("preview")).toBe(
      'sum by (instance) (increase(container_oom_events_total{env="preview",service="doltgres"}[1h]))'
    );
    expect(
      DB_HEALTH_OUTPUT_SPECS.postgres_connections_pct.query("production")
    ).toBe(
      '100 * sum by (instance) (pg_stat_database_numbackends{env="production"}) / max by (instance) (pg_settings_max_connections{env="production"})'
    );
    expect(DB_HEALTH_OUTPUT_SPECS.postgres_up.query("production")).toBe(
      'min by (instance) (pg_up{env="production"})'
    );

    const [calc] = createDbHealthCalculators({ prometheus: null });
    expect(
      calc?.paramsSchema.safeParse(p("postgres_up", 'x"} or vector(1) #'))
        .success
    ).toBe(false);
    expect(calc?.paramsSchema.safeParse(p("unknown_output")).success).toBe(
      false
    );
    expect(
      calc?.paramsSchema.safeParse({ ...p("postgres_up"), extra: 1 }).success
    ).toBe(false);
  });

  it("caps evidence refs to the worst 20 hosts", async () => {
    const rows = Array.from(
      { length: 30 },
      (_, i) =>
        [`h${String(i).padStart(2, "0")}`, String(i)] as [string, string]
    );
    const s = await compute(
      reader(vec(...rows)).port,
      p("postgres_connections_pct")
    );
    expect(s.value).toBe(29);
    expect(s.evidenceRefs).toHaveLength(21);
    expect(s.evidenceRefs[1]).toBe("host:h29=29%");
  });
});
