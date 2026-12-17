// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@scripts/lib/amend-database-cell-role-budget`
 * Purpose: Plan and apply day-2 dedicated database cell role-budget amendments atomically.
 * Scope: Pure amendment planner (--plan) and break-glass root SQL + OpenBao KV v2 CAS executor (--apply); does not mutate cutover artifacts or bypass OpenFGA.
 * Invariants: Cutover artifacts stay frozen; SQL never emits LOGIN/NOLOGIN; OpenBao writes use HTTP PATCH with cas > 0 and readback.
 * Side-effects: IO
 * Links: https://cognidao.org/knowledge/database-state-cell-lifecycle, scripts/lib/materialize-database-cell-placement.ts
 * @internal
 */
import { spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { checkServerIdentity, type PeerCertificate } from "node:tls";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  DatabaseCellAppliedCustodySchema,
  DatabaseCellRoleBoundsSchema,
  DatabaseCellRuntimePoolLimitsSchema,
  databaseCellBudgetProfileSchema,
  parseDatabaseBudgetProfiles,
} from "../../nodes/operator/app/src/shared/secrets/database-cell-binding.data";
import {
  AppliedDatabaseCellReceiptSchema,
  DatabaseCellAppliedEvidenceBundleSchema,
  qualifyAppliedRoleBudgetAmendment,
  roleBoundsEqual,
  roleBoundsForBudgetProfile,
} from "../../nodes/operator/app/src/shared/secrets/database-cell-placement.data";
import type {
  DatabaseCellAppliedCustody,
  DatabaseCellAppliedEvidenceBundle,
  DatabaseCellBudgetProfileName,
  DatabaseCellObservedRoleBounds,
  DatabaseCellRoleBounds,
  DatabaseCellRoleBudgetAmendmentArtifact,
  DatabaseCellRoleBudgetAmendmentStep,
  DatabaseCellRuntimePoolLimits,
} from "../../nodes/operator/app/src/types/database-cell";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const timestamp = z.string().datetime({ offset: true });
const pgIdentifier = /^[a-z_][a-z0-9_]{0,62}$/;
const nodeSlugSchema = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);

const ExecutionActorSchema = z
  .object({ kind: z.enum(["agent", "human"]), id: z.string().uuid() })
  .strict();

const ApprovalAuthoritySchema = z
  .object({
    kind: z.literal("conversation-user"),
    label: z.literal("CEO"),
    humanAppUserId: z.string().uuid().nullable(),
    source: z.literal("direct-user-instruction"),
    decisionRef: z.string().min(1).max(2048),
    capturedAt: timestamp,
    delegationDigest: digest,
  })
  .strict();

const DelegationArtifactSchema = z
  .object({
    mediaType: z.literal("application/json"),
    sha256: digest,
    bytesBase64: z.string().min(1).max(262144),
  })
  .strict();

function parseObservedRoleBounds(raw: unknown): DatabaseCellObservedRoleBounds {
  const rec = z
    .object({
      canLogin: z.boolean(),
      roleReadOnly: z.boolean(),
    })
    .passthrough()
    .parse(raw);
  const { canLogin, roleReadOnly, ...bounds } = rec;
  return {
    ...DatabaseCellRoleBoundsSchema.parse(bounds),
    canLogin,
    roleReadOnly,
  };
}

const PlanInputSchema = z
  .object({
    custody: z
      .unknown()
      .transform(
        (val): DatabaseCellAppliedCustody =>
          DatabaseCellAppliedCustodySchema.parse(val)
      ),
    bundle: z
      .unknown()
      .transform(
        (val): DatabaseCellAppliedEvidenceBundle =>
          DatabaseCellAppliedEvidenceBundleSchema.parse(val)
      ),
    budgetProfiles: z.unknown(),
    targetBudgetProfile: z
      .unknown()
      .transform(
        (val): DatabaseCellBudgetProfileName =>
          databaseCellBudgetProfileSchema.parse(val)
      ),
    targetRuntimePoolLimits: z
      .unknown()
      .transform(
        (val): DatabaseCellRuntimePoolLimits =>
          DatabaseCellRuntimePoolLimitsSchema.parse(val)
      )
      .optional(),
    executionActor: ExecutionActorSchema,
    approvalAuthority: ApprovalAuthoritySchema,
    delegationArtifact: DelegationArtifactSchema,
    amendedAt: timestamp.optional(),
    observedAfterApply: z
      .array(z.unknown())
      .length(2)
      .transform((roles): DatabaseCellObservedRoleBounds[] =>
        roles.map((role) => parseObservedRoleBounds(role))
      )
      .optional(),
    nowMs: z.number().finite().optional(),
  })
  .strict();

const ManualCutoverPacketSliceSchema = z.object({
  nodeId: z.string().uuid(),
  nodeSlug: z.string().min(1),
  environment: z.literal("production"),
  primary: z.object({
    systemIdentifier: z.string().regex(/^[0-9]+$/),
  }),
  preservedRoleBounds: z
    .object({
      roles: z
        .array(z.unknown())
        .length(2)
        .transform((roles): DatabaseCellRoleBounds[] =>
          roles.map((role) => DatabaseCellRoleBoundsSchema.parse(role))
        ),
    })
    .optional(),
});

const PgRoleRowSchema = z.object({
  name: z.string(),
  canLogin: z.boolean(),
  connectionLimit: z.coerce.number().int(),
  rolsuper: z.boolean(),
  rolinherit: z.boolean(),
  rolcreaterole: z.boolean(),
  rolcreatedb: z.boolean(),
  rolreplication: z.boolean(),
  rolbypassrls: z.boolean(),
  rolconfig: z.array(z.string()).nullable(),
});

const OpenBaoKvGetSchema = z.object({
  data: z.object({
    metadata: z.object({
      version: z.number().int(),
    }),
    data: z.record(z.string(), z.unknown()),
  }),
});

export interface RoleBudgetAmendmentPlan {
  readonly sql: readonly string[];
  readonly custody: DatabaseCellAppliedCustody;
  readonly bundle: DatabaseCellAppliedEvidenceBundle;
  readonly artifact: DatabaseCellRoleBudgetAmendmentArtifact;
  readonly artifactSha256: string;
  readonly sequence: number;
  readonly priorBudgetProfile: DatabaseCellBudgetProfileName;
  readonly amendedBudgetProfile: DatabaseCellBudgetProfileName;
}

export interface PgRoleQueryRow {
  readonly name: string;
  readonly canLogin: boolean;
  readonly connectionLimit: number;
  readonly rolsuper: boolean;
  readonly rolinherit: boolean;
  readonly rolcreaterole: boolean;
  readonly rolcreatedb: boolean;
  readonly rolreplication: boolean;
  readonly rolbypassrls: boolean;
  readonly rolconfig: readonly string[] | null;
}

export interface ApplyDatabaseRoleBudgetDeps {
  readonly repoRoot?: string;
  readonly baoAddr?: string;
  readonly baoToken?: string;
  readonly nowMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly dbExecutor?: (input: {
    readonly rootDsn: string;
    readonly custody: DatabaseCellAppliedCustody;
    readonly expectedSystemIdentifier: string;
    readonly sql: readonly string[];
    readonly expectedBounds: readonly DatabaseCellRoleBounds[];
  }) => Promise<readonly DatabaseCellObservedRoleBounds[]>;
  readonly materializePhase?: (input: {
    readonly phase:
      | "database-cell-register-applied"
      | "database-cell-probe-custody";
    readonly controller: string;
    readonly env: Record<string, string>;
  }) => void;
}

export interface ApplyDatabaseRoleBudgetInput {
  readonly node: string;
  readonly rootDsn: string;
  readonly targetBudgetProfile: DatabaseCellBudgetProfileName;
  readonly targetRuntimePoolLimits?: DatabaseCellRuntimePoolLimits | undefined;
  readonly executionActor: z.infer<typeof ExecutionActorSchema>;
  readonly approvalAuthority: z.infer<typeof ApprovalAuthoritySchema>;
  readonly delegationArtifact: z.infer<typeof DelegationArtifactSchema>;
  readonly amendedAt?: string | undefined;
  readonly materialize?: boolean | undefined;
  readonly cogniKey?: string | undefined;
  readonly manualCutoverPacketSha256?: string | undefined;
  readonly readmissionReceiptId?: string | undefined;
}

const sha256Hex = (value: string | Uint8Array): string =>
  createHash("sha256").update(value).digest("hex");

function assertPgIdentifier(value: string, label: string): string {
  if (!pgIdentifier.test(value)) {
    throw new Error(`amend_invalid_pg_identifier:${label}`);
  }
  return value;
}

function parsePgDurationMs(raw: string): number {
  const value = raw.trim();
  if (/^\d+$/.test(value)) return Number(value);
  const ms = /^(\d+)ms$/i.exec(value);
  if (ms?.[1]) return Number(ms[1]);
  const sec = /^(\d+)s$/i.exec(value);
  if (sec?.[1]) return Number(sec[1]) * 1000;
  const min = /^(\d+)min$/i.exec(value);
  if (min?.[1]) return Number(min[1]) * 60_000;
  throw new Error(`amend_unparseable_pg_duration:${raw}`);
}

function parsePgSizeMiB(raw: string): number {
  const value = raw.trim();
  if (/^-?\d+$/.test(value)) {
    const kb = Number(value);
    return kb < 0 ? kb : kb / 1024;
  }
  const kb = /^(\d+)kB$/i.exec(value);
  if (kb?.[1]) return Number(kb[1]) / 1024;
  const mb = /^(\d+)MB$/i.exec(value);
  if (mb?.[1]) return Number(mb[1]);
  const gb = /^(\d+)GB$/i.exec(value);
  if (gb?.[1]) return Number(gb[1]) * 1024;
  throw new Error(`amend_unparseable_pg_size:${raw}`);
}

function parseRoleConfigEntryMap(
  rolconfig: readonly string[] | null
): Map<string, string> {
  const entries = new Map<string, string>();
  for (const item of rolconfig ?? []) {
    const sep = item.indexOf("=");
    if (sep <= 0) continue;
    entries.set(item.slice(0, sep), item.slice(sep + 1));
  }
  return entries;
}

export function buildRoleBudgetAmendmentSql(input: {
  readonly custody: DatabaseCellAppliedCustody;
  readonly amendedRoleBounds: readonly DatabaseCellRoleBounds[];
}): string[] {
  const { custody, amendedRoleBounds } = input;
  const appRole = assertPgIdentifier(custody.appRole, "appRole");
  const serviceRole = assertPgIdentifier(custody.serviceRole, "serviceRole");
  const appBounds = amendedRoleBounds.find((role) => role.name === appRole);
  const serviceBounds = amendedRoleBounds.find(
    (role) => role.name === serviceRole
  );
  if (!appBounds || !serviceBounds) {
    throw new Error("amend_role_bounds_missing_runtime_role");
  }
  const migrationRole =
    custody.migration.kind === "dedicated-migration-url"
      ? assertPgIdentifier(
          decodeURIComponent(new URL(custody.migration.dsn).username),
          "migrationRole"
        )
      : null;

  const statements: string[] = [];
  if (migrationRole) {
    statements.push(
      `REVOKE SET ON PARAMETER temp_file_limit FROM PUBLIC, "${appRole}", "${serviceRole}", "${migrationRole}";`,
      `ALTER ROLE "${migrationRole}" SET statement_timeout = '900000ms';`,
      `ALTER ROLE "${migrationRole}" SET lock_timeout = '${appBounds.lockTimeoutMs}ms';`,
      `ALTER ROLE "${migrationRole}" SET idle_in_transaction_session_timeout = '${appBounds.idleInTransactionTimeoutMs}ms';`,
      `ALTER ROLE "${migrationRole}" SET temp_file_limit = '${appBounds.tempFileLimitMiB}MB';`,
      `ALTER ROLE "${migrationRole}" SET work_mem = '${appBounds.workMemMiB}MB';`
    );
  } else {
    statements.push(
      `REVOKE SET ON PARAMETER temp_file_limit FROM PUBLIC, "${appRole}", "${serviceRole}";`
    );
  }

  for (const [role, bounds] of [
    [appRole, appBounds],
    [serviceRole, serviceBounds],
  ] as const) {
    if (
      !Number.isSafeInteger(bounds.connectionLimit) ||
      bounds.connectionLimit <= 0
    ) {
      throw new Error("amend_invalid_connection_limit");
    }
    statements.push(
      `ALTER ROLE "${role}" CONNECTION LIMIT ${bounds.connectionLimit};`,
      `ALTER ROLE "${role}" SET statement_timeout = '${bounds.statementTimeoutMs}ms';`,
      `ALTER ROLE "${role}" SET lock_timeout = '${bounds.lockTimeoutMs}ms';`,
      `ALTER ROLE "${role}" SET idle_in_transaction_session_timeout = '${bounds.idleInTransactionTimeoutMs}ms';`,
      `ALTER ROLE "${role}" SET temp_file_limit = '${bounds.tempFileLimitMiB}MB';`,
      `ALTER ROLE "${role}" SET work_mem = '${bounds.workMemMiB}MB';`
    );
  }
  return statements;
}

/** Pure planner for day-2 dedicated-cell role-budget and pool amendments. */
export function planRoleBudgetAmendment(
  rawInput: unknown
): RoleBudgetAmendmentPlan {
  const input = PlanInputSchema.parse(rawInput);
  const { custody, bundle } = input;
  const profiles = parseDatabaseBudgetProfiles(input.budgetProfiles);
  const nowMs = input.nowMs ?? Date.now();
  if (bundle.nodeId !== custody.nodeId || bundle.environment !== "production") {
    throw new Error("amend_bundle_owner_mismatch");
  }
  const manualArtifacts = bundle.artifacts.filter(
    (artifact) => artifact.kind === "manual-cutover"
  );
  const manualArtifact = manualArtifacts[0];
  if (manualArtifacts.length !== 1 || !manualArtifact) {
    throw new Error("amend_manual_cutover_missing_or_ambiguous");
  }
  const manualCutover = ManualCutoverPacketSliceSchema.parse(
    JSON.parse(
      Buffer.from(manualArtifact.bytesBase64, "base64").toString("utf8")
    )
  );
  if (
    manualCutover.nodeId !== custody.nodeId ||
    manualCutover.nodeSlug !== custody.nodeSlug ||
    (custody.nativeControl &&
      custody.nativeControl.provenance.systemIdentifier !==
        manualCutover.primary.systemIdentifier)
  ) {
    throw new Error("amend_manual_cutover_identity_mismatch");
  }

  const existingAmendmentArtifacts = bundle.artifacts.filter(
    (artifact) => artifact.kind === "role-budget-amendment"
  );
  if (existingAmendmentArtifacts.length > 1) {
    throw new Error("amend_ambiguous_existing_amendment");
  }
  const existingArtifact = existingAmendmentArtifacts[0];
  if (Boolean(existingArtifact) !== Boolean(custody.budgetAmendment)) {
    throw new Error("amend_custody_bundle_parity_mismatch");
  }

  let priorSteps: readonly DatabaseCellRoleBudgetAmendmentStep[] = [];
  let sequence = 1;
  let priorBudgetProfile: DatabaseCellBudgetProfileName = custody.budgetProfile;
  let priorRoleBounds: readonly DatabaseCellRoleBounds[] = custody.budget.roles;
  let priorRuntimePoolLimits: DatabaseCellRuntimePoolLimits | undefined =
    custody.runtimePoolLimits;

  if (existingArtifact && custody.budgetAmendment) {
    const existingQualified = qualifyAppliedRoleBudgetAmendment(
      JSON.parse(
        Buffer.from(existingArtifact.bytesBase64, "base64").toString("utf8")
      ),
      profiles,
      { nowMs }
    );
    const latest = existingQualified.latestStep;
    if (
      existingQualified.nodeId !== custody.nodeId ||
      existingQualified.nodeSlug !== custody.nodeSlug ||
      existingQualified.databaseName !== custody.databaseName ||
      existingQualified.appRole !== custody.appRole ||
      existingQualified.serviceRole !== custody.serviceRole ||
      existingQualified.systemIdentifier !==
        manualCutover.primary.systemIdentifier ||
      custody.budgetAmendment.receiptSha256 !== existingArtifact.sha256 ||
      custody.budgetAmendment.sequence !== latest.sequence ||
      custody.budgetAmendment.amendedAt !== latest.amendedAt ||
      custody.budgetAmendment.priorBudgetProfile !==
        latest.priorBudgetProfile ||
      custody.budgetProfile !== latest.amendedBudgetProfile ||
      !roleBoundsEqual(custody.budget.roles, latest.amendedRoleBounds) ||
      JSON.stringify(custody.runtimePoolLimits ?? null) !==
        JSON.stringify(latest.amendedRuntimePoolLimits ?? null)
    ) {
      throw new Error("amend_existing_amendment_custody_mismatch");
    }
    priorSteps = existingQualified.amendments;
    sequence = latest.sequence + 1;
    priorBudgetProfile = latest.amendedBudgetProfile;
    priorRoleBounds = latest.amendedRoleBounds;
    priorRuntimePoolLimits = latest.amendedRuntimePoolLimits;
  } else if (
    manualCutover.preservedRoleBounds &&
    !roleBoundsEqual(priorRoleBounds, manualCutover.preservedRoleBounds.roles)
  ) {
    throw new Error("amend_initial_bounds_differ_from_cutover_packet");
  }

  const amendedRoleBounds = roleBoundsForBudgetProfile(
    custody.appRole,
    custody.serviceRole,
    input.targetBudgetProfile,
    profiles
  );
  const amendedRuntimePoolLimits =
    input.targetRuntimePoolLimits ?? custody.runtimePoolLimits;
  const amendedAt = input.amendedAt ?? new Date(nowMs).toISOString();
  const observedAfterApply: DatabaseCellObservedRoleBounds[] =
    input.observedAfterApply ??
    amendedRoleBounds.map((bounds) => ({
      ...bounds,
      canLogin: true,
      roleReadOnly: false,
    }));

  const nextStep: DatabaseCellRoleBudgetAmendmentStep = {
    sequence,
    amendedAt,
    executionActor: input.executionActor,
    approvalAuthority: input.approvalAuthority,
    delegationArtifact: input.delegationArtifact,
    priorBudgetProfile,
    amendedBudgetProfile: input.targetBudgetProfile,
    priorRoleBounds,
    amendedRoleBounds,
    ...(priorRuntimePoolLimits ? { priorRuntimePoolLimits } : {}),
    ...(amendedRuntimePoolLimits ? { amendedRuntimePoolLimits } : {}),
    observedAfterApply,
  };

  const artifact: DatabaseCellRoleBudgetAmendmentArtifact = {
    version: 1,
    event: "database_cell_role_budget_amended",
    nodeId: custody.nodeId,
    nodeSlug: custody.nodeSlug,
    environment: "production",
    databaseName: custody.databaseName,
    appRole: custody.appRole,
    serviceRole: custody.serviceRole,
    systemIdentifier: manualCutover.primary.systemIdentifier,
    amendments: [...priorSteps, nextStep],
  };

  qualifyAppliedRoleBudgetAmendment(artifact, profiles, { nowMs });

  const artifactBytes = Buffer.from(JSON.stringify(artifact), "utf8");
  const artifactSha256 = sha256Hex(artifactBytes);
  const artifactEnvelope = {
    kind: "role-budget-amendment" as const,
    mediaType: "application/json" as const,
    sha256: artifactSha256,
    bytesBase64: artifactBytes.toString("base64"),
  };
  const updatedBundle = DatabaseCellAppliedEvidenceBundleSchema.parse({
    ...bundle,
    artifacts: [
      ...bundle.artifacts.filter(
        (entry) => entry.kind !== "role-budget-amendment"
      ),
      artifactEnvelope,
    ],
  });
  const updatedCustody = DatabaseCellAppliedCustodySchema.parse({
    ...custody,
    budgetProfile: input.targetBudgetProfile,
    ...(amendedRuntimePoolLimits
      ? { runtimePoolLimits: amendedRuntimePoolLimits }
      : {}),
    budget: {
      kind: "preserved-role-bounds",
      roles: amendedRoleBounds,
    },
    budgetAmendment: {
      receiptSha256: artifactSha256,
      sequence,
      amendedAt,
      priorBudgetProfile,
    },
  });

  const sql = buildRoleBudgetAmendmentSql({ custody, amendedRoleBounds });
  return {
    sql,
    custody: updatedCustody,
    bundle: updatedBundle,
    artifact,
    artifactSha256,
    sequence,
    priorBudgetProfile,
    amendedBudgetProfile: input.targetBudgetProfile,
  };
}

export function verifyPreApplyRoleRows(input: {
  readonly custody: DatabaseCellAppliedCustody;
  readonly rows: readonly PgRoleQueryRow[];
}): void {
  const { custody, rows } = input;
  const byName = new Map(rows.map((row) => [row.name, row]));
  const app = byName.get(custody.appRole);
  const service = byName.get(custody.serviceRole);
  if (!app || !service || byName.size !== rows.length) {
    throw new Error("amend_runtime_roles_missing_or_ambiguous");
  }
  const checkBase = (row: PgRoleQueryRow, expectBypassRls: boolean) => {
    const config = parseRoleConfigEntryMap(row.rolconfig);
    const roleReadOnly = config.get("default_transaction_read_only") === "on";
    if (!row.canLogin || roleReadOnly) {
      throw new Error(`amend_contained_role_refused:${row.name}`);
    }
    if (
      !row.rolinherit ||
      row.rolsuper ||
      row.rolcreaterole ||
      row.rolcreatedb ||
      row.rolreplication ||
      row.rolbypassrls !== expectBypassRls
    ) {
      throw new Error(`amend_unexpected_role_attributes:${row.name}`);
    }
  };
  checkBase(app, false);
  checkBase(service, true);
}

export function verifyPostApplyRoleReadback(input: {
  readonly custody: DatabaseCellAppliedCustody;
  readonly expectedBounds: readonly DatabaseCellRoleBounds[];
  readonly rows: readonly PgRoleQueryRow[];
  readonly runtimeMemberships: number;
}): DatabaseCellObservedRoleBounds[] {
  const { custody, expectedBounds, rows, runtimeMemberships } = input;
  if (runtimeMemberships !== 0) {
    throw new Error("amend_unexpected_runtime_role_memberships");
  }
  verifyPreApplyRoleRows({ custody, rows });
  const byName = new Map(rows.map((row) => [row.name, row]));
  const observed: DatabaseCellObservedRoleBounds[] = [];
  for (const expected of expectedBounds) {
    const row = byName.get(expected.name);
    if (!row) {
      throw new Error(`amend_readback_missing_role:${expected.name}`);
    }
    const config = parseRoleConfigEntryMap(row.rolconfig);
    const requiredConfigEntries = [
      `statement_timeout=${expected.statementTimeoutMs}ms`,
      `lock_timeout=${expected.lockTimeoutMs}ms`,
      `idle_in_transaction_session_timeout=${expected.idleInTransactionTimeoutMs}ms`,
      `temp_file_limit=${expected.tempFileLimitMiB}MB`,
      `work_mem=${expected.workMemMiB}MB`,
    ];
    const rawConfig = row.rolconfig ?? [];
    if (
      requiredConfigEntries.some((entry) => !rawConfig.includes(entry)) ||
      row.connectionLimit !== expected.connectionLimit
    ) {
      throw new Error(`amend_readback_guc_or_limit_mismatch:${expected.name}`);
    }
    const statementTimeoutRaw = config.get("statement_timeout");
    const lockTimeoutRaw = config.get("lock_timeout");
    const idleTimeoutRaw = config.get("idle_in_transaction_session_timeout");
    const tempFileLimitRaw = config.get("temp_file_limit");
    const workMemRaw = config.get("work_mem");
    if (
      !statementTimeoutRaw ||
      !lockTimeoutRaw ||
      !idleTimeoutRaw ||
      !tempFileLimitRaw ||
      !workMemRaw
    ) {
      throw new Error(`amend_readback_missing_guc:${expected.name}`);
    }
    const parsed: DatabaseCellObservedRoleBounds = {
      name: expected.name,
      connectionLimit: row.connectionLimit,
      statementTimeoutMs: parsePgDurationMs(statementTimeoutRaw),
      lockTimeoutMs: parsePgDurationMs(lockTimeoutRaw),
      idleInTransactionTimeoutMs: parsePgDurationMs(idleTimeoutRaw),
      tempFileLimitMiB: parsePgSizeMiB(tempFileLimitRaw),
      workMemMiB: parsePgSizeMiB(workMemRaw),
      canLogin: row.canLogin,
      roleReadOnly: config.get("default_transaction_read_only") === "on",
    };
    if (
      !parsed.canLogin ||
      parsed.roleReadOnly ||
      parsed.statementTimeoutMs !== expected.statementTimeoutMs ||
      parsed.lockTimeoutMs !== expected.lockTimeoutMs ||
      parsed.idleInTransactionTimeoutMs !==
        expected.idleInTransactionTimeoutMs ||
      parsed.tempFileLimitMiB !== expected.tempFileLimitMiB ||
      parsed.workMemMiB !== expected.workMemMiB
    ) {
      throw new Error(`amend_readback_bounds_mismatch:${expected.name}`);
    }
    observed.push(parsed);
  }
  return observed;
}

async function executePostgresAmendment(input: {
  readonly rootDsn: string;
  readonly custody: DatabaseCellAppliedCustody;
  readonly expectedSystemIdentifier: string;
  readonly sql: readonly string[];
  readonly expectedBounds: readonly DatabaseCellRoleBounds[];
}): Promise<readonly DatabaseCellObservedRoleBounds[]> {
  const {
    custody,
    expectedSystemIdentifier,
    expectedBounds,
    sql: statements,
  } = input;
  const parsedUrl = new URL(input.rootDsn.trim());
  const expectedPort = Number(new URL(custody.app.dsn).port);
  if (
    !["postgres:", "postgresql:"].includes(parsedUrl.protocol) ||
    parsedUrl.hostname !== custody.canonicalEndpointHost ||
    Number(parsedUrl.port || 5432) !== expectedPort ||
    !parsedUrl.username ||
    !parsedUrl.password ||
    !["/postgres", `/${custody.databaseName}`].includes(parsedUrl.pathname) ||
    parsedUrl.searchParams.get("sslmode") !== "verify-full"
  ) {
    throw new Error("amend_root_dsn_scope_mismatch");
  }
  const expectedCertSha = sha256Hex(
    new X509Certificate(custody.tlsCertificate).raw
  );
  let peerCertSha: string | undefined;
  const pg = postgres({
    host: custody.canonicalEndpointHost,
    port: expectedPort,
    database: decodeURIComponent(parsedUrl.pathname.slice(1)),
    username: decodeURIComponent(parsedUrl.username),
    password: decodeURIComponent(parsedUrl.password),
    max: 1,
    connect_timeout: 10,
    idle_timeout: 5,
    prepare: false,
    connection: { application_name: "cogni_amend_database_cell_role_budget" },
    ssl: {
      rejectUnauthorized: true,
      servername: custody.canonicalEndpointHost,
      ...(custody.tls.kind === "private-ca"
        ? { ca: custody.tls.caCertificate }
        : {}),
      checkServerIdentity: (hostname: string, cert: PeerCertificate) => {
        const identityErr = checkServerIdentity(
          custody.canonicalEndpointHost,
          cert
        );
        if (identityErr) return identityErr;
        if (hostname !== custody.canonicalEndpointHost) {
          return new Error("amend_tls_hostname_mismatch");
        }
        peerCertSha = sha256Hex(cert.raw);
        if (peerCertSha !== expectedCertSha) {
          return new Error("amend_tls_leaf_mismatch");
        }
        return undefined;
      },
    },
  });

  const queryRoles = async (
    tx: postgres.TransactionSql | postgres.Sql
  ): Promise<{
    systemIdentifier: string;
    rows: readonly PgRoleQueryRow[];
    runtimeMemberships: number;
  }> => {
    const sysRows = await tx<
      { systemIdentifier: string }[]
    >`SELECT system_identifier::text AS "systemIdentifier" FROM pg_control_system()`;
    const systemIdentifier = sysRows[0]?.systemIdentifier ?? "";
    const roleRows = await tx`
      SELECT
        rolname AS name,
        rolcanlogin AS "canLogin",
        rolconnlimit AS "connectionLimit",
        rolsuper,
        rolinherit,
        rolcreaterole,
        rolcreatedb,
        rolreplication,
        rolbypassrls,
        rolconfig
      FROM pg_roles
      WHERE rolname IN (${custody.appRole}, ${custody.serviceRole})
    `;
    const memberRows = await tx<{ count: number }[]>`
      SELECT count(*)::int AS count
      FROM pg_auth_members membership
      JOIN pg_roles member ON member.oid = membership.member
      WHERE member.rolname IN (${custody.appRole}, ${custody.serviceRole})
    `;
    return {
      systemIdentifier,
      rows: z.array(PgRoleRowSchema).parse(roleRows),
      runtimeMemberships: memberRows[0]?.count ?? 0,
    };
  };

  try {
    const pre = await pg.begin("read only", async (tx) => queryRoles(tx));
    if (peerCertSha !== expectedCertSha) {
      throw new Error("amend_tls_evidence_missing");
    }
    if (pre.systemIdentifier !== expectedSystemIdentifier) {
      throw new Error("amend_native_system_identifier_mismatch");
    }
    if (pre.runtimeMemberships !== 0) {
      throw new Error("amend_unexpected_runtime_role_memberships");
    }
    verifyPreApplyRoleRows({ custody, rows: pre.rows });

    const observed = await pg.begin(async (tx) => {
      for (const statement of statements) {
        if (/\b(NO)?LOGIN\b/i.test(statement)) {
          throw new Error("amend_forbidden_login_clause");
        }
        await tx.unsafe(statement);
      }
      const post = await queryRoles(tx);
      if (post.systemIdentifier !== expectedSystemIdentifier) {
        throw new Error("amend_native_system_identifier_mismatch");
      }
      return verifyPostApplyRoleReadback({
        custody,
        expectedBounds,
        rows: post.rows,
        runtimeMemberships: post.runtimeMemberships,
      });
    });
    return observed;
  } finally {
    await pg.end({ timeout: 5 });
  }
}

function readCatalogOwnershipAndController(repoRoot: string, node: string) {
  const catalogDir = path.join(repoRoot, "infra", "catalog");
  const catalogPath = path.join(catalogDir, `${node}.yaml`);
  const parsed = z
    .object({
      name: z.string(),
      type: z.string(),
      node_id: z.string().uuid(),
      database: z
        .object({
          production: z
            .object({
              tier: z.string(),
            })
            .optional(),
        })
        .optional(),
    })
    .parse(parseYaml(readFileSync(catalogPath, "utf8")));
  if (
    parsed.name !== node ||
    parsed.type !== "node" ||
    parsed.database?.production?.tier !== "dedicated"
  ) {
    throw new Error("amend_catalog_ownership_mismatch");
  }

  const controllers: string[] = [];
  for (const entry of readdirSync(catalogDir)) {
    if (!entry.endsWith(".yaml") || entry.startsWith("_")) continue;
    const raw = parseYaml(readFileSync(path.join(catalogDir, entry), "utf8"));
    const row = z
      .object({
        name: z.string().optional(),
        type: z.string().optional(),
        envs: z.array(z.string()).optional(),
        reliability: z
          .object({ controller: z.boolean().optional() })
          .optional(),
      })
      .safeParse(raw);
    if (
      row.success &&
      row.data.type === "node" &&
      row.data.reliability?.controller === true &&
      row.data.envs?.includes("production") &&
      row.data.name
    ) {
      controllers.push(row.data.name);
    }
  }
  const controller = controllers[0];
  if (controllers.length !== 1 || !controller) {
    throw new Error("amend_reliability_controller_unresolved");
  }
  return { nodeId: parsed.node_id, controller };
}

function loadBudgetProfilesFromRepo(repoRoot: string) {
  const profilesPath = path.join(
    repoRoot,
    "infra",
    "database-budget-profiles.yaml"
  );
  return parseDatabaseBudgetProfiles(
    parseYaml(readFileSync(profilesPath, "utf8"))
  );
}

/** Typed break-glass day-2 role-budget amendment executor against live PG + OpenBao CAS. */
export async function applyRoleBudgetAmendment(
  rawInput: ApplyDatabaseRoleBudgetInput,
  deps: ApplyDatabaseRoleBudgetDeps = {}
) {
  const node = nodeSlugSchema.parse(rawInput.node);
  const rootDsn = rawInput.rootDsn.trim();
  if (!rootDsn) {
    throw new Error("amend_root_dsn_required");
  }
  const repoRoot =
    deps.repoRoot ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const baoAddr = (deps.baoAddr ?? process.env.BAO_ADDR ?? "").replace(
    /\/+$/,
    ""
  );
  const baoToken = (deps.baoToken ?? process.env.BAO_TOKEN ?? "").trim();
  if (!baoAddr || !/^https?:\/\//.test(baoAddr) || !baoToken) {
    throw new Error("amend_openbao_credentials_required");
  }
  const fetchFn = deps.fetchImpl ?? fetch;
  const nowMs = deps.nowMs ?? Date.now();
  const catalog = readCatalogOwnershipAndController(repoRoot, node);
  const budgetProfiles = loadBudgetProfilesFromRepo(repoRoot);
  const bankUrl = `${baoAddr}/v1/cogni/data/production/${node}-database-cell`;

  const readBank = async () => {
    const res = await fetchFn(bankUrl, {
      method: "GET",
      headers: { "X-Vault-Token": baoToken },
    });
    if (!res.ok) {
      throw new Error(`amend_openbao_read_failed:${res.status}`);
    }
    const body = OpenBaoKvGetSchema.parse(await res.json());
    const version = body.data.metadata.version;
    if (!Number.isSafeInteger(version) || version <= 0) {
      throw new Error("amend_openbao_cas_positive_required");
    }
    return { version, data: body.data.data };
  };

  const initialBank = await readBank();
  const rawCustody = initialBank.data.DATABASE_CELL_APPLIED_CUSTODY_JSON;
  const rawBundle = initialBank.data.DATABASE_CELL_APPLIED_EVIDENCE_BUNDLE_JSON;
  if (typeof rawCustody !== "string" || typeof rawBundle !== "string") {
    throw new Error("amend_existing_cell_custody_or_bundle_missing");
  }
  const custody = DatabaseCellAppliedCustodySchema.parse(
    JSON.parse(rawCustody)
  );
  const bundle = DatabaseCellAppliedEvidenceBundleSchema.parse(
    JSON.parse(rawBundle)
  );
  if (custody.nodeId !== catalog.nodeId || custody.nodeSlug !== node) {
    throw new Error("amend_custody_catalog_owner_mismatch");
  }

  const prePlan = planRoleBudgetAmendment({
    custody,
    bundle,
    budgetProfiles,
    targetBudgetProfile: rawInput.targetBudgetProfile,
    ...(rawInput.targetRuntimePoolLimits
      ? { targetRuntimePoolLimits: rawInput.targetRuntimePoolLimits }
      : {}),
    executionActor: rawInput.executionActor,
    approvalAuthority: rawInput.approvalAuthority,
    delegationArtifact: rawInput.delegationArtifact,
    ...(rawInput.amendedAt ? { amendedAt: rawInput.amendedAt } : {}),
    nowMs,
  });

  const dbExecutor = deps.dbExecutor ?? executePostgresAmendment;
  const observedAfterApply = await dbExecutor({
    rootDsn,
    custody,
    expectedSystemIdentifier: prePlan.artifact.systemIdentifier,
    sql: prePlan.sql,
    expectedBounds: prePlan.custody.budget.roles,
  });

  const finalPlan = planRoleBudgetAmendment({
    custody,
    bundle,
    budgetProfiles,
    targetBudgetProfile: rawInput.targetBudgetProfile,
    ...(rawInput.targetRuntimePoolLimits
      ? { targetRuntimePoolLimits: rawInput.targetRuntimePoolLimits }
      : {}),
    executionActor: rawInput.executionActor,
    approvalAuthority: rawInput.approvalAuthority,
    delegationArtifact: rawInput.delegationArtifact,
    amendedAt: prePlan.custody.budgetAmendment?.amendedAt,
    observedAfterApply: [...observedAfterApply],
    nowMs,
  });

  const serializedCustody = JSON.stringify(finalPlan.custody);
  const serializedBundle = JSON.stringify(finalPlan.bundle);
  const patchRes = await fetchFn(bankUrl, {
    method: "PATCH",
    headers: {
      "X-Vault-Token": baoToken,
      "Content-Type": "application/merge-patch+json",
    },
    body: JSON.stringify({
      options: { cas: initialBank.version },
      data: {
        DATABASE_CELL_APPLIED_CUSTODY_JSON: serializedCustody,
        DATABASE_CELL_APPLIED_EVIDENCE_BUNDLE_JSON: serializedBundle,
      },
    }),
  });
  if (!patchRes.ok) {
    throw new Error(`amend_openbao_cas_patch_failed:${patchRes.status}`);
  }
  const patchBody = z
    .object({ data: z.object({ version: z.number().int() }).optional() })
    .safeParse(await patchRes.json().catch(() => ({})));
  const returnedVersion = patchBody.success
    ? patchBody.data.data?.version
    : undefined;
  if (
    returnedVersion !== undefined &&
    returnedVersion !== initialBank.version + 1
  ) {
    throw new Error("amend_openbao_cas_version_mismatch");
  }

  const readback = await readBank();
  if (
    readback.version < initialBank.version + 1 ||
    readback.data.DATABASE_CELL_APPLIED_CUSTODY_JSON !== serializedCustody ||
    readback.data.DATABASE_CELL_APPLIED_EVIDENCE_BUNDLE_JSON !==
      serializedBundle
  ) {
    throw new Error("amend_openbao_readback_mismatch");
  }
  for (const [key, priorValue] of Object.entries(initialBank.data)) {
    if (
      key === "DATABASE_CELL_APPLIED_CUSTODY_JSON" ||
      key === "DATABASE_CELL_APPLIED_EVIDENCE_BUNDLE_JSON"
    ) {
      continue;
    }
    if (JSON.stringify(readback.data[key]) !== JSON.stringify(priorValue)) {
      throw new Error(`amend_openbao_sibling_key_mutated:${key}`);
    }
  }

  const materializedPhases: string[] = [];
  if (rawInput.materialize) {
    let cogniKey = rawInput.cogniKey;
    let packetSha256 = rawInput.manualCutoverPacketSha256;
    let readmissionId = rawInput.readmissionReceiptId;
    if (!cogniKey || !packetSha256 || !readmissionId) {
      const rawReceipt = readback.data.DATABASE_CELL_PLACEMENT_RECEIPT_JSON;
      if (typeof rawReceipt === "string" && rawReceipt.trim()) {
        const parsedReceipt = AppliedDatabaseCellReceiptSchema.parse(
          JSON.parse(rawReceipt)
        );
        cogniKey ??= parsedReceipt.binding.cogniKey;
        packetSha256 ??= parsedReceipt.registration?.manualCutoverPacketSha256;
        readmissionId ??= parsedReceipt.registration?.readmissionReceiptId;
      }
    }
    if (!cogniKey || !packetSha256 || !readmissionId) {
      throw new Error("amend_materialize_registration_references_missing");
    }
    const phaseRunner =
      deps.materializePhase ??
      ((options: {
        readonly phase:
          | "database-cell-register-applied"
          | "database-cell-probe-custody";
        readonly controller: string;
        readonly env: Record<string, string>;
      }) => {
        const scriptPath = path.join(
          repoRoot,
          "scripts",
          "ci",
          "secret-materialize.sh"
        );
        const result = spawnSync(
          "bash",
          [scriptPath, "production", options.controller],
          {
            cwd: repoRoot,
            env: options.env,
            stdio: "inherit",
          }
        );
        if (result.error || result.status !== 0) {
          throw new Error(`amend_materialize_phase_failed:${options.phase}`);
        }
      });
    const baseEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string"
      )
    );
    for (const phase of [
      "database-cell-register-applied",
      "database-cell-probe-custody",
    ] as const) {
      phaseRunner({
        phase,
        controller: catalog.controller,
        env: {
          ...baseEnv,
          SECRET_MATERIALIZE_PHASE: phase,
          DATABASE_CELL_CONTROL_NODE_ID: catalog.nodeId,
          DATABASE_CELL_REGISTER_COGNI_KEY: cogniKey,
          DATABASE_CELL_REGISTER_PACKET_SHA256: packetSha256,
          DATABASE_CELL_REGISTER_READMISSION_SHA256: readmissionId,
        },
      });
      materializedPhases.push(phase);
    }
  }

  return {
    nodeSlug: node,
    nodeId: catalog.nodeId,
    sequence: finalPlan.sequence,
    priorBudgetProfile: finalPlan.priorBudgetProfile,
    amendedBudgetProfile: finalPlan.amendedBudgetProfile,
    artifactSha256: finalPlan.artifactSha256,
    beforeVersion: initialBank.version,
    afterVersion: readback.version,
    readbackMatched: true,
    materializedPhases,
  };
}

function parseCliArgs(argv: readonly string[]): Map<string, string | boolean> {
  const args = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token?.startsWith("--")) {
      throw new Error(`amend_unexpected_argument:${token ?? ""}`);
    }
    const key = token.slice(2);
    if (key === "plan" || key === "apply" || key === "materialize") {
      args.set(key, true);
      continue;
    }
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      throw new Error(`amend_missing_flag_value:${token}`);
    }
    args.set(key, next);
    i += 1;
  }
  return args;
}

const getStringFlag = (
  flags: Map<string, string | boolean>,
  name: string
): string | undefined => {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
};

async function runCli(): Promise<void> {
  const flags = parseCliArgs(process.argv.slice(2));
  const isPlan = flags.get("plan") === true;
  const isApply = flags.get("apply") === true;
  if (isPlan === isApply) {
    throw new Error("amend_exactly_one_mode_required");
  }
  const repoRoot =
    getStringFlag(flags, "repo-root") ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

  if (isPlan) {
    const inputFile = getStringFlag(flags, "input-file");
    const raw = inputFile
      ? JSON.parse(readFileSync(inputFile, "utf8"))
      : (() => {
          const custodyFile = getStringFlag(flags, "custody-file");
          const bundleFile = getStringFlag(flags, "bundle-file");
          const authorityFile = getStringFlag(flags, "authority-file");
          const targetProfile = getStringFlag(flags, "target-profile");
          const poolsJson = getStringFlag(flags, "runtime-pools-json");
          if (!custodyFile || !bundleFile || !authorityFile || !targetProfile) {
            throw new Error("amend_plan_required_inputs_missing");
          }
          const authority = JSON.parse(readFileSync(authorityFile, "utf8"));
          return {
            custody: JSON.parse(readFileSync(custodyFile, "utf8")),
            bundle: JSON.parse(readFileSync(bundleFile, "utf8")),
            targetBudgetProfile: targetProfile,
            ...(poolsJson
              ? { targetRuntimePoolLimits: JSON.parse(poolsJson) }
              : {}),
            ...(getStringFlag(flags, "amended-at")
              ? { amendedAt: getStringFlag(flags, "amended-at") }
              : {}),
            ...authority,
          };
        })();
    const result = planRoleBudgetAmendment({
      ...raw,
      budgetProfiles:
        raw.budgetProfiles ?? loadBudgetProfilesFromRepo(repoRoot),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  const node = getStringFlag(flags, "node");
  const targetBudgetProfile = databaseCellBudgetProfileSchema.parse(
    getStringFlag(flags, "target-profile")
  );
  const authorityFile = getStringFlag(flags, "authority-file");
  const rootDsnFile = getStringFlag(flags, "root-dsn-file");
  if (!node || !authorityFile) {
    throw new Error("amend_apply_required_flags_missing");
  }
  const authority = z
    .object({
      executionActor: ExecutionActorSchema,
      approvalAuthority: ApprovalAuthoritySchema,
      delegationArtifact: DelegationArtifactSchema,
    })
    .strict()
    .parse(JSON.parse(readFileSync(authorityFile, "utf8")));
  const rootDsn = rootDsnFile
    ? readFileSync(rootDsnFile, "utf8").trim()
    : readFileSync(0, "utf8").trim();
  const poolsJson = getStringFlag(flags, "runtime-pools-json");
  const result = await applyRoleBudgetAmendment(
    {
      node,
      rootDsn,
      targetBudgetProfile,
      ...(poolsJson
        ? {
            targetRuntimePoolLimits: DatabaseCellRuntimePoolLimitsSchema.parse(
              JSON.parse(poolsJson)
            ),
          }
        : {}),
      ...authority,
      ...(getStringFlag(flags, "amended-at")
        ? { amendedAt: getStringFlag(flags, "amended-at") }
        : {}),
      materialize: flags.get("materialize") === true,
      ...(getStringFlag(flags, "cogni-key")
        ? { cogniKey: getStringFlag(flags, "cogni-key") }
        : {}),
      ...(getStringFlag(flags, "packet-sha256")
        ? { manualCutoverPacketSha256: getStringFlag(flags, "packet-sha256") }
        : {}),
      ...(getStringFlag(flags, "readmission-id")
        ? { readmissionReceiptId: getStringFlag(flags, "readmission-id") }
        : {}),
    },
    { repoRoot }
  );
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1]?.endsWith("amend-database-cell-role-budget.ts")) {
  runCli().catch((error: unknown) => {
    const message =
      error instanceof Error ? error.message.split("\n")[0] : "unknown_error";
    process.stderr.write(`amend_database_cell_role_budget_failed:${message}\n`);
    process.exitCode = 1;
  });
}
