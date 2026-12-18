// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/repo-spec/tests/deployment-envs`
 * Purpose: Verify `deployment.envs` and `services[].envs` schema validation and accessor extraction.
 * Scope: Unit tests of `packages/repo-spec/src/{schema,accessors}.ts`. Does not call the network or operator.
 * Invariants: Duplicate environments, empty lists, unknown names, and public-service `envs` are refused.
 * Side-effects: none
 * Links: packages/repo-spec/src/schema.ts, packages/repo-spec/src/accessors.ts, story.5176
 * @internal
 */

import {
  extractNodeDeploymentEnvs,
  extractNodeServices,
  parseRepoSpec,
} from "@cogni/repo-spec";
import {
  buildTestRepoSpec,
  buildTestRepoSpecYaml,
} from "@cogni/repo-spec/testing";
import { describe, expect, it } from "vitest";

const PUBLIC_APP = {
  name: "app",
  artifact: { name: "app" },
  port: 3200,
  visibility: "public",
  resources: { cpu_units: 1, memory_mi: 2048, storage_mi: 4096 },
} as const;

const PRIVATE_WORKER = {
  name: "worker",
  artifact: { name: "worker" },
  port: 9100,
  visibility: "private",
  resources: { cpu_units: 0.5, memory_mi: 1024, storage_mi: 2048 },
} as const;

describe("deployment.envs schema and accessors", () => {
  it("parses valid deployment.envs lists from YAML and object forms", () => {
    const single = buildTestRepoSpec({
      deployment: {
        envs: ["candidate-a"],
        services: [PUBLIC_APP],
      },
    });
    expect(extractNodeDeploymentEnvs(single)).toEqual(["candidate-a"]);

    const yamlSpec = parseRepoSpec(
      buildTestRepoSpecYaml({
        extra: `deployment:
  envs:
    - candidate-a
    - preview
    - production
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
      })
    );
    expect(extractNodeDeploymentEnvs(yamlSpec)).toEqual([
      "candidate-a",
      "preview",
      "production",
    ]);
  });

  it("returns undefined from extractNodeDeploymentEnvs when deployment or deployment.envs is omitted", () => {
    const noDeployment = buildTestRepoSpec();
    expect(extractNodeDeploymentEnvs(noDeployment)).toBeUndefined();

    const noEnvs = buildTestRepoSpec({
      deployment: {
        services: [PUBLIC_APP],
      },
    });
    expect(extractNodeDeploymentEnvs(noEnvs)).toBeUndefined();
  });

  it("refuses empty deployment.envs", () => {
    expect(() =>
      buildTestRepoSpec({
        deployment: {
          envs: [],
          services: [PUBLIC_APP],
        },
      })
    ).toThrow(/deployment envs must list at least one environment/);
  });

  it("refuses an unknown environment name in deployment.envs", () => {
    expect(() =>
      buildTestRepoSpec({
        deployment: {
          envs: ["staging"],
          services: [PUBLIC_APP],
        },
      })
    ).toThrow(/Invalid repo-spec structure/);
  });

  it("refuses duplicate environment names on deployment.envs and services[].envs", () => {
    expect(() =>
      buildTestRepoSpec({
        deployment: {
          envs: ["candidate-a", "candidate-a"],
          services: [PUBLIC_APP],
        },
      })
    ).toThrow(/Duplicate deployment environment names/);

    expect(() =>
      buildTestRepoSpec({
        deployment: {
          services: [
            PUBLIC_APP,
            { ...PRIVATE_WORKER, envs: ["preview", "preview"] },
          ],
        },
      })
    ).toThrow(/Duplicate deployment environment names/);
  });

  it("refuses envs on the public service", () => {
    expect(() =>
      buildTestRepoSpec({
        deployment: {
          envs: ["candidate-a"],
          services: [{ ...PUBLIC_APP, envs: ["candidate-a"] }],
        },
      })
    ).toThrow(/public service must deploy to every environment/);
  });

  it("forwards service.envs through extractNodeServices while omitting undefined envs", () => {
    const spec = buildTestRepoSpec({
      deployment: {
        envs: ["candidate-a", "preview"],
        services: [
          PUBLIC_APP,
          { ...PRIVATE_WORKER, envs: ["candidate-a", "preview"] },
        ],
      },
    });

    const services = extractNodeServices(spec);
    expect(services[0]).not.toHaveProperty("envs");
    expect(services[1]?.envs).toEqual(["candidate-a", "preview"]);
  });
});
