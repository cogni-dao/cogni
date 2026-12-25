// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/train-0-37-module-load`
 * Purpose: Load every module that reads a shared train export at import time, so a lookup of a removed export or a
 *   missing operator policy fails in CI instead of at boot (a prior train adoption failed boot on candidate).
 * Scope: The real evaluation baseline, the real operator tool bundle and `@cogni/operator-graphs` (which loads the
 *   shared langgraph-graphs release and its work-prioritizer guard). No fakes, no I/O.
 * Invariants:
 *   - NO_TRANSITION_TOOL: no bundle entry and no graph selects core__work_item_transition.
 *   - WRITE_TOOLS_CARRY_POLICY: core__work_item_update and core__work_item_artifact_record are in the bundle with node.collaborate.
 *   - GRAPH_TOOLS_ARE_BOUND: every work-item tool a graph selects is in the operator bundle.
 * Side-effects: none
 * Links: src/bootstrap/ai/evaluation-baseline.ts, hub adopt-node-package-release
 * @internal
 */

import { VCS_TOOL_BUNDLE } from "@cogni/ai-tools";
import { LANGGRAPH_CATALOG } from "@cogni/operator-graphs";
import { describe, expect, it } from "vitest";
import {
  OPERATOR_CORE_TOOL_BUNDLE,
  OPERATOR_WORK_ITEM_WRITE_REQUIRES,
  SHARED_WORK_ITEM_WRITE_IDS,
} from "@/bootstrap/ai/evaluation-baseline";

const bundle = [...OPERATOR_CORE_TOOL_BUNDLE, ...VCS_TOOL_BUNDLE];
const bundleIds = new Set(bundle.map((tool) => tool.contract.name));

describe("operator tool bundle and graphs load on train 0.37.0", () => {
  it("loads the baseline, the bundle and the operator graph catalog, with the work-prioritizer entry", () => {
    expect(OPERATOR_CORE_TOOL_BUNDLE.length).toBeGreaterThan(0);
    expect(LANGGRAPH_CATALOG["work-prioritizer"]).toBeDefined();
  });

  it("carries the two shared work-item write tools with the node.collaborate policy", () => {
    expect(OPERATOR_WORK_ITEM_WRITE_REQUIRES).toBe("node.collaborate");
    for (const id of SHARED_WORK_ITEM_WRITE_IDS) {
      const tool = bundle.find((entry) => entry.contract.name === id);
      expect(tool, id).toBeDefined();
      expect(tool?.contract.requires, id).toBe("node.collaborate");
    }
  });

  it("has no transition tool in the bundle or in any graph", () => {
    expect(bundleIds.has("core__work_item_transition")).toBe(false);
    for (const [graphId, entry] of Object.entries(LANGGRAPH_CATALOG)) {
      expect(entry.toolIds ?? [], graphId).not.toContain(
        "core__work_item_transition"
      );
    }
  });

  it("binds every work-item tool a graph selects", () => {
    const selected = new Set(
      Object.values(LANGGRAPH_CATALOG)
        .flatMap((entry) => [...(entry.toolIds ?? [])])
        .filter((id) => id.startsWith("core__work_item_"))
    );
    expect(selected.has("core__work_item_update")).toBe(true);
    for (const id of selected) expect(bundleIds.has(id), id).toBe(true);
  });
});
