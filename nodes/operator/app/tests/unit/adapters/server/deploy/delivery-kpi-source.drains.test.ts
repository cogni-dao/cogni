// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/deploy/delivery-kpi-source.drains`
 * Purpose: Pin `DeliveryKpiSource.retiredDrains` SQL semantics over `node_workload_attempts`:
 *   filters `a.phase = 'retired'` with `a.updated_at` bounds padded by 1h (not `r.created_at`),
 *   honors node/env `scopeSql` (ignoring `sourceShas`), orders deterministically, extracts lateral
 *   step timestamps, and detects `maxRows` truncation (task.5518).
 * Scope: Real `DeliveryKpiSource` over a fake tagged-template `Sql`. No database.
 * Side-effects: none
 */

import type { Sql } from "postgres";
import { describe, expect, it } from "vitest";
import { DeliveryKpiSource } from "@/adapters/server/node-deploy/delivery-kpi-source.adapter";

interface Fragment {
  readonly strings: readonly string[];
  readonly values: readonly unknown[];
}
const isFragment = (v: unknown): v is Fragment =>
  typeof v === "object" && v !== null && "strings" in v && "values" in v;

function fakeSql(rows: Record<string, unknown>[] = []) {
  const queries: { text: string; params: unknown[] }[] = [];
  const render = (f: Fragment, params: unknown[]): string =>
    f.strings.reduce((acc, s, i) => {
      if (i >= f.values.length) return acc + s;
      const v = f.values[i];
      if (isFragment(v)) return acc + s + render(v, params);
      if (Array.isArray(v)) {
        const slots = v.map((x) => {
          params.push(x);
          return `$${params.length}`;
        });
        return `${acc}${s}(${slots.join(", ")})`;
      }
      params.push(v);
      return `${acc}${s}$${params.length}`;
    }, "");
  const sql = (strings: readonly string[], ...values: unknown[]) => {
    if (!("raw" in strings)) return strings;
    const fragment: Fragment & {
      then: PromiseLike<unknown[]>["then"];
      cancel: () => void;
    } = {
      strings,
      values,
      cancel() {},
      // biome-ignore lint/suspicious/noThenProperty: a postgres.js query is a thenable
      then(onFulfilled, onRejected) {
        const params: unknown[] = [];
        queries.push({ text: render(fragment, params), params });
        return Promise.resolve(rows as unknown[]).then(onFulfilled, onRejected);
      },
    };
    return fragment;
  };
  return { sql: sql as unknown as Sql, queries };
}

const squash = (t: string) => t.replace(/\s+/g, " ");

describe("delivery KPI source: retiredDrains", () => {
  it("queries retired attempts by ±1h padded updated_at, applies node/env scope without sourceShas, and caps at maxRows+1", async () => {
    const { sql, queries } = fakeSql();
    const from = new Date("2026-12-08T00:00:00.000Z");
    const to = new Date("2026-12-15T00:00:00.000Z");

    await new DeliveryKpiSource(sql).retiredDrains({
      from,
      to,
      scope: {
        nodeId: "n1",
        env: "candidate-a",
        sourceShas: ["a".repeat(40)],
      },
      maxRows: 5000,
      signal: new AbortController().signal,
    });

    const q = queries[0];
    const text = squash(q?.text ?? "");
    expect(text).toMatch(/FROM node_workload_attempts a/);
    expect(text).toMatch(/a\.phase = 'retired'/);
    expect(text).toMatch(
      /a\.updated_at >= \$\d+::timestamptz AND a\.updated_at < \$\d+::timestamptz/
    );
    expect(text).not.toMatch(/r\.created_at >=/);
    expect(text).toMatch(/AND r\.node_id = \$\d+ AND r\.env = \$\d+/);
    expect(text).not.toMatch(/source_sha IN/);
    expect(text).toMatch(/e ->> 'step' = 'blue_retiring'/);
    expect(text).toMatch(/e ->> 'step' = 'old_closed'/);
    expect(text).toMatch(/e ->> 'step' = 'workload_stopped'/);
    expect(text).toMatch(/ORDER BY a\.updated_at, a\.id LIMIT \$\d+/);
    expect(q?.params).toEqual([
      "2026-12-07T23:00:00.000Z",
      "2026-12-15T01:00:00.000Z",
      "n1",
      "candidate-a",
      5001,
    ]);
  });

  it("maps SQL rows to DeliveryDrainFacts and marks truncated when > maxRows", async () => {
    const rawRows = [
      {
        id: "a1",
        release_id: "r1",
        node_id: "n1",
        env: "candidate-a",
        workload: "app",
        updated_at: "2026-12-15T00:05:00.000Z",
        retiring_at: "2026-12-15T00:04:00.000Z",
        retired_at: "2026-12-15T00:05:00.000Z",
        stopped: false,
      },
      {
        id: "a2",
        release_id: "r2",
        node_id: "n1",
        env: "candidate-a",
        workload: "app",
        updated_at: "2026-12-15T00:06:00.000Z",
        retiring_at: "2026-12-15T00:05:30.000Z",
        retired_at: null,
        stopped: true,
      },
      {
        id: "a3",
        release_id: "r3",
        node_id: "n1",
        env: "candidate-a",
        workload: "app",
        updated_at: "2026-12-15T00:07:00.000Z",
        retiring_at: null,
        retired_at: null,
        stopped: false,
      },
    ];
    const now = new Date("2026-12-15T01:00:00.000Z");
    const { sql } = fakeSql(rawRows);
    const out = await new DeliveryKpiSource(
      sql,
      fetch,
      () => now
    ).retiredDrains({
      from: new Date("2026-12-08T00:00:00.000Z"),
      to: new Date("2026-12-15T00:00:00.000Z"),
      scope: { env: "candidate-a" },
      maxRows: 2,
      signal: new AbortController().signal,
    });

    expect(out.truncated).toBe(true);
    expect(out.asOf).toEqual(now);
    expect(out.rows).toEqual([
      {
        attemptId: "a1",
        releaseId: "r1",
        nodeId: "n1",
        env: "candidate-a",
        workload: "app",
        updatedAt: new Date("2026-12-15T00:05:00.000Z"),
        retiringAt: new Date("2026-12-15T00:04:00.000Z"),
        retiredAt: new Date("2026-12-15T00:05:00.000Z"),
        stopped: false,
      },
      {
        attemptId: "a2",
        releaseId: "r2",
        nodeId: "n1",
        env: "candidate-a",
        workload: "app",
        updatedAt: new Date("2026-12-15T00:06:00.000Z"),
        retiringAt: new Date("2026-12-15T00:05:30.000Z"),
        retiredAt: undefined,
        stopped: true,
      },
    ]);
  });
});
