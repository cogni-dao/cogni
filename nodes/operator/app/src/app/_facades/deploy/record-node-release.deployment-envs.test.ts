// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/_facades/deploy/record-node-release.deployment-envs.test`
 * Purpose: Verify that `recordNodeRelease` checks `deployment.envs` and catalog admission before placement, secret generation, or release writes.
 * Scope: Uses the real facade, real `resolveDeploymentEnvRefusal`, and `MemoryStore`. Does not perform GitHub, catalog file, secret, or database I/O.
 * Invariants: Single catalog lookup per call; zero secret writes or store writes when env admission fails.
 * Side-effects: none
 * Links: app/_facades/deploy/record-node-release.server.ts, features/node-deploy/deployment-envs.ts, story.5176
 * @internal
 */

import { buildTestRepoSpecYaml } from "@cogni/repo-spec/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  canaryApp,
  FakeClock,
  MemoryStore,
  NODE_ID,
} from "@/features/node-deploy/testing";

const SHA = "a".repeat(40);
const NODE = { id: NODE_ID, slug: "red" };
const OPERATOR_ID = "99999999-9999-4999-8999-999999999999";

const clock = new FakeClock();
const entryFor = vi.fn();
const ensureGeneratedKeys = vi.fn();
const resolveDecl = vi.fn();

const state = vi.hoisted(() => ({
  store: undefined as unknown,
  repoSpecText: "",
}));

vi.mock("@/shared/env", () => ({
  serverEnv: () => ({
    NODE_SUBMODULE_PARENT_OWNER: "cogni-dao",
    NODE_SUBMODULE_PARENT_REPO: "cogni",
    NODE_DEPLOY_WORKLOAD_ZONE: "cognidao.org",
    DEPLOY_ENVIRONMENT: "production",
    FLEET_CONTROL_ENV: "production",
  }),
}));
vi.mock("@/shared/config", () => ({ getNodeId: () => OPERATOR_ID }));
vi.mock("@/bootstrap/capabilities/node-deploy-store", () => ({
  createNodeDeployStore: () => state.store,
}));
vi.mock("@/bootstrap/capabilities/node-catalog", () => ({
  createNodeCatalog: () => ({
    entryFor: (...args: unknown[]) => entryFor(...args),
  }),
}));
vi.mock("@/bootstrap/capabilities/node-source-resolver", () => ({
  createNodeSourceResolver: () => ({
    resolveNodeSource: async () => ({
      owner: "cogni-dao",
      repo: "red",
      imageRepository: "ghcr.io/cogni-dao/red",
    }),
  }),
  createDeclarationReader: () => ({}),
}));
vi.mock("@/bootstrap/capabilities/operator-secrets-plane", () => ({
  createOperatorSecretsPlane: () => ({
    ensureGeneratedKeys: (...args: unknown[]) => ensureGeneratedKeys(...args),
  }),
}));
vi.mock("@/features/node-deploy/read-declarations", () => ({
  readWorkloadDeclarations: async () => ({
    kind: "ok",
    repoSpecText: state.repoSpecText,
    manifests: [],
    secretsCatalogText: null,
  }),
}));
vi.mock("@/features/node-deploy/declarations", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/node-deploy/declarations")
  >()),
  resolveWorkloadDeclaration: (...args: unknown[]) => resolveDecl(...args),
  generatedSecretRecipes: () => ({
    APP_SECRET: { kind: "hex", bytes: 16 },
  }),
}));

import { recordNodeRelease } from "./record-node-release.server";

const log = { warn: vi.fn(), info: vi.fn() };
let store: MemoryStore;

const repoSpecWithEnvs = (envs: readonly string[]): string =>
  buildTestRepoSpecYaml({
    nodeId: NODE_ID,
    extra: `deployment:
  envs: [${envs.join(", ")}]
  services:
    - name: app
      artifact:
        name: app
      port: 3200
      visibility: public
      resources:
        cpu_units: 1
        memory_mi: 2048
        storage_mi: 4096
`,
  });

const record = (over: Record<string, unknown> = {}) =>
  recordNodeRelease({
    node: NODE,
    env: "production",
    workload: "app",
    sourceSha: SHA,
    createdBy: "user:u1",
    mayGenerateSecrets: async () => true,
    log,
    ...over,
  });

beforeEach(() => {
  vi.clearAllMocks();
  store = new MemoryStore(clock);
  state.store = store;
  state.repoSpecText = repoSpecWithEnvs(["candidate-a", "production"]);
  resolveDecl.mockReturnValue(
    canaryApp({
      name: "app",
      bindings: [],
      expose: { http: { host: "red.cognidao.org" } },
    })
  );
  ensureGeneratedKeys.mockResolvedValue({
    generated: ["APP_SECRET"],
    version: 1,
  });
});

describe("recordNodeRelease deployment.envs enforcement", () => {
  it("refuses 422 env_not_declared when deployment.envs excludes target env, with zero store or secret writes", async () => {
    state.repoSpecText = repoSpecWithEnvs(["candidate-a"]);
    entryFor.mockResolvedValue({
      slug: "red",
      row: {
        envs: ["candidate-a", "production"],
        compute_api: {
          "candidate-a": "node-deploy",
          production: "node-deploy",
        },
        // Include a conflicting catalog placement cell to verify env check runs first.
        required_placement_countries: { production: ["FI"] },
      },
    });
    resolveDecl.mockReturnValue(
      canaryApp({
        name: "app",
        bindings: [],
        placement: { requiredCountryCodes: ["FI"] },
        expose: { http: { host: "red.cognidao.org" } },
      })
    );
    const recordSpy = vi.spyOn(store, "recordRelease");

    const result = await record();

    expect(result).toEqual({
      ok: false,
      status: 422,
      body: {
        error: "env_not_declared",
        env: "production",
        declared: ["candidate-a"],
        message: expect.stringContaining("candidate-a"),
      },
    });
    expect(recordSpy).not.toHaveBeenCalled();
    expect(store.releases.size).toBe(0);
    expect(ensureGeneratedKeys).not.toHaveBeenCalled();
  });

  it("refuses 409 env_not_admitted when entryFor returns undefined, with zero store or secret writes", async () => {
    entryFor.mockResolvedValue(undefined);
    const recordSpy = vi.spyOn(store, "recordRelease");

    const result = await record();

    expect(result).toEqual({
      ok: false,
      status: 409,
      body: {
        error: "env_not_admitted",
        env: "production",
        message: expect.stringContaining("production"),
      },
    });
    expect(recordSpy).not.toHaveBeenCalled();
    expect(store.releases.size).toBe(0);
    expect(ensureGeneratedKeys).not.toHaveBeenCalled();
  });

  it("refuses 409 env_not_admitted when catalog compute_api omits target env, with zero store or secret writes", async () => {
    entryFor.mockResolvedValue({
      slug: "red",
      row: {
        envs: ["candidate-a", "production"],
        compute_api: { "candidate-a": "node-deploy" },
      },
    });
    const recordSpy = vi.spyOn(store, "recordRelease");

    const result = await record();

    expect(result).toEqual({
      ok: false,
      status: 409,
      body: {
        error: "env_not_admitted",
        env: "production",
        message: expect.stringContaining("production"),
      },
    });
    expect(recordSpy).not.toHaveBeenCalled();
    expect(store.releases.size).toBe(0);
    expect(ensureGeneratedKeys).not.toHaveBeenCalled();
  });

  it("calls entryFor once even with spec.placement and records the release when declared and admitted", async () => {
    resolveDecl.mockReturnValue(
      canaryApp({
        name: "app",
        bindings: [],
        placement: { requiredCountryCodes: ["FI"] },
        expose: { http: { host: "red.cognidao.org" } },
      })
    );
    entryFor.mockResolvedValue({
      slug: "red",
      row: {
        envs: ["candidate-a", "production"],
        compute_api: {
          "candidate-a": "node-deploy",
          production: "node-deploy",
        },
      },
    });
    const recordSpy = vi.spyOn(store, "recordRelease");

    const result = await record();

    expect(result).toMatchObject({ ok: true, desiredState: "running" });
    expect(entryFor).toHaveBeenCalledTimes(1);
    expect(entryFor).toHaveBeenCalledWith(NODE_ID);
    expect(recordSpy).toHaveBeenCalledTimes(1);
    expect(ensureGeneratedKeys).toHaveBeenCalledTimes(1);
  });

  it("bypasses deployment.envs checks for the operator canary", async () => {
    state.repoSpecText = repoSpecWithEnvs(["candidate-a"]);
    entryFor.mockResolvedValue(undefined);

    const result = await record({
      node: { id: OPERATOR_ID.toUpperCase(), slug: "operator" },
    });

    expect(result).toMatchObject({ ok: true, desiredState: "running" });
    expect(store.releases.size).toBe(1);
  });
});
