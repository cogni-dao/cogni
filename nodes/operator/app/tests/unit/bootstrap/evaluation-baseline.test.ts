// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/evaluation-baseline`
 * Purpose: Prove shared evaluation tools retain operator policy before any capability executes.
 * Scope: Published contracts + real operator runtime adapter/tool runner; capabilities are spies.
 * Invariants: HOST_POLICY_PRESERVED; AUTHZ_BEFORE_EXEC; RELEASE_OWNS_SCORE_SCHEMA.
 * Side-effects: none
 * Links: src/bootstrap/ai/evaluation-baseline.ts, hub adopt-node-package-release
 * @internal
 */
import {
  createStaticToolSource,
  createToolAllowlistPolicy,
  createToolRunner,
} from "@cogni/ai-core";
import { CORE_TOOL_BUNDLE, contractToRuntime } from "@cogni/ai-tools";
import { describe, expect, it, vi } from "vitest";
import { OPERATOR_CORE_TOOL_BUNDLE } from "@/bootstrap/ai/evaluation-baseline";

const queryId = "core__work_item_query";
const TRIAGE_TOOL_IDS = [
  "core__work_item_update",
  "core__work_item_artifact_record",
  "core__goal_progress",
  "core__metric_list",
  "core__metric_read",
  "core__metric_history",
];
const query = OPERATOR_CORE_TOOL_BUNDLE.find(
  (tool) => tool.contract.name === queryId
);
if (!query) throw new Error("Missing shared query binding");

describe("operator shared evaluation binding", () => {
  it("preserves every existing operator tool authorization requirement", () => {
    expect(OPERATOR_CORE_TOOL_BUNDLE).toHaveLength(
      CORE_TOOL_BUNDLE.length + TRIAGE_TOOL_IDS.length
    );
    for (const original of CORE_TOOL_BUNDLE) {
      const bound = OPERATOR_CORE_TOOL_BUNDLE.find(
        (tool) => tool.contract.name === original.contract.name
      );
      expect(bound?.contract.requires).toBe(original.contract.requires);
    }
    expect(query.contract.requires).toBe("node.collaborate");
  });

  it("refuses an unidentified run before executing a shared read implementation", async () => {
    const execute = vi.fn();
    const runtime = contractToRuntime(query.contract, { execute });
    const runner = createToolRunner(
      createStaticToolSource([runtime]),
      () => {},
      {
        policy: createToolAllowlistPolicy([queryId]),
        ctx: { runId: "evaluation-adoption-policy" },
        nodeId: "operator",
      }
    );
    const result = await runner.exec(queryId, {});
    expect(result).toMatchObject({ ok: false, errorCode: "authz_unavailable" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("adds the shared triage tools under the existing collaborate gate, never a new grant", () => {
    for (const id of TRIAGE_TOOL_IDS) {
      const bound = OPERATOR_CORE_TOOL_BUNDLE.find(
        (tool) => tool.contract.name === id
      );
      expect(bound?.contract.requires, id).toBe("node.collaborate");
    }
  });

  it("accepts the released six-axis score write without adding a priority", () => {
    const update = OPERATOR_CORE_TOOL_BUNDLE.find(
      (tool) => tool.contract.name === "core__work_item_update"
    );
    if (!update) throw new Error("Missing shared work item update binding");
    const scores = Object.fromEntries(
      ["goal", "time", "unblocks", "ease", "confidence", "agent"].map(
        (axis) => [axis, { v: 2 }]
      )
    );
    const parsed = update.contract.inputSchema.parse({
      id: "task.5111",
      expectedRevision: 4,
      reason: "score the six axes",
      set: { scores },
    });
    expect(parsed).toMatchObject({ expectedRevision: 4, set: { scores } });
    expect(parsed).not.toHaveProperty("set.priority");
  });
});
