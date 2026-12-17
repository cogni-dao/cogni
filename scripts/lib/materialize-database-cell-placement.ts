// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@scripts/lib/materialize-database-cell-placement`
 * Purpose: Derive scoped cell projections from an audited allocation binding and private component custody.
 * Scope: Validates JSON and composes values; does not query providers, mutate databases, or publish secrets.
 * Invariants: Current custody owns applied connection bytes; receipts retain admission/data history. Readiness never publishes or changes DSNs.
 * Side-effects: IO (CLI stdin/stdout)
 * Links: https://cognidao.org/knowledge/secrets-management, shared/secrets/database-cell-binding.data.ts
 * @internal
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  composeDatabaseCellDsn,
  DatabaseCellAppliedCustodySchema,
  DatabaseCellBootstrapKitSchema,
  DatabaseCellLogicalProbeFunctionSchema,
  DatabaseCellRoleBoundsSchema,
  DatabaseRecoveryCellAdminBindingSchema,
  DatabaseRecoveryCellProbeBindingSchema,
  DatabaseRecoveryCellReadmitBindingSchema,
  parseDatabaseBudgetProfiles,
} from "../../nodes/operator/app/src/shared/secrets/database-cell-binding.data";
import {
  AppliedDatabaseCellReceiptSchema,
  DatabaseCellAppliedEvidenceBundleSchema,
  DatabaseCellNativeControlObservationSchema,
  qualifyAppliedRoleBudgetAmendment,
  roleBoundsEqual,
} from "../../nodes/operator/app/src/shared/secrets/database-cell-placement.data";
import type { DatabaseCellRoleBounds } from "../../nodes/operator/app/src/types/database-cell";

function loadBudgetProfiles(override?: unknown) {
  if (override !== undefined) return parseDatabaseBudgetProfiles(override);
  const file = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../infra/database-budget-profiles.yaml"
  );
  return parseDatabaseBudgetProfiles(parseYaml(readFileSync(file, "utf8")));
}

function qualifyBundleRoleBudgetAmendment(
  bundle: z.infer<typeof DatabaseCellAppliedEvidenceBundleSchema>,
  budgetProfiles?: unknown
) {
  const amendmentArtifacts = bundle.artifacts.filter(
    (artifact) => artifact.kind === "role-budget-amendment"
  );
  if (amendmentArtifacts.length === 0) return null;
  const artifact = amendmentArtifacts[0];
  if (amendmentArtifacts.length !== 1 || !artifact) {
    throw new Error("ambiguous role budget amendment artifact");
  }
  const parsedJson: unknown = JSON.parse(
    Buffer.from(artifact.bytesBase64, "base64").toString("utf8")
  );
  const qualified = qualifyAppliedRoleBudgetAmendment(
    parsedJson,
    loadBudgetProfiles(budgetProfiles)
  );
  if (
    qualified.nodeId !== bundle.nodeId ||
    qualified.environment !== "production"
  ) {
    throw new Error("role budget amendment leaves owned bundle identity");
  }
  return { artifact, qualified };
}

const InputSchema = z
  .object({
    receipt: AppliedDatabaseCellReceiptSchema,
    kit: DatabaseCellBootstrapKitSchema,
    backupEncryptionKey: z.string().regex(/^[0-9a-f]{64}$/),
    requireApplied: z.boolean().optional(),
  })
  .strict();

const AppliedInputSchema = z
  .object({
    receipt: AppliedDatabaseCellReceiptSchema,
    custody: DatabaseCellAppliedCustodySchema,
    controlMaterial: z
      .object({ actuatorDsn: z.string().url(), readmitDsn: z.string().url() })
      .strict()
      .optional(),
    evidenceBundle: DatabaseCellAppliedEvidenceBundleSchema.optional(),
    requireApplied: z.boolean().optional(),
  })
  .strict();

export function projectDatabaseCellPlacement(input: unknown) {
  if (typeof input === "object" && input !== null && "custody" in input) {
    const {
      receipt,
      custody,
      requireApplied,
      controlMaterial,
      evidenceBundle,
    } = AppliedInputSchema.parse(input);

    const b = receipt.binding;
    // Current custody owns connection bytes. The cutover receipt owns retained-state history.
    const currentEndpoint = new URL(custody.app.dsn);
    if (
      !receipt.registration ||
      b.phase !== "applied" ||
      b.environment !== "production" ||
      receipt.allocationEnvironment !== "production" ||
      b.nodeId !== custody.nodeId ||
      b.nodeSlug !== custody.nodeSlug ||
      b.sourceSha !== undefined ||
      JSON.stringify(b.manualProvenance) !==
        JSON.stringify(custody.manualProvenance) ||
      b.appliedSdlHash !== custody.manualProvenance.managedSdlSha256 ||
      receipt.targetBuildSha !== custody.targetBuildSha ||
      b.databaseName !== custody.databaseName ||
      b.appRole !== custody.appRole ||
      b.serviceRole !== custody.serviceRole ||
      b.budgetProfile !== custody.budgetProfile ||
      currentEndpoint.port !== new URL(custody.service.dsn).port ||
      (custody.readOnlyProbe !== undefined &&
        currentEndpoint.port !== new URL(custody.readOnlyProbe.dsn).port) ||
      receipt.registration.migrationConsumer !== custody.migration.kind ||
      receipt.registration.tlsTrustKind !== custody.tls.kind ||
      JSON.stringify(receipt.registration.runtimePoolLimits) !==
        JSON.stringify(custody.runtimePoolLimits) ||
      receipt.registration.roleBudgetAmendmentReceiptSha256 !==
        custody.budgetAmendment?.receiptSha256 ||
      receipt.registration.roleBudgetAmendmentSequence !==
        custody.budgetAmendment?.sequence
    )
      throw new Error(
        "applied consumer custody differs from audited current binding"
      );
    if (evidenceBundle) {
      const amendmentArtifact = evidenceBundle.artifacts.find(
        (entry) => entry.kind === "role-budget-amendment"
      );
      if (
        Boolean(amendmentArtifact) !== Boolean(custody.budgetAmendment) ||
        (amendmentArtifact &&
          amendmentArtifact.sha256 !== custody.budgetAmendment?.receiptSha256)
      ) {
        throw new Error(
          "applied role-budget amendment bundle differs from current custody"
        );
      }
    }
    const migrationDsn =
      custody.migration.kind === "app-database-url"
        ? custody.app.dsn
        : custody.migration.dsn;
    if (
      (custody.migration.kind === "app-database-url" &&
        b.migrationRole !== undefined) ||
      (custody.migration.kind === "dedicated-migration-url" &&
        (b.migrationRole !==
          decodeURIComponent(new URL(migrationDsn).username) ||
          currentEndpoint.port !== new URL(migrationDsn).port))
    )
      throw new Error(
        "applied migration consumer differs from audited binding"
      );
    const sha = (value: string) =>
      createHash("sha256").update(value).digest("hex");
    const publicValues = {
      DATABASE_URL: custody.app.dsn,
      DATABASE_SERVICE_URL: custody.service.dsn,
      DATABASE_MIGRATION_URL: migrationDsn,
      ...(custody.tls.kind === "private-ca"
        ? { DATABASE_SSL_CA_CERT: custody.tls.caCertificate }
        : {}),
    };
    const control = b.nativeControl;
    if (
      JSON.stringify(control) !==
      JSON.stringify(custody.nativeControl?.provenance)
    )
      throw new Error(
        "registered native control differs from current owned custody"
      );
    let nativeProjection:
      | {
          probe: z.infer<typeof DatabaseRecoveryCellProbeBindingSchema>;
          admin: z.infer<typeof DatabaseRecoveryCellAdminBindingSchema>;
          readmit: z.infer<typeof DatabaseRecoveryCellReadmitBindingSchema>;
        }
      | undefined;
    if (control && controlMaterial && evidenceBundle) {
      const artifact = evidenceBundle.artifacts.find(
        (entry) => entry.kind === "native-control-qualification"
      );
      if (
        !artifact ||
        artifact.sha256 !== control.qualificationReceiptSha256 ||
        evidenceBundle.nodeId !== b.nodeId ||
        evidenceBundle.environment !== b.environment
      )
        throw new Error("actual native control qualification bytes required");
      const qualified = DatabaseCellNativeControlObservationSchema.parse(
        JSON.parse(Buffer.from(artifact.bytesBase64, "base64").toString("utf8"))
      );
      const fingerprints = (
        values: readonly { signature: string; definitionSha256: string }[]
      ) =>
        JSON.stringify(
          [...values]
            .map(({ signature, definitionSha256 }) => ({
              signature,
              definitionSha256,
            }))
            .sort((a, b) => a.signature.localeCompare(b.signature))
        );
      if (
        qualified.observedAt !== control.qualifiedAt ||
        qualified.installedAt !== control.installedAt ||
        qualified.nodeId !== b.nodeId ||
        qualified.nodeSlug !== b.nodeSlug ||
        qualified.environment !== b.environment ||
        qualified.systemIdentifier !== b.systemIdentifier ||
        qualified.databaseName !== b.databaseName ||
        qualified.allocationReceiptId !== b.receiptId ||
        qualified.dseq !== b.dseq ||
        qualified.providerAccount !== b.providerAccount ||
        qualified.reviewedSourceSha !== control.reviewedSourceSha ||
        qualified.migrationManifestSha256 !== control.migrationManifestSha256 ||
        qualified.admission.manualPacketSha256 !==
          receipt.registration.manualCutoverPacketSha256 ||
        qualified.admission.readmissionReceiptSha256 !==
          receipt.registration.readmissionReceiptId ||
        qualified.logicalProbeFunction.definitionSha256 !==
          control.logicalProbeDefinitionSha256 ||
        fingerprints(qualified.requiredFunctions) !==
          fingerprints(control.functions)
      )
        throw new Error(
          "native control receipt differs from registered immutable installation"
        );
      if (!custody.nativeControl || !custody.readOnlyProbe || !b.probeRole)
        throw new Error(
          "qualified native logical and control probe custody required"
        );
      const common = {
        version: 2 as const,
        scope: "dedicated-cell" as const,
        nodeId: b.nodeId,
        nodeSlug: b.nodeSlug,
        environment: b.environment,
        databaseName: b.databaseName,
        probeRole: b.probeRole,
        systemIdentifier: b.systemIdentifier,
        substrateHost: b.failureDomainId,
        targetBuildSha: receipt.targetBuildSha,
        endpoint: { host: b.endpoint.host, port: b.endpoint.port },
        allocationReceiptId: b.receiptId,
        dseq: b.dseq,
        providerAccount: b.providerAccount,
        controlDatabaseName: "postgres" as const,
        nativeControl: control,
        tlsTrustKind: custody.tls.kind,
        ...(custody.tls.kind === "private-ca"
          ? { tlsCaCertificate: custody.tls.caCertificate }
          : {}),
      };
      nativeProjection = {
        probe: DatabaseRecoveryCellProbeBindingSchema.parse({
          ...common,
          dsn: custody.nativeControl.probe.dsn,
          logicalProbeDsn: custody.readOnlyProbe.dsn,
          logicalProbeCustody: {
            ...custody.readOnlyProbe.custodyRef,
            dsnSha256: sha(custody.readOnlyProbe.dsn),
          },
          logicalProbeFunction: DatabaseCellLogicalProbeFunctionSchema.parse(
            qualified.logicalProbeFunction
          ),
        }),
        admin: DatabaseRecoveryCellAdminBindingSchema.parse({
          ...common,
          dsn: controlMaterial.actuatorDsn,
        }),
        readmit: DatabaseRecoveryCellReadmitBindingSchema.parse({
          ...common,
          dsn: controlMaterial.readmitDsn,
        }),
      };
    }
    if (requireApplied && !nativeProjection)
      throw new Error(
        "manual cell placement activation requires real reviewed native control projections"
      );
    return {
      privatePlan: publicValues,
      publicValues,
      logicalProbeDsn: custody.readOnlyProbe?.dsn ?? null,
      ...(custody.runtimePoolLimits
        ? { runtimePoolLimits: custody.runtimePoolLimits }
        : {}),
      probe: nativeProjection?.probe ?? null,
      admin: nativeProjection?.admin ?? null,
      readmit: nativeProjection?.readmit ?? null,
      retireSourceBinding: nativeProjection
        ? {
            nodeId: b.nodeId,
            environment: b.environment,
            systemIdentifier: receipt.registration.sourceSystemIdentifier,
          }
        : null,
      backup: null,
    };
  }
  return projectBootstrapPlacement(input);
}

function projectBootstrapPlacement(input: unknown) {
  const { receipt, kit, backupEncryptionKey, requireApplied } =
    InputSchema.parse(input);
  if (receipt.registration)
    throw new Error(
      "audited manual cells require actual applied consumer custody"
    );
  const binding = receipt.binding;
  if (requireApplied && binding.phase !== "applied") {
    throw new Error(
      "declared cell placement requires its applied audited binding"
    );
  }
  const lane = kit.logicalDatabases.find(
    (value) => value.environment === binding.environment
  );
  if (
    !lane ||
    binding.nodeId !== kit.nodeId ||
    binding.nodeSlug !== kit.nodeSlug ||
    receipt.allocationEnvironment !== kit.environment ||
    binding.sourceSha !== kit.sourceSha ||
    receipt.targetBuildSha !== lane.sourceSha ||
    binding.databaseName !== lane.databaseName ||
    binding.appRole !== lane.appRole ||
    binding.serviceRole !== lane.serviceRole ||
    binding.migrationRole !== lane.migrationRole ||
    binding.probeRole !== lane.probeRole ||
    binding.budgetProfile !== lane.budgetProfile ||
    binding.endpoint.tlsCertificateSha256 !==
      createHash("sha256").update(kit.tlsCertificate).digest("hex")
  ) {
    throw new Error("cell custody differs from the audited allocation binding");
  }
  if (
    binding.environment !== "production" ||
    receipt.allocationEnvironment !== "production"
  ) {
    throw new Error("cross-environment cell control is not enabled");
  }
  // The existing client requires measured DNS plus the unique CA supplied before
  // Node starts. A ready receipt with verify-ca remains private prestage only.
  if (binding.endpoint.tlsMode !== "verify-full") {
    throw new Error("cell endpoint has not completed strict DNS TLS sealing");
  }
  const url = (role: string, password: string, database: string) =>
    composeDatabaseCellDsn(binding.endpoint, database, role, password);
  const common = {
    scope: "dedicated-cell" as const,
    nodeId: binding.nodeId,
    nodeSlug: binding.nodeSlug,
    environment: binding.environment,
    databaseName: binding.databaseName,
    probeRole: binding.probeRole,
    systemIdentifier: binding.systemIdentifier,
    substrateHost: binding.failureDomainId,
    sourceSha: binding.sourceSha,
    targetBuildSha: receipt.targetBuildSha,
    endpoint: {
      host: binding.endpoint.host,
      port: binding.endpoint.port,
    },
    tlsCaCertificate: kit.tlsCaCertificate,
  };
  const probe = DatabaseRecoveryCellProbeBindingSchema.parse({
    ...common,
    dsn: url(lane.probeRole, lane.probePassword, lane.databaseName),
  });
  const admin = DatabaseRecoveryCellAdminBindingSchema.parse({
    ...common,
    dsn: url("database_reliability_actuator", kit.actuatorPassword, "postgres"),
  });
  const readmit = DatabaseRecoveryCellReadmitBindingSchema.parse({
    ...common,
    dsn: url(
      "database_reliability_readmitter",
      kit.readmitPassword,
      "postgres"
    ),
  });
  const publicValues = {
    DATABASE_URL: url(lane.appRole, lane.appPassword, lane.databaseName),
    DATABASE_SERVICE_URL: url(
      lane.serviceRole,
      lane.servicePassword,
      lane.databaseName
    ),
    DATABASE_MIGRATION_URL: url(
      lane.migrationRole,
      lane.migrationPassword,
      lane.databaseName
    ),
    DATABASE_SSL_CA_CERT: kit.tlsCaCertificate,
  };
  return {
    privatePlan: publicValues,
    // No public writer may consume privatePlan on readiness alone.
    publicValues: binding.phase === "applied" ? publicValues : null,
    logicalProbeDsn: binding.phase === "applied" ? probe.dsn : null,
    probe,
    admin,
    readmit,
    retireSourceBinding: null,
    backup: {
      version: 1,
      nodeId: binding.nodeId,
      environment: binding.environment,
      databaseName: binding.databaseName,
      systemIdentifier: binding.systemIdentifier,
      dsn: url(lane.backupRole, lane.backupPassword, lane.databaseName),
      tlsCaCertificate: kit.tlsCaCertificate,
      encryptionKey: backupEncryptionKey,
    },
  };
}

/** Explicit owner-only phase: component material, never native installation or activation. */
export function composeDatabaseCellControlComponents(input: unknown) {
  const value = AppliedInputSchema.extend({
    actuatorPassword: z.string().regex(/^[0-9a-f]{64}$/),
    readmitPassword: z.string().regex(/^[0-9a-f]{64}$/),
  })
    .strict()
    .parse(input);
  if (value.actuatorPassword === value.readmitPassword)
    throw new Error("control roles require distinct generated credentials");
  projectDatabaseCellPlacement({
    receipt: value.receipt,
    custody: value.custody,
  });
  const { receipt, custody } = value;
  if (custody.nativeControl || receipt.binding.nativeControl)
    throw new Error("installed control custody cannot be reminted");
  if (!custody.readOnlyProbe)
    throw new Error("actual scoped logical probe custody required");
  const probe = new URL(custody.readOnlyProbe.dsn);
  probe.pathname = "/postgres";
  const endpoint = receipt.binding.endpoint;
  return {
    nodeId: custody.nodeId,
    nodeSlug: custody.nodeSlug,
    environment: custody.environment,
    components: [
      {
        service: `${custody.nodeSlug}-database-recovery-probe`,
        key: "DATABASE_CELL_CONTROL_PROBE_URL",
        value: probe.href,
      },
      {
        service: `${custody.nodeSlug}-database-cell-actuator`,
        key: "DATABASE_CELL_ACTUATOR_PASSWORD",
        value: value.actuatorPassword,
      },
      {
        service: `${custody.nodeSlug}-database-cell-actuator`,
        key: "DATABASE_CELL_ACTUATOR_URL",
        value: composeDatabaseCellDsn(
          endpoint,
          "postgres",
          "database_reliability_actuator",
          value.actuatorPassword
        ),
      },
      {
        service: `${custody.nodeSlug}-database-cell-readmitter`,
        key: "DATABASE_CELL_READMIT_PASSWORD",
        value: value.readmitPassword,
      },
      {
        service: `${custody.nodeSlug}-database-cell-readmitter`,
        key: "DATABASE_CELL_READMIT_URL",
        value: composeDatabaseCellDsn(
          endpoint,
          "postgres",
          "database_reliability_readmitter",
          value.readmitPassword
        ),
      },
    ],
  };
}

/** Target probe bytes come from owned custody, with its existing canonical password. */
export function validateAppliedDatabaseCellProbeCustody(input: unknown) {
  const value = z
    .object({
      custody: DatabaseCellAppliedCustodySchema,
      password: z.string().min(1),
    })
    .strict()
    .parse(input);
  const derived = composeDatabaseCellDsn(
    {
      host: value.custody.canonicalEndpointHost,
      port: Number(new URL(value.custody.app.dsn).port),
    },
    value.custody.databaseName,
    `probe_${value.custody.databaseName.slice("cogni_".length)}`,
    value.password
  );
  if (
    !value.custody.readOnlyProbe ||
    value.custody.readOnlyProbe.dsn !== derived
  )
    throw new Error(
      "target probe differs from its canonical component password"
    );
  return value.custody;
}

const ProbeQualificationSchema = z
  .object({
    version: z.literal(1),
    nodeId: z.string().uuid(),
    nodeSlug: z.string().min(1),
    environment: z.literal("production"),
    cogniKey: z.string().min(1),
    allocationReceiptId: z.string().uuid(),
    dseq: z.string().regex(/^[0-9]+$/),
    providerAccount: z.string().regex(/^akash1[0-9a-z]{38}$/),
    systemIdentifier: z.string().regex(/^[0-9]+$/),
    targetBuildSha: z.string().regex(/^[0-9a-f]{40}$/),
    manualCutoverPacketSha256: z.string().regex(/^[0-9a-f]{64}$/),
    readmissionReceiptId: z.string().min(1),
    probeDsnSha256: z.string().regex(/^[0-9a-f]{64}$/),
    observedFactsSha256: z.string().regex(/^[0-9a-f]{64}$/),
    observedAt: z.string().datetime({ offset: true }),
    qualificationSha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

/** Authenticate the readonly actor result against the same immutable owned packet bytes. */
export function validateAppliedDatabaseCellProbeQualification(
  input: unknown,
  options?: { readonly budgetProfiles?: unknown }
) {
  const value = z
    .object({
      custody: DatabaseCellAppliedCustodySchema,
      bundle: DatabaseCellAppliedEvidenceBundleSchema,
      qualification: ProbeQualificationSchema,
      reference: z
        .object({
          nodeId: z.string().uuid(),
          cogniKey: z.string().min(1),
          manualCutoverPacketSha256: z.string().regex(/^[0-9a-f]{64}$/),
          readmissionReceiptId: z.string().regex(/^[0-9a-f]{64}$/),
        })
        .strict(),
    })
    .strict()
    .parse(input);
  const { qualificationSha256, ...core } = value.qualification;
  const sha = (data: string) => createHash("sha256").update(data).digest("hex");
  const packets = value.bundle.artifacts.filter(
    (artifact) =>
      artifact.kind === "manual-cutover" &&
      artifact.sha256 === value.reference.manualCutoverPacketSha256
  );
  const readmits = value.bundle.artifacts.filter(
    (artifact) =>
      artifact.kind === "readmission" &&
      artifact.sha256 === value.reference.readmissionReceiptId
  );
  if (packets.length !== 1 || readmits.length !== 1 || !packets[0])
    throw new Error(
      "immutable probe qualification references absent or ambiguous"
    );
  const packet = z
    .object({
      nodeId: z.string().uuid(),
      nodeSlug: z.string(),
      environment: z.literal("production"),
      primary: z.object({
        allocationReceiptId: z.string().uuid(),
        systemIdentifier: z.string(),
      }),
      sourceFence: z.object({ systemIdentifier: z.string() }),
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
    })
    .parse(
      JSON.parse(Buffer.from(packets[0].bytesBase64, "base64").toString("utf8"))
    );
  const amendment = qualifyBundleRoleBudgetAmendment(
    value.bundle,
    options?.budgetProfiles
  );
  if (Boolean(amendment) !== Boolean(value.custody.budgetAmendment)) {
    throw new Error(
      "role-budget amendment custody differs from immutable evidence bundle"
    );
  }
  if (amendment && value.custody.budgetAmendment) {
    const latest = amendment.qualified.latestStep;
    if (
      amendment.qualified.nodeId !== value.custody.nodeId ||
      amendment.qualified.nodeSlug !== value.custody.nodeSlug ||
      amendment.qualified.databaseName !== value.custody.databaseName ||
      amendment.qualified.appRole !== value.custody.appRole ||
      amendment.qualified.serviceRole !== value.custody.serviceRole ||
      amendment.qualified.systemIdentifier !==
        packet.primary.systemIdentifier ||
      (packet.preservedRoleBounds &&
        !roleBoundsEqual(
          amendment.qualified.initialStep.priorRoleBounds,
          packet.preservedRoleBounds.roles
        )) ||
      value.custody.budgetAmendment.receiptSha256 !==
        amendment.artifact.sha256 ||
      value.custody.budgetAmendment.sequence !== latest.sequence ||
      value.custody.budgetAmendment.amendedAt !== latest.amendedAt ||
      value.custody.budgetAmendment.priorBudgetProfile !==
        latest.priorBudgetProfile ||
      value.custody.budgetProfile !== latest.amendedBudgetProfile ||
      !roleBoundsEqual(value.custody.budget.roles, latest.amendedRoleBounds) ||
      JSON.stringify(value.custody.runtimePoolLimits ?? null) !==
        JSON.stringify(latest.amendedRuntimePoolLimits ?? null)
    ) {
      throw new Error(
        "role-budget amendment evidence differs from current custody"
      );
    }
  }
  const age = Date.now() - Date.parse(core.observedAt);
  if (
    !value.custody.readOnlyProbe ||
    qualificationSha256 !== sha(JSON.stringify(core)) ||
    age < -5000 ||
    age > 60000 ||
    core.nodeId !== value.reference.nodeId ||
    core.nodeId !== value.custody.nodeId ||
    core.nodeId !== value.bundle.nodeId ||
    core.nodeId !== packet.nodeId ||
    core.nodeSlug !== value.custody.nodeSlug ||
    core.nodeSlug !== packet.nodeSlug ||
    core.cogniKey !== value.reference.cogniKey ||
    core.manualCutoverPacketSha256 !==
      value.reference.manualCutoverPacketSha256 ||
    core.readmissionReceiptId !== value.reference.readmissionReceiptId ||
    core.allocationReceiptId !== packet.primary.allocationReceiptId ||
    core.systemIdentifier !== packet.primary.systemIdentifier ||
    core.systemIdentifier === packet.sourceFence.systemIdentifier ||
    core.targetBuildSha !== value.custody.targetBuildSha ||
    core.probeDsnSha256 !== sha(value.custody.readOnlyProbe.dsn)
  )
    throw new Error(
      "readonly probe qualification differs from immutable target custody"
    );
  return value.qualification;
}

/** Validate owned evidence bundle envelope plus any appended role-budget amendment. */
export function validateAppliedDatabaseCellEvidenceBundle(
  input: unknown,
  options?: { readonly budgetProfiles?: unknown }
) {
  const bundle = DatabaseCellAppliedEvidenceBundleSchema.parse(input);
  qualifyBundleRoleBudgetAmendment(bundle, options?.budgetProfiles);
  return bundle;
}

/** Initial private inputs are typed owned custody/artifact bytes, never APPLIED history. */
export function validateAppliedDatabaseCellInput(
  input: unknown,
  nodeSlug: string,
  nodeId: string,
  key: string,
  options?: { readonly budgetProfiles?: unknown }
) {
  z.string().uuid().parse(nodeId);
  if (key === "DATABASE_CELL_APPLIED_CUSTODY_JSON") {
    const custody = DatabaseCellAppliedCustodySchema.parse(input);
    if (
      custody.nodeSlug !== nodeSlug ||
      custody.nodeId !== nodeId ||
      custody.environment !== "production"
    )
      throw new Error("applied input owner mismatch");
    return custody;
  }
  if (key !== "DATABASE_CELL_APPLIED_EVIDENCE_BUNDLE_JSON")
    throw new Error("unsupported applied input key");
  const bundle = DatabaseCellAppliedEvidenceBundleSchema.parse(input);
  const artifacts = bundle.artifacts.filter(
    (artifact) => artifact.kind === "manual-cutover"
  );
  if (bundle.nodeId !== nodeId || artifacts.length !== 1 || !artifacts[0])
    throw new Error("applied evidence owner absent or ambiguous");
  const packet = z
    .object({
      nodeId: z.string().uuid(),
      nodeSlug: z.string(),
      environment: z.literal("production"),
      primary: z
        .object({
          systemIdentifier: z.string(),
        })
        .optional(),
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
    })
    .parse(
      JSON.parse(
        Buffer.from(artifacts[0].bytesBase64, "base64").toString("utf8")
      )
    );
  if (packet.nodeId !== nodeId || packet.nodeSlug !== nodeSlug)
    throw new Error("applied evidence owner mismatch");
  const amendment = qualifyBundleRoleBudgetAmendment(
    bundle,
    options?.budgetProfiles
  );
  if (
    amendment &&
    (amendment.qualified.nodeId !== nodeId ||
      amendment.qualified.nodeSlug !== nodeSlug ||
      (packet.primary?.systemIdentifier &&
        amendment.qualified.systemIdentifier !==
          packet.primary.systemIdentifier) ||
      (packet.preservedRoleBounds &&
        !roleBoundsEqual(
          amendment.qualified.initialStep.priorRoleBounds,
          packet.preservedRoleBounds.roles
        )))
  ) {
    throw new Error("applied role-budget amendment owner mismatch");
  }
  return bundle;
}

if (process.argv[1]?.endsWith("materialize-database-cell-placement.ts")) {
  try {
    process.stdout.write(
      JSON.stringify(
        process.argv[2] === "--validate-applied-input"
          ? validateAppliedDatabaseCellInput(
              JSON.parse(readFileSync(0, "utf8")),
              process.argv[3] ?? "",
              process.argv[4] ?? "",
              process.argv[5] ?? ""
            )
          : process.argv[2] === "--validate-probe-custody"
            ? validateAppliedDatabaseCellProbeCustody(
                JSON.parse(readFileSync(0, "utf8"))
              )
            : process.argv[2] === "--validate-probe-qualification"
              ? validateAppliedDatabaseCellProbeQualification(
                  JSON.parse(readFileSync(0, "utf8"))
                )
              : process.argv[2] === "--control-components"
                ? composeDatabaseCellControlComponents(
                    JSON.parse(readFileSync(0, "utf8"))
                  )
                : process.argv[2] === "--validate-evidence"
                  ? validateAppliedDatabaseCellEvidenceBundle(
                      JSON.parse(readFileSync(0, "utf8"))
                    )
                  : process.argv[2] === "--validate-applied-custody"
                    ? DatabaseCellAppliedCustodySchema.parse(
                        JSON.parse(readFileSync(0, "utf8"))
                      )
                    : projectDatabaseCellPlacement(
                        JSON.parse(readFileSync(0, "utf8"))
                      )
      )
    );
  } catch {
    process.stderr.write("cell placement refused invalid audited custody\n");
    process.exitCode = 1;
  }
}
