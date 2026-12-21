// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/ci-invariants/metrics-reader-allowlist`
 * Purpose: Keep Grafana Cloud on the free tier: only series that a reader queries leave the VM, and every reader's series survives.
 * Scope: Static reads of the committed Alloy metrics config, the operator source, infra/grafana (alerts, dashboards, tofu rules), and
 *   scripts/vm-health-snapshot.mjs. Does not access the network, docker or Grafana.
 * Invariants:
 *   - EVERY_READ_SERIES_SHIPS: every metric selector (`name{`) a reader names passes the `kpi_allowlist` keep rule.
 *   - UNREAD_SERIES_DROP: series with no reader (node-lanes latency histograms, Node.js runtime gauges) are dropped.
 *   - ONE_SAMPLE_PER_MINUTE: scrapes run at 60s (host and Postgres exporters 30s, for the 120s evidence TTL); Grafana bills series × samples/min.
 *   - ARGOCD_INFO_DROPPED: Argo CD `level=info` pod-log lines are dropped before Loki; warnings and errors ship.
 *   - ALLOWLIST_IS_LAST: every job relabel forwards to the allowlist, and only the allowlist forwards to remote_write.
 * Side-effects: IO (reads committed files)
 * Links: task.5343, https://cognidao.org/knowledge/grafana-spend-cut-design, infra/compose/runtime/configs/alloy-config.metrics.alloy
 * @public
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");
const read = (relative: string): string =>
  readFileSync(path.join(REPO_ROOT, relative), "utf8");

const ALLOY = read("infra/compose/runtime/configs/alloy-config.metrics.alloy");
const READERS = [
  "nodes/operator/app/src",
  "infra/grafana",
  "packages",
  "scripts",
];
const READER_FILE = /\.(ts|tsx|mjs|json|ya?ml|tf)$/;
/** A PromQL selector: a snake_case metric name directly followed by `{`, or a bare name with a range (`[5m]`, `[${WINDOW}]`). */
const SELECTOR =
  /(?<![\w$.])([a-z][a-z0-9]*(?:_[a-zA-Z0-9]+)+)(?:\{|\[(?:\d+[smhdw]|\$\{))/g;
/** The one job whose latency histogram has a reader (`mimir.adapter.ts` latency templates, operator only). */
const LATENCY_JOB = "prometheus.scrape.app_metrics";

function files(relative: string): string[] {
  const full = path.join(REPO_ROOT, relative);
  if (statSync(full).isFile()) return [relative];
  return readdirSync(full, { recursive: true, encoding: "utf8" })
    .map((entry) => path.join(relative, entry))
    .filter(
      (entry) =>
        READER_FILE.test(entry) &&
        !/\.(test|spec)\.[tj]sx?$/.test(entry) &&
        !entry.includes("/migrations/") &&
        !entry.includes("node_modules") &&
        !entry.includes("/dist/") &&
        statSync(path.join(REPO_ROOT, entry)).isFile()
    );
}

/** Every metric name a reader selects, mapped to the files that select it. */
function readSeries(): Map<string, string[]> {
  const names = new Map<string, string[]>();
  for (const root of READERS) {
    for (const file of files(root)) {
      for (const match of read(file).matchAll(SELECTOR)) {
        const name = match[1] as string;
        names.set(name, [...(names.get(name) ?? []), file]);
      }
    }
  }
  return names;
}

/** The `kpi_allowlist` keep rule as an anchored RegExp over `<__name__>;<job>`. */
function allowlist(): RegExp {
  const start = ALLOY.indexOf('prometheus.relabel "kpi_allowlist"');
  expect(start, "kpi_allowlist block must exist").toBeGreaterThanOrEqual(0);
  const body = ALLOY.slice(start, ALLOY.indexOf("\n}\n", start));
  expect(body).toContain('source_labels = ["__name__", "job"]');
  expect(body).toContain('separator     = ";"');
  expect(body).toContain('action        = "keep"');
  const raw = /regex\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(body)?.[1];
  expect(raw, "kpi_allowlist regex").toBeDefined();
  return new RegExp(`^(?:${(raw as string).replace(/\\\\/g, "\\")})$`);
}

describe("METRICS_READER_ALLOWLIST (task.5343)", () => {
  const keep = allowlist();
  const ships = (name: string, job = "integrations/unix"): boolean =>
    keep.test(`${name};${job}`);

  it("ships every series a reader selects", () => {
    const series = readSeries();
    expect(series.size).toBeGreaterThan(10);
    const dropped = [...series.entries()]
      .filter(([name]) => !ships(name) && !ships(name, LATENCY_JOB))
      .map(([name, where]) => `${name} (read by ${where[0]})`);
    expect(
      dropped,
      "add the series to kpi_allowlist or remove the reader"
    ).toEqual([]);
  });

  it("drops series that no reader selects", () => {
    expect(ships("http_request_duration_ms_bucket", "node-lanes")).toBe(false);
    expect(ships("http_request_duration_ms_bucket", LATENCY_JOB)).toBe(true);
    expect(ships("nodejs_heap_space_size_used_bytes")).toBe(false);
    expect(ships("poly_db_relation_vacuums", "node-lanes")).toBe(false);
    expect(ships("up", "node-lanes")).toBe(true);
  });

  it("scrapes once a minute, host and Postgres exporters every 30s", () => {
    const intervals = ALLOY.split('prometheus.scrape "')
      .slice(1)
      .map((block) => [
        block.slice(0, block.indexOf('"')),
        /scrape_interval\s*=\s*"([^"]+)"/.exec(
          block.slice(0, block.indexOf("\n}\n"))
        )?.[1],
      ]);
    expect(intervals.length).toBeGreaterThan(5);
    for (const [job, interval] of intervals) {
      // The reliability recording rules reject host/Postgres evidence older than evidenceTtlMs (120s).
      expect(interval, job).toBe(
        job === "node" || job === "postgres" ? "30s" : "60s"
      );
    }
  });

  it("puts the allowlist between every job relabel and remote_write", () => {
    const toRemote = ALLOY.match(
      /forward_to\s*=\s*\[prometheus\.remote_write\.grafana_cloud\.receiver\]/g
    );
    expect(toRemote).toHaveLength(1);
    const toAllowlist = ALLOY.match(
      /forward_to\s*=\s*\[prometheus\.relabel\.kpi_allowlist\.receiver\]/g
    );
    expect(toAllowlist?.length ?? 0).toBeGreaterThanOrEqual(6);
  });
  it("drops Argo CD info log lines and nothing else in that namespace", () => {
    const pods = ALLOY.slice(ALLOY.indexOf('loki.process "k8s_pod_logs"'));
    const stage = pods.slice(
      pods.indexOf('pipeline_name = "argocd_info_drop"') - 120
    );
    expect(stage).toContain('selector      = "{namespace=\\"argocd\\"}"');
    expect(stage).toContain('argocd_level = "level"');
    expect(stage).toMatch(
      /stage\.drop \{\s+source\s+= "argocd_level"\s+value\s+= "info"/
    );
  });
});
