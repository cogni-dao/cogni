// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/_facades/deploy/record-node-release.server`
 * Purpose: The ONE writer of node-deploy releases (story.5137, task.5400). Records the intent to deploy ONE
 *   declared workload of one node at a source sha: reads the node's own repo-spec and manifests at the sha,
 *   lowers an image of `.` to the digest node CI built, checks the manifests, and writes an immutable
 *   release plus the desired row in one transaction. `POST /api/v1/deploy/workloads` calls it; the
 *   merge-to-preview webhook will call it too (no second brain).
 * Scope: Everything AFTER authorization and the lane refusals. It authorizes nothing, never calls the
 *   actuator and never touches DNS: the sequencer executes the intent. Its one write besides the release
 *   is creating missing catalog-declared generated keys in the node's own bucket (bug.5254). Returns a typed result (status +
 *   body) instead of an HTTP response so a non-route caller can use it.
 * Invariants:
 *   - INTENT_ONLY: `ok: true` means a release row exists, not that anything is deployed.
 *   - GENERATE_ONLY_WHAT_THE_RELEASE_NEEDS (bug.5254): just before the release row is written (after every
 *     refusal below), keys the resolved spec carries that the node catalog declares `source: agent` are
 *     created if absent in `cogni/<env>/<slug>`. Only when this operator custodies the lane
 *     (`canWriteSecretsLane`) AND the caller may manage the node's secrets (`mayGenerateSecrets`);
 *     otherwise nothing is written and the sequencer waits on `missing_keys` as before. Never overwrites,
 *     never logs a value. A writer failure is 503 `secret_generation_failed` with no release row; the
 *     POST is safe to repeat. A key wiped later is recreated by POSTing again.
 *   - DECLARED_AT_THE_SHA: the manifests and the repo-spec are read at `sourceSha` from the node's repo,
 *     and the repo-spec `node_id` must equal the requested node.
 *   - NODE_DEPLOYS_FROM_ITS_OWN_REPO: the repo comes from the node's row in the IMAGE catalog
 *     (`createNodeSourceResolver`, story.5137), never from a GitHub read of an env-specific parent repo,
 *     so every env and every caller is the same call: a remote-source node reads its own `source_repo` and
 *     image repository; an in-repo node (the operator) reads the parent repo and has no built image.
 *   - READ_NEEDS_NO_NEW_SECRET: the operator App read is tried first; a public repo the App is not
 *     installed on is read anonymously (read-only). Nothing is ever written to a node repo.
 *   - ALWAYS_DEFER (story.5137): an image of `.` lowers to `<image_repository>:sha-<sha>` with
 *     `imagePending: true` in EVERY env for EVERY caller. This facade never waits on node CI and never
 *     reads the registry: the sequencer resolves the digest once, pins it write-once on the release, and
 *     waits as `DependencyNotReady` until the image exists. Only a malformed reference is refused here: an
 *     image of `.` on a node with no image repository (the operator) is 422 `built_image_unresolved`.
 *   - REFUSED_BEFORE_PAID_CREATE: a manifest the two-pass check refuses returns 422
 *     `workload_manifest_refused` with every issue; no release row is written.
 *   - STATE_IS_CREATE_ONCE: a `state` workload that already has a desired row is refused with 409; a
 *     state lease is never replaced by a deploy.
 *   - PLACEMENT_ADMISSION (story.5141): an app whose manifest declares a placement set is refused 422
 *     `placement_country_refused` when the set names a fleet-refused country, and 409
 *     `placement_source_conflict` when the node's image-catalog row also has
 *     `required_placement_countries.<env>` (one writer, CD4). No release row is written.
 *   - DEPLOYMENT_ENV_ADMISSION (story.5176, task.5527): before placement, reset, test-env cloning, or secret
 *     generation, reads `createNodeCatalog().entryFor(node.id)` once (shared with placement) and calls
 *     `resolveDeploymentEnvRefusal`: refuses `422 env_not_declared` when declared `deployment.envs` omits
 *     `env`, or `409 env_not_admitted` when operator catalog admission fails. Operator canary bypasses.
 *   - TEST_ENV (story.5159): with a `testEnv` input (only `POST /api/v2/test-envs` passes one) the writer resolves the
 *     node's declared `app`, copies it under the key `te<6 letters>` on its own host (`test-env.ts`), refuses a
 *     copy that is not a plain stateless http app (422 `test_env_unsupported`), refuses over the cap (409
 *     `test_env_cap`, counted before any side effect and again after the row exists, so racing requests cannot
 *     leave more than `cap`), and returns the host. Without `testEnv` the v1 path is byte for byte unchanged.
 *   - DATABASE_RESET (story.5036 slice 2, `POST /api/v1/deploy/databases/reset`): with `databaseReset: true` the
 *     writer refuses 409 `reset_unsupported` unless the node's repo-spec AT `sourceSha` declares
 *     `state.database.reset: supported` (CD1: a request the node's migrator cannot honor is never accepted),
 *     then records the release with `spec.resetRequested: true` (the sequencer turns it into
 *     `MIGRATION_RESET_REQUEST_ID=<releaseId>`). Always a NEW release row, so a repeat call is a new request.
 *   - G4_STATE_ADMISSION: a new production `state` workload is refused 422 `state_admission_refused`
 *     until the off-provider backup debt row closes; the only exception is the operator node's own
 *     `canary-db`.
 *   - NO_SOURCE_ECHO: a 502 read failure never returns the GitHub/Octokit message.
 * Side-effects: IO (image catalog file read, GitHub App or anonymous contents read, operator Postgres write)
 * Links: contracts/deploy.workloads.v1.contract.ts, features/node-deploy/declarations.ts,
 *   features/node-deploy/read-declarations.ts, features/node-deploy/sequencer.ts (pinImage),
 *   hub `node-service-delivery`, hub `workload-manifest`
 * @public
 */

import { createNodeCatalog } from "@/bootstrap/capabilities/node-catalog";
import { createNodeDeployStore } from "@/bootstrap/capabilities/node-deploy-store";
import {
  createDeclarationReader,
  createNodeSourceResolver,
} from "@/bootstrap/capabilities/node-source-resolver";
import { createOperatorSecretsPlane } from "@/bootstrap/capabilities/operator-secrets-plane";
import type { DeployWorkloadInput } from "@/contracts/deploy.workloads.v1.contract";
import {
  DeclarationError,
  declaresDatabaseReset,
  generatedSecretRecipes,
  resolveWorkloadDeclaration,
} from "@/features/node-deploy/declarations";
import { resolveDeploymentEnvRefusal } from "@/features/node-deploy/deployment-envs";
import { releasePlacementRefusal } from "@/features/node-deploy/node-catalog-policy";
import {
  readWorkloadDeclarations,
  type WorkloadDeclarationsRead,
} from "@/features/node-deploy/read-declarations";
import {
  TEST_ENV_SOURCE_WORKLOAD,
  TestEnvRefusal,
  testEnvSlots,
  testEnvSpec,
} from "@/features/node-deploy/test-env";
import type { ResolvedNodeSource } from "@/ports";
import { getNodeId } from "@/shared/config";
import { serverEnv } from "@/shared/env";
import {
  resolveWorkloadZoneBinding,
  WorkloadZoneConfigError,
} from "@/shared/node-registry/fleet-ownership";
import { EVENT_NAMES } from "@/shared/observability";
import { canWriteSecretsLane } from "@/shared/secrets/secrets-lane-trust.data";

/** RESET_PENDING: a reset release this young may not have run its migrator yet (story.5036). */
const RESET_PENDING_MS = 10 * 60 * 1000;

/**
 * G4 canary-only exception: the one production state workload admitted before backups exist. It
 * holds only for the operator's OWN node (`getNodeId()`), never for another node's `canary-db`.
 */
const G4_PRODUCTION_STATE_EXCEPTION = "canary-db";

export interface RecordNodeReleaseInput {
  readonly node: { readonly id: string; readonly slug: string };
  readonly env: DeployWorkloadInput["env"];
  readonly workload: string;
  readonly sourceSha: string;
  /** `user:<id>` for a verb call; the webhook passes its own principal. */
  readonly createdBy: string;
  /** May this caller write the node's secrets? Absent = no (the webhook path). See GENERATE_ONLY_... */
  readonly mayGenerateSecrets?: (() => Promise<boolean>) | undefined;
  readonly log: {
    warn(fields: object, msg: string): void;
    info(fields: object, msg: string): void;
  };
  readonly reqId?: string;
  /**
   * Record this release as an explicit candidate database reset request (story.5036 slice 2). ABSENT on every
   * v1 and test-env call. The caller (`POST /api/v1/deploy/databases/reset`) has already pinned `env` to
   * candidate-a and `workload` to the node's `app`.
   */
  readonly databaseReset?: true | undefined;
  /**
   * Record a TEST ENV of the node's `app` instead of the named workload (story.5159, `POST /api/v2/test-envs`).
   * `key` is the new workload key (`te<6 letters>`), `cap` how many test envs the node may hold. ABSENT on every
   * v1 call, so the v1 path below is unchanged.
   */
  readonly testEnv?:
    | {
        readonly key: string;
        readonly label?: string | undefined;
        readonly cap: number;
      }
    | undefined;
}

export type RecordNodeReleaseResult =
  | {
      readonly ok: true;
      readonly releaseId: string;
      readonly desiredState: string;
      /** The recorded spec's public host (set on a test env; v1 callers ignore it). */
      readonly host?: string | undefined;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly body: Record<string, unknown>;
    };

const refused = (
  status: number,
  body: Record<string, unknown>
): RecordNodeReleaseResult => ({ ok: false, status, body });

export async function recordNodeRelease(
  input: RecordNodeReleaseInput
): Promise<RecordNodeReleaseResult> {
  const { node, env, workload, sourceSha, log } = input;
  const envConfig = serverEnv();
  const owner = envConfig.NODE_SUBMODULE_PARENT_OWNER;
  const repo = envConfig.NODE_SUBMODULE_PARENT_REPO;
  if (!owner || !repo)
    return refused(503, { error: "deploy_target_not_configured" });
  let workloadZone: ReturnType<typeof resolveWorkloadZoneBinding>;
  try {
    workloadZone = resolveWorkloadZoneBinding({
      fleetOwner: owner,
      zoneName: envConfig.NODE_DEPLOY_WORKLOAD_ZONE,
    });
  } catch (error) {
    if (error instanceof WorkloadZoneConfigError)
      return refused(503, { error: error.code });
    throw error;
  }

  let source: ResolvedNodeSource;
  let read: WorkloadDeclarationsRead;
  try {
    source = await createNodeSourceResolver().resolveNodeSource({
      nodeId: node.id,
      parentOwner: owner,
      parentRepo: repo,
    });
    if (source.owner.toLowerCase() !== workloadZone.fleetOwner)
      return refused(409, { error: "node_not_in_fleet" });
    read = await readWorkloadDeclarations(createDeclarationReader(envConfig), {
      owner: source.owner,
      repo: source.repo,
      sourceSha,
    });
  } catch (error) {
    if ((error as { code?: unknown })?.code === "catalog_missing")
      return refused(404, { error: "catalog_missing" });
    // NO_SOURCE_ECHO: never return the Octokit/GitHub message; log it for the operator instead.
    log.warn(
      {
        reqId: input.reqId,
        err: error instanceof Error ? error.message.slice(0, 300) : "unknown",
      },
      "node-deploy declaration read failed"
    );
    return refused(502, {
      error: "declaration_read_failed",
      message: "could not read the declarations at this sha",
    });
  }
  if (read.kind === "repo_spec_not_found")
    return refused(422, { error: "repo_spec_not_found" });
  if (read.kind === "refused")
    // NOTHING_SILENTLY_DROPPED: a non-*.yaml entry or too many manifests; every issue is returned.
    return refused(422, {
      error: "workload_manifest_refused",
      message: read.message,
      issues: read.issues,
    });

  // ALWAYS_DEFER: an image of `.` becomes the tag node CI publishes at this sha, pending. A node with no
  // image repository (the operator) has none, so `.` stays refused (`built_image_unresolved`).
  const pendingImage = source.imageRepository
    ? `${source.imageRepository}:sha-${sourceSha.toLowerCase()}`
    : undefined;
  let spec: ReturnType<typeof resolveWorkloadDeclaration>;
  try {
    spec = resolveWorkloadDeclaration({
      workloadZone,
      nodeSlug: node.slug,
      repoSpecText: read.repoSpecText,
      manifests: read.manifests,
      secretsCatalogText: read.secretsCatalogText,
      nodeId: node.id,
      env,
      // A test env copies the node's declared `app` manifest; v1 resolves the workload it was asked for.
      workload: input.testEnv ? TEST_ENV_SOURCE_WORKLOAD : workload,
      pendingImage,
      sourceRepository: `${source.owner}/${source.repo}`,
    });
  } catch (error) {
    if (error instanceof DeclarationError)
      return refused(error.code === "workload_not_declared" ? 404 : 422, {
        error: error.code,
        message: error.message,
        ...(error.issues.length > 0 ? { issues: error.issues } : {}),
      });
    throw error;
  }

  const catalogEntry = await createNodeCatalog().entryFor(node.id);
  const catalogRow = catalogEntry?.row;
  const isOperatorCanary = node.id.toLowerCase() === getNodeId().toLowerCase();
  const envRefusal = resolveDeploymentEnvRefusal({
    repoSpecText: read.repoSpecText,
    catalogRow,
    env,
    isOperatorCanary,
  });
  if (envRefusal) return refused(envRefusal.status, envRefusal.body);

  if (spec.placement) {
    const placementRefusal = releasePlacementRefusal({
      spec,
      catalogRow,
      env,
    });
    if (placementRefusal)
      return refused(placementRefusal.status, {
        error: placementRefusal.error,
        message: placementRefusal.message,
      });
  }

  if (input.databaseReset) {
    if (input.testEnv || spec.kind !== "app")
      return refused(422, { error: "database_reset_requires_app" });
    if (!declaresDatabaseReset(read.repoSpecText))
      return refused(409, {
        error: "reset_unsupported",
        message:
          "this node's repo-spec at the serving sha does not declare state.database.reset: supported",
      });
    spec = { ...spec, resetRequested: true };
  }

  let recordedWorkload = workload;
  if (input.testEnv) {
    try {
      spec = testEnvSpec(spec, {
        key: input.testEnv.key,
        slug: node.slug,
        binding: workloadZone,
        label: input.testEnv.label,
      });
    } catch (error) {
      if (error instanceof TestEnvRefusal)
        return refused(422, { error: error.code, message: error.message });
      throw error;
    }
    recordedWorkload = input.testEnv.key;
  }

  // G4: no NEW production state until the off-provider backup debt row closes (hub
  // node-service-delivery, debt ledger). `canary-db` is the one canary-only exception: it holds
  // canary boot rows, no user data. Lift this guard when that debt row closes.
  if (
    env === "production" &&
    spec.kind === "state" &&
    !(node.id === getNodeId() && workload === G4_PRODUCTION_STATE_EXCEPTION)
  )
    return refused(422, {
      error: "state_admission_refused",
      message:
        "a new production state workload is refused until off-provider backups exist (G4)",
    });

  const store = createNodeDeployStore();
  if (spec.kind === "state") {
    const existing = await store.getDesired({
      nodeId: node.id,
      env,
      workload,
    });
    if (existing) return refused(409, { error: "state_workload_exists" });
  }

  // RESET_PENDING (story.5036): a test env shares the node's candidate database; one opened while a reset
  // release is still young would be wiped under it.
  if (input.testEnv) {
    const appDesired = await store.getDesired({
      nodeId: node.id,
      env,
      workload: TEST_ENV_SOURCE_WORKLOAD,
    });
    const appRelease = appDesired
      ? await store.getRelease(appDesired.releaseId)
      : undefined;
    if (
      appRelease?.spec.resetRequested &&
      Date.now() - appRelease.createdAt.getTime() < RESET_PENDING_MS
    )
      return refused(409, {
        error: "reset_pending",
        message:
          "this node's candidate database has a reset in progress; open the test env after it lands",
      });
  }

  // CAP (story.5159): a refusal, never a queue. Counted before any side effect (secret generation, the row).
  if (input.testEnv) {
    const held = await testEnvSlots(store, node.id, env);
    if (held.length >= input.testEnv.cap)
      return refused(409, {
        error: "test_env_cap",
        cap: input.testEnv.cap,
        running: held.length,
      });
  }

  const recipes = generatedSecretRecipes({
    repoSpecText: read.repoSpecText,
    secretsCatalogText: read.secretsCatalogText,
    nodeSlug: node.slug,
    spec,
  });
  const skipReason =
    Object.keys(recipes).length === 0
      ? undefined
      : node.slug === "operator"
        ? "operator_bucket"
        : !canWriteSecretsLane(
              envConfig.DEPLOY_ENVIRONMENT ?? "",
              env,
              envConfig.FLEET_CONTROL_ENV
            )
          ? "lane_not_custodied"
          : (await input.mayGenerateSecrets?.()) !== true
            ? "caller_lacks_manage_secrets"
            : undefined;
  if (skipReason)
    // The release still records; the sequencer waits on `missing_keys` until a value exists.
    log.info(
      {
        event: EVENT_NAMES.NODE_DEPLOY_SECRET_GENERATION,
        reqId: input.reqId,
        nodeId: node.id,
        env,
        workload,
        keys: Object.keys(recipes),
        outcome: "skipped",
        reason: skipReason,
      },
      EVENT_NAMES.NODE_DEPLOY_SECRET_GENERATION
    );
  else if (Object.keys(recipes).length > 0) {
    try {
      const result = await createOperatorSecretsPlane(
        envConfig
      ).ensureGeneratedKeys({ env, nodeSlug: node.slug, recipes });
      log.info(
        {
          event: EVENT_NAMES.NODE_DEPLOY_SECRET_GENERATION,
          reqId: input.reqId,
          nodeId: node.id,
          env,
          workload,
          keys:
            result.generated.length > 0
              ? result.generated
              : Object.keys(recipes),
          version: result.version,
          outcome: result.generated.length > 0 ? "generated" : "present",
        },
        EVENT_NAMES.NODE_DEPLOY_SECRET_GENERATION
      );
    } catch (error) {
      log.warn(
        {
          event: EVENT_NAMES.NODE_DEPLOY_SECRET_GENERATION,
          reqId: input.reqId,
          nodeId: node.id,
          env,
          workload,
          keys: Object.keys(recipes),
          outcome: "failed",
          code: (error as { code?: unknown })?.code ?? "unknown",
        },
        EVENT_NAMES.NODE_DEPLOY_SECRET_GENERATION
      );
      return refused(503, { error: "secret_generation_failed" });
    }
  }

  const { release, desired } = await store.recordRelease({
    nodeId: node.id,
    env,
    workload: recordedWorkload,
    sourceSha,
    spec,
    createdBy: input.createdBy,
  });
  // CAP RACE (story.5159): two requests can both pass the count above. After the row exists, recount and rank
  // the held rows (updatedAt, key). A request ranked past the cap stops its own row and is refused, so racing
  // requests cannot leave more than `cap` rows. Residual: two POSTs whose commit order differs from their
  // `updatedAt` order can both pass; the role connection limit (bug.5637) then refuses connections, never data.
  if (input.testEnv) {
    const held = await testEnvSlots(store, node.id, env);
    const rank = held.findIndex((d) => d.workload === recordedWorkload);
    if (rank >= input.testEnv.cap) {
      await store.requestStop(
        { nodeId: node.id, env, workload: recordedWorkload },
        { by: "system:test-env-cap", releaseId: release.id }
      );
      return refused(409, {
        error: "test_env_cap",
        cap: input.testEnv.cap,
        running: held.length - 1,
      });
    }
  }
  return {
    ok: true,
    releaseId: release.id,
    desiredState: desired.state,
    ...(input.testEnv && "http" in spec.expose
      ? { host: spec.expose.http.host }
      : {}),
  };
}
