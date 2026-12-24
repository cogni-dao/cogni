// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import {
  toWorkItemId,
  type WorkItem,
  type WorkItemArtifact,
} from "@cogni/work-items";
import { describe, expect, it } from "vitest";
import { evaluateLocalWorkMergeReadiness } from "./local-work-merge-readiness";

const NODE_ID = "4ff8eac1-4eba-4ed0-931b-b1fe4f64713d";
const PR_URL = "https://github.com/cogni-dao/cogni/pull/3300";
const HEAD_SHA = "a".repeat(40);

function baseItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id: toWorkItemId("task.9001"),
    type: "task",
    title: "Implement merge gate",
    status: "needs_merge",
    priority: 1,
    rank: 10,
    actor: "ai",
    node: "operator",
    assignees: [],
    externalRefs: [],
    labels: ["goal:goal-prod-deploys-land"],
    specRefs: [],
    scores: {
      goal: { v: 4 },
      time: { v: 3 },
      unblocks: { v: 4 },
      ease: { v: 3 },
      confidence: { v: 4 },
      agent: { v: 5 },
    },
    moves: [
      {
        metric: "deploy-first-try-7d",
        direction: "up",
        baseline: {
          value: 0.7,
          at: "2026-12-01T00:00:00Z",
          observationId: "obs-1",
        },
      },
    ],
    pr: PR_URL,
    revision: 5,
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-24T00:00:00Z",
    ...overrides,
  } as WorkItem;
}

function makeArtifact(overrides: Partial<WorkItemArtifact>): WorkItemArtifact {
  return {
    id: "art-1",
    itemId: "task.9001",
    seq: 1,
    itemRevision: 1,
    kind: "triage",
    subject: "work:task.9001",
    verdict: "design",
    author: "actor:triager",
    createdAt: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

function readyArtifacts(): WorkItemArtifact[] {
  return [
    makeArtifact({ id: "t1", seq: 1, kind: "triage", verdict: "design" }),
    makeArtifact({
      id: "d1",
      seq: 2,
      kind: "design_review",
      verdict: "approve",
      subject: "knowledge:merge-gate@deadbeef",
    }),
    makeArtifact({
      id: "r1",
      seq: 3,
      kind: "implementation_review",
      verdict: "approve",
      subject: `${PR_URL}@${HEAD_SHA}`,
    }),
    makeArtifact({
      id: "v1",
      seq: 4,
      kind: "validation",
      verdict: "pass",
      subject: `${PR_URL}@${HEAD_SHA}`,
      rows: [
        {
          tweak: "Docs-only check",
          human: "—",
          ai: "—",
          loki: "—",
          trace: "—",
          overall: "⚪ N/A",
        },
      ],
    }),
  ];
}

describe("evaluateLocalWorkMergeReadiness", () => {
  it("passes a ready primary PR with deterministic digest and allRowsNa", () => {
    const r1 = evaluateLocalWorkMergeReadiness({
      nodeId: NODE_ID,
      item: baseItem(),
      artifacts: readyArtifacts(),
      prUrl: PR_URL,
      headSha: HEAD_SHA,
      evaluatedAt: "2026-12-24T01:00:00Z",
    });
    const r2 = evaluateLocalWorkMergeReadiness({
      nodeId: NODE_ID,
      item: baseItem(),
      artifacts: readyArtifacts(),
      prUrl: PR_URL,
      headSha: HEAD_SHA,
      evaluatedAt: "2026-12-24T02:00:00Z",
    });
    expect(r1.ok).toBe(true);
    expect(r1.prRole).toBe("primary");
    expect(r1.artifacts.validation?.allRowsNa).toBe(true);
    expect(r1.readinessDigest).toBe(r2.readinessDigest);
  });

  it("allows secondary PR in externalRefs when status is needs_implement+", () => {
    const receipt = evaluateLocalWorkMergeReadiness({
      nodeId: NODE_ID,
      item: baseItem({
        status: "needs_implement",
        pr: "https://github.com/cogni-dao/cogni/pull/3299",
        externalRefs: [{ system: "github", kind: "pr", url: PR_URL }],
      }),
      artifacts: readyArtifacts(),
      prUrl: PR_URL,
      headSha: HEAD_SHA,
    });
    expect(receipt.ok).toBe(true);
    expect(receipt.prRole).toBe("secondary");
  });

  it("accepts parent shared-design approval with merged specRef or legacy implement triage", () => {
    const withoutOwnDesign = readyArtifacts().filter(
      (a) => a.kind !== "design_review"
    );
    const parentOk = evaluateLocalWorkMergeReadiness({
      nodeId: NODE_ID,
      item: baseItem({
        parentId: toWorkItemId("story.5000"),
        specRefs: ["https://cognidao.org/knowledge/merge-gate-design"],
      }),
      artifacts: withoutOwnDesign,
      prUrl: PR_URL,
      headSha: HEAD_SHA,
      parentDesignApproved: true,
      mergedSpecRefFound: true,
    });
    expect(parentOk.ok).toBe(true);

    const legacyOk = evaluateLocalWorkMergeReadiness({
      nodeId: NODE_ID,
      item: baseItem(),
      artifacts: [
        makeArtifact({
          id: "t1",
          seq: 1,
          kind: "triage",
          verdict: "implement",
        }),
        ...withoutOwnDesign.filter((a) => a.kind !== "triage"),
      ],
      prUrl: PR_URL,
      headSha: HEAD_SHA,
    });
    expect(legacyOk.ok).toBe(true);
  });

  it("fails on SHA mismatch and validation.seq <= review.seq", () => {
    const artifacts = readyArtifacts().map((a) =>
      a.kind === "validation"
        ? { ...a, seq: 2, subject: `${PR_URL}@${"b".repeat(40)}` }
        : a
    );
    const receipt = evaluateLocalWorkMergeReadiness({
      nodeId: NODE_ID,
      item: baseItem(),
      artifacts,
      prUrl: PR_URL,
      headSha: HEAD_SHA,
    });
    expect(receipt.ok).toBe(false);
    const codes = receipt.missing.map((m) => m.code);
    expect(codes).toContain("validation_sha_mismatch");
    expect(codes).toContain("validation_precedes_review");
  });
});
