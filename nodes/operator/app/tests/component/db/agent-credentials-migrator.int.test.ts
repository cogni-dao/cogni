// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/agent-credentials-migrator`
 * Purpose: Falsify the shipped migration runner's retained-data/session guards in isolated PostgreSQL.
 * Scope: Real child processes, native inspector and disposable databases; never drizzle-kit or a mocked guard.
 * Invariants: Real history is copied unchanged; fault controls and two-connection allowance exist ONLY in fixtures.
 * Side-effects: IO (CI-only testcontainers, child processes, temporary fixture folders).
 * Links: https://cognidao.org/work/items/story.5156 (migration-safe-v4)
 */

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  cp,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeExternalPrincipal } from "@cogni-dao/agent-grants";
import { runCredentialConformance } from "@cogni-dao/agent-grants/conformance";
import {
  agentRolesHasRoles,
  assertV1NotSuperseded,
  type CredentialSql,
  CredentialStoreUnavailableError,
  confirmCredential,
  createPostgresCredentialStore,
  hashAgentKey,
  upgradeSignedKey,
  verifyBearer,
} from "@cogni-dao/agent-grants/credentials";
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from "@testcontainers/postgresql";
import postgres, { type Sql } from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";

import {
  MIGRATION_RESET_MARKER,
  parseMigrationReceipt,
  parseMigrationReset,
} from "@/shared/migrations/migration-receipt";

const ROOT = resolve(
  fileURLToPath(new URL("../../../../../../", import.meta.url))
);
const RUNNER = join(ROOT, "scripts/db/migrate.mjs");
const FOLDER = join(
  ROOT,
  "nodes/operator/app/src/adapters/server/db/migrations"
);
const WHEN = 1794416513978;
const OLD_HASH =
  "e73dfd033ae61dab25b0d319f25f134f27e1fc802728a9a7c77ac9e1881e4f8d";
// Deliberately synthetic secrets. They are never included in assertion diffs.
const TOKEN_CANARY = "cogni_fixture_secret_story5156_never_log";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const HASH_CANARY = sha(TOKEN_CANARY);
type Entry = {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
};
type Fixture = {
  admin: Sql;
  service: Sql;
  app: Sql;
  url: string;
  name: string;
};

describe("actual operator migration runner", { timeout: 30_000 }, () => {
  let container: StartedPostgreSqlContainer;
  let control: Sql;
  let baseUrl: string;
  let temp: string;
  let pre63: string;
  /** The image folder as it stood at the 0063 authority: the scenarios' default, so 0063 is the ledger tip. */
  let through63: string;
  let journal: { entries: Entry[]; version: string; dialect: string };
  const nativeChunks: string[] = [];
  let nativeBytes = 0;
  const nativeLog = () => nativeChunks.join("");
  let service: Sql;
  let app: Sql;
  const clients = new Set<Sql>();
  const sharedClients = new Set<Sql>();
  const children = new Set<ReturnType<typeof spawn>>();
  const childCompletions = new Map<
    ReturnType<typeof spawn>,
    Promise<unknown>
  >();
  const childLabels = new Set<string>();
  const inspectors = new Set<WebSocket>();
  const users: string[] = [];
  let serial = 0;

  beforeAll(async () => {
    temp = await mkdtemp(join(tmpdir(), "story5156-runner-"));
    const real = JSON.parse(
      await readFile(join(FOLDER, "meta/_journal.json"), "utf8")
    ) as typeof journal;
    // The scenarios model the world through the 0063 authority and append their own fixture sentinels
    // after it. Real migrations after 0063 (0064 node_workload_stop and later) are outside them.
    journal = { ...real, entries: real.entries.filter((e) => e.when <= WHEN) };
    pre63 = await copyFolder(
      "pre63",
      journal.entries.filter((e) => e.when < WHEN)
    );
    through63 = await copyFolder("through63");
    container = await new PostgreSqlContainer("postgres:15-alpine")
      .withCommand([
        "postgres",
        "-c",
        "log_connections=on",
        "-c",
        "log_disconnections=on",
        "-c",
        "log_statement=all",
        "-c",
        "log_line_prefix=%a|%p| ",
      ])
      .start();
    (await container.logs()).on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      nativeChunks.push(text);
      nativeBytes += text.length;
      while (nativeBytes > 8_000_000 && nativeChunks.length > 1)
        nativeBytes -= nativeChunks.shift()?.length ?? 0;
    });
    baseUrl = container.getConnectionUri();
    control = postgres(baseUrl, {
      max: 1,
      connect_timeout: 5,
      connection: { statement_timeout: 5_000, lock_timeout: 2_000 },
    });
    // Private fixture identities, never copied from an environment. Two admitted
    // migration sessions are necessary to test advisory serialization itself.
    await control.unsafe(
      "CREATE ROLE app_operator LOGIN PASSWORD 'fixture' NOSUPERUSER NOBYPASSRLS"
    );
    await control.unsafe(
      "CREATE ROLE migration_operator LOGIN PASSWORD 'fixture' NOSUPERUSER NOBYPASSRLS IN ROLE app_operator CONNECTION LIMIT 2"
    );
    await control.unsafe(
      "CREATE ROLE service_operator LOGIN PASSWORD 'fixture' NOSUPERUSER BYPASSRLS"
    );
    const fresh = await fixture();
    const result = await run(fresh);
    expect(result.code, result.output).toBe(0);
    await fresh.admin.unsafe(
      "GRANT ALL ON ALL TABLES IN SCHEMA public TO service_operator, app_operator"
    );
    await fresh.admin.unsafe(
      "GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_operator, app_operator"
    );
    service = fresh.service;
    app = fresh.app;
    sharedClients.add(service);
    sharedClients.add(app);
    const receipt = parseMigrationReceipt(result.output);
    expect(receipt?.applied.filter((e) => e.appliedAtMs === WHEN)).toEqual([
      expect.objectContaining({
        hash: sha(
          await readFile(join(FOLDER, "0063_wet_midnight.sql"), "utf8")
        ),
      }),
    ]);
  }, 90_000);

  async function cleanupCase(injectedFailure?: () => Promise<void>) {
    const errors: unknown[] = [];
    const finalize = async (
      name: string,
      work: () => PromiseLike<unknown>,
      timeout = 1_000
    ) => {
      try {
        await phase(name, work, timeout);
      } catch (error) {
        errors.push(error);
      }
    };
    if (injectedFailure) await finalize("cleanup/control", injectedFailure);
    // Signal every owned group before awaiting any one launcher or its pipes.
    for (const child of children) {
      try {
        killGroup(child);
      } catch (error) {
        errors.push(error);
      }
    }
    await finalize("cleanup/inspectors", async () => {
      await Promise.all(
        [...inspectors].map(async (ws) => {
          if (ws.readyState === WebSocket.CLOSED) return;
          const closed = new Promise<void>((resolve) =>
            ws.once("close", () => resolve())
          );
          ws.terminate();
          await closed;
        })
      );
      inspectors.clear();
    });
    await finalize(
      "cleanup/children",
      async () => {
        await Promise.all(childCompletions.values());
        childCompletions.clear();
      },
      2_000
    );
    await finalize("cleanup/clients", async () => {
      await Promise.all(
        [...clients]
          .filter((c) => !sharedClients.has(c))
          .map(async (c) => {
            await c.end({ timeout: 1 });
            clients.delete(c);
          })
      );
    });
    await finalize(
      "cleanup/backends",
      async () => {
        if (control && childLabels.size)
          await until(
            async () =>
              control`SELECT pid FROM pg_stat_activity WHERE application_name=ANY(${[...childLabels]})`,
            (rows) => rows.length === 0,
            3_000
          );
        childLabels.clear();
      },
      3_500
    );
    nativeChunks.length = 0;
    nativeBytes = 0;
    if (errors.length)
      throw new AggregateError(errors, "fixture cleanup failed");
  }

  afterEach(async () => {
    await cleanupCase();
  }, 8_000);

  afterAll(async () => {
    const errors: unknown[] = [];
    const finalize = async (
      name: string,
      work: () => PromiseLike<unknown>,
      timeout = 5_000
    ) => {
      try {
        await phase(name, work, timeout);
      } catch (error) {
        errors.push(error);
      }
    };
    for (const child of children) {
      try {
        killGroup(child);
      } catch (error) {
        errors.push(error);
      }
    }
    await finalize("final/children", () =>
      Promise.all(childCompletions.values())
    );
    await finalize("final/clients", () =>
      Promise.all([...clients].map((c) => c.end({ timeout: 1 })))
    );
    await finalize("final/control", async () => {
      await control?.end({ timeout: 1 });
    });
    // bug.5657: stop is SIGKILL + remove-with-volumes on the runner's Docker daemon, observed at
    // 1.8-3.0s when healthy and past 5s on loaded runners. It owns no migration behavior, so its
    // budget is slack, not a 5s assertion; a real hang still fails at this deadline.
    await finalize(
      "final/container",
      async () => {
        await container?.stop();
      },
      30_000
    );
    await finalize("final/temp", async () => {
      if (temp) await rm(temp, { recursive: true, force: true });
    });
    if (errors.length)
      throw new AggregateError(errors, "fixture finalization failed");
  }, 60_000);

  function killGroup(child: ReturnType<typeof spawn>) {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }

  async function copyFolder(name: string, entries = journal.entries) {
    const folder = join(temp, name);
    await cp(FOLDER, folder, { recursive: true });
    await writeFile(
      join(folder, "meta/_journal.json"),
      JSON.stringify({ ...journal, entries })
    );
    return folder;
  }

  async function fixture(): Promise<Fixture> {
    const name = `runner_${++serial}`;
    await phase("fixture/create-database", () =>
      control.unsafe(`CREATE DATABASE "${name}" OWNER app_operator`)
    );
    const url = new URL(baseUrl);
    url.pathname = `/${name}`;
    const connect = (role: string, password: string) => {
      const u = new URL(url);
      u.username = role;
      u.password = password;
      const c = postgres(u.toString(), {
        max: 1,
        connect_timeout: 5,
        connection: { statement_timeout: 5_000, lock_timeout: 2_000 },
      });
      clients.add(c);
      return c;
    };
    const admin = postgres(url.toString(), {
      max: 1,
      connect_timeout: 5,
      connection: { statement_timeout: 5_000, lock_timeout: 2_000 },
    });
    clients.add(admin);
    const fixtureService = connect("service_operator", "fixture");
    const fixtureApp = connect("app_operator", "fixture");
    url.username = "migration_operator";
    url.password = "fixture";
    return {
      admin,
      service: fixtureService,
      app: fixtureApp,
      url: url.toString(),
      name,
    };
  }

  function start(
    f: Fixture,
    options: {
      folder?: string;
      node?: string | null;
      inspect?: boolean;
      shadow?: boolean;
      entrypoint?: string;
      env?: Record<string, string>;
    } = {}
  ) {
    const label = `story5156_${randomUUID().replaceAll("-", "")}`;
    childLabels.add(label);
    const url = new URL(f.url);
    url.searchParams.set("application_name", label);
    if (options.shadow)
      url.searchParams.set(
        "options",
        "-c search_path=shadow,pg_catalog,public"
      );
    const pnpm = process.env.npm_execpath;
    if (options.entrypoint && !pnpm)
      throw new Error(
        "supported-entrypoint fixture requires the pnpm launcher"
      );
    const args = options.entrypoint
      ? [pnpm as string, "-w", "run", options.entrypoint]
      : [
          ...(options.inspect ? ["--inspect-brk=127.0.0.1:0"] : []),
          RUNNER,
          options.folder ?? through63,
        ];
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      detached: true,
      env: {
        PATH: process.env.PATH,
        ...(options.node === null
          ? {}
          : { NODE_NAME: options.node ?? "operator" }),
        DATABASE_URL: url.toString(),
        ...options.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    let output = "";
    child.stdout?.on("data", (data: Buffer) => {
      output += data.toString();
    });
    child.stderr?.on("data", (data: Buffer) => {
      output += data.toString();
    });
    const timer = setTimeout(() => killGroup(child), 30_000);
    const done = new Promise<{ code: number | null; output: string }>(
      (resolveDone, reject) => {
        child.once("error", reject);
        child.once("close", (code) => {
          clearTimeout(timer);
          children.delete(child);
          resolveDone({ code, output });
        });
      }
    );
    childCompletions.set(
      child,
      done.catch(() => undefined)
    );
    return { child, label, done, output: () => output };
  }

  async function run(f: Fixture, folder = through63, node = "operator") {
    return start(f, { folder, node }).done;
  }

  async function readyBefore63(f: Fixture) {
    expect((await run(f, pre63, "fixture-pre63")).code).toBe(0);
  }

  async function until<T>(
    read: () => Promise<T>,
    accept: (value: T) => boolean,
    timeout = 8_000
  ): Promise<T> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const result = await read();
      if (accept(result)) return result;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("fixture observation deadline expired");
  }

  async function phase<T>(
    name: string,
    work: () => PromiseLike<T>,
    timeout = 8_000
  ): Promise<T> {
    const started = performance.now();
    const emit = (state: string, code?: string) =>
      process.stdout.write(
        `${JSON.stringify({ event: "migration.fixture.phase", case: expect.getState().currentTestName ?? "setup", phase: name, state, ms: Math.round(performance.now() - started), clients: clients.size, children: children.size, inspectors: inspectors.size, nativeBytes, ...(code ? { code } : {}) })}\n`
      );
    emit("started");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        Promise.resolve().then(work),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                Object.assign(new Error(`fixture phase deadline: ${name}`), {
                  code: "fixture_phase_timeout",
                })
              ),
            timeout
          );
        }),
      ]);
      emit("completed");
      return result;
    } catch (error) {
      const code =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string" &&
        /^[a-zA-Z0-9_]{1,64}$/.test(error.code)
          ? error.code
          : "fixture_phase_failed";
      emit("failed", code);
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function retained(f: Fixture) {
    const ledger =
      await f.admin`SELECT created_at, hash FROM drizzle.__drizzle_migrations ORDER BY created_at, hash`;
    const rows: Record<string, unknown> = {};
    for (const name of [
      "agent_credentials",
      "agent_principals",
      "agent_roles",
      "related",
      "user_bindings",
      "users",
    ]) {
      const [found] =
        await f.admin`SELECT pg_catalog.to_regclass(${`public.${name}`}) AS relation`;
      if (found?.relation)
        rows[name] = await f.admin.unsafe(
          `SELECT to_jsonb(t) AS row FROM public."${name}" t ORDER BY to_jsonb(t)::text`
        );
    }
    const definitions = await f.admin`
      SELECT c.conname, pg_catalog.pg_get_constraintdef(c.oid) AS definition
      FROM pg_catalog.pg_constraint c WHERE c.connamespace = 'public'::regnamespace ORDER BY c.conname`;
    return JSON.stringify({ ledger, rows, definitions });
  }

  async function refused(f: Fixture, code: string) {
    const before = await retained(f);
    const result = await run(f);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain(code);
    expect(result.output).not.toContain("✅");
    expect(result.output).not.toContain("fixture-retained");
    privateOutput(result.output);
    // Boolean comparison avoids leaking private fixture rows in a diff.
    expect((await retained(f)) === before).toBe(true);
  }

  function privateOutput(output: string, secrets: string[] = []) {
    // Keep actual credential material out of failed assertion diagnostics too.
    expect(
      [TOKEN_CANARY, HASH_CANARY, ...secrets].some((s) => output.includes(s))
    ).toBe(false);
    const receipt = JSON.stringify(parseMigrationReceipt(output));
    expect(
      [TOKEN_CANARY, HASH_CANARY, ...secrets].some((s) => receipt.includes(s))
    ).toBe(false);
  }

  async function seedRetained(f: Fixture, user = "history-user") {
    await f.admin`INSERT INTO users(id,name) VALUES (${user},'fixture'),('history-admin','fixture')`;
    await f.admin`INSERT INTO agent_principals(user_id,kind) VALUES (${user},'external')`;
    await f.admin`INSERT INTO user_bindings(id,user_id,provider,external_id) VALUES (${randomUUID()},${user},'github',${randomUUID()})`;
    await f.admin`INSERT INTO agent_roles(principal_user_id,scope,approved_by,granted_at) VALUES (${user},'fixture:read','history-admin',now())`;
    const active = randomUUID(),
      pending = randomUUID(),
      revoked = randomUUID();
    await f.admin`INSERT INTO agent_credentials(id,user_id,token_hash,created_from,expires_at,renew_until,confirmed_at)
      VALUES (${active},${user},${HASH_CANARY},'key_upgrade',now()+interval '1 day',now()+interval '2 days',now())`;
    await f.admin`INSERT INTO agent_credentials(id,user_id,token_hash,created_from,predecessor_id,expires_at,renew_until,pending_expires_at)
      VALUES (${pending},${user},${sha("pending-canary")},'rotation',${active},now()+interval '1 day',now()+interval '2 days',now()+interval '1 hour')`;
    await f.admin`INSERT INTO agent_credentials(id,user_id,token_hash,created_from,expires_at,renew_until,confirmed_at,revoked_at,revoked_reason,revoked_by)
      VALUES (${revoked},${user},${sha("revoked-canary")},'key_upgrade',now()+interval '1 day',now()+interval '2 days',now(),now(),${TOKEN_CANARY},'history-admin')`;
    await f.admin.unsafe(
      "CREATE TABLE related(id uuid PRIMARY KEY, credential_id uuid NOT NULL REFERENCES agent_credentials(id))"
    );
    for (const id of [active, pending, revoked])
      await f.admin`INSERT INTO related VALUES (${randomUUID()},${id})`;
    expect(
      await f.admin`SELECT agent_credential_state(c) AS state FROM agent_credentials c ORDER BY state`
    ).toEqual([
      { state: "active" },
      { state: "pending" },
      { state: "revoked" },
    ]);
    return { active, pending, revoked };
  }

  it("refuses a populated draft plus inbound FK without touching data/history", async () => {
    const f = await fixture();
    await readyBefore63(f);
    await f.admin.unsafe(
      "CREATE TABLE agent_credentials(id integer PRIMARY KEY, secret_hash text); INSERT INTO agent_credentials VALUES (1,'fixture-retained'); CREATE TABLE related(id integer REFERENCES agent_credentials); INSERT INTO related VALUES(1)"
    );
    await refused(f, "migration_authority_collision");
  });

  it.each([
    "db:migrate",
    "db:migrate:dev",
    "db:migrate:test",
    "db:migrate:direct",
    "db:migrate:container",
    "db:migrate:operator:container",
  ])("supported %s refuses a retained pending collision with its inbound FK", async (entrypoint) => {
    const f = await fixture();
    await readyBefore63(f);
    await f.admin.unsafe(
      "CREATE TABLE agent_credentials(id integer PRIMARY KEY, secret_hash text); INSERT INTO agent_credentials VALUES (1,'fixture-retained'); CREATE TABLE related(id integer REFERENCES agent_credentials); INSERT INTO related VALUES(1)"
    );
    const before = await retained(f);
    // Run the actual package script and its dotenv/alias chain. The fixture DSN
    // is inherited; dotenv's non-override behavior must not replace it.
    const result = await start(f, { entrypoint }).done;
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("migration_authority_collision");
    expect(result.output).not.toContain("✅");
    privateOutput(result.output, ["fixture-retained"]);
    // Includes complete public rows, inbound FK definitions and native ledger.
    expect((await retained(f)) === before).toBe(true);
  });

  it("reaps a cancelled supported alias and completes cleanup after a finalizer fails", async () => {
    const f = await fixture();
    await f.admin`SELECT pg_catalog.pg_advisory_lock(${0x436f676e6901n})`;
    const running = start(f, { entrypoint: "db:migrate" });
    await until(
      () =>
        control`SELECT pid, wait_event FROM pg_stat_activity WHERE application_name=${running.label}`,
      (rows) => rows.length === 1 && rows[0]?.wait_event === "advisory"
    );
    expect(running.child.exitCode).toBeNull();
    const started = performance.now();
    await expect(
      cleanupCase(async () => {
        throw new Error("fixture finalizer control");
      })
    ).rejects.toThrow("fixture cleanup failed");
    expect(performance.now() - started).toBeLessThan(7_000);
    const result = await running.done;
    expect(result.code).toBeNull();
    expect(running.child.stdout?.closed).toBe(true);
    expect(running.child.stderr?.closed).toBe(true);
    expect(clients.has(f.admin)).toBe(false);
    expect(
      await control`SELECT pid FROM pg_stat_activity WHERE application_name=${running.label}`
    ).toHaveLength(0);
  });

  it("refuses canonical populated collisions before lifecycle mutation", async () => {
    const f = await fixture();
    expect((await run(f)).code).toBe(0);
    await seedRetained(f, "retained-user");
    await f.admin`DELETE FROM drizzle.__drizzle_migrations WHERE created_at=${WHEN}`;
    await refused(f, "migration_authority_collision");
  });

  it.each([
    "agent_principals",
    "agent_roles",
    "agent_credentials",
  ])("refuses even an empty %s relation", async (table) => {
    const f = await fixture();
    await readyBefore63(f);
    await f.admin.unsafe(`CREATE TABLE "${table}"(id integer)`);
    await refused(f, "migration_authority_collision");
  });

  it.each([
    "agent_credential_state",
    "agent_principals_refuse_wallet_binding",
    "agent_credentials_require_external_principal",
  ])("preserves a replaceable %s function", async (name) => {
    const f = await fixture();
    await readyBefore63(f);
    await f.admin.unsafe(
      `CREATE FUNCTION public.${name}() RETURNS text LANGUAGE sql AS $$ SELECT 'retained'::text $$`
    );
    const before =
      await f.admin`SELECT pg_get_functiondef(p.oid) AS definition FROM pg_proc p WHERE p.proname=${name}`;
    await refused(f, "migration_authority_collision");
    expect(
      await f.admin`SELECT pg_get_functiondef(p.oid) AS definition FROM pg_proc p WHERE p.proname=${name}`
    ).toEqual(before);
  });

  it("preserves the exact wallet trigger collision", async () => {
    const f = await fixture();
    await readyBefore63(f);
    await f.admin.unsafe(
      "CREATE FUNCTION fixture_wallet() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$; CREATE TRIGGER agent_principals_no_wallet_binding BEFORE INSERT ON user_bindings FOR EACH ROW EXECUTE FUNCTION fixture_wallet()"
    );
    const before =
      await f.admin`SELECT pg_get_triggerdef(oid) AS definition FROM pg_trigger WHERE tgname='agent_principals_no_wallet_binding'`;
    await refused(f, "migration_authority_collision");
    expect(
      await f.admin`SELECT pg_get_triggerdef(oid) AS definition FROM pg_trigger WHERE tgname='agent_principals_no_wallet_binding'`
    ).toEqual(before);
  });

  it.each([
    OLD_HASH,
    "current",
  ])("skips and preserves the accepted %s history exactly", async (hash) => {
    const f = await fixture();
    expect((await run(f)).code).toBe(0);
    if (hash === OLD_HASH)
      await f.admin`UPDATE drizzle.__drizzle_migrations SET hash=${hash} WHERE created_at=${WHEN}`;
    await seedRetained(f);
    const before = await retained(f);
    const result = await run(f);
    expect(result.code, result.output).toBe(0);
    expect((await retained(f)) === before).toBe(true);
    privateOutput(result.output);
    await f.admin.unsafe(
      "GRANT ALL ON ALL TABLES IN SCHEMA public TO service_operator"
    );
    const live = createPostgresCredentialStore(
      f.service as unknown as CredentialSql,
      { hasRoles: agentRolesHasRoles(f.service as unknown as CredentialSql) }
    );
    // Exercise a separate user after preserving all retained credentials/FKs.
    await f.admin`INSERT INTO users(id,name) VALUES ('new-upgrade-user','fixture')`;
    await writeExternalPrincipal(f.admin, "new-upgrade-user");
    const key = await upgradeSignedKey(live, { userId: "new-upgrade-user" });
    if (!key.ok) throw new Error("historical fixture upgrade failed");
    expect(
      (await confirmCredential(live, { credentialId: key.credentialId })).ok
    ).toBe(true);
    expect(await verifyBearer(live, key.apiKey)).toMatchObject({ ok: true });
    const afterUpgrade = await retained(f);
    const subsequent = await run(f);
    expect(subsequent.code).toBe(0);
    expect((await retained(f)) === afterUpgrade).toBe(true);
    privateOutput(subsequent.output, [
      key.apiKey,
      await hashAgentKey(key.apiKey),
    ]);
    expect(
      await f.admin`SELECT principal_user_id,scope FROM agent_roles`
    ).toEqual([{ principal_user_id: "history-user", scope: "fixture:read" }]);
    expect(
      parseMigrationReceipt(result.output)?.applied.find(
        (e) => e.appliedAtMs === WHEN
      )?.hash
    ).toBe(
      hash === OLD_HASH
        ? OLD_HASH
        : sha(await readFile(join(FOLDER, "0063_wet_midnight.sql"), "utf8"))
    );
  });

  it.each([
    "active",
    "pending",
    "revoked",
    "related",
  ] as const)("retention comparison detects loss of seeded %s rows", async (kind) => {
    const f = await fixture();
    expect((await run(f)).code).toBe(0);
    const ids = await seedRetained(f);
    const before = await retained(f);
    if (kind === "related") await f.admin`DELETE FROM related`;
    else {
      await f.admin`DELETE FROM related WHERE credential_id=${ids[kind]}`;
      if (kind === "active")
        await f.admin`UPDATE agent_credentials SET predecessor_id=NULL WHERE predecessor_id=${ids.active}`;
      await f.admin`DELETE FROM agent_credentials WHERE id=${ids[kind]}`;
    }
    expect((await retained(f)) === before).toBe(false);
  });

  it("refuses a genuinely known later sentinel when the exact0063 row is absent", async () => {
    const f = await fixture();
    await readyBefore63(f);
    const sentinel = {
      idx: 64,
      version: "7",
      when: WHEN + 1,
      tag: "0064_fixture_sentinel",
      breakpoints: true,
    };
    const folder = await copyFolder("sentinel", [...journal.entries, sentinel]);
    const sql = "SELECT 1;\n";
    await writeFile(join(folder, `${sentinel.tag}.sql`), sql);
    await f.admin`INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES (${sha(sql)},${sentinel.when})`;
    const before = await retained(f);
    const result = await run(f, folder);
    expect(result.output).toContain("migration_authority_row_missing");
    expect(result.code).not.toBe(0);
    expect((await retained(f)) === before).toBe(true);
  });

  it.each([
    "unknown_hash",
    "unknown_time",
    "duplicate",
    "null_time",
    "unsafe_time",
    "negative_time",
  ])("refuses decisive malformed/unknown ledger: %s", async (kind) => {
    const f = await fixture();
    expect((await run(f)).code).toBe(0);
    if (kind === "unknown_hash")
      await f.admin`UPDATE drizzle.__drizzle_migrations SET hash=${"0".repeat(64)} WHERE created_at=${WHEN}`;
    if (kind === "unknown_time")
      await f.admin`INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES (${"0".repeat(64)},${WHEN + 1})`;
    if (kind === "duplicate")
      await f.admin`INSERT INTO drizzle.__drizzle_migrations(hash,created_at) SELECT hash,created_at FROM drizzle.__drizzle_migrations WHERE created_at=${WHEN}`;
    if (kind === "null_time")
      await f.admin`INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES (${"0".repeat(64)},NULL)`;
    if (kind === "unsafe_time")
      await f.admin`INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES (${"0".repeat(64)},'9007199254740993')`;
    if (kind === "negative_time")
      await f.admin.unsafe(
        "DELETE FROM drizzle.__drizzle_migrations; INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES (repeat('0',64),-1)"
      );
    await refused(f, "migration_history_");
  });

  it("does not turn a ledger permission error into a fresh database", async () => {
    const f = await fixture();
    await readyBefore63(f);
    await f.admin`ALTER TABLE drizzle.__drizzle_migrations OWNER TO ${f.admin(container.getUsername())}`;
    await f.admin.unsafe(
      "REVOKE ALL ON drizzle.__drizzle_migrations FROM PUBLIC,app_operator,migration_operator"
    );
    await refused(f, "42501");
  });

  it("refuses unavailable public without treating retained history as fresh", async () => {
    const f = await fixture();
    await readyBefore63(f);
    await f.admin`ALTER SCHEMA public OWNER TO ${f.admin(container.getUsername())}`;
    await f.admin.unsafe(
      "REVOKE ALL ON SCHEMA public FROM PUBLIC,app_operator,migration_operator,pg_database_owner"
    );
    await refused(f, "migration_namespace_invalid");
  });

  it("keeps credential token/hash canaries out of diagnostics, success and receipt", async () => {
    const f = await fixture();
    expect((await run(f)).code).toBe(0);
    await seedRetained(f);
    const success = await run(f);
    expect(success.code).toBe(0);
    expect(parseMigrationReceipt(success.output)).not.toBeNull();
    privateOutput(success.output);
    await f.admin`DELETE FROM drizzle.__drizzle_migrations WHERE created_at=${WHEN}`;
    await refused(f, "migration_authority_collision");
    // A failing query can contain secrets in its text and driver diagnostics.
    const clean = await fixture();
    await readyBefore63(clean);
    const entry = {
      idx: 64,
      version: "7",
      when: WHEN + 1,
      tag: "0064_fixture_private_error",
      breakpoints: true,
    };
    const folder = await copyFolder("private_error", [
      ...journal.entries,
      entry,
    ]);
    await writeFile(
      join(folder, `${entry.tag}.sql`),
      `DO $$ BEGIN RAISE EXCEPTION '${TOKEN_CANARY}:${HASH_CANARY}'; END $$;`
    );
    const failure = await run(clean, folder);
    expect(failure.code).not.toBe(0);
    expect(failure.output).toContain("P0001");
    privateOutput(failure.output);
  });

  // The production file is not patched and has no fault flag. Inspector controls
  // only the real child process in CI, at its awaited preflight/migrate seam.
  async function paused(
    f: Fixture,
    shadow = true,
    boundary = "await migrate(drizzle(sql)"
  ) {
    const running = start(f, { inspect: true, shadow });
    const output = await until(
      async () => running.output(),
      (s) => /ws:\/\/127\.0\.0\.1:\d+\/[\w-]+/.test(s)
    );
    const url = output.match(/ws:\/\/127\.0\.0\.1:\d+\/[\w-]+/)?.[0];
    if (!url) throw new Error("inspector URL missing");
    const ws = new WebSocket(url);
    inspectors.add(ws);
    ws.on("error", () => {
      /* pending RPCs fail on close; open errors reject once() */
    });
    await phase(
      "inspector/open",
      () => once(ws, "open").then(() => undefined),
      5_000
    );
    let id = 0;
    type Reply = {
      id?: number;
      result?: Record<string, unknown>;
      error?: { message: string };
      method?: string;
      params?: {
        hitBreakpoints?: string[];
        callFrames?: { callFrameId: string }[];
      };
    };
    const pending = new Map<
      number,
      {
        resolve: (value: Record<string, unknown>) => void;
        reject: (error: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    >();
    const events: Reply[] = [];
    ws.on("message", (raw) => {
      const msg: Reply = JSON.parse(raw.toString());
      if (msg.id !== undefined) {
        const request = pending.get(msg.id);
        pending.delete(msg.id);
        if (request) clearTimeout(request.timer);
        if (msg.error) request?.reject(new Error(msg.error.message));
        else request?.resolve(msg.result ?? {});
      } else events.push(msg);
    });
    ws.on("close", () => {
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error("inspector closed"));
      }
      pending.clear();
    });
    const send = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<Record<string, unknown>>((resolveReply, reject) => {
        const n = ++id;
        const timer = setTimeout(() => {
          pending.delete(n);
          reject(new Error(`fixture inspector deadline: ${method}`));
        }, 3_000);
        pending.set(n, { resolve: resolveReply, reject, timer });
        ws.send(JSON.stringify({ id: n, method, params }));
      });
    await send("Debugger.enable");
    const source = await readFile(RUNNER, "utf8");
    const lineNumber = source
      .split("\n")
      .findIndex((line) => line.includes(boundary));
    const breakpoint = await send("Debugger.setBreakpointByUrl", {
      url: pathToFileURL(RUNNER).href,
      lineNumber,
    });
    await send("Runtime.runIfWaitingForDebugger");
    async function pausedAt(breakpointId: string): Promise<string> {
      const frame = await until(
        async () => {
          const event = events.find((e) => e.method === "Debugger.paused");
          if (!event) return null;
          events.splice(events.indexOf(event), 1);
          if (event.params?.hitBreakpoints?.includes(breakpointId)) {
            const id = event.params.callFrames?.[0]?.callFrameId;
            if (!id) throw new Error("fixture native call frame missing");
            return id;
          }
          await send("Debugger.resume");
          return null;
        },
        (value) => value !== null
      );
      if (!frame) throw new Error("fixture breakpoint not observed");
      return frame;
    }
    const callFrameId = await pausedAt(String(breakpoint.breakpointId));
    let closeBreakpoint: string | undefined;
    return {
      ...running,
      // Deliberately defeat the native close fence ONLY through this fixture's
      // debugger. The reconnecting control executes the very same runner bytes.
      disableCloseFence: async () => {
        const reply = await send("Debugger.evaluateOnCallFrame", {
          callFrameId,
          expression: "protectedSession = false",
          returnByValue: true,
        });
        if (reply.exceptionDetails)
          throw new Error("fixture fence control failed");
      },
      prepareNativeLoss: async () => {
        // Native reserve is fixture synchronization ONLY. Drizzle still receives
        // the original root client, not the reserved handle (which lacks begin).
        // With max:1 and this idle connection reserved, its next root query must
        // queue until actual onclose; it cannot race an old socket submission.
        const reservation = await send("Debugger.evaluateOnCallFrame", {
          callFrameId,
          expression: "sql.reserve()",
        });
        const objectId = (
          reservation.result as { objectId?: string } | undefined
        )?.objectId;
        if (reservation.exceptionDetails || !objectId)
          throw new Error("fixture native reservation failed");
        const properties = await send("Runtime.getProperties", { objectId });
        const internals = properties.internalProperties as
          | { name: string; value?: { value?: unknown } }[]
          | undefined;
        expect(
          internals?.find((p) => p.name === "[[PromiseState]]")?.value?.value
        ).toBe("fulfilled");
        const nativeUrl = pathToFileURL(
          await realpath(join(ROOT, "node_modules/postgres/src/index.js"))
        ).href;
        const nativeSource = await readFile(fileURLToPath(nativeUrl), "utf8");
        const closeLine = nativeSource
          .split("\n")
          .findIndex((line) =>
            line.includes("options.onclose && options.onclose(c.id)")
          );
        if (closeLine < 0) throw new Error("fixture native close seam changed");
        const bp = await send("Debugger.setBreakpointByUrl", {
          url: nativeUrl,
          lineNumber: closeLine,
        });
        closeBreakpoint = String(bp.breakpointId);
      },
      resumeToNativeClose: async () => {
        if (!closeBreakpoint)
          throw new Error("fixture native close breakpoint missing");
        await send("Debugger.resume");
        const frame = await pausedAt(closeBreakpoint);
        const observed = await send("Debugger.evaluateOnCallFrame", {
          callFrameId: frame,
          expression:
            "({queued:queries.length,closed:closed.length,released:c.reserved===null})",
          returnByValue: true,
        });
        if (observed.exceptionDetails)
          throw new Error("fixture native close observation failed");
        const state = (
          observed.result as
            | { value?: { queued: number; closed: number; released: boolean } }
            | undefined
        )?.value;
        expect(state?.released).toBe(true);
        expect(state?.closed).toBe(1);
        expect(state?.queued).toBeGreaterThan(0);
      },
      resume: async () => {
        await send("Debugger.resume");
        ws.close();
      },
      detach: () => ws.close(),
    };
  }

  async function shadow(f: Fixture) {
    await f.admin.unsafe(
      "CREATE SCHEMA shadow AUTHORIZATION app_operator; CREATE TABLE shadow.agent_credentials(id integer PRIMARY KEY, marker text); INSERT INTO shadow.agent_credentials VALUES(1,'must-survive'); CREATE TABLE shadow.related(id integer PRIMARY KEY, credential_id integer NOT NULL, payload text NOT NULL, CONSTRAINT shadow_related_credential_fk FOREIGN KEY(credential_id) REFERENCES shadow.agent_credentials(id)); INSERT INTO shadow.related VALUES(1,1,'retained-dependent-one'),(2,1,'retained-dependent-two'); ALTER TABLE shadow.agent_credentials OWNER TO app_operator; ALTER TABLE shadow.related OWNER TO app_operator; CREATE TABLE shadow.calls(name text); GRANT ALL ON ALL TABLES IN SCHEMA shadow TO migration_operator"
    );
    await f.admin.unsafe(
      "CREATE FUNCTION shadow.pg_advisory_lock(bigint) RETURNS void LANGUAGE plpgsql AS $$ BEGIN INSERT INTO shadow.calls VALUES('lock'); END $$; CREATE FUNCTION shadow.pg_advisory_unlock(bigint) RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN INSERT INTO shadow.calls VALUES('unlock'); RETURN true; END $$"
    );
  }

  async function retainedShadow(f: Fixture) {
    const credentials =
      await f.admin`SELECT to_jsonb(c) AS row FROM shadow.agent_credentials c ORDER BY id`;
    const dependents =
      await f.admin`SELECT to_jsonb(d) AS row FROM shadow.related d ORDER BY id`;
    const definitions = await f.admin`
      SELECT c.oid,c.conname,c.conrelid::regclass::text AS owner,c.confrelid::regclass::text AS target,
        pg_catalog.pg_get_constraintdef(c.oid) AS definition,c.convalidated,c.confupdtype,c.confdeltype
      FROM pg_catalog.pg_constraint c WHERE c.conrelid IN ('shadow.agent_credentials'::regclass,'shadow.related'::regclass)
      ORDER BY c.conname`;
    expect(
      definitions.find((d) => d.conname === "shadow_related_credential_fk")
    ).toMatchObject({
      owner: "shadow.related",
      target: "shadow.agent_credentials",
      definition:
        "FOREIGN KEY (credential_id) REFERENCES shadow.agent_credentials(id)",
      convalidated: true,
      confupdtype: "a",
      confdeltype: "a",
    });
    return JSON.stringify({ credentials, dependents, definitions });
  }

  it.each([
    null,
    "foreign-node",
  ])("refuses missing/wrong node identity %s before migrating operator history", async (node) => {
    const f = await fixture();
    await readyBefore63(f);
    const before = await retained(f);
    const result = await start(f, { node }).done;
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("migration_authority_artifact_invalid");
    expect(result.output).not.toContain("✅");
    expect((await retained(f)) === before).toBe(true);
  });

  it("refuses a populated public collision with shadow-first input and preserves BOTH namespaces", async () => {
    const f = await fixture();
    expect((await run(f)).code).toBe(0);
    await seedRetained(f, "public-shadow-collision");
    await f.admin`DELETE FROM drizzle.__drizzle_migrations WHERE created_at=${WHEN}`;
    await shadow(f);
    const beforePublic = await retained(f),
      beforeShadow = await retainedShadow(f);
    const result = await start(f, { shadow: true }).done;
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("migration_authority_collision");
    expect(result.output).not.toContain("✅");
    privateOutput(result.output);
    expect((await retained(f)) === beforePublic).toBe(true);
    expect((await retainedShadow(f)) === beforeShadow).toBe(true);
    expect(await f.admin`SELECT count(*)::int AS n FROM shadow.calls`).toEqual([
      { n: 0 },
    ]);
  });

  function runnerRecords(label: string) {
    const records: { pid: number; message: string }[] = [];
    let current: (typeof records)[number] | undefined;
    for (const line of nativeLog().split("\n")) {
      // Prefix fields ONLY: observer statements/bind values may contain label.
      const m = /^([^|]*)\|(\d+)\| (.*)$/.exec(line);
      if (m) {
        current =
          m[1] === label
            ? { pid: Number(m[2]), message: m[3] ?? "" }
            : undefined;
        if (current) records.push(current);
      } else if (current && line.startsWith("\t")) {
        // Native text logs indent multiline SQL continuations. They inherit
        // only the preceding exact application-name header, never query text.
        current.message += `\n${line}`;
      } else current = undefined;
    }
    return records;
  }

  async function terminalRunnerRecords(label: string, firstPid: number) {
    await until(
      async () => runnerRecords(label),
      (records) =>
        records.some(
          (r) =>
            r.pid === firstPid &&
            /FATAL:.*terminating connection/.test(r.message)
        ) &&
        records.some(
          (r) => r.pid === firstPid && /LOG:.*disconnection:/.test(r.message)
        )
    );
    // This barrier is emitted after the child closes. Await its native log so
    // the collected stream includes preceding replacement/DDL records as well.
    const barrier = `story5156_log_barrier_${randomUUID().replaceAll("-", "")}`;
    await control.unsafe(`SELECT 1 /* ${barrier} */`);
    await until(async () => nativeLog().includes(barrier), Boolean);
    const records = runnerRecords(label);
    const pids = new Set(records.map((r) => r.pid));
    return until(
      async () => runnerRecords(label),
      (complete) =>
        [...pids].every((pid) =>
          complete.some(
            (r) => r.pid === pid && /LOG:.*disconnection:/.test(r.message)
          )
        )
    );
  }

  function qualifyLostSession(
    records: ReturnType<typeof runnerRecords>,
    firstPid: number
  ) {
    expect(
      records.some(
        (r) =>
          r.pid === firstPid &&
          r.message.includes("pg_catalog.pg_advisory_lock")
      )
    ).toBe(true);
    expect(
      records.some(
        (r) =>
          r.pid === firstPid &&
          r.message.includes("SET search_path TO public, pg_temp")
      )
    ).toBe(true);
    expect([...new Set(records.map((r) => r.pid))]).toEqual([firstPid]);
    expect(
      records.some((r) =>
        /DROP TABLE|CREATE SCHEMA IF NOT EXISTS/.test(r.message)
      )
    ).toBe(false);
  }

  it("fails closed on IDLE loss before migrate, never reconnects destructive work, then safely retries", async () => {
    const f = await fixture();
    await readyBefore63(f);
    await shadow(f);
    const before = await retained(f);
    const shadowBefore = await retainedShadow(f);
    const child = await paused(f);
    try {
      await phase("safe-loss/native-reservation", child.prepareNativeLoss);
      const rows =
        await control`SELECT pid,state FROM pg_stat_activity WHERE application_name=${child.label}`;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.state).toBe("idle");
      await control`SELECT pg_terminate_backend(${rows[0]?.pid})`;
      await until(
        async () =>
          control`SELECT pid FROM pg_stat_activity WHERE application_name=${child.label}`,
        (r) => r.length === 0
      );
      await phase("safe-loss/native-close", child.resumeToNativeClose);
      await child.resume();
      const result = await child.done;
      expect(result.code).not.toBe(0);
      expect(result.output).toContain("migration_session_lost");
      expect(result.output).not.toContain("✅");
      expect((await retained(f)) === before).toBe(true);
      expect((await retainedShadow(f)) === shadowBefore).toBe(true);
      expect(
        await f.admin`SELECT marker FROM shadow.agent_credentials`
      ).toEqual([{ marker: "must-survive" }]);
      // Durable native statement/connection stream, not a point-in-time PID check.
      const records = await terminalRunnerRecords(
        child.label,
        Number(rows[0]?.pid)
      );
      // Observer bind logging contains this label too, under a different
      // application field. It must not enter the runner's session evidence.
      expect(
        nativeLog()
          .split("\n")
          .some(
            (line) =>
              line.includes(child.label) && !line.startsWith(`${child.label}|`)
          )
      ).toBe(true);
      qualifyLostSession(records, Number(rows[0]?.pid));
      const retry = await start(f, { shadow: true }).done;
      expect(retry.code, retry.output).toBe(0);
      expect((await retainedShadow(f)) === shadowBefore).toBe(true);
      expect(
        await f.admin`SELECT count(*)::int AS n FROM shadow.calls`
      ).toEqual([{ n: 0 }]);
      expect(
        await f.admin`SELECT marker FROM shadow.agent_credentials`
      ).toEqual([{ marker: "must-survive" }]);
    } finally {
      child.detach();
    }
  }, 45_000);

  it("rejects a reconnecting actual-runner control using the SAME native loss qualifier", async () => {
    const f = await fixture();
    await readyBefore63(f);
    await shadow(f);
    const child = await paused(f);
    try {
      await child.disableCloseFence();
      await phase("unsafe-loss/native-reservation", child.prepareNativeLoss);
      const [row] =
        await control`SELECT pid,state FROM pg_stat_activity WHERE application_name=${child.label}`;
      expect(row?.state).toBe("idle");
      const firstPid = Number(row?.pid);
      await control`SELECT pg_terminate_backend(${firstPid})`;
      await until(
        async () =>
          control`SELECT pid FROM pg_stat_activity WHERE application_name=${child.label}`,
        (r) => r.length === 0
      );
      await phase("unsafe-loss/native-close", child.resumeToNativeClose);
      await child.resume();
      await child.done;
      const records = await terminalRunnerRecords(child.label, firstPid);
      expect(new Set(records.map((r) => r.pid)).size).toBeGreaterThan(1);
      expect(
        records.some(
          (r) => r.pid !== firstPid && /execute|statement:/.test(r.message)
        )
      ).toBe(true);
      // DROP must complete far enough for the following native CREATE to run;
      // a replacement PID or failed ownership check alone is not this control.
      const drop = records.findIndex(
        (r) =>
          r.pid !== firstPid &&
          /(?:execute[^:]*:|statement:)[\s\S]*DROP TABLE IF EXISTS "agent_credentials"/.test(
            r.message
          )
      );
      const create = records.findIndex(
        (r) =>
          r.pid !== firstPid &&
          /(?:execute[^:]*:|statement:)\s*CREATE TABLE "agent_credentials"/.test(
            r.message
          )
      );
      expect(drop).toBeGreaterThanOrEqual(0);
      expect(create).toBeGreaterThan(drop);
      expect(() => qualifyLostSession(records, firstPid)).toThrow();
    } finally {
      child.detach();
    }
  }, 45_000);

  it("admits TWO runners and proves native advisory waiting despite shadow functions", async () => {
    const f = await fixture();
    await readyBefore63(f);
    await shadow(f);
    const first = await paused(f);
    const second = start(f, { shadow: true });
    try {
      const admitted = await until(
        async () =>
          control`SELECT pid,wait_event FROM pg_stat_activity WHERE application_name IN (${first.label},${second.label})`,
        (r) => r.length === 2 && r.some((x) => x.wait_event === "advisory")
      );
      expect(admitted).toHaveLength(2);
      await first.resume();
      expect((await first.done).code).toBe(0);
      const result = await second.done;
      expect(result.code, result.output).toBe(0);
      expect(
        await f.admin`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations WHERE created_at=${WHEN}`
      ).toEqual([{ n: 1 }]);
      expect(
        await f.admin`SELECT count(*)::int AS n FROM shadow.calls`
      ).toEqual([{ n: 0 }]);
      // C1: counters prove no shadow invocation, NOT unlock spelling.
      // Explicit pg_catalog unlock qualification remains an implementation review gate.
    } finally {
      first.detach();
    }
  }, 45_000);

  it("rolls back a failing pending batch and succeeds on a safe fresh-process retry", async () => {
    const f = await fixture();
    await readyBefore63(f);
    const sentinel = {
      idx: 64,
      version: "7",
      when: WHEN + 1,
      tag: "0064_fixture_failure",
      breakpoints: true,
    };
    const folder = await copyFolder("failure", [...journal.entries, sentinel]);
    await writeFile(
      join(folder, `${sentinel.tag}.sql`),
      "CREATE TABLE fixture_partial(id integer); SELECT 1/0;"
    );
    const before = await retained(f);
    expect((await run(f, folder)).code).not.toBe(0);
    expect((await retained(f)) === before).toBe(true);
    expect(
      await f.admin`SELECT to_regclass('public.agent_credentials') AS relation, to_regclass('public.fixture_partial') AS partial`
    ).toEqual([{ relation: null, partial: null }]);
    expect((await run(f)).code).toBe(0);
  });

  it("interruption rolls back a real pending transaction and fresh retry reobserves", async () => {
    const f = await fixture();
    await readyBefore63(f);
    const entry = {
      idx: 64,
      version: "7",
      when: WHEN + 1,
      tag: "0064_fixture_sleep",
      breakpoints: true,
    };
    const folder = await copyFolder("interrupted", [...journal.entries, entry]);
    await writeFile(
      join(folder, `${entry.tag}.sql`),
      "CREATE TABLE fixture_partial(id integer); SELECT pg_sleep(30);"
    );
    const before = await retained(f);
    const child = start(f, { folder });
    const active = await until(
      async () =>
        control`SELECT pid FROM pg_stat_activity WHERE application_name=${child.label} AND wait_event='PgSleep'`,
      (r) => r.length === 1
    );
    child.child.kill("SIGKILL");
    await control`SELECT pg_terminate_backend(${active[0]?.pid})`;
    await child.done;
    await until(
      async () =>
        control`SELECT pid FROM pg_stat_activity WHERE application_name=${child.label}`,
      (r) => r.length === 0
    );
    expect((await retained(f)) === before).toBe(true);
    expect((await run(f)).code).toBe(0);
  }, 45_000);

  it("fresh failing chain leaves tracking bootstrap but no application batch or ledger entries", async () => {
    const f = await fixture();
    const entry = {
      idx: 64,
      version: "7",
      when: WHEN + 1,
      tag: "0064_fixture_bootstrap_failure",
      breakpoints: true,
    };
    const folder = await copyFolder("bootstrap_failure", [
      ...journal.entries,
      entry,
    ]);
    await writeFile(join(folder, `${entry.tag}.sql`), "SELECT 1/0;");
    const result = await run(f, folder);
    expect(result.code).not.toBe(0);
    expect(
      await f.admin`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`
    ).toEqual([{ n: 0 }]);
    expect(
      await f.admin`SELECT to_regclass('public.users') AS relation`
    ).toEqual([{ relation: null }]);
  });

  it("postcommit ledger failure suppresses success without pretending DDL rolled back", async () => {
    const f = await fixture();
    await readyBefore63(f);
    const child = await paused(
      f,
      false,
      "if (artifact) await authorityPostcheck"
    );
    try {
      await f.admin`UPDATE drizzle.__drizzle_migrations SET hash=${"0".repeat(64)} WHERE created_at=${WHEN}`;
      await child.resume();
      const result = await child.done;
      expect(result.code).not.toBe(0);
      expect(result.output).not.toContain("✅");
      expect(
        await f.admin`SELECT to_regclass('public.agent_credentials') IS NOT NULL AS present`
      ).toEqual([{ present: true }]);
      expect(
        await f.admin`SELECT hash FROM drizzle.__drizzle_migrations WHERE created_at=${WHEN}`
      ).toEqual([{ hash: "0".repeat(64) }]);
    } finally {
      child.detach();
    }
  }, 45_000);

  it("receipt failure stays best effort and cannot supply required release evidence", async () => {
    const f = await fixture();
    await readyBefore63(f);
    const child = await paused(f, false, "await reportReceipt(sql");
    try {
      await f.admin`ALTER TABLE drizzle.__drizzle_migrations OWNER TO ${f.admin(container.getUsername())}`;
      await f.admin.unsafe(
        "REVOKE ALL ON drizzle.__drizzle_migrations FROM PUBLIC,app_operator,migration_operator"
      );
      await child.resume();
      const result = await child.done;
      expect(result.code).toBe(0);
      expect(parseMigrationReceipt(result.output)).toBeNull();
      expect(result.output).toContain("migration receipt not emitted");
    } finally {
      child.detach();
    }
  }, 45_000);

  // Fixed obligations of exercised 0063, not a runtime schema compiler. Native
  // definitions below are qualified on the ACTUAL-runner database and reused by
  // independent one-fault controls. No counts stand in for identity/definition.
  async function qualifySchema(db: Sql) {
    const tables = ["agent_credentials", "agent_principals", "agent_roles"];
    const normalize = (s: string | null) =>
      s
        ?.replaceAll('"', "")
        .replaceAll("public.", "")
        .replaceAll(/\s+/g, " ")
        .trim() ?? null;
    const rows = await db`
      SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_catalog.pg_class
      WHERE relnamespace='public'::regnamespace AND relname=ANY(${tables}) ORDER BY relname`;
    expect(rows, "RLS obligations").toEqual(
      tables.map((relname) => ({
        relname,
        relrowsecurity: true,
        relforcerowsecurity: true,
      }))
    );

    const indexes = await db`
      SELECT pg_catalog.pg_get_indexdef(i.indexrelid) AS definition, i.indisvalid, i.indisready
      FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class t ON t.oid=i.indrelid
      WHERE t.relnamespace='public'::regnamespace AND t.relname=ANY(${tables})`;
    const expectedIndexes = [
      "CREATE UNIQUE INDEX agent_credentials_pkey ON agent_credentials USING btree (id)",
      "CREATE UNIQUE INDEX agent_credentials_token_hash_unique ON agent_credentials USING btree (token_hash)",
      "CREATE UNIQUE INDEX agent_credentials_one_pending_successor ON agent_credentials USING btree (predecessor_id) WHERE ((confirmed_at IS NULL) AND (revoked_at IS NULL))",
      "CREATE INDEX agent_credentials_user_idx ON agent_credentials USING btree (user_id)",
      "CREATE UNIQUE INDEX agent_principals_pkey ON agent_principals USING btree (id)",
      "CREATE UNIQUE INDEX agent_principals_slug_unique ON agent_principals USING btree (slug)",
      "CREATE UNIQUE INDEX agent_principals_user_id_unique ON agent_principals USING btree (user_id)",
      "CREATE UNIQUE INDEX agent_roles_pkey ON agent_roles USING btree (id)",
      "CREATE UNIQUE INDEX agent_roles_live_unique ON agent_roles USING btree (principal_user_id, scope) WHERE (revoked_at IS NULL)",
      "CREATE INDEX agent_roles_principal_idx ON agent_roles USING btree (principal_user_id)",
    ];
    expect(
      indexes
        .map((r) => ({
          definition: normalize(r.definition),
          indisvalid: r.indisvalid,
          indisready: r.indisready,
        }))
        .sort((a, b) =>
          String(a.definition).localeCompare(String(b.definition))
        ),
      "index definitions"
    ).toEqual(
      expectedIndexes
        .sort((a, b) => a.localeCompare(b))
        .map((definition) => ({
          definition,
          indisvalid: true,
          indisready: true,
        }))
    );

    const constraints = await db`
      SELECT t.relname AS table_name, c.conname AS name, pg_catalog.pg_get_constraintdef(c.oid) AS definition,
        c.convalidated AS validated, c.condeferrable AS deferrable, c.condeferred AS deferred
      FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class t ON t.oid=c.conrelid
      WHERE t.relnamespace='public'::regnamespace AND t.relname=ANY(${tables}) ORDER BY c.conname`;
    const expectedConstraints = [
      ["agent_credentials", "agent_credentials_pkey", "PRIMARY KEY (id)"],
      [
        "agent_credentials",
        "agent_credentials_created_from_canonical",
        "CHECK ((created_from = ANY (ARRAY['spawn_grant'::text, 'rotation'::text, 'key_upgrade'::text, 'binding_recovery'::text, 'recovery_grant'::text])))",
      ],
      [
        "agent_credentials",
        "agent_credentials_renew_after_expiry",
        "CHECK ((renew_until > expires_at))",
      ],
      [
        "agent_credentials",
        "agent_credentials_user_id_users_id_fk",
        "FOREIGN KEY (user_id) REFERENCES users(id)",
      ],
      [
        "agent_credentials",
        "agent_credentials_predecessor_id_fk",
        "FOREIGN KEY (predecessor_id) REFERENCES agent_credentials(id)",
      ],
      ["agent_principals", "agent_principals_pkey", "PRIMARY KEY (id)"],
      [
        "agent_principals",
        "agent_principals_kind_canonical",
        "CHECK ((kind = ANY (ARRAY['internal'::text, 'external'::text])))",
      ],
      [
        "agent_principals",
        "agent_principals_internal_has_slug",
        "CHECK (((kind <> 'internal'::text) OR (slug IS NOT NULL)))",
      ],
      [
        "agent_principals",
        "agent_principals_user_id_users_id_fk",
        "FOREIGN KEY (user_id) REFERENCES users(id)",
      ],
      ["agent_roles", "agent_roles_pkey", "PRIMARY KEY (id)"],
      [
        "agent_roles",
        "agent_roles_principal_user_id_users_id_fk",
        "FOREIGN KEY (principal_user_id) REFERENCES users(id)",
      ],
      [
        "agent_roles",
        "agent_roles_approved_by_users_id_fk",
        "FOREIGN KEY (approved_by) REFERENCES users(id)",
      ],
      [
        "agent_roles",
        "agent_roles_requested_by_users_id_fk",
        "FOREIGN KEY (requested_by) REFERENCES users(id)",
      ],
    ];
    expect(
      constraints.map((r) => ({ ...r, definition: normalize(r.definition) })),
      "constraint definitions"
    ).toEqual(
      expectedConstraints
        .map(([table_name, name, definition]) => ({
          table_name,
          name,
          definition,
          validated: true,
          deferrable: false,
          deferred: false,
        }))
        .sort((a, b) => String(a.name).localeCompare(String(b.name)))
    );

    const columns = await db`
      SELECT t.relname AS table_name, a.attname AS name, pg_catalog.format_type(a.atttypid,a.atttypmod) AS type,
        a.attnotnull AS required, pg_catalog.pg_get_expr(d.adbin,d.adrelid) AS value
      FROM pg_catalog.pg_class t JOIN pg_catalog.pg_attribute a ON a.attrelid=t.oid
      LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=t.oid AND d.adnum=a.attnum
      WHERE t.relnamespace='public'::regnamespace AND t.relname=ANY(${tables}) AND a.attnum>0 AND NOT a.attisdropped
      ORDER BY t.relname,a.attnum`;
    const expectedColumns: Record<
      string,
      [string, string, boolean, string | null][]
    > = {
      agent_credentials: [
        ["id", "uuid", true, "gen_random_uuid()"],
        ["user_id", "text", true, null],
        ["token_hash", "text", true, null],
        ["created_from", "text", true, null],
        ["predecessor_id", "uuid", false, null],
        ["issued_at", "timestamp with time zone", true, "now()"],
        ["expires_at", "timestamp with time zone", true, null],
        ["renew_until", "timestamp with time zone", true, null],
        ["pending_expires_at", "timestamp with time zone", false, null],
        ["confirmed_at", "timestamp with time zone", false, null],
        ["revoked_at", "timestamp with time zone", false, null],
        ["revoked_reason", "text", false, null],
        ["revoked_by", "text", false, null],
      ],
      agent_principals: [
        ["id", "uuid", true, "gen_random_uuid()"],
        ["kind", "text", true, null],
        ["slug", "text", false, null],
        ["user_id", "text", true, null],
        ["created_at", "timestamp with time zone", true, "now()"],
      ],
      agent_roles: [
        ["id", "uuid", true, "gen_random_uuid()"],
        ["principal_user_id", "text", true, null],
        ["scope", "text", true, null],
        ["approved_by", "text", false, null],
        ["granted_at", "timestamp with time zone", false, null],
        ["requested_by", "text", false, null],
        ["created_at", "timestamp with time zone", true, "now()"],
        ["revoked_at", "timestamp with time zone", false, null],
      ],
    };
    expect(
      columns.map((r) => ({ ...r, value: normalize(r.value) })),
      "column definitions"
    ).toEqual(
      Object.entries(expectedColumns).flatMap(([table_name, cols]) =>
        cols.map(([name, type, required, value]) => ({
          table_name,
          name,
          type,
          required,
          value,
        }))
      )
    );

    const policies = await db`
      SELECT tablename,policyname,permissive,roles::text[],cmd,qual,with_check
      FROM pg_catalog.pg_policies WHERE schemaname='public' AND tablename=ANY(${tables}) ORDER BY policyname`;
    expect(policies, "policy definitions").toEqual([
      {
        tablename: "agent_principals",
        policyname: "agent_principals_read",
        permissive: "PERMISSIVE",
        roles: ["public"],
        cmd: "SELECT",
        qual: "true",
        with_check: null,
      },
    ]);

    const triggers = await db`
      SELECT pg_catalog.pg_get_triggerdef(t.oid) AS definition, t.tgenabled AS enabled
      FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
      WHERE c.relnamespace='public'::regnamespace AND NOT t.tgisinternal
        AND (c.relname=ANY(${tables}) OR t.tgname='agent_principals_no_wallet_binding') ORDER BY t.tgname`;
    expect(
      triggers.map((r) => ({
        definition: normalize(r.definition),
        enabled: r.enabled,
      })),
      "trigger definitions"
    ).toEqual([
      {
        definition:
          "CREATE TRIGGER agent_credentials_external_principal_only BEFORE INSERT OR UPDATE OF user_id ON agent_credentials FOR EACH ROW EXECUTE FUNCTION agent_credentials_require_external_principal()",
        enabled: "O",
      },
      {
        definition:
          "CREATE TRIGGER agent_principals_no_wallet_binding BEFORE INSERT OR UPDATE OF user_id, provider ON user_bindings FOR EACH ROW EXECUTE FUNCTION agent_principals_refuse_wallet_binding()",
        enabled: "O",
      },
    ]);
    const functions = await db`
      SELECT p.proname AS name,l.lanname AS language,p.provolatile AS volatility,p.prosecdef AS security_definer,p.proconfig AS config,
        pg_catalog.pg_get_function_identity_arguments(p.oid) AS args,p.prorettype::regtype::text AS returns,p.prosrc AS body
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace JOIN pg_catalog.pg_language l ON l.oid=p.prolang
      WHERE n.nspname='public' AND p.proname IN ('agent_credential_state','agent_principals_refuse_wallet_binding','agent_credentials_require_external_principal') ORDER BY p.proname`;
    const sql = await readFile(join(FOLDER, "0063_wet_midnight.sql"), "utf8");
    const expectedFunctions = [
      {
        name: "agent_credential_state",
        language: "sql",
        volatility: "s",
        args: "c agent_credentials",
        returns: "text",
      },
      {
        name: "agent_credentials_require_external_principal",
        language: "plpgsql",
        volatility: "v",
        args: "",
        returns: "trigger",
      },
      {
        name: "agent_principals_refuse_wallet_binding",
        language: "plpgsql",
        volatility: "v",
        args: "",
        returns: "trigger",
      },
    ].map((f) => {
      const body = sql.match(
        new RegExp(
          `CREATE OR REPLACE FUNCTION ${f.name}\\([\\s\\S]*?AS \\$\\$([\\s\\S]*?)\\$\\$;`
        )
      )?.[1];
      if (!body) throw new Error("fixed migration function body missing");
      return { ...f, security_definer: false, config: null, body: body.trim() };
    });
    expect(
      functions.map((r) => ({ ...r, body: r.body.trim() })),
      "function definitions"
    ).toEqual(expectedFunctions);
  }

  it("known history cannot substitute for missing-function qualification", async () => {
    const f = await fixture();
    expect((await run(f)).code).toBe(0);
    await f.admin.unsafe(
      "GRANT ALL ON ALL TABLES IN SCHEMA public TO service_operator"
    );
    await f.admin.unsafe(
      "DROP FUNCTION agent_credential_state(agent_credentials)"
    );
    expect((await run(f)).code).toBe(0);
    const broken = createPostgresCredentialStore(
      f.service as unknown as CredentialSql,
      { hasRoles: async () => false }
    );
    await f.admin`INSERT INTO users(id,name) VALUES ('negative-control','fixture')`;
    await writeExternalPrincipal(f.admin, "negative-control");
    await expect(
      upgradeSignedKey(broken, { userId: "negative-control" })
    ).rejects.toBeInstanceOf(CredentialStoreUnavailableError);
    await expect(
      upgradeSignedKey(broken, { userId: "negative-control" })
    ).rejects.toMatchObject({ code: "authz_unavailable" });
    await expect(qualifySchema(f.admin)).rejects.toThrow(
      "function definitions"
    );
  });

  it.each([
    [
      "RLS",
      "ALTER TABLE agent_credentials NO FORCE ROW LEVEL SECURITY",
      "RLS obligations",
    ],
    [
      "uniqueness",
      "DROP INDEX agent_credentials_token_hash_unique; CREATE INDEX agent_credentials_token_hash_unique ON agent_credentials(token_hash)",
      "index definitions",
    ],
    [
      "predicate",
      "DROP INDEX agent_credentials_one_pending_successor; CREATE UNIQUE INDEX agent_credentials_one_pending_successor ON agent_credentials(predecessor_id) WHERE confirmed_at IS NULL",
      "index definitions",
    ],
    [
      "index column",
      "DROP INDEX agent_credentials_user_idx; CREATE INDEX agent_credentials_user_idx ON agent_credentials(revoked_by)",
      "index definitions",
    ],
    [
      "CHECK",
      "ALTER TABLE agent_credentials DROP CONSTRAINT agent_credentials_renew_after_expiry; ALTER TABLE agent_credentials ADD CONSTRAINT agent_credentials_renew_after_expiry CHECK (true)",
      "constraint definitions",
    ],
    [
      "FK action",
      "ALTER TABLE agent_credentials DROP CONSTRAINT agent_credentials_user_id_users_id_fk; ALTER TABLE agent_credentials ADD CONSTRAINT agent_credentials_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE",
      "constraint definitions",
    ],
    [
      "column nullability",
      "ALTER TABLE agent_credentials ALTER COLUMN token_hash DROP NOT NULL",
      "column definitions",
    ],
    [
      "policy",
      "CREATE POLICY fixture_leak ON agent_credentials FOR SELECT USING (true)",
      "policy definitions",
    ],
    [
      "trigger attachment",
      "DROP TRIGGER agent_principals_no_wallet_binding ON user_bindings; CREATE TRIGGER agent_principals_no_wallet_binding BEFORE INSERT OR UPDATE OF user_id ON agent_credentials FOR EACH ROW EXECUTE FUNCTION agent_principals_refuse_wallet_binding()",
      "trigger definitions",
    ],
  ])("normal schema qualifier rejects independent %s fault despite valid history", async (_fault, mutation, assertion) => {
    const f = await phase(`schema/${_fault}/fixture`, fixture);
    expect(
      (await phase(`schema/${_fault}/fresh-runner`, () => run(f))).code
    ).toBe(0);
    await phase(
      `schema/${_fault}/healthy-qualifier`,
      () => qualifySchema(f.admin),
      5_000
    );
    await phase(
      `schema/${_fault}/fault`,
      () => f.admin.unsafe(mutation),
      5_000
    );
    // Ledger guard is deliberately narrow. Native qualification owns drift.
    expect(
      (await phase(`schema/${_fault}/replay-runner`, () => run(f))).code
    ).toBe(0);
    await phase(
      `schema/${_fault}/negative-qualifier`,
      async () => {
        await expect(qualifySchema(f.admin)).rejects.toThrow(assertion);
      },
      5_000
    );
  });

  // An outside agent by default (registration writes its external principal row, agent-grants 0.8.0); `human` = no row.
  const makeUser = async (opts: { human?: boolean } = {}) => {
    const id = randomUUID();
    users.push(id);
    await service`INSERT INTO users(id,name) VALUES (${id},'runner-conformance')`;
    if (!opts.human) await writeExternalPrincipal(service, id);
    return id;
  };
  const store = () =>
    createPostgresCredentialStore(service as unknown as CredentialSql, {
      hasRoles: agentRolesHasRoles(service as unknown as CredentialSql),
    });

  runCredentialConformance({
    describe,
    it,
    expect,
    async setup(facts) {
      const ids: Record<string, string> = {};
      for (const [name, f] of Object.entries(facts)) {
        const id = await makeUser({
          human: f.human === true || f.internal === true,
        });
        ids[name] = id;
        const admin = f.roles ? await makeUser({ human: true }) : null;
        if (f.wallet)
          await service`UPDATE users SET wallet_address = ${`0x${randomUUID().replaceAll("-", "").padEnd(40, "0").slice(0, 40)}`} WHERE id = ${id}`;
        if (f.internal)
          await service`INSERT INTO agent_principals (kind, slug, user_id) VALUES ('internal', ${`conf-${id}`}, ${id})`;
        if (f.roles)
          await service`INSERT INTO agent_roles (principal_user_id, scope, approved_by, granted_at) VALUES (${id}, 'probe:scope', ${admin}, now())`;
        if (f.github)
          await service`INSERT INTO user_bindings (id, user_id, provider, external_id) VALUES (${randomUUID()}, ${id}, 'github', ${`gh-${randomUUID()}`})`;
      }
      return { store: store(), ids };
    },
    async age(credentialId, to) {
      if (to === "pending_expired")
        await service`UPDATE agent_credentials SET pending_expires_at = now() - interval '1 second' WHERE id = ${credentialId}`;
      else if (to === "renew_only")
        await service`UPDATE agent_credentials SET expires_at = now() - interval '1 hour', renew_until = now() + interval '1 day' WHERE id = ${credentialId}`;
      else
        await service`UPDATE agent_credentials SET expires_at = now() - interval '2 hour', renew_until = now() - interval '1 minute' WHERE id = ${credentialId}`;
    },
    async addRoles(userId) {
      const admin = await makeUser({ human: true });
      await service`INSERT INTO agent_roles (principal_user_id, scope, approved_by, granted_at) VALUES (${userId}, 'probe:scope', ${admin}, now())`;
    },
    broken: () =>
      createPostgresCredentialStore(
        (async () => {
          throw new Error("db down");
        }) as unknown as CredentialSql,
        { hasRoles: async () => false }
      ),
    storedHash: async (credentialId) =>
      (
        await service`SELECT token_hash FROM agent_credentials WHERE id = ${credentialId}`
      )[0]?.token_hash ?? null,
    liveSuccessors: async (predecessorId) =>
      (
        await service`SELECT count(*)::int AS n FROM agent_credentials WHERE predecessor_id = ${predecessorId} AND confirmed_at IS NULL AND revoked_at IS NULL`
      )[0]?.n ?? 0,
  });

  it("qualifies canonical RLS/triggers/indexes and rejects wrong-role credential reads", async () => {
    await qualifySchema(service);
    expect(await app`SELECT 1 FROM agent_credentials`).toHaveLength(0);
    const id = await makeUser();
    const key = await upgradeSignedKey(store(), { userId: id });
    if (!key.ok) throw new Error("fixture upgrade refused");
    expect(
      (await confirmCredential(store(), { credentialId: key.credentialId })).ok
    ).toBe(true);
    const wrong = createPostgresCredentialStore(
      app as unknown as CredentialSql,
      { hasRoles: async () => false }
    );
    await expect(assertV1NotSuperseded(wrong, id)).rejects.toMatchObject({
      code: "authz_unavailable",
    });
    expect(await verifyBearer(wrong, key.apiKey)).toMatchObject({
      ok: false,
      reason: "unavailable",
    });
    await expect(
      service`INSERT INTO user_bindings(id,user_id,provider,external_id) VALUES (${randomUUID()},${id},'wallet','fixture-wallet')`
    ).rejects.toThrow();
    const ordinary = await makeUser({ human: true });
    await expect(
      service`INSERT INTO agent_credentials(user_id,token_hash,created_from,expires_at,renew_until) VALUES (${ordinary},'fixture','rotation',now(),now()+interval '1 day')`
    ).rejects.toThrow();
    const hash = await hashAgentKey(key.apiKey);
    await expect(
      service`INSERT INTO agent_credentials(user_id,token_hash,created_from,expires_at,renew_until) VALUES (${id},${hash},'rotation',now(),now()+interval '1 day')`
    ).rejects.toMatchObject({
      code: "23505",
      constraint_name: "agent_credentials_token_hash_unique",
    });
    await expect(
      service`INSERT INTO agent_credentials(user_id,token_hash,created_from,expires_at,renew_until) VALUES (${id},${sha(randomUUID())},'rotation',now(),now())`
    ).rejects.toMatchObject({
      code: "23514",
      constraint_name: "agent_credentials_renew_after_expiry",
    });
  });
  // story.5036 v12 (explicit-only): the candidate-a database resets only for a request that names the build.
  // The fixture mirrors provision.sh: the migrator logs in as migration_operator and SET ROLEs to
  // app_operator (:599), and provisioned default privileges are FOR ROLE app_operator (:715-732).
  const BUILD_SHA = "c".repeat(40);
  const CANDIDATE = {
    DEPLOY_ENVIRONMENT: "candidate-a",
    APP_BUILD_SHA: BUILD_SHA,
  };

  async function provisionedFixture() {
    const f = await fixture();
    await control.unsafe(
      `ALTER ROLE migration_operator IN DATABASE "${f.name}" SET role = 'app_operator'`
    );
    await f.admin.unsafe(
      "ALTER DEFAULT PRIVILEGES FOR ROLE app_operator IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO service_operator"
    );
    expect((await run(f)).code).toBe(0);
    return f;
  }

  async function mark(f: Fixture) {
    await f.admin.unsafe(
      "CREATE TABLE IF NOT EXISTS public.fixture_marker(id integer); ALTER TABLE public.fixture_marker OWNER TO app_operator; INSERT INTO public.fixture_marker VALUES (1)"
    );
  }

  /** Another build's migration sits in this build's slot: the ledger is neither a prefix nor ahead. */
  async function diverge(f: Fixture) {
    await mark(f);
    await f.admin`UPDATE drizzle.__drizzle_migrations SET hash=${"0".repeat(64)} WHERE created_at=${WHEN}`;
  }

  /** Another build's unmerged migration ran after this whole journal: the ledger is AHEAD. */
  async function getAhead(f: Fixture) {
    await mark(f);
    await f.admin`INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES (${"0".repeat(64)},${WHEN + 1})`;
  }

  /** The row the reset verb writes (migration 0072 shape), owned like every operator table. */
  async function requestReset(
    f: Fixture,
    targetSha = BUILD_SHA,
    ageSeconds = 0
  ) {
    await f.admin.unsafe(
      "CREATE TABLE IF NOT EXISTS public.candidate_reset_requests(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor text NOT NULL, target_sha text NOT NULL, requested_at timestamptz NOT NULL DEFAULT now()); ALTER TABLE public.candidate_reset_requests OWNER TO app_operator; DELETE FROM public.candidate_reset_requests"
    );
    await f.admin`INSERT INTO public.candidate_reset_requests(actor,target_sha,requested_at) VALUES ('user:fixture',${targetSha},now() - make_interval(secs => ${ageSeconds}))`;
  }

  const runMigrator = (f: Fixture, env: Record<string, string> = CANDIDATE) =>
    start(f, { folder: through63, node: "operator", env }).done;
  const markerExists = async (f: Fixture) =>
    (await f.admin`SELECT to_regclass('public.fixture_marker') AS t`)[0]?.t !==
    null;
  const requestTableExists = async (f: Fixture) =>
    (
      await f.admin`SELECT to_regclass('public.candidate_reset_requests') AS t`
    )[0]?.t !== null;

  it("resets a divergent candidate ledger for a request naming this build, keeps grants, consumes the request", async () => {
    const f = await provisionedFixture();
    await diverge(f);
    await requestReset(f);
    const result = await runMigrator(f);
    expect(result.code, result.output).toBe(0);
    expect(result.output.split(MIGRATION_RESET_MARKER).length - 1).toBe(1);
    expect(parseMigrationReset(result.output)).toMatchObject({
      node: "operator",
      reason: "requested",
      firstDivergentIndex: journal.entries.length - 1,
      abandonedAllocations: [],
    });
    expect(parseMigrationReset(result.output)?.requestId).toMatch(
      /^[0-9a-f-]{36}$/
    );
    expect(await markerExists(f)).toBe(false);
    expect(await requestTableExists(f)).toBe(false);
    const receipt = parseMigrationReceipt(result.output);
    expect(receipt?.applied.map((e) => e.tag)).toEqual(receipt?.declared);
    // schema public stayed: provisioned grants and default privileges survive the wipe.
    expect(
      await f.admin`SELECT has_table_privilege('service_operator','public.agent_credentials','SELECT') AS granted`
    ).toEqual([{ granted: true }]);
    expect(
      await f.admin`SELECT count(*)::int AS n FROM pg_default_acl a JOIN pg_roles r ON r.oid=a.defaclrole WHERE r.rolname='app_operator' AND a.defaclnamespace='public'::regnamespace`
    ).toEqual([{ n: 1 }]);
  });

  it("never resets without a request: divergence refuses on candidate-a, even with the retired reset mode", async () => {
    const f = await provisionedFixture();
    await diverge(f);
    for (const env of [
      CANDIDATE,
      { ...CANDIDATE, MIGRATION_DIVERGENCE: "reset" },
      { ...CANDIDATE, MIGRATION_DIVERGENCE: "bogus" },
      {},
    ]) {
      const result = await runMigrator(f, env);
      expect(result.code).not.toBe(0);
      expect(result.output).toContain("migration_history_unknown");
      expect(result.output).not.toContain(MIGRATION_RESET_MARKER);
      expect(await markerExists(f)).toBe(true);
    }
  });

  it("ignores a request for another build, an hour-old request, and any env but candidate-a", async () => {
    const f = await provisionedFixture();
    await diverge(f);
    const cases: [string, number, Record<string, string>][] = [
      ["d".repeat(40), 0, CANDIDATE],
      [BUILD_SHA, 3601, CANDIDATE],
      [BUILD_SHA, 0, { ...CANDIDATE, DEPLOY_ENVIRONMENT: "preview" }],
    ];
    for (const [target, age, env] of cases) {
      await requestReset(f, target, age);
      const result = await runMigrator(f, env);
      expect(result.code).not.toBe(0);
      expect(result.output).toContain("migration_history_unknown");
      expect(result.output).not.toContain(MIGRATION_RESET_MARKER);
      expect(await markerExists(f)).toBe(true);
    }
  });

  it("serves an ahead ledger on candidate-a: no refusal, no reset, no unknown line; preview still refuses", async () => {
    const f = await provisionedFixture();
    await getAhead(f);
    const served = await runMigrator(f);
    expect(served.code, served.output).toBe(0);
    expect(served.output).toContain("migration_ledger_ahead extraRows=1");
    expect(served.output).not.toContain("migration_history_unknown");
    expect(served.output).not.toContain(MIGRATION_RESET_MARKER);
    expect(await markerExists(f)).toBe(true);
    const receipt = parseMigrationReceipt(served.output);
    expect(
      receipt?.applied.slice(0, receipt.declared.length).map((e) => e.tag)
    ).toEqual(receipt?.declared);
    const preview = await runMigrator(f, {
      ...CANDIDATE,
      DEPLOY_ENVIRONMENT: "preview",
    });
    expect(preview.code).not.toBe(0);
    expect(preview.output).toContain("migration_history_unknown");
  });

  it("does not reset a prefix ledger without a request; a repeat run is a no-op", async () => {
    const f = await provisionedFixture();
    await f.admin.unsafe(
      "CREATE TABLE public.fixture_marker(id integer); ALTER TABLE public.fixture_marker OWNER TO app_operator"
    );
    const again = await runMigrator(f);
    expect(again.code, again.output).toBe(0);
    expect(again.output).not.toContain(MIGRATION_RESET_MARKER);
    expect(await markerExists(f)).toBe(true);
  });

  it("reports and continues in report mode without wiping", async () => {
    const f = await provisionedFixture();
    await f.admin`INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES (${"0".repeat(64)},${WHEN - 1})`;
    const result = await runMigrator(f, {
      ...CANDIDATE,
      MIGRATION_DIVERGENCE: "report",
    });
    expect(result.output).toContain("migration_divergence_reported");
    expect(result.output).not.toContain(MIGRATION_RESET_MARKER);
  });

  it("skips only the provisioned recovery probe and refuses any other foreign-owned object", async () => {
    const f = await provisionedFixture();
    await diverge(f);
    await requestReset(f);
    await f.admin.unsafe(
      "CREATE FUNCTION public.database_recovery_probe() RETURNS integer LANGUAGE sql AS 'SELECT 1'"
    );
    const reset = await runMigrator(f);
    expect(reset.code, reset.output).toBe(0);
    expect(
      await f.admin`SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE proname='database_recovery_probe'`
    ).toEqual([{ owner: container.getUsername() }]);
    expect(await markerExists(f)).toBe(false);

    await diverge(f);
    await requestReset(f);
    await f.admin.unsafe("CREATE TABLE public.foreign_owned(id integer)");
    const refusedRun = await runMigrator(f);
    expect(refusedRun.code).not.toBe(0);
    expect(refusedRun.output).toContain("migration_reset_foreign_owner");
    expect(refusedRun.output).not.toContain(MIGRATION_RESET_MARKER);
    expect(await markerExists(f)).toBe(true);
  });

  it("a requested reset abandons open test-fleet allocations and lists each one", async () => {
    const f = await provisionedFixture();
    await diverge(f);
    await f.admin`INSERT INTO akash_tx_allocations(wallet_scope,cogni_key,node_id,composite_uid,composite_generation,workload,environment,state,external_name)
      VALUES (${`akash-console:akash1${"a".repeat(38)}`},'nd:fixture:open:1',${randomUUID()},'uid-1',1,'fixture','candidate-a','allocated','dseq-777')`;
    await requestReset(f);
    const allowed = await runMigrator(f);
    expect(allowed.code, allowed.output).toBe(0);
    expect(parseMigrationReset(allowed.output)?.abandonedAllocations).toEqual([
      {
        walletScope: `akash-console:akash1${"a".repeat(38)}`,
        cogniKey: "nd:fixture:open:1",
        externalName: "dseq-777",
      },
    ]);
    expect(await markerExists(f)).toBe(false);
  });
});
