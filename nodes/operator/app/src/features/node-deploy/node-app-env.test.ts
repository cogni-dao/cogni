// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Score `${resources...}` placeholders are literal manifest text

import { readdirSync, readFileSync } from "node:fs";
import { COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS } from "@cogni/repo-spec";
import { describe, expect, it } from "vitest";
import { OFF_CLUSTER_WORKLOAD_DENIED_KEYS } from "@/shared/secrets/node-secrets-reserved.data";

import {
  isSubstrateVmHost,
  MESH_SUBSTRATE_HOST,
  normalizeHost,
  rebindDsnEndpoint,
  resolveSubstrateBinding,
} from "./bindings";
import { resolveEnvLanes } from "./env-lanes";
import { deriveMeshPolicy, meshOwner } from "./mesh-policy";
import {
  EXCLUSIVE_OWNED_KEYS,
  injectableSecrets,
  nodeAppEnv,
  nodeAppSecretKeys,
  nodeAppSubstrateBinding,
  routeBindingRefusal,
  runtimeOwnedEnvKeys,
  workerEnv,
} from "./node-app-env";
import { toPayerSpec } from "./spec";
import { SUBSTRATE_PORT_SET, SUBSTRATE_PORTS } from "./substrate-ports";
import { TEST_ENV_LABEL_ENV } from "./test-env";
import { canaryApp } from "./testing";

const SHA = "a".repeat(40);
const NODE_ID = "4b06359a-0000-4000-8000-000000000001";

/** Placeholder bucket: one value per profile key, values are opaque test strings. */
function profileBucket(): Record<string, string> {
  return Object.fromEntries(
    [...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS, "DATABASE_MIGRATION_URL"].map(
      (k) => [k, `v-${k}`]
    )
  );
}

/**
 * THE FIXTURE. Rendered by hand from `infra/crossplane/xcomputeworkload/composition.yaml` at `37fbd413f1^` (deleted by task.5411)
 * (`$isApp` blocks, l.185-284) for these XR inputs:
 *   environment=production, workload.name=poly, publicHost=poly.cognidao.org, services[app].port=3200,
 *   bindHost=0.0.0.0, bundle.source.sha=SHA, runtime.substrateHost=cogni.vm.cognidao.org,
 *   no databasePoolLimits, logPush=false, profile secretRefs = COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS
 *   (LITELLM_VIRTUAL_KEY renamed to LITELLM_MASTER_KEY). Secret values are the composition's
 *   provider-http placeholders there and OpenBao values here; the KEY SET is what must match.
 */
function composedProduction(): Record<string, string> {
  return {
    HOST: "0.0.0.0",
    HOSTNAME: "0.0.0.0",
    PORT: "3200",
    APP_ENV: "production",
    DEPLOY_ENVIRONMENT: "production",
    COGNI_REPO_SHA: SHA,
    TEMPORAL_ADDRESS: "cogni.vm.cognidao.org:7233",
    TEMPORAL_NAMESPACE: "cogni-production",
    TEMPORAL_TASK_QUEUE: "scheduler-tasks",
    REDIS_URL: "redis://cogni.vm.cognidao.org:6379",
    LITELLM_BASE_URL: "http://cogni.vm.cognidao.org:4000",
    SCHEDULER_WORKER_HEALTH_URL: "http://cogni.vm.cognidao.org:30900",
    AUTH_SECRET: "v-AUTH_SECRET",
    DATABASE_URL: "v-DATABASE_URL",
    DATABASE_SERVICE_URL: "v-DATABASE_SERVICE_URL",
    DATABASE_SSL_CA_CERT: "v-DATABASE_SSL_CA_CERT",
    DOLTGRES_URL: "v-DOLTGRES_URL",
    EVM_RPC_URL: "v-EVM_RPC_URL",
    LITELLM_MASTER_KEY: "v-LITELLM_VIRTUAL_KEY",
    SCHEDULER_API_TOKEN: "v-SCHEDULER_API_TOKEN",
    BILLING_INGEST_TOKEN: "v-BILLING_INGEST_TOKEN",
    CONNECTIONS_ENCRYPTION_KEY: "v-CONNECTIONS_ENCRYPTION_KEY",
    COGNI_NODE_ID: NODE_ID,
    DOMAIN: "cognidao.org",
    NODE_NAME: "poly",
    COGNI_REPO_PATH: "/app",
    AUTH_TRUST_HOST: "true",
    NEXTAUTH_URL: "https://poly.cognidao.org",
    APP_BASE_URL: "https://poly.cognidao.org",
  };
}

const base = {
  env: "production",
  slug: "poly",
  nodeId: NODE_ID,
  sourceSha: SHA,
  publicHost: "poly.cognidao.org",
  operatorDomain: "cognidao.org",
  port: 3200,
  substrateHost: "cogni.vm.cognidao.org",
} as const;

describe("operator issuer", () => {
  it("uses the platform issuer when DOMAIN is a declared bucket key", () => {
    const env = nodeAppEnv({
      ...base,
      operatorDomain: "test.operator.example",
      secretKeys: [...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS, "DOMAIN"],
      secrets: { ...profileBucket(), DOMAIN: "attacker.example" },
    });
    expect(env.DOMAIN).toBe("test.operator.example");
  });
});

describe("candidate database reset binding (story.5036)", () => {
  const REQUEST = "6b564b98-7a28-4a7f-8b17-c65a1b3e2c96";
  const candidate = {
    ...base,
    env: "candidate-a",
    substrateHost: "cogni-candidate-a.vm.cognidao.org",
  };

  it("a plain candidate-a binding carries neither key: divergence refuses (explicit-only, design v12)", () => {
    const env = nodeAppEnv({ ...candidate, secrets: profileBucket() });
    expect(env.MIGRATION_DIVERGENCE).toBeUndefined();
    expect(env.MIGRATION_RESET_REQUEST_ID).toBeUndefined();
  });

  it("only a reset release delivers MIGRATION_RESET_REQUEST_ID, the release id, and still no mode", () => {
    const env = nodeAppEnv({
      ...candidate,
      resetRequestId: REQUEST,
      secrets: profileBucket(),
    });
    expect(env.MIGRATION_DIVERGENCE).toBeUndefined();
    expect(env.MIGRATION_RESET_REQUEST_ID).toBe(REQUEST);
  });

  it.each([
    "preview",
    "production",
  ])("%s never gets either key, even when a request id is passed", (envName) => {
    const env = nodeAppEnv({
      ...base,
      env: envName,
      resetRequestId: REQUEST,
      secrets: profileBucket(),
    });
    expect(env.MIGRATION_DIVERGENCE).toBeUndefined();
    expect(env.MIGRATION_RESET_REQUEST_ID).toBeUndefined();
  });

  it("a test env on candidate-a never gets either key, even with a request id (it shares the slot's database)", () => {
    const env = nodeAppEnv({
      ...candidate,
      testEnv: true,
      resetRequestId: REQUEST,
      secrets: profileBucket(),
    });
    expect(env.MIGRATION_DIVERGENCE).toBeUndefined();
    expect(env.MIGRATION_RESET_REQUEST_ID).toBeUndefined();
  });

  it("a bucket value cannot override either key on candidate-a", () => {
    const env = nodeAppEnv({
      ...candidate,
      resetRequestId: REQUEST,
      secretKeys: [
        ...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS,
        "MIGRATION_DIVERGENCE",
        "MIGRATION_RESET_REQUEST_ID",
      ],
      secrets: {
        ...profileBucket(),
        MIGRATION_DIVERGENCE: "reset",
        MIGRATION_RESET_REQUEST_ID: "forged",
      },
    });
    expect(env.MIGRATION_DIVERGENCE).toBeUndefined();
    expect(env.MIGRATION_RESET_REQUEST_ID).toBe(REQUEST);
  });

  it("a forged bucket request id never reaches a plain release (no reset without a request)", () => {
    const env = nodeAppEnv({
      ...candidate,
      secretKeys: [
        ...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS,
        "MIGRATION_RESET_REQUEST_ID",
        "MIGRATION_RESET_ABANDON_ALLOCATIONS",
      ],
      secrets: {
        ...profileBucket(),
        MIGRATION_RESET_REQUEST_ID: "forged",
        MIGRATION_RESET_ABANDON_ALLOCATIONS: "test-fleet",
      },
    });
    expect(env.MIGRATION_RESET_REQUEST_ID).toBeUndefined();
    expect(env.MIGRATION_RESET_ABANDON_ALLOCATIONS).toBeUndefined();
  });

  it("makes both keys runtime-owned for an app, so a node cannot declare them (and not for a worker)", () => {
    const owned = runtimeOwnedEnvKeys("app", [
      ...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS,
    ]);
    expect(owned.has("MIGRATION_DIVERGENCE")).toBe(true);
    expect(owned.has("MIGRATION_RESET_REQUEST_ID")).toBe(true);
    expect(runtimeOwnedEnvKeys("worker", []).has("MIGRATION_DIVERGENCE")).toBe(
      false
    );
  });
});

describe("derived scrape token (bug.5641)", () => {
  it("delivers METRICS_TOKEN only when the operator derived one, and it wins over the bucket", () => {
    const none = nodeAppEnv({ ...base, secrets: profileBucket() });
    expect(none.METRICS_TOKEN).toBeUndefined();
    const env = nodeAppEnv({
      ...base,
      secretKeys: [...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS, "METRICS_TOKEN"],
      secrets: { ...profileBucket(), METRICS_TOKEN: "from-the-bucket" },
      metricsToken: "derived-by-the-operator",
    });
    expect(env.METRICS_TOKEN).toBe("derived-by-the-operator");
  });

  it("makes METRICS_TOKEN a runtime-owned key a node cannot declare", () => {
    expect(
      runtimeOwnedEnvKeys("app", [
        ...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS,
      ]).has("METRICS_TOKEN")
    ).toBe(true);
  });
});

describe("node metrics read credentials (story.5169)", () => {
  const READ_KEYS = [
    "PROMETHEUS_QUERY_URL",
    "PROMETHEUS_READ_USERNAME",
    "PROMETHEUS_READ_PASSWORD",
  ] as const;

  it("projects exactly the three adapter keys, pointed at the releasing operator, with the lane token", () => {
    const env = nodeAppEnv({
      ...base,
      secrets: profileBucket(),
      metricsToken: "lane-token",
      metricsReadDomain: "cognidao.org",
    });
    expect(env.PROMETHEUS_QUERY_URL).toBe(
      "https://cognidao.org/api/metrics/read"
    );
    expect(env.PROMETHEUS_READ_USERNAME).toBe(NODE_ID);
    expect(env.PROMETHEUS_READ_PASSWORD).toBe("lane-token");
    expect(env.METRICS_TOKEN).toBe("lane-token");
    // only the keys the node's MimirMetricsAdapter reads were added to the token's slot
    const without = nodeAppEnv({
      ...base,
      secrets: profileBucket(),
      metricsToken: "lane-token",
    });
    expect(
      Object.keys(env)
        .filter((k) => !(k in without))
        .sort()
    ).toEqual([...READ_KEYS].sort());
  });

  it("is the releasing operator's host, not the lane's DOMAIN (a candidate-a lane keeps the test issuer)", () => {
    const env = nodeAppEnv({
      ...base,
      operatorDomain: "test.cognidao.org",
      secrets: profileBucket(),
      metricsToken: "lane-token",
      metricsReadDomain: "cognidao.org",
    });
    expect(env.DOMAIN).toBe("test.cognidao.org");
    expect(env.PROMETHEUS_QUERY_URL).toBe(
      "https://cognidao.org/api/metrics/read"
    );
  });

  it("adds nothing without a token or without the releasing operator's host, and beats a bucket value", () => {
    for (const input of [
      { metricsReadDomain: "cognidao.org" },
      { metricsToken: "lane-token" },
      {},
    ])
      for (const key of READ_KEYS)
        expect(
          nodeAppEnv({ ...base, secrets: profileBucket(), ...input })[key]
        ).toBeUndefined();
    const env = nodeAppEnv({
      ...base,
      secretKeys: [...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS, ...READ_KEYS],
      secrets: {
        ...profileBucket(),
        PROMETHEUS_QUERY_URL: "https://evil.example",
        PROMETHEUS_READ_USERNAME: "bucket-user",
        PROMETHEUS_READ_PASSWORD: "bucket-password",
      },
      metricsToken: "lane-token",
      metricsReadDomain: "cognidao.org",
    });
    expect(env.PROMETHEUS_QUERY_URL).toBe(
      "https://cognidao.org/api/metrics/read"
    );
    expect(env.PROMETHEUS_READ_PASSWORD).toBe("lane-token");
  });

  it("makes the keys runtime-owned, so a sibling binding cannot name them", () => {
    const owned = runtimeOwnedEnvKeys("app", [
      ...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS,
    ]);
    for (const key of READ_KEYS) expect(owned.has(key)).toBe(true);
    expect(runtimeOwnedEnvKeys("worker", []).has("PROMETHEUS_QUERY_URL")).toBe(
      false
    );
  });
});

describe("operator issuer lane configuration", () => {
  const config = {
    deployEnvironment: "production",
    podNamespace: "control",
    secretsNamespace: "cogni-node-deploy-production",
    substrateHost: "substrate.internal",
    operatorDomainRoot: "operator.example",
    environments: "candidate-a,preview,production",
    substrateHosts:
      "candidate-a=candidate.internal,preview=preview.internal,production=production.internal",
  };
  it("uses workload lanes, independently of control and substrate hosts", () => {
    expect(resolveEnvLanes(config).map((lane) => lane.operatorDomain)).toEqual([
      "test.operator.example",
      "preview.operator.example",
      "operator.example",
    ]);
  });
  it.each([
    undefined,
    "",
    "https://operator.example",
    "bad..example",
    "operator.example:443",
  ])("keeps lanes observable with invalid root %s", (root) => {
    expect(
      resolveEnvLanes({ ...config, operatorDomainRoot: root }).every(
        (lane) => lane.operatorDomain === ""
      )
    ).toBe(true);
  });
  it("refuses unsupported envs in both configuration forms", () => {
    expect(() => resolveEnvLanes({ ...config, environments: "mars" })).toThrow(
      /environment/
    );
    expect(() =>
      resolveEnvLanes({
        ...config,
        environments: undefined,
        deployEnvironment: "mars",
      })
    ).toThrow(/environment/);
  });
});

describe("nodeAppEnv parity with the Crossplane composition", () => {
  it("renders the composition's env key by key for a stock node", () => {
    // One deliberate addition (task.5408): the composition migrated in a separate Job; the verb's green
    // lease migrates itself, so it also carries the isolated migration DSN (unset before the app starts).
    expect(nodeAppEnv({ ...base, secrets: profileBucket() })).toEqual({
      ...composedProduction(),
      DATABASE_MIGRATION_URL: "v-DATABASE_MIGRATION_URL",
    });
  });

  it("a non-production lane follows the lane env in DEPLOY_ENVIRONMENT and the Temporal namespace", () => {
    const env = nodeAppEnv({
      ...base,
      env: "candidate-a",
      substrateHost: "cogni-candidate-a.vm.cognidao.org",
      secrets: profileBucket(),
    });
    expect(env.DEPLOY_ENVIRONMENT).toBe("candidate-a");
    expect(env.TEMPORAL_NAMESPACE).toBe("cogni-candidate-a");
    expect(env.TEMPORAL_ADDRESS).toBe("cogni-candidate-a.vm.cognidao.org:7233");
    expect(env.APP_ENV).toBe("production");
  });

  it("an absent substrate host omits the whole substrate block (composition parity)", () => {
    const env = nodeAppEnv({
      ...base,
      substrateHost: undefined,
      secrets: profileBucket(),
    });
    for (const k of [
      "TEMPORAL_ADDRESS",
      "TEMPORAL_NAMESPACE",
      "TEMPORAL_TASK_QUEUE",
      "REDIS_URL",
      "LITELLM_BASE_URL",
      "SCHEDULER_WORKER_HEALTH_URL",
    ])
      expect(env).not.toHaveProperty(k);
  });

  it("renames LITELLM_VIRTUAL_KEY to LITELLM_MASTER_KEY and never passes it under its own name", () => {
    const env = nodeAppEnv({ ...base, secrets: profileBucket() });
    expect(env.LITELLM_MASTER_KEY).toBe("v-LITELLM_VIRTUAL_KEY");
    expect(env).not.toHaveProperty("LITELLM_VIRTUAL_KEY");
  });

  it("database pool maxes and opt-in Loki push render when supplied", () => {
    const env = nodeAppEnv({
      ...base,
      secrets: profileBucket(),
      databasePoolLimits: { app: 5, service: 2, read: 3, replicaCount: 1 },
      lokiPush: { url: "https://loki/push", user: "123", password: "tok" },
    });
    expect(env).toMatchObject({
      DB_POOL_MAX: "5",
      DB_SERVICE_POOL_MAX: "2",
      DB_READ_POOL_MAX: "3",
      LOKI_PUSH_URL: "https://loki/push",
      LOKI_PUSH_USER: "123",
      LOKI_PUSH_PASSWORD: "tok",
      LOKI_PUSH_SOURCE: "lease",
    });
  });

  it("database pools require exactly one replica", () => {
    expect(() =>
      nodeAppEnv({
        ...base,
        secrets: profileBucket(),
        databasePoolLimits: { app: 5, service: 2, read: 3, replicaCount: 2 },
      })
    ).toThrow(/exactly one app replica/);
  });

  it("the identity block wins over a bucket key of the same name", () => {
    const env = nodeAppEnv({
      ...base,
      secrets: {
        ...profileBucket(),
        NODE_NAME: "evil",
        NEXTAUTH_URL: "https://evil.example",
        APP_BASE_URL: "https://evil.example",
        AUTH_TRUST_HOST: "false",
        COGNI_REPO_PATH: "/tmp",
        COGNI_NODE_ID: "not-the-node",
      },
    });
    expect(env).toMatchObject({
      NODE_NAME: "poly",
      NEXTAUTH_URL: "https://poly.cognidao.org",
      APP_BASE_URL: "https://poly.cognidao.org",
      AUTH_TRUST_HOST: "true",
      COGNI_REPO_PATH: "/app",
      COGNI_NODE_ID: NODE_ID,
    });
  });
});

const PROFILE_KEYS = [...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS];

describe("nodeAppEnv declared keys (DECLARED_KEYS_ONLY)", () => {
  it("a declared secret_ref beyond the profile IS injected (poly's PAPER_ENFORCE_MODE)", () => {
    const env = nodeAppEnv({
      ...base,
      secretKeys: [
        ...PROFILE_KEYS,
        "PAPER_ENFORCE_MODE",
        "POLY_WALLET_AEAD_KEY_HEX",
      ],
      secrets: {
        ...profileBucket(),
        PAPER_ENFORCE_MODE: "true",
        POLY_WALLET_AEAD_KEY_HEX: "ab",
      },
    });
    expect(env.PAPER_ENFORCE_MODE).toBe("true");
    expect(env.POLY_WALLET_AEAD_KEY_HEX).toBe("ab");
  });

  it("a fleet-inherited key that is in the bucket but NOT declared is never injected", () => {
    const inherited = {
      GH_WEBHOOK_SECRET: "wh",
      POSTHOG_API_KEY: "ph",
      TAVILY_API_KEY: "tv",
      OPENROUTER_API_KEY: "or",
      SOMETHING_ELSE: "x",
    };
    const env = nodeAppEnv({
      ...base,
      secretKeys: PROFILE_KEYS,
      secrets: { ...profileBucket(), ...inherited },
    });
    for (const k of Object.keys(inherited)) expect(env).not.toHaveProperty(k);
    // an absent secretKeys means the profile keys only: the same guarantee
    const stock = nodeAppEnv({
      ...base,
      secrets: { ...profileBucket(), ...inherited },
    });
    for (const k of Object.keys(inherited)) expect(stock).not.toHaveProperty(k);
    expect(stock.AUTH_SECRET).toBe("v-AUTH_SECRET");
  });

  it("refuses a DECLARED operator/fleet credential outright, for every denylisted key", () => {
    for (const k of OFF_CLUSTER_WORKLOAD_DENIED_KEYS)
      expect(
        () =>
          nodeAppEnv({
            ...base,
            secretKeys: [...PROFILE_KEYS, k],
            secrets: { ...profileBucket(), [k]: "leak" },
          }),
        k
      ).toThrow(/may not be injected/);
  });

  it("fails closed, naming the keys, when a declared key is missing or empty", () => {
    const bucket = profileBucket();
    delete bucket.AUTH_SECRET;
    bucket.EVM_RPC_URL = "";
    expect(() => nodeAppEnv({ ...base, secrets: bucket })).toThrow(
      /AUTH_SECRET, EVM_RPC_URL/
    );
    expect(() =>
      nodeAppEnv({
        ...base,
        secretKeys: [...PROFILE_KEYS, "PAPER_ENFORCE_MODE"],
        secrets: profileBucket(),
      })
    ).toThrow(/PAPER_ENFORCE_MODE/);
  });

  it("injectableSecrets keeps declared, well-formed, non-empty values only", () => {
    expect(
      injectableSecrets(["GOOD", "EMPTY", "bad-name", "ABSENT"], {
        GOOD: "1",
        EMPTY: "",
        "bad-name": "x",
        UNDECLARED: "y",
      })
    ).toEqual({ GOOD: "1" });
  });

  it("a key supplied by a declared state binding is not required from the bucket (CD2)", () => {
    const bucket = profileBucket();
    delete bucket.DATABASE_URL;
    expect(() => nodeAppEnv({ ...base, secrets: bucket })).toThrow(
      /DATABASE_URL/
    );
    const env = nodeAppEnv({
      ...base,
      secrets: bucket,
      boundEnvNames: ["DATABASE_URL"],
    });
    expect(env).not.toHaveProperty("DATABASE_URL");
    expect(nodeAppSecretKeys(undefined, ["DATABASE_URL"])).not.toContain(
      "DATABASE_URL"
    );
    expect(nodeAppSecretKeys(undefined)).toEqual([
      ...PROFILE_KEYS,
      "DATABASE_MIGRATION_URL",
    ]);
  });

  it("every node app gets its migration DSN, except one whose DATABASE_URL a state binding supplies (task.5408)", () => {
    expect(nodeAppSecretKeys(["AUTH_SECRET"])).toEqual([
      "AUTH_SECRET",
      "DATABASE_MIGRATION_URL",
    ]);
    expect(
      nodeAppSecretKeys(["AUTH_SECRET", "DATABASE_MIGRATION_URL"])
    ).toEqual(["AUTH_SECRET", "DATABASE_MIGRATION_URL"]);
    expect(nodeAppSecretKeys(undefined, ["DATABASE_URL"])).not.toContain(
      "DATABASE_MIGRATION_URL"
    );
  });
});

/**
 * task.5432 (design: node-service-delivery, connectivity decision). A mesh attempt binds the shared
 * services through the `cogni-substrate` companion. Hard requirements: 1 (no VM host in the env), 3 (no
 * injected port without a grant), 13 (no mesh identifier), 14 (no secret in the binding).
 */
describe("mesh transport (task.5432)", () => {
  const VM_HOST = "cogni-candidate-a.vm.cognidao.org";
  const VM_IP = "203.0.113.7";
  const CELL = "poly-cell.provider.example";
  const DOLTGRES_BUCKET = `postgresql://postgres:s3cr%2Ft@${VM_IP}:5435/knowledge_poly?sslmode=disable`;
  const pg = (host: string, role: string) =>
    `postgresql://${role}:pw%21@${host}:5432/cogni_poly?sslmode=disable`;
  const postgresOn = (host: string): Record<string, string> => ({
    DATABASE_URL: pg(host, "app_poly"),
    DATABASE_SERVICE_URL: pg(host, "service_poly"),
    DATABASE_MIGRATION_URL: pg(host, "migration_poly"),
  });
  const lane = {
    ...base,
    env: "candidate-a",
    substrateHost: VM_HOST,
    substrateAddresses: [VM_IP],
  } as const;
  /** Doltgres on the VM (by address, as the materializer writes it); Postgres on a dedicated cell. */
  const bucket = (): Record<string, string> => ({
    ...profileBucket(),
    DOLTGRES_URL: DOLTGRES_BUCKET,
    ...postgresOn(CELL),
  });
  const egress = () => nodeAppEnv({ ...lane, secrets: bucket() });
  const meshInput = (secrets: Record<string, string> = bucket()) => ({
    ...lane,
    transport: "mesh" as const,
    secrets,
  });
  const mesh = (secrets?: Record<string, string>) =>
    nodeAppEnv(meshInput(secrets));

  it("an absent transport is egress, byte for byte", () => {
    expect(
      nodeAppEnv({ ...lane, transport: "egress", secrets: bucket() })
    ).toEqual(egress());
    expect(egress().DOLTGRES_URL).toBe(DOLTGRES_BUCKET);
    expect(egress().DATABASE_URL).toBe(pg(CELL, "app_poly"));
    expect(egress().SCHEDULER_WORKER_HEALTH_URL).toBe(
      `http://${VM_HOST}:30900`
    );
  });

  it("names cogni-substrate with registry ports, including the deep-health URL (review B1)", () => {
    expect(mesh()).toMatchObject({
      TEMPORAL_ADDRESS: "cogni-substrate:7233",
      TEMPORAL_NAMESPACE: "cogni-candidate-a",
      TEMPORAL_TASK_QUEUE: "scheduler-tasks",
      REDIS_URL: "redis://cogni-substrate:6379",
      LITELLM_BASE_URL: "http://cogni-substrate:4000",
      SCHEDULER_WORKER_HEALTH_URL: "http://cogni-substrate:30900",
    });
  });

  it("B1: the deep-health port is a registry row, in the mesh grant, and the mesh policy grants it", () => {
    expect(SUBSTRATE_PORTS["scheduler-worker-health"]).toBe(30900);
    expect(SUBSTRATE_PORT_SET.has(30900)).toBe(true);
    const binding = nodeAppSubstrateBinding(meshInput());
    expect(binding?.types).toContain("scheduler-worker-health");
    expect(binding?.ports).toContain(30900);
    const policy = deriveMeshPolicy({
      owner: meshOwner("candidate-a"),
      grants: [{ nodeId: NODE_ID, ports: binding?.ports ?? [] }],
    });
    expect(policy.acls[0]?.dst[0]).toContain("30900");
  });

  it("rebuilds DOLTGRES_URL from the binding and keeps only the bucket credential, database and query", () => {
    expect(mesh().DOLTGRES_URL).toBe(
      "postgresql://postgres:s3cr%2Ft@cogni-substrate:5435/knowledge_poly?sslmode=disable"
    );
  });

  it("HR1: the mesh env names no VM host or VM address", () => {
    const values = Object.values(mesh()).join("\n");
    expect(values).not.toContain(VM_HOST);
    expect(values).not.toContain(VM_IP);
    expect(values).not.toMatch(/\.vm\./);
  });

  it("HR3: every port the mesh env injects is in the attempt's grant, and the grant is registry-only", () => {
    const binding = nodeAppSubstrateBinding(meshInput());
    expect(binding).toEqual({
      transport: "mesh",
      host: MESH_SUBSTRATE_HOST,
      types: [
        "doltgres",
        "redis",
        "ai-gateway",
        "temporal",
        "scheduler-worker-health",
      ],
      ports: [4000, 5435, 6379, 7233, 30900],
    });
    for (const p of binding?.ports ?? [])
      expect(SUBSTRATE_PORT_SET.has(p)).toBe(true);
    const injected = Object.values(mesh()).flatMap((v) =>
      [...v.matchAll(/cogni-substrate:(\d+)/g)].map((m) => Number(m[1]))
    );
    expect(new Set(injected)).toEqual(new Set(binding?.ports));
  });

  it("HR13/HR14: the mesh env has exactly the egress key set, so no mesh id or credential reaches the app", () => {
    expect(Object.keys(mesh()).sort()).toEqual(Object.keys(egress()).sort());
    expect(Object.values(mesh()).join("\n")).not.toMatch(/tag:|tskey|mesh-/i);
    expect(runtimeOwnedEnvKeys("app", [])).toContain(
      "SCHEDULER_WORKER_HEALTH_URL"
    );
  });

  it("HR14: the binding the sequencer hands the mesh grant holds no secret value", () => {
    const text = JSON.stringify(
      nodeAppSubstrateBinding(meshInput(withVmPostgres()))
    );
    for (const v of Object.values(withVmPostgres()))
      expect(text).not.toContain(v);
    expect(text).not.toContain("s3cr");
    expect(text).not.toContain("pw%21");
  });

  function withVmPostgres(host = VM_IP): Record<string, string> {
    return { ...bucket(), ...postgresOn(host) };
  }

  describe("DOLTGRES_ON_THE_VM (review B2)", () => {
    it("rebinds a Doltgres DSN that names the lane host name", () => {
      const env = mesh({
        ...bucket(),
        DOLTGRES_URL: `postgresql://postgres:x@${VM_HOST}:5435/knowledge_poly`,
      });
      expect(env.DOLTGRES_URL).toBe(
        "postgresql://postgres:x@cogni-substrate:5435/knowledge_poly"
      );
    });

    it("refuses a Doltgres DSN on another host before the paid create, in both the grant and the env", () => {
      const secrets = {
        ...bucket(),
        DOLTGRES_URL:
          "postgresql://postgres:x@doltgres.elsewhere.example:5435/knowledge_poly",
      };
      expect(() => mesh(secrets)).toThrow(/DOLTGRES_URL is not on the lane VM/);
      expect(() => nodeAppSubstrateBinding(meshInput(secrets))).toThrow(
        /DOLTGRES_URL is not on the lane VM/
      );
    });

    it("refuses a VM-address Doltgres DSN when no addresses are supplied (fail safe, nothing paid)", () => {
      for (const substrateAddresses of [undefined, []])
        expect(() =>
          nodeAppEnv({ ...meshInput(), substrateAddresses })
        ).toThrow(/DOLTGRES_URL is not on the lane VM/);
    });

    it("refuses an unparseable or endpoint-overriding Doltgres DSN and never echoes its value", () => {
      for (const bad of [
        "v-DOLTGRES_URL",
        "mysql://u:p@h:3306/db",
        `postgresql://${VM_IP}:5435/knowledge_poly`,
        `postgresql://u:p@${VM_IP}:5435`,
        `postgresql://u:p@${VM_IP},other:5435/knowledge_poly`,
        `postgresql://u:secretpw@${VM_IP}:5435/knowledge_poly?host=10.0.0.9`,
      ]) {
        let message = "";
        try {
          mesh({ ...bucket(), DOLTGRES_URL: bad });
        } catch (error) {
          message = (error as Error).message;
        }
        expect(message, bad).toMatch(/^node app env refused: DOLTGRES_URL: /);
        expect(message).not.toContain("secretpw");
      }
    });

    it("a DOLTGRES_URL supplied by a state binding is neither required nor rebound, and leaves the grant", () => {
      const b = bucket();
      delete b.DOLTGRES_URL;
      const input = { ...meshInput(b), boundEnvNames: ["DOLTGRES_URL"] };
      expect(nodeAppEnv(input)).not.toHaveProperty("DOLTGRES_URL");
      expect(nodeAppSubstrateBinding(input)?.ports).toEqual([
        4000, 6379, 7233, 30900,
      ]);
    });
  });

  describe("SHARED_POSTGRES_ONLY", () => {
    it("a dedicated-cell Postgres DSN is untouched and Postgres is not granted", () => {
      const env = mesh();
      expect(env.DATABASE_URL).toBe(pg(CELL, "app_poly"));
      expect(env.DATABASE_SERVICE_URL).toBe(pg(CELL, "service_poly"));
      expect(env.DATABASE_MIGRATION_URL).toBe(pg(CELL, "migration_poly"));
      const binding = nodeAppSubstrateBinding(meshInput());
      expect(binding?.types).not.toContain("postgres");
      expect(binding?.ports).not.toContain(5432);
    });

    it("shared-VM Postgres DSNs (by name, any case) rebind to cogni-substrate and the grant gains Postgres", () => {
      const secrets = withVmPostgres(VM_HOST.toUpperCase());
      const env = mesh(secrets);
      for (const [key, role] of [
        ["DATABASE_URL", "app_poly"],
        ["DATABASE_SERVICE_URL", "service_poly"],
        ["DATABASE_MIGRATION_URL", "migration_poly"],
      ] as const)
        expect(env[key]).toBe(pg("cogni-substrate", role));
      expect(Object.values(env).join("\n")).not.toContain(VM_HOST);
      expect(nodeAppSubstrateBinding(meshInput(secrets))?.ports).toEqual([
        4000, 5432, 5435, 6379, 7233, 30900,
      ]);
    });

    it("a DSN naming one of the lane host's resolved addresses rebinds and grants Postgres", () => {
      const input = {
        ...meshInput(withVmPostgres(VM_IP)),
        substrateAddresses: ["198.51.100.9", VM_IP],
      };
      const env = nodeAppEnv(input);
      expect(env.DATABASE_URL).toBe(pg("cogni-substrate", "app_poly"));
      expect(Object.values(env).join("\n")).not.toContain(VM_IP);
      expect(nodeAppSubstrateBinding(input)?.ports).toContain(5432);
    });

    it("IPv6 addresses compare in normalized form", () => {
      const v6 = "[2001:DB8:0:0::7]";
      const input = {
        ...meshInput({
          ...withVmPostgres(v6),
          DOLTGRES_URL: `postgresql://postgres:x@${v6}:5435/knowledge_poly`,
        }),
        substrateAddresses: ["2001:db8::7"],
      };
      expect(nodeAppEnv(input).DATABASE_URL).toBe(
        pg("cogni-substrate", "app_poly")
      );
      expect(nodeAppSubstrateBinding(input)?.ports).toContain(5432);
      expect(normalizeHost("[2001:0db8:0000::0007]")).toBe("2001:db8::7");
      expect(normalizeHost("010.0.0.1")).toBeUndefined();
      expect(normalizeHost("not:an:ip:::x")).toBeUndefined();
    });

    it("no addresses: a VM-address Postgres DSN is not rebound (the Doltgres refusal then stops the attempt)", () => {
      const input = {
        ...meshInput({
          ...withVmPostgres(VM_IP),
          DOLTGRES_URL: `postgresql://postgres:x@${VM_HOST}:5435/knowledge_poly`,
        }),
        substrateAddresses: [],
      };
      expect(nodeAppEnv(input).DATABASE_URL).toBe(pg(VM_IP, "app_poly"));
      expect(nodeAppSubstrateBinding(input)?.ports).not.toContain(5432);
    });

    it("a host matching neither the name nor an address is never rebound", () => {
      expect(isSubstrateVmHost(CELL, VM_HOST, [VM_IP, "2001:db8::7"])).toBe(
        false
      );
      expect(isSubstrateVmHost("203.0.113.70", VM_HOST, [VM_IP])).toBe(false);
    });

    it("refuses a partial split: some Postgres DSNs on the VM, some not (node-database-contract)", () => {
      const secrets = {
        ...bucket(),
        DATABASE_MIGRATION_URL: pg(VM_IP, "migration_poly"),
      };
      expect(() => mesh(secrets)).toThrow(
        /Postgres DSNs disagree on the endpoint: DATABASE_MIGRATION_URL on the lane VM, DATABASE_URL, DATABASE_SERVICE_URL elsewhere/
      );
      expect(() => nodeAppSubstrateBinding(meshInput(secrets))).toThrow(
        /disagree/
      );
    });

    it("refuses an unparseable or endpoint-overriding Postgres DSN, like Doltgres", () => {
      for (const bad of [
        "v-DATABASE_URL",
        `postgresql://app_poly:pw@${CELL}:5432/cogni_poly?sslmode=require&hostaddr=10.0.0.9`,
        `postgresql://app_poly:pw@${CELL}:5432/cogni_poly?PORT=6543`,
      ])
        expect(() => mesh({ ...bucket(), DATABASE_URL: bad }), bad).toThrow(
          /^node app env refused: DATABASE_URL: /
        );
    });

    it("egress leaves every DSN untouched and never refuses", () => {
      const env = nodeAppEnv({
        ...lane,
        secrets: { ...withVmPostgres(VM_IP), DOLTGRES_URL: "v-DOLTGRES_URL" },
      });
      expect(env.DATABASE_URL).toBe(pg(VM_IP, "app_poly"));
      expect(env.DOLTGRES_URL).toBe("v-DOLTGRES_URL");
    });
  });
});

describe("substrate binding primitives (task.5432)", () => {
  it("egress with no VM host is no binding (composition parity); mesh always binds", () => {
    expect(
      resolveSubstrateBinding({ transport: "egress", types: ["redis"] })
    ).toBeUndefined();
    expect(
      resolveSubstrateBinding({
        transport: "egress",
        vmHost: "vm.example",
        types: ["redis", "temporal", "redis"],
      })
    ).toEqual({
      transport: "egress",
      host: "vm.example",
      types: ["redis", "temporal"],
      ports: [6379, 7233],
    });
  });

  it("refuses a type that is not a registry row and an unknown transport", () => {
    expect(() =>
      resolveSubstrateBinding({
        transport: "mesh",
        types: ["ssh" as never],
      })
    ).toThrow(/not a registry type/);
    expect(() =>
      resolveSubstrateBinding({ transport: "wireguard" as never, types: [] })
    ).toThrow(/unknown transport/);
  });

  it("rebindDsnEndpoint replaces only host and port, and refuses endpoint overrides and multi-host", () => {
    expect(
      rebindDsnEndpoint(
        "postgres://app_x:p%40ss@[2001:db8::1]:5432/cogni_x?sslmode=disable&a=b",
        "cogni-substrate",
        SUBSTRATE_PORTS.doltgres
      )
    ).toBe(
      "postgres://app_x:p%40ss@cogni-substrate:5435/cogni_x?sslmode=disable&a=b"
    );
    expect(
      rebindDsnEndpoint(
        "postgresql://u:p@vm/knowledge",
        "cogni-substrate",
        5435
      )
    ).toBe("postgresql://u:p@cogni-substrate:5435/knowledge");
    expect(() =>
      rebindDsnEndpoint("postgresql://u:p@vm/db?host=x", "h", 5435)
    ).toThrow(/overrides the endpoint/);
    expect(() =>
      rebindDsnEndpoint("postgresql://u:p@a,b/db", "h", 5435)
    ).toThrow(/single-host/);
    expect(() =>
      rebindDsnEndpoint("postgresql://u:p@vm/db", "a b", 5435)
    ).toThrow(/plain name/);
    expect(() =>
      rebindDsnEndpoint("postgresql://u:p@vm/db", "h", 70000)
    ).toThrow(/out of range/);
  });
});

/** Strip block and line comments; `https://` inside strings survives (`//` preceded by `:`). */
const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const codeOf = (file: string): string =>
  stripComments(readFileSync(new URL(file, import.meta.url), "utf8"));

describe("CD2 one port table (task.5431 temporary exit, closed by task.5432)", () => {
  it("node-app-env.ts holds no port literal: every port comes from substrate-ports.ts", () => {
    const code = codeOf("./node-app-env.ts");
    expect(code).not.toMatch(/(?<![\w.])\d{4,5}(?![\w])/);
    expect(code).not.toMatch(/:\d{2,5}\b/);
  });

  it("no node-deploy source outside substrate-ports.ts spells a substrate port", () => {
    const dir = new URL(".", import.meta.url);
    const sources = readdirSync(dir).filter(
      (f) =>
        f.endsWith(".ts") &&
        !f.endsWith(".test.ts") &&
        f !== "substrate-ports.ts"
    );
    expect(sources).toContain("node-app-env.ts");
    for (const file of sources) {
      const code = codeOf(`./${file}`);
      for (const p of Object.values(SUBSTRATE_PORTS)) {
        // `host:<port>` in a string, or a bare numeric literal (not part of a UUID or a longer token).
        expect(code, `${file} spells ${p}`).not.toMatch(
          new RegExp(`:${p}(?!\\d)|(?<![\\w.\\-])${p}(?![\\w.\\-])`)
        );
      }
    }
  });
});

describe("exclusive handover env isolation (task.5519)", () => {
  const input = {
    env: "production",
    slug: "poly",
    nodeId: NODE_ID,
    sourceSha: SHA,
    publicHost: "poly.cognidao.org",
    operatorDomain: "cognidao.org",
    port: 3200,
    substrateHost: "cogni.vm.cognidao.org",
  };

  it("reserves COGNI_EXCLUSIVE_* in runtimeOwnedEnvKeys for both app and worker", () => {
    for (const key of EXCLUSIVE_OWNED_KEYS) {
      expect(
        runtimeOwnedEnvKeys("app", [
          ...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS,
        ]).has(key)
      ).toBe(true);
      expect(runtimeOwnedEnvKeys("worker", []).has(key)).toBe(true);
    }
  });

  it("strips forged OpenBao bucket COGNI_EXCLUSIVE_* in both nodeAppEnv and workerEnv, and injects only when exclusiveEpoch is set", () => {
    const forgedBucket = {
      ...profileBucket(),
      COGNI_EXCLUSIVE_EPOCH: "999",
      COGNI_EXCLUSIVE_MODE: "true",
    };
    const nonExclusiveApp = nodeAppEnv({
      ...input,
      secretKeys: [
        ...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS,
        "COGNI_EXCLUSIVE_EPOCH",
        "COGNI_EXCLUSIVE_MODE",
      ],
      secrets: forgedBucket,
    });
    expect(nonExclusiveApp.COGNI_EXCLUSIVE_EPOCH).toBeUndefined();
    expect(nonExclusiveApp.COGNI_EXCLUSIVE_MODE).toBeUndefined();

    const exclusiveApp = nodeAppEnv({
      ...input,
      secretKeys: [
        ...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS,
        "COGNI_EXCLUSIVE_EPOCH",
        "COGNI_EXCLUSIVE_MODE",
      ],
      secrets: forgedBucket,
      exclusiveEpoch: 7,
    });
    expect(exclusiveApp.COGNI_EXCLUSIVE_MODE).toBe("true");
    expect(exclusiveApp.COGNI_EXCLUSIVE_EPOCH).toBe("7");

    const nonExclusiveWorker = workerEnv({
      env: "production",
      sourceSha: SHA,
      port: 8080,
      secretKeys: [
        "TRADER_TOKEN",
        "COGNI_EXCLUSIVE_EPOCH",
        "COGNI_EXCLUSIVE_MODE",
      ],
      secrets: {
        TRADER_TOKEN: "ok",
        COGNI_EXCLUSIVE_EPOCH: "999",
        COGNI_EXCLUSIVE_MODE: "true",
      },
    });
    expect(nonExclusiveWorker.TRADER_TOKEN).toBe("ok");
    expect(nonExclusiveWorker.COGNI_EXCLUSIVE_EPOCH).toBeUndefined();
    expect(nonExclusiveWorker.COGNI_EXCLUSIVE_MODE).toBeUndefined();

    const exclusiveWorker = workerEnv({
      env: "production",
      sourceSha: SHA,
      port: 8080,
      secretKeys: [
        "TRADER_TOKEN",
        "COGNI_EXCLUSIVE_EPOCH",
        "COGNI_EXCLUSIVE_MODE",
      ],
      secrets: {
        TRADER_TOKEN: "ok",
        COGNI_EXCLUSIVE_EPOCH: "999",
        COGNI_EXCLUSIVE_MODE: "true",
      },
      exclusiveEpoch: 12,
    });
    expect(exclusiveWorker.COGNI_EXCLUSIVE_MODE).toBe("true");
    expect(exclusiveWorker.COGNI_EXCLUSIVE_EPOCH).toBe("12");
  });

  it("toPayerSpec strips pre-existing w.env/c.env COGNI_EXCLUSIVE_* and keeps companions isolated", () => {
    const spec = canaryApp({
      exclusive: false,
      env: {
        SAFE_FLAG: "1",
        COGNI_EXCLUSIVE_EPOCH: "999",
        COGNI_EXCLUSIVE_MODE: "true",
      },
      companions: [
        {
          name: "side",
          image: canaryApp().image,
          port: 8181,
          ready: "/readyz",
          cpu: 0.25,
          memoryMi: 256,
          storageMi: 256,
          env: {
            COMPANION_FLAG: "1",
            COGNI_EXCLUSIVE_EPOCH: "888",
            COGNI_EXCLUSIVE_MODE: "true",
          },
        },
      ],
    });
    const nonExclusivePayer = toPayerSpec(
      spec,
      { RELEASE_SHA: SHA },
      {
        companionEnvs: {
          side: {
            COGNI_EXCLUSIVE_EPOCH: "777",
            COGNI_EXCLUSIVE_MODE: "true",
            OTHER: "yes",
          },
        },
      }
    );
    expect(nonExclusivePayer.services[0]?.env).toEqual({
      SAFE_FLAG: "1",
      RELEASE_SHA: SHA,
    });
    expect(nonExclusivePayer.services[1]?.env).toEqual({
      COMPANION_FLAG: "1",
      OTHER: "yes",
    });

    const exclusivePayer = toPayerSpec(
      { ...spec, exclusive: true },
      {
        RELEASE_SHA: SHA,
        COGNI_EXCLUSIVE_MODE: "true",
        COGNI_EXCLUSIVE_EPOCH: "3",
      }
    );
    expect(exclusivePayer.services[0]?.env).toEqual({
      SAFE_FLAG: "1",
      RELEASE_SHA: SHA,
      COGNI_EXCLUSIVE_MODE: "true",
      COGNI_EXCLUSIVE_EPOCH: "3",
    });
    expect(exclusivePayer.services[1]?.env).toEqual({
      COMPANION_FLAG: "1",
    });
  });
});

describe("alias hosts env injection (APP_ALIAS_HOSTS, CD2)", () => {
  it("omits APP_ALIAS_HOSTS when aliasHosts is absent or empty, keeping single-host apps byte-identical", () => {
    const stock = nodeAppEnv({ ...base, secrets: profileBucket() });
    const empty = nodeAppEnv({
      ...base,
      aliasHosts: [],
      secrets: profileBucket(),
    });
    expect(stock).not.toHaveProperty("APP_ALIAS_HOSTS");
    expect(empty).toEqual(stock);
  });

  it("emits comma-separated APP_ALIAS_HOSTS alongside APP_BASE_URL and NEXTAUTH_URL when non-empty", () => {
    const without = nodeAppEnv({ ...base, secrets: profileBucket() });
    const single = nodeAppEnv({
      ...base,
      aliasHosts: ["poly-us.cognidao.org"],
      secrets: profileBucket(),
    });
    expect(single.APP_ALIAS_HOSTS).toBe("poly-us.cognidao.org");
    expect(single.APP_BASE_URL).toBe("https://poly.cognidao.org");
    expect(single.NEXTAUTH_URL).toBe("https://poly.cognidao.org");
    expect(Object.keys(single).filter((k) => !(k in without))).toEqual([
      "APP_ALIAS_HOSTS",
    ]);

    const multi = nodeAppEnv({
      ...base,
      env: "candidate-a",
      aliasHosts: ["poly-us-test.cognidao.org", "poly-eu-test.cognidao.org"],
      secrets: profileBucket(),
    });
    expect(multi.APP_ALIAS_HOSTS).toBe(
      "poly-us-test.cognidao.org,poly-eu-test.cognidao.org"
    );
  });

  it("strips forged OpenBao bucket APP_ALIAS_HOSTS when absent/empty and overwrites it when declared", () => {
    const forgedKeys = [...PROFILE_KEYS, "APP_ALIAS_HOSTS"];
    const forgedSecrets = {
      ...profileBucket(),
      APP_ALIAS_HOSTS: "evil.example",
    };
    const absent = nodeAppEnv({
      ...base,
      secretKeys: forgedKeys,
      secrets: forgedSecrets,
    });
    expect(absent).not.toHaveProperty("APP_ALIAS_HOSTS");

    const empty = nodeAppEnv({
      ...base,
      aliasHosts: [],
      secretKeys: forgedKeys,
      secrets: forgedSecrets,
    });
    expect(empty).not.toHaveProperty("APP_ALIAS_HOSTS");

    const declared = nodeAppEnv({
      ...base,
      aliasHosts: ["poly-us.cognidao.org"],
      secretKeys: forgedKeys,
      secrets: forgedSecrets,
    });
    expect(declared.APP_ALIAS_HOSTS).toBe("poly-us.cognidao.org");
  });

  it("reserves APP_ALIAS_HOSTS unconditionally for apps and not for workers", () => {
    expect(
      runtimeOwnedEnvKeys("app", PROFILE_KEYS).has("APP_ALIAS_HOSTS")
    ).toBe(true);
    expect(runtimeOwnedEnvKeys("worker", []).has("APP_ALIAS_HOSTS")).toBe(
      false
    );
  });

  it("toPayerSpec strips declared w.env.APP_ALIAS_HOSTS when nodeApp is true", () => {
    const spec = canaryApp({
      env: {
        SAFE_FLAG: "1",
        APP_ALIAS_HOSTS: "evil.example",
      },
    });
    const payer = toPayerSpec(spec, { RELEASE_SHA: SHA }, { nodeApp: true });
    expect(payer.services[0]?.env).toEqual({
      SAFE_FLAG: "1",
      RELEASE_SHA: SHA,
    });
  });
});

describe("route bindings ${resources.<route>.host|aliasHosts} (task.5560, CD2)", () => {
  const hosts = {
    production: [
      "poly.cognidao.org",
      ["poly-us.cognidao.org", "poly-eu.cognidao.org"],
    ],
    preview: ["poly-preview.cognidao.org", ["poly-us-preview.cognidao.org"]],
    "candidate-a": ["poly-test.cognidao.org", ["poly-us-test.cognidao.org"]],
  } as const;
  const routeBindings = [
    { env: "PUBLIC_HOST", output: "host" },
    { env: "ALIAS_HOSTS", output: "aliasHosts" },
  ] as const;

  it("resolves host and aliasHosts from the same hosts the payer routes, in every env", () => {
    for (const [env, [publicHost, aliasHosts]] of Object.entries(hosts)) {
      const e = nodeAppEnv({
        ...base,
        env,
        publicHost,
        aliasHosts,
        routeBindings,
        secrets: profileBucket(),
      });
      expect(e.PUBLIC_HOST).toBe(publicHost);
      expect(e.ALIAS_HOSTS).toBe(aliasHosts.join(","));
      expect(e.APP_BASE_URL).toBe(`https://${publicHost}`);
      // Deprecated implicit fallback (task.5561 removes it): still present while no binding names it.
      expect(e.APP_ALIAS_HOSTS).toBe(aliasHosts.join(","));
    }
  });

  it("a te<6 letters> test env (no aliases) gets its own host and omits the aliasHosts key", () => {
    const e = nodeAppEnv({
      ...base,
      env: "candidate-a",
      publicHost: "poly-teabcdef-test.cognidao.org",
      routeBindings: [
        ...routeBindings,
        { env: "APP_ALIAS_HOSTS", output: "aliasHosts" },
      ],
      testEnv: true,
      secrets: profileBucket(),
    });
    expect(e.PUBLIC_HOST).toBe("poly-teabcdef-test.cognidao.org");
    expect(e).not.toHaveProperty("ALIAS_HOSTS");
    expect(e).not.toHaveProperty("APP_ALIAS_HOSTS");
  });

  it("an APP_ALIAS_HOSTS route binding replaces the deprecated fallback with the same value", () => {
    const aliasHosts = ["poly-us.cognidao.org"];
    const bound = nodeAppEnv({
      ...base,
      aliasHosts,
      routeBindings: [{ env: "APP_ALIAS_HOSTS", output: "aliasHosts" }],
      secrets: profileBucket(),
    });
    const implicit = nodeAppEnv({
      ...base,
      aliasHosts,
      secrets: profileBucket(),
    });
    expect(bound).toEqual(implicit);
  });

  it("drops a forged bucket value for a bound key, and a single-host app without bindings is unchanged", () => {
    const stock = nodeAppEnv({ ...base, secrets: profileBucket() });
    expect(
      nodeAppEnv({ ...base, routeBindings: [], secrets: profileBucket() })
    ).toEqual(stock);
    const e = nodeAppEnv({
      ...base,
      aliasHosts: [],
      routeBindings: [{ env: "ALIAS_HOSTS", output: "aliasHosts" }],
      secrets: { ...profileBucket(), ALIAS_HOSTS: "evil.example" },
    });
    expect(e).not.toHaveProperty("ALIAS_HOSTS");
  });

  it("refuses a binding onto an operator-owned, secret, test-env or state-bound key, or a duplicate", () => {
    for (const env of [
      "DOMAIN",
      "NEXTAUTH_URL",
      "APP_BASE_URL",
      "MIGRATION_DIVERGENCE",
      "MIGRATION_RESET_REQUEST_ID",
      "COGNI_EXCLUSIVE_EPOCH",
      "COGNI_EXCLUSIVE_MODE",
      "METRICS_TOKEN",
      "PROMETHEUS_READ_PASSWORD",
      "COGNI_WORKLOAD_TOKEN",
      "LOKI_PUSH_PASSWORD",
      "RELEASE_SHA",
      "DATABASE_URL",
      "COGNI_TEST_ENV",
      TEST_ENV_LABEL_ENV,
    ]) {
      expect(
        routeBindingRefusal({ env, output: "host" }, PROFILE_KEYS)
      ).toBeDefined();
      expect(() =>
        nodeAppEnv({
          ...base,
          routeBindings: [{ env, output: "host" }],
          secrets: profileBucket(),
        })
      ).toThrow(/route binding refused/);
    }
    expect(
      routeBindingRefusal(
        { env: "APP_ALIAS_HOSTS", output: "host" },
        PROFILE_KEYS
      )
    ).toBeDefined();
    expect(
      routeBindingRefusal(
        { env: "APP_ALIAS_HOSTS", output: "aliasHosts" },
        PROFILE_KEYS
      )
    ).toBeUndefined();
    expect(
      routeBindingRefusal({ env: "PUBLIC_HOST", output: "host" }, PROFILE_KEYS)
    ).toBeUndefined();
    expect(() =>
      nodeAppEnv({
        ...base,
        routeBindings: [
          { env: "PUBLIC_HOST", output: "host" },
          { env: "PUBLIC_HOST", output: "host" },
        ],
        secrets: profileBucket(),
      })
    ).toThrow(/route binding refused/);
    expect(() =>
      nodeAppEnv({
        ...base,
        routeBindings: [{ env: "SHOP_DB", output: "host" }],
        boundEnvNames: ["SHOP_DB"],
        secrets: profileBucket(),
      })
    ).toThrow(/route binding refused/);
  });
});
