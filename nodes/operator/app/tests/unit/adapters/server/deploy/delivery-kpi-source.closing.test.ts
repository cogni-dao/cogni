// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/deploy/delivery-kpi-source.closing`
 * Purpose: Pin `DeliveryKpiSource.closingAttempts` SQL semantics over `node_workload_attempts`:
 *   filters `a.phase = 'closing'`, honors node/env `scopeSql` (ignoring `sourceShas`), orders
 *   oldest-first deterministically, maps nullable columns to `undefined`, detects `maxRows`
 *   truncation, and cancels/rejects cleanly on `AbortSignal` (task.5563).
 * Scope: Real `DeliveryKpiSource` over a fake tagged-template `Sql`. No database.
 * Side-effects: none
 */

import type { Sql } from "postgres";
import { describe, expect, it, vi } from "vitest";
import { DeliveryKpiSource } from "@/adapters/server/node-deploy/delivery-kpi-source.adapter";

interface Fragment {
  readonly strings: readonly string[];
  readonly values: readonly unknown[];
}
const isFragment = (v: unknown): v is Fragment =>
  typeof v === "object" && v !== null && "strings" in v && "values" in v;

function fakeSql(
  rows: Record<string, unknown>[] = [],
  options?: {
    readonly onQuery?: (cancel: () => void) => Promise<unknown[]>;
  }
) {
  const queries: { text: string; params: unknown[] }[] = [];
  const cancel = vi.fn();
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
      cancel,
      // biome-ignore lint/suspicious/noThenProperty: a postgres.js query is a thenable
      then(onFulfilled, onRejected) {
        const params: unknown[] = [];
        queries.push({ text: render(fragment, params), params });
        const result = options?.onQuery
          ? options.onQuery(cancel)
          : Promise.resolve(rows as unknown[]);
        return result.then(onFulfilled, onRejected);
      },
    };
    return fragment;
  };
  return { sql: sql as unknown as Sql, queries, cancel };
}

const squash = (t: string) => t.replace(/\s+/g, " ");

describe("delivery KPI source: closingAttempts", () => {
  it("filters phase='closing', applies node/env scope without sourceShas, orders oldest-first, and caps at maxRows+1", async () => {
    const { sql, queries } = fakeSql();

    await new DeliveryKpiSource(sql).closingAttempts({
      scope: {
        nodeId: "n1",
        env: "production",
        sourceShas: ["a".repeat(40)],
      },
      maxRows: 500,
      signal: new AbortController().signal,
    });

    const q = queries[0];
    const text = squash(q?.text ?? "");
    expect(text).toMatch(/FROM node_workload_attempts a/);
    expect(text).toMatch(
      /JOIN node_workload_releases r ON r\.id = a\.release_id/
    );
    expect(text).toMatch(/WHERE a\.phase = 'closing'/);
    expect(text).toMatch(/AND r\.node_id = \$\d+ AND r\.env = \$\d+/);
    expect(text).not.toMatch(/source_sha IN/);
    expect(text).toMatch(/ORDER BY a\.updated_at ASC, a\.id ASC LIMIT \$\d+/);
    expect(q?.params).toEqual(["n1", "production", 501]);
  });

  it("omits node_id and env clauses when scope is empty", async () => {
    const { sql, queries } = fakeSql();

    await new DeliveryKpiSource(sql).closingAttempts({
      scope: {},
      maxRows: 50,
      signal: new AbortController().signal,
    });

    const q = queries[0];
    const text = squash(q?.text ?? "");
    expect(text).not.toMatch(/r\.node_id =/);
    expect(text).not.toMatch(/r\.env =/);
    expect(q?.params).toEqual([51]);
  });

  it("maps SQL rows to DeliveryClosingAttemptFacts (including nullable fields) and marks truncated when > maxRows", async () => {
    const rawRows = [
      {
        id: "a1",
        release_id: "r1",
        node_id: "n1",
        env: "production",
        workload: "app",
        attempt: "2",
        external_name: "1234567",
        provider: "akash1provider",
        updated_at: "2026-12-29T12:00:00.000Z",
        created_at: "2026-12-29T11:50:00.000Z",
        error: "close_timeout",
      },
      {
        id: "a2",
        release_id: "r2",
        node_id: "n2",
        env: "candidate-a",
        workload: "worker",
        attempt: 1,
        external_name: null,
        provider: null,
        updated_at: "2026-12-29T12:01:00.000Z",
        created_at: "2026-12-29T11:55:00.000Z",
        error: null,
      },
      {
        id: "a3",
        release_id: "r3",
        node_id: "n3",
        env: "preview",
        workload: "app",
        attempt: 3,
        external_name: "9999999",
        provider: "akash1other",
        updated_at: "2026-12-29T12:02:00.000Z",
        created_at: "2026-12-29T11:56:00.000Z",
        error: "still_open",
      },
    ];
    const now = new Date("2026-12-29T12:10:00.000Z");
    const { sql } = fakeSql(rawRows);
    const out = await new DeliveryKpiSource(
      sql,
      fetch,
      () => now
    ).closingAttempts({
      scope: { env: "production" },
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
        env: "production",
        workload: "app",
        attempt: 2,
        externalName: "1234567",
        provider: "akash1provider",
        updatedAt: new Date("2026-12-29T12:00:00.000Z"),
        createdAt: new Date("2026-12-29T11:50:00.000Z"),
        error: "close_timeout",
      },
      {
        attemptId: "a2",
        releaseId: "r2",
        nodeId: "n2",
        env: "candidate-a",
        workload: "worker",
        attempt: 1,
        externalName: undefined,
        provider: undefined,
        updatedAt: new Date("2026-12-29T12:01:00.000Z"),
        createdAt: new Date("2026-12-29T11:55:00.000Z"),
        error: undefined,
      },
    ]);
  });

  it("rejects immediately when signal is already aborted and cancels in-flight queries on abort", async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error("caller_aborted"));
    const first = fakeSql();
    await expect(
      new DeliveryKpiSource(first.sql).closingAttempts({
        scope: {},
        maxRows: 10,
        signal: preAborted.signal,
      })
    ).rejects.toThrow("caller_aborted");
    expect(first.queries).toHaveLength(0);

    const controller = new AbortController();
    let rejectQuery: ((err: Error) => void) | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const second = fakeSql([], {
      onQuery: () => {
        markStarted?.();
        return new Promise<unknown[]>((_resolve, reject) => {
          rejectQuery = reject;
        });
      },
    });
    const pending = new DeliveryKpiSource(second.sql).closingAttempts({
      scope: {},
      maxRows: 10,
      signal: controller.signal,
    });
    await started;
    controller.abort(new Error("timeout"));
    expect(second.cancel).toHaveBeenCalledTimes(1);
    rejectQuery?.(new Error("query_cancelled"));
    await expect(pending).rejects.toThrow("query_cancelled");
  });
});
