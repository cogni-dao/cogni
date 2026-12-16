// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/ci-invariants/shared-db-budget-sum`
 * Purpose: Keep the sum of every shared-Postgres-resident node's role caps under each env's Postgres ceiling.
 * Scope: Declarative catalog + budget-profile arithmetic; mirrors reconcile-node-substrate.sh scaling and dedicatedLane() residency. Does not read live Postgres or prove admission.
 * Invariants: Caps scale by catalog `copies` / profile `copies`; per env sum <= env_max_connections[env] - reserve.
 * Side-effects: IO (reads infra/catalog and infra/database-budget-profiles.yaml)
 * Links: bug.5637, story.5159, database-expert axiom 3, noisy-neighbor-database-architecture
 * @internal
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "yaml";

const root = path.resolve(__dirname, "../..");
const ENVS = ["candidate-a", "preview", "production"] as const;
// The per-env ceiling is declared in infra/compose/runtime/configs/postgres-limits.yaml `env_max_connections`;
// deploy-infra.sh passes the same value to the shared Postgres (`-c max_connections`, default 100).
// Reserve covers superuser slots, the readonly exporter/Grafana role, support sessions and one
// migration burst outside node budgets.
const RESERVE = 15;

interface Profile {
  copies?: number;
  roles: {
    app: { connection_limit: number };
    service: { connection_limit: number };
  };
}
const profiles = yaml.parse(
  readFileSync(path.join(root, "infra/database-budget-profiles.yaml"), "utf8")
) as Record<string, Profile>;
const { env_max_connections: envMaxConnections } = yaml.parse(
  readFileSync(
    path.join(root, "infra/compose/runtime/configs/postgres-limits.yaml"),
    "utf8"
  )
) as { env_max_connections: Record<string, number> };

const catalogs = readdirSync(path.join(root, "infra/catalog"))
  .filter((f) => f.endsWith(".yaml"))
  .map(
    (f) =>
      yaml.parse(readFileSync(path.join(root, "infra/catalog", f), "utf8")) as {
        name: string;
        database?: Record<
          string,
          { tier: string; budget_profile: string; copies?: number }
        >;
      }
  );

/** Same rounding as reconcile-node-substrate.sh: ceil(cap * copies / profile copies). */
function scaled(
  cap: number,
  copies: number | undefined,
  base: number | undefined
) {
  if (copies === undefined) return cap;
  if (!base || copies < base) throw new Error("copies below profile base");
  return Math.ceil((cap * copies) / base);
}

/** Sum of every shared-Postgres-resident node's role caps declared for one env. */
function roleCapSum(env: (typeof ENVS)[number]) {
  let sum = 0;
  for (const node of catalogs) {
    const placement = node.database?.[env];
    // dedicatedLane() (scripts/lib/run-node-substrate.ts) is production-only;
    // non-production dedicated rows have no cell and reside on the lane's shared Postgres.
    if (
      !placement ||
      (placement.tier === "dedicated" && env === "production")
    ) {
      continue;
    }
    const profile = profiles[placement.budget_profile];
    expect(profile, `${node.name}: unknown profile`).toBeDefined();
    if (!profile) continue;
    // app + service + migration (1) + recovery probe (1)
    sum +=
      scaled(
        profile.roles.app.connection_limit,
        placement.copies,
        profile.copies
      ) +
      scaled(
        profile.roles.service.connection_limit,
        placement.copies,
        profile.copies
      ) +
      2;
  }
  return sum;
}

describe("shared database budget sum (bug.5637)", () => {
  it.each(ENVS)("%s role caps fit the env Postgres ceiling", (env) => {
    const maxConnections = envMaxConnections[env];
    expect(
      Number.isInteger(maxConnections),
      `${env}: env_max_connections`
    ).toBe(true);
    expect(maxConnections).toBeGreaterThanOrEqual(20);
    expect(maxConnections).toBeLessThanOrEqual(500);
    expect(roleCapSum(env)).toBeLessThanOrEqual(maxConnections - RESERVE);
  });

  // candidate-a is deliberately sized for the raised 200 ceiling (per-dev test envs, story.5159).
  it.each([
    "preview",
    "production",
  ] as const)("%s current catalog also fits the image-default ceiling of 100", (env) => {
    expect(roleCapSum(env)).toBeLessThanOrEqual(100 - RESERVE);
  });

  it("only candidate-a raises the ceiling above the image default", () => {
    expect(envMaxConnections).toEqual({
      "candidate-a": 200,
      preview: 100,
      production: 100,
    });
  });

  it("node-template candidate-a caps cover 3 workloads x (live + spare) + 5 test envs", () => {
    const nt = catalogs.find((c) => c.name === "node-template");
    const placement = nt?.database?.["candidate-a"];
    const profile = profiles[placement?.budget_profile ?? ""];
    expect(placement?.copies).toBe(12);
    expect(
      scaled(
        profile?.roles.app.connection_limit ?? 0,
        placement?.copies,
        profile?.copies
      )
    ).toBe(12);
    expect(
      scaled(
        profile?.roles.service.connection_limit ?? 0,
        placement?.copies,
        profile?.copies
      )
    ).toBe(24);
  });

  it("shared app nodes on candidate-a cover live + spare + 5 test envs", () => {
    for (const name of ["beacon", "levelup", "red", "toks5"]) {
      const c = catalogs.find((n) => n.name === name);
      expect(c?.database?.["candidate-a"]?.copies, name).toBe(7);
    }
  });

  it("includes non-production cell-less dedicated rows in shared Postgres sums and excludes production dedicated cells", () => {
    const poly = catalogs.find((c) => c.name === "poly");
    expect(poly?.database?.["candidate-a"]?.tier).toBe("dedicated");
    expect(poly?.database?.["candidate-a"]?.budget_profile).toBe(
      "shared-default-v1"
    );
    expect(poly?.database?.preview?.budget_profile).toBe("shared-default-v1");
    expect(poly?.database?.production?.budget_profile).toBe(
      "dedicated-high-throughput-v1"
    );
    expect(roleCapSum("candidate-a")).toBe(171);
    expect(roleCapSum("candidate-a")).toBeLessThanOrEqual(
      (envMaxConnections["candidate-a"] ?? 0) - RESERVE
    );
    expect(roleCapSum("preview")).toBe(41);
    expect(roleCapSum("preview")).toBeLessThanOrEqual(
      (envMaxConnections.preview ?? 0) - RESERVE
    );
    expect(roleCapSum("production")).toBe(65);
  });
});
