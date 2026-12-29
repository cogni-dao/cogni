// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Score `${resources...}` placeholders are literal manifest text

/**
 * Module: `@cogni/repo-spec/workload-manifest`
 * Purpose: Check a node's workload manifests (`.cogni/workloads/<name>.yaml`, Score v1b1 format) in two
 *   passes and lower them to the existing `NodeWorkloadSpec`, so the payer, the actuator and the
 *   node-deploy sequencer stay unchanged (story.5137, hub `workload-manifest`).
 * Scope: Pure check and lowering. Does not read files or call the network: callers read the files at a
 *   source sha and pass their text.
 * Invariants:
 *   - TWO_PASSES: pass 1 is the vendored, commit-pinned Score v1b1 JSON schema. Pass 2 is Cogni policy.
 *     Pass 2 runs only on a manifest that passed pass 1. Every refusal names a stable `code` and a path.
 *   - NOTHING_SILENTLY_DROPPED: a field with no row in the mapping table is refused (`unmapped_field`),
 *     and so is any entry in `.cogni/workloads/` that is not a `*.yaml` file.
 *   - BOUNDED_INPUT: a manifest over 64 KiB is refused before YAML parsing or any regex runs on it.
 *   - DIGEST_OR_BUILT: an image is pinned by `@sha256:`, or is `.` (the image node CI built at the
 *     source sha, which the caller passes as `builtImage` (a digest) or as `pendingImage`
 *     (`<repo>:sha-<sha>`, the app is then `imagePending` and the sequencer pins the digest, story.5137).
 *   - EXCLUSIVE_REQUIRED: `cogni.dev/exclusive` must be present and `"true"` or `"false"`; `"true"` lowers
 *     `exclusive: true` on `app`/worker specs (CD6). `COGNI_EXCLUSIVE_EPOCH` and `COGNI_EXCLUSIVE_MODE` are
 *     operator-owned and reserved across `containers.*.variables`. Qualification uses the bounded path/timeout annotations.
 *   - NO_LITERAL_SECRETS: one scanner covers variables, command and args; it never echoes the value.
 *   - OPERATOR_OWNS_URLS: an output is only a whole routed `variables` value: postgres `url`; route `host`,
 *     `aliasHosts` (needs `params.aliasHosts`) lowered to `routeBindings`, omitted when empty (task.5560).
 *   - DATA_HAS_AN_ID: a data-bearing dependency (`postgres`, `knowledge`, `volume`) names an explicit
 *     `id`. Ids are unique across the node's manifests and differ from every workload name and every
 *     container key (a state and a program share the `service` log label, task.5490).
 *   - SIZE_PER_FIELD: cpu = `limits.cpu ?? requests.cpu`, memory = `limits.memory ?? requests.memory`,
 *     each field on its own (Akash rents one size); storage = `cogni.dev/ephemeral-storage` or 256Mi.
 *   - PLACEMENT_IS_THE_NODES (story.5141): `cogni.dev/placement-countries` (every env) and
 *     `cogni.dev/placement-countries-<env>` (replaces it for one env) are comma lists of unique uppercase
 *     ISO 3166-1 alpha-2 codes, 1..32 of them; anything else is `invalid_annotation`. The app lowers with
 *     the set for the release env (`placement.requiredCountryCodes`), so the release pins it with the
 *     source sha (CD3). A declared set is never dropped: lowering it without a deploy env is refused.
 *   - SUPPORTED_IN_THIS_VERSION: dependencies `postgres` (class `dedicated`, lowered to a `state`
 *     workload named by its id, from the operator-owned profile below) and `route`. Anything else is
 *     `unsupported_dependency_type` / `unsupported_dependency_class`.
 * Side-effects: none
 * Links: packages/repo-spec/src/vendor/score-v1b1.schema.ts, .cogni/workloads/canary.yaml,
 *   hub `workload-manifest`, hub `node-service-delivery`
 * @public
 */

import Ajv2020, { type ValidateFunction } from "ajv/dist/2020.js";
import { parse as parseYaml, YAMLError } from "yaml";

import {
  MAX_WORKLOAD_ALIAS_HOSTS,
  type NodeWorkloadSpec,
  nodeWorkloadSpecSchema,
  ROUTE_BINDING_OUTPUTS,
  type RouteBindingOutput,
} from "./schema.js";
import { SCORE_V1B1_SCHEMA_TEXT } from "./vendor/score-v1b1.schema.js";

/** Directory (relative to the node repo root) that holds one manifest per workload. */
export const WORKLOAD_MANIFEST_DIR = ".cogni/workloads";
/** A manifest file is `<metadata.name>.yaml`. */
export const WORKLOAD_MANIFEST_SUFFIX = ".yaml";
/** Upper bound on manifests per node, so one read cannot fan out without limit. */
export const MAX_WORKLOAD_MANIFESTS = 16;
/** Upper bound on one manifest's UTF-8 size, checked before any parse or regex runs on it. */
export const MAX_WORKLOAD_MANIFEST_BYTES = 64 * 1024;

export type WorkloadManifestIssueCode =
  | "manifest_unparseable"
  | "schema_invalid"
  | "unmapped_field"
  | "invalid_name"
  | "manifest_name_mismatch"
  | "duplicate_workload_name"
  | "too_many_manifests"
  | "manifest_too_large"
  | "unexpected_manifest_entry"
  | "image_not_digest_pinned"
  | "built_image_unresolved"
  | "exclusive_missing"
  | "reserved_variable"
  | "unknown_annotation"
  | "invalid_annotation"
  | "literal_secret"
  | "unsupported_dependency_type"
  | "unsupported_dependency_class"
  | "data_resource_id_required"
  | "duplicate_data_resource_id"
  | "data_resource_id_is_workload_name"
  | "data_resource_id_is_container_key"
  | "placeholder_not_whole_value"
  | "unsupported_placeholder"
  | "probe_port_mismatch"
  | "readiness_probe_required"
  | "route_invalid"
  | "invalid_quantity"
  | "container_count_invalid"
  | "lowered_spec_invalid";

export interface WorkloadManifestIssue {
  readonly code: WorkloadManifestIssueCode;
  /** Dotted path inside the manifest, e.g. `containers.app.variables.DATABASE_URL`. */
  readonly path: string;
  readonly message: string;
  /** The manifest file path, when the caller supplied one. */
  readonly file?: string;
}

/** Thrown when any manifest is refused. Carries every issue found, not only the first. */
export class WorkloadManifestError extends Error {
  readonly code: WorkloadManifestIssueCode;
  constructor(readonly issues: readonly WorkloadManifestIssue[]) {
    const first = issues[0];
    super(
      issues
        .slice(0, 5)
        .map((i) => `${i.file ? `${i.file}: ` : ""}${i.path}: ${i.message}`)
        .join("; ")
        .slice(0, 1000) || "workload manifest refused"
    );
    this.name = "WorkloadManifestError";
    this.code = first?.code ?? "schema_invalid";
  }
}

// ---------------------------------------------------------------------------
// The Score shape after pass 1 (only the parts pass 2 and the lowering read)
// ---------------------------------------------------------------------------

interface ScoreQuantities {
  readonly cpu?: string;
  readonly memory?: string;
}

interface ScoreContainer {
  readonly image: string;
  readonly command?: readonly string[];
  readonly args?: readonly string[];
  readonly variables?: Readonly<Record<string, string>>;
  readonly resources?: {
    readonly limits?: ScoreQuantities;
    readonly requests?: ScoreQuantities;
  };
  readonly readinessProbe?: Readonly<Record<string, unknown>> & {
    readonly httpGet?: Readonly<Record<string, unknown>> & {
      readonly path: string;
      readonly port: number;
    };
  };
  readonly [field: string]: unknown;
}

interface ScoreResource {
  readonly type: string;
  readonly class?: string;
  readonly id?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly params?: Readonly<Record<string, unknown>>;
}

interface ScoreServicePort {
  readonly port: number;
  readonly targetPort?: number;
  readonly protocol?: "TCP" | "UDP";
}

/** A manifest that passed pass 1 (the Score v1b1 schema). */
export interface ScoreWorkload {
  readonly apiVersion: "score.dev/v1b1";
  readonly metadata: Readonly<Record<string, unknown>> & {
    readonly name: string;
    readonly annotations?: Readonly<Record<string, string>>;
  };
  readonly service?: {
    readonly ports?: Readonly<Record<string, ScoreServicePort>>;
  };
  readonly containers: Readonly<Record<string, ScoreContainer>>;
  readonly resources?: Readonly<Record<string, ScoreResource>>;
}

// ---------------------------------------------------------------------------
// Policy constants
// ---------------------------------------------------------------------------

const NAME_RE = /^[a-z][a-z0-9-]{0,62}$/;
/**
 * A WORKLOAD name (and a data dependency id, which names a state workload): a DNS label that never
 * contains `-mesh-` (task.5431). The operator's attempt-key Secrets are `nd-<id8>-<workload>-mesh-<release>-a<n>`
 * and the sequencer may DELETE only names of that shape; a state password is `nd-<id8>-<workload>`, so a
 * workload named `x-mesh-y` could otherwise collide with that delete allow-list. The operator's deploy
 * contract (`deploy.workloads.v1.contract.ts`) refuses the same names; a test keeps the two in step.
 */
export const WORKLOAD_NAME_RE = /^(?!.*-mesh-)[a-z][a-z0-9-]{0,62}$/;
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const DIGEST_IMAGE_RE =
  /^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/;
const HOST_RE =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const isValidWorkloadHost = (v: unknown): v is string =>
  typeof v === "string" && v.length <= 253 && HOST_RE.test(v);
const HEALTH_PATH_RE = /^\/[A-Za-z0-9._~/-]*$/;
/** `${resources.<key>.<output>}` as a WHOLE value. */
const WHOLE_RESOURCE_PLACEHOLDER_RE = /^\$\{resources\.([^.}]+)\.([^}]+)\}$/;

/** The image node CI built at the source sha. */
export const BUILT_IMAGE_REF = ".";

/** Environment variable names reserved for the operator's exclusive-handover fence (task.5519). */
export const EXCLUSIVE_OWNED_KEYS: ReadonlySet<string> = new Set([
  "COGNI_EXCLUSIVE_EPOCH",
  "COGNI_EXCLUSIVE_MODE",
]);

const ANNOTATION = {
  exclusive: "cogni.dev/exclusive",
  versionPath: "cogni.dev/version-path",
  ephemeralStorage: "cogni.dev/ephemeral-storage",
  qualificationPath: "cogni.dev/qualification-path",
  qualificationTimeout: "cogni.dev/qualification-timeout-ms",
  // task.5539: optional "true"/"false"; "true" needs qualification-path and lowers `selection: true`
  // (absent otherwise, so a workload that does not opt in lowers byte-identically).
  selection: "cogni.dev/selection",
  placementCountries: "cogni.dev/placement-countries",
} as const;

/** The deploy envs a per-env placement set may name (`cogni.dev/placement-countries-<env>`). */
export const PLACEMENT_ENVS = ["candidate-a", "preview", "production"] as const;
export type PlacementEnv = (typeof PLACEMENT_ENVS)[number];
const placementEnvKey = (env: PlacementEnv) =>
  `${ANNOTATION.placementCountries}-${env}`;
/** Mirrors the actuator wire and the catalog cell bound (`requiredCountryCodes` max 32). */
const MAX_PLACEMENT_COUNTRIES = 32;
const COUNTRY_CODE_RE = /^[A-Z]{2}$/;

const ALLOWED_COGNI_ANNOTATIONS = new Set<string>([
  ...Object.values(ANNOTATION),
  ...PLACEMENT_ENVS.map(placementEnvKey),
]);
const DEFAULT_VERSION_PATH = "/version";
const DEFAULT_STORAGE_MI = 256;
/** The edge serves every route on port 80 (NodeWorkloadSpec has no public-port field). */
const ROUTE_SERVICE_PORT = 80;

/** Dependencies that hold data. Removing or reclassing one must never drop the data. */
export const DATA_BEARING_DEPENDENCY_TYPES: ReadonlySet<string> = new Set([
  "postgres",
  "knowledge",
  "volume",
]);

/**
 * Dependency type -> the classes this version supports (`null` = the type takes no class). A Map, not
 * an object literal, so `constructor`, `toString` and other prototype keys are never "supported".
 */
const SUPPORTED_DEPENDENCIES: ReadonlyMap<string, readonly string[] | null> =
  new Map<string, readonly string[] | null>([
    ["postgres", ["dedicated"]],
    ["route", null],
  ]);

const ALLOWED_CONTAINER_FIELDS = new Set([
  "image",
  "command",
  "args",
  "variables",
  "resources",
  "readinessProbe",
]);

/**
 * The operator-owned provisioner profile for `postgres` class `dedicated`, version 1. The manifest
 * names only the id; the operator chooses the image, the TLS boot script and the size. These values
 * are, byte for byte, the `canary-db` state workload the operator declared before manifests existed,
 * so the live production state lease keeps its identity (it is adopted, never recreated).
 * POSTGRES_PASSWORD is injected by the sequencer; clients use sslmode=require (self-signed cert).
 */
export const POSTGRES_DEDICATED_PROFILE_V1 = {
  image:
    "postgres:16@sha256:5db6dac2ef5dcff512f4f00a009c3c332b9f2f28f24277175bf3e4a3d02ef83a",
  command: [
    "bash",
    "-c",
    "mkdir -p /etc/pgtls && openssl req -new -x509 -days 30 -nodes -subj /CN=state -out /etc/pgtls/server.crt -keyout /etc/pgtls/server.key && chown postgres:postgres /etc/pgtls/server.* && chmod 600 /etc/pgtls/server.key && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/etc/pgtls/server.crt -c ssl_key_file=/etc/pgtls/server.key",
  ],
  port: 5432,
  cpu: 0.5,
  memoryMi: 512,
  storageMi: 512,
  persistent: { sizeMi: 2048, mountPath: "/var/lib/postgresql/data" },
  env: { PGDATA: "/var/lib/postgresql/data/pgdata" },
} as const;

// ---------------------------------------------------------------------------
// Literal-secret scanner (one scanner for variables, command, args)
// ---------------------------------------------------------------------------

const SECRET_NAME_RE =
  /(PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIAL)/i;

const SECRET_VALUE_PATTERNS: readonly (readonly [string, RegExp])[] = [
  [
    "a URL with an embedded password",
    /[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/:@]+:[^\s/@]+@/i,
  ],
  ["a PEM private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  [
    "a GitHub token",
    /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{20,})/,
  ],
  ["an AWS access key id", /\bAKIA[0-9A-Z]{16}\b/],
  ["an sk- API key", /\bsk-[A-Za-z0-9_-]{20,}/],
  ["a Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  [
    "a password, secret, token or key assignment",
    /\b(password|passwd|secret|token|api[_-]?key)\s*[=:]\s*['"]?[^\s'"$]{8,}/i,
  ],
];

/** Returns a description of the secret shape found, or undefined. Never returns the value. */
export function findLiteralSecret(value: string): string | undefined {
  for (const [what, re] of SECRET_VALUE_PATTERNS)
    if (re.test(value)) return what;
  if (containsJwt(value)) return "a JWT";
  return undefined;
}

const B64URL_RUN = /^[A-Za-z0-9_-]*$/;
const JWT_SEGMENT = { min: 10, max: 1024 } as const;

/**
 * Linear-time match of `\beyJ[A-Za-z0-9_-]{10,1024}\.[A-Za-z0-9_-]{10,1024}\.[A-Za-z0-9_-]{10}`. A regex
 * scan is quadratic on hostile input (every `eyJ` start re-reads up to 1024 chars), so split on dots
 * once and look only at each part's bounded tail. Each character is visited a constant number of times.
 */
function containsJwt(value: string): boolean {
  const parts = value.split(".");
  for (let i = 0; i + 2 < parts.length; i++) {
    const [head, mid, tail] = [
      parts[i] ?? "",
      parts[i + 1] ?? "",
      parts[i + 2] ?? "",
    ];
    if (mid.length < JWT_SEGMENT.min || mid.length > JWT_SEGMENT.max) continue;
    if (!B64URL_RUN.test(mid)) continue;
    if (!/^[A-Za-z0-9_-]{10}/.test(tail)) continue;
    // head must END with `eyJ` + 10..1024 base64url chars, preceded by a non-word char or the start.
    let runStart = head.length;
    while (runStart > 0 && /[A-Za-z0-9_-]/.test(head[runStart - 1] ?? ""))
      runStart--;
    const lowest = Math.max(runStart, head.length - (3 + JWT_SEGMENT.max));
    const highest = head.length - (3 + JWT_SEGMENT.min);
    for (
      let at = head.indexOf("eyJ", lowest);
      at !== -1 && at <= highest;
      at = head.indexOf("eyJ", at + 1)
    ) {
      const before = at === 0 ? "" : (head[at - 1] ?? "");
      if (!/[A-Za-z0-9_]/.test(before)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Pass 1: the vendored Score schema
// ---------------------------------------------------------------------------

let scoreValidator: ValidateFunction | undefined;

function validateScoreSchema(doc: unknown): WorkloadManifestIssue[] {
  scoreValidator ??= new Ajv2020({
    allErrors: true,
    strict: true,
    strictRequired: false,
  }).compile(JSON.parse(SCORE_V1B1_SCHEMA_TEXT) as object);
  if (scoreValidator(doc)) return [];
  return (scoreValidator.errors ?? []).slice(0, 20).map((e) => ({
    code: "schema_invalid" as const,
    path: e.instancePath.replace(/^\//, "").replace(/\//g, ".") || "(root)",
    message: `${e.message ?? "invalid"}${
      e.keyword === "additionalProperties"
        ? ` (${String((e.params as { additionalProperty?: string }).additionalProperty)})`
        : ""
    }`,
  }));
}

// ---------------------------------------------------------------------------
// Quantities
// ---------------------------------------------------------------------------

const MEMORY_UNITS: Readonly<Record<string, number>> = {
  "": 1,
  K: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  P: 1e15,
  E: 1e18,
  Ki: 2 ** 10,
  Mi: 2 ** 20,
  Gi: 2 ** 30,
  Ti: 2 ** 40,
  Pi: 2 ** 50,
  Ei: 2 ** 60,
};

/** A Kubernetes memory quantity as whole mebibytes, or undefined when it is not a whole number. */
export function quantityToMi(q: string): number | undefined {
  const m =
    /^(0\.\d+|[1-9]\d*(?:\.\d+)?)(K|M|G|T|P|E|Ki|Mi|Gi|Ti|Pi|Ei)?$/.exec(q);
  if (!m) return undefined;
  const bytes = Number(m[1]) * (MEMORY_UNITS[m[2] ?? ""] ?? Number.NaN);
  const mi = bytes / 2 ** 20;
  return Number.isInteger(mi) && mi > 0 ? mi : undefined;
}

/** A Kubernetes CPU quantity (`250m`, `1`, `0.5`) as cores. */
export function quantityToCpu(q: string): number | undefined {
  const milli = /^(\d+)m$/.exec(q);
  if (milli) return Number(milli[1]) / 1000;
  if (/^\d+(?:\.\d+)?$/.test(q)) return Number(q);
  return undefined;
}

// ---------------------------------------------------------------------------
// Placement countries (story.5141)
// ---------------------------------------------------------------------------

/** A manifest's declared placement sets: `default` for every env, `byEnv` replaces it per env. */
export interface WorkloadPlacementCountries {
  readonly default?: readonly string[];
  readonly byEnv: Partial<Record<PlacementEnv, readonly string[]>>;
}

/** Parse one placement annotation value; returns the codes or the reason it is refused. */
function parseCountryList(value: string): string[] | { refused: string } {
  const codes = value.split(",");
  if (codes.some((c) => !COUNTRY_CODE_RE.test(c)))
    return {
      refused:
        'must be a non-empty comma list of uppercase ISO 3166-1 alpha-2 codes with no spaces, e.g. "FI,NL,PT"',
    };
  if (new Set(codes).size !== codes.length)
    return { refused: "must not name a country twice" };
  if (codes.length > MAX_PLACEMENT_COUNTRIES)
    return { refused: `names at most ${MAX_PLACEMENT_COUNTRIES} countries` };
  return codes;
}

/** The placement sets a checked manifest declares (pass 2 has already refused any invalid value). */
export function placementCountriesOf(
  manifest: ScoreWorkload
): WorkloadPlacementCountries {
  const annotations = manifest.metadata.annotations ?? {};
  const read = (key: string): string[] | undefined => {
    const value = annotations[key];
    if (value === undefined) return undefined;
    const parsed = parseCountryList(value);
    if (!Array.isArray(parsed))
      throw new Error(`unreachable: pass 2 refuses ${key}`);
    return parsed;
  };
  const base = read(ANNOTATION.placementCountries);
  const byEnv: Partial<Record<PlacementEnv, readonly string[]>> = {};
  for (const env of PLACEMENT_ENVS) {
    const set = read(placementEnvKey(env));
    if (set) byEnv[env] = set;
  }
  return { ...(base ? { default: base } : {}), byEnv };
}

/** The set for one env: its own set, else the base set, else `undefined` (unconstrained). */
export function resolvePlacementCountries(
  placement: WorkloadPlacementCountries,
  env: string
): readonly string[] | undefined {
  const own = (PLACEMENT_ENVS as readonly string[]).includes(env)
    ? placement.byEnv[env as PlacementEnv]
    : undefined;
  return own ?? placement.default;
}

// ---------------------------------------------------------------------------
// Pass 2: Cogni policy (one manifest)
// ---------------------------------------------------------------------------

function unmapped(path: string, what?: string): WorkloadManifestIssue {
  return {
    code: "unmapped_field",
    path,
    message: `${what ?? "this field"} has no row in the workload-manifest mapping table; it is refused, not dropped`,
  };
}

function placeholderIssue(
  path: string,
  value: string
): WorkloadManifestIssue | undefined {
  if (!value.includes("${")) return undefined;
  if (value.includes("${resources"))
    return {
      code: "placeholder_not_whole_value",
      path,
      message:
        "a ${resources...} placeholder is allowed only as a whole variables value",
    };
  return {
    code: "unsupported_placeholder",
    path,
    message:
      "only ${resources.<postgres>.url}, ${resources.<route>.host} and ${resources.<route>.aliasHosts} placeholders are supported; write $VAR instead of ${VAR} in shell text",
  };
}

const isRouteBindingOutput = (output: string): output is RouteBindingOutput =>
  (ROUTE_BINDING_OUTPUTS as readonly string[]).includes(output);

/** A route that declares at least one alias host (the only route that gives the `aliasHosts` output). */
const declaresAliasHosts = (r: ScoreResource): boolean =>
  Array.isArray(r.params?.aliasHosts) && r.params.aliasHosts.length > 0;

/**
 * Why a whole `${resources.<key>.<output>}` variables value is refused, or undefined when it is supported:
 * `url` of a declared postgres dependency, or `host` / `aliasHosts` of the route (task.5560).
 */
function resourceOutputRefusal(
  resources: Readonly<Record<string, ScoreResource>>,
  key: string,
  output: string
): string | undefined {
  const target = hasKey(resources, key) ? resources[key] : undefined;
  if (target?.type === "postgres" && output === "url") return undefined;
  if (target?.type === "route") {
    if (!isRouteBindingOutput(output))
      return "a route gives only ${resources.<route>.host} and ${resources.<route>.aliasHosts}";
    if (output === "aliasHosts" && !declaresAliasHosts(target))
      return "${resources.<route>.aliasHosts} needs the route to declare params.aliasHosts";
    return undefined;
  }
  return "only ${resources.<key>.url} of a declared postgres dependency, or ${resources.<route>.host|aliasHosts} of the route, is supported";
}

/** Own-key test that never reads the prototype chain (a container key such as `constructor` is a key too). */
function hasKey(
  record: Readonly<Record<string, unknown>>,
  key: string
): boolean {
  return Object.keys(record).includes(key);
}

function checkPolicy(m: ScoreWorkload): WorkloadManifestIssue[] {
  const issues: WorkloadManifestIssue[] = [];
  const add = (i: WorkloadManifestIssue) => issues.push(i);
  const resources = m.resources ?? {};

  // -- metadata --------------------------------------------------------------
  if (!WORKLOAD_NAME_RE.test(m.metadata.name))
    add({
      code: "invalid_name",
      path: "metadata.name",
      message:
        "metadata.name must match ^[a-z][a-z0-9-]{0,62}$ and must not contain -mesh-",
    });
  for (const key of Object.keys(m.metadata))
    if (key !== "name" && key !== "annotations")
      add(unmapped(`metadata.${key}`));

  const annotations = m.metadata.annotations ?? {};
  for (const key of Object.keys(annotations)) {
    if (key.startsWith("cogni.dev/")) {
      if (!ALLOWED_COGNI_ANNOTATIONS.has(key))
        add({
          code: "unknown_annotation",
          path: `metadata.annotations.${key}`,
          message: `unknown cogni.dev key; allowed: ${[...ALLOWED_COGNI_ANNOTATIONS].join(", ")}`,
        });
    } else
      add(
        unmapped(`metadata.annotations.${key}`, "a non-cogni.dev annotation")
      );
  }
  const exclusive = annotations[ANNOTATION.exclusive];
  if (exclusive === undefined)
    add({
      code: "exclusive_missing",
      path: `metadata.annotations.${ANNOTATION.exclusive}`,
      message: `${ANNOTATION.exclusive} is required: does this workload do work only one live instance may do?`,
    });
  else if (exclusive !== "true" && exclusive !== "false")
    add({
      code: "invalid_annotation",
      path: `metadata.annotations.${ANNOTATION.exclusive}`,
      message: `${ANNOTATION.exclusive} must be "true" or "false"`,
    });
  const versionPath = annotations[ANNOTATION.versionPath];
  if (versionPath !== undefined && !HEALTH_PATH_RE.test(versionPath))
    add({
      code: "invalid_annotation",
      path: `metadata.annotations.${ANNOTATION.versionPath}`,
      message: `${ANNOTATION.versionPath} must be an absolute URL path`,
    });
  const storage = annotations[ANNOTATION.ephemeralStorage];
  if (storage !== undefined && quantityToMi(storage) === undefined)
    add({
      code: "invalid_annotation",
      path: `metadata.annotations.${ANNOTATION.ephemeralStorage}`,
      message: `${ANNOTATION.ephemeralStorage} must be a memory quantity of whole MiB, e.g. 256Mi`,
    });
  for (const key of [
    ANNOTATION.placementCountries,
    ...PLACEMENT_ENVS.map(placementEnvKey),
  ]) {
    const value = annotations[key];
    if (value === undefined) continue;
    const parsed = parseCountryList(value);
    if (!Array.isArray(parsed))
      add({
        code: "invalid_annotation",
        path: `metadata.annotations.${key}`,
        message: `${key} ${parsed.refused}`,
      });
  }

  // -- resources (dependencies) ---------------------------------------------
  const routes: [string, ScoreResource][] = [];
  for (const [key, r] of Object.entries(resources)) {
    const path = `resources.${key}`;
    if (DATA_BEARING_DEPENDENCY_TYPES.has(r.type) && r.id === undefined)
      add({
        code: "data_resource_id_required",
        path: `${path}.id`,
        message: `a data-bearing dependency (${r.type}) must name an explicit id`,
      });
    if (!SUPPORTED_DEPENDENCIES.has(r.type)) {
      add({
        code: "unsupported_dependency_type",
        path: `${path}.type`,
        message: `dependency type ${r.type} is not supported yet; supported: ${[...SUPPORTED_DEPENDENCIES.keys()].join(", ")}`,
      });
      continue;
    }
    if (r.metadata !== undefined) add(unmapped(`${path}.metadata`));
    const classes = SUPPORTED_DEPENDENCIES.get(r.type) ?? null;
    if (r.type === "postgres") {
      if (r.class === undefined || !classes?.includes(r.class))
        add({
          code: "unsupported_dependency_class",
          path: `${path}.class`,
          message: `postgres class must be one of: ${classes?.join(", ")} (shared ships later)`,
        });
      if (r.id !== undefined && !WORKLOAD_NAME_RE.test(r.id))
        add({
          code: "invalid_name",
          path: `${path}.id`,
          message:
            "a dependency id must match ^[a-z][a-z0-9-]{0,62}$ and must not contain -mesh-",
        });
      if (r.id !== undefined && r.id === m.metadata.name)
        add({
          code: "data_resource_id_is_workload_name",
          path: `${path}.id`,
          message:
            "a data-bearing dependency id must differ from every workload name",
        });
      // A state workload and a container share the `service` log label; a database must never read as a program.
      if (r.id !== undefined && hasKey(m.containers, r.id))
        add({
          code: "data_resource_id_is_container_key",
          path: `${path}.id`,
          message:
            "a data-bearing dependency id must differ from every container key",
        });
      if (r.params !== undefined) add(unmapped(`${path}.params`));
    }
    if (r.type === "route") {
      routes.push([key, r]);
      if (r.class !== undefined)
        add({
          code: "unsupported_dependency_class",
          path: `${path}.class`,
          message: "a route takes no class",
        });
      if (r.id !== undefined) add(unmapped(`${path}.id`, "a route id"));
      for (const p of Object.keys(r.params ?? {}))
        if (p !== "host" && p !== "path" && p !== "port" && p !== "aliasHosts")
          add(unmapped(`${path}.params.${p}`));
    }
  }

  // -- containers ------------------------------------------------------------
  const containers = Object.entries(m.containers);
  if (containers.length < 1 || containers.length > 8)
    add({
      code: "container_count_invalid",
      path: "containers",
      message: "a workload supports 1–8 containers",
    });
  for (const [name, c] of containers) {
    const base = `containers.${name}`;
    if (!NAME_RE.test(name))
      add({
        code: "invalid_name",
        path: base,
        message: "container name must be a DNS label",
      });
    for (const key of Object.keys(c))
      if (!ALLOWED_CONTAINER_FIELDS.has(key)) add(unmapped(`${base}.${key}`));

    if (c.image !== BUILT_IMAGE_REF && !DIGEST_IMAGE_RE.test(c.image))
      add({
        code: "image_not_digest_pinned",
        path: `${base}.image`,
        message: `image must be pinned by digest (repo[:tag]@sha256:<64 hex>) or be "${BUILT_IMAGE_REF}" (the image node CI built at the source sha)`,
      });

    if (c.args !== undefined && c.command === undefined)
      add(
        unmapped(
          `${base}.args`,
          "args without command (NodeWorkloadSpec carries the full argv)"
        )
      );
    [
      ...(c.command ?? []).map((v, i) => [`${base}.command.${i}`, v] as const),
      ...(c.args ?? []).map((v, i) => [`${base}.args.${i}`, v] as const),
    ].forEach(([path, v]) => {
      const p = placeholderIssue(path, v);
      if (p) add(p);
      const secret = findLiteralSecret(v);
      if (secret)
        add({
          code: "literal_secret",
          path,
          message: `looks like ${secret}; secrets arrive through declared dependencies, never in the manifest`,
        });
    });

    for (const [key, value] of Object.entries(c.variables ?? {})) {
      const path = `${base}.variables.${key}`;
      if (!ENV_KEY_RE.test(key))
        add({
          code: "invalid_name",
          path,
          message: "a variable name must match ^[A-Z][A-Z0-9_]{0,63}$",
        });
      if (EXCLUSIVE_OWNED_KEYS.has(key)) {
        add({
          code: "reserved_variable",
          path,
          message: `${key} is operator-owned for exclusive handover`,
        });
        continue;
      }
      const whole = WHOLE_RESOURCE_PLACEHOLDER_RE.exec(value);
      if (whole) {
        const refusal = resourceOutputRefusal(
          resources,
          whole[1] ?? "",
          whole[2] ?? ""
        );
        if (refusal)
          add({ code: "unsupported_placeholder", path, message: refusal });
        continue;
      }
      const p = placeholderIssue(path, value);
      if (p) {
        add(p);
        continue;
      }
      const secret = findLiteralSecret(value);
      if (secret || (SECRET_NAME_RE.test(key) && value.length > 0))
        add({
          code: "literal_secret",
          path,
          message: `looks like ${secret ?? "a literal secret (secret-like name)"}; secrets arrive through declared dependencies, never in the manifest`,
        });
    }

    const limits = c.resources?.limits ?? {};
    const requests = c.resources?.requests ?? {};
    const cpu = limits.cpu ?? requests.cpu;
    const memory = limits.memory ?? requests.memory;
    if (cpu === undefined || quantityToCpu(cpu) === undefined)
      add({
        code: "invalid_quantity",
        path: `${base}.resources`,
        message: "cpu is required in limits or requests (e.g. 250m)",
      });
    if (memory === undefined || quantityToMi(memory) === undefined)
      add({
        code: "invalid_quantity",
        path: `${base}.resources`,
        message:
          "memory is required in limits or requests, in whole MiB (e.g. 256Mi)",
      });

    const probe = c.readinessProbe;
    if (!probe?.httpGet)
      add({
        code: "readiness_probe_required",
        path: `${base}.readinessProbe`,
        message:
          "readinessProbe.httpGet {path, port} is required (it becomes health.ready)",
      });
    for (const key of Object.keys(probe ?? {}))
      if (key !== "httpGet") add(unmapped(`${base}.readinessProbe.${key}`));
    for (const key of Object.keys(probe?.httpGet ?? {}))
      if (key !== "path" && key !== "port")
        add(unmapped(`${base}.readinessProbe.httpGet.${key}`));
    if (probe?.httpGet && !HEALTH_PATH_RE.test(probe.httpGet.path))
      add({
        code: "readiness_probe_required",
        path: `${base}.readinessProbe.httpGet.path`,
        message: "the readiness path must be an absolute URL path",
      });
  }

  // -- service + route -------------------------------------------------------
  const ports = Object.entries(m.service?.ports ?? {});
  for (const [key, p] of ports)
    if (p.protocol !== undefined && p.protocol !== "TCP")
      add(unmapped(`service.ports.${key}.protocol`, `protocol ${p.protocol}`));
  if (routes.length !== 1)
    add({
      code: "route_invalid",
      path: "resources",
      message: "a workload needs exactly one route dependency in this version",
    });
  if (ports.length !== 1)
    add({
      code: "route_invalid",
      path: "service.ports",
      message: "exactly one service port is supported; the route targets it",
    });
  const [routeKey, route] = routes[0] ?? [];
  const [portKey, servicePort] = ports[0] ?? [];
  if (route && servicePort) {
    const params = route.params ?? {};
    const rpath = `resources.${routeKey}.params`;
    if (!isValidWorkloadHost(params.host))
      add({
        code: "route_invalid",
        path: `${rpath}.host`,
        message:
          "route params.host must be a lowercase DNS name (the production host)",
      });
    if (params.aliasHosts !== undefined) {
      if (!Array.isArray(params.aliasHosts)) {
        add({
          code: "route_invalid",
          path: `${rpath}.aliasHosts`,
          message:
            "route params.aliasHosts must be a non-empty list of 1 to 8 lowercase DNS names",
        });
      } else if (
        params.aliasHosts.length === 0 ||
        params.aliasHosts.length > MAX_WORKLOAD_ALIAS_HOSTS
      ) {
        add({
          code: "route_invalid",
          path: `${rpath}.aliasHosts`,
          message: `route params.aliasHosts must list 1 to ${MAX_WORKLOAD_ALIAS_HOSTS} hostnames`,
        });
      } else {
        const seen = new Set<string>();
        const primary =
          typeof params.host === "string"
            ? params.host.toLowerCase()
            : undefined;
        for (const [i, entry] of params.aliasHosts.entries()) {
          if (!isValidWorkloadHost(entry)) {
            add({
              code: "route_invalid",
              path: `${rpath}.aliasHosts.${i}`,
              message:
                "each alias host must be a lowercase DNS name of at most 253 characters",
            });
          } else {
            const lower = entry.toLowerCase();
            if (primary !== undefined && lower === primary) {
              add({
                code: "route_invalid",
                path: `${rpath}.aliasHosts.${i}`,
                message: "alias host must not repeat route params.host",
              });
            } else if (seen.has(lower)) {
              add({
                code: "route_invalid",
                path: `${rpath}.aliasHosts.${i}`,
                message: "alias host must not be listed twice",
              });
            } else {
              seen.add(lower);
            }
          }
        }
      }
    }
    if (params.path !== "/")
      add({
        code: "route_invalid",
        path: `${rpath}.path`,
        message: 'route params.path must be "/"',
      });
    if (params.port !== servicePort.port)
      add({
        code: "route_invalid",
        path: `${rpath}.port`,
        message: `route params.port must name the service port (${servicePort.port})`,
      });
    if (servicePort.port !== ROUTE_SERVICE_PORT)
      add({
        code: "route_invalid",
        path: `service.ports.${portKey}.port`,
        message: `the edge serves a route on port ${ROUTE_SERVICE_PORT}`,
      });
    const target = servicePort.targetPort ?? servicePort.port;
    const entries = containers.filter(
      ([, c]) => c.readinessProbe?.httpGet?.port === target
    );
    if (entries.length !== 1)
      add({
        code: "probe_port_mismatch",
        path: "containers",
        message:
          "exactly one readiness port must match the public route target",
      });
  }
  const qp = annotations[ANNOTATION.qualificationPath];
  const qt = annotations[ANNOTATION.qualificationTimeout];
  // task.5539: edge-selection opt-in. A manifest always lowers an `app` with a public route, so the
  // remaining requirement is the qualification path; a worker or state workload is refused by the spec schema.
  const selection = annotations[ANNOTATION.selection];
  if (selection !== undefined && selection !== "true" && selection !== "false")
    add({
      code: "invalid_annotation",
      path: `metadata.annotations.${ANNOTATION.selection}`,
      message: `${ANNOTATION.selection} must be "true" or "false"`,
    });
  else if (selection === "true" && !qp)
    add({
      code: "invalid_annotation",
      path: `metadata.annotations.${ANNOTATION.selection}`,
      message: `${ANNOTATION.selection} requires ${ANNOTATION.qualificationPath}`,
    });
  if (qp !== undefined || qt !== undefined || containers.length > 1) {
    if (
      !qp ||
      !HEALTH_PATH_RE.test(qp) ||
      qp.startsWith("//") ||
      qp.split("/").some((p) => p === "." || p === "..")
    )
      add({
        code: "invalid_annotation",
        path: ANNOTATION.qualificationPath,
        message: "qualification requires a local absolute path",
      });
    if (!qt || !/^[1-9][0-9]*$/.test(qt) || Number(qt) > 20000)
      add({
        code: "invalid_annotation",
        path: ANNOTATION.qualificationTimeout,
        message: "qualification timeout must be 1..20000 ms",
      });
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function withFile(
  issues: readonly WorkloadManifestIssue[],
  file: string | undefined
): WorkloadManifestIssue[] {
  return file ? issues.map((i) => ({ ...i, file })) : [...issues];
}

/**
 * Parse one manifest's YAML text and run both passes. Returns the checked manifest, or throws a
 * `WorkloadManifestError` with every issue found.
 */
export function parseWorkloadManifest(
  text: string,
  file?: string
): ScoreWorkload {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MAX_WORKLOAD_MANIFEST_BYTES)
    throw new WorkloadManifestError(
      withFile(
        [
          {
            code: "manifest_too_large",
            path: "(root)",
            message: `a manifest is at most ${MAX_WORKLOAD_MANIFEST_BYTES} bytes; this one is ${bytes}`,
          },
        ],
        file
      )
    );
  let doc: unknown;
  try {
    // NO_SOURCE_ECHO: never put the YAML library's message in a refusal. It can quote source text
    // (alias names, %YAML directives, block headers) that may hold a secret. Only code + line.
    doc = parseYaml(text, { prettyErrors: false, logLevel: "error" });
  } catch (error) {
    throw new WorkloadManifestError(
      withFile(
        [
          {
            code: "manifest_unparseable",
            path: "(root)",
            message: yamlErrorSummary(error, text),
          },
        ],
        file
      )
    );
  }
  const pass1 = validateScoreSchema(doc);
  if (pass1.length > 0) throw new WorkloadManifestError(withFile(pass1, file));
  const manifest = doc as ScoreWorkload;
  const pass2 = checkPolicy(manifest);
  if (pass2.length > 0) throw new WorkloadManifestError(withFile(pass2, file));
  return manifest;
}

/** A YAML error as `<code> at line <n>` only; any other error (e.g. an unresolved alias) is generic. */
function yamlErrorSummary(error: unknown, text: string): string {
  if (error instanceof YAMLError) {
    const offset = error.pos?.[0];
    const line =
      offset === undefined
        ? undefined
        : text.slice(0, offset).split("\n").length;
    return `invalid YAML: ${error.code}${line === undefined ? "" : ` at line ${line}`}`;
  }
  return "invalid YAML (for example an unresolved alias)";
}

export interface LowerWorkloadOptions {
  /** The digest-pinned image node CI built at the source sha; resolves an image of `.`. */
  readonly builtImage?: string;
  /**
   * `<image_repository>:sha-<sha>`: resolves an image of `.` to the tag node CI will publish and marks the
   * app `imagePending`, so the caller never waits on CI at record time (story.5137). The sequencer
   * resolves it to a digest before the first paid create. Ignored when `builtImage` is given.
   */
  readonly pendingImage?: string;
  /**
   * The deploy env of the release (story.5141). Selects the app's placement set; required when the
   * manifest declares one, so a declared set is never dropped in silence.
   */
  readonly env?: string;
}

function lowerValidated(
  m: ScoreWorkload,
  options: LowerWorkloadOptions
): NodeWorkloadSpec[] {
  const resources = Object.entries(m.resources ?? {});
  const publicPort = Object.values(m.service?.ports ?? {})[0];
  const containerEntry = Object.entries(m.containers).find(
    ([, c]) =>
      c.readinessProbe?.httpGet?.port ===
      (publicPort?.targetPort ?? publicPort?.port)
  );
  if (!containerEntry)
    throw new Error("unreachable: pass 2 requires a unique public entry");
  const [containerName, c] = containerEntry;
  const annotations = m.metadata.annotations ?? {};

  const states: NodeWorkloadSpec[] = resources
    .filter(([, r]) => r.type === "postgres")
    .map(([, r]) => ({
      name: r.id as string,
      kind: "state" as const,
      image: POSTGRES_DEDICATED_PROFILE_V1.image,
      command: [...POSTGRES_DEDICATED_PROFILE_V1.command],
      port: POSTGRES_DEDICATED_PROFILE_V1.port,
      expose: { tcp: { global: true as const } },
      cpu: POSTGRES_DEDICATED_PROFILE_V1.cpu,
      memoryMi: POSTGRES_DEDICATED_PROFILE_V1.memoryMi,
      storageMi: POSTGRES_DEDICATED_PROFILE_V1.storageMi,
      persistent: { ...POSTGRES_DEDICATED_PROFILE_V1.persistent },
      env: { ...POSTGRES_DEDICATED_PROFILE_V1.env },
      bindings: [],
      exclusive: false,
    }));

  const env: Record<string, string> = {};
  const bindings: { env: string; workload: string }[] = [];
  const routeBindings: { env: string; output: RouteBindingOutput }[] = [];
  for (const [key, value] of Object.entries(c.variables ?? {})) {
    const whole = WHOLE_RESOURCE_PLACEHOLDER_RE.exec(value);
    const target =
      whole && hasKey(m.resources ?? {}, whole[1] ?? "")
        ? m.resources?.[whole[1] ?? ""]
        : undefined;
    const output = whole?.[2] ?? "";
    if (target?.type === "route" && isRouteBindingOutput(output))
      routeBindings.push({ env: key, output });
    else if (target?.id) bindings.push({ env: key, workload: target.id });
    else if (whole)
      // Pass 2 refuses this first; a placeholder is never lowered as literal env text.
      throw new WorkloadManifestError([
        {
          code: "unsupported_placeholder",
          path: `containers.${containerName}.variables.${key}`,
          message: "this ${resources...} placeholder has no supported output",
        },
      ]);
    else env[key] = value;
  }

  const route = resources.find(([, r]) => r.type === "route")?.[1];
  const [servicePort] = Object.values(m.service?.ports ?? {});
  const limits = c.resources?.limits ?? {};
  const requests = c.resources?.requests ?? {};
  const command = [...(c.command ?? []), ...(c.args ?? [])];
  const storage = annotations[ANNOTATION.ephemeralStorage];

  let image = c.image;
  let imagePending = false;
  if (image === BUILT_IMAGE_REF) {
    if (!options.builtImage && options.pendingImage) {
      image = options.pendingImage;
      imagePending = true;
    } else if (!options.builtImage)
      throw new WorkloadManifestError([
        {
          code: "built_image_unresolved",
          path: `containers.${containerName}.image`,
          message: `image "${BUILT_IMAGE_REF}" needs the digest node CI built at the source sha; it was not supplied`,
        },
      ]);
    else image = options.builtImage;
  }

  const placement = placementCountriesOf(m);
  const declaresPlacement =
    placement.default !== undefined || Object.keys(placement.byEnv).length > 0;
  if (declaresPlacement && !options.env)
    throw new WorkloadManifestError([
      {
        code: "lowered_spec_invalid",
        path: `metadata.annotations.${ANNOTATION.placementCountries}`,
        message: "a declared placement set needs the release env to lower",
      },
    ]);
  const countries = options.env
    ? resolvePlacementCountries(placement, options.env)
    : undefined;

  const app = {
    name: m.metadata.name,
    kind: "app" as const,
    image,
    ...(imagePending ? { imagePending: true as const } : {}),
    ...(command.length > 0 ? { command } : {}),
    port: servicePort?.targetPort ?? servicePort?.port,
    expose: {
      http: {
        host: route?.params?.host,
        ...(Array.isArray(route?.params?.aliasHosts) &&
        route.params.aliasHosts.length > 0
          ? { aliasHosts: [...(route.params.aliasHosts as string[])] }
          : {}),
      },
    },
    cpu: quantityToCpu((limits.cpu ?? requests.cpu) as string),
    memoryMi: quantityToMi((limits.memory ?? requests.memory) as string),
    storageMi:
      storage === undefined ? DEFAULT_STORAGE_MI : quantityToMi(storage),
    env,
    bindings,
    // task.5560: absent unless the manifest binds a route output, so every other spec is byte-identical.
    ...(routeBindings.length > 0 ? { routeBindings } : {}),
    ...(countries
      ? { placement: { requiredCountryCodes: [...countries] } }
      : {}),
    exclusive: annotations[ANNOTATION.exclusive] === "true",
    // Absent unless opted in, so a workload that does not opt in lowers byte-identically to before.
    ...(annotations[ANNOTATION.selection] === "true"
      ? { selection: true as const }
      : {}),
    health: {
      version: annotations[ANNOTATION.versionPath] ?? DEFAULT_VERSION_PATH,
      ready: c.readinessProbe?.httpGet?.path,
      ...(annotations[ANNOTATION.qualificationPath]
        ? {
            qualification: {
              path: annotations[ANNOTATION.qualificationPath],
              timeoutMs: Number(annotations[ANNOTATION.qualificationTimeout]),
            },
          }
        : {}),
    },
  };

  // Lower every private container from Score, without allowing repo-spec runtime overrides.
  const companions = Object.entries(m.containers)
    .filter(([n]) => n !== containerName)
    .map(([name, c]) => {
      const limits = c.resources?.limits ?? {};
      const requests = c.resources?.requests ?? {};
      const command = [...(c.command ?? []), ...(c.args ?? [])];
      if (
        Object.values(c.variables ?? {}).some((v) =>
          WHOLE_RESOURCE_PLACEHOLDER_RE.test(v)
        )
      )
        throw new WorkloadManifestError([
          {
            code: "unsupported_placeholder",
            path: `containers.${name}.variables`,
            message:
              "private companions cannot consume retained state bindings",
          },
        ]);
      let image = c.image;
      let imagePending = false;
      if (image === BUILT_IMAGE_REF) {
        image = options.builtImage ?? options.pendingImage ?? "";
        imagePending = !options.builtImage && !!options.pendingImage;
        if (!image)
          throw new WorkloadManifestError([
            {
              code: "built_image_unresolved",
              path: `containers.${name}.image`,
              message: "node-built companion needs the same-source bundle",
            },
          ]);
      }
      return {
        name,
        image,
        ...(imagePending ? { imagePending: true as const } : {}),
        ...(command.length ? { command } : {}),
        port: c.readinessProbe?.httpGet?.port,
        ready: c.readinessProbe?.httpGet?.path,
        cpu: quantityToCpu((limits.cpu ?? requests.cpu) as string),
        memoryMi: quantityToMi((limits.memory ?? requests.memory) as string),
        storageMi:
          storage === undefined ? DEFAULT_STORAGE_MI : quantityToMi(storage),
        env: { ...c.variables },
      };
    });
  // The routed SDL service is named after its Score container key, so a log stream's `service` is the
  // program, never the workload (task.5490, hub `lease-log-forwarding-design`). The workload and release
  // key stay `metadata.name`. The field is set when the key differs from the name, or when the
  // manifest has companions or a qualification path (as before). It is omitted only for a plain manifest
  // whose name equals its key: the deploy spec reads `serviceName ?? name`, so that spec lowers
  // byte-identically to before.
  const completeApp =
    companions.length ||
    annotations[ANNOTATION.qualificationPath] ||
    containerName !== m.metadata.name
      ? {
          ...app,
          serviceName: containerName,
          ...(companions.length ? { companions } : {}),
        }
      : app;

  // Re-parse through the deploy-spec schema: it is the last gate, and it fixes the key order, so the
  // lowered spec serializes byte-identically to a spec parsed from the old repo-spec block.
  const out: NodeWorkloadSpec[] = [];
  for (const spec of [...states, completeApp]) {
    const parsed = nodeWorkloadSpecSchema.safeParse(spec);
    if (!parsed.success)
      throw new WorkloadManifestError(
        parsed.error.issues.slice(0, 10).map((i) => ({
          code: "lowered_spec_invalid" as const,
          path: [spec.name, ...i.path].join("."),
          message: i.message,
        }))
      );
    out.push(parsed.data);
  }
  return out;
}

/** Lower ONE checked manifest: its `postgres` dedicated dependencies (as state workloads), then its app. */
export function lowerWorkloadManifest(
  manifest: ScoreWorkload,
  options: LowerWorkloadOptions = {}
): NodeWorkloadSpec[] {
  return lowerValidated(manifest, options);
}

export interface WorkloadDirectoryEntry {
  readonly name: string;
  /** Entry type: `file`, `dir`, `symlink` or `submodule` (a submodule is never `file`). */
  readonly type: string;
  /** Size in bytes, when the listing reports it; checked against the manifest cap before any read. */
  readonly size?: number;
}

/**
 * Check a listing of `.cogni/workloads/`. Every entry must be a regular `*.yaml` file: a `.yml` file,
 * a subdirectory, a symlink or any other file would otherwise be skipped without a word, so it is
 * refused instead. Returns the manifest file names (in listing order) or throws with every issue.
 */
export function checkWorkloadDirectoryEntries(
  entries: readonly WorkloadDirectoryEntry[]
): string[] {
  const issues: WorkloadManifestIssue[] = entries
    .filter(
      (e) => e.type !== "file" || !e.name.endsWith(WORKLOAD_MANIFEST_SUFFIX)
    )
    .map((e) => ({
      code: "unexpected_manifest_entry" as const,
      path: `${WORKLOAD_MANIFEST_DIR}/${e.name}`,
      message: `${WORKLOAD_MANIFEST_DIR} may hold only <name>${WORKLOAD_MANIFEST_SUFFIX} files; this ${e.type} is refused, not skipped`,
    }));
  for (const e of entries)
    if (e.size !== undefined && e.size > MAX_WORKLOAD_MANIFEST_BYTES)
      issues.push({
        code: "manifest_too_large",
        path: `${WORKLOAD_MANIFEST_DIR}/${e.name}`,
        message: `a manifest is at most ${MAX_WORKLOAD_MANIFEST_BYTES} bytes; the listing says ${e.size}`,
      });
  if (entries.length > MAX_WORKLOAD_MANIFESTS)
    issues.push({
      code: "too_many_manifests",
      path: WORKLOAD_MANIFEST_DIR,
      message: `at most ${MAX_WORKLOAD_MANIFESTS} workload manifests per node`,
    });
  if (issues.length > 0) throw new WorkloadManifestError(issues.slice(0, 20));
  return entries.map((e) => e.name);
}

export interface WorkloadManifestFile {
  /** Repo-relative path, e.g. `.cogni/workloads/canary.yaml`. */
  readonly path: string;
  readonly text: string;
}

/**
 * Check and lower EVERY manifest a node declares (the whole `.cogni/workloads/` directory at one
 * source sha). Applies the cross-file rules: the file name is `<metadata.name>.yaml`, workload names
 * are unique, data-bearing ids are unique and differ from every workload name. Returns every lowered
 * `NodeWorkloadSpec` (state workloads first, then apps, in file order), or throws with every issue.
 */
export function lowerWorkloadManifests(
  files: readonly WorkloadManifestFile[],
  options: LowerWorkloadOptions = {}
): NodeWorkloadSpec[] {
  if (files.length > MAX_WORKLOAD_MANIFESTS)
    throw new WorkloadManifestError([
      {
        code: "too_many_manifests",
        path: WORKLOAD_MANIFEST_DIR,
        message: `at most ${MAX_WORKLOAD_MANIFESTS} workload manifests per node`,
      },
    ]);
  const issues: WorkloadManifestIssue[] = [];
  const checked: [WorkloadManifestFile, ScoreWorkload][] = [];
  for (const file of files) {
    try {
      checked.push([file, parseWorkloadManifest(file.text, file.path)]);
    } catch (error) {
      if (!(error instanceof WorkloadManifestError)) throw error;
      issues.push(...error.issues);
    }
  }

  const workloadNames = new Set<string>();
  const dataIds = new Map<string, string>();
  for (const [file, m] of checked) {
    const base = file.path.split("/").pop() ?? file.path;
    if (base !== `${m.metadata.name}${WORKLOAD_MANIFEST_SUFFIX}`)
      issues.push({
        code: "manifest_name_mismatch",
        path: "metadata.name",
        message: `the file must be named ${m.metadata.name}${WORKLOAD_MANIFEST_SUFFIX}`,
        file: file.path,
      });
    if (workloadNames.has(m.metadata.name))
      issues.push({
        code: "duplicate_workload_name",
        path: "metadata.name",
        message: `workload ${m.metadata.name} is declared twice`,
        file: file.path,
      });
    workloadNames.add(m.metadata.name);
  }
  for (const [file, m] of checked)
    for (const [key, r] of Object.entries(m.resources ?? {})) {
      if (!DATA_BEARING_DEPENDENCY_TYPES.has(r.type) || r.id === undefined)
        continue;
      const prior = dataIds.get(r.id);
      if (prior !== undefined)
        issues.push({
          code: "duplicate_data_resource_id",
          path: `resources.${key}.id`,
          message: `data-bearing id ${r.id} is already declared by ${prior}; one id has one creator`,
          file: file.path,
        });
      else dataIds.set(r.id, file.path);
      // A manifest's own name is already refused by pass 2; this catches the other manifests' names.
      if (workloadNames.has(r.id) && r.id !== m.metadata.name)
        issues.push({
          code: "data_resource_id_is_workload_name",
          path: `resources.${key}.id`,
          message: `data-bearing id ${r.id} equals a workload name; they share one key space`,
          file: file.path,
        });
      // Pass 2 refuses this manifest's own container keys; this catches the other manifests' keys.
      if (
        !hasKey(m.containers, r.id) &&
        checked.some(([, other]) => hasKey(other.containers, r.id as string))
      )
        issues.push({
          code: "data_resource_id_is_container_key",
          path: `resources.${key}.id`,
          message: `data-bearing id ${r.id} equals a container key; a state and a program share the log service label`,
          file: file.path,
        });
    }
  if (issues.length > 0) throw new WorkloadManifestError(issues);

  const lowered = checked.map(([file, m]) => {
    try {
      return lowerValidated(m, options);
    } catch (error) {
      if (error instanceof WorkloadManifestError)
        throw new WorkloadManifestError(withFile(error.issues, file.path));
      throw error;
    }
  });
  return [
    ...lowered.flatMap((specs) => specs.filter((s) => s.kind === "state")),
    ...lowered.flatMap((specs) => specs.filter((s) => s.kind === "app")),
  ];
}
