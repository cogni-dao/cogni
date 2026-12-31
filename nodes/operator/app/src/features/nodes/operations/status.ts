// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Pure, conservative rollup from observed deployment evidence to a user-facing node status. */

import type { NodeDeployState } from "@cogni/ai-tools";
import type { NodeStatus } from "@/shared/db/nodes";

export type NodeOperationsStatus =
  | "healthy"
  | "deploying"
  | "needs_attention"
  | "not_deployed"
  | "setting_up";

/** A public probe cannot see desired source, but it can prove a concrete running build. */
export function isObservedEnvironmentHealthy(
  environment: Pick<NodeDeployState, "health" | "sourceSha" | "buildSha">
): boolean {
  return (
    environment.health === "healthy" &&
    environment.buildSha !== null &&
    (environment.sourceSha === null ||
      environment.sourceSha === environment.buildSha)
  );
}

export function deriveNodeOperationsStatus(
  formationStatus: NodeStatus,
  environments: readonly (NodeDeployState & { readonly declared: boolean })[]
): NodeOperationsStatus {
  if (formationStatus === "failed") return "needs_attention";
  // SPEC_FACTS_NOT_STATUS (task.5504): only an observed lane decides health. A node whose lanes are not
  // declared yet has nothing to observe, whatever its formation status says.
  if (environments.length === 0) return "setting_up";

  const production = environments.find((item) => item.env === "production");
  if (!production?.declared) return "not_deployed";
  if (isObservedEnvironmentHealthy(production)) {
    return "healthy";
  }
  if (
    environments.some(
      (item) =>
        (item.declared && item.health === "provisioning") ||
        (item.declared &&
          item.replicas.desired > 0 &&
          item.replicas.ready < item.replicas.desired)
    )
  ) {
    return "deploying";
  }
  return "needs_attention";
}
