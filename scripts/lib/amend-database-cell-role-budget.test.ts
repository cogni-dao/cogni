// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@scripts/lib/amend-database-cell-role-budget.test`
 * Purpose: Verify day-2 role-budget amendment planning, SQL generation, Postgres readback, and OpenBao CAS writes.
 * Scope: Uses hermetic temp catalogs and mocked Postgres/OpenBao transports; does not connect to live clusters.
 * Invariants: Cutover history remains immutable; SQL omits LOGIN/NOLOGIN; OpenBao writes enforce positive CAS PATCH.
 * Side-effects: IO
 * Links: scripts/lib/amend-database-cell-role-budget.ts, https://cognidao.org/knowledge/database-state-cell-lifecycle
 * @internal
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  composeDatabaseCellDsn,
  DatabaseCellAppliedCustodySchema,
} from "../../nodes/operator/app/src/shared/secrets/database-cell-binding.data";
import {
  DatabaseCellAppliedEvidenceBundleSchema,
  qualifyAppliedRoleBudgetAmendment,
  roleBoundsForBudgetProfile,
} from "../../nodes/operator/app/src/shared/secrets/database-cell-placement.data";
import {
  applyRoleBudgetAmendment,
  buildRoleBudgetAmendmentSql,
  type PgRoleQueryRow,
  planRoleBudgetAmendment,
  verifyPostApplyRoleReadback,
  verifyPreApplyRoleRows,
} from "./amend-database-cell-role-budget";

const sha = (input: string | Uint8Array): string =>
  createHash("sha256").update(input).digest("hex");

const nodeId = "11111111-1111-4111-8111-111111111111";
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const budgetProfiles = parseYaml(
  readFileSync(
    path.join(repoRoot, "infra/database-budget-profiles.yaml"),
    "utf8"
  )
);

function makeDelegation(tag: string) {
  const bytes = Buffer.from(
    JSON.stringify({ kind: "ceo-role-budget-delegation", tag })
  );
  const digest = sha(bytes);
  return {
    digest,
    artifact: {
      mediaType: "application/json" as const,
      sha256: digest,
      bytesBase64: bytes.toString("base64"),
    },
  };
}

function makeFixture(options: { readonly dedicatedMigration?: boolean } = {}) {
  const endpoint = { host: "poly-db.example.org", port: 15432 };
  const initialBounds = [
    {
      name: "app_poly",
      connectionLimit: 2,
      statementTimeoutMs: 5000,
      lockTimeoutMs: 2000,
      idleInTransactionTimeoutMs: 30000,
      tempFileLimitMiB: 128,
      workMemMiB: 16,
    },
    {
      name: "service_poly",
      connectionLimit: 8,
      statementTimeoutMs: 2000,
      lockTimeoutMs: 2000,
      idleInTransactionTimeoutMs: 30000,
      tempFileLimitMiB: 128,
      workMemMiB: 16,
    },
  ];
  const custody = DatabaseCellAppliedCustodySchema.parse({
    version: 1,
    nodeId,
    nodeSlug: "poly",
    environment: "production",
    manualProvenance: {
      kind: "manual-observed",
      postgresImageDigest: `sha256:${"1".repeat(64)}`,
      managedSdlSha256: "2".repeat(64),
      qualificationArtifactSha256: "3".repeat(64),
      qualifiedAt: "2026-10-15T06:00:00Z",
    },
    targetBuildSha: "a".repeat(40),
    canonicalEndpointHost: endpoint.host,
    databaseName: "cogni_poly",
    appRole: "app_poly",
    serviceRole: "service_poly",
    budgetProfile: "dedicated-high-throughput-v1",
    budget: {
      kind: "preserved-role-bounds",
      roles: initialBounds,
    },
    runtimePoolLimits: { replicaCount: 1, app: 1, service: 2, read: 1 },
    tlsCertificate: "-----BEGIN CERTIFICATE-----fixture",
    tls: { kind: "system" },
    app: {
      dsn: composeDatabaseCellDsn(
        endpoint,
        "cogni_poly",
        "app_poly",
        "4".repeat(64)
      ),
      custody: { service: "poly", key: "DATABASE_URL" },
    },
    service: {
      dsn: composeDatabaseCellDsn(
        endpoint,
        "cogni_poly",
        "service_poly",
        "5".repeat(64)
      ),
      custody: { service: "poly", key: "DATABASE_SERVICE_URL" },
    },
    migration: options.dedicatedMigration
      ? {
          kind: "dedicated-migration-url",
          dsn: composeDatabaseCellDsn(
            endpoint,
            "cogni_poly",
            "migration_poly",
            "6".repeat(64)
          ),
          custody: {
            service: "poly-database-migration",
            key: "DATABASE_MIGRATION_URL",
          },
        }
      : { kind: "app-database-url" },
  });

  const manualBytes = Buffer.from(
    JSON.stringify({
      nodeId,
      nodeSlug: "poly",
      environment: "production",
      primary: { systemIdentifier: "9876543210123456789" },
      preservedRoleBounds: { roles: initialBounds },
    })
  );
  const manualPacket = {
    kind: "manual-cutover" as const,
    mediaType: "application/json" as const,
    sha256: sha(manualBytes),
    bytesBase64: manualBytes.toString("base64"),
  };
  const readmitBytes = Buffer.from(JSON.stringify({ ok: true }));
  const readmission = {
    kind: "readmission" as const,
    mediaType: "application/json" as const,
    sha256: sha(readmitBytes),
    bytesBase64: readmitBytes.toString("base64"),
  };
  const bundle = DatabaseCellAppliedEvidenceBundleSchema.parse({
    version: 1,
    nodeId,
    environment: "production",
    artifacts: [manualPacket, readmission],
  });
  const delegation = makeDelegation("amend-1");
  const executionActor = {
    kind: "agent" as const,
    id: "2c4b7be4-173f-49bc-97e6-043736c0dbd1",
  };
  const approvalAuthority = {
    kind: "conversation-user" as const,
    label: "CEO" as const,
    humanAppUserId: null,
    source: "direct-user-instruction" as const,
    decisionRef: "conductor://fixture/amend",
    capturedAt: "2026-10-16T00:00:00Z",
    delegationDigest: delegation.digest,
  };
  return {
    custody,
    bundle,
    manualPacket,
    readmission,
    delegation,
    executionActor,
    approvalAuthority,
  };
}

function makeTempCatalogRepo(
  workDir: string,
  nodeYaml: string,
  controllerYaml = `name: operator\ntype: node\nnode_id: "00000000-0000-4000-8000-000000000001"\nenvs:\n  - production\nreliability:\n  controller: true\n`
) {
  const catalogDir = path.join(workDir, "infra/catalog");
  mkdirSync(catalogDir, { recursive: true });
  writeFileSync(path.join(catalogDir, "poly.yaml"), nodeYaml);
  writeFileSync(path.join(catalogDir, "operator.yaml"), controllerYaml);
  writeFileSync(
    path.join(workDir, "infra/database-budget-profiles.yaml"),
    readFileSync(
      path.join(repoRoot, "infra/database-budget-profiles.yaml"),
      "utf8"
    )
  );
}

describe("amend-database-cell-role-budget", () => {
  it("generates provision.sh-parity SQL without LOGIN/NOLOGIN and gates migration role on custody.migration.kind", () => {
    const appOnly = makeFixture({ dedicatedMigration: false });
    const bounds = roleBoundsForBudgetProfile(
      "app_poly",
      "service_poly",
      "dedicated-high-throughput-v1",
      budgetProfiles
    );
    const appSql = buildRoleBudgetAmendmentSql({
      custody: appOnly.custody,
      amendedRoleBounds: bounds,
    });
    expect(appSql[0]).toBe(
      'REVOKE SET ON PARAMETER temp_file_limit FROM PUBLIC, "app_poly", "service_poly";'
    );
    expect(appSql.some((s) => s.includes("migration_poly"))).toBe(false);
    expect(appSql.some((s) => /\b(LOGIN|NOLOGIN)\b/i.test(s))).toBe(false);
    expect(appSql).toContain('ALTER ROLE "app_poly" CONNECTION LIMIT 8;');
    expect(appSql).toContain('ALTER ROLE "service_poly" CONNECTION LIMIT 16;');

    const withMigration = makeFixture({ dedicatedMigration: true });
    const migSql = buildRoleBudgetAmendmentSql({
      custody: withMigration.custody,
      amendedRoleBounds: bounds,
    });
    expect(migSql[0]).toBe(
      'REVOKE SET ON PARAMETER temp_file_limit FROM PUBLIC, "app_poly", "service_poly", "migration_poly";'
    );
    expect(migSql).toContain(
      `ALTER ROLE "migration_poly" SET statement_timeout = '900000ms';`
    );
    expect(migSql.some((s) => /\b(LOGIN|NOLOGIN)\b/i.test(s))).toBe(false);
  });

  it("plans append-only multi-step amendments and enforces 2x overlap + monotonic caps", () => {
    const fx = makeFixture();
    const step1 = planRoleBudgetAmendment({
      custody: fx.custody,
      bundle: fx.bundle,
      budgetProfiles,
      targetBudgetProfile: "dedicated-high-throughput-v1",
      targetRuntimePoolLimits: { replicaCount: 1, app: 2, service: 4, read: 2 },
      executionActor: fx.executionActor,
      approvalAuthority: fx.approvalAuthority,
      delegationArtifact: fx.delegation.artifact,
      amendedAt: "2026-10-16T01:00:00Z",
      nowMs: Date.parse("2026-10-16T01:00:00Z"),
    });
    expect(step1.sequence).toBe(1);
    expect(step1.custody.budget.roles.map((r) => r.connectionLimit)).toEqual([
      8, 16,
    ]);
    expect(step1.custody.budgetAmendment).toEqual({
      receiptSha256: step1.artifactSha256,
      sequence: 1,
      amendedAt: "2026-10-16T01:00:00Z",
      priorBudgetProfile: "dedicated-high-throughput-v1",
    });

    const delegation2 = makeDelegation("amend-2");
    const step2 = planRoleBudgetAmendment({
      custody: step1.custody,
      bundle: step1.bundle,
      budgetProfiles,
      targetBudgetProfile: "dedicated-high-throughput-v1",
      targetRuntimePoolLimits: { replicaCount: 1, app: 3, service: 5, read: 1 },
      executionActor: fx.executionActor,
      approvalAuthority: {
        ...fx.approvalAuthority,
        capturedAt: "2026-10-16T02:00:00Z",
        delegationDigest: delegation2.digest,
      },
      delegationArtifact: delegation2.artifact,
      amendedAt: "2026-10-16T02:05:00Z",
      nowMs: Date.parse("2026-10-16T02:05:00Z"),
    });
    expect(step2.sequence).toBe(2);
    expect(step2.artifact.amendments).toHaveLength(2);
    const qualified = qualifyAppliedRoleBudgetAmendment(
      step2.artifact,
      budgetProfiles,
      { nowMs: Date.parse("2026-10-16T02:05:00Z") }
    );
    expect(qualified.latestStep.sequence).toBe(2);
    expect(qualified.initialStep.sequence).toBe(1);

    // Reject breaking 2x overlap reserve
    expect(() =>
      planRoleBudgetAmendment({
        custody: fx.custody,
        bundle: fx.bundle,
        budgetProfiles,
        targetBudgetProfile: "dedicated-high-throughput-v1",
        targetRuntimePoolLimits: {
          replicaCount: 1,
          app: 4,
          service: 4,
          read: 2,
        },
        executionActor: fx.executionActor,
        approvalAuthority: fx.approvalAuthority,
        delegationArtifact: fx.delegation.artifact,
        amendedAt: "2026-10-16T01:00:00Z",
        nowMs: Date.parse("2026-10-16T01:00:00Z"),
      })
    ).toThrow();

    // Reject decreasing role connectionLimit (e.g. 8/16 -> shared-default-v1 2/4)
    const step1NoPools = planRoleBudgetAmendment({
      custody: {
        ...fx.custody,
        runtimePoolLimits: undefined,
      },
      bundle: fx.bundle,
      budgetProfiles,
      targetBudgetProfile: "dedicated-high-throughput-v1",
      executionActor: fx.executionActor,
      approvalAuthority: fx.approvalAuthority,
      delegationArtifact: fx.delegation.artifact,
      amendedAt: "2026-10-16T01:00:00Z",
      nowMs: Date.parse("2026-10-16T01:00:00Z"),
    });
    expect(() =>
      planRoleBudgetAmendment({
        custody: step1NoPools.custody,
        bundle: step1NoPools.bundle,
        budgetProfiles,
        targetBudgetProfile: "shared-default-v1",
        executionActor: fx.executionActor,
        approvalAuthority: {
          ...fx.approvalAuthority,
          delegationDigest: delegation2.digest,
        },
        delegationArtifact: delegation2.artifact,
        amendedAt: "2026-10-16T02:05:00Z",
        nowMs: Date.parse("2026-10-16T02:05:00Z"),
      })
    ).toThrow(/applied_role_budget_amendment_bounds_mismatch/);
  });

  it("refuses contained roles before apply and enforces provision.sh-parity post-apply readback", () => {
    const fx = makeFixture();
    const validRows: PgRoleQueryRow[] = [
      {
        name: "app_poly",
        canLogin: true,
        connectionLimit: 8,
        rolsuper: false,
        rolinherit: true,
        rolcreaterole: false,
        rolcreatedb: false,
        rolreplication: false,
        rolbypassrls: false,
        rolconfig: [
          "statement_timeout=5000ms",
          "lock_timeout=2000ms",
          "idle_in_transaction_session_timeout=30000ms",
          "temp_file_limit=128MB",
          "work_mem=16MB",
        ],
      },
      {
        name: "service_poly",
        canLogin: true,
        connectionLimit: 16,
        rolsuper: false,
        rolinherit: true,
        rolcreaterole: false,
        rolcreatedb: false,
        rolreplication: false,
        rolbypassrls: true,
        rolconfig: [
          "statement_timeout=2000ms",
          "lock_timeout=2000ms",
          "idle_in_transaction_session_timeout=30000ms",
          "temp_file_limit=128MB",
          "work_mem=16MB",
        ],
      },
    ];
    const [appRow, serviceRow] = validRows;
    if (!appRow || !serviceRow) throw new Error("missing valid rows");
    verifyPreApplyRoleRows({ custody: fx.custody, rows: validRows });
    expect(() =>
      verifyPreApplyRoleRows({
        custody: fx.custody,
        rows: [{ ...appRow, canLogin: false }, serviceRow],
      })
    ).toThrow(/contained_role_refused:app_poly/);
    expect(() =>
      verifyPreApplyRoleRows({
        custody: fx.custody,
        rows: [
          {
            ...appRow,
            rolconfig: [
              ...(appRow.rolconfig ?? []),
              "default_transaction_read_only=on",
            ],
          },
          serviceRow,
        ],
      })
    ).toThrow(/contained_role_refused:app_poly/);

    const amendedBounds = roleBoundsForBudgetProfile(
      "app_poly",
      "service_poly",
      "dedicated-high-throughput-v1",
      budgetProfiles
    );
    const observed = verifyPostApplyRoleReadback({
      custody: fx.custody,
      expectedBounds: amendedBounds,
      rows: validRows,
      runtimeMemberships: 0,
    });
    expect(observed).toHaveLength(2);
    expect(observed.every((r) => r.canLogin && !r.roleReadOnly)).toBe(true);

    expect(() =>
      verifyPostApplyRoleReadback({
        custody: fx.custody,
        expectedBounds: amendedBounds,
        rows: validRows,
        runtimeMemberships: 1,
      })
    ).toThrow(/runtime_role_memberships/);

    expect(() =>
      verifyPostApplyRoleReadback({
        custody: fx.custody,
        expectedBounds: amendedBounds,
        rows: [{ ...appRow, connectionLimit: 2 }, serviceRow],
        runtimeMemberships: 0,
      })
    ).toThrow(/readback_guc_or_limit_mismatch/);
  });

  it("applies via SQL + OpenBao KV v2 CAS PATCH preserving sibling keys, refusing cas=0 and running materialize phases in order", async () => {
    const fx = makeFixture();
    const workDir = mkdtempSync(path.join(tmpdir(), "amend-apply-test-"));
    try {
      makeTempCatalogRepo(
        workDir,
        `name: poly\ntype: node\nnode_id: "${nodeId}"\ndatabase:\n  production:\n    tier: dedicated\n    placement: akash-cell\n`
      );
      let kvVersion = 7;
      const kvData: Record<string, string> = {
        DATABASE_CELL_APPLIED_CUSTODY_JSON: JSON.stringify(fx.custody),
        DATABASE_CELL_APPLIED_EVIDENCE_BUNDLE_JSON: JSON.stringify(fx.bundle),
        DATABASE_CELL_PLACEMENT_RECEIPT_JSON: JSON.stringify({
          allocationEnvironment: "production",
          targetBuildSha: "a".repeat(40),
          binding: {
            version: 1,
            phase: "applied",
            cogniKey: "poly-primary",
            receiptId: "22222222-2222-4222-8222-222222222222",
            provider: "akash",
            dseq: "1001",
            providerAccount: `akash1${"a".repeat(38)}`,
            failureDomainId: `akash:akash1${"a".repeat(38)}:1001`,
            nodeId,
            nodeSlug: "poly",
            environment: "production",
            databaseName: "cogni_poly",
            appRole: "app_poly",
            serviceRole: "service_poly",
            probeRole: "probe_poly",
            budgetProfile: "dedicated-high-throughput-v1",
            systemIdentifier: "9876543210123456789",
            appliedSdlHash: "4".repeat(64),
            manualProvenance: fx.custody.manualProvenance,
            endpoint: {
              host: "poly-db.example.org",
              port: 15432,
              tlsMode: "verify-full",
              tlsCertificateSha256: sha(fx.custody.tlsCertificate),
            },
            cutover: {
              packetSha256: fx.manualPacket.sha256,
              actorId: fx.executionActor.id,
              approvedAt: "2026-10-15T06:00:00Z",
            },
            readyAt: "2026-10-15T06:00:00Z",
          },
          registration: {
            kind: "audited-manual",
            registeredAt: "2026-10-15T06:00:00Z",
            manualCutoverPacketSha256: fx.manualPacket.sha256,
            readmissionReceiptId: fx.readmission.sha256,
            sourceSystemIdentifier: "12",
            executionActor: fx.executionActor,
            approvalAuthority: fx.approvalAuthority,
            scheduledBackupReceiptSha256: "7".repeat(64),
            independentRecoveryReceiptSha256: "8".repeat(64),
            appAllocationReceiptId: "33333333-3333-4333-8333-333333333333",
            appSdlHash: "9".repeat(64),
            appDsnSha256: sha(fx.custody.app.dsn),
            serviceDsnSha256: sha(fx.custody.service.dsn),
            migrationDsnSha256: sha(fx.custody.app.dsn),
            migrationConsumer: "app-database-url",
            tlsTrustKind: "system",
            runtimePoolLimits: { replicaCount: 1, app: 1, service: 2, read: 1 },
          },
        }),
        SIBLING_PRESERVED_KEY: "do-not-clobber",
      };
      const httpCalls: {
        method: string;
        headers: HeadersInit | undefined;
        body: unknown;
      }[] = [];
      const mockFetch = vi.fn(
        async (_url: string | URL | Request, init?: RequestInit) => {
          const method = init?.method ?? "GET";
          httpCalls.push({
            method,
            headers: init?.headers,
            body: init?.body ? JSON.parse(String(init.body)) : undefined,
          });
          if (method === "GET") {
            return new Response(
              JSON.stringify({
                data: { data: { ...kvData }, metadata: { version: kvVersion } },
              }),
              { status: 200 }
            );
          }
          if (method === "PATCH") {
            const parsed = JSON.parse(String(init?.body)) as {
              options?: { cas?: number };
              data: Record<string, string>;
            };
            expect(parsed.options?.cas).toBe(kvVersion);
            kvVersion += 1;
            Object.assign(kvData, parsed.data);
            return new Response(
              JSON.stringify({ data: { version: kvVersion } }),
              {
                status: 200,
              }
            );
          }
          return new Response(null, { status: 405 });
        }
      );

      const materializeCalls: string[] = [];
      const result = await applyRoleBudgetAmendment(
        {
          node: "poly",
          rootDsn:
            "postgresql://postgres:rootpw@poly-db.example.org:15432/postgres?sslmode=verify-full",
          targetBudgetProfile: "dedicated-high-throughput-v1",
          targetRuntimePoolLimits: {
            replicaCount: 1,
            app: 2,
            service: 4,
            read: 2,
          },
          executionActor: fx.executionActor,
          approvalAuthority: fx.approvalAuthority,
          delegationArtifact: fx.delegation.artifact,
          amendedAt: "2026-10-16T01:00:00Z",
          materialize: true,
        },
        {
          repoRoot: workDir,
          baoAddr: "https://vault.example.internal",
          baoToken: "hvs.fixture",
          nowMs: Date.parse("2026-10-16T01:00:00Z"),
          fetchImpl: mockFetch as typeof fetch,
          dbExecutor: async ({ expectedBounds, sql }) => {
            expect(sql).toContain('ALTER ROLE "app_poly" CONNECTION LIMIT 8;');
            return expectedBounds.map((bounds) => ({
              ...bounds,
              canLogin: true,
              roleReadOnly: false,
            }));
          },
          materializePhase: ({ phase, env }) => {
            materializeCalls.push(phase);
            expect(env.SECRET_MATERIALIZE_PHASE).toBe(phase);
            expect(env.DATABASE_CELL_CONTROL_NODE_ID).toBe(nodeId);
            expect(env.DATABASE_CELL_REGISTER_COGNI_KEY).toBe("poly-primary");
          },
        }
      );

      expect(result.sequence).toBe(1);
      expect(result.beforeVersion).toBe(7);
      expect(result.afterVersion).toBe(8);
      expect(result.readbackMatched).toBe(true);
      expect(kvData.SIBLING_PRESERVED_KEY).toBe("do-not-clobber");
      expect(httpCalls.map((c) => c.method)).toEqual(["GET", "PATCH", "GET"]);
      const patchHeaders = httpCalls[1]?.headers as Record<string, string>;
      expect(patchHeaders["Content-Type"]).toBe("application/merge-patch+json");
      expect(materializeCalls).toEqual([
        "database-cell-register-applied",
        "database-cell-probe-custody",
      ]);

      // Refuse cas=0 (bank not yet created)
      kvVersion = 0;
      await expect(
        applyRoleBudgetAmendment(
          {
            node: "poly",
            rootDsn:
              "postgresql://postgres:rootpw@poly-db.example.org:15432/postgres?sslmode=verify-full",
            targetBudgetProfile: "dedicated-high-throughput-v1",
            executionActor: fx.executionActor,
            approvalAuthority: fx.approvalAuthority,
            delegationArtifact: fx.delegation.artifact,
            amendedAt: "2026-10-16T01:00:00Z",
          },
          {
            repoRoot: workDir,
            baoAddr: "https://vault.example.internal",
            baoToken: "hvs.fixture",
            nowMs: Date.parse("2026-10-16T01:00:00Z"),
            fetchImpl: mockFetch as typeof fetch,
          }
        )
      ).rejects.toThrow(/cas_positive_required/);

      // Refuse non-dedicated catalog tier
      makeTempCatalogRepo(
        workDir,
        `name: poly\ntype: node\nnode_id: "${nodeId}"\ndatabase:\n  production:\n    tier: shared\n`
      );
      await expect(
        applyRoleBudgetAmendment(
          {
            node: "poly",
            rootDsn:
              "postgresql://postgres:rootpw@poly-db.example.org:15432/postgres?sslmode=verify-full",
            targetBudgetProfile: "dedicated-high-throughput-v1",
            executionActor: fx.executionActor,
            approvalAuthority: fx.approvalAuthority,
            delegationArtifact: fx.delegation.artifact,
          },
          {
            repoRoot: workDir,
            baoAddr: "https://vault.example.internal",
            baoToken: "hvs.fixture",
            fetchImpl: mockFetch as typeof fetch,
          }
        )
      ).rejects.toThrow(/catalog_ownership_mismatch/);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("supports CLI --plan via --input-file cleanly without mutating live resources", () => {
    const fx = makeFixture();
    const workDir = mkdtempSync(path.join(tmpdir(), "amend-cli-plan-"));
    try {
      const inputPath = path.join(workDir, "plan-input.json");
      writeFileSync(
        inputPath,
        JSON.stringify({
          custody: fx.custody,
          bundle: fx.bundle,
          budgetProfiles,
          targetBudgetProfile: "dedicated-high-throughput-v1",
          targetRuntimePoolLimits: {
            replicaCount: 1,
            app: 2,
            service: 4,
            read: 2,
          },
          executionActor: fx.executionActor,
          approvalAuthority: fx.approvalAuthority,
          delegationArtifact: fx.delegation.artifact,
          amendedAt: "2026-10-16T01:00:00Z",
          nowMs: Date.parse("2026-10-16T01:00:00Z"),
        })
      );
      const out = execFileSync(
        "pnpm",
        [
          "--dir",
          repoRoot,
          "exec",
          "tsx",
          "scripts/lib/amend-database-cell-role-budget.ts",
          "--plan",
          "--input-file",
          inputPath,
        ],
        {
          encoding: "utf8",
        }
      );
      const parsed = JSON.parse(out) as {
        sequence: number;
        sql: string[];
        custody: { budgetAmendment: { sequence: number } };
      };
      expect(parsed.sequence).toBe(1);
      expect(parsed.custody.budgetAmendment.sequence).toBe(1);
      expect(parsed.sql).toContain('ALTER ROLE "app_poly" CONNECTION LIMIT 8;');
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
