// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/contract/app/vcs.merge`
 * Purpose: Contract tests for POST /api/v1/vcs/merge — ONE node-scoped resolution path.
 * Scope: Verifies auth (401), nodeId-required (400), RBAC (403 deny → grant happy path),
 *   VCS-not-configured (503), repo resolution via the single `resolveNodeRepo` path (in-repo operator
 *   → monorepo; remote-source → own repo) + catalog_missing hard 404 (never retargets), and merge-gate
 *   coded errors. Fake VcsCapability + FakeAuthorizationAdapter.
 * Invariants:
 *   - NODE_SCOPED: `nodeId` is REQUIRED and selects RBAC + node; the operator (in-repo) resolves to
 *     the monorepo. No `nodeId`-less / env-direct lane.
 *   - RBAC_IS_THE_GATE: `node.flight` authorizes the merge.
 *   - CONTRACTS_ARE_TRUTH: 200 response matches mergeOperation.output schema.
 * Side-effects: none
 * Links: nodes/operator/app/src/app/api/v1/vcs/merge/route.ts,
 *   packages/node-contracts/src/vcs.merge.v1.contract.ts
 * @internal
 */

import { FakeAuthorizationAdapter } from "@cogni/authorization-core";
import {
  type MergeReadinessReceipt,
  mergeOperation,
} from "@cogni/node-contracts";
import { TEST_SESSION_USER_1 } from "@tests/_fakes/ids";
import { testApiHandler } from "next-test-api-route-handler";
import { beforeEach, describe, expect, it, vi } from "vitest";

const OPERATOR_NODE_ID = "00000000-0000-4000-a000-0000000000aa";
const NODE_ID = "11111111-1111-4111-8111-111111111111";
const NODE_SLUG = "creative";

// Fake VcsCapability — only the two methods the merge route uses are exercised.
const fakeVcs = vi.hoisted(() => ({
  getCiStatus: vi.fn(),
  mergePr: vi.fn(),
  // Sentinel only — the route compares the container instance to the stub.
  approveWorkflowRuns: vi.fn(),
  listPrs: vi.fn(),
  createBranch: vi.fn(),
  dispatchCandidateFlight: vi.fn(),
}));

const mockResolveNodeRepo = vi.hoisted(() => vi.fn());
const mockClassifyEnvManagerPr = vi.hoisted(() => vi.fn());
const mockFetchFileText = vi.hoisted(() => vi.fn());
const mockWorkMergeReadinessCheck = vi.hoisted(() => vi.fn());
const mockLocalWorkMergeReadinessCheck = vi.hoisted(() => vi.fn());
const mockReceiptInsert = vi.hoisted(() => vi.fn());
const mockHasServedCandidateRelease = vi.hoisted(() => vi.fn());
// Fresh adapter per test (no reset API); holder swapped in beforeEach.
const authzHolder = vi.hoisted(
  () =>
    ({ current: null }) as {
      current: InstanceType<typeof FakeAuthorizationAdapter> | null;
    }
);

// Mutable container vcs slot so a test can swap in the stub sentinel.
const stubSentinel = vi.hoisted(() => ({ __stub: true }));
const containerVcs = vi.hoisted(() => ({ current: null as unknown }));

const dbState = vi.hoisted(() => ({
  // resolveNodeRef returns { nodeId, slug } shaped rows; the route reads node.slug.
  byId: {} as Record<string, { nodeId: string; slug: string }>,
}));

const envState = vi.hoisted(() => ({
  current: {
    GH_REVIEW_APP_ID: "1",
    GH_REVIEW_APP_PRIVATE_KEY_BASE64:
      Buffer.from("private-key").toString("base64"),
    NODE_SUBMODULE_PARENT_OWNER: "cogni-test-org",
    NODE_SUBMODULE_PARENT_REPO: "cogni-monorepo",
  } as Record<string, string | undefined>,
}));

const mockGetSessionUser = vi.hoisted(() => vi.fn());
const mockLog = vi.hoisted(() => ({
  child: vi.fn().mockReturnThis(),
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("@/bootstrap/capabilities/operator-deploy-plane", () => ({
  createOperatorDeployPlane: () => ({
    resolveNodeRepo: mockResolveNodeRepo,
    classifyEnvManagerPr: mockClassifyEnvManagerPr,
    fetchFileText: mockFetchFileText,
  }),
}));

vi.mock("@/bootstrap/capabilities/vcs", () => ({
  // The route compares `container.vcsCapability === stubVcsCapability`.
  stubVcsCapability: stubSentinel,
}));

vi.mock("@/bootstrap/container", () => ({
  getContainer: () => ({
    log: mockLog,
    clock: { now: () => new Date("2025-01-01T00:00:00Z") },
    config: { unhandledErrorPolicy: "rethrow" },
    authorization: authzHolder.current,
    vcsCapability: containerVcs.current,
    workMergeReadiness: { check: mockWorkMergeReadinessCheck },
    localWorkMergeReadiness: { check: mockLocalWorkMergeReadinessCheck },
    vcsMergeReceipts: { insert: mockReceiptInsert },
    candidateReleaseServed: {
      hasServedCandidateRelease: mockHasServedCandidateRelease,
    },
  }),
  resolveServiceDb: () => ({}),
}));

vi.mock("@/shared/config", () => ({
  getNodeId: () => OPERATOR_NODE_ID,
}));

vi.mock("@/features/nodes/node-lookup", () => ({
  resolveNodeRef: (_db: unknown, id: string) => dbState.byId[id] ?? null,
}));

vi.mock("@/bootstrap/otel", () => ({
  withRootSpan: async (
    _name: string,
    _attrs: Record<string, string>,
    handler: (ctx: {
      traceId: string;
      span: { setAttribute: () => void };
    }) => Promise<unknown>
  ) => handler({ traceId: "trace-1", span: { setAttribute: vi.fn() } }),
}));

vi.mock("@/shared/observability", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/shared/observability")>();
  return {
    ...actual,
    createRequestContext: () => ({
      log: mockLog,
      reqId: "req-1",
      routeId: "vcs.merge",
    }),
    logRequestEnd: vi.fn(),
    logRequestStart: vi.fn(),
    logRequestWarn: vi.fn(),
  };
});

vi.mock("@/shared/env", () => ({
  serverEnv: () => envState.current,
}));

vi.mock("@/app/_lib/auth/session", () => ({
  getSessionUser: () => mockGetSessionUser(),
}));

import * as appHandler from "@/app/api/v1/vcs/merge/route";

function greenCi(overrides: Record<string, unknown> = {}) {
  return {
    prNumber: 42,
    prTitle: "feat: thing",
    author: "flock-leader",
    baseBranch: "main",
    headSha: "0123456789012345678901234567890123456789",
    mergeable: true,
    reviewDecision: "APPROVED",
    labels: [],
    draft: false,
    allGreen: true,
    pending: false,
    checks: [],
    ...overrides,
  };
}

async function post(body: unknown): Promise<Response> {
  let res!: Response;
  await testApiHandler({
    appHandler,
    async test({ fetch }) {
      res = await fetch({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    },
  });
  return res;
}

describe("POST /api/v1/vcs/merge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authzHolder.current = new FakeAuthorizationAdapter();
    // Reset node lookup table (deny-by-default authz).
    for (const key of Object.keys(dbState.byId)) delete dbState.byId[key];
    dbState.byId[OPERATOR_NODE_ID] = {
      nodeId: OPERATOR_NODE_ID,
      slug: "operator",
    };
    dbState.byId.operator = { nodeId: OPERATOR_NODE_ID, slug: "operator" };
    dbState.byId[NODE_ID] = { nodeId: NODE_ID, slug: NODE_SLUG };
    dbState.byId[NODE_SLUG] = { nodeId: NODE_ID, slug: NODE_SLUG };

    envState.current = {
      GH_REVIEW_APP_ID: "1",
      GH_REVIEW_APP_PRIVATE_KEY_BASE64:
        Buffer.from("private-key").toString("base64"),
      NODE_SUBMODULE_PARENT_OWNER: "cogni-test-org",
      NODE_SUBMODULE_PARENT_REPO: "cogni-monorepo",
    };
    mockGetSessionUser.mockResolvedValue(TEST_SESSION_USER_1);
    containerVcs.current = fakeVcs;
    fakeVcs.getCiStatus.mockResolvedValue(greenCi());
    fakeVcs.mergePr.mockResolvedValue({
      merged: true,
      sha: "abc1234def",
      message: "Merged",
    });
    mockResolveNodeRepo.mockResolvedValue({
      owner: "Cogni-DAO",
      repo: NODE_SLUG,
    });
    // Default: not a signed env-membership PR (ordinary merge).
    mockClassifyEnvManagerPr.mockResolvedValue({ isEnvManagerPr: false });
    // Default: no repo-spec on main → migration default `advisory` mode.
    mockFetchFileText.mockResolvedValue(null);
    mockReceiptInsert.mockResolvedValue({
      id: "99999999-9999-4999-8999-999999999999",
    });
    mockHasServedCandidateRelease.mockResolvedValue(true);
    mockWorkMergeReadinessCheck.mockResolvedValue({
      ok: true,
      receipt: makeReceipt(),
    });
    mockLocalWorkMergeReadinessCheck.mockResolvedValue({
      ok: true,
      receipt: makeReceipt({ nodeId: OPERATOR_NODE_ID }),
    });
    // FakeAuthorizationAdapter denies by default; each test grants what it needs.
  });

  function strictRepoSpecYaml(allowOwnerWaiver = true): string {
    return [
      `node_id: "${NODE_ID}"`,
      "governance: {}",
      "merge_gate:",
      "  mode: strict",
      "  require_candidate_release: true",
      `  allow_owner_waiver: ${allowOwnerWaiver}`,
    ].join("\n");
  }

  function makeReceipt(
    overrides: Partial<MergeReadinessReceipt> = {}
  ): MergeReadinessReceipt {
    return {
      contractVersion: "work.merge-readiness.v1",
      ok: true,
      nodeId: NODE_ID,
      workItemId: "task.1001",
      workItemRevision: 3,
      status: "needs_merge",
      prUrl: `https://github.com/Cogni-DAO/${NODE_SLUG}/pull/42`,
      headSha: "0123456789012345678901234567890123456789",
      workAuthor: { actor: "actor:agent-1", actorKind: "ai" },
      evaluation: {
        scores: {
          goal: { v: 4 },
          time: { v: 3 },
          unblocks: { v: 4 },
          ease: { v: 3 },
          confidence: { v: 4 },
          agent: { v: 5 },
        },
        rankScore: 4,
        movesCount: 1,
      },
      artifacts: {
        validation: {
          id: "val-1",
          seq: 5,
          verdict: "pass",
          passGrade: true,
          allRowsNa: false,
          author: "actor:validator",
          createdAt: "2026-12-24T00:00:00Z",
        },
      },
      missing: [],
      readinessDigest: "d".repeat(64),
      ...overrides,
    };
  }

  function grantAdmin(nodeId: string): void {
    authzHolder.current?.allow({
      actorId: `user:${TEST_SESSION_USER_1.id}`,
      action: "node.administer",
      resource: `node:${nodeId}`,
      context: { tenantId: nodeId, nodeId },
    });
  }

  function grant(nodeId: string): void {
    authzHolder.current?.allow({
      actorId: `user:${TEST_SESSION_USER_1.id}`,
      action: "node.flight",
      resource: `node:${nodeId}`,
      context: { tenantId: nodeId, nodeId },
    });
  }

  function grantManageEnvs(nodeId: string): void {
    authzHolder.current?.allow({
      actorId: `user:${TEST_SESSION_USER_1.id}`,
      action: "node.manage_envs",
      resource: `node:${nodeId}`,
      context: { tenantId: nodeId, nodeId },
    });
  }

  it("returns 401 when unauthenticated", async () => {
    mockGetSessionUser.mockResolvedValue(null);
    const res = await post({ prNumber: 42 });
    expect(res.status).toBe(401);
  });

  it("returns 403 when RBAC denies node.flight (node-scoped)", async () => {
    // No grant → FakeAuthorizationAdapter denies by default.
    const res = await post({ prNumber: 42, nodeId: NODE_SLUG });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.errorCode).toBe("authz_denied");
    expect(fakeVcs.mergePr).not.toHaveBeenCalled();
  });

  it("node-scoped: resolves the node repo and merges on green", async () => {
    grant(NODE_ID);
    const res = await post({ prNumber: 42, nodeId: NODE_SLUG });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(mergeOperation.output.safeParse(body).success).toBe(true);
    expect(body.merged).toBe(true);
    expect(mockResolveNodeRepo).toHaveBeenCalledWith({
      parentOwner: "cogni-test-org",
      parentRepo: "cogni-monorepo",
      slug: NODE_SLUG,
    });
    // CI + merge targeted the node's OWN repo, not the monorepo.
    expect(fakeVcs.mergePr).toHaveBeenCalledWith({
      owner: "Cogni-DAO",
      repo: NODE_SLUG,
      prNumber: 42,
      method: "squash",
    });
  });

  it("enqueues (async) when the base branch requires a merge queue — no sha, schema-valid", async () => {
    grant(NODE_ID);
    fakeVcs.mergePr.mockResolvedValue({
      merged: false,
      enqueued: true,
      message: "Pull request added to the merge queue",
    });
    const res = await post({ prNumber: 42, nodeId: NODE_SLUG });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(mergeOperation.output.safeParse(body).success).toBe(true);
    expect(body.merged).toBe(false);
    expect(body.enqueued).toBe(true);
    expect(body.sha).toBeUndefined();
  });

  it("node-scoped: catalog_missing is a 404, NEVER a silent retarget to the monorepo", async () => {
    grant(NODE_ID);
    mockResolveNodeRepo.mockRejectedValue(
      Object.assign(new Error("not found"), { code: "catalog_missing" })
    );
    const res = await post({ prNumber: 42, nodeId: NODE_SLUG });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.errorCode).toBe("catalog_missing");
    // An explicit nodeId must resolve to ITS OWN repo — the monorepo PR #42 is never touched.
    expect(fakeVcs.mergePr).not.toHaveBeenCalled();
  });

  it("guards the GitHub read — App-not-installed → 502 app_not_installed (not an opaque 500)", async () => {
    grant(NODE_ID);
    fakeVcs.getCiStatus.mockRejectedValueOnce(
      new Error(
        "GitHub App not installed on Cogni-DAO/node-template (HTTP 404)"
      )
    );
    const res = await post({ prNumber: 42, nodeId: NODE_SLUG });
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.errorCode).toBe("app_not_installed");
    expect(fakeVcs.mergePr).not.toHaveBeenCalled();
  });

  it("no nodeId → 400 (nodeId is required; there is no nodeId-less lane)", async () => {
    grant(OPERATOR_NODE_ID);
    const res = await post({ prNumber: 42 });
    expect(res.status).toBe(400);
    expect(mockResolveNodeRepo).not.toHaveBeenCalled();
    expect(fakeVcs.mergePr).not.toHaveBeenCalled();
  });

  it("operator by nodeId (slug): resolves to the monorepo and merges", async () => {
    grant(OPERATOR_NODE_ID);
    // The operator is the IN-REPO node — resolveNodeRepo returns the parent monorepo (no
    // source_repo), so `{nodeId:operator}` is addressable like any node, via the one path.
    mockResolveNodeRepo.mockResolvedValue({
      owner: "cogni-test-org",
      repo: "cogni-monorepo",
    });
    const res = await post({ prNumber: 42, nodeId: "operator" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(mergeOperation.output.safeParse(body).success).toBe(true);
    expect(mockResolveNodeRepo).toHaveBeenCalledWith({
      parentOwner: "cogni-test-org",
      parentRepo: "cogni-monorepo",
      slug: "operator",
    });
    expect(fakeVcs.mergePr).toHaveBeenCalledWith({
      owner: "cogni-test-org",
      repo: "cogni-monorepo",
      prNumber: 42,
      method: "squash",
    });
  });

  it("operator by nodeId (UUID): resolves to the monorepo and merges", async () => {
    grant(OPERATOR_NODE_ID);
    mockResolveNodeRepo.mockResolvedValue({
      owner: "cogni-test-org",
      repo: "cogni-monorepo",
    });
    const res = await post({ prNumber: 42, nodeId: OPERATOR_NODE_ID });
    expect(res.status).toBe(200);
    expect(fakeVcs.mergePr).toHaveBeenCalledWith({
      owner: "cogni-test-org",
      repo: "cogni-monorepo",
      prNumber: 42,
      method: "squash",
    });
  });

  it("returns 404 node_not_found for an unknown node", async () => {
    const res = await post({ prNumber: 42, nodeId: "ghost" });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.errorCode).toBe("node_not_found");
  });

  it("returns 503 when VcsCapability is the stub", async () => {
    grant(NODE_ID);
    containerVcs.current = stubSentinel;
    const res = await post({ prNumber: 42, nodeId: NODE_SLUG });
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.errorCode).toBe("vcs_not_configured");
  });

  it("surfaces a merge-gate rejection (not green)", async () => {
    grant(NODE_ID);
    fakeVcs.getCiStatus.mockResolvedValue(
      greenCi({ allGreen: false, pending: true })
    );
    const res = await post({ prNumber: 42, nodeId: NODE_SLUG });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.errorCode).toBe("not_green");
    expect(fakeVcs.mergePr).not.toHaveBeenCalled();
  });

  it("classifies a GitHub merge refusal (405 → 409 merge_rejected)", async () => {
    grant(NODE_ID);
    fakeVcs.mergePr.mockResolvedValue({
      merged: false,
      status: 405,
      message: "not mergeable",
    });
    const res = await post({ prNumber: 42, nodeId: NODE_SLUG });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.errorCode).toBe("merge_rejected");
  });

  // -------------------------------------------------------------------------
  // ENV_MANAGER_SELF_MERGE: an env_manager merges its OWN signed env-membership
  // PR (in the operator monorepo) via node.manage_envs on the TARGET node —
  // WITHOUT node.flight on the operator. task.5141.
  // -------------------------------------------------------------------------

  it("env_manager merges its OWN signed env PR via node.manage_envs (no node.flight on operator)", async () => {
    // Principal holds can_manage_envs on the TARGET node, NOT can_flight on operator.
    grantManageEnvs(NODE_ID);
    // The env PR lives in the operator monorepo → nodeId:operator resolves there.
    mockResolveNodeRepo.mockResolvedValue({
      owner: "cogni-test-org",
      repo: "cogni-monorepo",
    });
    // A properly App-signed env-membership PR whose Cogni-Node trailer is the target node.
    mockClassifyEnvManagerPr.mockResolvedValue({
      isEnvManagerPr: true,
      targetNodeRef: NODE_SLUG,
    });

    const res = await post({ prNumber: 42, nodeId: "operator" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(mergeOperation.output.safeParse(body).success).toBe(true);
    expect(body.merged).toBe(true);
    // Repo resolution is UNCHANGED — still the operator monorepo.
    expect(mockResolveNodeRepo).toHaveBeenCalledWith({
      parentOwner: "cogni-test-org",
      parentRepo: "cogni-monorepo",
      slug: "operator",
    });
    expect(mockClassifyEnvManagerPr).toHaveBeenCalledWith({
      owner: "cogni-test-org",
      repo: "cogni-monorepo",
      prNumber: 42,
    });
    expect(fakeVcs.mergePr).toHaveBeenCalledWith({
      owner: "cogni-test-org",
      repo: "cogni-monorepo",
      prNumber: 42,
      method: "squash",
      bypassQueue: true,
    });
  });

  it("signed env PR prefers manage_envs bypass when the principal also has operator flight", async () => {
    grant(OPERATOR_NODE_ID);
    grantManageEnvs(NODE_ID);
    mockResolveNodeRepo.mockResolvedValue({
      owner: "cogni-test-org",
      repo: "cogni-monorepo",
    });
    mockClassifyEnvManagerPr.mockResolvedValue({
      isEnvManagerPr: true,
      targetNodeRef: NODE_SLUG,
    });

    const res = await post({ prNumber: 42, nodeId: "operator" });
    expect(res.status).toBe(200);
    expect(fakeVcs.mergePr).toHaveBeenCalledWith({
      owner: "cogni-test-org",
      repo: "cogni-monorepo",
      prNumber: 42,
      method: "squash",
      bypassQueue: true,
    });
  });

  it("signed env PR needs target manage_envs to bypass even with operator flight", async () => {
    grant(OPERATOR_NODE_ID);
    mockResolveNodeRepo.mockResolvedValue({
      owner: "cogni-test-org",
      repo: "cogni-monorepo",
    });
    mockClassifyEnvManagerPr.mockResolvedValue({
      isEnvManagerPr: true,
      targetNodeRef: NODE_SLUG,
    });

    const res = await post({ prNumber: 42, nodeId: "operator" });
    expect(res.status).toBe(200);
    expect(fakeVcs.mergePr).toHaveBeenCalledWith({
      owner: "cogni-test-org",
      repo: "cogni-monorepo",
      prNumber: 42,
      method: "squash",
    });
  });

  it("env_manager CANNOT merge a NORMAL (non-env-manager) operator PR — still needs node.flight", async () => {
    grantManageEnvs(NODE_ID);
    mockResolveNodeRepo.mockResolvedValue({
      owner: "cogni-test-org",
      repo: "cogni-monorepo",
    });
    // Ordinary PR → classifier says not an env-manager PR.
    mockClassifyEnvManagerPr.mockResolvedValue({ isEnvManagerPr: false });

    const res = await post({ prNumber: 42, nodeId: "operator" });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.errorCode).toBe("authz_denied");
    expect(fakeVcs.mergePr).not.toHaveBeenCalled();
  });

  it("right branch but UNSIGNED/human commit → NOT env-manager → falls back to node.flight (denied)", async () => {
    grantManageEnvs(NODE_ID);
    mockResolveNodeRepo.mockResolvedValue({
      owner: "cogni-test-org",
      repo: "cogni-monorepo",
    });
    // The classifier fails the App-signature gate for an unsigned/human commit → not env-manager.
    mockClassifyEnvManagerPr.mockResolvedValue({ isEnvManagerPr: false });

    const res = await post({ prNumber: 42, nodeId: "operator" });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.errorCode).toBe("authz_denied");
    expect(fakeVcs.mergePr).not.toHaveBeenCalled();
  });

  it("env-manager classify FAILURE fails CLOSED to the node.flight denial (403)", async () => {
    grantManageEnvs(NODE_ID);
    mockResolveNodeRepo.mockResolvedValue({
      owner: "cogni-test-org",
      repo: "cogni-monorepo",
    });
    mockClassifyEnvManagerPr.mockRejectedValue(new Error("GitHub 500"));

    const res = await post({ prNumber: 42, nodeId: "operator" });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.errorCode).toBe("authz_denied");
    expect(fakeVcs.mergePr).not.toHaveBeenCalled();
  });

  it("env-manager PR but principal lacks manage_envs on the target → 403 (denied)", async () => {
    // No grant at all.
    mockResolveNodeRepo.mockResolvedValue({
      owner: "cogni-test-org",
      repo: "cogni-monorepo",
    });
    mockClassifyEnvManagerPr.mockResolvedValue({
      isEnvManagerPr: true,
      targetNodeRef: NODE_SLUG,
    });

    const res = await post({ prNumber: 42, nodeId: "operator" });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.errorCode).toBe("authz_denied");
    expect(fakeVcs.mergePr).not.toHaveBeenCalled();
  });

  it("developer/can_flight path is UNCHANGED — classify is never consulted", async () => {
    grant(NODE_ID);
    const res = await post({ prNumber: 42, nodeId: NODE_SLUG });
    expect(res.status).toBe(200);
    // Flight holders never trigger the env-manager classification GitHub reads.
    expect(mockClassifyEnvManagerPr).not.toHaveBeenCalled();
    expect(fakeVcs.mergePr).toHaveBeenCalledWith({
      owner: "Cogni-DAO",
      repo: NODE_SLUG,
      prNumber: 42,
      method: "squash",
    });
  });

  // -------------------------------------------------------------------------
  // Work-item & artifact merge gate
  // -------------------------------------------------------------------------

  it("strict mode rejects missing workItemId with 422 work_item_required", async () => {
    grant(NODE_ID);
    mockFetchFileText.mockResolvedValue(strictRepoSpecYaml());
    const res = await post({ prNumber: 42, nodeId: NODE_SLUG });
    expect(res.status).toBe(422);
    expect((await res.json()).errorCode).toBe("work_item_required");
    expect(fakeVcs.mergePr).not.toHaveBeenCalled();
  });

  it("strict mode rejects unmet receipt (e.g. needs_design_review) with missing details", async () => {
    grant(NODE_ID);
    mockFetchFileText.mockResolvedValue(strictRepoSpecYaml());
    mockWorkMergeReadinessCheck.mockResolvedValue({
      ok: true,
      receipt: makeReceipt({
        ok: false,
        status: "needs_design_review",
        missing: [
          {
            code: "status_not_ready",
            detail: "primary PR requires status needs_merge",
          },
        ],
      }),
    });
    const res = await post({
      prNumber: 42,
      nodeId: NODE_SLUG,
      workItemId: "task.1001",
    });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.errorCode).toBe("work_gate_unmet");
    expect(body.workItemId).toBe("task.1001");
    expect(body.missing).toEqual([
      {
        code: "status_not_ready",
        detail: "primary PR requires status needs_merge",
      },
    ]);
    expect(fakeVcs.mergePr).not.toHaveBeenCalled();
  });

  it("strict mode rejects receipt headSha mismatch with 422", async () => {
    grant(NODE_ID);
    mockFetchFileText.mockResolvedValue(strictRepoSpecYaml());
    mockWorkMergeReadinessCheck.mockResolvedValue({
      ok: true,
      receipt: makeReceipt({ headSha: "f".repeat(40) }),
    });
    const res = await post({
      prNumber: 42,
      nodeId: NODE_SLUG,
      workItemId: "task.1001",
    });
    expect(res.status).toBe(422);
    expect((await res.json()).errorCode).toBe("work_gate_receipt_mismatch");
    expect(fakeVcs.mergePr).not.toHaveBeenCalled();
  });

  it("strict mode skips candidate-a release check when validation.allRowsNa is true", async () => {
    grant(NODE_ID);
    mockFetchFileText.mockResolvedValue(strictRepoSpecYaml());
    mockHasServedCandidateRelease.mockResolvedValue(false);
    mockWorkMergeReadinessCheck.mockResolvedValue({
      ok: true,
      receipt: makeReceipt({
        artifacts: {
          validation: {
            id: "val-na",
            seq: 5,
            verdict: "pass",
            passGrade: true,
            allRowsNa: true,
            author: "actor:validator",
            createdAt: "2026-12-24T00:00:00Z",
          },
        },
      }),
    });
    const res = await post({
      prNumber: 42,
      nodeId: NODE_SLUG,
      workItemId: "task.1001",
    });
    expect(res.status).toBe(200);
    expect(mockHasServedCandidateRelease).not.toHaveBeenCalled();
    expect(mockReceiptInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        candidateReleaseChecked: "skipped_all_na",
        mergeActorPrincipalId: TEST_SESSION_USER_1.id,
      })
    );
  });

  it("strict mode rejects runtime PR without served candidate-a release", async () => {
    grant(NODE_ID);
    mockFetchFileText.mockResolvedValue(strictRepoSpecYaml());
    mockHasServedCandidateRelease.mockResolvedValue(false);
    const res = await post({
      prNumber: 42,
      nodeId: NODE_SLUG,
      workItemId: "task.1001",
    });
    expect(res.status).toBe(422);
    expect((await res.json()).errorCode).toBe("candidate_release_missing");
    expect(fakeVcs.mergePr).not.toHaveBeenCalled();
  });

  it("strict mode merges runtime PR with served candidate-a release and persists receipt", async () => {
    grant(NODE_ID);
    mockFetchFileText.mockResolvedValue(strictRepoSpecYaml());
    mockHasServedCandidateRelease.mockResolvedValue(true);
    const res = await post({
      prNumber: 42,
      nodeId: NODE_SLUG,
      workItemId: "task.1001",
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(mergeOperation.output.safeParse(body).success).toBe(true);
    expect(body.policyMode).toBe("strict");
    expect(body.gateOutcome).toBe("passed");
    expect(body.receiptId).toBe("99999999-9999-4999-8999-999999999999");
    expect(mockReceiptInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: NODE_ID,
        mergeActorPrincipalId: TEST_SESSION_USER_1.id,
        policyMode: "strict",
        gateOutcome: "passed",
        candidateReleaseChecked: "served",
        workItemIds: ["task.1001"],
        workAuthors: [
          {
            workItemId: "task.1001",
            workAuthor: { actor: "actor:agent-1", actorKind: "ai" },
          },
        ],
        readinessDigests: ["d".repeat(64)],
        waived: false,
      })
    );
  });

  it("strict mode maps not_authorized readiness result to 422 merge_gate_not_authorized", async () => {
    grant(NODE_ID);
    mockFetchFileText.mockResolvedValue(strictRepoSpecYaml());
    mockWorkMergeReadinessCheck.mockResolvedValue({
      ok: false,
      reason: "not_authorized",
      status: 403,
      message: "enroll merge-gate first",
    });
    const res = await post({
      prNumber: 42,
      nodeId: NODE_SLUG,
      workItemId: "task.1001",
    });
    expect(res.status).toBe(422);
    expect((await res.json()).errorCode).toBe("merge_gate_not_authorized");
    expect(fakeVcs.mergePr).not.toHaveBeenCalled();
  });

  it("env_manager PR is exempt from strict work gate and records exempt receipt", async () => {
    grantManageEnvs(NODE_ID);
    mockFetchFileText.mockResolvedValue(strictRepoSpecYaml());
    mockResolveNodeRepo.mockResolvedValue({
      owner: "cogni-test-org",
      repo: "cogni-monorepo",
    });
    mockClassifyEnvManagerPr.mockResolvedValue({
      isEnvManagerPr: true,
      targetNodeRef: NODE_SLUG,
    });
    const res = await post({ prNumber: 42, nodeId: "operator" });
    expect(res.status).toBe(200);
    expect(mockFetchFileText).not.toHaveBeenCalled();
    expect(mockReceiptInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        authzPath: "env_manager",
        gateOutcome: "exempt_env_manager",
        mergeActorPrincipalId: TEST_SESSION_USER_1.id,
      })
    );
  });

  it("rejects non-owner waiver with 403 waiver_requires_owner", async () => {
    grant(NODE_ID);
    mockFetchFileText.mockResolvedValue(strictRepoSpecYaml(true));
    const res = await post({
      prNumber: 42,
      nodeId: NODE_SLUG,
      waiver: { reason: "Emergency hotfix restoring prod availability" },
    });
    expect(res.status).toBe(403);
    expect((await res.json()).errorCode).toBe("waiver_requires_owner");
    expect(fakeVcs.mergePr).not.toHaveBeenCalled();
  });

  it("allows owner waiver with node.administer and persists waived receipt", async () => {
    grant(NODE_ID);
    grantAdmin(NODE_ID);
    mockFetchFileText.mockResolvedValue(strictRepoSpecYaml(true));
    const res = await post({
      prNumber: 42,
      nodeId: NODE_SLUG,
      waiver: { reason: "Emergency hotfix restoring prod availability" },
    });
    expect(res.status).toBe(200);
    expect(mockReceiptInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        waived: true,
        waiverReason: "Emergency hotfix restoring prod availability",
        gateOutcome: "waived_by_owner",
        mergeActorPrincipalId: TEST_SESSION_USER_1.id,
      })
    );
  });

  it("advisory mode (omitted merge_gate) warns and allows merge without workItemId", async () => {
    grant(NODE_ID);
    mockFetchFileText.mockResolvedValue(null);
    const res = await post({ prNumber: 42, nodeId: NODE_SLUG });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.policyMode).toBe("advisory");
    expect(body.gateOutcome).toBe("advisory_missing_work_item");
    expect(mockLog.info).toHaveBeenCalled();
    expect(mockLog.warn).toHaveBeenCalled();
  });
});
