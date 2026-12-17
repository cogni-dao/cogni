// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import type { AkashTxAllocationRecord } from "@/ports";
import {
  composeDatabaseCellDsn,
  DatabaseCellAppliedCustodySchema,
} from "@/shared/secrets/database-cell-binding.data";
import {
  DatabaseCellAppliedRegistrationFactsSchema,
  roleBoundsForBudgetProfile,
} from "@/shared/secrets/database-cell-placement.data";
import type { DatabaseCellAppliedCustody } from "@/types/database-cell";
import {
  canonicalEvidenceJson,
  evidenceSha256,
} from "./database-cell-applied-artifacts";
import { observeAppliedCellManaged } from "./database-cell-applied-managed.adapter";
import { ReadOnlyAppliedDatabaseCellObserver } from "./database-cell-applied-observer.adapter";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const nodeId = "11111111-1111-4111-8111-111111111111";
const provider = `akash1${"a".repeat(38)}`;
const primaryImage = `sha256:${"1".repeat(64)}`;
const appImage = `sha256:${"2".repeat(64)}`;
const version = Buffer.alloc(32, 3).toString("base64");

function fixture() {
  const custody = DatabaseCellAppliedCustodySchema.parse({
    version: 1,
    nodeId,
    nodeSlug: "echo",
    environment: "production",
    manualProvenance: {
      kind: "manual-observed",
      postgresImageDigest: primaryImage,
      managedSdlSha256: "4".repeat(64),
      qualificationArtifactSha256: "5".repeat(64),
      qualifiedAt: "2026-10-15T06:00:00Z",
    },
    targetBuildSha: "6".repeat(40),
    canonicalEndpointHost: "echo-db.example.org",
    databaseName: "cogni_echo",
    appRole: "app_echo",
    serviceRole: "service_echo",
    budgetProfile: "dedicated-high-throughput-v1",
    budget: {
      kind: "preserved-role-bounds",
      roles: ["app_echo", "service_echo"].map((name) => ({
        name,
        connectionLimit: name === "app_echo" ? 4 : 8,
        statementTimeoutMs: 2000,
        lockTimeoutMs: 0,
        idleInTransactionTimeoutMs: 30000,
        tempFileLimitMiB: 128,
        workMemMiB: 8,
      })),
    },
    runtimePoolLimits: { replicaCount: 1, app: 3, service: 4, read: 2 },
    tlsCertificate: "-----BEGIN CERTIFICATE-----fixture",
    tls: { kind: "system" },
    app: {
      dsn: "postgresql://app_echo:fixture@echo-db.example.org:15432/cogni_echo?sslmode=verify-full",
      custody: { service: "echo", key: "DATABASE_URL" },
    },
    service: {
      dsn: "postgresql://service_echo:fixture@echo-db.example.org:15432/cogni_echo?sslmode=verify-full",
      custody: { service: "echo", key: "DATABASE_SERVICE_URL" },
    },
    migration: { kind: "app-database-url" },
  });
  const record = (
    cogniKey: string,
    receiptId: string,
    externalName: string,
    lastAppliedSdlHash: string
  ): AkashTxAllocationRecord => ({
    cogniKey,
    receiptId,
    externalName,
    lastAppliedSdlHash,
    providerAccount: provider,
    identity: { nodeId, compositeUid: cogniKey, compositeGeneration: 1 },
    workload: "echo",
    environment: "production",
    state: "allocated",
  });
  const primary = record(
    "primary",
    "22222222-2222-4222-8222-222222222222",
    "1001",
    "4".repeat(64)
  );
  const app = record(
    "app",
    "33333333-3333-4333-8333-333333333333",
    "1002",
    "7".repeat(64)
  );
  const packet =
    DatabaseCellAppliedRegistrationFactsSchema.shape.manualCutover.parse({
      packetSha256: "8".repeat(64),
      purpose: "production-primary",
      nodeId,
      nodeSlug: "echo",
      environment: "production",
      manualProvenance: custody.manualProvenance,
      appAllocationReceiptId: app.receiptId,
      primaryManifestVersion: version,
      primaryServiceName: "postgres",
      appCogniKey: app.cogniKey,
      appDseq: app.externalName,
      appDsnSha256: sha(custody.app.dsn),
      serviceDsnSha256: sha(custody.service.dsn),
      migrationConsumer: "app-database-url",
      appSdlHash: app.lastAppliedSdlHash,
      appManifestVersion: version,
      appImageDigest: appImage,
      appEgressIp: "192.0.2.9",
      appServiceName: "web",
      runtimePoolLimits: custody.runtimePoolLimits,
      expectedRuntimeApplications: [
        { role: "service_echo", applicationName: "fixture-service" },
      ],
      expectedRelations: ["public.fixture"],
      preservedRoleBounds: custody.budget.roles,
      allocationReceiptId: primary.receiptId,
      systemIdentifier: "1234567890",
      appSourceSha: custody.targetBuildSha,
      sourceFenceReceiptSha256: "9".repeat(64),
      sourceSystemIdentifier: "9876543210",
      restorationParityManifestSha256: "a".repeat(64),
      executionActor: { kind: "agent", id: nodeId },
      approvalAuthority: {
        kind: "conversation-user",
        label: "CEO",
        humanAppUserId: null,
        source: "direct-user-instruction",
        decisionRef: "fixture",
        capturedAt: "2026-10-15T06:00:00Z",
        delegationDigest: "b".repeat(64),
      },
      approvedAt: "2026-10-15T06:00:00Z",
    });
  const read = vi.fn(async ({ cogniKey }: { cogniKey: string }) =>
    cogniKey === "primary" ? primary : app
  );
  const readManagedDefinition = vi.fn(
    async ({ leaseId }: { leaseId: string }) => ({
      observedAt: new Date().toISOString(),
      leaseId,
      ownerAccount: "fixture-owner",
      providerAccount: provider,
      providerSdl:
        leaseId === "1001"
          ? `services:\n  postgres:\n    image: postgres:15@${primaryImage}\n`
          : `services:\n  web:\n    image: fixture/web@${appImage}\n    env: [DATABASE_URL=opaque-provider-token]\n`,
      providerSdlSha256: "c".repeat(64),
      consoleManifestVersion: version,
      chainManifestVersion: version,
      services: [
        {
          name: leaseId === "1001" ? "postgres" : "web",
          observedGeneration: 2,
          replicas: 1,
          updatedReplicas: 1,
          readyReplicas: 1,
          availableReplicas: 1,
          total: 1,
          available: 1,
        },
      ],
    })
  );
  const status = vi.fn(async ({ leaseId }: { leaseId: string }) => ({
    provider: "akash" as const,
    leaseId,
    state: "active" as const,
    endpoints: ["tcp://provider.example.org:15432"],
  }));
  return {
    custody,
    primary,
    app,
    packet,
    read,
    readManagedDefinition,
    input: {
      reference: {
        cogniKey: "primary",
        nodeId,
        allocationEnvironment: "production",
      },
      custody,
      packet,
      ledger: { read },
      console: { readManagedDefinition, status },
      readMountedCustody: vi.fn(async () => custody),
    },
  };
}

describe("owned applied-cell managed observation", () => {
  it("requires the authenticated source native identity in the manual packet", () => {
    const { packet } = fixture();
    expect(packet.sourceSystemIdentifier).not.toBe(packet.systemIdentifier);
    const { sourceSystemIdentifier: _source, ...missingSource } = packet;
    expect(
      DatabaseCellAppliedRegistrationFactsSchema.shape.manualCutover.safeParse(
        missingSource
      ).success
    ).toBe(false);
  });

  it("binds current owned receipts/manifests while hashing mounted consumers rather than opaque provider env", async () => {
    const current = fixture();
    const facts = await observeAppliedCellManaged(current.input);
    expect(facts.provider.dseq).toBe("1001");
    expect(facts.effectiveApp.appDsnSha256).toBe(sha(current.custody.app.dsn));
    expect(facts.effectiveApp.appDsnSha256).not.toBe(
      sha("opaque-provider-token")
    );
    expect(facts.effectiveApp.providerManifest.imageDigest).toBe(appImage);
    expect(facts.effectiveApp.runtimePoolLimits).toEqual({
      replicaCount: 1,
      app: 3,
      service: 4,
      read: 2,
    });
    expect(current.input.readMountedCustody).toHaveBeenCalledOnce();
    expect(current.read.mock.calls.map(([arg]) => arg.cogniKey)).toEqual([
      "primary",
      "app",
    ]);
  });
  it("refuses packet consumer drift, foreign receipts, and mid-read mounted custody changes before provider calls", async () => {
    for (const mutation of [
      "packet-dsn",
      "foreign-app",
      "mounted-race",
    ] as const) {
      const current = fixture();
      if (mutation === "packet-dsn")
        current.packet.appDsnSha256 = "0".repeat(64);
      if (mutation === "foreign-app")
        current.read.mockImplementation(async ({ cogniKey }) =>
          cogniKey === "primary"
            ? current.primary
            : {
                ...current.app,
                identity: {
                  ...current.app.identity,
                  nodeId: "44444444-4444-4444-8444-444444444444",
                },
              }
        );
      if (mutation === "mounted-race")
        current.input.readMountedCustody.mockImplementation(async () => ({
          ...current.custody,
          targetBuildSha: "0".repeat(40),
        }));
      await expect(observeAppliedCellManaged(current.input)).rejects.toThrow();
      expect(current.readManagedDefinition).not.toHaveBeenCalled();
    }
  });
  it("refuses a provider manifest transition differing from the immutable packet", async () => {
    const current = fixture();
    const original = current.readManagedDefinition.getMockImplementation();
    if (!original) throw new Error("fixture implementation absent");
    current.readManagedDefinition.mockImplementation(async (arg) => ({
      ...(await original(arg)),
      chainManifestVersion: Buffer.alloc(32, 4).toString("base64"),
    }));
    await expect(observeAppliedCellManaged(current.input)).rejects.toThrow(
      /provider_identity/
    );
  });

  it("checks custody.runtimePoolLimits against verified expectedRuntimePoolLimits rather than frozen cutover packet pools", async () => {
    const current = fixture();
    const amendedPool = {
      replicaCount: 1 as const,
      app: 2,
      service: 4,
      read: 2,
    };
    const amendedCustody = DatabaseCellAppliedCustodySchema.parse({
      ...current.custody,
      budget: {
        kind: "preserved-role-bounds",
        roles: current.custody.budget.roles.map((role) => ({
          ...role,
          connectionLimit: role.name === "app_echo" ? 8 : 16,
        })),
      },
      runtimePoolLimits: amendedPool,
      budgetAmendment: {
        receiptSha256: "f".repeat(64),
        sequence: 1,
        amendedAt: "2026-10-16T00:00:00Z",
        priorBudgetProfile: "shared-default-v1",
      },
    });

    const accepted = await observeAppliedCellManaged({
      ...current.input,
      custody: amendedCustody,
      readMountedCustody: vi.fn(async () => amendedCustody),
      expectedRuntimePoolLimits: amendedPool,
    });
    expect(accepted.effectiveApp.runtimePoolLimits).toEqual(amendedPool);

    await expect(
      observeAppliedCellManaged({
        ...current.input,
        custody: amendedCustody,
        readMountedCustody: vi.fn(async () => amendedCustody),
        expectedRuntimePoolLimits: undefined,
      })
    ).rejects.toThrow(
      /applied_managed_owned_receipt_or_configured_custody_mismatch/
    );

    await expect(
      observeAppliedCellManaged({
        ...current.input,
        expectedRuntimePoolLimits: amendedPool,
      })
    ).rejects.toThrow(
      /applied_managed_owned_receipt_or_configured_custody_mismatch/
    );
  });
});

describe("ReadOnlyAppliedDatabaseCellObserver role-budget amendment gating", () => {
  const repoRoot = fileURLToPath(
    new URL("../../../../../../../", import.meta.url)
  );
  const profiles = parseYaml(
    readFileSync(join(repoRoot, "infra/database-budget-profiles.yaml"), "utf8")
  );
  const makeArtifact = (
    kind:
      | "manual-cutover"
      | "readmission"
      | "scheduled-backup"
      | "backup-archive-verification"
      | "independent-recovery"
      | "source-parity"
      | "recovery-data-parity"
      | "recovery-schema"
      | "recovery-database-metadata"
      | "backup-runtime"
      | "current-app-readiness"
      | "role-budget-amendment",
    payload: unknown
  ) => {
    const bytes = Buffer.from(JSON.stringify(payload));
    return {
      kind,
      mediaType: "application/json" as const,
      sha256: evidenceSha256(bytes),
      bytesBase64: bytes.toString("base64"),
    };
  };

  function observerFixture() {
    const current = fixture();
    const now = Date.now();
    const ts = (offsetMs: number) => new Date(now + offsetMs).toISOString();
    const endpoint = { host: "echo-db.example.org", port: 15432 };
    const actor = {
      kind: "agent" as const,
      id: "2c4b7be4-173f-49bc-97e6-043736c0dbd1",
    };
    const delegationBytes = Buffer.from(
      JSON.stringify({ kind: "ceo-delegation", cell: "echo" })
    );
    const delegationSha = evidenceSha256(delegationBytes);
    const delegationArtifact = {
      mediaType: "application/json" as const,
      sha256: delegationSha,
      bytesBase64: delegationBytes.toString("base64"),
    };
    const cutoverAuthority = {
      kind: "conversation-user" as const,
      label: "CEO" as const,
      humanAppUserId: null,
      source: "direct-user-instruction" as const,
      decisionRef: "conductor://fixture/ceo",
      capturedAt: ts(-20_000),
      delegationDigest: delegationSha,
    };
    const cutoverPools = {
      replicaCount: 1 as const,
      app: 1,
      service: 2,
      read: 1,
    };
    const initialBounds = [
      {
        name: "app_echo",
        connectionLimit: 2,
        statementTimeoutMs: 5000,
        lockTimeoutMs: 2000,
        idleInTransactionTimeoutMs: 30000,
        tempFileLimitMiB: 128,
        workMemMiB: 16,
      },
      {
        name: "service_echo",
        connectionLimit: 8,
        statementTimeoutMs: 2000,
        lockTimeoutMs: 2000,
        idleInTransactionTimeoutMs: 30000,
        tempFileLimitMiB: 128,
        workMemMiB: 16,
      },
    ];
    const amendedBounds = roleBoundsForBudgetProfile(
      "app_echo",
      "service_echo",
      "dedicated-high-throughput-v1",
      profiles
    );
    const amendedPools = {
      replicaCount: 1 as const,
      app: 2,
      service: 4,
      read: 2,
    };
    const targetSha = "6".repeat(40);
    const dsn = (role: string, pw: string) =>
      composeDatabaseCellDsn(endpoint, "cogni_echo", role, pw);
    const cutoverCustody = DatabaseCellAppliedCustodySchema.parse({
      ...current.custody,
      budgetProfile: "dedicated-high-throughput-v1",
      budget: { kind: "preserved-role-bounds", roles: initialBounds },
      runtimePoolLimits: cutoverPools,
      app: {
        dsn: dsn("app_echo", "fixture"),
        custody: current.custody.app.custody,
      },
      service: {
        dsn: dsn("service_echo", "fixture"),
        custody: current.custody.service.custody,
      },
      readOnlyProbe: {
        dsn: dsn("probe_echo", "4".repeat(64)),
        custodyRef: {
          service: "echo-database-recovery-probe",
          key: "DATABASE_RECOVERY_PROBE_URL",
        },
      },
    });
    const probeSha = evidenceSha256(
      Buffer.from(cutoverCustody.readOnlyProbe?.dsn ?? "")
    );
    const manualPacket = makeArtifact("manual-cutover", {
      version: 1,
      nodeId,
      nodeSlug: "echo",
      environment: "production",
      purpose: "production-primary",
      approvalFrozen: true,
      approvedAt: ts(-15_000),
      executionActor: actor,
      approvalAuthority: cutoverAuthority,
      delegationArtifact,
      primary: {
        allocationReceiptId: "22222222-2222-4222-8222-222222222222",
        systemIdentifier: "1234567890123456789",
        image: `postgres:15@${primaryImage}`,
        providerAdoption: {
          consoleManifestVersion: version,
          chainManifestVersion: version,
          serviceName: "postgres",
          replicaStatus: {
            replicas: 1,
            updated_replicas: 1,
            ready_replicas: 1,
            available_replicas: 1,
            total: 1,
            available: 1,
            observed_generation: 2,
          },
        },
        implementationProvenance: {
          kind: "manual-observed",
          image: `postgres:15@${primaryImage}`,
          appliedSdlHash: "4".repeat(64),
          qualificationArtifactSha256: "5".repeat(64),
          qualifiedAt: "2026-10-15T06:00:00Z",
        },
      },
      effectiveApp: {
        allocationReceiptId: "33333333-3333-4333-8333-333333333333",
        cogniKey: "app",
        dseq: "1002",
        dsnDigests: {
          DATABASE_URL: sha(cutoverCustody.app.dsn),
          DATABASE_SERVICE_URL: sha(cutoverCustody.service.dsn),
        },
        migrationConsumer: "app-database-url",
        sourceSha: targetSha,
        appliedSdlHash: "7".repeat(64),
        image: `fixture/web@${appImage}`,
        egressIp: "192.0.2.44",
        serviceName: "web",
        runtimePoolLimits: {
          appMax: cutoverPools.app,
          serviceMax: cutoverPools.service,
          serviceReadMax: cutoverPools.read,
        },
        expectedRuntimeApplications: [
          { role: "service_echo", applicationName: "cogni_service" },
        ],
        providerAdoption: {
          consoleManifestVersion: version,
          chainManifestVersion: version,
          replicaStatus: {
            replicas: 1,
            updated_replicas: 1,
            ready_replicas: 1,
            available_replicas: 1,
            total: 1,
            available: 1,
            observed_generation: 2,
          },
        },
      },
      sourceFence: {
        handoffSha256: "c".repeat(64),
        systemIdentifier: "12",
        sourceUnchanged: true,
      },
      restoration: {
        expectedRelations: ["public.users"],
        restorationParityManifestSha256: "d".repeat(64),
      },
      preservedRoleBounds: {
        kind: "preserved-role-bounds",
        roles: initialBounds,
      },
    });
    const readmitPacket = makeArtifact("readmission", {
      observedAt: ts(-12_000),
      cluster: "1234567890123456789",
      operation: "final-readmit",
      authorizedActorId: actor.id,
      executorPrincipal: actor.kind,
      manualCutoverPacketSha256: manualPacket.sha256,
      approvalAuthority: {
        kind: "conversation-user",
        label: "CEO",
        humanAppUserId: null,
        source: "direct-user-instruction",
        capturedAt: cutoverAuthority.capturedAt,
        decisionRef: cutoverAuthority.decisionRef,
        delegationArtifactSha256: delegationSha,
      },
      watchdogQuiescedBeforeWritableCommit: true,
      finalFailSafeVerifiedQuiescent: true,
      sourceUnchanged: true,
      serverDefaultReadOnly: "off",
      roles: initialBounds.map((role) => ({
        role: role.name,
        login: true,
        connectionLimit: role.connectionLimit,
        validUntil: "infinity",
        config: null,
      })),
    });
    const schedulerUnitBytes = Buffer.from("[Service]\nType=oneshot\n");
    const cipherSha = "9".repeat(64);
    const scheduledBackup = makeArtifact("scheduled-backup", {
      metadata: {
        event: "poly_cell_backup_complete",
        source: "echo-db.example.org:15432/cogni_echo",
        sourceSystemId: "1234567890123456789",
        sourceLease: "1001",
        dumpStartedAt: ts(-10_000),
        utc: ts(-9_000),
        cipherBytes: 2048,
        nativeToolMajor: 15,
        encryption: "age-x25519",
      },
      cipherSha256: cipherSha,
      schedulerUnit: {
        bytesBase64: schedulerUnitBytes.toString("base64"),
        sha256: evidenceSha256(schedulerUnitBytes),
      },
      executorFailureDomainId: "executor:fixture",
    });
    const backupArchiveVerification = makeArtifact(
      "backup-archive-verification",
      {
        utc: ts(-8_000),
        cipherSha256: cipherSha,
        cipherBytes: 2048,
        ageAuthentication: true,
        sourceSystemId: "1234567890123456789",
        sourceLease: "1001",
        tables: ["public.users"],
        tableCount: 1,
        sequenceSetCount: 0,
      }
    );
    const recoveryProvider = `akash1${"b".repeat(38)}`;
    const independentRecovery = makeArtifact("independent-recovery", {
      providerAccount: recoveryProvider,
      nativeRestore: {
        event: "canonical_scheduled_full_backup_restore_complete",
        utc: ts(-7_000),
        exitCode: 0,
        recoverySystemId: "9999999999999999999",
        recoveryLease: "2002",
        sourcePrimarySystemId: "1234567890123456789",
        sourcePrimaryLease: "1001",
        archiveCipherSha256: cipherSha,
        tableCount: 1,
        sequenceSetCount: 0,
      },
      qualification: {
        qualifiedAt: ts(-6_000),
        backup: {
          cipherSha256: cipherSha,
          encryptedCipherBytes: 2048,
          firstServiceStartedAt: ts(-11_000),
          firstArchiveAvailableAt: ts(-9_000),
          offProviderAnchor: "off-provider:anchor",
        },
        verification: { tables: 1, rows: 10 },
      },
    });
    const rowDigest = "1".repeat(64);
    const rowFingerprint = {
      copyHeader: "COPY public.users (id) FROM stdin;",
      rows: 10,
      sha256Sum: rowDigest,
      sha256Xor: rowDigest,
    };
    const sourceParity = makeArtifact("source-parity", {
      tables: [rowFingerprint],
    });
    const recoveryDataParity = makeArtifact("recovery-data-parity", {
      allMatch: true,
      tables: [
        { ...rowFingerprint, cluster: "9999999999999999999", match: true },
      ],
    });
    const schemaObjects = [
      {
        schema: "public",
        type: "TABLE",
        name: "users",
        owner: "app_echo",
        definitionSha256: "2".repeat(64),
      },
    ];
    const schemaSha = evidenceSha256(
      canonicalEvidenceJson(
        schemaObjects.map(({ schema, type, name, owner }) => ({
          schema,
          type,
          name,
          owner,
        }))
      )
    );
    const signature =
      "pg_catalog.pg_control_system(OUT pg_control_version integer, OUT catalog_version_no integer, OUT system_identifier bigint, OUT pg_control_last_modified timestamp with time zone)";
    const recoverySchema = makeArtifact("recovery-schema", {
      nativeComparison: {
        sourceObjects: 1,
        targetObjects: 4,
        exactMatchedObjects: 1,
        missingObjects: [],
        changedObjects: [],
        extraObjects: [
          {
            schema: "pg_catalog",
            type: "ACL",
            name: "FUNCTION pg_control_system(OUT pg_control_version integer, OUT catalog_version_no integer, OUT system_identifier bigint, OUT pg_control_last_modified timestamp with time zone)",
            sql: `GRANT ALL ON FUNCTION ${signature} TO backup_echo;\nGRANT ALL ON FUNCTION ${signature} TO probe_echo;`,
          },
          {
            schema: "-",
            type: "ACL",
            name: "SCHEMA drizzle",
            sql: "GRANT USAGE ON SCHEMA drizzle TO probe_echo;",
          },
          {
            schema: "drizzle",
            type: "ACL",
            name: "TABLE __drizzle_migrations",
            sql: "GRANT SELECT ON TABLE drizzle.__drizzle_migrations TO probe_echo;",
          },
        ],
        sequenceMatch: true,
        expectedSequences: [],
        targetCatalog: {
          systemId: "9999999999999999999",
          sequences: [],
          tables: [{ schema: "public", name: "users" }],
        },
      },
      fullSchemaMatch: {
        event:
          "actual_scheduled_backup_recovery_full_schema_fingerprints_compared",
        observedAt: ts(-5_000),
        qualifiedAt: ts(-5_000),
        fullMatch: true,
        method: "pg15-normalized-schema-object-definitions-sha256.v1",
        backupSystemIdentifier: "1234567890123456789",
        rawArrayArtifacts: [
          { path: "backup.json", sha256: schemaSha, bytes: 128 },
          { path: "recovery.json", sha256: schemaSha, bytes: 128 },
        ],
        backupArchiveSha256: cipherSha,
        backupObjectCount: 4,
        recoveryObjectCount: 4,
        backupFullSchemaFingerprintSha256: schemaSha,
        recoveryFullSchemaFingerprintSha256: schemaSha,
        recoverySystemIdentifier: "9999999999999999999",
      },
    });
    const dbMetaCore = {
      currentDatabase: "cogni_echo",
      database: {
        name: "cogni_echo",
        owner: "app_echo",
        acl: [],
        encoding: "UTF8",
        collation: "C",
        ctype: "C",
        connectionLimit: -1,
        allowConnections: true,
        isTemplate: false,
      },
      roleMemberships: [],
      roles: [
        {
          name: "app_echo",
          superuser: false,
          inherit: true,
          createRole: false,
          createDb: false,
          replication: false,
          bypassRls: false,
          login: false,
          connectionLimit: 2,
          config: [],
        },
      ],
    };
    const auxRoles = [
      "app_echo",
      "service_echo",
      "app_readonly",
      "probe_echo",
      "backup_echo",
    ];
    const recoveryDatabaseMetadata = makeArtifact(
      "recovery-database-metadata",
      {
        source: { ...dbMetaCore, systemId: "1234567890123456789" },
        recovery: { ...dbMetaCore, systemId: "9999999999999999999" },
        supplement: {
          systemId: "9999999999999999999",
          after: {
            datname: "cogni_echo",
            owner: "app_echo",
            datacl: [],
            encoding: "UTF8",
            datcollate: "C",
            datctype: "C",
            datconnlimit: -1,
          },
          roleBounds: auxRoles.map((rolname) => ({
            rolname,
            rolcanlogin: false,
            rolconnlimit: 1,
            rolconfig: [],
          })),
          allFiveRecoveryRolesRemainNOLOGIN: true,
        },
      }
    );
    const backupRuntime = makeArtifact("backup-runtime", {
      backupRuntime: {
        observedAt: ts(-2_000),
        timerActiveState: "active",
        serviceActiveState: "inactive",
        nextRunAt: ts(900_000),
        intervalSeconds: 900,
        jitterSeconds: 61,
        installedFullTimeoutSeconds: 3700,
        latestAttempt: {
          startedAt: ts(-10_000),
          completedAt: ts(-9_000),
          exitCode: 0,
        },
        latestCompletedBackup: {
          archiveSha256: cipherSha,
          archiveBytes: 2048,
          snapshotStartedAt: ts(-10_000),
          snapshotTimeBasis: "dump-command-start-conservative",
          completedAt: ts(-9_000),
          snapshotAgeSeconds: 10,
        },
      },
    });
    const currentAppReadiness = makeArtifact("current-app-readiness", {
      windowSample: {
        at: ts(-2_000),
        passed: true,
        observations: ["eu", "us"].map((origin) => ({
          origin,
          native: { systemIdentifier: "1234567890123456789" },
          http: {
            observedAt: ts(-2_000),
            rows: [
              {
                path: "/readyz",
                httpStatus: "200",
                curlExitCode: 0,
                buildSha: targetSha,
                status: "healthy",
                totalSeconds: 0.2,
              },
            ],
          },
        })),
      },
      deep: ["eu", "us"].map((origin) => ({
        origin,
        receipt: {
          observedAt: ts(-2_000),
          path: "/readyz?deep=1",
          curlExitCode: 0,
          httpStatus: 200,
          totalSeconds: 0.2,
          status: "healthy",
          buildSha: targetSha,
        },
      })),
    });
    const amendmentArtifact = makeArtifact("role-budget-amendment", {
      version: 1,
      event: "database_cell_role_budget_amended",
      nodeId,
      nodeSlug: "echo",
      environment: "production",
      databaseName: "cogni_echo",
      appRole: "app_echo",
      serviceRole: "service_echo",
      systemIdentifier: "1234567890123456789",
      amendments: [
        {
          sequence: 1,
          amendedAt: ts(-1_000),
          executionActor: actor,
          approvalAuthority: {
            ...cutoverAuthority,
            capturedAt: ts(-2_000),
          },
          delegationArtifact,
          priorBudgetProfile: "dedicated-high-throughput-v1",
          amendedBudgetProfile: "dedicated-high-throughput-v1",
          priorRoleBounds: initialBounds,
          amendedRoleBounds: amendedBounds,
          priorRuntimePoolLimits: cutoverPools,
          amendedRuntimePoolLimits: amendedPools,
          observedAfterApply: amendedBounds.map((role) => ({
            ...role,
            canLogin: true,
            roleReadOnly: false,
          })),
        },
      ],
    });
    const amendedCustody = DatabaseCellAppliedCustodySchema.parse({
      ...cutoverCustody,
      budget: { kind: "preserved-role-bounds", roles: amendedBounds },
      runtimePoolLimits: amendedPools,
      budgetAmendment: {
        receiptSha256: amendmentArtifact.sha256,
        sequence: 1,
        amendedAt: ts(-1_000),
        priorBudgetProfile: "dedicated-high-throughput-v1",
      },
    });
    const baseArtifacts = [
      manualPacket,
      readmitPacket,
      scheduledBackup,
      backupArchiveVerification,
      independentRecovery,
      sourceParity,
      recoveryDataParity,
      recoverySchema,
      recoveryDatabaseMetadata,
      backupRuntime,
      currentAppReadiness,
    ];
    return {
      probeSha,
      manualPacket,
      readmitPacket,
      cutoverCustody,
      amendedCustody,
      amendedBounds,
      amendedPools,
      amendmentArtifact,
      baseArtifacts,
      bundle: (includeAmendment: boolean) => ({
        version: 1,
        nodeId,
        environment: "production",
        artifacts: includeAmendment
          ? [...baseArtifacts, amendmentArtifact]
          : baseArtifacts,
      }),
      nativeResult: (
        roles: readonly {
          name: string;
          connectionLimit: number;
          statementTimeoutMs: number;
          lockTimeoutMs: number;
          idleInTransactionTimeoutMs: number;
          tempFileLimitMiB: number;
          workMemMiB: number;
          canLogin: boolean;
          roleReadOnly: boolean;
        }[]
      ) => ({
        native: {
          databaseName: "cogni_echo",
          systemIdentifier: "1234567890123456789",
          appRole: "app_echo",
          serviceRole: "service_echo",
          runtimeRoles: [...roles],
          activeRuntimeSessions: 1,
          serverVersionNum: 150018,
          tlsTrustKind: "system" as const,
          endpointIdentity: {
            observedAt: ts(0),
            provider: {
              host: "echo-db.example.org",
              port: 15432,
              addresses: ["192.0.2.10"],
            },
            canonical: {
              host: "echo-db.example.org",
              port: 15432,
              addresses: ["192.0.2.10"],
            },
            peerCertificateDerSha256: "3".repeat(64),
            systemIdentifier: "1234567890123456789",
          },
        },
        runtimeAdoption: {
          observedAt: ts(0),
          systemIdentifier: "1234567890123456789",
          publicBootEgressIp: "192.0.2.44",
          sessions: [
            {
              role: "service_echo",
              applicationName: "cogni_service",
              peerAddress: "10.233.83.0",
              count: 1,
            },
          ],
        },
      }),
      managedResult: (custody: DatabaseCellAppliedCustody) => ({
        provider: {
          observedAt: ts(0),
          dseq: "1001",
          providerAccount: provider,
          appliedSdlHash: "4".repeat(64),
          postgresImageDigest: primaryImage,
          manifestVersion: version,
          service: {
            name: "postgres",
            observedGeneration: 2,
            replicas: 1,
            updatedReplicas: 1,
            readyReplicas: 1,
            availableReplicas: 1,
            total: 1,
            available: 1,
          },
        },
        providerEndpoint: endpoint,
        effectiveApp: {
          allocationReceiptId: "33333333-3333-4333-8333-333333333333",
          deployedSourceSha: targetSha,
          appliedSdlHash: "7".repeat(64),
          nodeId,
          environment: "production" as const,
          appDsnSha256: sha(custody.app.dsn),
          serviceDsnSha256: sha(custody.service.dsn),
          migrationDsnSha256: sha(custody.app.dsn),
          tlsTrustKind: "system" as const,
          migrationConsumer: "app-database-url" as const,
          runtimePoolLimits: custody.runtimePoolLimits,
          providerManifest: {
            observedAt: ts(0),
            services: [
              {
                name: "web",
                observedGeneration: 2,
                replicas: 1,
                updatedReplicas: 1,
                readyReplicas: 1,
                availableReplicas: 1,
                total: 1,
                available: 1,
              },
            ],
            consoleVersion: version,
            chainVersion: version,
            imageDigest: appImage,
          },
        },
      }),
    };
  }

  it("qualifies role-budget-amendment before observeManaged, passes verified expectedRuntimePoolLimits, and emits facts.roleBudgetAmendment", async () => {
    const scenario = observerFixture();
    const reference = {
      cogniKey: "primary",
      nodeId,
      allocationEnvironment: "production",
    };

    // 1. Fails closed BEFORE calling observeManaged when custody has budgetAmendment without bundle artifact
    const skippedManaged = vi.fn();
    const missingArtifactObserver = new ReadOnlyAppliedDatabaseCellObserver({
      budgetProfiles: profiles,
      readOwnedBundle: async () => scenario.bundle(false),
      observeManaged: skippedManaged,
    });
    await expect(
      missingArtifactObserver.observe({
        reference,
        custody: scenario.amendedCustody,
        manualCutoverPacketSha256: scenario.manualPacket.sha256,
        readmissionReceiptId: scenario.readmitPacket.sha256,
      })
    ).rejects.toThrow(/trusted readonly applied-cell evidence/);
    expect(skippedManaged).not.toHaveBeenCalled();

    // 2. Passes bundle-verified expectedRuntimePoolLimits to observeManaged and checks live runtimeRoles
    const observeManaged = vi.fn(async (input) => {
      expect(input.expectedRuntimePoolLimits).toEqual(scenario.amendedPools);
      return scenario.managedResult(input.custody);
    });
    const observer = new ReadOnlyAppliedDatabaseCellObserver({
      budgetProfiles: profiles,
      readOwnedBundle: async () => scenario.bundle(true),
      observeManaged,
      observeNative: async () =>
        scenario.nativeResult(
          scenario.amendedBounds.map((role) => ({
            ...role,
            canLogin: true,
            roleReadOnly: false,
          }))
        ),
    });
    const facts = await observer.observe({
      reference,
      custody: scenario.amendedCustody,
      manualCutoverPacketSha256: scenario.manualPacket.sha256,
      readmissionReceiptId: scenario.readmitPacket.sha256,
    });
    expect(observeManaged).toHaveBeenCalledOnce();
    expect(facts.effectiveApp.runtimePoolLimits).toEqual(scenario.amendedPools);
    expect(facts.roleBudgetAmendment).toMatchObject({
      receiptSha256: scenario.amendmentArtifact.sha256,
      sequence: 1,
      initialPriorBudgetProfile: "dedicated-high-throughput-v1",
      priorBudgetProfile: "dedicated-high-throughput-v1",
      amendedBudgetProfile: "dedicated-high-throughput-v1",
      amendedRoleBounds: scenario.amendedBounds,
      amendedRuntimePoolLimits: scenario.amendedPools,
    });

    // 3. Rejects if live native runtimeRoles stay on old pre-amendment caps or are contained
    const staleNativeObserver = new ReadOnlyAppliedDatabaseCellObserver({
      budgetProfiles: profiles,
      readOwnedBundle: async () => scenario.bundle(true),
      observeManaged: async (input) => scenario.managedResult(input.custody),
      observeNative: async () =>
        scenario.nativeResult(
          scenario.amendedBounds.map((role) => ({
            ...role,
            connectionLimit: role.name === "app_echo" ? 2 : 8,
            canLogin: true,
            roleReadOnly: false,
          }))
        ),
    });
    await expect(
      staleNativeObserver.observe({
        reference,
        custody: scenario.amendedCustody,
        manualCutoverPacketSha256: scenario.manualPacket.sha256,
        readmissionReceiptId: scenario.readmitPacket.sha256,
      })
    ).rejects.toThrow(/trusted readonly applied-cell evidence/);
  });
});
