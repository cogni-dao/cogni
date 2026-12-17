// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/compute/akash-tx/akash-tx-actuator.test`
 * Purpose: Prove the behaviours that make this actuator irreplaceable by generic OSS —
 *   wallet-global serialization, the pre-transaction receipt, post-response-loss recovery,
 *   observable refusal, the fact that a database can NEVER refuse a paid lease (task.5135), and
 *   the authoritative binding of every paid mutation to the node that consumed it (task.5103) —
 *   the absence of any reconciliation (one transaction per call), and the composition root
 *   actually WIRING the release-side migration runner (story.5016).
 * Scope: Unit tests over fakes, plus one source-level probe of the composition root. Does NOT
 *   touch the Akash Console, a wallet, a Kubernetes API, or a database.
 * Invariants: no real provider IO; every "lost response" is simulated by a fake that has
 *   already allocated before it throws.
 * Side-effects: none
 * Links: ./akash-tx-actuator, @bootstrap/akash-tx-actuator, @ports/akash-tx.port, task.5095,
 *   task.5103, story.5016
 * @internal
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { rootCertificates } from "node:tls";

import type { ProvisionOutput, ProvisionSpec } from "@cogni/ai-tools";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import type {
  AkashAllocationProbe,
  AkashLeaseLogDescriptor,
  AkashTxAllocationLedgerPort,
  AkashTxAllocationRecord,
  AkashTxConsolePort,
  AkashTxMigrationPort,
  AkashTxMigrationStep,
  AkashTxWorkloadIdentity,
  ComputeCostEvidencePort,
  ComputeCostStorePort,
  ComputeResourceCostEvidence,
  ComputeWorkloadMigrationInput,
  NodeMigrationReportStorePort,
  RecordNodeMigrationReportInput,
} from "@/ports";
import { AkashTxError } from "@/ports";
import type { DatabaseCellAppliedCustody } from "@/types/database-cell";

import {
  AkashTxActuator,
  type AkashTxActuatorDeps,
  type AkashTxLogger,
  mapConsoleFailure,
} from "./akash-tx-actuator";
import { createAkashTxDispatcher } from "./akash-tx-http";
import {
  DatabaseCellRecoveryProfileSchema,
  databaseCellRecoveryIntent,
} from "./database-cell-recovery";

const SPEC: ProvisionSpec = {
  name: "toks9",
  services: [
    {
      name: "app",
      image: "ghcr.io/cogni-dao/toks9:sha-abc",
      cpuUnits: 0.5,
      memoryMi: 512,
      storageMi: 1024,
      expose: [{ port: 3000, as: 80, global: true }],
    },
  ],
};

/** WHO consumed — stated by the Composition on every mutating call, never derived. */
const IDENTITY: AkashTxWorkloadIdentity = {
  nodeId: "2f8b7a10-4c6e-4a7b-9d31-1c2e3f4a5b60",
  compositeUid: "8e5d4c3b-2a19-4f08-b7c6-5d4e3f2a1b09",
  compositeGeneration: 3,
};

/** A DIFFERENT node asking to spend under the same idempotency key. */
const OTHER_IDENTITY: AkashTxWorkloadIdentity = {
  ...IDENTITY,
  nodeId: "9a1b2c3d-4e5f-4061-8273-8495a6b7c8d9",
};

const OTHER_COMPOSITE_IDENTITY: AkashTxWorkloadIdentity = {
  ...IDENTITY,
  compositeUid: "4d3c2b1a-9876-4321-baaa-010203040506",
};

/**
 * The RELEASE step a caller may attach to an OBSERVE (task.5135). It is NOT a field of any
 * mutating call any more — that is the whole change, and the mutation tests below prove it by
 * type as well as by behaviour.
 */
const STEP: AkashTxMigrationStep = {
  profile: "cogni-node-app-v1",
  bundleDigest: `sha256:${"a".repeat(64)}`,
  image: `ghcr.io/cogni-dao/toks9@sha256:${"b".repeat(64)}`,
  doltgres: true,
};

/** Per-digest migration runner. Defaults to an already-migrated digest. */
class FakeMigration implements AkashTxMigrationPort {
  calls: ComputeWorkloadMigrationInput[] = [];
  outcome: "succeeded" | "running" | "failed" = "succeeded";
  throws?: Error;
  /** What the node's own migrator printed; null = this fake produced no receipt. */
  receiptStdout: string | null = null;

  async ensure(input: ComputeWorkloadMigrationInput) {
    this.calls.push(input);
    if (this.throws) throw this.throws;
    return this.outcome;
  }

  async readReceipt() {
    return this.receiptStdout;
  }
}

/** Receipt-cell writer. Records the key it was handed, so a test can prove WHERE it came from. */
class FakeReports implements NodeMigrationReportStorePort {
  readonly recorded: RecordNodeMigrationReportInput[] = [];

  async record(input: RecordNodeMigrationReportInput) {
    this.recorded.push(input);
    return "recorded" as const;
  }

  async read() {
    return null;
  }
}

/** The line the fork image's migrator prints on a successful migrate. */
const RECEIPT_STDOUT = `COGNI_MIGRATION_RECEIPT_V1 ${JSON.stringify({
  node: "toks9",
  declared: ["0000_init"],
  applied: [{ tag: "0000_init", hash: "abc", appliedAtMs: 1 }],
})}`;

/** Console error shape the adapter publishes (name + code); mapped structurally. */
function consoleError(code: string, httpStatus?: number): Error {
  const error = new Error(`console failure ${code}`);
  error.name = "AkashComputeError";
  Object.assign(error, { code, httpStatus });
  return error;
}

/** In-memory ledger with the SAME invariants the partial unique index enforces. */
class FakeLedger implements AkashTxAllocationLedgerPort {
  readonly rows = new Map<string, AkashTxAllocationRecord>();
  /** How long each receipt has held the slot; the DB computes this, so tests set it. */
  readonly heldForMs = new Map<string, number>();
  readonly failCalls: { cogniKey: string; failureCode: string }[] = [];
  failReads = false;
  failWrites = false;

  async claim(input: {
    cogniKey: string;
    workload: string;
    environment: string;
    identity: AkashTxWorkloadIdentity;
    retentionPolicy?: "retain";
  }) {
    if (this.failReads) throw new Error("ledger down");
    const existing = this.rows.get(input.cogniKey);
    if (existing?.state === "preparing") {
      return { state: "owned", record: existing } as const;
    }
    // Mirrors SETTLED_WITHOUT_A_HANDLE_IS_RETRYABLE in the Drizzle ledger: a receipt settled
    // `failed` with no handle never bound paid spend, so the same key may take a clean slot.
    const reclaimable =
      existing !== undefined &&
      existing.state === "failed" &&
      existing.externalName === undefined &&
      existing.identity.nodeId === input.identity.nodeId &&
      existing.environment === input.environment &&
      existing.identity.compositeUid === input.identity.compositeUid;
    if (existing && !reclaimable) {
      return { state: "settled", record: existing } as const;
    }
    const holder = [...this.rows.values()].find((r) => r.state === "preparing");
    if (holder) {
      return { state: "blocked", ownerCogniKey: holder.cogniKey } as const;
    }
    const record: AkashTxAllocationRecord = {
      receiptId: `receipt-${input.cogniKey}`,
      cogniKey: input.cogniKey,
      identity: input.identity,
      workload: input.workload,
      environment: input.environment,
      state: "preparing",
      ...(input.retentionPolicy
        ? { retentionPolicy: input.retentionPolicy }
        : {}),
    };
    // A re-claim clears the stale baseline, exactly as the SQL UPDATE does.
    this.rows.set(input.cogniKey, record);
    this.heldForMs.set(input.cogniKey, 0);
    return { state: "claimed", record } as const;
  }

  async bindIdentity(input: {
    cogniKey: string;
    environment: string;
    identity: AkashTxWorkloadIdentity;
    retentionPolicy?: "retain";
  }) {
    if (this.failReads) throw new Error("ledger down");
    const row = this.rows.get(input.cogniKey);
    if (!row) return { state: "absent" } as const;
    if (
      row.identity.nodeId !== input.identity.nodeId ||
      row.environment !== input.environment ||
      row.identity.compositeUid !== input.identity.compositeUid
    ) {
      return { state: "conflict", record: row } as const;
    }
    const record: AkashTxAllocationRecord = {
      ...row,
      ...(input.retentionPolicy
        ? { retentionPolicy: input.retentionPolicy }
        : {}),
      identity: {
        ...row.identity,
        compositeGeneration: Math.max(
          row.identity.compositeGeneration,
          input.identity.compositeGeneration
        ),
      },
    };
    this.rows.set(input.cogniKey, record);
    return { state: "bound", record } as const;
  }

  async prepare(input: { cogniKey: string; allocationCursor: string }) {
    const row = this.rows.get(input.cogniKey);
    if (!row || row.state !== "preparing") {
      throw new Error("no preparing slot");
    }
    this.rows.set(input.cogniKey, {
      ...row,
      allocationCursor: input.allocationCursor,
    });
  }

  async recordAllocation(input: {
    cogniKey: string;
    externalName: string;
    providerAccount?: string;
  }) {
    const row = this.rows.get(input.cogniKey);
    if (!row) throw new Error("unknown key");
    this.rows.set(input.cogniKey, {
      ...row,
      state: "allocated",
      externalName: row.externalName ?? input.externalName,
      ...(input.providerAccount
        ? { providerAccount: row.providerAccount ?? input.providerAccount }
        : {}),
    });
  }

  async recordAppliedSdlHash(input: { cogniKey: string; sdlHash: string }) {
    const row = this.rows.get(input.cogniKey);
    if (!row) throw new Error("unknown key");
    this.rows.set(input.cogniKey, {
      ...row,
      lastAppliedSdlHash: input.sdlHash,
    });
  }

  async fail(input: { cogniKey: string; failureCode: string }) {
    if (this.failWrites) throw new Error("ledger down");
    this.failCalls.push(input);
    const row = this.rows.get(input.cogniKey);
    if (row?.state === "preparing" && !row.externalName) {
      const { allocationCursor: _dropped, ...rest } = row;
      this.rows.set(input.cogniKey, { ...rest, state: "failed" });
      this.heldForMs.delete(input.cogniKey);
    }
  }

  async listStalePreparing(input: { olderThanMs: number; limit: number }) {
    if (this.failReads) throw new Error("ledger down");
    return [...this.rows.values()]
      .filter(
        (row) =>
          row.state === "preparing" &&
          !row.externalName &&
          (this.heldForMs.get(row.cogniKey) ?? 0) > input.olderThanMs
      )
      .slice(0, input.limit)
      .map((row) => ({
        cogniKey: row.cogniKey,
        ...(row.allocationCursor
          ? { allocationCursor: row.allocationCursor }
          : {}),
        heldForMs: this.heldForMs.get(row.cogniKey) ?? 0,
      }));
  }

  async markReleased(input: { cogniKey: string }) {
    const row = this.rows.get(input.cogniKey);
    // Same WHERE as the Drizzle ledger: `state in ('allocated', 'released')`.
    if (row && (row.state === "allocated" || row.state === "released"))
      this.rows.set(input.cogniKey, { ...row, state: "released" });
  }

  async read(input: { cogniKey: string }) {
    if (this.failReads) throw new Error("ledger down");
    return this.rows.get(input.cogniKey) ?? null;
  }

  async listAllocated(input: {
    nodeId?: string;
    environment?: string;
    limit: number;
  }) {
    if (this.failReads) throw new Error("ledger down");
    return [...this.rows.values()]
      .filter(
        (row) =>
          row.state === "allocated" &&
          row.externalName !== undefined &&
          (input.nodeId === undefined ||
            row.identity.nodeId === input.nodeId) &&
          (input.environment === undefined ||
            row.environment === input.environment)
      )
      .slice(0, input.limit);
  }

  async listReceipts(input: {
    nodeId?: string;
    environment?: string;
    limit: number;
  }) {
    if (this.failReads) throw new Error("ledger down");
    return [...this.rows.values()]
      .filter(
        (row) =>
          (input.nodeId === undefined ||
            row.identity.nodeId === input.nodeId) &&
          (input.environment === undefined ||
            row.environment === input.environment)
      )
      .slice(0, input.limit);
  }

  /** Limits `listActive` was called with, in call order (task.5420). */
  listActiveLimits: number[] = [];

  /** Newest-touched first like the adapter: the last-seeded row is the newest. */
  async listActive(input: {
    nodeId?: string;
    environment?: string;
    limit: number;
  }) {
    if (this.failReads) throw new Error("ledger down");
    this.listActiveLimits.push(input.limit);
    return [...this.rows.values()]
      .reverse()
      .filter(
        (row) =>
          (row.state === "preparing" || row.state === "allocated") &&
          (input.nodeId === undefined ||
            row.identity.nodeId === input.nodeId) &&
          (input.environment === undefined ||
            row.environment === input.environment)
      )
      .slice(0, input.limit);
  }
}

function seedAllocated(
  ledger: FakeLedger,
  cogniKey = "k1",
  externalName = "7001"
): void {
  ledger.rows.set(cogniKey, {
    receiptId: `receipt-${cogniKey}`,
    cogniKey,
    identity: IDENTITY,
    workload: "operator",
    environment: "candidate-a",
    state: "allocated",
    externalName,
    providerAccount: "akash1provider",
  });
}

/** A live lease whose receipt is still `preparing` — the boot window bug.5264 must cover. */
function seedPreparing(
  ledger: FakeLedger,
  cogniKey: string,
  externalName?: string
): void {
  ledger.rows.set(cogniKey, {
    receiptId: `receipt-${cogniKey}`,
    cogniKey,
    identity: IDENTITY,
    workload: "operator",
    environment: "candidate-a",
    state: "preparing",
    ...(externalName
      ? { externalName, providerAccount: "akash1provider" }
      : {}),
  });
}

const COST_EVIDENCE: ComputeResourceCostEvidence = {
  computeProvider: "akash",
  resourceId: "7001",
  providerConsumerAccountId: "akash1consumer",
  providerSupplierAccountId: "akash1provider",
  rate: { amount: "7.5", denom: "uakt", unit: "block" },
  providerOpenedAtPosition: "100",
  escrow: {
    state: "open",
    funds: [{ amount: "500000", denom: "uakt" }],
    transferred: [{ amount: "10", denom: "uakt" }],
  },
  observedAt: new Date("2026-09-15T00:00:00.000Z"),
};

class FakeCost implements ComputeCostEvidencePort, ComputeCostStorePort {
  binds: {
    allocationReceiptId: string;
    providerConsumerAccountId: string;
    resourceId: string;
  }[] = [];
  observations: { allocationReceiptId: string; resourceId: string }[] = [];
  closes: string[] = [];
  failBind = false;
  failEvidence = false;
  failObserve = false;
  failClose = false;
  failureMessage = "cost dependency down";

  async observeCost(input: { resourceId: string }) {
    if (this.failEvidence) throw new Error(this.failureMessage);
    return { ...COST_EVIDENCE, resourceId: input.resourceId };
  }

  async bind(input: {
    allocationReceiptId: string;
    resource: {
      computeProvider: string;
      providerConsumerAccountId: string;
      resourceId: string;
    };
  }) {
    if (this.failBind) throw new Error(this.failureMessage);
    this.binds.push({
      allocationReceiptId: input.allocationReceiptId,
      providerConsumerAccountId: input.resource.providerConsumerAccountId,
      resourceId: input.resource.resourceId,
    });
  }

  async observe(input: {
    allocationReceiptId: string;
    evidence: ComputeResourceCostEvidence;
  }) {
    if (this.failObserve) throw new Error(this.failureMessage);
    this.observations.push({
      allocationReceiptId: input.allocationReceiptId,
      resourceId: input.evidence.resourceId,
    });
  }

  async close(input: { allocationReceiptId: string }) {
    if (this.failClose) throw new Error(this.failureMessage);
    this.closes.push(input.allocationReceiptId);
  }

  async reportByNode() {
    return [];
  }

  async reportByNodeIds(_nodeIds: readonly string[]) {
    return [];
  }
}

function costDeps(cost = new FakeCost()) {
  return {
    cost,
    costEvidence: cost,
    costStore: cost,
    providerConsumerAccountId: "akash1consumer",
  };
}

interface FakeConsoleOptions {
  cursor?: string;
  /** Simulate a lost response: the lease IS created, then the call throws. */
  loseResponseAfterAllocation?: boolean;
  allocateError?: Error;
  /** Throw `allocateError` AFTER the handle was published (a deployment exists), as the real client does. */
  allocateErrorAfterAllocation?: boolean;
  /** Fail every Console status read (bug.5569: a read-back failure after a lease exists). */
  statusError?: Error;
  /** Deployments Console reads back as `closed` (bug.5569: a rolled-back create). */
  closedDseqs?: readonly string[];
  recovered?: ProvisionOutput | null;
  /** Several live allocations beyond the baseline: adoption is undecidable. */
  ambiguous?: readonly string[];
  recoverError?: Error;
}

class FakeConsole implements AkashTxConsolePort {
  /** Mutable so a test can heal the provider between attempts. */
  loseResponse: boolean;
  cursorCalls = 0;
  allocateCalls = 0;
  recoverCalls = 0;
  statusCalls = 0;
  updateCalls = 0;
  /** Country per provider account, as the registry would resolve it. Absent = unresolvable. */
  providerCountryByAccount: Record<string, string> = {};
  /** The account the last allocation landed on, so a test can target it by name. */
  lastProviderAccount = "akash1provider";
  releaseCalls: string[] = [];
  nextLeaseId = "7001";
  /** Descriptors served by `leaseLogDescriptor`, keyed by leaseId (dseq). */
  logDescriptors = new Map<string, AkashLeaseLogDescriptor>();
  mintedTokenProviders: string[][] = [];
  mintTokenError?: Error;

  constructor(private readonly options: FakeConsoleOptions = {}) {
    this.loseResponse = options.loseResponseAfterAllocation ?? false;
  }

  async allocationCursor(): Promise<string> {
    this.cursorCalls += 1;
    return this.options.cursor ?? "7000";
  }

  async providerCountry(providerAccount: string): Promise<string | null> {
    return this.providerCountryByAccount[providerAccount] ?? null;
  }

  async allocateAndLease(input: {
    spec: ProvisionSpec;
    onAllocated?: (leaseId: string) => Promise<void>;
  }): Promise<{ leaseId: string; providerAccount: string }> {
    this.allocateCalls += 1;
    if (
      this.options.allocateError &&
      this.options.allocateErrorAfterAllocation
    ) {
      await input.onAllocated?.(this.nextLeaseId);
      throw this.options.allocateError;
    }
    if (this.options.allocateError) throw this.options.allocateError;
    if (this.loseResponse) {
      // The transaction succeeded on-chain; only the response was lost, so the
      // caller never learns the handle and the ledger never gets it either.
      throw consoleError("TIMEOUT");
    }
    await input.onAllocated?.(this.nextLeaseId);
    return { leaseId: this.nextLeaseId, providerAccount: "akash1provider" };
  }

  async findAllocationSince(cursor: string): Promise<AkashAllocationProbe> {
    this.recoverCalls += 1;
    void cursor;
    if (this.options.recoverError) throw this.options.recoverError;
    if (this.options.ambiguous) {
      return { outcome: "ambiguous", dseqs: this.options.ambiguous };
    }
    return this.options.recovered
      ? { outcome: "adopted", output: this.options.recovered }
      : { outcome: "settled" };
  }

  async status(input: { leaseId: string }): Promise<ProvisionOutput> {
    this.statusCalls += 1;
    if (this.options.statusError) throw this.options.statusError;
    return {
      provider: "akash",
      leaseId: input.leaseId,
      state: this.options.closedDseqs?.includes(input.leaseId)
        ? "closed"
        : "active",
      endpoints: [`https://${input.leaseId}.example.net`],
    };
  }

  async updateAllocated(): Promise<void> {
    this.updateCalls += 1;
  }

  /**
   * Deterministic stand-in for the adapter's `sha256(buildAkashSdl(spec))`: identical spec →
   * identical hash, any spec change → a different hash. That is the exact property the actuator's
   * no-op gate relies on, so hashing the spec directly is a faithful fake.
   */
  sdlHash(spec: ProvisionSpec): string {
    return createHash("sha256").update(JSON.stringify(spec)).digest("hex");
  }

  async release(input: { leaseId: string }): Promise<void> {
    this.releaseCalls.push(input.leaseId);
  }

  async leaseLogDescriptor(input: {
    leaseId: string;
  }): Promise<AkashLeaseLogDescriptor> {
    const described = this.logDescriptors.get(input.leaseId);
    if (!described) throw new Error(`no descriptor for ${input.leaseId}`);
    return described;
  }

  async mintLeaseLogsToken(input: {
    providers: readonly string[];
    ttlSeconds: number;
  }): Promise<string> {
    this.mintedTokenProviders.push([...input.providers]);
    if (this.mintTokenError) throw this.mintTokenError;
    return "jwt-logs-token";
  }
}

function recordingLogger(): AkashTxLogger & {
  lines: { level: string; marker: string; fields: Record<string, unknown> }[];
} {
  const lines: {
    level: string;
    marker: string;
    fields: Record<string, unknown>;
  }[] = [];
  return {
    lines,
    info: (fields, marker) => lines.push({ level: "info", marker, fields }),
    warn: (fields, marker) => lines.push({ level: "warn", marker, fields }),
    error: (fields, marker) => lines.push({ level: "error", marker, fields }),
  };
}

function build(
  consoleOptions: FakeConsoleOptions = {},
  recoveryProfile?: unknown,
  sharedLedger?: FakeLedger,
  appliedCellCustody?: AkashTxActuatorDeps["appliedCellCustody"]
) {
  const ledger = sharedLedger ?? new FakeLedger();
  const api = new FakeConsole(consoleOptions);
  const log = recordingLogger();
  const migration = new FakeMigration();
  const costs = costDeps();
  const actuator = new AkashTxActuator({
    console: api,
    ledger,
    log,
    recoveryProfile: async () => recoveryProfile,
    ...(appliedCellCustody ? { appliedCellCustody } : {}),
    migration,
    costEvidence: costs.costEvidence,
    costStore: costs.costStore,
    providerConsumerAccountId: costs.providerConsumerAccountId,
  });
  return { actuator, ledger, api, log, migration, cost: costs.cost };
}

describe("qualified cell app releases", () => {
  const qualifiedSha = "a".repeat(40);
  const otherSha = "b".repeat(40);
  function withCell(
    recoveryProfile?: unknown,
    appliedCellCustody?: AkashTxActuatorDeps["appliedCellCustody"]
  ) {
    const context = build({}, recoveryProfile, undefined, appliedCellCustody);
    const provider = `akash1${"a".repeat(38)}`;
    context.ledger.rows.set("cell", {
      receiptId: "22222222-2222-4222-8222-222222222222",
      cogniKey: "cell",
      identity: IDENTITY,
      workload: "toks9-database-cell",
      environment: "production",
      state: "allocated",
      externalName: "9001",
      providerAccount: provider,
      appliedDatabaseCellBinding: [
        {
          allocationEnvironment: "production",
          targetBuildSha: qualifiedSha,
          initialIncidentId: "original-incident",
          binding: {
            version: 1,
            phase: "applied",
            receiptId: "22222222-2222-4222-8222-222222222222",
            cogniKey: "cell",
            nodeId: IDENTITY.nodeId,
            nodeSlug: "toks9",
            environment: "production",
            provider: "akash",
            dseq: "9001",
            providerAccount: provider,
            endpoint: {
              host: "cell.example.org",
              port: 5432,
              tlsMode: "verify-full",
              tlsCertificateSha256: "c".repeat(64),
            },
            databaseName: "cogni_toks9",
            appRole: "app_toks9",
            serviceRole: "service_toks9",
            migrationRole: "migration_toks9",
            probeRole: "probe_toks9",
            systemIdentifier: "123",
            failureDomainId: `akash:${provider}:9001`,
            budgetProfile: "bounded",
            appliedSdlHash: "d".repeat(64),
            sourceSha: "e".repeat(40),
            readyAt: "2026-10-15T00:00:00Z",
            cutover: {
              packetSha256: "f".repeat(64),
              actorId: "human:fixture",
              approvedAt: "2026-10-15T00:00:00Z",
            },
          },
        },
      ],
    });
    return context;
  }
  const recoveryProfile = {
    enabled: true,
    funding_status: "qualified",
    cpu_units: 4,
    memory_mib: 16384,
    ephemeral_size_mib: 1024,
    persistent_size_mib: 204800,
    postgres_major: 15,
    image:
      "postgres:15@sha256:1b92e7a80c021647bf70f5d3eb66066a998e4f5cf43c07bb9dc9f729782cf88e",
    command: ["sleep"],
    args: ["infinity"],
    volume_name: "database",
    mount_path: "/var/lib/postgresql/data",
    pgdata: "/var/lib/postgresql/data/pgdata",
    volume_tier: "nvme",
    pricing_denom: "uact",
    max_price_per_block: "100",
    initial_escrow_usd: "0.5",
  };
  function recoveryRequest(context: ReturnType<typeof withCell>) {
    const source = context.ledger.rows.get("cell");
    if (!source) throw new Error("missing source");
    context.ledger.rows.set("cell", { ...source, retentionPolicy: "retain" });
    const reference = {
      environment: "production",
      identity: IDENTITY,
      nodeSlug: "toks9",
      recovery: {
        profileId: "pg15-cold-capacity-v1" as const,
        sourceCogniKey: "cell",
        sourceExternalName: "9001",
        sourceSystemIdentifier: "123",
      },
    };
    const intent = databaseCellRecoveryIntent(
      reference,
      source,
      DatabaseCellRecoveryProfileSchema.parse(recoveryProfile)
    );
    return { ...reference, cogniKey: intent.key };
  }
  it("allocates source-qualified cold recovery through the same receipt and keeps ordinary app admission", async () => {
    const context = withCell(recoveryProfile);
    const input = recoveryRequest(context);
    await expect(
      context.actuator.createDatabaseCellRecovery(input)
    ).resolves.toMatchObject({ externalName: "7001" });
    expect(context.api.allocateCalls).toBe(1);
    expect(context.ledger.rows.get(input.cogniKey)).toMatchObject({
      state: "allocated",
      retentionPolicy: "retain",
      allocationCursor: "7000",
    });
    await expect(
      context.actuator.createDatabaseCellRecovery(input)
    ).resolves.toMatchObject({ replayed: true });
    expect(context.api.allocateCalls).toBe(1);
    await expect(
      context.actuator.create({
        cogniKey: "disguised",
        environment: "production",
        identity: IDENTITY,
        spec: { ...SPEC, retentionPolicy: "retain" },
      })
    ).rejects.toMatchObject({ code: "identity_conflict" });
  });
  it("refuses disabled, changed-key, foreign and wrong-system recovery before a paid transaction", async () => {
    const context = withCell(recoveryProfile);
    const input = recoveryRequest(context);
    for (const bad of [
      { ...input, cogniKey: `${input.cogniKey.slice(0, -1)}z` },
      { ...input, identity: OTHER_IDENTITY },
      {
        ...input,
        recovery: { ...input.recovery, sourceSystemIdentifier: "999" },
      },
    ]) {
      await expect(
        context.actuator.createDatabaseCellRecovery(bad)
      ).rejects.toBeInstanceOf(AkashTxError);
    }
    const disabled = withCell({ ...recoveryProfile, enabled: false });
    const disabledInput = recoveryRequest(disabled);
    await expect(
      disabled.actuator.createDatabaseCellRecovery(disabledInput)
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(disabled.log.lines).toContainEqual({
      level: "warn",
      marker: "akash_tx_database_cell_recovery_refused",
      fields: {
        cogniKey: disabledInput.cogniKey,
        nodeId: IDENTITY.nodeId,
        environment: "production",
        profileId: "pg15-cold-capacity-v1",
        reasonCode: "profile_disabled",
      },
    });
    expect(disabled.ledger.rows.size).toBe(1);
    expect(context.api.allocateCalls).toBe(0);
  });
  it("refuses another retained target in the same source family and clears only the unused claim", async () => {
    const context = withCell(recoveryProfile);
    const input = recoveryRequest(context);
    const prefix = input.cogniKey.slice(0, -64);
    const source = context.ledger.rows.get("cell");
    if (!source) throw new Error("missing source");
    context.ledger.rows.set(prefix + "f".repeat(64), {
      ...source,
      cogniKey: prefix + "f".repeat(64),
      receiptId: "other",
      externalName: "8001",
      appliedDatabaseCellBinding: [],
    });
    await expect(
      context.actuator.createDatabaseCellRecovery(input)
    ).rejects.toMatchObject({ code: "identity_conflict" });
    expect(context.api.allocateCalls).toBe(0);
    expect(context.ledger.rows.get(input.cogniKey)?.state).toBe("failed");
    expect(context.ledger.rows.get("cell")?.state).toBe("allocated");
  });
  it("fails a truncated family scan without stranding the unused wallet claim", async () => {
    const context = withCell(recoveryProfile);
    const input = recoveryRequest(context);
    const source = context.ledger.rows.get("cell");
    if (!source) throw new Error("missing source");
    for (let i = 0; i < 98; i++)
      context.ledger.rows.set(`other-${i}`, {
        ...source,
        cogniKey: `other-${i}`,
        receiptId: `other-${i}`,
        externalName: String(10000 + i),
        appliedDatabaseCellBinding: [],
      });
    await expect(
      context.actuator.createDatabaseCellRecovery(input)
    ).rejects.toMatchObject({ code: "identity_conflict" });
    expect(context.ledger.rows.get(input.cogniKey)?.state).toBe("failed");
    expect(context.api.cursorCalls).toBe(0);
    expect(context.api.allocateCalls).toBe(0);
  });
  it("concurrent changed recovery keys cannot purchase another target", async () => {
    const context = withCell(recoveryProfile);
    const input = recoveryRequest(context);
    const results = await Promise.allSettled([
      context.actuator.createDatabaseCellRecovery(input),
      context.actuator.createDatabaseCellRecovery({
        ...input,
        cogniKey: input.cogniKey.slice(0, -64) + "f".repeat(64),
      }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(context.api.allocateCalls).toBe(1);
  });
  it("keeps recovery reference-only and the existing fresh branch unchanged", async () => {
    const context = withCell({ ...recoveryProfile, enabled: false });
    let freshCalls = 0;
    const dispatch = createAkashTxDispatcher({
      token: "fixture",
      actuator: context.actuator,
      databaseCellSpec: () => {
        freshCalls++;
        return SPEC;
      },
    });
    const input = {
      ...recoveryRequest(context),
      budgetProfile: "dedicated-high-throughput-v1",
    };
    const request = (body: unknown) =>
      dispatch({
        method: "POST",
        path: "/v1/akash/create-database-cell",
        authorization: "Bearer fixture",
        body: JSON.stringify(body),
      });
    expect((await request(input)).status).toBe(400);
    expect(freshCalls).toBe(0);
    expect(
      (
        await request({
          ...input,
          recovery: { ...input.recovery, pricingAmount: 10000 },
        })
      ).status
    ).toBe(400);
    const { recovery: _recovery, ...fresh } = input;
    await request(fresh);
    expect(freshCalls).toBe(1);
    expect(context.api.allocateCalls).toBe(0);
  });
  it("refuses unqualified funding even if a future recipe is enabled", async () => {
    const context = withCell({
      ...recoveryProfile,
      enabled: true,
      funding_status: "unqualified",
    });
    const input = recoveryRequest(context);
    await expect(
      context.actuator.createDatabaseCellRecovery(input)
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(context.log.lines).toContainEqual({
      level: "warn",
      marker: "akash_tx_database_cell_recovery_refused",
      fields: {
        cogniKey: input.cogniKey,
        nodeId: IDENTITY.nodeId,
        environment: "production",
        profileId: "pg15-cold-capacity-v1",
        reasonCode: "funding_unqualified",
      },
    });
    expect(context.ledger.rows.size).toBe(1);
    expect(context.api.cursorCalls).toBe(0);
    expect(context.api.allocateCalls).toBe(0);
  });
  it("two actuator instances cannot both spend under the same preparing recovery key", async () => {
    const context = withCell(recoveryProfile);
    const input = recoveryRequest(context);
    const other = build({}, recoveryProfile, context.ledger);
    let signalEntered = () => {};
    let resume = () => {};
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    context.api.allocationCursor = async () => {
      context.api.cursorCalls++;
      signalEntered();
      await gate;
      return "7000";
    };
    const first = context.actuator.createDatabaseCellRecovery(input);
    await entered;
    await expect(
      other.actuator.createDatabaseCellRecovery(input)
    ).rejects.toMatchObject({ code: "wallet_allocation_blocked" });
    expect(other.api.cursorCalls).toBe(0);
    expect(other.api.allocateCalls).toBe(0);
    expect(context.ledger.rows.get(input.cogniKey)?.state).toBe("preparing");
    resume();
    await first;
    await expect(
      other.actuator.createDatabaseCellRecovery(input)
    ).resolves.toMatchObject({ externalName: "7001", replayed: true });
    expect(context.api.allocateCalls + other.api.allocateCalls).toBe(1);
  });
  it("uses the packaged cold profile through the retained recovery writer", async () => {
    const file = path.resolve(
      __dirname,
      "../../../../../../../infra/database-budget-profiles.yaml"
    );
    const document = parseYaml(readFileSync(file, "utf8")) as {
      recovery_profiles: Record<string, unknown>;
    };
    const packaged = DatabaseCellRecoveryProfileSchema.parse(
      document.recovery_profiles["pg15-cold-capacity-v1"]
    );
    expect(packaged).toEqual(recoveryProfile);
    const context = withCell(packaged);
    const input = recoveryRequest(context);
    const retainedSource = structuredClone(context.ledger.rows.get("cell"));
    await expect(
      context.actuator.createDatabaseCellRecovery(input)
    ).resolves.toMatchObject({ externalName: "7001" });
    expect(context.api.allocateCalls).toBe(1);
    expect(context.ledger.rows.get(input.cogniKey)).toMatchObject({
      state: "allocated",
      retentionPolicy: "retain",
    });
    expect(context.ledger.rows.get("cell")).toEqual(retainedSource);
  });
  it("cold recipe and key are bounded and contain no database initialization or credentials", () => {
    const context = withCell(recoveryProfile);
    const input = recoveryRequest(context);
    const source = context.ledger.rows.get("cell");
    if (!source) throw new Error("missing source");
    const intent = databaseCellRecoveryIntent(
      input,
      source,
      DatabaseCellRecoveryProfileSchema.parse(recoveryProfile)
    );
    expect(intent.key).toHaveLength(191);
    expect(intent.key).toMatch(/^[A-Za-z0-9._:/-]+$/);
    expect(intent.spec.services[0]).toMatchObject({
      command: ["sleep"],
      args: ["infinity"],
      cpuUnits: 4,
      memoryMi: 16384,
      env: { PGDATA: "/var/lib/postgresql/data/pgdata" },
      volumes: [{ sizeMi: 204800 }],
    });
    expect(Object.keys(intent.spec.services[0]?.env ?? {})).toEqual(["PGDATA"]);
    expect(intent.policy).toEqual({
      pricingDenom: "uact",
      pricingAmount: 100,
      initialEscrowUsd: 0.5,
    });
  });
  const roleBounds = (name: string, connectionLimit: number) => ({
    name,
    connectionLimit,
    statementTimeoutMs: 0,
    lockTimeoutMs: 0,
    idleInTransactionTimeoutMs: 0,
    tempFileLimitMiB: -1,
    workMemMiB: 4,
  });
  const specAt = (sha: string): ProvisionSpec => ({
    ...SPEC,
    services: SPEC.services.map((service) => ({
      ...service,
      env: { COGNI_REPO_SHA: sha },
    })),
  });
  function withBoundedManualCell(
    resolve?: AkashTxActuatorDeps["appliedCellCustody"]
  ) {
    const custody: { value: DatabaseCellAppliedCustody } = {
      value: {
        version: 1,
        nodeId: IDENTITY.nodeId,
        nodeSlug: SPEC.name,
        environment: "production",
        manualProvenance: {
          kind: "manual-observed",
          postgresImageDigest: `sha256:${"1".repeat(64)}`,
          managedSdlSha256: "d".repeat(64),
          qualificationArtifactSha256: "2".repeat(64),
          qualifiedAt: "2026-10-15T00:00:00Z",
        },
        targetBuildSha: qualifiedSha,
        canonicalEndpointHost: "owned.example",
        databaseName: "cogni_toks9",
        appRole: "app_toks9",
        serviceRole: "service_toks9",
        budgetProfile: "dedicated-high-throughput-v1",
        runtimePoolLimits: { replicaCount: 1, app: 3, service: 4, read: 2 },
        // Poly-like caps: the admitted 3/4/2 fit one pod (3<4, 4+2+1<8), not two.
        budget: {
          kind: "preserved-role-bounds",
          roles: [roleBounds("app_toks9", 4), roleBounds("service_toks9", 8)],
        },
        tlsCertificate: rootCertificates[0] ?? "",
        tls: { kind: "system" },
        app: {
          dsn: appDsn,
          custody: { service: "toks9", key: "DATABASE_URL" },
        },
        service: {
          dsn: serviceDsn,
          custody: { service: "toks9", key: "DATABASE_SERVICE_URL" },
        },
        migration: { kind: "app-database-url" },
      },
    };
    const context = withCell(undefined, resolve ?? (async () => custody.value));
    const receipt =
      context.ledger.rows.get("cell")?.appliedDatabaseCellBinding?.[0];
    if (!receipt) throw new Error("missing cell fixture");
    receipt.registration = {
      kind: "audited-manual",
      executionActor: { kind: "agent", id: "fixture" },
      approvalAuthority: {
        kind: "conversation-user",
        label: "CEO",
        humanAppUserId: null,
        source: "direct-user-instruction",
        decisionRef: "fixture",
        capturedAt: "2026-10-15T00:00:00Z",
        delegationDigest: "a".repeat(64),
      },
      readmissionReceiptId: "fixture",
      manualCutoverPacketSha256: "a".repeat(64),
      sourceSystemIdentifier: "456",
      scheduledBackupReceiptSha256: "b".repeat(64),
      independentRecoveryReceiptSha256: "c".repeat(64),
      appAllocationReceiptId: "fixture",
      appSdlHash: "d".repeat(64),
      appDsnSha256: createHash("sha256").update(appDsn).digest("hex"),
      serviceDsnSha256: createHash("sha256").update(serviceDsn).digest("hex"),
      migrationDsnSha256: createHash("sha256").update(appDsn).digest("hex"),
      migrationConsumer: "app-database-url",
      tlsTrustKind: "system",
      runtimePoolLimits: { replicaCount: 1, app: 3, service: 4, read: 2 },
      registeredAt: "2026-10-15T00:00:00Z",
    };
    return { ...context, custody };
  }
  const appDsn =
    "postgresql://app_toks9:fixture@owned.example:30349/cogni_toks9?sslmode=verify-full";
  const serviceDsn =
    "postgresql://service_toks9:fixture@owned.example:30349/cogni_toks9?sslmode=verify-full";
  const boundedSpecAt = (sha: string): ProvisionSpec => ({
    ...specAt(sha),
    services: specAt(sha).services.map((service) => ({
      ...service,
      env: {
        ...service.env,
        // provider-http resolves owned placeholders before sending this wire body.
        DATABASE_URL: appDsn,
        DATABASE_SERVICE_URL: serviceDsn,
        DATABASE_SSL_CA_CERT: rootCertificates[0] ?? "",
        DB_POOL_MAX: "3",
        DB_SERVICE_POOL_MAX: "4",
        DB_READ_POOL_MAX: "2",
      },
    })),
  });
  it("upgrades a resolved provider-http request without rewriting historical admission", async () => {
    const { actuator, ledger, api, migration } = withBoundedManualCell();
    const admission = structuredClone(ledger.rows.get("cell"));
    await actuator.create({
      cogniKey: "app",
      environment: "production",
      identity: IDENTITY,
      spec: boundedSpecAt(qualifiedSha),
    });
    await actuator.observe({
      cogniKey: "app",
      workload: SPEC.name,
      environment: "production",
      migration: STEP,
      expectedSourceSha: otherSha,
    });
    await actuator.update({
      cogniKey: "app",
      externalName: "7001",
      environment: "production",
      identity: { ...IDENTITY, compositeGeneration: 4 },
      spec: boundedSpecAt(otherSha),
    });
    expect(api.allocateCalls).toBe(1);
    expect(api.updateCalls).toBe(1);
    expect(migration.calls).toHaveLength(1);
    expect(ledger.rows.get("cell")).toEqual(admission);
    expect(ledger.rows.get("app")?.externalName).toBe("7001");
  });
  const moveCustody = (
    custody: { value: DatabaseCellAppliedCustody },
    port: string
  ) => {
    const moved = (dsn: string) => {
      const url = new URL(dsn);
      url.port = port;
      return url.toString();
    };
    custody.value = {
      ...custody.value,
      app: { ...custody.value.app, dsn: moved(custody.value.app.dsn) },
      service: {
        ...custody.value.service,
        dsn: moved(custody.value.service.dsn),
      },
    };
  };
  const specForCustody = (
    custody: { value: DatabaseCellAppliedCustody },
    sha: string
  ): ProvisionSpec => {
    const spec = boundedSpecAt(sha);
    return {
      ...spec,
      services: spec.services.map((service) => ({
        ...service,
        env: {
          ...service.env,
          DATABASE_URL: custody.value.app.dsn,
          DATABASE_SERVICE_URL: custody.value.service.dsn,
        },
      })),
    };
  };
  it("releases at the current owned port without rewriting historical DSN hashes", async () => {
    const { actuator, custody, ledger, api, migration } =
      withBoundedManualCell();
    const admission = structuredClone(ledger.rows.get("cell"));
    moveCustody(custody, "32728");
    await actuator.create({
      cogniKey: "app",
      environment: "production",
      identity: IDENTITY,
      spec: specForCustody(custody, qualifiedSha),
    });
    await actuator.observe({
      cogniKey: "app",
      workload: SPEC.name,
      environment: "production",
      migration: STEP,
      expectedSourceSha: otherSha,
    });
    await actuator.update({
      cogniKey: "app",
      externalName: "7001",
      environment: "production",
      identity: { ...IDENTITY, compositeGeneration: 4 },
      spec: specForCustody(custody, otherSha),
    });
    expect(api.allocateCalls).toBe(1);
    expect(api.updateCalls).toBe(1);
    expect(migration.calls).toHaveLength(1);
    expect(ledger.rows.get("cell")).toEqual(admission);
  });
  it("rereads custody and refuses stale endpoint bytes before an update", async () => {
    const { actuator, custody, api } = withBoundedManualCell();
    await actuator.create({
      cogniKey: "app",
      environment: "production",
      identity: IDENTITY,
      spec: boundedSpecAt(qualifiedSha),
    });
    moveCustody(custody, "32728");
    const input = {
      cogniKey: "app",
      externalName: "7001",
      environment: "production",
      identity: { ...IDENTITY, compositeGeneration: 4 },
    };
    await expect(
      actuator.update({ ...input, spec: boundedSpecAt(otherSha) })
    ).rejects.toMatchObject({ code: "identity_conflict" });
    expect(api.updateCalls).toBe(0);
    await actuator.update({
      ...input,
      spec: specForCustody(custody, otherSha),
    });
    expect(api.updateCalls).toBe(1);
  });
  it("refuses absent custody even when the request matches historical hashes", async () => {
    const original = withBoundedManualCell();
    const { actuator, api, ledger } = build({}, undefined, original.ledger);
    await expect(
      actuator.create({
        cogniKey: "app",
        environment: "production",
        identity: IDENTITY,
        spec: boundedSpecAt(qualifiedSha),
      })
    ).rejects.toMatchObject({ code: "ledger_unavailable" });
    expect(api.allocateCalls).toBe(0);
    expect(ledger.rows.has("app")).toBe(false);
  });
  it.each([
    { nodeId: "foreign-node" },
    { nodeSlug: "foreign" },
    { environment: "preview" },
    { databaseName: "foreign" },
    { appRole: "foreign" },
    { serviceRole: "foreign" },
    { canonicalEndpointHost: "foreign.example" },
    { runtimePoolLimits: { replicaCount: 1, app: 30, service: 4, read: 2 } },
  ])("refuses foreign custody before allocation: %j", async (change) => {
    const { actuator, custody, api } = withBoundedManualCell();
    Object.assign(custody.value, change);
    await expect(
      actuator.create({
        cogniKey: "app",
        environment: "production",
        identity: IDENTITY,
        spec: boundedSpecAt(qualifiedSha),
      })
    ).rejects.toMatchObject({ code: "identity_conflict" });
    expect(api.allocateCalls).toBe(0);
  });
  it("redacts custody read failures before allocating", async () => {
    const { actuator, api } = withBoundedManualCell(async () => {
      throw new Error("postgresql://secret:password@private.example/db");
    });
    await expect(
      actuator.create({
        cogniKey: "app",
        environment: "production",
        identity: IDENTITY,
        spec: boundedSpecAt(qualifiedSha),
      })
    ).rejects.toMatchObject({
      code: "ledger_unavailable",
      message: "current database cell custody unavailable",
    });
    expect(api.allocateCalls).toBe(0);
  });
  describe("pools are judged by source: catalog pools keep the equality pin, node-declared pools always fit-check (story.5176, bug.5669)", () => {
    /** Caps of 8/12: room for node-declared pools to fit. The default fixture is Poly-like 4/8. */
    function withCaps() {
      const context = withBoundedManualCell();
      context.custody.value = {
        ...context.custody.value,
        budget: {
          kind: "preserved-role-bounds",
          roles: [roleBounds("app_toks9", 8), roleBounds("service_toks9", 12)],
        },
      };
      return context;
    }
    const withPools = (
      pools: Record<string, string>,
      declared: boolean
    ): ProvisionSpec => {
      const spec = boundedSpecAt(otherSha);
      return {
        ...spec,
        ...(declared ? { poolsDeclaredByNode: true as const } : {}),
        services: spec.services.map((s) => ({
          ...s,
          env: { ...s.env, ...pools },
        })),
      };
    };
    const create = (
      actuator: ReturnType<typeof withCaps>["actuator"],
      spec: ProvisionSpec
    ) =>
      actuator.create({
        cogniKey: "app",
        environment: "production",
        identity: IDENTITY,
        spec,
      });
    const ADMITTED = {
      DB_POOL_MAX: "3",
      DB_SERVICE_POOL_MAX: "4",
      DB_READ_POOL_MAX: "2",
    };
    const poolLines = (log: ReturnType<typeof withCaps>["log"]) =>
      log.lines.filter((l) => l.marker.startsWith("akash_tx_db_pools"));

    it("catalog pools equal to the admitted pools pass the pin with no fit check, though two pods would not fit the 4/8 caps", async () => {
      const { actuator, api, log } = withBoundedManualCell();
      await create(actuator, withPools(ADMITTED, false));
      expect(api.allocateCalls).toBe(1);
      expect(poolLines(log)).toEqual([]);
    });

    it("catalog pools that differ from the admitted pools keep the equality refusal, even when they would fit", async () => {
      const { actuator, api, log } = withCaps();
      await expect(
        create(
          actuator,
          withPools(
            {
              DB_POOL_MAX: "1",
              DB_SERVICE_POOL_MAX: "1",
              DB_READ_POOL_MAX: "1",
            },
            false
          )
        )
      ).rejects.toMatchObject({
        code: "identity_conflict",
        message:
          "app release changes its admitted database consumer or pool bounds",
      });
      expect(api.allocateCalls).toBe(0);
      expect(poolLines(log)).toEqual([]);
    });

    it("node-declared pools EQUAL to the admitted 3/4/2 at caps 4/8 refuse db_pools_exceed_budget: the source decides, not the value", async () => {
      const { actuator, api, ledger, log } = withBoundedManualCell();
      await expect(
        create(actuator, withPools(ADMITTED, true))
      ).rejects.toMatchObject({
        code: "identity_conflict",
        message: expect.stringMatching(/^db_pools_exceed_budget: /),
      });
      expect(api.allocateCalls).toBe(0);
      expect(ledger.rows.has("app")).toBe(false);
      expect(log.lines).toContainEqual({
        level: "warn",
        marker: "akash_tx_db_pools_exceed_budget",
        fields: expect.objectContaining({
          reason: "db_pools_exceed_budget",
          appNeed: 8,
          appCap: 4,
          serviceNeed: 15,
          serviceCap: 8,
        }),
      });
    });

    it("node-declared pools that fit two pods, one qualification and one spare pass (2×3+2=8≤8, 2×(2+2+1)+1=11≤12)", async () => {
      const { actuator, api, log } = withCaps();
      await create(
        actuator,
        withPools(
          { DB_POOL_MAX: "3", DB_SERVICE_POOL_MAX: "2", DB_READ_POOL_MAX: "2" },
          true
        )
      );
      expect(api.allocateCalls).toBe(1);
      expect(log.lines).toContainEqual(
        expect.objectContaining({
          marker: "akash_tx_db_pools_fit",
          fields: expect.objectContaining({
            appNeed: 8,
            appCap: 8,
            serviceNeed: 11,
            serviceCap: 12,
          }),
        })
      );
    });

    it.each([
      [
        "app",
        { DB_POOL_MAX: "4", DB_SERVICE_POOL_MAX: "2", DB_READ_POOL_MAX: "2" },
        { appNeed: 10, appCap: 8, serviceNeed: 11, serviceCap: 12 },
      ],
      [
        "service",
        { DB_POOL_MAX: "3", DB_SERVICE_POOL_MAX: "3", DB_READ_POOL_MAX: "2" },
        { appNeed: 8, appCap: 8, serviceNeed: 13, serviceCap: 12 },
      ],
    ])("node-declared pools over the %s cap refuse db_pools_exceed_budget before allocation, logged with both numbers", async (_role, pools, numbers) => {
      const { actuator, api, ledger, log } = withCaps();
      await expect(
        create(actuator, withPools(pools, true))
      ).rejects.toMatchObject({
        code: "identity_conflict",
        message: expect.stringMatching(/^db_pools_exceed_budget: /),
      });
      expect(api.allocateCalls).toBe(0);
      expect(ledger.rows.has("app")).toBe(false);
      expect(log.lines).toContainEqual({
        level: "warn",
        marker: "akash_tx_db_pools_exceed_budget",
        fields: expect.objectContaining({
          reason: "db_pools_exceed_budget",
          ...numbers,
        }),
      });
    });

    it("an absent or non-numeric node-declared pool keeps the admitted-bounds refusal", async () => {
      const { actuator, api } = withCaps();
      for (const pools of [{ DB_READ_POOL_MAX: "" }, { DB_POOL_MAX: "2.5" }])
        await expect(
          create(actuator, withPools({ ...pools }, true))
        ).rejects.toMatchObject({
          code: "identity_conflict",
          message:
            "app release changes its admitted database consumer or pool bounds",
        });
      expect(api.allocateCalls).toBe(0);
    });
  });
  it.each([
    { DB_POOL_MAX: "30" },
    { DB_SERVICE_POOL_MAX: "40" },
    { DB_READ_POOL_MAX: "20" },
    { DATABASE_URL: "postgresql://other.example.org/wrong" },
    { DATABASE_SERVICE_URL: "postgresql://other.example.org/wrong" },
    {
      DATABASE_URL:
        "{{ toks9-compute-env-secrets:cogni-production:DATABASE_URL }}",
    },
    {
      DATABASE_SERVICE_URL:
        "{{ other-compute-env-secrets:cogni-production:DATABASE_SERVICE_URL }}",
    },
    {
      DATABASE_SSL_CA_CERT:
        "{{ toks9-compute-env-secrets:cogni-preview:DATABASE_SSL_CA_CERT }}",
    },
    {
      DATABASE_SSL_CA_CERT:
        "-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----",
    },
    { COGNI_REPO_SHA: "not-a-sha" },
  ])("refuses consumer drift before provider mutation: %j", async (change) => {
    const { actuator, ledger, api } = withBoundedManualCell();
    const spec = boundedSpecAt(otherSha);
    await expect(
      actuator.create({
        cogniKey: "app",
        environment: "production",
        identity: IDENTITY,
        spec: {
          ...spec,
          services: spec.services.map((s) => ({
            ...s,
            env: { ...s.env, ...change },
          })),
        },
      })
    ).rejects.toMatchObject({ code: "identity_conflict" });
    expect(ledger.rows.has("app")).toBe(false);
    expect(api.allocateCalls).toBe(0);
  });
  it.each([
    undefined,
    rootCertificates[0]?.replaceAll("\n", "\\n"),
  ])("preserves system trust with a resolved CA representation: %j", async (ca) => {
    const { actuator, api } = withBoundedManualCell();
    const spec = boundedSpecAt(otherSha);
    await actuator.create({
      cogniKey: "app",
      environment: "production",
      identity: IDENTITY,
      spec: {
        ...spec,
        services: spec.services.map((service) => ({
          ...service,
          env: Object.fromEntries(
            Object.entries({ ...service.env, DATABASE_SSL_CA_CERT: ca }).filter(
              (entry): entry is [string, string] => entry[1] !== undefined
            )
          ),
        })),
      },
    });
    expect(api.allocateCalls).toBe(1);
  });
  it("preserves private CA bytes across releases and refuses a replacement before provider mutation", async () => {
    const { actuator, ledger, api, custody } = withBoundedManualCell();
    const receipt = ledger.rows.get("cell")?.appliedDatabaseCellBinding?.[0];
    const ca = rootCertificates[0];
    if (!receipt?.registration || !ca) throw new Error("missing TLS fixture");
    custody.value = {
      ...custody.value,
      tls: {
        kind: "private-ca",
        caCertificate: ca,
        custody: { service: "toks9", key: "DATABASE_SSL_CA_CERT" },
      },
    };
    receipt.registration = {
      ...receipt.registration,
      tlsTrustKind: "private-ca",
      tlsCaSha256: createHash("sha256").update(ca).digest("hex"),
    };
    await actuator.create({
      cogniKey: "app",
      environment: "production",
      identity: IDENTITY,
      spec: boundedSpecAt(qualifiedSha),
    });
    const spec = boundedSpecAt(otherSha);
    await expect(
      actuator.update({
        cogniKey: "app",
        externalName: "7001",
        environment: "production",
        identity: { ...IDENTITY, compositeGeneration: 4 },
        spec: {
          ...spec,
          services: spec.services.map((service) => ({
            ...service,
            env: {
              ...service.env,
              DATABASE_SSL_CA_CERT: rootCertificates[1] ?? "changed",
            },
          })),
        },
      })
    ).rejects.toMatchObject({ code: "identity_conflict" });
    expect(api.updateCalls).toBe(0);
  });
  it("refuses multiple database consumers even when each repeats the admitted pool policy", async () => {
    const { actuator, api } = withBoundedManualCell();
    const spec = boundedSpecAt(otherSha);
    const service = spec.services[0];
    if (!service) throw new Error("missing app fixture");
    await expect(
      actuator.create({
        cogniKey: "app",
        environment: "production",
        identity: IDENTITY,
        spec: {
          ...spec,
          services: [...spec.services, { ...service, name: "extra" }],
        },
      })
    ).rejects.toMatchObject({ code: "identity_conflict" });
    expect(api.allocateCalls).toBe(0);
  });
  it("refuses missing or changed app SHA before creating a receipt or touching the provider", async () => {
    for (const spec of [SPEC, specAt(otherSha)]) {
      const { actuator, ledger, api } = withCell();
      await expect(
        actuator.create({
          cogniKey: "app",
          environment: "production",
          identity: IDENTITY,
          spec,
        })
      ).rejects.toMatchObject({ code: "identity_conflict" });
      expect(ledger.rows.has("app")).toBe(false);
      expect(api.allocateCalls).toBe(0);
    }
  });
  it("allows the exact qualified SHA and refuses a later update before rebinding its receipt", async () => {
    const { actuator, ledger, api } = withCell();
    await actuator.create({
      cogniKey: "app",
      environment: "production",
      identity: IDENTITY,
      spec: specAt(qualifiedSha),
    });
    const before = ledger.rows.get("app");
    await expect(
      actuator.update({
        cogniKey: "app",
        externalName: "7001",
        environment: "production",
        identity: { ...IDENTITY, compositeGeneration: 4 },
        spec: specAt(otherSha),
      })
    ).rejects.toMatchObject({ code: "identity_conflict" });
    expect(ledger.rows.get("app")).toEqual(before);
    expect(api.updateCalls).toBe(0);
    await actuator.update({
      cogniKey: "app",
      externalName: "7001",
      environment: "production",
      identity: { ...IDENTITY, compositeGeneration: 4 },
      spec: specAt(qualifiedSha),
    });
    expect(ledger.rows.get("app")?.identity.compositeGeneration).toBe(4);
    expect(api.updateCalls).toBe(0);
  });
  it("refuses an unqualified production migration before the release Job runs, including before app allocation", async () => {
    const { actuator, migration } = withCell();
    for (const sha of [undefined, otherSha]) {
      await expect(
        actuator.observe({
          cogniKey: "unallocated-app",
          workload: SPEC.name,
          environment: "production",
          migration: STEP,
          ...(sha ? { expectedSourceSha: sha } : {}),
        })
      ).rejects.toMatchObject({ code: "identity_conflict" });
    }
    expect(migration.calls).toEqual([]);
    await actuator.observe({
      cogniKey: "unallocated-app",
      workload: SPEC.name,
      environment: "production",
      migration: STEP,
      expectedSourceSha: qualifiedSha,
    });
    expect(migration.calls).toHaveLength(1);
  });
  describe("bug.5670: the guard judges only the release that binds the cell", () => {
    const WORKER_IMAGE = `ghcr.io/cogni-dao/toks9-sandbox@sha256:${"d".repeat(64)}`;
    const sibling = (
      name: string,
      extra: Partial<ProvisionSpec> = {}
    ): ProvisionSpec => ({
      name,
      services: [
        {
          name,
          image: WORKER_IMAGE,
          env: { COGNI_REPO_SHA: otherSha },
          cpuUnits: 1,
          memoryMi: 512,
          storageMi: 1024,
          expose: [{ port: 8080, as: 80, global: true }],
        },
      ],
      ...extra,
    });
    const production = (spec: ProvisionSpec, cogniKey = "sandbox") => ({
      cogniKey,
      environment: "production",
      identity: IDENTITY,
      spec,
    });
    const skips = (log: ReturnType<typeof recordingLogger>) =>
      log.lines.filter((line) => line.marker === "akash_tx_cell_guard_skipped");
    const RETAINED_TEXT =
      "retained storage release is not the admitted cell binder";

    it("lets a worker marked none deploy beside the cell-backed app, and logs the skip once", async () => {
      const { actuator, api, log } = withCell();
      await actuator.create(
        production(sibling("sandbox", { databaseBinding: "none" }))
      );
      expect(api.allocateCalls).toBe(1);
      expect(skips(log)).toHaveLength(1);
      expect(skips(log)[0]?.fields).toMatchObject({ workload: "sandbox" });
    });

    it("refuses a worker marked none that carries a binder database key, before any receipt", async () => {
      for (const key of [
        "DATABASE_URL",
        "DATABASE_SERVICE_URL",
        "DATABASE_MIGRATION_URL",
      ]) {
        const { actuator, ledger, api, log } = withCell();
        const base = sibling("sandbox", { databaseBinding: "none" });
        const spec: ProvisionSpec = {
          ...base,
          services: base.services.map((service) => ({
            ...service,
            env: { ...service.env, [key]: "postgresql://cell.example/poly" },
          })),
        };
        await expect(actuator.create(production(spec))).rejects.toMatchObject({
          code: "identity_conflict",
          message: "worker release carries a cell binder database key",
        });
        expect(ledger.rows.has("sandbox")).toBe(false);
        expect(api.allocateCalls).toBe(0);
        expect(skips(log)).toHaveLength(0);
      }
    });

    it("judges the same release without the field: refused before any receipt (absent means binder)", async () => {
      const { actuator, ledger, api, log } = withCell();
      for (const name of ["sandbox", "canary"])
        await expect(
          actuator.create(production(sibling(name), name))
        ).rejects.toMatchObject({
          code: "identity_conflict",
          message: expect.stringContaining(
            "app release lacks one unambiguous owned applied cell"
          ),
        });
      expect(ledger.rows.has("sandbox")).toBe(false);
      expect(api.allocateCalls).toBe(0);
      expect(skips(log)).toHaveLength(0);
    });

    it("applies the same rule to update", async () => {
      const { actuator } = withCell();
      const marked = sibling("sandbox", { databaseBinding: "none" });
      await actuator.create(production(marked));
      const update = (spec: ProvisionSpec) =>
        actuator.update({
          cogniKey: "sandbox",
          externalName: "7001",
          environment: "production",
          identity: { ...IDENTITY, compositeGeneration: 4 },
          spec,
        });
      await expect(update(marked)).resolves.toBeDefined();
      await expect(update(sibling("sandbox"))).rejects.toMatchObject({
        code: "identity_conflict",
      });
    });

    it("logs nothing when the node has no cell, or the cell belongs to another node", async () => {
      const none = build();
      await none.actuator.create(
        production(sibling("sandbox", { databaseBinding: "none" }))
      );
      expect(none.api.allocateCalls).toBe(1);
      expect(skips(none.log)).toHaveLength(0);
      const other = withCell();
      await other.actuator.create({
        ...production(sibling("sandbox", { databaseBinding: "none" })),
        identity: OTHER_IDENTITY,
      });
      expect(skips(other.log)).toHaveLength(0);
    });

    it("never skips a release that carries the binder's own name", async () => {
      const { actuator, api, log } = withCell();
      await expect(
        actuator.create(production({ ...SPEC, databaseBinding: "none" }, "app"))
      ).rejects.toMatchObject({ code: "identity_conflict" });
      expect(api.allocateCalls).toBe(0);
      // It is judged as the binder: the exact qualified SHA passes, and nothing is skipped.
      await actuator.create(
        production({ ...specAt(qualifiedSha), databaseBinding: "none" }, "app")
      );
      expect(api.allocateCalls).toBe(1);
      expect(skips(log)).toHaveLength(0);
    });

    it("refuses a retained release that is not the binder with its own text, marked or not", async () => {
      const volumes = [
        {
          name: "data",
          sizeMi: 1024,
          mountPath: "/data",
          tier: "nvme" as const,
        },
      ];
      const withVolume = (extra: Partial<ProvisionSpec>) => {
        const base = sibling("fgadb", extra);
        return {
          ...base,
          services: base.services.map((service) => ({ ...service, volumes })),
        };
      };
      const retainOnly = sibling("fgadb", { retentionPolicy: "retain" });
      for (const spec of [
        withVolume({ databaseBinding: "none" }),
        withVolume({}),
        { ...retainOnly, databaseBinding: "none" as const },
        retainOnly,
      ]) {
        const { actuator, api, log } = withCell();
        await expect(
          actuator.create(production(spec, "fgadb"))
        ).rejects.toMatchObject({
          code: "identity_conflict",
          message: RETAINED_TEXT,
        });
        expect(api.allocateCalls).toBe(0);
        expect(skips(log)).toHaveLength(0);
      }
    });

    it("keeps the binder's own refusal text", async () => {
      const { actuator } = withCell();
      await expect(
        actuator.create(production(SPEC, "app"))
      ).rejects.toMatchObject({
        message: expect.stringContaining("app release lacks one unambiguous"),
      });
    });

    it("carries the field over the real wire: it survives toSpec and reaches the guard", async () => {
      const dispatch = (context: ReturnType<typeof withCell>) =>
        createAkashTxDispatcher({ actuator: context.actuator, token: "t" });
      const post = (
        context: ReturnType<typeof withCell>,
        spec: Record<string, unknown>
      ) =>
        dispatch(context)({
          method: "POST",
          path: "/v1/akash/create",
          authorization: "Bearer t",
          body: JSON.stringify({
            cogniKey: "sandbox",
            environment: "production",
            identity: IDENTITY,
            spec,
          }),
        });
      const wire = (extra: Record<string, unknown>) => ({
        name: "sandbox",
        services: [
          {
            name: "sandbox",
            image: WORKER_IMAGE,
            env: { COGNI_REPO_SHA: otherSha },
            cpuUnits: 1,
            memoryMi: 512,
            storageMi: 1024,
          },
        ],
        ...extra,
      });
      const marked = withCell();
      expect(
        (await post(marked, wire({ databaseBinding: "none" }))).status
      ).toBe(200);
      expect(marked.api.allocateCalls).toBe(1);
      expect(skips(marked.log)).toHaveLength(1);
      // Without the field the same body is judged as the binder.
      const unmarked = withCell();
      const refused = await post(unmarked, wire({}));
      expect(refused.status).toBe(422);
      expect(refused.body).toMatchObject({ code: "identity_conflict" });
      expect(unmarked.api.allocateCalls).toBe(0);
      // Any value but "none" is a 400 before the actuator is reached.
      const bad = withCell();
      expect((await post(bad, wire({ databaseBinding: "bound" }))).status).toBe(
        400
      );
      expect(bad.api.allocateCalls).toBe(0);
    });
  });
  it("preserves unrelated node and nonproduction releases", async () => {
    for (const input of [
      { environment: "preview", identity: IDENTITY },
      { environment: "production", identity: OTHER_IDENTITY },
    ]) {
      const { actuator, api } = withCell();
      await actuator.create({ cogniKey: "app", ...input, spec: SPEC });
      expect(api.allocateCalls).toBe(1);
    }
  });
});

describe("AkashTxActuator.create", () => {
  it("writes the pre-transaction cursor BEFORE the Console transaction", async () => {
    const { actuator, ledger, api } = build();
    const order: string[] = [];
    const originalPrepare = ledger.prepare.bind(ledger);
    ledger.prepare = async (input) => {
      order.push("prepare");
      await originalPrepare(input);
    };
    const originalAllocate = api.allocateAndLease.bind(api);
    api.allocateAndLease = async (input) => {
      order.push("allocate");
      return originalAllocate(input);
    };

    const result = await actuator.create({
      cogniKey: "candidate-a/toks9/1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });

    expect(order).toEqual(["prepare", "allocate"]);
    expect(result.externalName).toBe("7001");
    expect(result.replayed).toBe(false);
    expect(result.recovered).toBe(false);
    expect(ledger.rows.get("candidate-a/toks9/1")).toMatchObject({
      state: "allocated",
      externalName: "7001",
      allocationCursor: "7000",
      lastAppliedSdlHash: api.sdlHash(SPEC),
    });
  });

  it("performs exactly one provider transaction per call", async () => {
    const { actuator, api } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    expect(api.allocateCalls).toBe(1);
    expect(api.cursorCalls).toBe(1);
  });

  it("recovers exactly one paid lease after a lost response, without re-spending", async () => {
    const { actuator, ledger, api, log } = build({
      loseResponseAfterAllocation: true,
      recovered: {
        provider: "akash",
        leaseId: "7042",
        state: "pending",
        endpoints: [],
      },
    });

    await expect(
      actuator.create({
        cogniKey: "k1",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: SPEC,
      })
    ).rejects.toMatchObject({ code: "outcome_unknown" });
    // The durable receipt survives the crash: cursor present, no handle, slot still held.
    expect(ledger.rows.get("k1")).toMatchObject({
      state: "preparing",
      allocationCursor: "7000",
    });
    expect(
      log.lines.some((l) => l.marker === "akash_tx_allocation_outcome_unknown")
    ).toBe(true);

    const retried = await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });

    expect(retried.recovered).toBe(true);
    expect(retried.externalName).toBe("7042");
    // The second call adopted the existing lease: no second transaction was attempted.
    expect(api.allocateCalls).toBe(1);
    expect(api.recoverCalls).toBe(1);
    expect(ledger.rows.get("k1")).toMatchObject({
      state: "allocated",
      externalName: "7042",
    });
    expect(
      log.lines.some((l) => l.marker === "akash_tx_allocation_recovered")
    ).toBe(true);
  });

  /**
   * bug.5192, the whole incident in one test. The second create used to raise
   * `allocation_unresolved` FOREVER while its receipt kept the WALLET-WIDE slot, so no node in
   * the environment could lease again (33h of production outage from one crashed create). It
   * must instead settle itself from the same evidence and free the wallet.
   */
  it("settles its own receipt and RELEASES the wallet slot when recovery proves nothing is billing", async () => {
    const { actuator, ledger, api, log } = build({
      loseResponseAfterAllocation: true,
      recovered: null,
    });
    const call = {
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    } as const;
    await expect(actuator.create({ ...call })).rejects.toMatchObject({
      code: "outcome_unknown",
    });

    await expect(actuator.create({ ...call })).rejects.toMatchObject({
      code: "allocation_rolled_back",
    });

    expect(api.allocateCalls).toBe(1);
    // Settled, not held: the receipt carries the verdict and the slot is gone.
    expect(ledger.rows.get("k1")?.state).toBe("failed");
    expect(ledger.failCalls).toEqual([
      { cogniKey: "k1", failureCode: "allocation_rolled_back" },
    ]);
    expect(
      log.lines.some((l) => l.marker === "akash_tx_allocation_rolled_back")
    ).toBe(true);

    // THE regression this exists to prevent: an unrelated node can lease again immediately.
    api.loseResponse = false;
    await expect(
      actuator.create({
        ...call,
        cogniKey: "k2",
        identity: { ...OTHER_IDENTITY, compositeUid: "uid-2" },
      })
    ).resolves.toMatchObject({ externalName: "7001" });
  });

  it("lets the SAME key retry after its receipt settled, without a new lease epoch", async () => {
    const { actuator, ledger, api } = build({
      loseResponseAfterAllocation: true,
      recovered: null,
    });
    const call = {
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    } as const;
    await expect(actuator.create({ ...call })).rejects.toMatchObject({
      code: "outcome_unknown",
    });
    await expect(actuator.create({ ...call })).rejects.toMatchObject({
      code: "allocation_rolled_back",
    });

    // Before bug.5192 this answered `provider_rejected` ("a replacement needs a new key") and
    // the only way out was a human bumping `lease_epoch` in the catalog.
    api.loseResponse = false;
    const healed = await actuator.create({ ...call });
    expect(healed.externalName).toBe("7001");
    expect(ledger.rows.get("k1")).toMatchObject({
      state: "allocated",
      externalName: "7001",
    });
  });

  it("observes `found: false` — not a 409 — once the receipt has settled itself", async () => {
    const { actuator, api } = build({
      loseResponseAfterAllocation: true,
      recovered: null,
    });
    await expect(
      actuator.create({
        cogniKey: "k1",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: SPEC,
      })
    ).rejects.toMatchObject({ code: "outcome_unknown" });

    // Crossplane OBSERVEs before it CREATEs. Reporting the truth (nothing exists) is what
    // makes the next reconcile a create instead of the ~700 identical refusals of bug.5192.
    await expect(actuator.observe({ cogniKey: "k1" })).resolves.toEqual({
      found: false,
    });
    expect(api.recoverCalls).toBe(1);
  });

  it("settles the receipt when the create rolled its OWN deployment back", async () => {
    const rolledBack = consoleError("NO_ELIGIBLE_BIDS");
    Object.assign(rolledBack, { rolledBackDseq: "7001" });
    const { actuator, ledger, log } = build({ allocateError: rolledBack });

    await expect(
      actuator.create({
        cogniKey: "k1",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: SPEC,
      })
    ).rejects.toMatchObject({ code: "provider_rejected" });

    // The client PROVED the deployment closed, so the receipt must not keep the wallet.
    expect(ledger.rows.get("k1")?.state).toBe("failed");
    expect(ledger.failCalls).toEqual([
      { cogniKey: "k1", failureCode: "allocation_rolled_back" },
    ]);
    expect(
      log.lines.some((l) => l.marker === "akash_tx_allocation_rolled_back")
    ).toBe(true);
  });

  it("keeps the slot held when the create could NOT prove its deployment closed", async () => {
    // Same terminal provider refusal, no verified close: absence of proof must read as "may
    // still be billing", which is the one case worth blocking the wallet for.
    const { actuator, ledger } = build({
      allocateError: consoleError("NO_ELIGIBLE_BIDS"),
    });

    await expect(
      actuator.create({
        cogniKey: "k1",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: SPEC,
      })
    ).rejects.toMatchObject({ code: "provider_rejected" });

    expect(ledger.rows.get("k1")?.state).toBe("preparing");
    expect(ledger.failCalls).toEqual([]);
  });

  it("STILL fails closed and holds the wallet when several LIVE allocations exist", async () => {
    // The one case where holding the account-wide slot is the right answer: adopting the wrong
    // live lease mis-attributes spend, and closing the wrong one kills another node.
    const { actuator, ledger, log } = build({
      loseResponseAfterAllocation: true,
      ambiguous: ["7001", "7002"],
    });
    const call = {
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    } as const;
    await expect(actuator.create({ ...call })).rejects.toMatchObject({
      code: "outcome_unknown",
    });
    await expect(actuator.create({ ...call })).rejects.toMatchObject({
      code: "allocation_ambiguous",
    });

    expect(ledger.rows.get("k1")?.state).toBe("preparing");
    expect(ledger.failCalls).toEqual([]);
    expect(
      log.lines.some((l) => l.marker === "akash_tx_allocation_ambiguous")
    ).toBe(true);
    // And the wallet stays serialized behind it, exactly as before.
    await expect(
      actuator.create({
        ...call,
        cogniKey: "k2",
        identity: { ...OTHER_IDENTITY, compositeUid: "uid-2" },
      })
    ).rejects.toMatchObject({ code: "wallet_allocation_blocked" });
  });

  it("fails closed when more than one post-baseline allocation exists", async () => {
    const { actuator, api } = build({
      loseResponseAfterAllocation: true,
      recoverError: consoleError("AMBIGUOUS_ADOPTION"),
    });
    await expect(
      actuator.create({
        cogniKey: "k1",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: SPEC,
      })
    ).rejects.toMatchObject({ code: "outcome_unknown" });
    await expect(
      actuator.create({
        cogniKey: "k1",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: SPEC,
      })
    ).rejects.toMatchObject({ code: "allocation_ambiguous" });
    expect(api.allocateCalls).toBe(1);
  });

  it("serializes the wallet: a second key is refused while one allocation is uncertain", async () => {
    const { actuator, api, log } = build({
      loseResponseAfterAllocation: true,
      recovered: null,
    });
    await expect(
      actuator.create({
        cogniKey: "k1",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: SPEC,
      })
    ).rejects.toMatchObject({ code: "outcome_unknown" });

    const blocked = await actuator
      .create({
        cogniKey: "k2",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: SPEC,
      })
      .catch((error: unknown) => error);

    expect(blocked).toBeInstanceOf(AkashTxError);
    expect(blocked).toMatchObject({
      code: "wallet_allocation_blocked",
      ownerCogniKey: "k1",
    });
    // bug.5115: the refusal MUST be visible in logs, not only in the response.
    const line = log.lines.find(
      (l) => l.marker === "akash_tx_wallet_allocation_blocked"
    );
    expect(line?.level).toBe("warn");
    expect(line?.fields).toMatchObject({ cogniKey: "k2", ownerCogniKey: "k1" });
    // Nothing was spent for k2.
    expect(api.allocateCalls).toBe(1);
  });

  it("releases the wallet slot as soon as the handle is durable", async () => {
    const { actuator, ledger } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    expect(ledger.rows.get("k1")?.state).toBe("allocated");

    const second = await actuator.create({
      cogniKey: "k2",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    expect(second.externalName).toBe("7001");
  });

  it("replays a settled key without spending again", async () => {
    const { actuator, api, log } = build();
    const first = await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    const replay = await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    expect(replay.externalName).toBe(first.externalName);
    expect(replay.replayed).toBe(true);
    expect(api.allocateCalls).toBe(1);
    expect(log.lines.some((l) => l.marker === "akash_tx_create_replayed")).toBe(
      true
    );
  });

  it("refuses to spend when the durable ledger is unavailable", async () => {
    const { actuator, ledger, api } = build();
    ledger.failReads = true;
    await expect(
      actuator.create({
        cogniKey: "k1",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: SPEC,
      })
    ).rejects.toMatchObject({ code: "ledger_unavailable" });
    expect(api.cursorCalls).toBe(0);
    expect(api.allocateCalls).toBe(0);
  });

  describe("bug.5685: an unfunded Console account is a wait, not a rejection", () => {
    const call = {
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    };
    /** The adapter's 402: structured `providerCode`, set only on a 402 (readProviderDetail). */
    const payment = (providerCode?: string, httpStatus = 402) =>
      Object.assign(consoleError("HTTP_ERROR", httpStatus), {
        ...(providerCode ? { providerCode } : {}),
      });

    it.each([
      "insufficient_balance",
      "payment_required",
    ])("a 402 %s at the DEPLOYMENT POST maps to account_unfunded (nothingBilling), settles the receipt `failed` so peers are not wallet_busy, and the SAME key lands after the top-up", async (providerCode) => {
      const { actuator, ledger, api } = build({
        allocateError: payment(providerCode),
      });
      const error = (await actuator
        .create(call)
        .catch((e: unknown) => e)) as AkashTxError;
      expect(error).toMatchObject({
        code: "account_unfunded",
        nothingBilling: true,
      });
      // the actuator settled its own receipt: no `preparing` row holds the wallet slot
      expect(ledger.failCalls).toEqual([
        { cogniKey: "k1", failureCode: "account_unfunded" },
      ]);
      expect(ledger.rows.get("k1")?.state).toBe("failed");
      expect(
        [...ledger.rows.values()].filter((r) => r.state === "preparing")
      ).toEqual([]);
      // the account is topped up: a peer is not blocked, and the SAME key re-claims a clean slot
      delete (api as unknown as { options: FakeConsoleOptions }).options
        .allocateError;
      const peer = await actuator.create({
        ...call,
        cogniKey: "k2",
        identity: { ...OTHER_IDENTITY, compositeUid: "uid-2" },
      });
      expect(peer.externalName).toBe("7001");
      api.nextLeaseId = "7002";
      const same = await actuator.create(call);
      expect(same.externalName).toBe("7002");
    });

    it("a 402 with another code, or no code, is unchanged: provider_rejected 422 through mapConsoleFailure, receipt NOT settled by the unfunded path", async () => {
      for (const providerCode of [undefined, "card_declined"]) {
        const { actuator, ledger } = build({
          allocateError: payment(providerCode),
        });
        const error = (await actuator
          .create(call)
          .catch((e: unknown) => e)) as AkashTxError;
        expect(error).toMatchObject({ code: "provider_rejected" });
        expect(
          ledger.failCalls.some((c) => c.failureCode === "account_unfunded")
        ).toBe(false);
      }
      // a non-402 4xx that carries the funding code is NOT a funding refusal either
      const { actuator } = build({
        allocateError: payment("insufficient_balance", 422),
      });
      await expect(actuator.create(call)).rejects.toMatchObject({
        code: "provider_rejected",
      });
    });

    it("a 402 at the LEASE POST (the deployment already opened) keeps provider_rejected with its verified close and release: it never takes the unfunded path", async () => {
      const { actuator, ledger } = build({
        allocateError: Object.assign(payment("insufficient_balance"), {
          rolledBackDseq: "7001",
        }),
        allocateErrorAfterAllocation: true,
        closedDseqs: ["7001"],
      });
      const error = (await actuator
        .create(call)
        .catch((e: unknown) => e)) as AkashTxError;
      expect(error).toMatchObject({
        code: "provider_rejected",
        nothingBilling: true,
      });
      expect(ledger.rows.get("k1")).toMatchObject({
        state: "released",
        externalName: "7001",
      });
      expect(
        ledger.failCalls.some((c) => c.failureCode === "account_unfunded")
      ).toBe(false);
      // and an UNVERIFIED close of the same 402 carries no proof either: it is not unfunded
      const unverified = build({
        allocateError: payment("insufficient_balance"),
        allocateErrorAfterAllocation: true,
      });
      await expect(unverified.actuator.create(call)).rejects.toMatchObject({
        code: "provider_rejected",
        nothingBilling: false,
      });
    });
  });

  describe("bug.5569: nothingBilling is set only on positive proof", () => {
    const call = {
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    };
    const refusal = async (options: FakeConsoleOptions) => {
      const { actuator, ledger } = build(options);
      const error = (await actuator
        .create(call)
        .catch((e: unknown) => e)) as AkashTxError;
      return { error, ledger };
    };
    const rolledBack = (code: string, dseq: string) =>
      Object.assign(consoleError(code), { rolledBackDseq: dseq });

    const secondKey = {
      ...call,
      cogniKey: "k2",
      identity: { ...OTHER_IDENTITY, compositeUid: "uid-2" },
    };

    it("(a) chain: a pre-deployment 4xx is nothingBilling; the sequencer's observe settles the receipt `failed`, the slot is free and a second key is not blocked", async () => {
      const { actuator, ledger, api } = build({
        allocateError: consoleError("HTTP_ERROR", 422),
      });
      const error = (await actuator
        .create(call)
        .catch((e: unknown) => e)) as AkashTxError;
      expect(error).toMatchObject({
        code: "provider_rejected",
        nothingBilling: true,
      });
      // the sequencer's failAttempt observes by key (ORPHAN_GUARD): resolveUncertain proves nothing
      // past the cursor and settles the receipt, so observe answers found:false
      await expect(actuator.observe({ cogniKey: "k1" })).resolves.toEqual({
        found: false,
      });
      expect(api.recoverCalls).toBe(1);
      expect(ledger.rows.get("k1")?.state).toBe("failed");
      expect(
        [...ledger.rows.values()].filter((r) => r.state === "preparing")
      ).toEqual([]);
      // the provider heals; the second key must reach allocation, not `wallet_allocation_blocked`
      delete (api as unknown as { options: FakeConsoleOptions }).options
        .allocateError;
      const second = await actuator.create(secondKey);
      expect(second.externalName).toBe("7001");
      expect(api.allocateCalls).toBe(2);
    });

    it("(b) chain: NO_ELIGIBLE_BIDS after a deployment opened and was rolled back ends `released`, never a phantom `allocated`; observe reads it closed even though its cost read throws; a second key is not blocked", async () => {
      const { actuator, ledger, api, cost, log } = build({
        allocateError: rolledBack("NO_ELIGIBLE_BIDS", "7001"),
        allocateErrorAfterAllocation: true,
        closedDseqs: ["7001"],
      });
      // a rolled-back deployment has no lease: its cost read throws (`did not identify exactly one lease`)
      cost.failEvidence = true;
      const error = (await actuator
        .create(call)
        .catch((e: unknown) => e)) as AkashTxError;
      expect(error).toMatchObject({
        code: "provider_rejected",
        nothingBilling: true,
      });
      // onAllocated moved the row to `allocated`; the proven rollback releases it (fail() would no-op)
      expect(ledger.rows.get("k1")).toMatchObject({
        state: "released",
        externalName: "7001",
      });
      expect(
        log.lines.find((l) => l.marker === "akash_tx_allocation_rolled_back")
          ?.fields.ledgerState
      ).toBe("released");
      expect(
        await ledger.listAllocated({ environment: "candidate-a", limit: 100 })
      ).toEqual([]);
      // the sequencer's chain: observe by key finds the closed lease (no ledger_unavailable) ...
      const found = await actuator.observe({ cogniKey: "k1" });
      expect(found).toMatchObject({
        found: true,
        resource: { externalName: "7001", state: "closed" },
      });
      // ... binds it, closes it and confirms the close
      await actuator.delete({ cogniKey: "k1", externalName: "7001" });
      await expect(
        actuator.observe({ cogniKey: "k1", externalName: "7001" })
      ).resolves.toMatchObject({ resource: { state: "closed" } });
      expect(ledger.rows.get("k1")?.state).toBe("released");
      cost.failEvidence = false;
      // the provider heals; the second key must reach allocation, not `wallet_allocation_blocked`
      delete (api as unknown as { options: FakeConsoleOptions }).options
        .allocateError;
      api.nextLeaseId = "7002";
      const second = await actuator.create(secondKey);
      expect(second.state).toBe("active");
      expect(api.allocateCalls).toBe(2);
    });

    it("settleRollback reports a settle ONLY when the row now reads failed or released (a no-op write is not a settle)", async () => {
      const { actuator, ledger, log } = build({
        allocateError: rolledBack("NO_ELIGIBLE_BIDS", "7001"),
        allocateErrorAfterAllocation: true,
      });
      ledger.markReleased = async () => {};
      await actuator.create(call).catch(() => undefined);
      expect(ledger.rows.get("k1")?.state).toBe("allocated");
      expect(
        log.lines.some((l) => l.marker === "akash_tx_allocation_rolled_back")
      ).toBe(false);
      expect(
        log.lines.find(
          (l) => l.marker === "akash_tx_allocation_rollback_unsettled"
        )?.fields.ledgerState
      ).toBe("allocated");
    });

    it("cost evidence never decides observe: a key whose deployment CLOSED, with cost evidence throwing AkashComputeError, observes closed (no ledger_unavailable); an active lease's cost failure is a warn", async () => {
      // prod shape: the receipt still reads `allocated` (main's rollback never released it)
      const { actuator, ledger, cost, log } = build({ closedDseqs: ["7001"] });
      await actuator.create(call);
      expect(ledger.rows.get("k1")?.state).toBe("allocated");
      cost.observeCost = async () => {
        throw consoleError("UNEXPECTED_SHAPE"); // "did not identify exactly one lease"
      };
      await expect(actuator.observe({ cogniKey: "k1" })).resolves.toMatchObject(
        { found: true, resource: { externalName: "7001", state: "closed" } }
      );
      await expect(
        actuator.observe({ cogniKey: "k1", externalName: "7001" })
      ).resolves.toMatchObject({ resource: { state: "closed" } });
      expect(
        log.lines.some((l) => l.marker === "compute_cost_unavailable")
      ).toBe(false);

      // an ACTIVE lease whose cost read fails still observes; the failure is a warn, not a refusal
      const live = build();
      await live.actuator.create(call);
      live.cost.observeCost = async () => {
        throw consoleError("UNEXPECTED_SHAPE");
      };
      await expect(
        live.actuator.observe({ cogniKey: "k1" })
      ).resolves.toMatchObject({ found: true, resource: { state: "active" } });
      expect(
        live.log.lines.find(
          (l) => l.marker === "compute_cost_observation_failed"
        )
      ).toMatchObject({ level: "warn" });
      // the underlying cause is still named, on observeCost's own line
      expect(
        live.log.lines.find((l) => l.marker === "compute_cost_unavailable")
          ?.fields.causeType
      ).toBe("provider_evidence_error");
    });

    it("a screening refusal whose deployment was closed AND re-read closed proves nothing bills", async () => {
      const { error } = await refusal({
        allocateError: rolledBack("NO_ELIGIBLE_BIDS", "7001"),
        allocateErrorAfterAllocation: true,
      });
      expect(error).toMatchObject({
        code: "provider_rejected",
        nothingBilling: true,
      });
    });

    it("a screening refusal after a deployment opened WITHOUT a verified close proves nothing", async () => {
      const { error } = await refusal({
        allocateError: consoleError("NO_BIDS"),
        allocateErrorAfterAllocation: true,
      });
      expect(error.code).toBe("provider_rejected");
      expect(error.nothingBilling).toBe(false);
    });

    it("a Console 502 on the read-back after the lease is allocated and recorded is outcome_unknown, never a nothing-billing refusal", async () => {
      const { error, ledger } = await refusal({
        statusError: consoleError("HTTP_ERROR", 502),
      });
      expect(error).toBeInstanceOf(AkashTxError);
      expect(error.code).toBe("outcome_unknown");
      expect(error.nothingBilling).toBe(false);
      expect(error.message).toMatch(/lease 7001 allocated; read-back failed/);
      // the lease bills under the key, and the receipt says so
      expect(ledger.rows.get("k1")?.externalName).toBe("7001");
      // pre-fix this exact read failure mapped to provider_rejected
      expect(
        mapConsoleFailure(consoleError("HTTP_ERROR", 502), { mutating: false })
          .code
      ).toBe("provider_rejected");
    });

    it("a failed read-back on a replayed (settled, handle-bound) key is outcome_unknown, never nothing-billing", async () => {
      const { actuator, api } = build();
      await actuator.create(call);
      (api as unknown as { options: FakeConsoleOptions }).options.statusError =
        consoleError("HTTP_ERROR", 502);
      const error = (await actuator
        .create(call)
        .catch((e: unknown) => e)) as AkashTxError;
      expect(error.code).toBe("outcome_unknown");
      expect(error.nothingBilling).toBe(false);
    });
  });

  it("maps a screening rejection to a terminal provider_rejected", async () => {
    const { actuator } = build({
      allocateError: consoleError("NO_ELIGIBLE_BIDS"),
    });
    await expect(
      actuator.create({
        cogniKey: "k1",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: SPEC,
      })
    ).rejects.toMatchObject({ code: "provider_rejected" });
  });
});

describe("AkashTxActuator.observe", () => {
  it("reads a known handle only after matching it to the durable receipt", async () => {
    const { actuator, api, ledger } = build();
    seedAllocated(ledger);
    const observation = await actuator.observe({
      cogniKey: "k1",
      externalName: "7001",
    });
    expect(observation.found).toBe(true);
    expect(observation.resource).toMatchObject({
      externalName: "7001",
      state: "active",
    });
    expect(api.recoverCalls).toBe(0);
  });

  it("reports not-found for an unknown key so the caller may create", async () => {
    const { actuator } = build();
    expect(await actuator.observe({ cogniKey: "unknown" })).toEqual({
      found: false,
    });
  });

  it("resolves an uncertain allocation from the durable receipt alone", async () => {
    const { actuator, api } = build({
      loseResponseAfterAllocation: true,
      recovered: {
        provider: "akash",
        leaseId: "7042",
        state: "active",
        endpoints: ["https://7042.example.net"],
      },
    });
    await expect(
      actuator.create({
        cogniKey: "k1",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: SPEC,
      })
    ).rejects.toMatchObject({ code: "outcome_unknown" });

    const observation = await actuator.observe({ cogniKey: "k1" });
    expect(observation).toMatchObject({
      found: true,
      recovered: true,
      resource: { externalName: "7042" },
    });
    expect(api.allocateCalls).toBe(1);
  });

  it("reports a single bounded serving probe when asked", async () => {
    const ledger = new FakeLedger();
    const api = new FakeConsole();
    let probes = 0;
    const actuator = new AkashTxActuator({
      console: api,
      ledger,
      log: recordingLogger(),
      ...costDeps(),
      probe: async () => {
        probes += 1;
        return true;
      },
    });
    seedAllocated(ledger);
    const observation = await actuator.observe({
      cogniKey: "k1",
      externalName: "7001",
      expectedSourceSha: "a".repeat(40),
    });
    expect(observation.serving).toBe(true);
    expect(probes).toBe(1);
  });

  it("hands the probe the public hostname so serving is proven host-routed (bug.5237)", async () => {
    const ledger = new FakeLedger();
    const api = new FakeConsole();
    let seenPublicHost: string | undefined;
    const actuator = new AkashTxActuator({
      console: api,
      ledger,
      log: recordingLogger(),
      ...costDeps(),
      probe: async ({ publicHost }) => {
        seenPublicHost = publicHost;
        return false;
      },
    });
    seedAllocated(ledger);
    const observation = await actuator.observe({
      cogniKey: "k1",
      externalName: "7001",
      expectedSourceSha: "a".repeat(40),
      publicHost: "toks5.cognidao.org",
    });
    expect(observation.serving).toBe(false);
    expect(seenPublicHost).toBe("toks5.cognidao.org");
  });

  it("never probes when no expected sha is supplied", async () => {
    const ledger = new FakeLedger();
    const api = new FakeConsole();
    let probes = 0;
    const actuator = new AkashTxActuator({
      console: api,
      ledger,
      log: recordingLogger(),
      ...costDeps(),
      probe: async () => {
        probes += 1;
        return true;
      },
    });
    seedAllocated(ledger);
    const observation = await actuator.observe({
      cogniKey: "k1",
      externalName: "7001",
    });
    expect(observation.serving).toBeUndefined();
    expect(probes).toBe(0);
  });
});

describe("AkashTxActuator.update / delete", () => {
  it("updates in place without opening a new allocation", async () => {
    const { actuator, api, ledger } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    const spent = { cursor: api.cursorCalls, allocate: api.allocateCalls };

    const resource = await actuator.update({
      cogniKey: "k1",
      externalName: "7001",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: {
        ...SPEC,
        services: SPEC.services.map((service) => ({
          ...service,
          image: "ghcr.io/cogni-dao/toks9:sha-def",
        })),
      },
    });

    expect(resource.externalName).toBe("7001");
    expect(api.updateCalls).toBe(1);
    // No new wallet slot, no cursor, no transaction — an SDL replacement mints nothing.
    expect(api.cursorCalls).toBe(spent.cursor);
    expect(api.allocateCalls).toBe(spent.allocate);
    // And no second receipt: the identity re-bind lands on the SAME row the create opened.
    expect(ledger.rows.size).toBe(1);
  });

  /**
   * PLACEMENT_BINDS_ON_EVERY_REVISION (story.5050). This is poly gen-20, exactly: the catalog
   * said [FI, NL, PT], the verb succeeded, CI and the promote were green — and because
   * required_placement_countries lives in the CR's spec.placement and NOT in the SDL, the
   * rendered SDL was byte-identical, so the update rebound the incumbent lease and the
   * no-op gate returned success. The workload kept serving from Belgium for four days
   * (pg_stat_activity.client_addr 80.200.246.35, AS5432 Proximus, Antwerp). A silent wrong
   * placement is the one outcome this gate must make impossible.
   */
  it("REFUSES to re-image a lease whose provider violates the required placement", async () => {
    const { actuator, api } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    // The incumbent provider resolves to BE; the workload now requires FI/NL/PT.
    api.providerCountryByAccount = { [api.lastProviderAccount]: "BE" };
    const updatesBefore = api.updateCalls;

    await expect(
      actuator.update({
        cogniKey: "k1",
        externalName: "7001",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: {
          ...SPEC,
          placement: { requiredCountryCodes: ["FI", "NL", "PT"] },
        },
      })
    ).rejects.toMatchObject({ code: "placement_violated_by_incumbent" });

    // The provider must be left completely untouched — no re-image of a lease we are refusing.
    expect(api.updateCalls).toBe(updatesBefore);
  });

  /**
   * THE ACCEPTED COST, encoded so nobody discovers it in an incident. The refusal is terminal for
   * this key and the composition has no CREATE path out of it, so a country set the incumbent
   * violates blocks EVERY later revision of that workload — including a security patch — until a
   * human bumps lease_generation. That is the deliberate trade (the alternative is serving from an
   * excluded jurisdiction with no signal), but it must be a KNOWN property, not a surprise.
   */
  it("keeps refusing every subsequent revision until the generation is bumped", async () => {
    const { actuator, api } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    api.providerCountryByAccount = { [api.lastProviderAccount]: "BE" };
    const constrained = {
      ...SPEC,
      placement: { requiredCountryCodes: ["FI"] },
    };
    const updatesBefore = api.updateCalls;

    // A NEW image (different SDL, so the no-op gate is not what stops it) still cannot ship.
    const [service] = constrained.services;
    if (!service) throw new Error("SPEC fixture must declare a service");
    for (const image of ["sha-new1", "sha-new2"]) {
      await expect(
        actuator.update({
          cogniKey: "k1",
          externalName: "7001",
          environment: "candidate-a",
          identity: IDENTITY,
          spec: { ...constrained, services: [{ ...service, image }] },
        })
      ).rejects.toMatchObject({ code: "placement_violated_by_incumbent" });
    }
    expect(api.updateCalls).toBe(updatesBefore);
  });

  it("allows the update when the incumbent provider IS in the required set", async () => {
    const { actuator, api } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    api.providerCountryByAccount = { [api.lastProviderAccount]: "FI" };

    const resource = await actuator.update({
      cogniKey: "k1",
      externalName: "7001",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: {
        ...SPEC,
        placement: { requiredCountryCodes: ["FI", "NL", "PT"] },
      },
    });
    expect(resource.externalName).toBe("7001");
  });

  /**
   * Deliberately asymmetric with REQUIRED_FAILS_CLOSED in the bid screen. An unresolvable
   * country refuses a BID (one candidate lost, nothing else). Refusing an UPDATE on the same
   * evidence would stop every image from shipping fleet-wide on one registry hiccup, so an
   * unknown country does NOT refuse here.
   */
  it("does not refuse when the provider's country cannot be resolved", async () => {
    const { actuator, api } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    api.providerCountryByAccount = {}; // registry read resolves nothing

    const resource = await actuator.update({
      cogniKey: "k1",
      externalName: "7001",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: {
        ...SPEC,
        placement: { requiredCountryCodes: ["FI"] },
      },
    });
    expect(resource.externalName).toBe("7001");
  });

  it("no-ops a byte-identical re-PUT and leaves the receipt hash untouched (bug.5238)", async () => {
    const { actuator, api, ledger } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });

    // CREATE already applied and recorded this SDL; the first identical UPDATE also no-ops.
    await actuator.update({
      cogniKey: "k1",
      externalName: "7001",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    expect(api.updateCalls).toBe(0);
    const recordedHash = ledger.rows.get("k1")?.lastAppliedSdlHash;
    expect(recordedHash).toBe(api.sdlHash(SPEC));

    // Reconciling again with the SAME spec must NOT re-PUT — that is the thrash the fix stops.
    const resource = await actuator.update({
      cogniKey: "k1",
      externalName: "7001",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    expect(resource.externalName).toBe("7001");
    expect(api.updateCalls).toBe(0);
    // The receipt hash is unchanged — the no-op wrote nothing.
    expect(ledger.rows.get("k1")?.lastAppliedSdlHash).toBe(recordedHash);
  });

  it("still PUTs and updates the hash when a genuine spec change yields a different SDL (bug.5238 anti-over-gate)", async () => {
    const { actuator, api, ledger } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });

    await actuator.update({
      cogniKey: "k1",
      externalName: "7001",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    expect(api.updateCalls).toBe(0);
    const firstHash = ledger.rows.get("k1")?.lastAppliedSdlHash;

    // A real promote: new image sha → different SDL → different hash → the PUT MUST still fire.
    const nextSpec: ProvisionSpec = {
      ...SPEC,
      services: SPEC.services.map((service) => ({
        ...service,
        image: "ghcr.io/cogni-dao/toks9:sha-def",
      })),
    };
    await actuator.update({
      cogniKey: "k1",
      externalName: "7001",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: nextSpec,
    });
    expect(api.updateCalls).toBe(1);
    const secondHash = ledger.rows.get("k1")?.lastAppliedSdlHash;
    expect(secondHash).toBe(api.sdlHash(nextSpec));
    expect(secondHash).not.toBe(firstHash);
  });

  it("retains persistent storage before creation and refuses ordinary delete", async () => {
    const { actuator, api, ledger } = build();
    const allocate = api.allocateAndLease.bind(api);
    api.allocateAndLease = async (input) => {
      expect(ledger.rows.get("k1")?.retentionPolicy).toBe("retain");
      return allocate(input);
    };
    const spec: ProvisionSpec = {
      ...SPEC,
      services: SPEC.services.map((service) => ({
        ...service,
        volumes: [
          { name: "database", sizeMi: 1024, mountPath: "/data", tier: "nvme" },
        ],
      })),
    };
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec,
    });
    expect(ledger.rows.get("k1")?.retentionPolicy).toBe("retain");
    await expect(
      actuator.delete({ cogniKey: "k1", externalName: "7001" })
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(api.releaseCalls).toEqual([]);
    expect(ledger.rows.get("k1")?.state).toBe("allocated");
  });

  it("keeps the recorded retained lease after an uncertain lease POST and replays without another paid create", async () => {
    const { actuator, api, ledger } = build();
    api.allocateAndLease = async (input) => {
      api.allocateCalls += 1;
      await input.onAllocated?.("7001");
      throw consoleError("ALLOCATION_OUTCOME_UNKNOWN");
    };
    const input = {
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: { ...SPEC, retentionPolicy: "retain" as const },
    };
    await expect(actuator.create(input)).rejects.toMatchObject({
      code: "outcome_unknown",
    });
    expect(ledger.rows.get("k1")).toMatchObject({
      state: "allocated",
      externalName: "7001",
      retentionPolicy: "retain",
    });
    expect(ledger.failCalls).toEqual([]);
    expect((await actuator.create(input)).replayed).toBe(true);
    expect(api.allocateCalls).toBe(1);
    expect(api.releaseCalls).toEqual([]);
  });

  it("retains custody when a changed update is refused and cannot downgrade it", async () => {
    const { actuator, api, ledger } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    await expect(
      actuator.update({
        cogniKey: "k1",
        externalName: "7001",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: { ...SPEC, retentionPolicy: "retain" },
      })
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(ledger.rows.get("k1")?.retentionPolicy).toBe("retain");
    await actuator.update({
      cogniKey: "k1",
      externalName: "7001",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    await expect(
      actuator.delete({ cogniKey: "k1", externalName: "7001" })
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(api.releaseCalls).toEqual([]);
  });

  it("rejects retained storage removal and image changes while allowing an identical SDL no-op", async () => {
    const { actuator, api, ledger } = build();
    const spec: ProvisionSpec = {
      ...SPEC,
      services: SPEC.services.map((service) => ({
        ...service,
        volumes: [
          { name: "database", sizeMi: 1024, mountPath: "/data", tier: "nvme" },
        ],
      })),
    };
    const input = {
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec,
    };
    await actuator.create(input);
    const applied = ledger.rows.get("k1")?.lastAppliedSdlHash;
    await expect(
      actuator.update({ ...input, externalName: "7001", spec: SPEC })
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      actuator.update({
        ...input,
        externalName: "7001",
        spec: {
          ...spec,
          services: spec.services.map((service) => ({
            ...service,
            image: "postgres:16",
          })),
        },
      })
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(
      (await actuator.update({ ...input, externalName: "7001" })).externalName
    ).toBe("7001");
    expect(api.updateCalls).toBe(0);
    expect(ledger.rows.get("k1")?.lastAppliedSdlHash).toBe(applied);
    const retained = ledger.rows.get("k1");
    if (!retained) throw new Error("fixture allocation absent");
    const { lastAppliedSdlHash: _hash, ...legacy } = retained;
    ledger.rows.set("k1", legacy);
    await expect(
      actuator.update({ ...input, externalName: "7001" })
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(api.updateCalls).toBe(0);
  });

  it("releases the provider resource and settles the key", async () => {
    const { actuator, api, ledger } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    await actuator.delete({ cogniKey: "k1", externalName: "7001" });
    expect(api.releaseCalls).toEqual(["7001"]);
    expect(ledger.rows.get("k1")?.state).toBe("released");
  });

  describe("destroy of retained storage (task.5491)", () => {
    const retainedSpec: ProvisionSpec = { ...SPEC, retentionPolicy: "retain" };
    const createRetained = async (context: ReturnType<typeof build>) => {
      await context.actuator.create({
        cogniKey: "k1",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: retainedSpec,
      });
      expect(context.ledger.rows.get("k1")?.retentionPolicy).toBe("retain");
    };

    it("refuses a retained delete without the flag and releases nothing", async () => {
      const context = build();
      await createRetained(context);
      await expect(
        context.actuator.delete({ cogniKey: "k1", externalName: "7001" })
      ).rejects.toMatchObject({ code: "invalid_request" });
      expect(context.api.releaseCalls).toEqual([]);
      expect(context.log.lines.map((l) => l.marker)).toContain(
        "akash_tx_retained_storage_delete_refused"
      );
    });

    it("destroys retained storage with the flag, settles the key and logs the audit marker", async () => {
      const context = build();
      await createRetained(context);
      await context.actuator.delete({
        cogniKey: "k1",
        externalName: "7001",
        destroyRetainedData: true,
      });
      expect(context.api.releaseCalls).toEqual(["7001"]);
      expect(context.ledger.rows.get("k1")?.state).toBe("released");
      expect(
        context.log.lines.find(
          (l) => l.marker === "akash_tx_retained_storage_destroyed"
        )?.fields
      ).toMatchObject({ cogniKey: "k1", externalName: "7001" });
    });

    it("refuses the flag when the dseq is not the one the receipt binds", async () => {
      const context = build();
      await createRetained(context);
      await expect(
        context.actuator.delete({
          cogniKey: "k1",
          externalName: "7999",
          destroyRetainedData: true,
        })
      ).rejects.toMatchObject({ code: "identity_conflict" });
      expect(context.api.releaseCalls).toEqual([]);
    });

    it("refuses an applied database cell even with the flag", async () => {
      const context = build();
      await createRetained(context);
      const row = context.ledger.rows.get("k1");
      if (!row) throw new Error("fixture allocation absent");
      context.ledger.rows.set("k1", {
        ...row,
        appliedDatabaseCellBinding: [{} as never],
      });
      await expect(
        context.actuator.delete({
          cogniKey: "k1",
          externalName: "7001",
          destroyRetainedData: true,
        })
      ).rejects.toMatchObject({ code: "invalid_request" });
      expect(context.api.releaseCalls).toEqual([]);
      expect(context.log.lines.map((l) => l.marker)).not.toContain(
        "akash_tx_retained_storage_destroyed"
      );
    });

    it("lets the flag on a non-retained lease take the ordinary delete path", async () => {
      const context = build();
      await context.actuator.create({
        cogniKey: "k1",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: SPEC,
      });
      await context.actuator.delete({
        cogniKey: "k1",
        externalName: "7001",
        destroyRetainedData: true,
      });
      expect(context.api.releaseCalls).toEqual(["7001"]);
      expect(context.log.lines.map((l) => l.marker)).not.toContain(
        "akash_tx_retained_storage_destroyed"
      );
    });
  });

  it("treats deleting an already-gone resource as success", async () => {
    const ledger = new FakeLedger();
    const api = new FakeConsole();
    api.release = async () => {
      throw consoleError("HTTP_ERROR", 404);
    };
    const actuator = new AkashTxActuator({
      console: api,
      ledger,
      log: recordingLogger(),
      ...costDeps(),
    });
    seedAllocated(ledger);
    await expect(
      actuator.delete({ cogniKey: "k1", externalName: "7001" })
    ).resolves.toBeUndefined();
  });

  it("refuses a mismatched update handle before provider IO", async () => {
    const { actuator, api } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    await expect(
      actuator.update({
        cogniKey: "k1",
        externalName: "7999",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: SPEC,
      })
    ).rejects.toMatchObject({ code: "identity_conflict" });
    expect(api.updateCalls).toBe(0);
  });

  it("refuses a mismatched delete handle before provider IO", async () => {
    const { actuator, api } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    await expect(
      actuator.delete({ cogniKey: "k1", externalName: "7999" })
    ).rejects.toMatchObject({ code: "identity_conflict" });
    expect(api.releaseCalls).toEqual([]);
  });

  it("retries cost close after provider release without creating another lease", async () => {
    const { actuator, api, ledger, cost } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    cost.failClose = true;
    await expect(
      actuator.delete({ cogniKey: "k1", externalName: "7001" })
    ).rejects.toMatchObject({ code: "ledger_unavailable" });
    expect(ledger.rows.get("k1")?.state).toBe("released");
    expect(api.allocateCalls).toBe(1);

    cost.failClose = false;
    api.release = async () => {
      throw consoleError("HTTP_ERROR", 404);
    };
    await expect(
      actuator.delete({ cogniKey: "k1", externalName: "7001" })
    ).resolves.toBeUndefined();
    expect(api.allocateCalls).toBe(1);
    expect(cost.closes).toEqual(["receipt-k1"]);
  });
});

describe("AkashTxActuator cost attribution (task.5071)", () => {
  it.each([
    "bind",
    "evidence",
    "store",
  ] as const)("cursor observation returns durable native discovery when cost %s fails", async (failure) => {
    const native: ProvisionOutput = {
      provider: "akash",
      leaseId: "7901",
      state: "active",
      endpoints: ["https://recovered.example.net"],
    };
    const { actuator, api, ledger, cost, log } = build({ recovered: native });
    await ledger.claim({
      cogniKey: "k1",
      workload: "operator",
      environment: "candidate-a",
      identity: IDENTITY,
    });
    await ledger.prepare({ cogniKey: "k1", allocationCursor: "7900" });
    cost.failBind = failure === "bind";
    cost.failEvidence = failure === "evidence";
    cost.failObserve = failure === "store";
    cost.failureMessage = "secret-like-cost-body";
    await expect(actuator.observe({ cogniKey: "k1" })).resolves.toEqual({
      found: true,
      recovered: true,
      resource: {
        externalName: native.leaseId,
        state: native.state,
        endpoints: native.endpoints,
      },
    });
    expect(ledger.rows.get("k1")).toMatchObject({
      receiptId: "receipt-k1",
      identity: IDENTITY,
      externalName: native.leaseId,
      allocationCursor: "7900",
    });
    expect(api.recoverCalls).toBe(1);
    expect(api.allocateCalls).toBe(0);
    expect(api.releaseCalls).toEqual([]);
    expect(log.lines).toContainEqual({
      level: "warn",
      marker: "compute_cost_observation_failed",
      fields: expect.objectContaining({
        cogniKey: "k1",
        nodeId: IDENTITY.nodeId,
        externalName: native.leaseId,
      }),
    });
    expect(JSON.stringify(log.lines)).not.toContain("secret-like-cost-body");
    // A subsequent observe uses the attributed handle, never another discovery/create.
    await expect(actuator.observe({ cogniKey: "k1" })).resolves.toMatchObject({
      found: true,
      resource: { externalName: native.leaseId },
    });
    expect(api.recoverCalls).toBe(1);
    expect(api.allocateCalls).toBe(0);
  });

  it("cursor recovery of a non-active allocation requires no cost IO", async () => {
    const native: ProvisionOutput = {
      provider: "akash",
      leaseId: "7902",
      state: "closed",
      endpoints: [],
    };
    const { actuator, api, ledger, cost, log } = build({ recovered: native });
    await ledger.claim({
      cogniKey: "k1",
      workload: "operator",
      environment: "candidate-a",
      identity: IDENTITY,
    });
    await ledger.prepare({ cogniKey: "k1", allocationCursor: "7900" });
    cost.failBind = true;
    cost.failEvidence = true;
    cost.failObserve = true;
    await expect(actuator.observe({ cogniKey: "k1" })).resolves.toMatchObject({
      found: true,
      recovered: true,
      resource: { externalName: "7902", state: "closed", endpoints: [] },
    });
    expect(ledger.rows.get("k1")).toMatchObject({
      identity: IDENTITY,
      externalName: "7902",
    });
    expect(api.allocateCalls).toBe(0);
    expect(cost.binds).toEqual([]);
    expect(cost.observations).toEqual([]);
    // Fail flags would emit this marker on any accounting invocation, before they throw.
    expect(
      log.lines.some((line) => line.marker === "compute_cost_unavailable")
    ).toBe(false);
  });

  it("cursor discovery cannot bypass failure to persist allocation ownership", async () => {
    const { actuator, api, ledger, cost } = build({
      recovered: {
        provider: "akash",
        leaseId: "7903",
        state: "active",
        endpoints: [],
      },
    });
    await ledger.claim({
      cogniKey: "k1",
      workload: "operator",
      environment: "candidate-a",
      identity: IDENTITY,
    });
    await ledger.prepare({ cogniKey: "k1", allocationCursor: "7900" });
    ledger.recordAllocation = async () => {
      throw new Error("allocation ledger unavailable");
    };
    await expect(actuator.observe({ cogniKey: "k1" })).rejects.toThrow(
      "allocation ledger unavailable"
    );
    expect(ledger.rows.get("k1")?.externalName).toBeUndefined();
    expect(cost.binds).toEqual([]);
    expect(api.allocateCalls).toBe(0);
  });

  it("binds and observes the paid handle against the allocation receipt", async () => {
    const { actuator, cost } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    expect(cost.binds).toContainEqual({
      allocationReceiptId: "receipt-k1",
      providerConsumerAccountId: "akash1consumer",
      resourceId: "7001",
    });
    expect(cost.observations).toContainEqual({
      allocationReceiptId: "receipt-k1",
      resourceId: "7001",
    });
  });

  it("holds acceptance on a cost failure and repairs by replay without re-spending", async () => {
    const { actuator, api, ledger, cost, log } = build();
    cost.failureMessage = "secret-like-provider-body";
    cost.failBind = true;
    await expect(
      actuator.create({
        cogniKey: "k1",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: SPEC,
      })
    ).rejects.toMatchObject({ code: "ledger_unavailable" });
    expect(api.allocateCalls).toBe(1);
    expect(api.releaseCalls).toEqual([]);
    expect(ledger.rows.get("k1")).toMatchObject({
      state: "allocated",
      externalName: "7001",
    });

    cost.failBind = false;
    await expect(
      actuator.create({
        cogniKey: "k1",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: SPEC,
      })
    ).resolves.toMatchObject({ externalName: "7001", replayed: true });
    expect(api.allocateCalls).toBe(1);
    expect(log.lines.map((line) => line.marker)).toContain(
      "compute_cost_unavailable"
    );
    expect(JSON.stringify(log.lines)).not.toContain(
      "secret-like-provider-body"
    );
  });
});

describe("AkashTxActuator release migration (task.5135)", () => {
  it("MINTS THE LEASE while the digest migration is still running", async () => {
    // THE regression this task exists to prevent, and the exact inverse of the pre-task.5135
    // assertion ("never mints a paid lease while the digest migration is still running").
    // toks5 is what the old behaviour looked like in production: a valid XR, a valid digest,
    // a migration that never ran, an actuator that was never called, and a node that existed
    // in no environment at all.
    const { actuator, api, ledger, migration } = build();
    migration.outcome = "running";

    const result = await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });

    expect(result.externalName).toBe("7001");
    expect(api.allocateCalls).toBe(1);
    expect(ledger.rows.get("k1")?.state).toBe("allocated");
  });

  it("MINTS THE LEASE when the migration outright failed", async () => {
    const { actuator, api, migration } = build();
    migration.outcome = "failed";

    await expect(
      actuator.create({
        cogniKey: "k1",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: SPEC,
      })
    ).resolves.toMatchObject({ externalName: "7001" });
    expect(api.allocateCalls).toBe(1);
  });

  it("MINTS THE LEASE with no migration runner wired at all", async () => {
    // Previously `migration_unavailable` on EVERY paid create. An actuator that cannot reach
    // Kubernetes is not a reason to leave a node non-existent.
    const ledger = new FakeLedger();
    const api = new FakeConsole();
    const actuator = new AkashTxActuator({
      console: api,
      ledger,
      log: recordingLogger(),
      ...costDeps(),
    });

    await expect(
      actuator.create({
        cogniKey: "k1",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: SPEC,
      })
    ).resolves.toMatchObject({ externalName: "7001" });
    expect(api.allocateCalls).toBe(1);
  });

  it("does not touch the migration runner on a paid create at all", async () => {
    // Stronger than "does not refuse": the paid path must not even ASK. That is what makes the
    // database credential unnecessary on this seam.
    const { actuator, migration } = build();

    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });

    expect(migration.calls).toHaveLength(0);
  });

  it("does not touch the migration runner on an SDL update either", async () => {
    const { actuator, ledger, migration } = build();
    seedAllocated(ledger);

    await actuator.update({
      cogniKey: "k1",
      externalName: "7001",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });

    expect(migration.calls).toHaveLength(0);
  });

  it("runs the step on OBSERVE and REPORTS the phase", async () => {
    const { actuator, migration } = build();
    migration.outcome = "running";

    const observation = await actuator.observe({
      cogniKey: "k1",
      workload: "toks9",
      environment: "candidate-a",
      migration: STEP,
    });

    // `found: false` is preserved: that is the signal Crossplane uses to create the lease, and
    // an in-flight migration must never suppress it.
    expect(observation).toMatchObject({
      found: false,
      migration: { phase: "running" },
    });
    expect(migration.calls[0]).toMatchObject({
      nodeSlug: "toks9",
      environment: "candidate-a",
      bundleDigest: STEP.bundleDigest,
      secretName: "toks9-compute-migration-secrets",
    });
  });

  it("carries the phase onto an observation that DID find a lease", async () => {
    const { actuator, ledger, migration } = build();
    seedAllocated(ledger);
    migration.outcome = "failed";

    await expect(
      actuator.observe({
        cogniKey: "k1",
        workload: "toks9",
        environment: "candidate-a",
        migration: STEP,
      })
    ).resolves.toMatchObject({
      found: true,
      migration: { phase: "failed" },
    });
  });

  it("reports nothing when the caller attached no step", async () => {
    const { actuator, migration } = build();

    const observation = await actuator.observe({ cogniKey: "k1" });

    expect(observation.migration).toBeUndefined();
    expect(migration.calls).toHaveLength(0);
  });

  it("refuses to GUESS whose database a step belongs to", async () => {
    // ENVIRONMENT_IS_THE_WORKLOAD'S. A step with no workload/environment is reported
    // `unavailable` rather than run against whatever namespace the actuator happens to be in —
    // migrating the wrong environment's database is worse than not migrating.
    const { actuator, migration, log } = build();

    const observation = await actuator.observe({
      cogniKey: "k1",
      migration: STEP,
    });

    expect(observation.migration).toEqual({ phase: "unavailable" });
    expect(migration.calls).toHaveLength(0);
    expect(log.lines.map((line) => line.marker)).toContain(
      "akash_tx_migration_target_unstated"
    );
  });

  it("never lets a thrown migration error break the observation", async () => {
    const { actuator, migration } = build();
    migration.throws = new Error("kube-apiserver unreachable");

    await expect(
      actuator.observe({
        cogniKey: "k1",
        workload: "toks9",
        environment: "candidate-a",
        migration: STEP,
      })
    ).resolves.toMatchObject({
      found: false,
      migration: { phase: "unavailable" },
    });
  });

  it("allows disposable app teardown regardless of migration failure", async () => {
    const { actuator, api, ledger, migration } = build();
    migration.outcome = "failed";
    seedAllocated(ledger);

    await actuator.delete({ cogniKey: "k1", externalName: "7001" });
    expect(api.releaseCalls).toEqual(["7001"]);
  });
});

describe("AkashTxActuator identity binding (task.5103)", () => {
  it("makes the receipt name the consuming node BEFORE it reads a cursor or spends", async () => {
    // THE outcome task.5103 is about: identity is durable strictly before provider contact,
    // so there is no window in which a paid lease exists that nothing can attribute.
    const order: string[] = [];
    const { actuator, ledger, api, log } = build();
    const claim = ledger.claim.bind(ledger);
    ledger.claim = async (input) => {
      order.push("receipt");
      return claim(input);
    };
    const cursor = api.allocationCursor.bind(api);
    api.allocationCursor = async () => {
      order.push("cursor");
      return cursor();
    };
    const allocate = api.allocateAndLease.bind(api);
    api.allocateAndLease = async (input) => {
      order.push("allocate");
      return allocate(input);
    };

    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });

    expect(order).toEqual(["receipt", "cursor", "allocate"]);
    expect(api.allocateCalls).toBe(1);
    const row = ledger.rows.get("k1");
    expect(row?.identity).toEqual(IDENTITY);
    expect(row?.environment).toBe("candidate-a");
    // bug.5115: the binding is observable, not just persisted.
    expect(log.lines.map((line) => line.marker)).toContain(
      "akash_tx_receipt_bound"
    );
  });

  it("refuses to spend under a key whose receipt binds a different node", async () => {
    const { actuator, api, ledger, log } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    const spent = api.allocateCalls;

    await expect(
      actuator.create({
        cogniKey: "k1",
        environment: "candidate-a",
        identity: OTHER_IDENTITY,
        spec: SPEC,
      })
    ).rejects.toMatchObject({ code: "identity_conflict" });

    // Nothing spent, and the receipt still names the node that actually consumed.
    expect(api.allocateCalls).toBe(spent);
    expect(ledger.rows.get("k1")?.identity.nodeId).toBe(IDENTITY.nodeId);
    const conflict = log.lines.find(
      (line) => line.marker === "akash_tx_identity_conflict"
    );
    expect(conflict?.fields).toMatchObject({
      nodeId: OTHER_IDENTITY.nodeId,
      boundNodeId: IDENTITY.nodeId,
      operation: "create",
    });
  });

  it("refuses an SDL update from another composite before provider IO", async () => {
    const { actuator, api } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    await expect(
      actuator.update({
        cogniKey: "k1",
        externalName: "7001",
        environment: "candidate-a",
        identity: OTHER_COMPOSITE_IDENTITY,
        spec: SPEC,
      })
    ).rejects.toMatchObject({ code: "identity_conflict" });
    expect(api.updateCalls).toBe(0);
  });

  it("re-binds and records cost evidence before an SDL replacement", async () => {
    const { actuator, api, ledger, log, cost } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    const order: string[] = [];
    const bind = ledger.bindIdentity.bind(ledger);
    ledger.bindIdentity = async (input) => {
      order.push("rebind");
      return bind(input);
    };
    const observeEvidence = cost.observeCost.bind(cost);
    cost.observeCost = async (input) => {
      order.push("cost_evidence");
      return observeEvidence(input);
    };
    const observeStore = cost.observe.bind(cost);
    cost.observe = async (input) => {
      order.push("cost_store");
      return observeStore(input);
    };
    const update = api.updateAllocated.bind(api);
    api.updateAllocated = async () => {
      order.push("update");
      return update();
    };

    await actuator.update({
      cogniKey: "k1",
      externalName: "7001",
      environment: "candidate-a",
      identity: { ...IDENTITY, compositeGeneration: 9 },
      spec: {
        ...SPEC,
        services: SPEC.services.map((service) => ({
          ...service,
          image: "ghcr.io/cogni-dao/toks9:sha-def",
        })),
      },
    });

    expect(order).toEqual([
      "rebind",
      "cost_evidence",
      "cost_store",
      "update",
      "cost_evidence",
      "cost_store",
    ]);
    expect(ledger.rows.get("k1")?.identity.compositeGeneration).toBe(9);
    // IDENTITY_IS_WRITE_ONCE — an update advances the revision, never the owner.
    expect(ledger.rows.get("k1")?.identity.nodeId).toBe(IDENTITY.nodeId);
    expect(log.lines.map((line) => line.marker)).toContain(
      "akash_tx_receipt_rebound"
    );
  });

  it.each([
    "evidence",
    "store",
  ] as const)("holds an update before provider IO when pre-update cost %s fails", async (failure) => {
    const { actuator, api, ledger, cost } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });
    const before = ledger.rows.get("k1");
    const spent = { cursor: api.cursorCalls, allocate: api.allocateCalls };
    if (failure === "evidence") cost.failEvidence = true;
    else cost.failObserve = true;

    await expect(
      actuator.update({
        cogniKey: "k1",
        externalName: "7001",
        environment: "candidate-a",
        identity: { ...IDENTITY, compositeGeneration: 9 },
        spec: SPEC,
      })
    ).rejects.toMatchObject({ code: "ledger_unavailable" });

    expect(api.updateCalls).toBe(0);
    expect(api.cursorCalls).toBe(spent.cursor);
    expect(api.allocateCalls).toBe(spent.allocate);
    expect(api.releaseCalls).toEqual([]);
    expect(ledger.rows.size).toBe(1);
    expect(ledger.rows.get("k1")).toMatchObject({
      receiptId: before?.receiptId,
      externalName: before?.externalName,
      state: "allocated",
    });
  });

  it("refuses an update on a paid handle that no receipt attributes", async () => {
    const { actuator, api, log } = build();

    await expect(
      actuator.update({
        cogniKey: "orphan",
        externalName: "7001",
        environment: "candidate-a",
        identity: IDENTITY,
        spec: SPEC,
      })
    ).rejects.toMatchObject({ code: "identity_conflict" });

    expect(api.updateCalls).toBe(0);
    expect(log.lines.map((line) => line.marker)).toContain(
      "akash_tx_receipt_absent"
    );
  });

  it("refuses an update whose receipt belongs to another environment", async () => {
    const { actuator, api } = build();
    await actuator.create({
      cogniKey: "k1",
      environment: "candidate-a",
      identity: IDENTITY,
      spec: SPEC,
    });

    await expect(
      actuator.update({
        cogniKey: "k1",
        externalName: "7001",
        environment: "production",
        identity: IDENTITY,
        spec: SPEC,
      })
    ).rejects.toMatchObject({ code: "identity_conflict" });
    expect(api.updateCalls).toBe(0);
  });
});

/**
 * The release-side migration runner no longer gates anything, but it must still be WIRED: an
 * actuator built without it reports `migration.phase: "unavailable"` forever and no node's
 * schema ever advances. story.5016 shipped a composition root that omitted it and nothing
 * noticed, because no XComputeWorkload had ever existed to be refused.
 *
 * Asserted at the SOURCE level on purpose, mirroring akash-tx-wallet.test.ts. The composition
 * root is a top-level-await process entrypoint — importing it reads projected secret files,
 * opens a Postgres pool and calls the live Akash Console — so there is no runtime handle to
 * inspect. `migration` is also an OPTIONAL dep, so omitting it type-checks cleanly; only a
 * test that reads the wiring can catch this class of regression.
 */
describe("composition root wiring (story.5016)", () => {
  const source = readFileSync(
    path.join(__dirname, "..", "..", "..", "bootstrap", "akash-tx-actuator.ts"),
    "utf8"
  );

  /** The `new AkashTxActuator({ ... })` argument literal, brace-balanced. */
  function actuatorDepsLiteral(): string {
    const start = source.indexOf("new AkashTxActuator({");
    expect(start).toBeGreaterThan(-1);
    let depth = 0;
    for (let i = source.indexOf("{", start); i < source.length; i += 1) {
      if (source[i] === "{") depth += 1;
      else if (source[i] === "}") {
        depth -= 1;
        if (depth === 0) return source.slice(start, i + 1);
      }
    }
    return expect.unreachable("unbalanced AkashTxActuator deps literal");
  }

  it("wires the release-side migration runner — with none, no node's schema ever advances", () => {
    expect(actuatorDepsLiteral()).toMatch(/\bmigration\s*[,:]/);
  });

  it("wires receipt-linked cost evidence and storage as required actuator dependencies", () => {
    const deps = actuatorDepsLiteral();
    expect(deps).toMatch(/\bcostEvidence\s*:/);
    expect(deps).toMatch(/\bcostStore\s*:/);
    expect(deps).toMatch(
      /\bproviderConsumerAccountId\s*:\s*wallet\.expectedAccountId/
    );
    expect(source).toMatch(/new DrizzleComputeCostStore\(getDb\)/);
  });

  it("uses the SAME per-digest Job prover the ComputeWorkload controller uses", () => {
    // Not a second abstraction: the per-digest Job IS the durable proof, and two provers
    // would mean two answers for one bundle digest.
    expect(source).toMatch(/new KubernetesMigrationJobAdapter\(/);
  });
});

/**
 * The backstop for the failure no request-scoped handler can cover: the process that opened the
 * receipt never came back (bug.5192 — Postgres died inside `onAllocated`, so even the
 * settle-on-rollback path could not run). The receipt it left behind holds a WALLET-WIDE slot.
 */
describe("AkashTxActuator.sweepStaleAllocations", () => {
  const STALE = { olderThanMs: 900_000, limit: 20 };

  /** Put a receipt into the ledger in the state a crashed create leaves behind. */
  function wedge(
    ledger: FakeLedger,
    input: { cogniKey: string; heldForMs: number; allocationCursor?: string }
  ) {
    ledger.rows.set(input.cogniKey, {
      receiptId: `receipt-${input.cogniKey}`,
      cogniKey: input.cogniKey,
      identity: IDENTITY,
      workload: "operator",
      environment: "candidate-a",
      state: "preparing",
      ...(input.allocationCursor
        ? { allocationCursor: input.allocationCursor }
        : {}),
    });
    ledger.heldForMs.set(input.cogniKey, input.heldForMs);
  }

  it("settles a stale receipt that never reached a transaction", async () => {
    const { actuator, ledger, api, log } = build();
    // No cursor: RECEIPT_BEFORE_TRANSACTION read backwards proves no POST was ever sent.
    wedge(ledger, { cogniKey: "k1", heldForMs: 3_600_000 });

    const report = await actuator.sweepStaleAllocations(STALE);

    expect(report).toEqual({ scanned: 1, rolledBack: 1, adopted: 0, held: 0 });
    expect(ledger.rows.get("k1")?.state).toBe("failed");
    // No cursor, no reason to ask Console anything.
    expect(api.recoverCalls).toBe(0);
    expect(
      log.lines.some((l) => l.marker === "akash_tx_allocation_stale_detected")
    ).toBe(true);
  });

  it("settles a stale receipt whose deployment is proven not to be billing", async () => {
    const { actuator, ledger, api } = build({ recovered: null });
    wedge(ledger, {
      cogniKey: "k1",
      heldForMs: 3_600_000,
      allocationCursor: "7000",
    });

    const report = await actuator.sweepStaleAllocations(STALE);

    expect(report).toEqual({ scanned: 1, rolledBack: 1, adopted: 0, held: 0 });
    expect(ledger.failCalls).toEqual([
      { cogniKey: "k1", failureCode: "allocation_rolled_back" },
    ]);
    // Console WAS consulted: age makes a row eligible, evidence is what settles it.
    expect(api.recoverCalls).toBe(1);
  });

  it("binds the handle instead of clearing when the lost allocation is LIVE", async () => {
    const { actuator, ledger } = build({
      recovered: {
        provider: "akash",
        leaseId: "7042",
        state: "active",
        endpoints: ["https://7042.example.net"],
      },
    });
    wedge(ledger, {
      cogniKey: "k1",
      heldForMs: 3_600_000,
      allocationCursor: "7000",
    });

    const report = await actuator.sweepStaleAllocations(STALE);

    expect(report).toEqual({ scanned: 1, rolledBack: 0, adopted: 1, held: 0 });
    // CLOSE/VERIFY BEFORE CLEAR: a found lease is adopted, never closed and never cleared.
    expect(ledger.rows.get("k1")).toMatchObject({
      state: "allocated",
      externalName: "7042",
    });
    expect(ledger.failCalls).toEqual([]);
  });

  it("leaves an ambiguous receipt HELD and reports it", async () => {
    const { actuator, ledger, log } = build({ ambiguous: ["7001", "7002"] });
    wedge(ledger, {
      cogniKey: "k1",
      heldForMs: 3_600_000,
      allocationCursor: "7000",
    });

    const report = await actuator.sweepStaleAllocations(STALE);

    expect(report).toEqual({ scanned: 1, rolledBack: 0, adopted: 0, held: 1 });
    expect(ledger.rows.get("k1")?.state).toBe("preparing");
    expect(
      log.lines.some((l) => l.marker === "akash_tx_allocation_stale_held")
    ).toBe(true);
  });

  it("leaves a receipt HELD when Console cannot be read at all", async () => {
    const { actuator, ledger } = build({
      recoverError: consoleError("NETWORK_ERROR"),
    });
    wedge(ledger, {
      cogniKey: "k1",
      heldForMs: 3_600_000,
      allocationCursor: "7000",
    });

    const report = await actuator.sweepStaleAllocations(STALE);

    expect(report).toEqual({ scanned: 1, rolledBack: 0, adopted: 0, held: 1 });
    expect(ledger.rows.get("k1")?.state).toBe("preparing");
  });

  it("never touches a receipt younger than the stale window", async () => {
    const { actuator, ledger, api } = build({ recovered: null });
    wedge(ledger, {
      cogniKey: "k1",
      heldForMs: 30_000,
      allocationCursor: "7000",
    });

    const report = await actuator.sweepStaleAllocations(STALE);

    expect(report).toEqual({ scanned: 0, rolledBack: 0, adopted: 0, held: 0 });
    expect(ledger.rows.get("k1")?.state).toBe("preparing");
    expect(api.recoverCalls).toBe(0);
  });

  it("is bounded: one pass never exceeds the requested limit", async () => {
    const { actuator, ledger } = build({ recovered: null });
    for (const key of ["k1", "k2", "k3"]) {
      wedge(ledger, { cogniKey: key, heldForMs: 3_600_000 });
    }

    const report = await actuator.sweepStaleAllocations({
      olderThanMs: 900_000,
      limit: 2,
    });

    expect(report.scanned).toBe(2);
  });

  it("refuses the whole pass when the ledger itself is unreadable", async () => {
    const { actuator, ledger } = build();
    ledger.failReads = true;

    await expect(actuator.sweepStaleAllocations(STALE)).rejects.toMatchObject({
      code: "ledger_unavailable",
    });
  });
});

describe("AkashTxActuator.leaseLogSources", () => {
  const DESCRIPTOR = {
    gseq: 1,
    oseq: 1,
    providerAccount: "akash1provider",
    providerHostUri: "https://provider.example.com:8443",
    services: ["app", "paper-trader"],
    state: "active",
  } as const;

  it("enumerates every allocated lease with coordinates, services and ONE shared token", async () => {
    const { actuator, ledger, api } = build();
    seedAllocated(ledger, "k1", "7001");
    seedAllocated(ledger, "k2", "7002");
    api.logDescriptors.set("7001", { ...DESCRIPTOR });
    api.logDescriptors.set("7002", { ...DESCRIPTOR, services: ["app"] });

    const result = await actuator.leaseLogSources({});

    expect(result.sources).toHaveLength(2);
    expect(result.sources.map((s) => s.dseq).sort()).toEqual(["7001", "7002"]);
    expect(result.sources[0]).toMatchObject({
      workload: "operator",
      environment: "candidate-a",
      providerAccount: "akash1provider",
      providerHostUri: "https://provider.example.com:8443",
    });
    expect(result.token).toBe("jwt-logs-token");
    expect(result.ttlSeconds).toBeGreaterThan(0);
    // One mint covering the deduped provider set — never one mint per lease.
    expect(api.mintedTokenProviders).toEqual([["akash1provider"]]);
  });

  it("skips a lease whose descriptor cannot be resolved and keeps the rest (fail-open)", async () => {
    const { actuator, ledger, api, log } = build();
    seedAllocated(ledger, "k1", "7001");
    seedAllocated(ledger, "k2", "7002");
    api.logDescriptors.set("7002", { ...DESCRIPTOR });
    // 7001 has no descriptor: the fake console throws for it.

    const result = await actuator.leaseLogSources({});

    expect(result.sources.map((s) => s.dseq)).toEqual(["7002"]);
    expect(
      log.lines.some((l) => l.marker === "akash_tx_lease_log_source_skipped")
    ).toBe(true);
  });

  it("enumerates a still-`preparing` lease that already bound a handle (boot window, bug.5264)", async () => {
    const { actuator, ledger, api } = build();
    seedPreparing(ledger, "k1", "7001");
    api.logDescriptors.set("7001", { ...DESCRIPTOR });

    const result = await actuator.leaseLogSources({});

    // Before bug.5264 this was 0: listAllocated hid `preparing`, so the booting lease's logs
    // were lost when its BootDeadline closed the lease.
    expect(result.sources.map((s) => s.dseq)).toEqual(["7001"]);
  });

  it("logs a live receipt that has no handle rather than silently skipping it (bug.5264)", async () => {
    const { actuator, ledger, api, log } = build();
    seedPreparing(ledger, "k1"); // preparing, no external handle yet
    seedAllocated(ledger, "k2", "7002");
    api.logDescriptors.set("7002", { ...DESCRIPTOR });

    const result = await actuator.leaseLogSources({});

    expect(result.sources.map((s) => s.dseq)).toEqual(["7002"]);
    expect(
      log.lines.some((l) => l.marker === "akash_tx_lease_log_source_no_handle")
    ).toBe(true);
  });

  it("never returns a closed lease as a source, and names it once (task.5420)", async () => {
    const { actuator, ledger, api, log } = build();
    seedAllocated(ledger, "k-dead", "7001"); // a refused create or closed lease kept its dseq
    seedAllocated(ledger, "k-live", "7002");
    api.logDescriptors.set("7001", { ...DESCRIPTOR, state: "closed" });
    api.logDescriptors.set("7002", { ...DESCRIPTOR });

    const first = await actuator.leaseLogSources({});
    const second = await actuator.leaseLogSources({});

    expect(first.sources.map((s) => s.dseq)).toEqual(["7002"]);
    expect(second.sources.map((s) => s.dseq)).toEqual(["7002"]);
    const closed = log.lines.filter(
      (l) => l.marker === "akash_tx_lease_log_source_closed"
    );
    // Once per process, not once per pump poll.
    expect(closed).toHaveLength(1);
    expect(closed[0]?.level).toBe("info");
  });

  it("reads receipts wide and newest-first, capping SOURCES (not receipts) at 64 (task.5420)", async () => {
    const { actuator, ledger, api } = build();
    // 20 dead rows that are older than every live lease, then 70 live leases.
    for (let i = 0; i < 20; i += 1) {
      seedAllocated(ledger, `k-dead-${i}`, `${8000 + i}`);
      api.logDescriptors.set(`${8000 + i}`, { ...DESCRIPTOR, state: "closed" });
    }
    for (let i = 0; i < 70; i += 1) {
      seedAllocated(ledger, `k-live-${i}`, `${9000 + i}`);
      api.logDescriptors.set(`${9000 + i}`, { ...DESCRIPTOR });
    }

    const result = await actuator.leaseLogSources({});

    // Before: listActive(limit 32) oldest-first returned 20 dead rows + 12 live, so most
    // live leases were never tailed. After: the read is wide and the cap is on sources.
    expect(ledger.listActiveLimits).toEqual([500]);
    expect(result.sources).toHaveLength(64);
    // Newest first: the newest live lease is a source, the 6 oldest live leases fall past the cap.
    expect(result.sources[0]?.dseq).toBe("9069");
    expect(result.sources.some((s) => s.dseq === "9005")).toBe(false);
    expect(result.sources.every((s) => Number(s.dseq) >= 9000)).toBe(true);

    // A caller's smaller limit still bounds the sources.
    expect((await actuator.leaseLogSources({ limit: 3 })).sources).toHaveLength(
      3
    );
  });

  it("returns an empty snapshot without minting when nothing is active", async () => {
    const { actuator, api } = build();
    const result = await actuator.leaseLogSources({});
    expect(result).toEqual({ sources: [], token: "", ttlSeconds: 0 });
    expect(api.mintedTokenProviders).toEqual([]);
  });

  it("refuses the whole call when the token cannot be minted", async () => {
    const { actuator, ledger, api } = build();
    seedAllocated(ledger, "k1", "7001");
    api.logDescriptors.set("7001", { ...DESCRIPTOR });
    api.mintTokenError = new Error("console down");

    await expect(actuator.leaseLogSources({})).rejects.toMatchObject({
      name: "AkashTxError",
    });
  });

  it("refuses when the ledger is unreadable", async () => {
    const { actuator, ledger } = build();
    ledger.failReads = true;
    await expect(actuator.leaseLogSources({})).rejects.toMatchObject({
      code: "ledger_unavailable",
    });
  });
});

describe("mapConsoleFailure — a 4xx is a decision, not an unknown (bug.5247)", () => {
  // poly's candidate-a XCW looped `POST /v1/akash/update` -> Console 422 -> outcome_unknown ->
  // retry, ~1.5x/min for five days, emitting a cost observation each pass and flooding the XR
  // watch stream until Crossplane opened the circuit. Console refused BEFORE broadcasting, so
  // the outcome was never unknown.
  it.each([
    400, 403, 409, 422,
  ])("maps a mutating HTTP %i to the terminal provider_rejected", (status) => {
    const mapped = mapConsoleFailure(consoleError("HTTP_ERROR", status), {
      mutating: true,
    });
    expect(mapped.code).toBe("provider_rejected");
  });

  it.each([
    408, 429,
  ])("keeps HTTP %i as outcome_unknown — it reached Console and may still land", (status) => {
    const mapped = mapConsoleFailure(consoleError("HTTP_ERROR", status), {
      mutating: true,
    });
    expect(mapped.code).toBe("outcome_unknown");
  });

  it("leaves a mutating 5xx as outcome_unknown", () => {
    expect(
      mapConsoleFailure(consoleError("HTTP_ERROR", 503), { mutating: true })
        .code
    ).toBe("outcome_unknown");
  });

  it("still maps 404 to not_found, ahead of the 4xx rule", () => {
    expect(
      mapConsoleFailure(consoleError("HTTP_ERROR", 404), { mutating: true })
        .code
    ).toBe("not_found");
  });

  it("carries the adapter message through, so the Console detail reaches the log", () => {
    const error = consoleError("HTTP_ERROR", 422);
    error.message =
      "Console request failed with HTTP 422 (keys=code,message code=INVALID_SDL)";
    expect(mapConsoleFailure(error, { mutating: true }).message).toContain(
      "code=INVALID_SDL"
    );
  });
});

/**
 * task.5153 — ledger-derived provider exclusions + actuator-owned strike recording.
 * The load-bearing property: exclusions survive across SEPARATE actuator instances,
 * because Crossplane re-invokes create per recovery ordinal in fresh calls and the
 * previous implementation's in-memory `new Set()` was empty on every one of them —
 * which re-picked the same dead provider for the entire bounded-recovery budget.
 */
describe("AkashTxActuator provider strikes (task.5153)", () => {
  class FakeOutcomes {
    readonly records: {
      computeProvider: string;
      providerAccount: string;
      outcome: "boot_ok" | "slo_timeout";
      leaseId?: string;
      workload?: string;
      detail?: string;
    }[] = [];
    failWrites = false;
    async record(rec: (typeof this.records)[number]): Promise<void> {
      if (this.failWrites) throw new Error("outcomes store down");
      this.records.push(rec);
    }
  }

  class CapturingConsole extends FakeConsole {
    lastExcluded: ReadonlySet<string> | undefined;
    override async allocateAndLease(input: {
      spec: ProvisionSpec;
      onAllocated?: (leaseId: string) => Promise<void>;
      excludedProviders?: ReadonlySet<string>;
    }): Promise<{ leaseId: string; providerAccount: string }> {
      this.lastExcluded = input.excludedProviders;
      return super.allocateAndLease(input);
    }
  }

  const BASE_KEY = "xcw:cogni-preview:node-9:4";

  function strikeBuild(outcomes: FakeOutcomes, ledger = new FakeLedger()) {
    const api = new CapturingConsole();
    const log = recordingLogger();
    const costs = costDeps();
    const actuator = new AkashTxActuator({
      console: api,
      ledger,
      log,
      costEvidence: costs.costEvidence,
      costStore: costs.costStore,
      providerConsumerAccountId: costs.providerConsumerAccountId,
      outcomes,
    });
    return { actuator, ledger, api, log };
  }

  it("derives exclusions from receipts across separate actuator instances and strikes the prior provider", async () => {
    const outcomes = new FakeOutcomes();
    const ledger = new FakeLedger();

    // Attempt 0: a fresh instance creates the base-key lease on akash1provider.
    const first = strikeBuild(outcomes, ledger);
    await first.actuator.create({
      cogniKey: BASE_KEY,
      environment: "preview",
      identity: IDENTITY,
      spec: SPEC,
    });
    expect(first.api.lastExcluded).toBeUndefined();
    expect(outcomes.records).toHaveLength(0);

    // Recovery ordinal 1 arrives on a BRAND-NEW instance (fresh process, empty memory):
    // the tried set must come from the ledger, and reaching :recover:1 IS the proof that
    // attempt 0's provider failed — the strike names its lease.
    const second = strikeBuild(outcomes, ledger);
    await second.actuator.create({
      cogniKey: `${BASE_KEY}:recover:1`,
      environment: "preview",
      identity: IDENTITY,
      spec: SPEC,
    });
    expect([...(second.api.lastExcluded ?? [])]).toEqual(["akash1provider"]);
    expect(outcomes.records).toEqual([
      expect.objectContaining({
        computeProvider: "akash",
        providerAccount: "akash1provider",
        outcome: "slo_timeout",
        leaseId: "7001",
        workload: SPEC.name,
      }),
    ]);
    expect(
      second.log.lines.some(
        (l) => l.marker === "akash_tx_provider_strike_recorded"
      )
    ).toBe(true);
  });

  it("a strike-write failure degrades loudly and never blocks the paid recovery attempt", async () => {
    const outcomes = new FakeOutcomes();
    const ledger = new FakeLedger();
    const first = strikeBuild(outcomes, ledger);
    await first.actuator.create({
      cogniKey: BASE_KEY,
      environment: "preview",
      identity: IDENTITY,
      spec: SPEC,
    });

    outcomes.failWrites = true;
    const second = strikeBuild(outcomes, ledger);
    const result = await second.actuator.create({
      cogniKey: `${BASE_KEY}:recover:1`,
      environment: "preview",
      identity: IDENTITY,
      spec: SPEC,
    });
    expect(result.externalName).toBe("7001");
    expect([...(second.api.lastExcluded ?? [])]).toEqual(["akash1provider"]);
    expect(
      second.log.lines.some(
        (l) => l.marker === "akash_tx_provider_strike_write_failed"
      )
    ).toBe(true);
  });

  it("caller excludeProviders (task.5400) reach the screening tried set; absent passes none", async () => {
    const blue = "akash1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";
    const outcomes = new FakeOutcomes();
    const first = strikeBuild(outcomes);
    await first.actuator.create({
      cogniKey: `${BASE_KEY}x`,
      environment: "preview",
      identity: IDENTITY,
      spec: SPEC,
    });
    expect(first.api.lastExcluded).toBeUndefined(); // absent = old behaviour

    const second = strikeBuild(outcomes);
    await second.actuator.create({
      cogniKey: `${BASE_KEY}y`,
      environment: "preview",
      identity: IDENTITY,
      spec: SPEC,
      excludeProviders: [blue],
    });
    expect([...(second.api.lastExcluded ?? [])]).toEqual([blue]);
    expect(
      second.log.lines.some(
        (l) => l.marker === "akash_tx_caller_provider_exclusions"
      )
    ).toBe(true);
  });

  it("caller excludeProviders are UNIONED with the ledger-derived tried set, never replacing it", async () => {
    const blue = "akash1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";
    const outcomes = new FakeOutcomes();
    const ledger = new FakeLedger();
    const first = strikeBuild(outcomes, ledger);
    await first.actuator.create({
      cogniKey: BASE_KEY,
      environment: "preview",
      identity: IDENTITY,
      spec: SPEC,
    });
    const second = strikeBuild(outcomes, ledger);
    await second.actuator.create({
      cogniKey: `${BASE_KEY}:recover:1`,
      environment: "preview",
      identity: IDENTITY,
      spec: SPEC,
      excludeProviders: [blue],
    });
    expect([...(second.api.lastExcluded ?? [])].sort()).toEqual(
      ["akash1provider", blue].sort()
    );
  });

  it("records boot_ok once per lease on a positive serving proof", async () => {
    const outcomes = new FakeOutcomes();
    const ledger = new FakeLedger();
    const api = new FakeConsole();
    const costs = costDeps();
    const actuator = new AkashTxActuator({
      console: api,
      ledger,
      log: recordingLogger(),
      costEvidence: costs.costEvidence,
      costStore: costs.costStore,
      providerConsumerAccountId: costs.providerConsumerAccountId,
      probe: async () => true,
      outcomes,
    });
    await actuator.create({
      cogniKey: BASE_KEY,
      environment: "preview",
      identity: IDENTITY,
      spec: SPEC,
    });
    await actuator.observe({
      cogniKey: BASE_KEY,
      externalName: "7001",
      expectedSourceSha: "abc123",
    });
    await actuator.observe({
      cogniKey: BASE_KEY,
      externalName: "7001",
      expectedSourceSha: "abc123",
    });
    const bootOks = outcomes.records.filter((r) => r.outcome === "boot_ok");
    expect(bootOks).toEqual([
      expect.objectContaining({
        providerAccount: "akash1provider",
        leaseId: "7001",
      }),
    ]);
  });
});

describe("AkashTxActuator caller allowProviders (task.5405)", () => {
  const A = "akash1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const B = "akash1bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const KEY = "xcw:cogni-preview:node-9:7";

  class PinConsole extends FakeConsole {
    lastAllowed: ReadonlySet<string> | undefined;
    constructor(private readonly configured: readonly string[] | undefined) {
      super();
    }
    override async allocateAndLease(input: {
      spec: ProvisionSpec;
      onAllocated?: (leaseId: string) => Promise<void>;
      allowedProviders?: ReadonlySet<string>;
    }): Promise<{ leaseId: string; providerAccount: string }> {
      this.lastAllowed = input.allowedProviders;
      return super.allocateAndLease(input);
    }
    /** Stands in for the real client's intersection (covered in akash-provider-screen.test.ts). */
    providerPinRefusal(allow: ReadonlySet<string>): string | undefined {
      if (!this.configured || this.configured.length === 0) return undefined;
      return [...allow].some((p) => this.configured?.includes(p))
        ? undefined
        : "allowProviders and the configured allowlist share no provider";
    }
  }

  function build(configured: readonly string[] | undefined) {
    const api = new PinConsole(configured);
    const ledger = new FakeLedger();
    const costs = costDeps();
    const actuator = new AkashTxActuator({
      console: api,
      ledger,
      log: recordingLogger(),
      costEvidence: costs.costEvidence,
      costStore: costs.costStore,
      providerConsumerAccountId: costs.providerConsumerAccountId,
    });
    return { api, ledger, actuator };
  }

  it("absent: the console receives no allowedProviders (byte-identical to before)", async () => {
    const { api, actuator } = build([A]);
    await actuator.create({
      cogniKey: KEY,
      environment: "preview",
      identity: IDENTITY,
      spec: SPEC,
    });
    expect(api.lastAllowed).toBeUndefined();
  });

  it("present and satisfiable: the console receives the caller set (it intersects with its own pin)", async () => {
    const { api, actuator } = build([A, B]);
    await actuator.create({
      cogniKey: KEY,
      environment: "preview",
      identity: IDENTITY,
      spec: SPEC,
      allowProviders: [A],
    });
    expect([...(api.lastAllowed ?? [])]).toEqual([A]);
  });

  it("an empty intersection is refused BEFORE the wallet slot is claimed or anything is paid", async () => {
    const { api, ledger, actuator } = build([B]);
    await expect(
      actuator.create({
        cogniKey: KEY,
        environment: "preview",
        identity: IDENTITY,
        spec: SPEC,
        allowProviders: [A],
      })
    ).rejects.toMatchObject({
      code: "provider_rejected",
      message: expect.stringContaining("share no provider"),
    });
    expect(api.allocateCalls).toBe(0);
    expect(api.cursorCalls).toBe(0);
    expect(ledger.rows.size).toBe(0);
  });
});

describe("AkashTxActuator release-migration receipt identity", () => {
  /** The actuator as the akash-tx composition root wires it: with a receipt store. */
  function buildWithReports() {
    const ledger = new FakeLedger();
    const migration = new FakeMigration();
    migration.receiptStdout = RECEIPT_STDOUT;
    const reports = new FakeReports();
    const log = recordingLogger();
    const costs = costDeps();
    const actuator = new AkashTxActuator({
      console: new FakeConsole(),
      ledger,
      log,
      migration,
      migrationReports: reports,
      costEvidence: costs.costEvidence,
      costStore: costs.costStore,
      providerConsumerAccountId: costs.providerConsumerAccountId,
    });
    return { actuator, ledger, migration, reports, log };
  }

  it("keys the cell on the node id its OWN allocation receipt binds, not on the slug", async () => {
    // The proven cause of the lost receipts: the write key used to be re-derived from the
    // workload slug via the `nodes` registry, which is FORCE row-level security and therefore
    // invisible to this session-less process — every receipt was discarded as
    // `node_not_registered` while 32 of 32 declared migrations were applied. The key now comes
    // from the durable allocation receipt, whose node_id arrived explicitly on the PAID wire and
    // is NOT NULL and write-once. `workload` here is deliberately a DIFFERENT string from the
    // receipt's own, so a slug-derived key could not pass this test.
    const { actuator, ledger, reports } = buildWithReports();
    seedAllocated(ledger);

    await expect(
      actuator.observe({
        cogniKey: "k1",
        workload: "toks9",
        environment: "candidate-a",
        migration: STEP,
      })
    ).resolves.toMatchObject({ migration: { phase: "succeeded" } });

    expect(reports.recorded).toEqual([
      {
        nodeId: IDENTITY.nodeId,
        environment: "candidate-a",
        declared: ["0000_init"],
        applied: [{ tag: "0000_init", hash: "abc", appliedAtMs: 1 }],
        bundleDigest: STEP.bundleDigest,
        reporter: "migration-job",
      },
    ]);
  });

  it("still migrates — and still reports the phase — when no receipt binds the key yet", async () => {
    // A workload's first observe precedes its first create by construction, so there is nothing
    // to resolve an identity from. NEVER_REFUSES holds: the phase is unchanged and only the
    // metadata waits for the tick after the lease exists.
    const { actuator, reports, log } = buildWithReports();

    await expect(
      actuator.observe({
        cogniKey: "k1",
        workload: "toks9",
        environment: "candidate-a",
        migration: STEP,
      })
    ).resolves.toMatchObject({
      found: false,
      migration: { phase: "succeeded" },
    });

    expect(reports.recorded).toEqual([]);
    expect(log.lines.map((line) => line.marker)).toContain(
      "akash_tx_migration_receipt_unbound"
    );
  });
});

/**
 * bug.5416: the drift gate FIRED on candidate-a (`akash_tx_migration_drift_missing`, poly) and
 * whether it GATED anything was unreadable from telemetry — the composite decides from the
 * observe RESPONSE, and the response was never logged. These pin the verdict line.
 */
describe("AkashTxActuator observe migration verdict", () => {
  /** A receipt with drift on BOTH axes: one declared tag absent, one ledger row unrecognised. */
  const DECLARED_BUT_MISSING = "0071_gigantic_sister_grimm";
  const DATABASE_ONLY_ROW = "0070_row_the_image_never_declared";
  const DRIFTED_RECEIPT_STDOUT = `COGNI_MIGRATION_RECEIPT_V1 ${JSON.stringify({
    node: "toks9",
    declared: ["0000_init", DECLARED_BUT_MISSING],
    applied: [
      { tag: "0000_init", hash: "abc", appliedAtMs: 1 },
      { tag: DATABASE_ONLY_ROW, hash: "def", appliedAtMs: 2 },
    ],
  })}`;

  function buildWithReports(receiptStdout: string) {
    const ledger = new FakeLedger();
    const migration = new FakeMigration();
    migration.receiptStdout = receiptStdout;
    const log = recordingLogger();
    const costs = costDeps();
    const actuator = new AkashTxActuator({
      console: new FakeConsole(),
      ledger,
      log,
      migration,
      migrationReports: new FakeReports(),
      costEvidence: costs.costEvidence,
      costStore: costs.costStore,
      providerConsumerAccountId: costs.providerConsumerAccountId,
    });
    return { actuator, ledger, migration, log };
  }

  function verdicts(log: ReturnType<typeof recordingLogger>) {
    return log.lines.filter(
      (line) => line.marker === "akash_tx_observe_migration_verdict"
    );
  }

  it("states the phase the response carries, exactly once per observe", async () => {
    const { actuator, ledger, log } = buildWithReports(RECEIPT_STDOUT);
    seedAllocated(ledger);

    const observation = await actuator.observe({
      cogniKey: "k1",
      workload: "toks9",
      environment: "candidate-a",
      migration: STEP,
    });

    expect(observation.migration).toEqual({ phase: "succeeded" });
    expect(verdicts(log)).toEqual([
      {
        level: "info",
        marker: "akash_tx_observe_migration_verdict",
        fields: {
          cogniKey: "k1",
          workload: "toks9",
          environment: "candidate-a",
          bundleDigest: STEP.bundleDigest,
          requested: true,
          phase: "succeeded",
        },
      },
    ]);
  });

  it("states a FAILED verdict at error level when the drift gate fails the step", async () => {
    // The gate's input, readable on its own without re-deriving it from
    // `akash_tx_migration_succeeded` + `akash_tx_migration_drift_missing`. `phase: "failed"` is
    // the one value `composition.yaml` turns into status.failure.reason: MigrationFailed.
    const { actuator, ledger, log } = buildWithReports(DRIFTED_RECEIPT_STDOUT);
    seedAllocated(ledger);

    const observation = await actuator.observe({
      cogniKey: "k1",
      workload: "toks9",
      environment: "candidate-a",
      migration: STEP,
    });

    expect(observation.migration).toEqual({ phase: "failed" });
    expect(verdicts(log)).toEqual([
      expect.objectContaining({
        level: "error",
        fields: expect.objectContaining({ requested: true, phase: "failed" }),
      }),
    ]);
  });

  it("never names a migration tag — least of all one read out of the database", async () => {
    // PROVENANCE (bug.5415, preserved): declared/missing tags are IMAGE content and may be
    // named on the drift verdict; `unexpected` tags are DATABASE ROW content and are counted,
    // never named. This line is an ENUM plus the caller's own identifiers, so it carries
    // NEITHER — and the database-sourced tag must not appear anywhere in it.
    const { actuator, ledger, log } = buildWithReports(DRIFTED_RECEIPT_STDOUT);
    seedAllocated(ledger);

    await actuator.observe({
      cogniKey: "k1",
      workload: "toks9",
      environment: "candidate-a",
      migration: STEP,
    });

    const serialized = JSON.stringify(verdicts(log));
    expect(serialized).not.toContain(DATABASE_ONLY_ROW);
    expect(serialized).not.toContain(DECLARED_BUT_MISSING);
    expect(serialized).not.toContain("0000_init");
    // And the provenance rule itself still holds on the line that DOES name tags.
    const driftLine = log.lines.find(
      (line) => line.marker === "akash_tx_migration_drift_missing"
    );
    expect(driftLine?.fields.missing).toEqual([DECLARED_BUT_MISSING]);
    expect(JSON.stringify(driftLine)).not.toContain(DATABASE_ONLY_ROW);
  });

  it("says the gate was NOT CONSULTED when the composite attached no step", async () => {
    // A composite that stops attaching the step makes the gate silently inert. `requested:
    // false` with no `phase` keeps that distinguishable from a gate that passed — the absence
    // of a marker cannot be told apart from an operator that is not deployed.
    const { actuator, ledger, log } = buildWithReports(RECEIPT_STDOUT);
    seedAllocated(ledger);

    const observation = await actuator.observe({ cogniKey: "k1" });

    expect(observation.migration).toBeUndefined();
    expect(verdicts(log)).toEqual([
      {
        level: "info",
        marker: "akash_tx_observe_migration_verdict",
        fields: { cogniKey: "k1", requested: false },
      },
    ]);
  });

  it("states `unavailable` at warn level when the step's target was unstated", async () => {
    const { actuator, ledger, log } = buildWithReports(RECEIPT_STDOUT);
    seedAllocated(ledger);

    const observation = await actuator.observe({
      cogniKey: "k1",
      migration: STEP,
    });

    expect(observation.migration).toEqual({ phase: "unavailable" });
    expect(verdicts(log)).toEqual([
      {
        level: "warn",
        marker: "akash_tx_observe_migration_verdict",
        fields: {
          cogniKey: "k1",
          bundleDigest: STEP.bundleDigest,
          requested: true,
          phase: "unavailable",
        },
      },
    ]);
  });
});

/**
 * bug.5416, second half. `akash_tx_observe_migration_verdict` proves what the RESPONSE carried;
 * it cannot prove the composite acted, because `composition.yaml` ranks a terminal refusal and
 * `BootDeadlineExceeded` above `$migrationFailed`. These pin the composite's own verdict line —
 * the only telemetry a Composition can produce, since Kubernetes records no Event for a status
 * transition and `function-go-templating` has no result meta-kind.
 */
describe("AkashTxActuator observe composite verdict", () => {
  function verdicts(log: ReturnType<typeof recordingLogger>) {
    return log.lines.filter(
      (line) => line.marker === "akash_tx_observe_composite_verdict"
    );
  }

  it("states the composite's phase and reason at error level when it FAILED", async () => {
    const { actuator, log } = build();

    await actuator.observe({
      cogniKey: "k1",
      workload: "poly",
      environment: "candidate-a",
      composite: { phase: "Failed", failureReason: "MigrationFailed" },
    });

    expect(verdicts(log)).toEqual([
      {
        level: "error",
        marker: "akash_tx_observe_composite_verdict",
        fields: {
          cogniKey: "k1",
          workload: "poly",
          environment: "candidate-a",
          reported: true,
          compositePhase: "Failed",
          compositeFailureReason: "MigrationFailed",
        },
      },
    ]);
  });

  it("distinguishes the branch that WON from the migration verdict on the same tick", async () => {
    // The whole point: a response carrying `failed` and a composite reporting
    // `BootDeadlineExceeded` are one tick. Two markers, two facts, no re-derivation.
    const { actuator, log } = build();

    await actuator.observe({
      cogniKey: "k1",
      composite: { phase: "Failed", failureReason: "BootDeadlineExceeded" },
    });

    expect(verdicts(log)[0]?.fields).toMatchObject({
      compositeFailureReason: "BootDeadlineExceeded",
    });
  });

  it("states the cleared-failure sentinel rather than omitting it", async () => {
    // `status.failure.reason` is written UNCONDITIONALLY by the composition (bug.5287); "None"
    // is cleared, and a reader must see it to tell a healthy composite from a silent one.
    const { actuator, log } = build();

    await actuator.observe({
      cogniKey: "k1",
      composite: { phase: "Ready", failureReason: "None" },
    });

    expect(verdicts(log)).toEqual([
      {
        level: "info",
        marker: "akash_tx_observe_composite_verdict",
        fields: {
          cogniKey: "k1",
          reported: true,
          compositePhase: "Ready",
          compositeFailureReason: "None",
        },
      },
    ]);
  });

  it("says the composite REPORTED NOTHING when the composition does not send it", async () => {
    // The reader ships before the sender. Absence of a marker cannot be told apart from an
    // operator that is not deployed, so the not-sent case gets its own line.
    const { actuator, log } = build();

    await actuator.observe({ cogniKey: "k1" });

    expect(verdicts(log)).toEqual([
      {
        level: "info",
        marker: "akash_tx_observe_composite_verdict",
        fields: { cogniKey: "k1", reported: false },
      },
    ]);
  });

  it("carries no failure MESSAGE — the bounded reason token is the whole payload", async () => {
    const { actuator, log } = build();

    await actuator.observe({
      cogniKey: "k1",
      composite: { phase: "Failed", failureReason: "RecoveryLimitExceeded" },
    });

    const fields = verdicts(log)[0]?.fields ?? {};
    expect(Object.keys(fields).sort()).toEqual([
      "cogniKey",
      "compositeFailureReason",
      "compositePhase",
      "reported",
    ]);
  });
});
