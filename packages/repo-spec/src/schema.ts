// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/repo-spec/schema`
 * Purpose: Zod schemas and derived types for .cogni/repo-spec.yaml validation.
 * Scope: Validates governance-managed payment, governance schedule, and activity ledger configuration structures. Does not enforce chain/token values (chain validation happens in accessor layer via chainId parameter).
 * Invariants: EVM address format required; activity sources require source_refs. REPO_SPEC_AUTHORITY — single canonical schema definition.
 * Side-effects: none
 * Links: .cogni/repo-spec.yaml, https://node-template.cognidao.org/knowledge/node-sovereignty-contract
 * @public
 */

import { RETIRED_SECRET_REFS_MESSAGE } from "@cogni/node-declarations";
import { z } from "zod";

/**
 * Schema for payments_in.credits_topup configuration.
 * Validates inbound payment settings structure.
 */
export const creditsTopupSpecSchema = z.object({
  /** Payment provider identifier (e.g., "cogni-usdc-backend-v1") */
  provider: z.string().min(1, "Provider must be a non-empty string"),

  /** EVM address receiving inbound payments (DAO wallet) */
  receiving_address: z
    .string()
    .regex(
      /^0x[a-fA-F0-9]{40}$/,
      "Receiving address must be a valid EVM address (0x + 40 hex chars)"
    ),

  /** Optional: Informational list of chain names (not enforced by schema) */
  allowed_chains: z.array(z.string()).optional(),

  /** Optional: Informational list of token names (not enforced by schema) */
  allowed_tokens: z.array(z.string()).optional(),

  /**
   * Purchase-side price markup multiplier (governance config; was env USER_PRICE_MARKUP_FACTOR).
   * Drives the OpenRouter top-up amount and the 0xSplits allocation (DAO margin).
   * Default is tuned for a 95% provider top-up / 5% DAO Split margin with a 5% provider fee:
   * 1 / (0.95 top-up share × 0.95 fee complement). Distinct from spend-side LLM markup.
   */
  markup_factor: z.number().min(1.0).default(1.10803324099723),

  /**
   * Fraction of purchased credits minted as a system-tenant (DAO) bonus (0–1).
   * Default 0 = no system-account credit increase (the DAO earns USDC margin via the
   * Split, not free minted AI credits). New nodes inherit 0; a node opts back in explicitly.
   */
  revenue_share: z.number().min(0).max(1).default(0),
});

export type CreditsTopupSpec = z.infer<typeof creditsTopupSpecSchema>;

const evmAddressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, "Invalid EVM address");

/**
 * Schema for a single governance schedule entry.
 * Each schedule triggers an agent run with a 1-word entrypoint — the sandbox agent
 * by default, or the catalog graph named by `graph` (task.5282).
 * Invariants: Charter must be unique per config; cron must be 5 fields; entrypoint must be 1 token (no spaces);
 *   `graph` requires `model` (a graph run needs an explicit platform model id — there is no safe default).
 */
export const governanceScheduleSchema = z
  .object({
    /** Charter name (e.g., COMMUNITY, ENGINEERING, SUSTAINABILITY, GOVERN) */
    charter: z.string().min(1, "Charter must be non-empty"),
    /** 5-field cron expression (minute hour day month weekday) */
    cron: z
      .string()
      .regex(
        /^(\S+\s+){4}\S+$/,
        "Cron must be a 5-field expression (minute hour day month weekday)"
      ),
    /** IANA timezone (defaults to UTC) */
    timezone: z.string().default("UTC"),
    /** Trigger word sent to the agent (single token, no spaces) */
    entrypoint: z
      .string()
      .regex(/^\S+$/, "Entrypoint must be a single token (no spaces)"),
    /**
     * Optional namespaced graph id (`<provider>:<name>`, e.g. `langgraph:work-prioritizer`).
     * Absent → the sandbox agent (`sandbox:openclaw`), byte-for-byte the pre-existing behavior.
     * Ignored for LEDGER_INGEST (that charter always runs the epoch-collect workflow).
     */
    graph: z
      .string()
      .regex(
        /^[a-z][a-z0-9-]*:[A-Za-z0-9][A-Za-z0-9._-]*$/,
        "graph must be a namespaced graph id: '<provider>:<name>' (e.g. langgraph:work-prioritizer)"
      )
      .optional(),
    /** Platform (LiteLLM) model id the `graph` run uses. Required when `graph` is set. */
    model: z.string().min(1).optional(),
  })
  .superRefine((entry, ctx) => {
    if (entry.graph !== undefined && entry.model === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["model"],
        message: "`model` is required when `graph` is set",
      });
    }
  });

export type GovernanceScheduleSpec = z.infer<typeof governanceScheduleSchema>;

/**
 * Schema for the unified `governance` section of repo-spec — the node/scope's
 * on-chain DAO identity (contracts + chain) AND its governance schedules.
 * (https://cognidao.org/knowledge/identity-keys-no-overload `scope_id (1)──(1) dao_address`: each scope has one DAO; this
 * is its governance binding.) All fields optional — a node without on-chain
 * governance still validates; the DAO accessors return null when identity is incomplete.
 */
export const governanceSpecSchema = z.object({
  /** Chain ID as string or number (YAML flexibility); normalized to string. */
  chain_id: z
    .union([z.string(), z.number()])
    .transform((v) => String(v))
    .optional(),
  /** DAO contract address (EVM 0x-prefixed, 40 hex chars) */
  dao_contract: z
    .string()
    .regex(/^0x[0-9a-fA-F]{40}$/, "Invalid EVM address")
    .optional(),
  /** Aragon voting plugin contract address */
  plugin_contract: z
    .string()
    .regex(/^0x[0-9a-fA-F]{40}$/, "Invalid EVM address")
    .optional(),
  /** CogniSignal contract address */
  signal_contract: evmAddressSchema.optional(),
  /** Aragon GovernanceERC20 token address used for contributor distributions */
  token_contract: evmAddressSchema.optional(),
  /** DAO-controlled holder/vault containing minted token inventory for emissions */
  emissions_holder: evmAddressSchema.optional(),
  /** Proposal launcher base URL (for deep links) */
  base_url: z.string().url().optional(),
  /** Governance council schedules (cron-triggered charters) */
  schedules: z
    .array(governanceScheduleSchema)
    .default([])
    .refine(
      (arr) =>
        new Set(arr.map((s) => s.charter.toLowerCase())).size === arr.length,
      { message: "Duplicate charter names in governance.schedules" }
    ),
});

export type GovernanceSpec = z.infer<typeof governanceSpecSchema>;

// ---------------------------------------------------------------------------
// Node-facing recurring-work schedules (story.5008 / task.5030)
// ---------------------------------------------------------------------------

/**
 * Schema for a single node-facing schedule entry.
 *
 * This is the left edge a node owns (CATALOG_IS_SSOT / node-baas "node declares
 * shape, operator wires env"): a node declares a recurring job in its own
 * repo-spec; the node app creates it and the node Worker runs it under that node's identity.
 *
 * Invariants (review G3 — node↔Temporal tenant interface):
 *   - WORKFLOWTYPE_FROM_EXACTLY_ONE_TARGET: exactly one of `route` (http-dispatch →
 *     NodeTaskWorkflow), `graph` (graph run → GraphRunWorkflow), or `workflow` is set. There is
 *     NO node-facing `target` enum — that is operator vocabulary; the workflowType
 *     is inferred from the declared field.
 *   - PLATFORM_OVERLAP_AND_CATCHUP: `overlap`/`catchupWindow` are NOT node-facing.
 *     They are platform invariants the operator fixes (OVERLAP_SKIP_DEFAULT /
 *     CATCHUP_WINDOW_ZERO). The schema does not accept them — a node cannot tune them.
 *   - ROUTE_IS_RELATIVE: `route` is a relative path on the node's own resolved host
 *     (operator allow-lists it to the node's nodeUrl — never an absolute/foreign URL).
 *   - PAYLOAD_OPAQUE: `payload` is opaque to the operator; the node's route owns its
 *     meaning. The operator forwards it verbatim inside the NodeTaskInput envelope.
 *   - `id` is stable → it derives both the scheduleId and the Temporal workflowId
 *     (`node-task:{node}:{id}` — WORKFLOW_ID_STABILITY).
 */
export const nodeScheduleSchema = z
  .object({
    /** Stable schedule id — derives scheduleId + workflowId. Lowercase kebab token. */
    id: z
      .string()
      .regex(
        /^[a-z][a-z0-9-]{0,63}$/,
        "id must be a lowercase kebab token (max 64 chars)"
      ),
    /** 5-field cron expression (minute hour day month weekday) */
    cron: z
      .string()
      .regex(
        /^(\S+\s+){4}\S+$/,
        "Cron must be a 5-field expression (minute hour day month weekday)"
      ),
    /** IANA timezone (defaults to UTC) */
    timezone: z.string().default("UTC"),
    /**
     * Relative HTTP route on the node's OWN host (http-dispatch). The compatibility lane
     * handles this target in P0; a versioned future cutover may map it to a node starter
     * Workflow. Mutually exclusive with `graph` and `workflow`. Must be a leading-slash path.
     */
    route: z
      .string()
      .regex(
        /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/,
        "route must be a relative path beginning with '/' on the node's own host (no scheme/host)"
      )
      .optional(),
    /** Graph id executed by the compatibility lane in P0. */
    graph: z.string().min(1).optional(),
    /** Node-owned Temporal Workflow type registered by the private workflow Worker. */
    workflow: z
      .string()
      .regex(
        /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/,
        "workflow must be a stable Temporal Workflow type (max 128 characters)"
      )
      .optional(),
    /**
     * Opaque job payload forwarded verbatim to the node's route / graph / Workflow input.
     * The substrate never interprets it; the node's handler owns its meaning.
     */
    payload: z.record(z.string(), z.unknown()).default({}),
  })
  .strict()
  .superRefine((entry, ctx) => {
    const hasRoute = entry.route !== undefined;
    const hasGraph = entry.graph !== undefined;
    const hasWorkflow = entry.workflow !== undefined;
    // WORKFLOWTYPE_FROM_EXACTLY_ONE_TARGET — exactly one
    if (Number(hasRoute) + Number(hasGraph) + Number(hasWorkflow) !== 1) {
      ctx.addIssue({
        code: "custom",
        message:
          "Exactly one of `route` (http-dispatch), `graph` (graph run), or `workflow` (node-owned Workflow) must be set per schedule",
      });
    }
    // ROUTE_IS_RELATIVE — reject anything that smells like an absolute/foreign URL
    if (
      hasRoute &&
      entry.route &&
      /^[a-z][a-z0-9+.-]*:\/\//i.test(entry.route)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["route"],
        message:
          "route must not be an absolute URL — relative path on the node's own host only",
      });
    }
  });

export type NodeScheduleSpec = z.infer<typeof nodeScheduleSchema>;

/**
 * Node-facing `schedules` block.
 * Optional — existing deployments without recurring work continue to work.
 * Duplicate ids are rejected (each id maps to one stable schedule/workflow).
 */
export const nodeSchedulesSchema = z
  .array(nodeScheduleSchema)
  .default([])
  .refine((arr) => new Set(arr.map((s) => s.id)).size === arr.length, {
    message: "Duplicate schedule ids in schedules[]",
  });

export type NodeSchedules = z.infer<typeof nodeSchedulesSchema>;

// ---------------------------------------------------------------------------
// Provider-neutral node service deployment (story.5016 / task.5065)
// ---------------------------------------------------------------------------

const serviceNameSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{0,62}$/,
    "service and artifact names must be DNS-safe lowercase tokens (max 63 chars)"
  );

/**
 * Deployment environments a service may be gated to (story.5043). Mirrors the operator's
 * `DeploymentEnvironment` (node-deployment-provider.ts); repo-spec is a lower-level package
 * and cannot import from the operator app, so the canonical list is restated here. A drift
 * between the two would only ever ADD an env the operator can target but a service cannot yet
 * name — caught by review, never silent.
 */
export const deploymentEnvNameSchema = z.enum([
  "candidate-a",
  "preview",
  "production",
]);

export type DeploymentEnvName = z.infer<typeof deploymentEnvNameSchema>;

const serviceEnvKeySchema = z
  .string()
  .regex(
    /^[A-Z][A-Z0-9_]{0,63}$/,
    "service environment keys must be uppercase names"
  );

/**
 * `secret_refs` is retired (bug.5254). A node secret has ONE declaration: its entry in
 * `.cogni/secrets-catalog.yaml`, whose `workloads` names the services that receive it. A repo-spec that
 * still carries `secret_refs` (top level or on a service) is refused with the fixed message, never
 * stripped (CD1: a declared field is never ignored). The message is owned by
 * `@cogni-dao/node-declarations` (the node CI check and this deploy refusal share one literal).
 */
export { RETIRED_SECRET_REFS_MESSAGE };

/** The refused `secret_refs` field: absent parses, any value (even `[]`) fails with the fixed message. */
const retiredSecretRefsSchema = z
  .never({ message: RETIRED_SECRET_REFS_MESSAGE })
  .optional();

const relativeBuildPathSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.includes("\\") &&
      !value.split("/").includes(".."),
    "build paths must be repo-relative and must not traverse parents"
  );

/** Stable, source-repo-owned instructions for building one service artifact. */
export const nodeServiceArtifactSchema = z
  .object({
    /** Stable logical artifact identity; becomes the bundle lookup key. */
    name: serviceNameSchema,
    /** Docker build context, relative to the source repository root. */
    context: relativeBuildPathSchema.default("."),
    /** Dockerfile path, relative to the source repository root. */
    dockerfile: relativeBuildPathSchema.default("Dockerfile"),
    /** Optional multi-stage Docker target. */
    target: z.string().min(1).max(128).optional(),
  })
  .strict();

export type NodeServiceArtifactSpec = z.infer<typeof nodeServiceArtifactSchema>;

/**
 * Bounded v0 resource request for one app-tier service.
 * `storage_mi` is ephemeral workload storage. Persistent volumes, replication,
 * backups, and stateful lifecycle are intentionally absent from this contract.
 */
export const nodeServiceResourcesSchema = z
  .object({
    // Broad sanity bounds prevent malformed requests; environment/provider
    // admission policy owns practical quotas and may be much smaller.
    cpu_units: z.number().min(0.1).max(64),
    memory_mi: z.number().int().min(128).max(262144),
    storage_mi: z.number().int().min(128).max(1048576),
  })
  .strict();

export type NodeServiceResourcesSpec = z.infer<
  typeof nodeServiceResourcesSchema
>;

/** Named operator-wired runtime contracts; absent means generic runtime behavior. */
export const nodeServiceRuntimeProfileSchema = z.enum([
  "cogni-node-app-v1",
  "cogni-workflow-worker-v1",
]);

export type NodeServiceRuntimeProfileSpec = z.infer<
  typeof nodeServiceRuntimeProfileSchema
>;

/**
 * One app-tier service declared by a sovereign node.
 *
 * `bind_host` is intentionally a fixed literal, not a placement knob: sibling
 * containers can reach the process only when it listens beyond loopback.
 * Runtime assembly also exports HOST/HOSTNAME/PORT, while the image remains
 * responsible for honoring that process contract.
 */
export const nodeServiceSpecSchema = z
  .object({
    name: serviceNameSchema,
    artifact: nodeServiceArtifactSchema,
    command: z.array(z.string().min(1).max(1024)).min(1).max(32).optional(),
    args: z.array(z.string().max(1024)).max(32).optional(),
    port: z.number().int().min(1).max(65535),
    visibility: z.enum(["public", "private"]),
    /**
     * Optional per-service deployment-environment allow-list (story.5043). ABSENT = deploy to
     * every environment (fully backward-compatible; every existing service omits it). When
     * present it must be a NON-EMPTY list of valid environment names; the service is then
     * materialized ONLY into the listed environments and DROPPED from the workload in the rest.
     * This is how a private sidecar (e.g. a paper-trader) stays out of `production` so prod
     * remains a 1-service lease while the sidecar still runs in `candidate-a`/`preview`. Only a
     * PRIVATE service may carry it — the sole public service must reach every environment, so
     * gating it out would break ONE_PUBLIC_SERVICE (rejected in the deployment refinement below).
     */
    envs: z.array(deploymentEnvNameSchema).min(1).optional(),
    /** Explicit non-provider compatibility selector; absent stays generic. */
    runtime_profile: nodeServiceRuntimeProfileSchema.optional(),
    /**
     * Service topology owned in Git: environment variable → sibling service.
     * Assembly resolves each target to http://<service>:<declared-port>; values
     * cannot carry arbitrary URLs or secrets.
     */
    bindings: z
      .record(serviceEnvKeySchema, serviceNameSchema)
      .refine((bindings) => Object.keys(bindings).length <= 16, {
        message: "A service may declare at most 16 sibling bindings",
      })
      .default({}),
    /** Retired (bug.5254): refused with a fixed message. Node secrets live in the catalog. */
    secret_refs: retiredSecretRefsSchema,
    bind_host: z.literal("0.0.0.0").default("0.0.0.0"),
    /** Explicit for every declared service; environment policy owns recommended sizes. */
    resources: nodeServiceResourcesSchema,
  })
  .strict();

export type NodeServiceSpec = z.infer<typeof nodeServiceSpecSchema>;

/**
 * A service as FROZEN in a recorded release (`artifactPlan.services`), read back on every sequencer
 * tick, release GET and bundle lookup. Releases recorded before `secret_refs` was retired carry it
 * (`[]` from the old default, or real keys). The stored path drops it and never acts on it: the secret
 * keys a release delivers are the frozen `secretKeys`, not this field. The loud refusal belongs to the
 * authoring surface only (the repo-spec parse). Never use this schema to parse a repo-spec.
 */
export const storedNodeServiceSpecSchema = z.preprocess((value) => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return value;
  const { secret_refs: _retired, ...rest } = value as Record<string, unknown>;
  return rest;
}, nodeServiceSpecSchema);

// ---------------------------------------------------------------------------
// Blue/green workloads (task.5400, story.5127): the deploy spec a release stores. A node declares
// it through a workload manifest (`.cogni/workloads/<name>.yaml`, see workload-manifest.ts), which
// the operator lowers to this shape. Repo-spec no longer carries workloads (story.5137).
// ---------------------------------------------------------------------------

/** `repo[:tag]@sha256:<64 hex>` — a workload image is ALWAYS pinned by digest (immutable deploys). */
const workloadImageSchema = z
  .string()
  .max(512)
  .regex(
    /^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/,
    "workload image must be pinned by digest: repo[:tag]@sha256:<64 hex>"
  );

/**
 * The ONE tag-only image a release may carry: `<repo>:sha-<40 hex>`, the image node CI builds at a source
 * sha, valid ONLY with `imagePending: true` (story.5137). The operator's sequencer resolves it to a digest
 * once the registry has it and pins that digest write-once on the release, so a mutable tag never reaches a
 * paid create.
 */
const pendingWorkloadImageSchema = z
  .string()
  .max(512)
  .regex(
    /^[a-z0-9][a-z0-9._/-]*:sha-[0-9a-f]{40}$/,
    "a pending workload image must be <repo>:sha-<40 hex>"
  );

const workloadHostSchema = z
  .string()
  .max(253)
  .regex(
    /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/,
    "workload host must be a lowercase DNS name"
  );

/** Upper bound on secondary alias hosts a primary app workload may declare on one lease (task.5555). */
export const MAX_WORKLOAD_ALIAS_HOSTS = 8;

const workloadHttpExposeSchema = z
  .object({
    host: workloadHostSchema,
    /** Optional secondary hosts `<slug>-<label>[-env].<zone>` routed to the same active lease (task.5555). */
    aliasHosts: z
      .array(workloadHostSchema)
      .min(1)
      .max(MAX_WORKLOAD_ALIAS_HOSTS)
      .refine(
        (aliases) =>
          new Set(aliases.map((h) => h.toLowerCase())).size === aliases.length,
        { message: "aliasHosts must not contain duplicate hosts" }
      )
      .optional(),
  })
  .strict()
  .refine(
    (http) =>
      !http.aliasHosts?.some(
        (alias) => alias.toLowerCase() === http.host.toLowerCase()
      ),
    {
      path: ["aliasHosts"],
      message: "aliasHosts must not repeat the primary host",
    }
  );

/**
 * How a workload is reached. `http` is a public hostname (plus optional `aliasHosts`) the edge routes
 * to the active lease (proxied CNAMEs); `tcp` is a provider-forwarded global TCP port (state services).
 */
export const nodeWorkloadExposeSchema = z.union([
  z.object({ http: workloadHttpExposeSchema }).strict(),
  z.object({ tcp: z.object({ global: z.literal(true) }).strict() }).strict(),
]);

const workloadHealthPathSchema = z.string().regex(/^\/[A-Za-z0-9._~/-]*$/);

/**
 * One blue/green workload (task.5400). An `app` is replaced by immutable blue/green; a `state`
 * workload is created once and NEVER auto-replaced.
 */
/** A stateless private member of one authorized release; Score owns runtime shape. */
const workloadCompanionSchema = z
  .object({
    name: serviceNameSchema,
    image: z.string().max(512),
    imagePending: z.literal(true).optional(),
    command: z.array(z.string().max(8192)).min(1).max(32).optional(),
    port: z.number().int().min(1).max(65535),
    cpu: z.number().min(0.1).max(64),
    memoryMi: z.number().int().min(128).max(262144),
    storageMi: z.number().int().min(128).max(1048576),
    env: z.record(serviceEnvKeySchema, z.string().max(4096)),
    // The same path must fit the qualification observation before a release can be recorded.
    ready: workloadHealthPathSchema.max(512),
    secretKeys: z.array(serviceEnvKeySchema).max(32).optional(),
  })
  .strict();

/** The outputs a `route` dependency gives (task.5560, hub `service-type-registry`). */
export const ROUTE_BINDING_OUTPUTS = ["host", "aliasHosts"] as const;
export type RouteBindingOutput = (typeof ROUTE_BINDING_OUTPUTS)[number];

export const nodeWorkloadSpecSchema = z
  .object({
    /**
     * The SDL service name of the routed container (the Score container key), when it is not the
     * workload `name`. Set by the manifest lowering for a differing key, for companions and for
     * qualification (task.5490); readers use `serviceName ?? name`.
     */
    serviceName: serviceNameSchema.optional(),
    companions: z.array(workloadCompanionSchema).min(1).max(7).optional(),
    artifactPlan: z
      .object({
        repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
        imageRepository: z
          .string()
          .regex(/^ghcr\.io\/[a-z0-9._-]+\/[a-z0-9._-]+$/),
        /** Frozen same-SHA build declarations, including services pruned in this environment. */
        services: z.array(storedNodeServiceSpecSchema).min(1).max(8),
        bundleDigest: workloadImageSchema.optional(),
        selectedImages: z
          .record(serviceNameSchema, workloadImageSchema)
          .optional(),
      })
      .strict()
      .optional(),
    name: serviceNameSchema,
    kind: z.enum(["app", "state"]),
    /** Digest-pinned, or `<repo>:sha-<40 hex>` when `imagePending` is true (resolved before any create). */
    image: z.string().max(512),
    /**
     * True when `image` is the tag the node's CI publishes at `source_sha` and NOT yet a digest. App only.
     * Set by the operator at lowering (a manifest image of `.`), never by a manifest. The release store
     * replaces `image` with the digest and drops this flag once the sequencer pins it (write-once).
     */
    imagePending: z.literal(true).optional(),
    /**
     * True when this release is an explicit candidate database reset request (story.5036 slice 2,
     * `POST /api/v1/deploy/databases/reset`). Set by the operator on a NEW release of the serving sha, NEVER by
     * a manifest. The sequencer delivers `MIGRATION_RESET_REQUEST_ID=<this release's id>` (candidate-a only).
     * App only. Absent = no reset requested.
     */
    resetRequested: z.literal(true).optional(),
    command: z.array(z.string().max(8192)).min(1).max(32).optional(),
    /** Container port. An http app is exposed on 80; a tcp state service on the same number. */
    port: z.number().int().min(1).max(65535),
    expose: nodeWorkloadExposeSchema,
    cpu: z.number().min(0.1).max(64),
    memoryMi: z.number().int().min(128).max(262144),
    /** Ephemeral storage. */
    storageMi: z.number().int().min(128).max(1048576),
    persistent: z
      .object({
        sizeMi: z.number().int().min(128).max(1048576),
        mountPath: z.string().regex(/^\/(?!$)(?!.*(?:\/\.\.?)(?:\/|$))[^\0]+$/),
      })
      .strict()
      .optional(),
    /** NON-secret environment only; credentials arrive through `bindings`. */
    env: z.record(serviceEnvKeySchema, z.string().max(4096)).default({}),
    /** Env var -> state workload whose connection URL the operator derives (resolveBinding). */
    bindings: z
      .array(
        z
          .object({ env: serviceEnvKeySchema, workload: serviceNameSchema })
          .strict()
      )
      .max(16)
      .default([]),
    /**
     * Env var -> an output of the workload's own `route` dependency (task.5560): `host` is the release host,
     * `aliasHosts` the comma-joined release alias hosts. Lowered from a whole `${resources.<route>.host}` /
     * `${resources.<route>.aliasHosts}` variables value; resolved by the operator from the same hosts the payer
     * routes (CD2). App only. Absent when the manifest binds no route output, so such a spec is byte-identical.
     */
    routeBindings: z
      .array(
        z
          .object({
            env: serviceEnvKeySchema,
            output: z.enum(ROUTE_BINDING_OUTPUTS),
          })
          .strict()
      )
      .min(1)
      .max(16)
      .optional(),
    /**
     * Secret KEY NAMES (value-free) the operator delivers to an `app` from the node's own OpenBao
     * bucket: the `cogni-node-app-v1` profile keys plus the catalog entries whose `workloads` names the
     * app service (task.5405, bug.5254). Set by the operator when it lowers a declaration at a source sha, NEVER by a
     * manifest. Absent = the profile keys only. Operator/fleet credentials are refused at lowering.
     */
    secretKeys: z.array(serviceEnvKeySchema).max(64).optional(),
    /**
     * `worker`: a sibling service of the node (for example a code-execution sandbox) that is NOT the node
     * app. It gets ONLY its own declared secrets (never the `cogni-node-app-v1` profile: no database, auth
     * or LLM credentials) and starts without the node-app database trust wrapper. Set by the operator when
     * it lowers a declaration (the repo-spec names the workload's service with no runtime profile, beside a
     * distinct node-app service), NEVER by a manifest. Absent = the node app.
     */
    runtimeProfile: z.literal("worker").optional(),
    /**
     * The node's own hard placement set for THIS release's env (story.5141): ISO 3166-1 alpha-2, from the
     * manifest's `cogni.dev/placement-countries-<env>`, else `cogni.dev/placement-countries`. Set by the
     * operator when it lowers a manifest at a source sha, so the release pins it (CD3). App only. Absent =
     * the node declares no set.
     */
    placement: z
      .object({
        requiredCountryCodes: z
          .array(z.string().regex(/^[A-Z]{2}$/))
          .min(1)
          .max(32)
          .refine((codes) => new Set(codes).size === codes.length, {
            message: "country codes must be unique",
          }),
      })
      .strict()
      .optional(),
    /** REQUIRED, no default (CD6): does this workload do work only one live instance may do? */
    exclusive: z.boolean(),
    /**
     * Edge-selection opt-in (task.5539, `cogni.dev/selection: "true"`): the sequencer records which attempt
     * it designated as selected. App with a qualification path only; absent = not opted in.
     */
    selection: z.literal(true).optional(),
    health: z
      .object({
        version: workloadHealthPathSchema,
        ready: workloadHealthPathSchema,
        qualification: z
          .object({
            path: workloadHealthPathSchema,
            timeoutMs: z.number().int().min(1).max(20000),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((w, ctx) => {
    const http = "http" in w.expose;
    const companions = w.companions ?? [];
    const plan = w.artifactPlan;
    if (plan && !!plan.bundleDigest !== !!plan.selectedImages)
      ctx.addIssue({
        code: "custom",
        path: ["artifactPlan"],
        message: "bundle identity and digest set must be sealed together",
      });
    if (plan?.bundleDigest && plan.selectedImages) {
      const actual = Object.fromEntries([
        [w.serviceName ?? w.name, w.image],
        ...companions.map((c) => [c.name, c.image]),
      ]);
      if (
        w.imagePending ||
        companions.some((c) => c.imagePending) ||
        JSON.stringify(Object.entries(actual).sort()) !==
          JSON.stringify(Object.entries(plan.selectedImages).sort())
      )
        ctx.addIssue({
          code: "custom",
          path: ["artifactPlan"],
          message: "accepted digest set must match every selected service",
        });
    }
    if (companions.length && (!w.health?.qualification || w.kind !== "app"))
      ctx.addIssue({
        code: "custom",
        path: ["companions"],
        message: "private companions require app qualification",
      });
    if (
      new Set(companions.map((c) => c.name)).size !== companions.length ||
      companions.some((c) => c.name === (w.serviceName ?? w.name))
    )
      ctx.addIssue({
        code: "custom",
        path: ["companions"],
        message: "service names must be unique",
      });
    for (const c of companions) {
      if (
        !(
          c.imagePending ? pendingWorkloadImageSchema : workloadImageSchema
        ).safeParse(c.image).success
      )
        ctx.addIssue({
          code: "custom",
          path: ["companions", c.name, "image"],
          message: "invalid companion image",
        });
    }
    const imageSchema = w.imagePending
      ? pendingWorkloadImageSchema
      : workloadImageSchema;
    const imageCheck = imageSchema.safeParse(w.image);
    if (!imageCheck.success)
      ctx.addIssue({
        code: "custom",
        path: ["image"],
        message:
          imageCheck.error.issues[0]?.message ?? "invalid workload image",
      });
    if (w.imagePending && w.kind !== "app")
      ctx.addIssue({
        code: "custom",
        path: ["imagePending"],
        message: "only an app workload can carry a pending image",
      });
    if (w.kind === "app" && !http)
      ctx.addIssue({
        code: "custom",
        path: ["expose"],
        message: "an app workload must expose an http host",
      });
    if (w.kind === "state" && http)
      ctx.addIssue({
        code: "custom",
        path: ["expose"],
        message: "a state workload must expose a global tcp port",
      });
    if (w.kind === "app" && !w.health)
      ctx.addIssue({
        code: "custom",
        path: ["health"],
        message: "an app workload must declare health {version, ready}",
      });
    if (w.kind === "state" && w.placement)
      ctx.addIssue({
        code: "custom",
        path: ["placement"],
        message: "only an app workload carries a placement set",
      });
    const routeBindings = w.routeBindings ?? [];
    if (
      routeBindings.length > 0 &&
      (w.kind !== "app" || w.runtimeProfile === "worker")
    )
      ctx.addIssue({
        code: "custom",
        path: ["routeBindings"],
        message: "only a node app workload can bind route outputs",
      });
    const routeEnvs = routeBindings.map((b) => b.env);
    if (
      new Set(routeEnvs).size !== routeEnvs.length ||
      routeEnvs.some(
        (env) =>
          Object.keys(w.env).includes(env) ||
          w.bindings.some((b) => b.env === env)
      )
    )
      ctx.addIssue({
        code: "custom",
        path: ["routeBindings"],
        message:
          "a route binding env must be unique and differ from every env and state binding",
      });
    if (w.kind === "state" && w.bindings.length > 0)
      ctx.addIssue({
        code: "custom",
        path: ["bindings"],
        message: "a state workload cannot consume bindings",
      });
    if (w.kind === "state" && !w.persistent)
      ctx.addIssue({
        code: "custom",
        path: ["persistent"],
        message: "a state workload must declare persistent storage",
      });
    if (
      w.selection &&
      (w.kind !== "app" ||
        w.runtimeProfile === "worker" ||
        !w.health?.qualification)
    )
      ctx.addIssue({
        code: "custom",
        path: ["selection"],
        message: "selection requires an app workload with a qualification path",
      });
    if (w.kind === "state" && w.exclusive)
      ctx.addIssue({
        code: "custom",
        path: ["exclusive"],
        message: "a state workload cannot set exclusive: true",
      });
    if (
      w.runtimeProfile === "worker" &&
      "http" in w.expose &&
      w.expose.http.aliasHosts?.length
    )
      ctx.addIssue({
        code: "custom",
        path: ["expose", "http", "aliasHosts"],
        message: "a worker workload cannot declare aliasHosts",
      });
  });

export type NodeWorkloadSpec = z.infer<typeof nodeWorkloadSpecSchema>;

/**
 * App-tier workload declaration. Exactly one service owns public ingress; all
 * other services share the workload network privately by service-name DNS.
 */
export const nodeDeploymentSchema = z
  .object({
    services: z.array(nodeServiceSpecSchema).min(1).max(8),
  })
  .strict()
  .superRefine((deployment, ctx) => {
    const serviceNames = deployment.services.map((service) => service.name);
    if (new Set(serviceNames).size !== serviceNames.length) {
      ctx.addIssue({
        code: "custom",
        message: "Duplicate deployment service names",
      });
    }
    const artifactsByName = new Map<
      string,
      (typeof deployment.services)[number]["artifact"]
    >();
    deployment.services.forEach((service, index) => {
      const prior = artifactsByName.get(service.artifact.name);
      if (
        prior &&
        (prior.context !== service.artifact.context ||
          prior.dockerfile !== service.artifact.dockerfile ||
          prior.target !== service.artifact.target)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["services", index, "artifact"],
          message:
            "Services reusing an artifact name must use identical build instructions",
        });
      } else {
        artifactsByName.set(service.artifact.name, service.artifact);
      }
    });
    if (
      deployment.services.filter((service) => service.visibility === "public")
        .length !== 1
    ) {
      ctx.addIssue({
        code: "custom",
        message: "deployment.services must contain exactly one public service",
      });
    }
    deployment.services.forEach((service, index) => {
      if (
        service.runtime_profile === "cogni-node-app-v1" &&
        service.visibility !== "public"
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["services", index, "runtime_profile"],
          message:
            "cogni-node-app-v1 runtime_profile requires the public service",
        });
      }
      if (
        service.runtime_profile === "cogni-workflow-worker-v1" &&
        service.visibility !== "private"
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["services", index, "runtime_profile"],
          message:
            "cogni-workflow-worker-v1 runtime_profile requires a private service",
        });
      }
      // ONE_PUBLIC_SERVICE guard (story.5043): the sole public service must materialize in
      // every environment, so it may not carry an `envs:` allow-list. Only private sidecars
      // opt into a subset of environments — a public `envs:` could gate out the one service
      // the workload cannot exist without.
      if (service.visibility === "public" && service.envs) {
        ctx.addIssue({
          code: "custom",
          path: ["services", index, "envs"],
          message:
            "the public service must deploy to every environment and cannot declare `envs`",
        });
      }
      Object.entries(service.bindings).forEach(([envName, target]) => {
        if (target === service.name) {
          ctx.addIssue({
            code: "custom",
            path: ["services", index, "bindings", envName],
            message: "A service binding cannot target itself",
          });
        } else if (!serviceNames.includes(target)) {
          ctx.addIssue({
            code: "custom",
            path: ["services", index, "bindings", envName],
            message: `Service binding target is not declared: ${target}`,
          });
        }
      });
    });
    const workflowWorkerCount = deployment.services.filter(
      (service) => service.runtime_profile === "cogni-workflow-worker-v1"
    ).length;
    if (workflowWorkerCount > 1) {
      ctx.addIssue({
        code: "custom",
        message:
          "deployment.services may contain at most one cogni-workflow-worker-v1 service",
      });
    }
    if (
      workflowWorkerCount === 1 &&
      deployment.services.filter(
        (service) => service.runtime_profile === "cogni-node-app-v1"
      ).length !== 1
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "cogni-workflow-worker-v1 requires exactly one cogni-node-app-v1 sibling",
      });
    }
  });

export type NodeDeploymentSpec = z.infer<typeof nodeDeploymentSchema>;

// ---------------------------------------------------------------------------
// Provider-neutral state substrate (story.5085 / task.5246)
// ---------------------------------------------------------------------------

/**
 * Database placement is an operator-managed state concern, not app compute.
 * A dedicated cell has a separate Postgres process and retained persistent volume.
 * Its allocation is independent of ordinary app rollout and cleanup.
 */
export const databaseTierSchema = z.enum(["shared", "dedicated"]);

export type DatabaseTierSpec = z.infer<typeof databaseTierSchema>;

export const databasePlacementSchema = z
  .object({
    tier: databaseTierSchema,
    /** Named operator-owned budget; values never live in a node repo. */
    budget_profile: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    /** Activated only after the allocation's audited binding is applied. */
    placement: z.literal("akash-cell").optional(),
  })
  .strict()
  .refine((value) => !value.placement || value.tier === "dedicated", {
    message: "an Akash cell requires a dedicated database tier",
  });

export type DatabasePlacementSpec = z.infer<typeof databasePlacementSchema>;

/**
 * A node states its desired database shape for every promotion environment.
 * Keeping all three keys explicit prevents an omitted environment silently
 * falling back from dedicated to shared during promotion.
 */
export const nodeStateSpecSchema = z
  .object({
    database: z
      .object({
        /**
         * Placement for every promotion environment. Optional so a node can state only `reset`
         * (story.5036): when present, all three keys stay required (no silent fallback).
         */
        environments: z
          .object({
            "candidate-a": databasePlacementSchema,
            preview: databasePlacementSchema,
            production: databasePlacementSchema,
          })
          .strict()
          .optional(),
        /**
         * story.5036 (design v12, explicit-only): the node declares that its own migrator, in the image built at
         * this sha, resets on a candidate-a `MIGRATION_RESET_REQUEST_ID` (`@cogni-dao/node-migrator`). The operator's
         * `POST /api/v1/deploy/databases/reset` refuses (409 `reset_unsupported`) unless it reads this at the
         * serving sha. Absent = unsupported. A claim travels with the build that implements it.
         */
        reset: z.literal("supported").optional(),
      })
      .strict(),
  })
  .strict();

export type NodeStateSpec = z.infer<typeof nodeStateSpecSchema>;

/**
 * Schema for activity_ledger section — epoch and ingestion configuration.
 */
export const activitySourceSpecSchema = z.object({
  /** Attribution pipeline profile ID (e.g., "cogni-v0.0") */
  attribution_pipeline: z.string().min(1),
  /** External namespaces for cursor scoping (e.g., repo slugs) */
  source_refs: z.array(z.string().min(1)).min(1),
  /** Platform logins to exclude from attribution (e.g., automation bots) */
  excluded_logins: z.array(z.string().min(1)).optional(),
});

export type ActivitySourceSpec = z.infer<typeof activitySourceSpecSchema>;

/**
 * Schema for pool_config — governance-managed pool budget parameters.
 */
export const poolConfigSpecSchema = z.object({
  /** Base issuance in credits (string → bigint). Governance-set budget per epoch. */
  base_issuance_credits: z
    .string()
    .min(1, "base_issuance_credits must be a non-empty string"),
});

export type PoolConfigSpec = z.infer<typeof poolConfigSpecSchema>;

export const activityLedgerSpecSchema = z.object({
  /** Epoch length in days (1–90) */
  epoch_length_days: z.number().int().min(1).max(90),
  /** EVM addresses allowed to mutate ledger data (allocations, pool components) */
  approvers: z
    .array(
      z
        .string()
        .regex(
          /^0x[a-fA-F0-9]{40}$/,
          "Each approver must be a valid EVM address (0x + 40 hex chars)"
        )
    )
    .default([]),
  /** Map of source name → source config */
  activity_sources: z.record(z.string(), activitySourceSpecSchema),
  /** Pool budget configuration (optional — defaults to 0 base issuance if missing) */
  pool_config: poolConfigSpecSchema.optional(),
});

export type ActivityLedgerSpec = z.infer<typeof activityLedgerSpecSchema>;

/**
 * Schema for operator_wallet configuration.
 * Privy-managed operator wallet address — governance-in-git.
 * The Split contract address lives in payments_in.credits_topup.receiving_address
 * (single source of truth for where user payments land).
 */
export const operatorWalletSpecSchema = z.object({
  /** Checksummed EVM address of the Privy-managed operator wallet */
  address: z
    .string()
    .regex(
      /^0x[a-fA-F0-9]{40}$/,
      "Operator wallet address must be a valid EVM address (0x + 40 hex chars)"
    ),
});

export type OperatorWalletSpec = z.infer<typeof operatorWalletSpecSchema>;

/**
 * Schema for payments_out.steward_wallet configuration.
 *
 * The steward wallet is a HUMAN-CUSTODIED wallet (EOA / hardware wallet) that
 * settles vendor invoices the operator wallet cannot pay programmatically —
 * vendors whose crypto checkout is a per-session / per-invoice hosted flow
 * (OpenRouter Coinbase Business Checkout; Cherry → Coingate). The operator
 * Privy wallet funds this one pinned address via a single constrained transfer
 * (OperatorWalletPort.withdrawToSteward); a human then completes each vendor
 * checkout in USDC. Deliberately node-generic and NOT named "operator" to avoid
 * overloading the operator node / operator wallet. See https://node-template.cognidao.org/knowledge/steward-wallet-design.
 */
export const stewardWalletSpecSchema = z.object({
  /** Checksummed EVM address of the human-custodied steward wallet (USDC on Base). */
  address: z
    .string()
    .regex(
      /^0x[a-fA-F0-9]{40}$/,
      "Steward wallet address must be a valid EVM address (0x + 40 hex chars)"
    ),
});

export type StewardWalletSpec = z.infer<typeof stewardWalletSpecSchema>;

function isDoltHubRemoteUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.hostname === "doltremoteapi.dolthub.com" &&
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === "" &&
      /^\/[^/]+\/[^/]+$/.test(url.pathname)
    );
  } catch {
    return false;
  }
}

/**
 * Schema for the node-local knowledge plane declaration.
 * Credentials are never stored here; the repo-spec only pins the Cogni-owned
 * DoltHub repository identity that this node mirrors to.
 */
export const knowledgeRemoteSpecSchema = z
  .object({
    provider: z.literal("dolthub"),
    owner: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/),
    repo: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    url: z.string().refine(isDoltHubRemoteUrl, {
      message:
        "DoltHub remote URL must be https://doltremoteapi.dolthub.com/<owner>/<repo> with no credentials",
    }),
    custody: z.literal("cogni-owned"),
  })
  .superRefine((remote, ctx) => {
    // Fail closed against the retired `knowledge-<slug>` naming. The DoltHub repo
    // now mirrors the node slug 1:1 (dolt name == git name); the legacy prefix is
    // gone, not merely tolerated, so a `knowledge-` repo can never be reintroduced.
    if (remote.repo.startsWith("knowledge-")) {
      ctx.addIssue({
        code: "custom",
        path: ["repo"],
        message:
          "knowledge.remote.repo must be the bare node slug — the legacy `knowledge-` prefix is retired",
      });
    }
    let url: URL;
    try {
      url = new URL(remote.url);
    } catch {
      return;
    }
    const expected = `/${remote.owner}/${remote.repo}`;
    if (url.pathname !== expected) {
      ctx.addIssue({
        code: "custom",
        path: ["url"],
        message:
          "DoltHub remote URL path must match knowledge.remote owner/repo",
      });
    }
  });

export const knowledgeSpecSchema = z.object({
  database: z.string().regex(/^knowledge_[a-z][a-z0-9_]{0,63}$/),
  remote: knowledgeRemoteSpecSchema,
});

export type KnowledgeRemoteSpec = z.infer<typeof knowledgeRemoteSpecSchema>;
export type KnowledgeSpec = z.infer<typeof knowledgeSpecSchema>;

// ---------------------------------------------------------------------------
// Gate + rule schemas (PR review)
// ---------------------------------------------------------------------------

/** Comparison operators for success criteria thresholds. */
export const comparisonOperators = ["gte", "gt", "lte", "lt", "eq"] as const;

/** A single threshold criterion (e.g., { metric: "coherent-change", gte: 0.8 }). */
export const thresholdCriterionSchema = z
  .object({
    metric: z.string().min(1),
  })
  .catchall(z.number().min(0).max(1))
  .refine(
    (obj) => {
      const ops = Object.keys(obj).filter((k) =>
        (comparisonOperators as readonly string[]).includes(k)
      );
      return ops.length === 1;
    },
    {
      message:
        "Exactly one comparison operator (gte, gt, lte, lt, eq) required per threshold",
    }
  );

export type ThresholdCriterion = z.infer<typeof thresholdCriterionSchema>;

/** Success criteria block from a rule YAML. */
export const successCriteriaSchema = z.object({
  /** If true, missing metrics result in neutral instead of fail. */
  neutral_on_missing_metrics: z.boolean().optional().default(false),
  /** All criteria must pass. */
  require: z.array(thresholdCriterionSchema).optional(),
  /** At least one criterion must pass. */
  any_of: z.array(thresholdCriterionSchema).optional(),
});

export type SuccessCriteria = z.infer<typeof successCriteriaSchema>;

/**
 * Evaluation entry: key-value where key is the metric name
 * and value is the evaluation prompt text.
 */
export const evaluationEntrySchema = z
  .record(z.string(), z.string())
  .refine((obj) => Object.keys(obj).length === 1, {
    message:
      "Each evaluation entry must have exactly one key (the metric name)",
  });

/** Rule YAML schema (e.g., .cogni/rules/pr-syntropy-coherence.yaml). */
export const ruleSchema = z.object({
  id: z.string().min(1),
  schema_version: z.string().optional(),
  blocking: z.boolean().optional().default(true),
  workflow_id: z.string().optional(),
  evaluations: z.array(evaluationEntrySchema).min(1),
  success_criteria: successCriteriaSchema,
});

export type Rule = z.infer<typeof ruleSchema>;

/** Gate config: review-limits (no LLM — pure numeric checks). */
export const reviewLimitsGateSchema = z.object({
  type: z.literal("review-limits"),
  id: z.string().optional(),
  with: z.object({
    max_changed_files: z.number().int().positive().optional(),
    max_total_diff_kb: z.number().positive().optional(),
  }),
});

/** Gate config: ai-rule (invokes LLM for rule evaluation). */
export const aiRuleGateSchema = z.object({
  type: z.literal("ai-rule"),
  id: z.string().optional(),
  with: z.object({
    rule_file: z.string().min(1),
  }),
});

/** Union of all gate types. */
export const gateConfigSchema = z.discriminatedUnion("type", [
  reviewLimitsGateSchema,
  aiRuleGateSchema,
]);

export type GateConfig = z.infer<typeof gateConfigSchema>;

/** Gates array schema. */
export const gatesArraySchema = z.array(gateConfigSchema);

/**
 * PR review configuration — the node-author-facing on/off + model toggle.
 *
 * The operator reviews a PR by reading the TARGET repo's own repo-spec, so this
 * block makes git PR review 100% node-controlled (no operator-side hardcode):
 *   - `enabled` — when `false`, the operator skips review entirely (no Check Run,
 *     no comment). Defaults to `true` for backward-compat (review was always-on).
 *   - `model` — platform model id (LiteLLM-resolvable, e.g. `gpt-4o-mini`) the
 *     `pr-review` graph runs with. Omitted → operator default.
 */
export const reviewConfigSchema = z.object({
  enabled: z.boolean().optional().default(true),
  model: z.string().min(1).optional(),
});

export type ReviewConfig = z.infer<typeof reviewConfigSchema>;

/**
 * PR merge-gate policy declared by a node in `.cogni/repo-spec.yaml`.
 *
 * The operator reads this block from `main` (never from the PR head) so a PR
 * cannot weaken its own merge gate. Omission falls back in `extractMergeGatePolicy`
 * to `advisory` during fleet migration.
 */
export const mergeGateSpecSchema = z
  .object({
    mode: z.enum(["strict", "advisory", "off"]).default("strict"),
    require_candidate_release: z.boolean().default(true),
    allow_owner_waiver: z.boolean().default(true),
  })
  .strict();

export type MergeGateSpec = z.infer<typeof mergeGateSpecSchema>;

// ---------------------------------------------------------------------------
// Scope identity primitives
// ---------------------------------------------------------------------------

/** Stable opaque scope identifier — always UUID */
export const scopeIdSchema = z.string().uuid();

/** Human-friendly scope slug — lowercase, kebab, max 32 chars */
export const scopeKeySchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);

// ---------------------------------------------------------------------------
// Node registry (operator-only — declares child nodes in the monorepo)
// ---------------------------------------------------------------------------

/**
 * Schema for a single node entry in the operator's nodes[] registry.
 * Each entry points to a node directory containing its own .cogni/repo-spec.yaml.
 * Per REPO_SPEC_AUTHORITY: operator repo-spec is the node discovery source.
 */
export const nodeRegistryEntrySchema = z.object({
  /** Node UUID — must match the node's own repo-spec node_id */
  node_id: z.string().uuid(),
  /** Human-friendly display name (for logging, UI, dashboards) */
  node_name: z.string().min(1),
  /** Path relative to repo root (e.g., "nodes/operator" for operator, "nodes/<slug>" for a child) */
  path: z.string().min(1),
  /** Docker-internal endpoint for billing callback routing (optional — runtime config) */
  endpoint: z.string().optional(),
});

export type NodeRegistryEntry = z.infer<typeof nodeRegistryEntrySchema>;

/**
 * Schema for full .cogni/repo-spec.yaml structure.
 * Validates structure only; chain alignment checked in accessors via chainId parameter.
 */
export const repoSpecSchema = z
  .object({
    /**
     * Repo-spec schema version (e.g. "0.1.4"). Modeled explicitly rather than tolerated by
     * `.passthrough()` — every spec carries it, so it is a declared field, not undeclared drift.
     */
    schema_version: z.string().optional(),

    /** Unique node identity — scopes all ledger tables. Generated once at init, never changes. */
    node_id: z.string().uuid("node_id must be a valid UUID"),

    /**
     * Human-facing node identity (display, not a key) — the SSOT a node self-describes from. `name` is
     * the node slug (e.g. `operator`, `beacon`). The display layers, all projected to the node's public
     * `/.well-known/agent.json` so the operator reads them rather than hardcoding (IDENTITY_IS_REPO_SPEC_PROJECTION):
     *   - `hook`    — punchy ~5-word tagline shown on gallery cards / node-page headings.
     *   - `mission` — the 1–3 sentence north-star the cognition substrate surfaces at session start.
     *   - `brand`   — visual identity: `thumbnail` is a URL the NODE hosts (e.g. its OG image) so brand
     *     stays sovereign + current with no operator asset-hosting; `color` tints the monogram fallback.
     * All optional for back-compat (a node with only `name` falls back to title-cased slug + monogram).
     */
    intent: z
      .object({
        name: z.string().min(1),
        hook: z.string().min(1).max(80).optional(),
        mission: z.string().min(1).optional(),
        brand: z
          .object({
            // SSOT for the node's visual mark: a Lucide icon NAME (PascalCase, e.g. `Gamepad2`).
            // ONE field, every surface reads it — app header, gallery card, og:image, favicon — so
            // the icon is never hand-coded per-fork in AppHeader JSX again (that was the split-brain).
            icon: z.string().optional(),
            // `color` tints the brand mark (icon + monogram fallback).
            color: z.string().optional(),
            // Deprecated: a node-hosted image URL/path. Superseded by `icon` (which the node's
            // /opengraph-image route renders to a PNG). Kept optional for back-compat during migration.
            thumbnail: z.string().optional(),
          })
          .optional(),
      })
      .passthrough()
      .optional(),

    /** Stable opaque scope UUID — DB FK, never changes. Optional for backward compat. */
    scope_id: scopeIdSchema.optional(),

    /** Human-friendly scope slug — for display, logs, schedule IDs. Optional for backward compat. */
    scope_key: scopeKeySchema.optional(),

    /** Activity ledger configuration (optional — needed only when LEDGER_INGEST is enabled) */
    activity_ledger: activityLedgerSpecSchema.optional(),

    /** Operator wallet configuration (optional — needed only when operator wallet is enabled) */
    operator_wallet: operatorWalletSpecSchema.optional(),

    /** Node-local knowledge plane declaration (optional for pre-knowledge nodes) */
    knowledge: knowledgeSpecSchema.optional(),

    /** Payment activation status — pending_activation until node:activate-payments completes */
    payments: z
      .object({
        status: z.enum(["pending_activation", "active"]),
      })
      .optional(),

    /** Token distribution activation status — active only after DAO-controlled minted inventory is verified */
    distributions: z
      .object({
        status: z.enum(["pending_activation", "active"]),
        claim_contract_pattern: z
          .enum([
            "uniswap.merkle-distributor.v1",
            "1inch.cumulative-merkle-drop.v1",
          ])
          .optional(),
        /**
         * The ONE cumulative Merkle distributor deployed for this node at
         * distributions activation (R2). DAO-owned (ownership transferred to
         * `governance.dao_contract` post-deploy). Epoch finalization (R3) resolves
         * this address, calls `setMerkleRoot` per epoch, and mints only the delta —
         * there is no per-epoch redeploy. Recorded once and treated as immutable.
         */
        distributor_address: evmAddressSchema.optional(),
        /** Deploy transaction hash for the distributor (audit/provenance). */
        distributor_deploy_tx: z
          .string()
          .regex(/^0x[0-9a-fA-F]{64}$/, "Invalid tx hash")
          .optional(),
      })
      .optional(),

    /** Payment configuration (optional — populated by node:activate-payments) */
    payments_in: z
      .object({
        /** Inbound payment configuration for USDC credits top-up */
        credits_topup: creditsTopupSpecSchema,
      })
      .optional(),

    /**
     * Outbound payment configuration (optional). Declares the human-custodied
     * steward wallet that settles vendor invoices via manual crypto checkout.
     * Besides the 0xSplits distribute, this is the operator wallet's only
     * outbound destination (a single pinned address, funded by withdrawToSteward).
     */
    payments_out: z
      .object({
        /** Human-custodied wallet that settles vendor invoices (OpenRouter, Cherry). */
        steward_wallet: stewardWalletSpecSchema,
      })
      .optional(),

    /** Governance schedule configuration (optional — defaults to empty schedules) */
    /**
     * Unified governance section — DAO identity (contracts + chain) + council
     * schedules. Required (every node declares its governance binding); inner
     * fields optional so DAO identity can be incomplete pre-activation, and
     * `schedules` defaults to [].
     */
    governance: governanceSpecSchema,

    /**
     * Node-facing recurring-work schedules (story.5008). The node declares
     * recurring jobs; its RecurringWorkPort reconciles them into its Temporal namespace.
     * The operator-owned syncNodeSchedules remains the compatibility path. Optional — defaults to
     * empty. Distinct from `governance.schedules` (operator charters): this is the
     * node-author-facing contract (exactly one route, graph, or workflow target;
     * no operator vocab leak).
     */
    schedules: nodeSchedulesSchema.optional().default([]),

    /**
     * Provider-neutral app-tier services. Omitted by existing nodes; the
     * accessor supplies the legacy one-public-app default without requiring an
     * author migration.
     */
    deployment: nodeDeploymentSchema.optional(),

    /**
     * Retired (bug.5254): refused with a fixed message. A node secret is declared once, in
     * `.cogni/secrets-catalog.yaml` with `workloads`. Declared here (and not left to `.passthrough()`) so a
     * stale repo-spec fails loudly instead of its keys being silently dropped.
     */
    secret_refs: retiredSecretRefsSchema,

    /** Provider-neutral state substrate requested by this sovereign node. */
    state: nodeStateSpecSchema.optional(),

    /** PR review on/off + model selection (optional — defaults to enabled). */
    review: reviewConfigSchema.optional(),

    /** Work-item & artifact merge-gate policy, read from `main` by the operator. */
    merge_gate: mergeGateSpecSchema.optional(),

    /** PR review gate configuration (optional — gates run in declared order). */
    gates: gatesArraySchema.optional(),

    /** Whether gate errors/timeouts result in failure instead of neutral. */
    fail_on_error: z.boolean().optional().default(false),

    /** Node registry — operator-only. Declares child nodes in the monorepo. */
    nodes: z.array(nodeRegistryEntrySchema).optional(),
  })
  // `.passthrough()` (not `.strict()`) is deliberate: a sovereign fork may extend its OWN repo-spec
  // with fields Cogni's schema does not know, and this parser runs at RUNTIME against every node's
  // spec — rejecting an unknown key would break a fork mid-flight. Cogni-owned specs must NOT
  // accumulate undeclared keys; that discipline is enforced by code review on this repo, and every
  // field Cogni itself relies on is modeled above (so a Cogni block never rides passthrough).
  .passthrough()
  .superRefine((spec, ctx) => {
    const declaresNodeWorkflow = spec.schedules.some(
      (schedule) => schedule.workflow !== undefined
    );
    const declaresWorkflowWorker = spec.deployment?.services.some(
      (service) => service.runtime_profile === "cogni-workflow-worker-v1"
    );
    if (declaresNodeWorkflow && !declaresWorkflowWorker) {
      ctx.addIssue({
        code: "custom",
        path: ["schedules"],
        message:
          "A schedule with `workflow` requires deployment.services to declare cogni-workflow-worker-v1",
      });
    }
  });

export type RepoSpec = z.infer<typeof repoSpecSchema>;
