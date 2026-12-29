// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/node-deploy/declarations`
 * Purpose: Turn a node's workload manifests (`.cogni/workloads/*.yaml`) plus its `.cogni/repo-spec.yaml`,
 *   all read at one `sourceSha` through the operator's GitHub App, into the ONE resolved
 *   `NodeWorkloadSpec` a release stores (task.5400, story.5137).
 * Scope: Pure checks; does not perform IO. The GitHub reads and the image-digest lookup live in the route; the release write lives in the store; the
 *   two-pass manifest check and the lowering live in `@cogni/repo-spec` (workload-manifest).
 * Invariants:
 *   - RESERVED_NAMES (story.5159): no manifest declares `main` or a test env key (`te<6 letters>`).
 *   - DECLARED_AT_THE_SHA: every manifest and the repo-spec come from the tree AT `sourceSha`, never
 *     from a mutable branch, and the resolved spec is frozen into the release row.
 *   - SPEC_IS_THE_NODES_OWN: the repo-spec `node_id` must equal the requested node; a tree that names
 *     another node is refused, so a caller can never deploy another node's workloads.
 *   - WHOLE_SET_CHECKED: all of the node's manifests are checked together (ids unique, ids differ from
 *     workload names) before any one workload resolves, so a refused sibling refuses the release.
 *   - EXCLUSIVE_IS_OWNED (CD6, task.5519): `cogni.dev/exclusive: "true"` lowers `exclusive: true` on
 *     `app`/worker specs while `state` refuses it. `COGNI_EXCLUSIVE_EPOCH` and `COGNI_EXCLUSIVE_MODE` are
 *     runtime-owned (`runtimeOwnedEnvKeys`), so neither manifest variables nor sibling bindings can set them.
 *   - BUILT_IMAGE_IS_DIGEST_PINNED: an image of `.` lowers to the `builtImage` digest the caller resolved
 *     (`repo@sha256:<digest>`), or, when the caller defers (`pendingImage`, ALWAYS_DEFER, story.5137), to
 *     `<image_repository>:sha-<sha>` with `imagePending: true`; the sequencer pins the digest write-once
 *     before the first paid create. With neither it is refused `built_image_unresolved`, so a mutable tag
 *     never reaches a create.
 *   - SECRET_KEYS_ARE_DECLARED_NOT_DISCOVERED (task.5405): an `app` carries the explicit, value-free list
 *     of secret KEY names it may receive: the `cogni-node-app-v1` profile keys plus the catalog entries
 *     whose `workloads` names the app service (`resolveRuntimeProfileSecretRefs`, the helper the
 *     Crossplane lane used). Any operator/fleet/substrate credential on that list is refused here (`secret_ref_refused`), so
 *     it can never reach rented compute; fleet-inherited keys that are merely in the bucket are not
 *     on the list and are never delivered.
 *   - CATALOG_IS_THE_ONLY_SECRET_DECLARATION (bug.5254): a node's `.cogni/secrets-catalog.yaml` at the same
 *     sha is the ONE place a node declares a secret. Its entries whose `workloads` names the workload's
 *     repo-spec service are the keys beyond the profile. A repo-spec that still carries `secret_refs` is
 *     refused (`secret_ref_refused`, fixed message), never stripped (CD1). The catalog is checked whole
 *     (`parseNodeSecretsCatalog`, pass 1 + sovereign pass 2) before any workload resolves; a refused
 *     catalog refuses the release (`secrets_catalog_refused`). A catalog-projected key must be node-owned:
 *     a substrate-reserved, fleet-inherited or off-cluster-denied key is refused.
 *   - WORKER_SECRET_KEY (bug.5670): a separate worker and each private companion may hold only keys
 *     `isWorkerSecretKey` passes: never an operator/fleet credential, an app profile key (so no `DATABASE_URL`)
 *     or the migration DSN. A refused key is `secret_ref_refused` before any paid call. This is what makes
 *     the sequencer's `databaseBinding: "none"` for a worker true by construction.
 *   - PLACEMENT_FOLLOWS_ENV (story.5141): the app carries the manifest's placement set for `env`
 *     (`placement.requiredCountryCodes`), frozen into the release with the rest of the spec (CD3).
 *   - SERVICE_PARTITION (bug.5666, bug.5692): for each app workload with companions or a qualification,
 *     every repo-spec service is a container of that workload OR the single container of one separate
 *     worker workload (a workload whose NAME is the service name), never both and never neither. Exception:
 *     another app workload named for the public main service is a replica lane on its own host (APP_REPLICA,
 *     e.g. a canary beside `app`); a companion claimed twice is still refused. Several qualifying workloads
 *     are allowed only while none has companions; no two workloads share a host. This is the ONE place the
 *     rule is enforced: the release selection (artifact-selection.ts) only prunes to the workload's own
 *     frozen services and adds no second guard. A node whose app is plain skips the check.
 *   - ROUTE_BINDINGS (task.5560): `routeBindings` exist only on the node app and never target an operator-owned,
 *     declared secret or sibling-bound key (`routeBindingRefusal`); `APP_ALIAS_HOSTS` only as the `aliasHosts` output.
 *   - HOST_FOLLOWS_ENV: a manifest names its PRODUCTION host; other environments get the
 *     `-test` (candidate-a) / `-preview` / `-dev` sibling of its first label, so one manifest serves
 *     every environment without a per-env copy.
 * Side-effects: none
 * Links: artifact-selection.ts, node-app-env.ts, bug.5568
 * @internal
 */

import {
  catalogSecretKeysFor,
  extractNodeId,
  extractNodeServices,
  lowerWorkloadManifests,
  type NodeSecretsCatalogEntry,
  parseNodeSecretsCatalog,
  parseRepoSpec,
  RETIRED_SECRET_REFS_MESSAGE,
  resolveRuntimeProfileSecretRefs,
  SecretsCatalogError,
  WorkloadManifestError,
  type WorkloadManifestFile,
  type WorkloadManifestIssue,
} from "@cogni/repo-spec";

import { parse as parseYaml } from "yaml";

import { isTestEnvKey, type NodeWorkloadSpec } from "@/ports";
import type { WorkloadZoneBinding } from "@/shared/node-registry/fleet-ownership";
import {
  inheritedKeyOwner,
  isNodeOwnedSecretKey,
  isOffClusterWorkloadSecretKey,
} from "@/shared/secrets/node-secrets-reserved.data";
import {
  aliasHostRefusal,
  hostForEnv,
  hostOwnedBy,
  sameHostname,
  siblingLabel,
} from "./edge";
import {
  APP_ALIAS_HOST_KEY,
  isWorkerSecretKey,
  routeBindingRefusal,
  runtimeOwnedEnvKeys,
} from "./node-app-env";
import {
  aliasHostsOf,
  hasCompanionsOrQualification,
  publicHostsOf,
} from "./spec";

export { HOST_ENVS, hostForEnv } from "./edge";

export type DeclarationErrorCode =
  | "repo_spec_unparseable"
  | "node_mismatch"
  | "workload_not_declared"
  | "workload_manifest_refused"
  | "secret_ref_refused"
  | "secrets_catalog_refused";

export class DeclarationError extends Error {
  constructor(
    readonly code: DeclarationErrorCode,
    message: string,
    readonly issues: readonly WorkloadManifestIssue[] = []
  ) {
    super(message);
    this.name = "DeclarationError";
  }
}

/**
 * Fixed 422 messages of the service partition (bug.5666). Each is a constant: none quotes repo-spec
 * text (NO_SOURCE_ECHO), and each refusal has its own text so a node developer can tell them apart.
 */
export const REFUSAL = {
  twoApps:
    "a node with companions may have only one workload with companions or a qualification",
  noWorkload: "a repo-spec service is in no workload",
  sharedHost: "two workloads of a node may not name the same public host",
  doubleClaim:
    "a repo-spec service is in the app workload and claimed by another workload",
  workerShape:
    "a separate worker must be one plain container named for its service, with no runtime profile or bindings",
  bindingToWorker: "an app binding may not target a separate worker",
} as const;

export const ALIAS_ON_NON_PRIMARY =
  "only the node's primary app workload may declare aliasHosts";

export function resolveWorkloadDeclaration(input: {
  readonly workloadZone: WorkloadZoneBinding;
  readonly nodeSlug: string;
  readonly catalogSlugs: readonly string[];
  readonly repoSpecText: string;
  readonly manifests: readonly WorkloadManifestFile[];
  /** The node's `.cogni/secrets-catalog.yaml` at the same sha; `null` or absent = no catalog. */
  readonly secretsCatalogText?: string | null | undefined;
  readonly nodeId: string;
  readonly env: string;
  readonly workload: string;
  /** The digest-pinned image node CI built at the source sha; resolves a manifest image of `.`. */
  readonly builtImage?: string | undefined;
  /** `<image_repository>:sha-<sha>`: defers a manifest image of `.` to the sequencer (story.5137). */
  readonly pendingImage?: string | undefined;
  readonly sourceRepository?: string | undefined;
}): NodeWorkloadSpec {
  // NO_SOURCE_ECHO: parse the YAML without pretty errors, and never return the parser's or the
  // schema's message (either can quote repo-spec text).
  let raw: unknown;
  try {
    raw = parseYaml(input.repoSpecText, {
      prettyErrors: false,
      logLevel: "error",
    });
  } catch {
    throw new DeclarationError(
      "repo_spec_unparseable",
      "repo-spec is not valid YAML"
    );
  }
  let spec: ReturnType<typeof parseRepoSpec>;
  try {
    spec = parseRepoSpec(raw);
  } catch (error) {
    // A retired `secret_refs` fails with its own fixed text (bug.5254). Surface that constant only: the
    // schema's message can quote repo-spec text (NO_SOURCE_ECHO). The release is refused, never stripped.
    if (
      error instanceof Error &&
      error.message.includes(RETIRED_SECRET_REFS_MESSAGE)
    )
      throw new DeclarationError(
        "secret_ref_refused",
        RETIRED_SECRET_REFS_MESSAGE
      );
    throw new DeclarationError(
      "repo_spec_unparseable",
      "repo-spec does not match the repo-spec schema"
    );
  }
  if (extractNodeId(spec) !== input.nodeId)
    throw new DeclarationError(
      "node_mismatch",
      "the repo-spec at this sha belongs to a different node"
    );
  const catalog = checkSecretsCatalog(
    spec,
    input.nodeSlug,
    input.secretsCatalogText ?? null
  );
  let workloads: NodeWorkloadSpec[];
  try {
    workloads = lowerWorkloadManifests(input.manifests, {
      env: input.env,
      ...(input.builtImage ? { builtImage: input.builtImage } : {}),
      ...(input.pendingImage ? { pendingImage: input.pendingImage } : {}),
    });
  } catch (error) {
    if (error instanceof WorkloadManifestError)
      throw new DeclarationError(
        "workload_manifest_refused",
        error.message,
        error.issues.slice(0, 20)
      );
    throw error;
  }
  // RESERVED_NAMES (story.5159): `te<6 letters>` is the key shape of a test env and `main` is the instance name
  // of the app. A manifest may declare neither, so a v1 POST can never record a test env and a node cannot
  // spoof one. The whole set is refused, like any other manifest refusal.
  const reserved = workloads.find(
    (w) => isTestEnvKey(w.name) || w.name === "main"
  );
  if (reserved)
    throw new DeclarationError(
      "workload_manifest_refused",
      `a workload may not be named "${reserved.name}": te<6 letters> is the key of a test env and "main" is the instance name of the app`
    );
  const declared = workloads.find((w) => w.name === input.workload);
  if (!declared)
    throw new DeclarationError(
      "workload_not_declared",
      `workload ${input.workload} is not declared by any .cogni/workloads/*.yaml manifest`
    );
  // ONE_COMPANION_APP (bug.5666, bug.5692): a workload with companions is the only one with companions or
  // a qualification, so its companions never run in two lanes. Several qualifying workloads with no
  // companions (an app and its canary) are allowed; each is its own lane of the app.
  const qualifying = workloads.filter(hasCompanionsOrQualification);
  if (qualifying.length > 1 && qualifying.some((w) => w.companions?.length))
    throw new DeclarationError("workload_manifest_refused", REFUSAL.twoApps);
  // ONE_HOST_PER_WORKLOAD (bug.5692, task.5555): the edge keeps one record per host, so two lanes or
  // aliases on one host would be two writers. The message quotes no host.
  const hosts = workloads.flatMap(publicHostsOf);
  if (hosts.some((h, i) => hosts.slice(i + 1).some((o) => sameHostname(h, o))))
    throw new DeclarationError("workload_manifest_refused", REFUSAL.sharedHost);
  // Validate the complete Score/declaration bridge BEFORE the environment cascade.
  for (const workload of workloads) {
    if ("http" in workload.expose) {
      const sibling = siblingLabel({
        binding: input.workloadZone,
        host: workload.expose.http.host,
        env: "production",
        slug: input.nodeSlug,
        workload: workload.name,
        worker: isWorkerService(spec, workload.name),
      });
      if (
        !hostOwnedBy(
          input.workloadZone,
          workload.expose.http.host,
          "production",
          input.nodeSlug,
          sibling
        )
      )
        throw new DeclarationError(
          "workload_manifest_refused",
          "declaration must name this node's permitted production-form workload host"
        );
      const aliases = aliasHostsOf(workload);
      if (aliases.length > 0) {
        if (sibling !== undefined)
          throw new DeclarationError(
            "workload_manifest_refused",
            ALIAS_ON_NON_PRIMARY
          );
        for (const alias of aliases) {
          const refusal = aliasHostRefusal({
            binding: input.workloadZone,
            host: alias,
            env: "production",
            slug: input.nodeSlug,
            catalogSlugs: input.catalogSlugs,
          });
          if (refusal)
            throw new DeclarationError("workload_manifest_refused", refusal);
        }
      }
    }
    if (
      workload.kind === "app" &&
      !isWorkerService(spec, workload.name) &&
      (APP_ALIAS_HOST_KEY in workload.env ||
        workload.bindings.some((b) => b.env === APP_ALIAS_HOST_KEY))
    )
      throw new DeclarationError(
        "workload_manifest_refused",
        `${APP_ALIAS_HOST_KEY} is reserved for the operator's alias host identity`
      );
    // ROUTE_BINDINGS (task.5560): a route output binds only on the node app, never onto an operator-owned,
    // secret or sibling-bound key (literal env and state bindings are disjoint by lowering + schema).
    if (workload.routeBindings?.length) {
      if (workload.kind !== "app" || isWorkerService(spec, workload.name))
        throw new DeclarationError(
          "workload_manifest_refused",
          "only the node's app workload may bind route outputs"
        );
      const secretKeys = appSecretKeys(spec, catalog);
      const siblingKeys = new Set(
        extractNodeServices(spec).flatMap((s) =>
          s.visibility === "public" ? Object.keys(s.bindings) : []
        )
      );
      for (const b of workload.routeBindings) {
        const refusal =
          routeBindingRefusal(b, secretKeys) ??
          (siblingKeys.has(b.env)
            ? `${b.env} is a sibling binding; a route binding needs its own env name`
            : undefined);
        if (refusal)
          throw new DeclarationError("workload_manifest_refused", refusal);
      }
    }
    if (!hasCompanionsOrQualification(workload)) continue;
    const services = extractNodeServices(spec);
    const main = services.find((s) => s.visibility === "public");
    if (
      !main ||
      (workload.serviceName !== "app" && workload.serviceName !== main.name) ||
      main.port !== workload.port ||
      !spec.deployment ||
      !input.pendingImage ||
      !input.sourceRepository
    )
      throw new DeclarationError(
        "workload_manifest_refused",
        "companion release requires matching public port and same-source build declarations"
      );
    const scoreNames = new Set([
      main.name,
      ...(workload.companions ?? []).map((c) => c.name),
    ]);
    // PARTITION (bug.5666): every repo-spec service is a container of this app workload OR the single
    // container of its own separate worker workload; never both, never neither.
    for (const [index, service] of services.entries()) {
      const claims = workloads.filter(
        (w) => w !== workload && w.name === service.name
      );
      if (scoreNames.has(service.name)) {
        // APP_REPLICA (bug.5692): a plain app workload named for the public main service is a lane of the
        // app on its own host (hosts are unique per workload), not a second owner; any other claim is a double claim.
        const replica = (w: (typeof workloads)[number]) =>
          service.name === main.name &&
          w.kind === "app" &&
          (w.serviceName ?? w.name) === main.name;
        if (claims.some((w) => !replica(w)))
          throw new DeclarationError(
            "workload_manifest_refused",
            REFUSAL.doubleClaim
          );
        continue;
      }
      const worker = claims.length === 1 ? claims[0] : undefined;
      if (!worker)
        throw new DeclarationError(
          "workload_manifest_refused",
          REFUSAL.noWorkload,
          [
            {
              // The service name is a schema-checked DNS-safe token, so naming it echoes no free text.
              code: "manifest_name_mismatch",
              path: `deployment.services[${index}]`,
              message: `service "${service.name}" is in no workload: name a manifest for it, or remove it`,
            },
          ]
        );
      if (
        worker.kind !== "app" ||
        hasCompanionsOrQualification(worker) ||
        (worker.serviceName !== undefined &&
          worker.serviceName !== worker.name) ||
        Object.keys(service.bindings).length > 0 ||
        !isWorkerService(spec, service.name)
      )
        throw new DeclarationError(
          "workload_manifest_refused",
          REFUSAL.workerShape
        );
      // WORKER_SECRET_KEY (bug.5670): a separate worker is refused the same keys as when requested by itself.
      workerSecretKeys(service.name, catalog);
    }
    for (const c of workload.companions ?? []) {
      const service = services.find((s) => s.name === c.name);
      if (
        !service ||
        service.visibility !== "private" ||
        service.runtimeProfile ||
        service.port !== c.port
      )
        throw new DeclarationError(
          "workload_manifest_refused",
          "companion must match a private unprofiled service and port"
        );
      // WORKER_SECRET_KEY (bug.5670): a companion holds the same keys a separate worker may.
      const keys = workerSecretKeys(c.name, catalog);
      if (
        Object.keys(c.env).some(
          (k) => keys.includes(k) || k in service.bindings
        )
      )
        throw new DeclarationError(
          "workload_manifest_refused",
          "companion variables conflict with declared secret or binding"
        );
    }
    for (const service of services.filter((s) => scoreNames.has(s.name))) {
      const secretKeys =
        service.name === main.name
          ? appSecretKeys(spec, catalog)
          : workerSecretKeys(service.name, catalog);
      const runtimeKeys = runtimeOwnedEnvKeys(
        service.name === main.name ? "app" : "worker",
        secretKeys
      );
      for (const [key, target] of Object.entries(service.bindings)) {
        // Cross-lease bindings stay refused: a worker has its own lease (BaaS placement).
        if (services.some((s) => s.name === target) && !scoreNames.has(target))
          throw new DeclarationError(
            "workload_manifest_refused",
            REFUSAL.bindingToWorker
          );
        const sibling = services.find((s) => s.name === target);
        const consumer =
          service.name === main.name
            ? workload
            : workload.companions?.find((c) => c.name === service.name);
        if (
          !sibling ||
          sibling.visibility !== "private" ||
          target === service.name ||
          !consumer ||
          key in consumer.env ||
          runtimeKeys.has(key) ||
          secretKeys.includes(key) ||
          (service.name === main.name &&
            workload.bindings.some((b) => b.env === key))
        )
          throw new DeclarationError(
            "workload_manifest_refused",
            "sibling binding must target a different private service without conflicting env"
          );
      }
    }
  }
  let withKeys: NodeWorkloadSpec =
    declared.kind === "app"
      ? isWorkerService(spec, declared.name)
        ? {
            ...declared,
            secretKeys: workerSecretKeys(declared.name, catalog),
            runtimeProfile: "worker",
          }
        : { ...declared, secretKeys: appSecretKeys(spec, catalog) }
      : declared;
  if (hasCompanionsOrQualification(declared)) {
    const services = extractNodeServices(spec);
    const main = services.find((s) => s.visibility === "public");
    if (
      !main ||
      !spec.deployment ||
      !input.pendingImage ||
      !input.sourceRepository
    )
      throw new DeclarationError(
        "workload_manifest_refused",
        "missing artifact plan"
      );
    const selected = services.filter(
      (s) => !s.envs || s.envs.some((e) => e === input.env)
    );
    const selectedNames = new Set(selected.map((s) => s.name));
    const bindingEnv = (name: string) =>
      Object.fromEntries(
        Object.entries(services.find((s) => s.name === name)?.bindings ?? {})
          .filter(([, target]) => selectedNames.has(target))
          .map(([k, target]) => {
            const c = declared.companions?.find((c) => c.name === target);
            if (!c)
              throw new DeclarationError(
                "workload_manifest_refused",
                "binding target missing from Score"
              );
            return [k, `http://${c.name}:${c.port}`];
          })
      );
    const companions = (declared.companions ?? [])
      .filter((c) => selectedNames.has(c.name))
      .map((c) => ({
        ...c,
        env: { ...c.env, ...bindingEnv(c.name) },
        secretKeys: workerSecretKeys(c.name, catalog),
      }));
    const { companions: _all, runtimeProfile: _profile, ...rest } = withKeys;
    withKeys = {
      ...rest,
      serviceName: main.name,
      secretKeys: appSecretKeys(spec, catalog),
      ...(companions.length ? { companions } : {}),
      env: { ...rest.env, ...bindingEnv(main.name) },
      artifactPlan: {
        repository: input.sourceRepository.toLowerCase(),
        imageRepository: input.pendingImage.replace(/:sha-[0-9a-f]{40}$/, ""),
        services: spec.deployment.services,
      },
    };
  }
  if (!("http" in withKeys.expose)) return withKeys;
  const aliasHosts = aliasHostsOf(withKeys).map((h) =>
    hostForEnv(h, input.env)
  );
  return {
    ...withKeys,
    expose: {
      http: {
        host: hostForEnv(withKeys.expose.http.host, input.env),
        ...(aliasHosts.length > 0 ? { aliasHosts } : {}),
      },
    },
  };
}

/**
 * Does the node's repo-spec at the serving sha declare `state.database.reset: supported`? (story.5036 slice 2,
 * CD1: the reset verb never accepts a request its node's migrator cannot honor.) False for an absent flag, an
 * absent `state` block, or a repo-spec that does not parse (the caller has already resolved the same text
 * through `resolveWorkloadDeclaration`, so a parse failure here is not reachable in practice).
 */
export function declaresDatabaseReset(repoSpecText: string): boolean {
  try {
    const spec = parseRepoSpec(
      parseYaml(repoSpecText, { prettyErrors: false, logLevel: "error" })
    );
    return spec.state?.database.reset === "supported";
  } catch {
    return false;
  }
}

/**
 * The generate recipes for a resolved release (bug.5254): every key the spec already carries (app, worker
 * or companion `secretKeys`) that the node catalog declares `source: agent` with a generator. The key SET
 * is the spec's (one derivation, CD2); the catalog only supplies each key's recipe. The inputs passed
 * `resolveWorkloadDeclaration`, so they parse.
 */
export function generatedSecretRecipes(input: {
  readonly repoSpecText: string;
  readonly secretsCatalogText: string | null;
  readonly nodeSlug: string;
  readonly spec: NodeWorkloadSpec;
}): Record<string, { kind: "hex" | "base64"; bytes: number }> {
  if (input.secretsCatalogText === null || input.spec.kind !== "app") return {};
  const repoSpec = parseRepoSpec(
    parseYaml(input.repoSpecText, { prettyErrors: false, logLevel: "error" })
  );
  const catalog = parseNodeSecretsCatalog(input.secretsCatalogText, {
    nodeSlug: input.nodeSlug,
    serviceNames: extractNodeServices(repoSpec).map((s) => s.name),
  });
  const wanted = new Set([
    ...(input.spec.secretKeys ?? []),
    ...(input.spec.companions ?? []).flatMap((c) => c.secretKeys ?? []),
  ]);
  const out: Record<string, { kind: "hex" | "base64"; bytes: number }> = {};
  // Only an entry that PROJECTS the key (non-empty `workloads`) may generate it: that is the entry
  // `checkSecretsCatalog` proved node-owned. A profile key the catalog merely names never qualifies.
  for (const e of catalog)
    if (
      e.source === "agent" &&
      e.generate &&
      e.workloads.length > 0 &&
      wanted.has(e.name)
    )
      out[e.name] = { kind: e.generate.kind, bytes: e.generate.bytes };
  return out;
}

/**
 * Check the node's secrets catalog whole (bug.5254). Every key a catalog entry projects into a workload
 * must be node-owned: never substrate-reserved (the substrate mints it), fleet-inherited (another owner
 * holds the value) or off-cluster-denied (an operator/fleet credential).
 */
function checkSecretsCatalog(
  spec: ReturnType<typeof parseRepoSpec>,
  nodeSlug: string,
  text: string | null
): readonly NodeSecretsCatalogEntry[] {
  let catalog: readonly NodeSecretsCatalogEntry[];
  try {
    catalog = parseNodeSecretsCatalog(text, {
      nodeSlug,
      serviceNames: extractNodeServices(spec).map((s) => s.name),
    });
  } catch (error) {
    if (error instanceof SecretsCatalogError)
      throw new DeclarationError("secrets_catalog_refused", error.message);
    throw error;
  }
  // A projected key must never be a fleet credential: not fleet-inherited (another owner holds the
  // value) and not off-cluster-denied. That is the off-cluster denylist plus the inherited check. A
  // generated (`source: agent`) key must ALSO not be substrate-reserved: the substrate mints those,
  // and a second minter is the overwrite-by-another-door Gate 2 blocks. A node-owned reserved key
  // (e.g. POLY_WALLET_AEAD_KEY_HEX, `source: human`) may still be projected.
  const fleet = (k: string) =>
    inheritedKeyOwner(k) !== undefined || !isOffClusterWorkloadSecretKey(k);
  const refused = catalog
    .filter(
      (e) =>
        (e.workloads.length > 0 && fleet(e.name)) ||
        (e.source === "agent" &&
          (fleet(e.name) || !isNodeOwnedSecretKey(e.name)))
    )
    .map((e) => e.name);
  if (refused.length > 0)
    throw new DeclarationError(
      "secrets_catalog_refused",
      `catalog may not project a fleet credential or generate a substrate key; refused: ${refused.join(", ")}`
    );
  return catalog;
}

/** The repo-spec service that carries the node-app profile; a catalog names it to reach the app. */
function appServiceName(spec: ReturnType<typeof parseRepoSpec>): string {
  return (
    extractNodeServices(spec).find(
      (s) => s.runtimeProfile === "cogni-node-app-v1"
    )?.name ?? "app"
  );
}

/**
 * True when `name` is a sibling worker of the node app (task.5272): the repo-spec has a service of that
 * name with NO runtime profile AND a distinct service carrying the node-app profile. Both must hold, so
 * a node whose own app service merely lacks `runtime_profile` still lowers as the node app (fail safe).
 */
function isWorkerService(
  spec: ReturnType<typeof parseRepoSpec>,
  name: string
): boolean {
  const services = extractNodeServices(spec);
  const own = services.find((s) => s.name === name);
  return (
    own !== undefined &&
    own.runtimeProfile === undefined &&
    services.some(
      (s) => s.name !== name && s.runtimeProfile === "cogni-node-app-v1"
    )
  );
}

/**
 * The secret KEY names a worker or a private companion may receive: ONLY the catalog entries whose
 * `workloads` names its own service (no profile keys). Throws `secret_ref_refused` on any key
 * `isWorkerSecretKey` refuses: an operator/fleet credential, an app profile key or the migration DSN.
 */
function workerSecretKeys(
  name: string,
  catalog: readonly NodeSecretsCatalogEntry[]
): string[] {
  const keys = [...new Set(catalogSecretKeysFor(catalog, name))];
  const refused = keys.filter((k) => !isWorkerSecretKey(k));
  if (refused.length > 0)
    throw new DeclarationError(
      "secret_ref_refused",
      `secret keys name credentials the operator mints or binds for the app, which may not reach a worker or companion: ${refused.join(", ")}`
    );
  return keys;
}

/**
 * The secret KEY names an app may receive: profile keys first (contract order), then the catalog entries
 * whose `workloads` names the app service, deduped. Throws `secret_ref_refused` on any denylisted key.
 */
function appSecretKeys(
  spec: ReturnType<typeof parseRepoSpec>,
  catalog: readonly NodeSecretsCatalogEntry[]
): string[] {
  const keys = [
    ...new Set([
      ...resolveRuntimeProfileSecretRefs({
        runtimeProfile: "cogni-node-app-v1",
      }).map((ref) => ref.key),
      ...catalogSecretKeysFor(catalog, appServiceName(spec)),
    ]),
  ];
  const refused = keys.filter((k) => !isOffClusterWorkloadSecretKey(k));
  if (refused.length > 0)
    throw new DeclarationError(
      "secret_ref_refused",
      `secret keys name operator/fleet credentials that may not reach an off-cluster workload: ${refused.join(", ")}`
    );
  return keys;
}
