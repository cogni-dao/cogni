// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/node-deploy/deployment-envs`
 * Purpose: Enforce per-node `deployment.envs` declarations against operator catalog admission before recording a release.
 * Scope: Pure policy checks over `repoSpecText` and `catalogRow`. Does not touch the filesystem, GitHub, or database.
 * Invariants:
 *   - REPO_SPEC_AUTHORITY: uses `@cogni/repo-spec` (`parseRepoSpec` and `extractNodeDeploymentEnvs`).
 *   - FAIL_CLOSED_WHEN_DECLARED: declared `deployment.envs` requires membership in both `deployment.envs` and catalog admission.
 *   - BACKWARD_COMPAT_UNDECLARED: omitted `deployment.envs` defers only to an explicit `catalogRow.envs` list.
 * Side-effects: none
 * Links: packages/repo-spec/src/schema.ts, app/_facades/deploy/record-node-release.server.ts, story.5176
 * @internal
 */

import {
  type DeploymentEnvName,
  extractNodeDeploymentEnvs,
  parseRepoSpec,
} from "@cogni/repo-spec";

export type DeploymentEnvRefusal =
  | {
      readonly status: 422;
      readonly body: {
        readonly error: "env_not_declared";
        readonly env: DeploymentEnvName;
        readonly declared: readonly DeploymentEnvName[];
        readonly message: string;
      };
    }
  | {
      readonly status: 409;
      readonly body: {
        readonly error: "env_not_admitted";
        readonly env: DeploymentEnvName;
        readonly message: string;
      };
    };

function isPlainObject(
  value: unknown
): value is Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Extract `deployment.envs` from raw `.cogni/repo-spec.yaml` text.
 * Returns `undefined` when text is empty, non-YAML, fails schema validation, or omits `deployment.envs`.
 */
export function extractDeclaredDeploymentEnvs(
  repoSpecText: string | null | undefined
): readonly DeploymentEnvName[] | undefined {
  if (!repoSpecText || repoSpecText.trim().length === 0) {
    return undefined;
  }
  try {
    return extractNodeDeploymentEnvs(parseRepoSpec(repoSpecText));
  } catch {
    return undefined;
  }
}

/**
 * Check whether an operator catalog row admits `env` on the `node-deploy` verb.
 */
export function catalogAdmitsEnv(
  catalogRow: unknown,
  env: DeploymentEnvName
): boolean {
  if (!isPlainObject(catalogRow)) {
    return false;
  }
  const computeApi = catalogRow.compute_api;
  if (!isPlainObject(computeApi) || computeApi[env] !== "node-deploy") {
    return false;
  }
  if (
    catalogRow.envs !== undefined &&
    (!Array.isArray(catalogRow.envs) || !catalogRow.envs.includes(env))
  ) {
    return false;
  }
  return true;
}

function notAdmittedRefusal(env: DeploymentEnvName): DeploymentEnvRefusal {
  return {
    status: 409,
    body: {
      error: "env_not_admitted",
      env,
      message: `environment "${env}" is not admitted for this node by the operator catalog`,
    },
  };
}

/**
 * Resolve whether releasing a workload to `env` must be refused based on `deployment.envs`
 * in the node's repo-spec and its operator catalog row.
 */
export function resolveDeploymentEnvRefusal(input: {
  readonly repoSpecText: string | null | undefined;
  readonly catalogRow: unknown;
  readonly env: DeploymentEnvName;
  readonly isOperatorCanary: boolean;
}): DeploymentEnvRefusal | undefined {
  if (input.isOperatorCanary) {
    return undefined;
  }

  const declared = extractDeclaredDeploymentEnvs(input.repoSpecText);
  if (declared !== undefined) {
    if (!declared.includes(input.env)) {
      return {
        status: 422,
        body: {
          error: "env_not_declared",
          env: input.env,
          declared,
          message: `environment "${input.env}" is not declared in deployment.envs (${declared.join(", ")})`,
        },
      };
    }
    if (!catalogAdmitsEnv(input.catalogRow, input.env)) {
      return notAdmittedRefusal(input.env);
    }
    return undefined;
  }

  if (
    isPlainObject(input.catalogRow) &&
    input.catalogRow.envs !== undefined &&
    (!Array.isArray(input.catalogRow.envs) ||
      !input.catalogRow.envs.includes(input.env))
  ) {
    return notAdmittedRefusal(input.env);
  }
  return undefined;
}
