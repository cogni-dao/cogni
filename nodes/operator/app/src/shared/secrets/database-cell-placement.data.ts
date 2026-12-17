// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@shared/secrets/database-cell-placement.data`
 * Purpose: Bind genuine native incidents or audited manual registrations to truthful physical allocation receipts.
 * Scope: Pure schemas and types; does not allocate resources or authorize cutover.
 * Invariants: Physical allocation environment and operator source remain separate from logical environment and app build.
 * Side-effects: none
 * Links: shared/secrets/database-cell-binding.data.ts, shared/db/akash-tx-allocations.ts
 * @internal
 */
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { parseMigrationReceipt } from "@/shared/migrations/migration-receipt";
import type { DatabaseCellAppliedRegistrationFacts } from "@/types/database-cell";

import {
  DATABASE_CELL_NATIVE_CONTROL_FUNCTIONS,
  DatabaseCellBindingSchema,
  DatabaseCellLogicalProbeFunctionSchema,
  DatabaseCellManualProvenanceSchema,
  DatabaseCellNativeControlFunctionObservationSchema,
  DatabaseCellRoleBoundsSchema,
  DatabaseCellRuntimePoolLimitsSchema,
  databaseCellBudgetProfileSchema,
  parseDatabaseBudgetProfiles,
} from "./database-cell-binding.data";

const executionActor = z
  .object({ kind: z.enum(["agent", "human"]), id: z.string().uuid() })
  .strict();
const approvalAuthority = z
  .object({
    kind: z.literal("conversation-user"),
    label: z.literal("CEO"),
    humanAppUserId: z.string().uuid().nullable(),
    source: z.literal("direct-user-instruction"),
    decisionRef: z.string().min(1).max(2048),
    capturedAt: z.string().datetime({ offset: true }),
    delegationDigest: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export const AppliedDatabaseCellReceiptSchema = z
  .object({
    allocationEnvironment: z.enum(["candidate-a", "preview", "production"]),
    targetBuildSha: z.string().regex(/^[0-9a-f]{40}$/),
    initialIncidentId: z.string().min(1).max(256).optional(),
    registration: z
      .object({
        kind: z.literal("audited-manual"),
        executionActor,
        approvalAuthority,
        readmissionReceiptId: z.string().min(1).max(256),
        manualCutoverPacketSha256: z.string().regex(/^[0-9a-f]{64}$/),
        sourceSystemIdentifier: z.string().regex(/^[0-9]+$/),
        schemaEvolutionReceiptSha256: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
        roleBudgetAmendmentReceiptSha256: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
        roleBudgetAmendmentSequence: z.number().int().positive().optional(),
        scheduledBackupReceiptSha256: z.string().regex(/^[0-9a-f]{64}$/),
        independentRecoveryReceiptSha256: z.string().regex(/^[0-9a-f]{64}$/),
        appAllocationReceiptId: z.string().uuid(),
        appSdlHash: z.string().regex(/^[0-9a-f]{64}$/),
        appDsnSha256: z.string().regex(/^[0-9a-f]{64}$/),
        serviceDsnSha256: z.string().regex(/^[0-9a-f]{64}$/),
        migrationDsnSha256: z.string().regex(/^[0-9a-f]{64}$/),
        tlsCaSha256: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
        migrationConsumer: z.enum([
          "app-database-url",
          "dedicated-migration-url",
        ]),
        tlsTrustKind: z.enum(["system", "private-ca"]),
        runtimePoolLimits: DatabaseCellRuntimePoolLimitsSchema.optional(),
        registeredAt: z.string().datetime({ offset: true }),
      })
      .strict()
      .optional(),
    binding: DatabaseCellBindingSchema,
  })
  .strict()
  .superRefine((receipt, ctx) => {
    if (
      receipt.registration
        ? receipt.initialIncidentId !== undefined ||
          !receipt.binding.manualProvenance ||
          receipt.binding.sourceSha !== undefined ||
          receipt.binding.phase !== "applied" ||
          receipt.registration.sourceSystemIdentifier ===
            receipt.binding.systemIdentifier ||
          receipt.registration.manualCutoverPacketSha256 !==
            receipt.binding.cutover?.packetSha256 ||
          (receipt.registration.roleBudgetAmendmentReceiptSha256 !==
            undefined) !==
            (receipt.registration.roleBudgetAmendmentSequence !== undefined)
        : !receipt.initialIncidentId ||
          !receipt.binding.sourceSha ||
          receipt.binding.manualProvenance !== undefined ||
          !receipt.binding.migrationRole ||
          !receipt.binding.probeRole
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "receipt requires a genuine native incident or explicit audited manual registration",
      });
    }
  });
export const AppliedDatabaseCellReceiptsSchema = z
  .array(AppliedDatabaseCellReceiptSchema)
  .max(3)
  .superRefine((receipts, ctx) => {
    const seen = new Set<string>();
    for (const receipt of receipts) {
      const identity = `${receipt.binding.nodeId}/${receipt.binding.environment}`;
      if (seen.has(identity)) {
        ctx.addIssue({
          code: "custom",
          message: "duplicate logical cell receipt",
        });
      }
      seen.add(identity);
    }
  });
export type { AppliedDatabaseCellReceipt } from "@/types/database-cell";

/** The existing JSON allocation column owns lifecycle as well as native bindings. */
export const DatabaseCellAllocationMetadataSchema = z.union([
  z
    .object({
      version: z.literal(1),
      retentionPolicy: z.literal("retain"),
      bindings: AppliedDatabaseCellReceiptsSchema,
    })
    .strict(),
  // Existing sealed cells must already be protected before the metadata is upgraded.
  AppliedDatabaseCellReceiptsSchema.transform((bindings) => ({
    version: 1 as const,
    retentionPolicy: bindings.length ? ("retain" as const) : undefined,
    bindings,
  })),
]);

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const sourceSha = z.string().regex(/^[0-9a-f]{40}$/);
const manifestVersion = z.string().regex(/^[A-Za-z0-9+/]{43}=$/);
const imageDigest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const ipAddress = z.string().refine((value) => Boolean(isIP(value)));
const timestamp = z.string().datetime({ offset: true });
const systemIdentifier = z.string().regex(/^[0-9]+$/);
const endpoint = z
  .object({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    addresses: z.array(z.string().min(1)).min(1).max(32),
  })
  .strict();
const relations = z
  .array(z.string().regex(/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/))
  .min(1)
  .max(10000)
  .refine((values) => new Set(values).size === values.length);
const snapshotFingerprint = {
  fullSchemaFingerprintSha256: digest,
  fullDataFingerprintSha256: digest,
  sequenceStateFingerprintSha256: digest,
  relations,
  rowCount: z.string().regex(/^(0|[1-9][0-9]*)$/),
};

const snapshotTimeBasis = z.enum([
  "service-start-conservative",
  "dump-command-start-conservative",
  "exact-exported-snapshot",
]);

/** Measured current timer/service facts; no invented RPO policy or unconditional bound. */
export const DatabaseCellBackupRuntimeObservationSchema = z
  .object({
    observedAt: timestamp,
    timerActiveState: z.enum([
      "active",
      "inactive",
      "failed",
      "activating",
      "deactivating",
      "unknown",
    ]),
    nextRunAt: timestamp.nullable(),
    serviceActiveState: z.enum([
      "active",
      "inactive",
      "failed",
      "activating",
      "deactivating",
      "unknown",
    ]),
    intervalSeconds: z.number().int().positive(),
    jitterSeconds: z.number().int().nonnegative(),
    installedFullTimeoutSeconds: z.number().int().positive(),
    latestAttempt: z
      .object({
        startedAt: timestamp,
        completedAt: timestamp.nullable(),
        exitCode: z.number().int().nullable(),
      })
      .strict(),
    latestCompletedBackup: z
      .object({
        archiveSha256: digest,
        archiveBytes: z.number().int().positive(),
        snapshotStartedAt: timestamp,
        snapshotTimeBasis,
        completedAt: timestamp,
        snapshotAgeSeconds: z.number().nonnegative(),
      })
      .strict(),
  })
  .strict() satisfies z.ZodType<
  import("@/types/database-cell").DatabaseCellBackupRuntimeObservation
>;

/** Honest conditional scheduling arithmetic. Failures/skips invalidate this window. */
export function assessDatabaseCellBackupRuntime(
  value: import("@/types/database-cell").DatabaseCellBackupRuntimeObservation
) {
  const runtime = DatabaseCellBackupRuntimeObservationSchema.parse(value);
  return {
    snapshotAgeSeconds: Math.max(
      0,
      (Date.parse(runtime.observedAt) -
        Date.parse(runtime.latestCompletedBackup.snapshotStartedAt)) /
        1000
    ),
    conditionalNominalWindowSeconds:
      runtime.intervalSeconds +
      runtime.jitterSeconds +
      runtime.installedFullTimeoutSeconds,
    assumptions: [
      "every scheduled run starts",
      "no failed, skipped or overlapping runs",
    ],
  };
}

/** Validates measured adapter output; no request can supply this evidence bundle. */
export const DatabaseCellNativeControlObservationSchema = z
  .object({
    version: z.literal(1),
    nodeId: z.string().uuid(),
    nodeSlug: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
    environment: z.literal("production"),
    controlDatabaseName: z.literal("postgres"),
    databaseName: z.string().regex(/^cogni_[a-z0-9_]+$/),
    systemIdentifier,
    allocationReceiptId: z.string().uuid(),
    dseq: systemIdentifier,
    providerAccount: z.string().regex(/^akash1[0-9a-z]{38}$/),
    reviewedSourceSha: sourceSha,
    migrationManifestSha256: digest,
    installedAt: timestamp,
    observedAt: timestamp,
    admission: z
      .object({
        manualPacketSha256: digest,
        readmissionReceiptSha256: digest,
        admittedAt: timestamp,
        importedAt: timestamp,
        executionActor,
        approvalAuthority,
      })
      .strict(),
    requiredFunctions: z
      .array(DatabaseCellNativeControlFunctionObservationSchema)
      .length(DATABASE_CELL_NATIVE_CONTROL_FUNCTIONS.length),
    logicalProbeFunction: DatabaseCellLogicalProbeFunctionSchema,
    exactRoleBounds: z.array(DatabaseCellRoleBoundsSchema).length(2),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      new Set(value.requiredFunctions.map((fn) => fn.signature)).size !==
        DATABASE_CELL_NATIVE_CONTROL_FUNCTIONS.length ||
      Date.parse(value.observedAt) < Date.parse(value.installedAt) ||
      Date.parse(value.admission.importedAt) <
        Date.parse(value.admission.admittedAt) ||
      Date.parse(value.observedAt) < Date.parse(value.admission.importedAt)
    )
      ctx.addIssue({
        code: "custom",
        message:
          "native control qualification requires complete actual functions and chronological admission import",
      });
  });

export const DatabaseCellAppliedRegistrationFactsSchema = z
  .object({
    observedAt: timestamp,
    nativeControl: DatabaseCellNativeControlObservationSchema.optional(),
    schemaEvolution: z
      .object({
        receiptSha256: digest,
        nodeId: z.string().uuid(),
        environment: z.literal("production"),
        systemIdentifier,
        targetAppSha: sourceSha,
        fromMigrationCount: z.number().int().nonnegative(),
        toMigrationCount: z.number().int().positive(),
        migrationSqlSha256: digest,
        currentJournalSha256: digest,
        completedAt: timestamp,
        observedAt: timestamp,
      })
      .strict()
      .optional(),
    roleBudgetAmendment: z
      .object({
        receiptSha256: digest,
        sequence: z.number().int().positive(),
        amendedAt: timestamp,
        initialPriorBudgetProfile: databaseCellBudgetProfileSchema,
        priorBudgetProfile: databaseCellBudgetProfileSchema,
        amendedBudgetProfile: databaseCellBudgetProfileSchema,
        priorRoleBounds: z.array(DatabaseCellRoleBoundsSchema).length(2),
        amendedRoleBounds: z.array(DatabaseCellRoleBoundsSchema).length(2),
        amendedRuntimePoolLimits:
          DatabaseCellRuntimePoolLimitsSchema.optional(),
        observedAfterApply: z
          .array(
            DatabaseCellRoleBoundsSchema.extend({
              canLogin: z.boolean(),
              roleReadOnly: z.boolean(),
            }).strict()
          )
          .length(2),
      })
      .strict()
      .optional(),
    backupRuntime: DatabaseCellBackupRuntimeObservationSchema,
    provider: z
      .object({
        observedAt: timestamp,
        dseq: systemIdentifier,
        providerAccount: z.string().regex(/^akash1[0-9a-z]{38}$/),
        appliedSdlHash: digest,
        postgresImageDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
        manifestVersion,
        service: z
          .object({
            name: z.string().min(1).max(63),
            observedGeneration: z.number().int().positive(),
            replicas: z.number().int().nonnegative(),
            updatedReplicas: z.number().int().nonnegative(),
            readyReplicas: z.number().int().nonnegative(),
            availableReplicas: z.number().int().nonnegative(),
            total: z.number().int().nonnegative(),
            available: z.number().int().nonnegative(),
          })
          .strict(),
      })
      .strict(),
    native: z
      .object({
        databaseName: z.string().min(1),
        systemIdentifier,
        appRole: z.string().min(1),
        serviceRole: z.string().min(1),
        runtimeRoles: z
          .array(
            DatabaseCellRoleBoundsSchema.extend({
              canLogin: z.boolean(),
              roleReadOnly: z.boolean(),
            }).strict()
          )
          .min(2),
        activeRuntimeSessions: z.number().int().nonnegative(),
        migrationJournal: z
          .object({
            rowCount: z.number().int().nonnegative().max(1024),
            sha256: digest,
            observedAt: timestamp,
          })
          .strict()
          .optional(),
        serverVersionNum: z.number().int().min(150000).max(159999),
        tlsTrustKind: z.enum(["system", "private-ca"]),
        endpointIdentity: z
          .object({
            observedAt: timestamp,
            provider: endpoint,
            canonical: endpoint,
            peerCertificateDerSha256: digest,
            systemIdentifier,
          })
          .strict(),
      })
      .strict(),
    effectiveApp: z
      .object({
        allocationReceiptId: z.string().uuid(),
        deployedSourceSha: sourceSha,
        appliedSdlHash: digest,
        nodeId: z.string().uuid(),
        environment: z.literal("production"),
        appDsnSha256: digest,
        serviceDsnSha256: digest,
        migrationDsnSha256: digest,
        tlsCaSha256: digest.optional(),
        tlsTrustKind: z.enum(["system", "private-ca"]),
        migrationConsumer: z.enum([
          "app-database-url",
          "dedicated-migration-url",
        ]),
        readinessReceiptSha256: digest,
        runtimePoolLimits: DatabaseCellRuntimePoolLimitsSchema.optional(),
        providerManifest: z
          .object({
            observedAt: timestamp,
            services: z
              .array(
                z
                  .object({
                    name: z.string().min(1).max(63),
                    observedGeneration: z.number().int().positive(),
                    replicas: z.number().int().nonnegative(),
                    updatedReplicas: z.number().int().nonnegative(),
                    readyReplicas: z.number().int().nonnegative(),
                    availableReplicas: z.number().int().nonnegative(),
                    total: z.number().int().nonnegative(),
                    available: z.number().int().nonnegative(),
                  })
                  .strict()
              )
              .min(1)
              .max(32),
            consoleVersion: manifestVersion,
            chainVersion: manifestVersion,
            imageDigest,
          })
          .strict(),
        runtimeAdoption: z
          .object({
            observedAt: timestamp,
            systemIdentifier,
            publicBootEgressIp: ipAddress,
            sessions: z
              .array(
                z
                  .object({
                    role: z.string().min(1).max(63),
                    applicationName: z.string().min(1).max(63),
                    peerAddress: ipAddress,
                    count: z.number().int().positive(),
                  })
                  .strict()
              )
              .min(1)
              .max(128),
          })
          .strict(),
        regions: z
          .array(
            z
              .object({
                region: z.string().min(1),
                status: z.number().int(),
                buildSha: sourceSha,
                observedAt: timestamp,
              })
              .strict()
          )
          .min(2)
          .max(16),
      })
      .strict(),
    manualCutover: z
      .object({
        packetSha256: digest,
        purpose: z.literal("production-primary"),
        nodeId: z.string().uuid(),
        nodeSlug: z.string().min(1),
        environment: z.literal("production"),
        manualProvenance: DatabaseCellManualProvenanceSchema,
        appAllocationReceiptId: z.string().uuid(),
        primaryManifestVersion: manifestVersion,
        primaryServiceName: z.string().min(1).max(63),
        appCogniKey: z.string().min(1).max(512),
        appDseq: systemIdentifier,
        appDsnSha256: digest,
        serviceDsnSha256: digest,
        migrationConsumer: z.enum([
          "app-database-url",
          "dedicated-migration-url",
        ]),
        appSdlHash: digest,
        appManifestVersion: manifestVersion,
        appImageDigest: imageDigest,
        appEgressIp: ipAddress,
        appServiceName: z.string().min(1).max(63),
        runtimePoolLimits: DatabaseCellRuntimePoolLimitsSchema.optional(),
        expectedRuntimeApplications: z
          .array(
            z
              .object({
                role: z.string().min(1).max(63),
                applicationName: z.string().min(1).max(63),
              })
              .strict()
          )
          .min(1)
          .max(16),
        expectedRelations: relations,
        preservedRoleBounds: z.array(DatabaseCellRoleBoundsSchema).length(2),
        allocationReceiptId: z.string().uuid(),
        systemIdentifier,
        appSourceSha: sourceSha,
        sourceSystemIdentifier: systemIdentifier,
        schemaEvolution: z
          .object({ receiptSha256: digest })
          .strict()
          .optional(),
        sourceFenceReceiptSha256: digest,
        restorationParityManifestSha256: digest,
        executionActor,
        approvalAuthority,
        approvedAt: timestamp,
      })
      .strict(),
    readmission: z
      .object({
        receiptId: z.string().min(1).max(256),
        packetSha256: digest,
        allocationReceiptId: z.string().uuid(),
        systemIdentifier,
        admittedAt: timestamp,
        executionActor,
        approvalAuthority,
      })
      .strict(),
    scheduledBackup: z
      .object({
        receiptSha256: digest,
        databaseName: z.string().min(1),
        systemIdentifier,
        archiveSha256: digest,
        archiveBytes: z.number().int().positive(),
        snapshotStartedAt: timestamp,
        snapshotTimeBasis,
        completedAt: timestamp,
        verifiedArchiveReceiptSha256: digest,
        schedulerUnitSha256: digest,
        executorFailureDomainId: z.string().min(1),
        ...snapshotFingerprint,
      })
      .strict(),
    independentRecovery: z
      .object({
        receiptSha256: digest,
        archiveSha256: digest,
        restoredSystemIdentifier: systemIdentifier,
        providerAccount: z.string().regex(/^akash1[0-9a-z]{38}$/),
        dseq: systemIdentifier,
        recoveryFailureDomainId: z.string().min(1),
        completedAt: timestamp,
        ...snapshotFingerprint,
      })
      .strict(),
  })
  .strict() satisfies z.ZodType<DatabaseCellAppliedRegistrationFacts>;

/** The existing private bank authenticates custody; hashes verify exact frozen bytes.
 * This envelope is not a success proof. The producer must validate typed artifact
 * contents, links and live observations before returning registration facts.
 */
export const DatabaseCellAppliedEvidenceBundleSchema = z
  .object({
    version: z.literal(1),
    nodeId: z.string().uuid(),
    environment: z.literal("production"),
    artifacts: z
      .array(
        z
          .object({
            kind: z.enum([
              "manual-cutover",
              "readmission",
              "source-parity",
              "scheduled-backup",
              "backup-archive-verification",
              "independent-recovery",
              "recovery-schema",
              "current-app-readiness",
              "backup-runtime",
              "recovery-database-metadata",
              "recovery-data-parity",
              "native-control-qualification",
              "schema-evolution",
              "role-budget-amendment",
            ]),
            mediaType: z.literal("application/json"),
            sha256: digest,
            bytesBase64: z
              .string()
              .min(4)
              .max(262144)
              .regex(
                /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
              ),
          })
          .strict()
      )
      .min(1)
      .max(16),
  })
  .strict()
  .superRefine((bundle, ctx) => {
    if (
      Buffer.byteLength(JSON.stringify(bundle), "utf8") > 256 * 1024 ||
      new Set(bundle.artifacts.map((a) => a.kind)).size !==
        bundle.artifacts.length
    )
      ctx.addIssue({
        code: "custom",
        message:
          "applied evidence bundle exceeds bounded unique artifact custody",
      });
    for (const artifact of bundle.artifacts) {
      const bytes = Buffer.from(artifact.bytesBase64, "base64");
      if (
        bytes.toString("base64") !== artifact.bytesBase64 ||
        createHash("sha256").update(bytes).digest("hex") !== artifact.sha256
      ) {
        ctx.addIssue({
          code: "custom",
          message: "applied evidence bytes differ from their frozen digest",
        });
        continue;
      }
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        const value: unknown = JSON.parse(text);
        if (!value || typeof value !== "object" || Array.isArray(value))
          throw new Error();
      } catch {
        ctx.addIssue({
          code: "custom",
          message: "applied evidence requires actual JSON object bytes",
        });
      }
    }
  }) satisfies z.ZodType<
  import("@/types/database-cell").DatabaseCellAppliedEvidenceBundle
>;

const evolutionFingerprint = z.object({
  copyHeader: z.string().min(1),
  rows: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  sha256Sum: digest,
  sha256Xor: digest,
});

/** Separate actual post-restore migration evidence; never rewrites frozen original parity. */
export function qualifyAppliedSchemaEvolution(input: unknown) {
  const value = z
    .object({
      version: z.literal(1),
      event: z.literal("poly_schema_evolution_applied"),
      nodeId: z.string().uuid(),
      environment: z.literal("production"),
      systemIdentifier,
      database: z.string(),
      targetAppSha: z.string().regex(/^[0-9a-f]{40}$/),
      fromMigrationCount: z.number().int().nonnegative().max(1023),
      toMigrationCount: z.number().int().positive().max(1024),
      startedAt: timestamp,
      completedAt: timestamp,
      migration: z.object({
        tag: z.string().regex(/^[0-9]+_[a-z0-9_]+$/),
        index: z.number().int().nonnegative(),
        when: z.number().int().positive(),
        sqlSha256: digest,
      }),
      newColumns: z
        .array(
          z.object({
            name: z.string().regex(/^[a-z_][a-z0-9_]*$/),
            type: z.string().min(1),
            notNull: z.boolean(),
            default: z.string().nullable(),
          })
        )
        .min(1)
        .max(16),
      oldDefinitionSha256Before: digest,
      oldDefinitionSha256After: digest,
      preservedData: z.object({
        relation: z.literal("public.execution_requests"),
        columns: z
          .array(z.string().regex(/^[a-z_][a-z0-9_]*$/))
          .min(1)
          .max(64),
        before: evolutionFingerprint,
        after: evolutionFingerprint,
      }),
      preservedJournal: z.object({
        rowCount: z.number().int().nonnegative(),
        method: z.literal("canonical-json-id-hash-created_at.v1"),
        beforeSha256: digest,
        afterSha256: digest,
      }),
      currentJournal: z.object({
        rowCount: z.number().int().positive(),
        method: z.literal("canonical-json-id-hash-created_at.v1"),
        sha256: digest,
      }),
      canonicalMigrator: z.object({
        lockKey: z.literal("0x436f676e6901"),
        exitCode: z.literal(0),
        receipt: z.object({
          bytesBase64: z.string().min(1).max(192000),
          sha256: digest,
        }),
      }),
    })
    .parse(input);
  const bytes = Buffer.from(
    value.canonicalMigrator.receipt.bytesBase64,
    "base64"
  );
  const marker = bytes.toString("utf8");
  const receipt = parseMigrationReceipt(marker);
  const latest = receipt?.applied.find(
    (row) => row.tag === value.migration.tag
  );
  if (
    bytes.toString("base64") !== value.canonicalMigrator.receipt.bytesBase64 ||
    createHash("sha256").update(bytes).digest("hex") !==
      value.canonicalMigrator.receipt.sha256 ||
    !receipt ||
    receipt.node !== "poly" ||
    receipt.declared.length !== value.toMigrationCount ||
    receipt.applied.length !== value.toMigrationCount ||
    new Set(receipt.declared).size !== receipt.declared.length ||
    receipt.declared.at(-1) !== value.migration.tag ||
    latest?.hash !== value.migration.sqlSha256 ||
    latest.appliedAtMs !== value.migration.when ||
    receipt.applied.filter((row) => row.tag === value.migration.tag).length !==
      1 ||
    value.toMigrationCount !== value.fromMigrationCount + 1 ||
    value.migration.index !== value.fromMigrationCount ||
    value.preservedJournal.rowCount !== value.fromMigrationCount ||
    value.currentJournal.rowCount !== value.toMigrationCount ||
    value.oldDefinitionSha256Before !== value.oldDefinitionSha256After ||
    value.preservedJournal.beforeSha256 !==
      value.preservedJournal.afterSha256 ||
    JSON.stringify(value.preservedData.before) !==
      JSON.stringify(value.preservedData.after) ||
    value.preservedData.before.copyHeader !==
      `COPY ${value.preservedData.relation} (${value.preservedData.columns.join(", ")}) FROM stdin;` ||
    new Set(value.preservedData.columns).size !==
      value.preservedData.columns.length ||
    new Set(value.newColumns.map((column) => column.name)).size !==
      value.newColumns.length ||
    value.newColumns.some((column) =>
      value.preservedData.columns.includes(column.name)
    ) ||
    Date.parse(value.startedAt) > Date.parse(value.completedAt)
  )
    throw new Error("applied_schema_evolution_receipt_chain_mismatch");
  return value;
}

const ROLE_BOUND_FIELDS = [
  "connectionLimit",
  "statementTimeoutMs",
  "lockTimeoutMs",
  "idleInTransactionTimeoutMs",
  "tempFileLimitMiB",
  "workMemMiB",
] as const;

export function roleBoundsEqual(
  left: readonly import("@/types/database-cell").DatabaseCellRoleBounds[],
  right: readonly import("@/types/database-cell").DatabaseCellRoleBounds[]
): boolean {
  if (left.length !== right.length) return false;
  const leftMap = new Map(left.map((role) => [role.name, role]));
  const rightMap = new Map(right.map((role) => [role.name, role]));
  if (leftMap.size !== left.length || rightMap.size !== right.length)
    return false;
  for (const [name, expected] of leftMap) {
    const actual = rightMap.get(name);
    if (
      !actual ||
      ROLE_BOUND_FIELDS.some((field) => actual[field] !== expected[field])
    )
      return false;
  }
  return true;
}

export function roleBoundsForBudgetProfile(
  appRole: string,
  serviceRole: string,
  profileName: import("@/types/database-cell").DatabaseCellBudgetProfileName,
  parsedBudgetProfiles: unknown
): import("@/types/database-cell").DatabaseCellRoleBounds[] {
  const profiles = parseDatabaseBudgetProfiles(parsedBudgetProfiles);
  const profile = profiles[profileName];
  return [
    {
      name: appRole,
      connectionLimit: profile.roles.app.connection_limit,
      statementTimeoutMs: profile.roles.app.statement_timeout_ms,
      lockTimeoutMs: profile.common.lock_timeout_ms,
      idleInTransactionTimeoutMs:
        profile.common.idle_in_transaction_session_timeout_ms,
      tempFileLimitMiB: profile.common.temp_file_limit_mib,
      workMemMiB: profile.common.work_mem_mib,
    },
    {
      name: serviceRole,
      connectionLimit: profile.roles.service.connection_limit,
      statementTimeoutMs: profile.roles.service.statement_timeout_ms,
      lockTimeoutMs: profile.common.lock_timeout_ms,
      idleInTransactionTimeoutMs:
        profile.common.idle_in_transaction_session_timeout_ms,
      tempFileLimitMiB: profile.common.temp_file_limit_mib,
      workMemMiB: profile.common.work_mem_mib,
    },
  ];
}

const observedRoleBounds = DatabaseCellRoleBoundsSchema.extend({
  canLogin: z.boolean(),
  roleReadOnly: z.boolean(),
}).strict();

export const RoleBudgetAmendmentStepSchema = z
  .object({
    sequence: z.number().int().positive(),
    amendedAt: timestamp,
    executionActor,
    approvalAuthority,
    delegationArtifact: z
      .object({
        mediaType: z.literal("application/json"),
        sha256: digest,
        bytesBase64: z.string().min(1).max(262144),
      })
      .strict(),
    priorBudgetProfile: databaseCellBudgetProfileSchema,
    amendedBudgetProfile: databaseCellBudgetProfileSchema,
    priorRoleBounds: z.array(DatabaseCellRoleBoundsSchema).length(2),
    amendedRoleBounds: z.array(DatabaseCellRoleBoundsSchema).length(2),
    priorRuntimePoolLimits: DatabaseCellRuntimePoolLimitsSchema.optional(),
    amendedRuntimePoolLimits: DatabaseCellRuntimePoolLimitsSchema.optional(),
    observedAfterApply: z.array(observedRoleBounds).length(2),
  })
  .strict() satisfies z.ZodType<
  import("@/types/database-cell").DatabaseCellRoleBudgetAmendmentStep
>;

export const RoleBudgetAmendmentArtifactSchema = z
  .object({
    version: z.literal(1),
    event: z.literal("database_cell_role_budget_amended"),
    nodeId: z.string().uuid(),
    nodeSlug: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
    environment: z.literal("production"),
    databaseName: z.string().regex(/^cogni_[a-z0-9_]+$/),
    appRole: z.string().min(1),
    serviceRole: z.string().min(1),
    systemIdentifier,
    amendments: z.array(RoleBudgetAmendmentStepSchema).min(1).max(64),
  })
  .strict() satisfies z.ZodType<
  import("@/types/database-cell").DatabaseCellRoleBudgetAmendmentArtifact
>;

/** Qualifies append-only day-2 role-budget amendments against injected budget profiles. */
export function qualifyAppliedRoleBudgetAmendment(
  raw: unknown,
  parsedBudgetProfiles: unknown,
  options?: { readonly nowMs?: number }
) {
  const artifact = RoleBudgetAmendmentArtifactSchema.parse(raw);
  const profiles = parseDatabaseBudgetProfiles(parsedBudgetProfiles);
  const base = `cogni_${artifact.nodeSlug.replaceAll("-", "_")}`;
  const suffix = artifact.databaseName.slice("cogni_".length);
  if (
    ![base, `${base}_production`].includes(artifact.databaseName) ||
    artifact.appRole !== `app_${suffix}` ||
    artifact.serviceRole !== `service_${suffix}`
  ) {
    throw new Error("applied_role_budget_amendment_identity_mismatch");
  }
  const nowMs = options?.nowMs ?? Date.now();
  const expectedNames = [artifact.appRole, artifact.serviceRole] as const;
  const mapRoles = <
    T extends {
      readonly name: string;
    },
  >(
    roles: readonly T[]
  ) => {
    const byName = new Map(roles.map((role) => [role.name, role]));
    if (byName.size !== 2 || expectedNames.some((name) => !byName.has(name))) {
      throw new Error("applied_role_budget_amendment_role_set_mismatch");
    }
    return byName;
  };
  for (let index = 0; index < artifact.amendments.length; index += 1) {
    const step = artifact.amendments[index];
    if (!step || step.sequence !== index + 1) {
      throw new Error("applied_role_budget_amendment_sequence_mismatch");
    }
    const capturedMs = Date.parse(step.approvalAuthority.capturedAt);
    const amendedMs = Date.parse(step.amendedAt);
    if (
      !Number.isFinite(capturedMs) ||
      !Number.isFinite(amendedMs) ||
      capturedMs > amendedMs ||
      amendedMs > nowMs + 5_000
    ) {
      throw new Error("applied_role_budget_amendment_chronology_invalid");
    }
    if (index > 0) {
      const prev = artifact.amendments[index - 1];
      if (!prev || Date.parse(prev.amendedAt) > amendedMs) {
        throw new Error("applied_role_budget_amendment_chronology_invalid");
      }
      if (
        step.priorBudgetProfile !== prev.amendedBudgetProfile ||
        !roleBoundsEqual(step.priorRoleBounds, prev.amendedRoleBounds) ||
        JSON.stringify(step.priorRuntimePoolLimits ?? null) !==
          JSON.stringify(prev.amendedRuntimePoolLimits ?? null)
      ) {
        throw new Error("applied_role_budget_amendment_chain_mismatch");
      }
    }
    const delegationBytes = Buffer.from(
      step.delegationArtifact.bytesBase64,
      "base64"
    );
    if (
      delegationBytes.toString("base64") !==
        step.delegationArtifact.bytesBase64 ||
      createHash("sha256").update(delegationBytes).digest("hex") !==
        step.delegationArtifact.sha256 ||
      step.delegationArtifact.sha256 !== step.approvalAuthority.delegationDigest
    ) {
      throw new Error("applied_role_budget_amendment_delegation_mismatch");
    }
    let decodedDelegation: unknown;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(
        delegationBytes
      );
      decodedDelegation = JSON.parse(text);
    } catch {
      throw new Error("applied_role_budget_amendment_delegation_invalid_json");
    }
    if (
      !decodedDelegation ||
      typeof decodedDelegation !== "object" ||
      Array.isArray(decodedDelegation)
    ) {
      throw new Error("applied_role_budget_amendment_delegation_invalid_json");
    }
    const priorRoles = mapRoles(step.priorRoleBounds);
    const amendedRoles = mapRoles(step.amendedRoleBounds);
    const observedRoles = mapRoles(step.observedAfterApply);
    for (const name of expectedNames) {
      const prior = priorRoles.get(name);
      const amended = amendedRoles.get(name);
      const observed = observedRoles.get(name);
      if (
        !prior ||
        !amended ||
        !observed ||
        amended.connectionLimit < prior.connectionLimit ||
        !observed.canLogin ||
        observed.roleReadOnly ||
        ROLE_BOUND_FIELDS.some((field) => observed[field] !== amended[field])
      ) {
        throw new Error("applied_role_budget_amendment_bounds_mismatch");
      }
    }
    const expectedBounds = roleBoundsForBudgetProfile(
      artifact.appRole,
      artifact.serviceRole,
      step.amendedBudgetProfile,
      profiles
    );
    if (!roleBoundsEqual(step.amendedRoleBounds, expectedBounds)) {
      throw new Error("applied_role_budget_amendment_profile_mismatch");
    }
    const pools = step.amendedRuntimePoolLimits;
    if (pools) {
      const appCap = amendedRoles.get(artifact.appRole)?.connectionLimit ?? 0;
      const serviceCap =
        amendedRoles.get(artifact.serviceRole)?.connectionLimit ?? 0;
      if (
        2 * pools.app + 2 > appCap ||
        2 * (pools.service + pools.read + 1) + 1 > serviceCap
      ) {
        throw new Error("applied_role_budget_amendment_overlap_exceeded");
      }
    }
  }
  const initialStep = artifact.amendments[0];
  const latestStep = artifact.amendments[artifact.amendments.length - 1];
  if (!initialStep || !latestStep) {
    throw new Error("applied_role_budget_amendment_empty");
  }
  return {
    ...artifact,
    initialStep,
    latestStep,
  };
}
