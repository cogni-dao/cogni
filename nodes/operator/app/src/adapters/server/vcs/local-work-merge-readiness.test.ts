// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { createHash } from "node:crypto";
import { MergeReadinessReceiptSchema } from "@cogni/node-contracts";
import {
  ARTIFACTS_LIST_MAX,
  type HistoryEntry,
  toWorkItemId,
  type WorkItem,
  type WorkItemArtifact,
  type WorkItemArtifactStore,
  type WorkItemsContentPort,
} from "@cogni/work-items";
import { describe, expect, it, vi } from "vitest";
import {
  canonicalizeJson,
  createLocalWorkMergeReadiness,
  evaluateLocalWorkMergeReadiness,
  MAX_HISTORY_PAGES,
  resolveWorkAuthorFromHistory,
} from "./local-work-merge-readiness";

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
    specRefs: ["knowledge:merge-gate-design"],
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
      subject: "knowledge:merge-gate-design@deadbeef",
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

function makeHistoryEntry(overrides: Partial<HistoryEntry>): HistoryEntry {
  return {
    version: "1",
    commit: "abc123",
    at: "2026-12-24T00:00:00Z",
    actor: "actor:dev-1",
    reason: "ready for review",
    cites: [],
    changed: ["status"],
    diff: {},
    ...overrides,
  };
}

describe("evaluateLocalWorkMergeReadiness (node-template PR #559 parity)", () => {
  it("parses cleanly through MergeReadinessReceiptSchema and produces identical sorted-key SHA-256 digest", () => {
    const receipt = evaluateLocalWorkMergeReadiness({
      nodeId: NODE_ID,
      item: baseItem(),
      artifacts: readyArtifacts(),
      prUrl: PR_URL,
      headSha: HEAD_SHA,
      workAuthor: { actor: "actor:dev-1" },
    });
    const parsed = MergeReadinessReceiptSchema.parse(receipt);
    expect(parsed.contractVersion).toBe("work.merge-readiness.v1");
    expect(parsed.ok).toBe(true);
    expect(parsed.status).toBe("needs_merge");
    expect(parsed.workItemRevision).toBe(5);
    expect(parsed.workAuthor).toEqual({ actor: "actor:dev-1" });
    expect(parsed.artifacts.design_review?.id).toBe("d1");
    expect(parsed.artifacts.implementation_review?.id).toBe("r1");
    expect(parsed.artifacts.validation?.allRowsNa).toBe(true);
    expect(parsed.artifacts.validation?.passGrade).toBe(true);

    const { readinessDigest, ...withoutDigest } = parsed;
    const expectedDigest = createHash("sha256")
      .update(canonicalizeJson(withoutDigest))
      .digest("hex");
    expect(readinessDigest).toBe(expectedDigest);
  });

  it("matches an externally constructed node-template PR #559 wire JSON receipt", () => {
    const externalPayload = {
      contractVersion: "work.merge-readiness.v1" as const,
      ok: true,
      nodeId: "b927a9dd-6132-4fc9-a51e-e3cee2568e3c",
      workItemId: "task.0293",
      workItemRevision: 7,
      status: "needs_merge",
      prUrl: "https://github.com/cogni-dao/node-template/pull/559",
      headSha: "d18ac80b00000000000000000000000000000000",
      workAuthor: {
        actor: "actor:lane-a",
        actorKind: "ai",
        runId: "run-1",
        runKind: "codex",
      },
      evaluation: {
        scores: { goal: { v: 5 } },
        rankScore: 4.5,
        movesCount: 1,
      },
      artifacts: {
        triage: {
          id: "t-1",
          seq: 1,
          verdict: "design",
          subject: "work:task.0293",
          author: "actor:triage",
          createdAt: "2026-12-24T00:00:00Z",
        },
        design_review: {
          id: "d-1",
          seq: 2,
          verdict: "approve",
          subject: "knowledge:merge-gate@abc",
          author: "actor:rev",
          createdAt: "2026-12-24T00:01:00Z",
          inheritedFromItemId: "story.0100",
        },
      },
      missing: [] as { code: string; detail: string }[],
    };
    const digest = createHash("sha256")
      .update(canonicalizeJson(externalPayload))
      .digest("hex");
    const parsed = MergeReadinessReceiptSchema.safeParse({
      ...externalPayload,
      readinessDigest: digest,
    });
    expect(parsed.success).toBe(true);
  });

  it("enforces github/pr externalRefs for secondary PRs and omits status_not_ready for unlinked PRs", () => {
    const secondary = evaluateLocalWorkMergeReadiness({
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
    expect(secondary.ok).toBe(true);

    const wrongKind = evaluateLocalWorkMergeReadiness({
      nodeId: NODE_ID,
      item: baseItem({
        status: "needs_triage",
        pr: "https://github.com/cogni-dao/cogni/pull/3299",
        externalRefs: [{ system: "github", kind: "issue", url: PR_URL }],
      }),
      artifacts: readyArtifacts(),
      prUrl: PR_URL,
      headSha: HEAD_SHA,
    });
    expect(wrongKind.ok).toBe(false);
    expect(wrongKind.missing.map((m) => m.code)).toContain("pr_not_linked");
    expect(wrongKind.missing.map((m) => m.code)).not.toContain(
      "status_not_ready"
    );
  });

  it("checks triage subject, design_link_missing, and skips validation_predates_review on request_changes review", () => {
    const badTriage = readyArtifacts().map((a) =>
      a.kind === "triage" ? { ...a, subject: "work:task.other" } : a
    );
    const badReview = badTriage.map((a) =>
      a.kind === "implementation_review"
        ? { ...a, seq: 10, verdict: "request_changes" }
        : a
    );
    const receipt = evaluateLocalWorkMergeReadiness({
      nodeId: NODE_ID,
      item: baseItem({ specRefs: ["https://cognidao.org/knowledge/old-url"] }),
      artifacts: badReview,
      prUrl: PR_URL,
      headSha: HEAD_SHA,
    });
    const codes = receipt.missing.map((m) => m.code);
    expect(codes).toContain("triage_missing");
    expect(codes).toContain("design_link_missing");
    expect(codes).toContain("implementation_review_not_approved");
    expect(codes).not.toContain("validation_predates_review");
  });

  it("NEVER overrides direct request_changes design_review with parent approval or legacy implement triage (B4)", () => {
    const rejectedDesign = readyArtifacts().map((a) =>
      a.kind === "design_review"
        ? { ...a, verdict: "request_changes", seq: 2 }
        : a
    );
    const againstParent = evaluateLocalWorkMergeReadiness({
      nodeId: NODE_ID,
      item: baseItem({ parentId: toWorkItemId("story.5000") }),
      artifacts: rejectedDesign,
      prUrl: PR_URL,
      headSha: HEAD_SHA,
      sharedDesign: {
        specAtomExistsOnMain: true,
        parentArtifacts: [
          makeArtifact({
            id: "pd-1",
            itemId: "story.5000",
            seq: 9,
            kind: "design_review",
            verdict: "approve",
          }),
        ],
      },
    });
    expect(againstParent.ok).toBe(false);
    expect(againstParent.missing.map((m) => m.code)).toContain(
      "design_review_missing"
    );

    const againstLegacyTriage = evaluateLocalWorkMergeReadiness({
      nodeId: NODE_ID,
      item: baseItem(),
      artifacts: rejectedDesign.map((a) =>
        a.kind === "triage" ? { ...a, verdict: "implement" } : a
      ),
      prUrl: PR_URL,
      headSha: HEAD_SHA,
    });
    expect(againstLegacyTriage.ok).toBe(false);
    expect(againstLegacyTriage.missing.map((m) => m.code)).toContain(
      "design_review_missing"
    );
  });

  it("inherits parent design_review when no direct design_review exists and spec atom exists on main", () => {
    const withoutOwnDesign = readyArtifacts().filter(
      (a) => a.kind !== "design_review"
    );
    const receipt = evaluateLocalWorkMergeReadiness({
      nodeId: NODE_ID,
      item: baseItem({ parentId: toWorkItemId("story.5000") }),
      artifacts: withoutOwnDesign,
      prUrl: PR_URL,
      headSha: HEAD_SHA,
      sharedDesign: {
        specAtomExistsOnMain: true,
        parentArtifacts: [
          makeArtifact({
            id: "pd-1",
            itemId: "story.5000",
            seq: 5,
            kind: "design_review",
            verdict: "approve",
          }),
        ],
      },
    });
    expect(receipt.ok).toBe(true);
    expect(receipt.artifacts.design_review?.inheritedFromItemId).toBe(
      "story.5000"
    );
  });
});

describe("createLocalWorkMergeReadiness pagination and validation (B2/B3)", () => {
  it("returns 400 invalid_input for malformed workItemId", async () => {
    const checker = createLocalWorkMergeReadiness({
      nodeId: NODE_ID,
      getItems: () => undefined,
      getArtifacts: () => undefined,
    });
    const res = await checker.check({
      nodeId: NODE_ID,
      workItemId: "../bad/id",
      prUrl: PR_URL,
      headSha: HEAD_SHA,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe("invalid_input");
      expect(res.status).toBe(400);
    }
  });

  it("paginates backward via refs()+get() when list() hits ARTIFACTS_LIST_MAX (B2)", async () => {
    const noise = Array.from({ length: ARTIFACTS_LIST_MAX }, (_, idx) =>
      makeArtifact({
        id: `noise-${idx}`,
        seq: 100 - idx,
        kind: "validation",
        subject: `https://github.com/cogni-dao/cogni/pull/999@${HEAD_SHA}`,
        rows: [],
      })
    );
    const oldReview = makeArtifact({
      id: "r-old",
      seq: 3,
      kind: "implementation_review",
      verdict: "approve",
      subject: `${PR_URL}@${HEAD_SHA}`,
    });
    const oldVal = makeArtifact({
      id: "v-old",
      seq: 4,
      kind: "validation",
      verdict: "pass",
      subject: `${PR_URL}@${HEAD_SHA}`,
      rows: [
        {
          tweak: "check",
          human: "—",
          ai: "—",
          loki: "—",
          trace: "—",
          overall: "⚪ N/A",
        },
      ],
    });
    const triageAndDesign = readyArtifacts().filter(
      (a) => a.kind === "triage" || a.kind === "design_review"
    );
    const artifacts: WorkItemArtifactStore = {
      insert: vi.fn(),
      list: vi.fn().mockResolvedValue(noise),
      latest: vi.fn().mockResolvedValue(triageAndDesign),
      refs: vi.fn().mockResolvedValue([
        { ...oldVal, rows: undefined },
        { ...oldReview, rows: undefined },
      ]),
      get: vi
        .fn()
        .mockImplementation(async (_itemId, id) =>
          id === "r-old" ? oldReview : id === "v-old" ? oldVal : null
        ),
    };
    const items = {
      get: vi.fn().mockResolvedValue(baseItem()),
      historyPage: vi.fn().mockResolvedValue({
        entries: [
          makeHistoryEntry({
            actor: "actor:impl-author",
            diff: {
              status: {
                before: "needs_implement",
                after: "needs_implementation_review",
                truncated: false,
              },
            },
          }),
        ],
        nextCursor: null,
      }),
    } as unknown as WorkItemsContentPort;

    const checker = createLocalWorkMergeReadiness({
      nodeId: NODE_ID,
      getItems: () => items,
      getArtifacts: () => artifacts,
    });
    const res = await checker.check({
      nodeId: NODE_ID,
      workItemId: "task.9001",
      prUrl: PR_URL,
      headSha: HEAD_SHA,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.receipt.ok).toBe(true);
      expect(res.receipt.artifacts.implementation_review?.id).toBe("r-old");
      expect(res.receipt.artifacts.validation?.id).toBe("v-old");
      expect(res.receipt.workAuthor).toEqual({ actor: "actor:impl-author" });
    }
  });

  it("fails closed with artifacts_truncated when list() hits cap and refs()/get() are missing (B2)", async () => {
    const noise = Array.from({ length: ARTIFACTS_LIST_MAX }, (_, idx) =>
      makeArtifact({
        id: `noise-${idx}`,
        seq: 100 - idx,
        kind: "triage",
      })
    );
    const artifacts = {
      insert: vi.fn(),
      list: vi.fn().mockResolvedValue(noise),
    } as unknown as WorkItemArtifactStore;
    const items = {
      get: vi.fn().mockResolvedValue(baseItem()),
    } as unknown as WorkItemsContentPort;

    const checker = createLocalWorkMergeReadiness({
      nodeId: NODE_ID,
      getItems: () => items,
      getArtifacts: () => artifacts,
    });
    const res = await checker.check({
      nodeId: NODE_ID,
      workItemId: "task.9001",
      prUrl: PR_URL,
      headSha: HEAD_SHA,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errorCode).toBe("artifacts_truncated");
      expect(res.status).toBe(503);
    }
  });

  it("resolves workAuthor strictly from needs_implement -> needs_implementation_review across pages and degrades on cap (B3)", async () => {
    const historyPage = vi
      .fn()
      .mockResolvedValueOnce({
        entries: [
          makeHistoryEntry({
            actor: "actor:editor",
            diff: {
              title: { before: "a", after: "b", truncated: false },
            },
          }),
        ],
        nextCursor: "c1",
      })
      .mockResolvedValueOnce({
        entries: [
          makeHistoryEntry({
            actor: "actor:real-author",
            diff: {
              status: {
                before: "needs_implement",
                after: "needs_implementation_review",
                truncated: false,
              },
            },
          }),
        ],
        nextCursor: null,
      });

    expect(
      await resolveWorkAuthorFromHistory({ historyPage }, "task.9001")
    ).toEqual({
      workAuthor: { actor: "actor:real-author" },
      degraded: false,
    });

    const neverFound = vi.fn().mockResolvedValue({
      entries: [makeHistoryEntry({ actor: "actor:creator" })],
      nextCursor: null,
    });
    expect(
      await resolveWorkAuthorFromHistory(
        { historyPage: neverFound },
        "task.9001"
      )
    ).toEqual({
      workAuthor: null,
      degraded: false,
    });

    let call = 0;
    const capped = vi.fn().mockImplementation(async () => ({
      entries: [makeHistoryEntry({ actor: "actor:noise" })],
      nextCursor: `c-${++call}`,
    }));
    const cappedRes = await resolveWorkAuthorFromHistory(
      { historyPage: capped },
      "task.9001"
    );
    expect(capped).toHaveBeenCalledTimes(MAX_HISTORY_PAGES);
    expect(cappedRes).toEqual({ workAuthor: null, degraded: true });
  });
});
