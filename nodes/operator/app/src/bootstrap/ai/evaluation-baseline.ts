// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/ai/evaluation-baseline`
 * Purpose: Bind published mission-loop contracts while preserving operator authorization metadata.
 * Scope: Node-owned composition only; no copied tool implementations or graph prompts.
 * Invariants:
 *   - HOST_POLICY_PRESERVED: every replaced contract keeps its existing operator requires gate.
 *   - RELEASE_OWNS_BEHAVIOR: the baseline tool schemas come from the immutable tools release.
 *   - OTHER_TOOLS_UNCHANGED: product/VCS tools retain their existing bindings and runtime policy.
 * Side-effects: none
 * Links: hub adopt-node-package-release, story.5111
 * @internal
 */

import {
  type CatalogBoundTool,
  CORE_TOOL_BUNDLE,
} from "@cogni/operator-ai-tools";
import { CORE_TOOL_BUNDLE as SHARED_TOOL_BUNDLE } from "@cogni/shared-ai-tools";

const baselineIds = new Set([
  "core__goal_list",
  "core__work_item_query",
  "core__work_item_read",
  "core__work_item_update",
  "core__knowledge_search",
  "core__edo_decide",
  "core__edo_hypothesize",
  "core__edo_record_outcome",
  "core__get_current_time",
]);
const sharedById = new Map(
  SHARED_TOOL_BUNDLE.map((tool) => [tool.contract.name, tool])
);

export const OPERATOR_CORE_TOOL_BUNDLE: readonly CatalogBoundTool[] =
  CORE_TOOL_BUNDLE.map((local) => {
    if (!baselineIds.has(local.contract.name)) return local;
    const shared = sharedById.get(local.contract.name);
    if (!shared)
      throw new Error(`Missing shared evaluation tool: ${local.contract.name}`);
    if (
      local.contract.requires === undefined &&
      local.contract.name !== "core__edo_hypothesize" &&
      local.contract.name !== "core__edo_record_outcome"
    ) {
      throw new Error(
        `Missing operator policy for shared evaluation tool: ${local.contract.name}`
      );
    }
    // Host policy coverage is the bundle entry itself, including an undeclared legacy policy.
    // Shared scope declarations stay in the released bundle passed to the provider.
    const { requires: _sharedRequirement, ...contract } = shared.contract;
    const requires =
      local.contract.name === "core__work_item_update"
        ? "node.collaborate"
        : local.contract.requires;
    return {
      ...shared,
      contract: {
        ...contract,
        ...(requires !== undefined ? { requires } : {}),
      },
    };
  });
