// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/node-deploy/deployment-envs.test`
 * Purpose: Verify all refusal and admission branches for declared `deployment.envs` vs operator catalog admission.
 * Scope: Pure unit tests of `deployment-envs.ts`. Does not perform GitHub, catalog file, or database I/O.
 * Invariants: Covers declared, undeclared, catalog missing/mismatch, canary bypass, and non-YAML inputs.
 * Side-effects: none
 * Links: features/node-deploy/deployment-envs.ts, story.5176
 * @internal
 */

import { buildTestRepoSpecYaml } from "@cogni/repo-spec/testing";
import { describe, expect, it } from "vitest";

import {
  catalogAdmitsEnv,
  extractDeclaredDeploymentEnvs,
  resolveDeploymentEnvRefusal,
} from "./deployment-envs";

const specWithDeploymentEnvs = (envs: readonly string[]): string =>
  buildTestRepoSpecYaml({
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

const specWithoutDeploymentEnvs = (): string =>
  buildTestRepoSpecYaml({
    extra: `deployment:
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

describe("extractDeclaredDeploymentEnvs", () => {
  it("returns undefined for empty, null, undefined, non-YAML mock strings, or omitted deployment.envs", () => {
    expect(extractDeclaredDeploymentEnvs(undefined)).toBeUndefined();
    expect(extractDeclaredDeploymentEnvs(null)).toBeUndefined();
    expect(extractDeclaredDeploymentEnvs("")).toBeUndefined();
    expect(extractDeclaredDeploymentEnvs("   \n")).toBeUndefined();
    expect(
      extractDeclaredDeploymentEnvs("repo-spec-at-the-sha")
    ).toBeUndefined();
    expect(
      extractDeclaredDeploymentEnvs(specWithoutDeploymentEnvs())
    ).toBeUndefined();
  });

  it("extracts declared deployment.envs from valid YAML", () => {
    expect(
      extractDeclaredDeploymentEnvs(
        specWithDeploymentEnvs(["candidate-a", "preview"])
      )
    ).toEqual(["candidate-a", "preview"]);
  });
});

describe("catalogAdmitsEnv", () => {
  it("requires a plain catalog row with compute_api[env] === node-deploy and env included when envs array exists", () => {
    expect(catalogAdmitsEnv(undefined, "production")).toBe(false);
    expect(catalogAdmitsEnv(null, "production")).toBe(false);
    expect(catalogAdmitsEnv([], "production")).toBe(false);
    expect(catalogAdmitsEnv({}, "production")).toBe(false);
    expect(
      catalogAdmitsEnv(
        { compute_api: { "candidate-a": "node-deploy" } },
        "production"
      )
    ).toBe(false);
    expect(
      catalogAdmitsEnv(
        {
          envs: ["candidate-a"],
          compute_api: {
            "candidate-a": "node-deploy",
            production: "node-deploy",
          },
        },
        "production"
      )
    ).toBe(false);
    expect(
      catalogAdmitsEnv(
        {
          compute_api: { production: "node-deploy" },
        },
        "production"
      )
    ).toBe(true);
    expect(
      catalogAdmitsEnv(
        {
          envs: ["candidate-a", "production"],
          compute_api: {
            "candidate-a": "node-deploy",
            production: "node-deploy",
          },
        },
        "production"
      )
    ).toBe(true);
  });
});

describe("resolveDeploymentEnvRefusal", () => {
  it("bypasses checks when isOperatorCanary is true", () => {
    expect(
      resolveDeploymentEnvRefusal({
        repoSpecText: specWithDeploymentEnvs(["candidate-a"]),
        catalogRow: undefined,
        env: "production",
        isOperatorCanary: true,
      })
    ).toBeUndefined();
  });

  it("refuses 422 env_not_declared when declared envs exclude target env", () => {
    const refusal = resolveDeploymentEnvRefusal({
      repoSpecText: specWithDeploymentEnvs(["candidate-a"]),
      catalogRow: {
        envs: ["candidate-a", "production"],
        compute_api: {
          "candidate-a": "node-deploy",
          production: "node-deploy",
        },
      },
      env: "production",
      isOperatorCanary: false,
    });

    expect(refusal).toEqual({
      status: 422,
      body: {
        error: "env_not_declared",
        env: "production",
        declared: ["candidate-a"],
        message: expect.stringContaining("candidate-a"),
      },
    });
  });

  it("refuses 409 env_not_admitted when declared includes env but catalogRow is undefined", () => {
    const refusal = resolveDeploymentEnvRefusal({
      repoSpecText: specWithDeploymentEnvs(["candidate-a", "production"]),
      catalogRow: undefined,
      env: "production",
      isOperatorCanary: false,
    });

    expect(refusal).toEqual({
      status: 409,
      body: {
        error: "env_not_admitted",
        env: "production",
        message: expect.stringContaining("production"),
      },
    });
  });

  it("refuses 409 env_not_admitted when declared includes env but compute_api[env] !== node-deploy", () => {
    const refusal = resolveDeploymentEnvRefusal({
      repoSpecText: specWithDeploymentEnvs(["candidate-a", "production"]),
      catalogRow: {
        envs: ["candidate-a", "production"],
        compute_api: { "candidate-a": "node-deploy" },
      },
      env: "production",
      isOperatorCanary: false,
    });

    expect(refusal).toEqual({
      status: 409,
      body: {
        error: "env_not_admitted",
        env: "production",
        message: expect.any(String),
      },
    });
  });

  it("refuses 409 env_not_admitted when declared includes env but catalog.envs excludes env", () => {
    const refusal = resolveDeploymentEnvRefusal({
      repoSpecText: specWithDeploymentEnvs(["candidate-a", "production"]),
      catalogRow: {
        envs: ["candidate-a"],
        compute_api: {
          "candidate-a": "node-deploy",
          production: "node-deploy",
        },
      },
      env: "production",
      isOperatorCanary: false,
    });

    expect(refusal).toEqual({
      status: 409,
      body: {
        error: "env_not_admitted",
        env: "production",
        message: expect.any(String),
      },
    });
  });

  it("admits when declared includes env and catalog admits it", () => {
    expect(
      resolveDeploymentEnvRefusal({
        repoSpecText: specWithDeploymentEnvs(["candidate-a", "production"]),
        catalogRow: {
          envs: ["candidate-a", "production"],
          compute_api: {
            "candidate-a": "node-deploy",
            production: "node-deploy",
          },
        },
        env: "production",
        isOperatorCanary: false,
      })
    ).toBeUndefined();
  });

  it("admits undeclared repo-spec with {} mock catalog row or non-YAML mock string", () => {
    expect(
      resolveDeploymentEnvRefusal({
        repoSpecText: specWithoutDeploymentEnvs(),
        catalogRow: {},
        env: "production",
        isOperatorCanary: false,
      })
    ).toBeUndefined();

    expect(
      resolveDeploymentEnvRefusal({
        repoSpecText: "repo-spec-at-the-sha",
        catalogRow: {},
        env: "candidate-a",
        isOperatorCanary: false,
      })
    ).toBeUndefined();
  });

  it("refuses 409 env_not_admitted when deployment.envs is omitted and catalog.envs excludes target env", () => {
    const refusal = resolveDeploymentEnvRefusal({
      repoSpecText: specWithoutDeploymentEnvs(),
      catalogRow: {
        envs: ["candidate-a"],
        compute_api: { "candidate-a": "node-deploy" },
      },
      env: "production",
      isOperatorCanary: false,
    });

    expect(refusal).toEqual({
      status: 409,
      body: {
        error: "env_not_admitted",
        env: "production",
        message: expect.any(String),
      },
    });
  });

  it("fails closed when catalogRow.envs is present but not an array", () => {
    expect(
      catalogAdmitsEnv(
        {
          envs: "candidate-a",
          compute_api: { "candidate-a": "node-deploy" },
        },
        "candidate-a"
      )
    ).toBe(false);

    expect(
      resolveDeploymentEnvRefusal({
        repoSpecText: specWithoutDeploymentEnvs(),
        catalogRow: {
          envs: "candidate-a",
          compute_api: { "candidate-a": "node-deploy" },
        },
        env: "candidate-a",
        isOperatorCanary: false,
      })
    ).toEqual({
      status: 409,
      body: {
        error: "env_not_admitted",
        env: "candidate-a",
        message: expect.any(String),
      },
    });
  });
});
