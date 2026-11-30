// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/node-migrator`
 * Purpose: Falsify the published `@cogni-dao/node-migrator` against a real PostgreSQL with provisioned-style roles: prefix check, refuse/report/reset modes, the T1 app-owned wipe, accepted hashes, the allocation guard and the V1 receipt.
 * Scope: In-process `runMigrations` on disposable databases, with a synthetic two-migration journal per build; not the operator's own migrator (agent-credentials-migrator.int.test.ts) and not drizzle-kit.
 * Invariants: Grants and default privileges survive a reset; a prefix ledger never resets; reset is candidate-a only; only database_recovery_probe() is a tolerated foreign object.
 * Side-effects: IO (CI-only testcontainers, temporary fixture folders).
 * Links: https://cognidao.org/work/items/story.5036, packages/node-migrator/src/run.ts
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from "@testcontainers/postgresql";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  RECEIPT_MARKER,
  RESET_MARKER,
  type RunMigrationsResult,
  runMigrations,
} from "../../../../../../packages/node-migrator/src/index";

const NODE = "nodex";
const BASE = 1_700_000_000_000;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

type Build = { tag: string; sql: string; when: number }[];

const BASE_MIGRATION = {
  tag: "0000_base",
  sql: "CREATE TABLE public.base_t (id integer);",
  when: BASE,
};
/** Build A: a PR's unmerged migration is applied here. */
const FEATURE_A = {
  tag: "0001_feature_a",
  sql: "CREATE TABLE public.feature_a (id integer);",
  when: BASE + 1_000,
};
const BUILD_A: Build = [BASE_MIGRATION, FEATURE_A];
/** Build B: main, which does not have A's migration and has its own. */
const BUILD_B: Build = [
  BASE_MIGRATION,
  {
    tag: "0001_feature_b",
    sql: "CREATE TABLE public.feature_b (id integer);",
    when: BASE + 2_000,
  },
];

type Fixture = { admin: Sql; name: string; url: string };
type Run = { result?: RunMigrationsResult; error?: unknown; out: string[] };

describe("@cogni-dao/node-migrator", { timeout: 30_000 }, () => {
  let container: StartedPostgreSqlContainer;
  let control: Sql;
  let temp: string;
  let serial = 0;
  const clients = new Set<Sql>();

  beforeAll(async () => {
    temp = await mkdtemp(join(tmpdir(), "node-migrator-"));
    container = await new PostgreSqlContainer("postgres:15-alpine").start();
    control = postgres(container.getConnectionUri(), { max: 1 });
    // provision.sh shape: the migrator logs in as migration_<node> and SET ROLEs to app_<node>.
    await control.unsafe(
      `CREATE ROLE app_${NODE} LOGIN PASSWORD 'fixture' NOSUPERUSER NOBYPASSRLS`
    );
    await control.unsafe(
      `CREATE ROLE migration_${NODE} LOGIN PASSWORD 'fixture' NOSUPERUSER NOBYPASSRLS IN ROLE app_${NODE}`
    );
    await control.unsafe(
      `CREATE ROLE service_${NODE} LOGIN PASSWORD 'fixture' NOSUPERUSER BYPASSRLS`
    );
  }, 90_000);

  afterAll(async () => {
    await Promise.all([...clients].map((c) => c.end({ timeout: 1 })));
    await control?.end({ timeout: 1 });
    await container?.stop();
    if (temp) await rm(temp, { recursive: true, force: true });
  }, 60_000);

  async function folder(
    build: Build,
    extra: { acceptedHashes?: unknown } = {}
  ): Promise<string> {
    const dir = join(temp, `m${++serial}`);
    await mkdir(join(dir, "meta"), { recursive: true });
    for (const m of build) await writeFile(join(dir, `${m.tag}.sql`), m.sql);
    await writeFile(
      join(dir, "meta", "_journal.json"),
      JSON.stringify({
        version: "7",
        dialect: "postgresql",
        entries: build.map((m, idx) => ({
          idx,
          version: "7",
          when: m.when,
          tag: m.tag,
          breakpoints: true,
        })),
      })
    );
    if (extra.acceptedHashes !== undefined)
      await writeFile(
        join(dir, "meta", "accepted-hashes.json"),
        JSON.stringify(extra.acceptedHashes)
      );
    return dir;
  }

  async function fixture(): Promise<Fixture> {
    const name = `nm_${++serial}`;
    await control.unsafe(`CREATE DATABASE "${name}" OWNER app_${NODE}`);
    await control.unsafe(
      `ALTER ROLE migration_${NODE} IN DATABASE "${name}" SET role = 'app_${NODE}'`
    );
    const url = new URL(container.getConnectionUri());
    url.pathname = `/${name}`;
    const admin = postgres(url.toString(), { max: 1 });
    clients.add(admin);
    await admin.unsafe(
      `ALTER DEFAULT PRIVILEGES FOR ROLE app_${NODE} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO service_${NODE}`
    );
    url.username = `migration_${NODE}`;
    url.password = "fixture";
    return { admin, name, url: url.toString() };
  }

  async function run(
    f: Fixture,
    migrationsFolder: string,
    env: Record<string, string> = {}
  ): Promise<Run> {
    const out: string[] = [];
    try {
      const result = await runMigrations({
        databaseUrl: f.url,
        migrationsFolder,
        nodeName: NODE,
        env,
        log: (line) => out.push(line),
        error: (line) => out.push(line),
        exitOnSessionLoss: false,
      });
      return { result, out };
    } catch (error) {
      return { error, out };
    }
  }

  const RESET = {
    MIGRATION_DIVERGENCE: "reset",
    DEPLOY_ENVIRONMENT: "candidate-a",
  };
  const lines = (r: Run, marker: string) =>
    r.out
      .filter((l) => l.startsWith(`${marker} `))
      .map((l) => JSON.parse(l.slice(marker.length + 1)));
  const codeOf = (r: Run) => (r.error as { code?: string } | undefined)?.code;
  const exists = async (f: Fixture, table: string) =>
    (await f.admin`SELECT to_regclass(${`public.${table}`}) AS t`)[0]?.t !==
    null;

  /** Apply build A, then add an object the journal does not declare. */
  async function appliedA(f: Fixture) {
    const first = await run(f, await folder(BUILD_A));
    expect(first.error).toBeUndefined();
    await f.admin.unsafe(
      `CREATE TABLE public.fixture_marker (id integer); ALTER TABLE public.fixture_marker OWNER TO app_${NODE}`
    );
  }

  it("applies a fresh database and prints the V1 receipt with the reset capability", async () => {
    const f = await fixture();
    const r = await run(f, await folder(BUILD_A));
    expect(r.error).toBeUndefined();
    expect(r.result?.reset).toBe(false);
    expect(lines(r, RESET_MARKER)).toEqual([]);
    const [receipt] = lines(r, RECEIPT_MARKER);
    expect(receipt).toMatchObject({
      node: NODE,
      declared: ["0000_base", "0001_feature_a"],
      capabilities: ["reset"],
    });
    expect(receipt.applied.map((e: { tag: string }) => e.tag)).toEqual(
      receipt.declared
    );
  });

  it("resets a divergent candidate-a ledger, keeps grants, and prints one reset line", async () => {
    const f = await fixture();
    await appliedA(f);
    const b = await run(f, await folder(BUILD_B), RESET);
    expect(b.error).toBeUndefined();
    expect(b.result?.reset).toBe(true);
    expect(lines(b, RESET_MARKER)).toEqual([
      {
        node: NODE,
        reason: "divergent",
        firstDivergentIndex: 1,
        abandonedAllocations: [],
      },
    ]);
    expect(await exists(f, "feature_a")).toBe(false);
    expect(await exists(f, "fixture_marker")).toBe(false);
    expect(await exists(f, "feature_b")).toBe(true);
    const [receipt] = lines(b, RECEIPT_MARKER);
    expect(receipt.applied.map((e: { tag: string }) => e.tag)).toEqual([
      "0000_base",
      "0001_feature_b",
    ]);
    // schema public stayed: provisioned default privileges re-grant on the rebuilt tables.
    expect(
      await f.admin.unsafe(
        `SELECT has_table_privilege('service_${NODE}','public.feature_b','SELECT') AS granted`
      )
    ).toEqual([{ granted: true }]);
    expect(
      await f.admin`SELECT count(*)::int AS n FROM pg_default_acl a JOIN pg_roles r ON r.oid=a.defaclrole WHERE r.rolname=${`app_${NODE}`} AND a.defaclnamespace='public'::regnamespace`
    ).toEqual([{ n: 1 }]);
  });

  it("does not reset a prefix ledger or a repeat run", async () => {
    const f = await fixture();
    await appliedA(f);
    const again = await run(f, await folder(BUILD_A), RESET);
    expect(again.error).toBeUndefined();
    expect(again.result?.reset).toBe(false);
    expect(lines(again, RESET_MARKER)).toEqual([]);
    expect(await exists(f, "fixture_marker")).toBe(true);
    // A ledger SHORTER than the journal (an older database meeting a newer build) is the prefix case.
    const g = await fixture();
    const base = await run(g, await folder([BASE_MIGRATION]));
    expect(base.error).toBeUndefined();
    const forward = await run(g, await folder(BUILD_A), RESET);
    expect(forward.error).toBeUndefined();
    expect(lines(forward, RESET_MARKER)).toEqual([]);
    expect(await exists(g, "feature_a")).toBe(true);
  });

  it("refuses a divergent ledger in an unknown mode and for reset outside candidate-a, changing nothing", async () => {
    const f = await fixture();
    await appliedA(f);
    const b = await folder(BUILD_B);
    for (const env of [
      { MIGRATION_DIVERGENCE: "bogus", DEPLOY_ENVIRONMENT: "candidate-a" },
      { MIGRATION_DIVERGENCE: "reset", DEPLOY_ENVIRONMENT: "preview" },
      { MIGRATION_DIVERGENCE: "reset", DEPLOY_ENVIRONMENT: "production" },
      { MIGRATION_DIVERGENCE: "reset" },
    ]) {
      const r = await run(f, b, env);
      expect(codeOf(r), JSON.stringify(env)).toBe("migration_history_unknown");
      expect(lines(r, RESET_MARKER)).toEqual([]);
      expect(await exists(f, "fixture_marker")).toBe(true);
      expect(await exists(f, "feature_a")).toBe(true);
    }
  });

  it("treats an unset or empty mode as report: warns, never wipes, and continues like today", async () => {
    for (const env of [
      {},
      { MIGRATION_DIVERGENCE: "" },
      { DEPLOY_ENVIRONMENT: "candidate-a" },
    ]) {
      const f = await fixture();
      await appliedA(f);
      const r = await run(f, await folder(BUILD_B), env);
      expect(r.error, JSON.stringify(env)).toBeUndefined();
      expect(r.out.join("\n")).toContain(
        "WARN(nodex): migration_history_unknown mode=report"
      );
      expect(lines(r, RESET_MARKER)).toEqual([]);
      expect(await exists(f, "fixture_marker")).toBe(true);
    }
  });

  it("reports and continues in report mode without wiping", async () => {
    const f = await fixture();
    await appliedA(f);
    const r = await run(f, await folder(BUILD_B), {
      MIGRATION_DIVERGENCE: "report",
      DEPLOY_ENVIRONMENT: "production",
    });
    expect(r.error).toBeUndefined();
    expect(r.out.join("\n")).toContain(
      "migration_history_unknown mode=report env=production firstDivergentIndex=1"
    );
    expect(lines(r, RESET_MARKER)).toEqual([]);
    expect(await exists(f, "fixture_marker")).toBe(true);
  });

  it("skips only the provisioned recovery probe and refuses any other foreign-owned object", async () => {
    const f = await fixture();
    await appliedA(f);
    await f.admin.unsafe(
      "CREATE FUNCTION public.database_recovery_probe() RETURNS integer LANGUAGE sql AS 'SELECT 1'"
    );
    const reset = await run(f, await folder(BUILD_B), RESET);
    expect(reset.error).toBeUndefined();
    expect(
      await f.admin`SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE proname='database_recovery_probe'`
    ).toEqual([{ owner: container.getUsername() }]);
    expect(await exists(f, "fixture_marker")).toBe(false);

    // Diverge again: B's ledger against A's journal, plus a table nobody app-owns.
    await f.admin.unsafe(
      `CREATE TABLE public.fixture_marker (id integer); ALTER TABLE public.fixture_marker OWNER TO app_${NODE}; CREATE TABLE public.foreign_owned (id integer)`
    );
    const refused = await run(f, await folder(BUILD_A), RESET);
    expect(codeOf(refused)).toBe("migration_reset_foreign_owner");
    expect(lines(refused, RESET_MARKER)).toEqual([]);
    expect(await exists(f, "fixture_marker")).toBe(true);
  });

  it("guards open paid allocations only when the node has the table", async () => {
    const f = await fixture();
    await appliedA(f);
    await f.admin.unsafe(
      `CREATE TABLE public.akash_tx_allocations (wallet_scope text, cogni_key text, external_name text, state text, created_at timestamptz DEFAULT now()); ALTER TABLE public.akash_tx_allocations OWNER TO app_${NODE}`
    );
    const wallet = `akash-console:akash1${"a".repeat(38)}`;
    await f.admin`INSERT INTO akash_tx_allocations(wallet_scope,cogni_key,external_name,state) VALUES (${wallet},${`nd:${randomUUID()}`},'dseq-777','allocated')`;
    const b = await folder(BUILD_B);

    const blocked = await run(f, b, RESET);
    expect(codeOf(blocked)).toBe("migration_reset_open_allocations");
    expect(await exists(f, "fixture_marker")).toBe(true);

    const allowed = await run(f, b, {
      ...RESET,
      MIGRATION_RESET_ABANDON_ALLOCATIONS: "test-fleet",
    });
    expect(allowed.error).toBeUndefined();
    const [reset] = lines(allowed, RESET_MARKER);
    expect(reset.abandonedAllocations).toEqual([
      {
        walletScope: wallet,
        cogniKey: expect.any(String),
        externalName: "dseq-777",
      },
    ]);
    expect(await exists(f, "akash_tx_allocations")).toBe(false);
    expect(await exists(f, "feature_b")).toBe(true);
  });

  it("accepts an earlier hash named in migrations/meta/accepted-hashes.json, and only there", async () => {
    const f = await fixture();
    await appliedA(f);
    // The same migration, edited only in a comment: its hash differs from the applied one.
    const edited: Build = [
      BASE_MIGRATION,
      { ...FEATURE_A, sql: `-- reworded\n${FEATURE_A.sql}` },
    ];
    const refused = await run(f, await folder(edited), {
      MIGRATION_DIVERGENCE: "refuse",
    });
    expect(codeOf(refused)).toBe("migration_history_unknown");

    const accepted = await folder(edited, {
      acceptedHashes: {
        accepted: [{ when: FEATURE_A.when, hashes: [sha(FEATURE_A.sql)] }],
      },
    });
    const ok = await run(f, accepted);
    expect(ok.error).toBeUndefined();
    expect(lines(ok, RESET_MARKER)).toEqual([]);

    const bad = await run(
      f,
      await folder(edited, {
        acceptedHashes: { accepted: [{ when: 5, hashes: ["x"] }] },
      })
    );
    expect(codeOf(bad)).toBe("migration_accepted_hashes_invalid");
  });
});
