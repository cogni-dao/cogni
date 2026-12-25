// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/vcs/merge`
 * Purpose: Agent-initiated, operator-executed merge of a green PR into `main`,
 *   enforcing CI/state gates, `repo-spec.yaml` `merge_gate` policy (read from `main`),
 *   work-item & artifact readiness receipts, sovereign-node `candidate-a` release proof,
 *   optional owner-only waivers (`node.administer`), and append-only `vcs_merge_receipts`.
 * Scope: Auth → RBAC → repo resolution → CI/state gate → work-item/artifact gate →
 *   merge → append-only receipt persistence.
 * Invariants:
 *   - AUTH_REQUIRED: Bearer token (machine agents) or SIWE session.
 *   - NODE_SCOPED: `nodeId` (id-or-slug) is REQUIRED — every merge is addressed by node.
 *   - ENV_MANAGER_SELF_MERGE: signed `cogni.env-manager.v1` PRs authorized by
 *     `node.manage_envs` bypass the merge queue AND are exempt from the work-item gate.
 *   - POLICY_FROM_MAIN: `merge_gate` policy is read from `main`, never from the PR head.
 *   - ZERO_SHARED_SECRET: sovereign node readiness calls use EdDSA service assertions.
 *   - NEVER_LIE_ABOUT_MERGE: if persisting the receipt fails after GitHub already merged,
 *     emit `VCS_MERGE_RECEIPT_PERSIST_FAILED` loudly and still return 200.
 *   - CONTRACTS_ARE_TRUTH: input/output parsed through `mergeOperation`.
 * Side-effects: IO (DB read/write, GitHub REST API, optional signed HTTPS read to node)
 * Links: packages/node-contracts/src/vcs.merge.v1.contract.ts,
 *   nodes/operator/app/src/features/vcs/merge-gate.ts,
 *   nodes/operator/app/src/app/_lib/node-rbac.ts
 * @public
 */

import {
  type MergeReadinessReceipt,
  type MergeReadinessWorkAuthor,
  mergeOperation,
} from "@cogni/node-contracts";
import { extractMergeGatePolicy, parseRepoSpec } from "@cogni/repo-spec";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { resolveNodeAndAuthorize } from "@/app/_lib/node-rbac";
import { createOperatorDeployPlane } from "@/bootstrap/capabilities/operator-deploy-plane";
import { stubVcsCapability } from "@/bootstrap/capabilities/vcs";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { classifyGithubOpError } from "@/features/vcs/github-op-error";
import {
  type CandidateReleaseCheckStatus,
  classifyMergeFailure,
  evaluateCandidateReleaseGate,
  evaluateMergeGate,
  evaluateWorkGateReceipt,
  normalizeWorkItemIds,
} from "@/features/vcs/merge-gate";
import { getNodeId } from "@/shared/config";
import { serverEnv } from "@/shared/env";
import { EVENT_NAMES, logEvent } from "@/shared/observability";

export const runtime = "nodejs";

export const POST = wrapRouteHandlerWithLogging(
  { routeId: "vcs.merge", auth: { mode: "required", getSessionUser } },
  async (ctx, request, sessionUser) => {
    const startedAt = performance.now();
    const durationMs = () => Math.round(performance.now() - startedAt);

    const fail = (
      status: number,
      errorCode: string,
      error: string,
      extra: Record<string, unknown> = {},
      bodyExtra: Record<string, unknown> = {}
    ): NextResponse => {
      const level = status >= 500 ? "error" : "warn";
      ctx.log[level](
        {
          event: EVENT_NAMES.VCS_MERGE_REQUEST_COMPLETE,
          reqId: ctx.reqId,
          routeId: ctx.routeId,
          outcome: "error",
          status,
          errorCode,
          durationMs: durationMs(),
          ...extra,
        },
        EVENT_NAMES.VCS_MERGE_REQUEST_COMPLETE
      );
      return NextResponse.json({ error, errorCode, ...bodyExtra }, { status });
    };

    // 1. Validate input. owner/repo are NOT accepted from the agent.
    const parsed = mergeOperation.input.safeParse(await request.json());
    if (!parsed.success) {
      return fail(400, "validation_error", "Invalid request");
    }
    const { prNumber, method, nodeId, waiver } = parsed.data;
    const requestedWorkItemIds = normalizeWorkItemIds({
      workItemId: parsed.data.workItemId,
      workItemIds: parsed.data.workItemIds,
    });

    const mapRbacError = (errorCode: string): string =>
      errorCode === "authz_unavailable"
        ? "authorization unavailable"
        : errorCode === "node_not_found"
          ? "node not found"
          : "not authorized";

    // 2. RBAC — default gate reuses `can_flight`. Only `authz_denied` falls through
    //    to env-manager classification.
    const flightRbac = await resolveNodeAndAuthorize({
      id: nodeId,
      userId: sessionUser.id,
      action: "node.flight",
    });
    if (!flightRbac.ok && flightRbac.errorCode !== "authz_denied") {
      return fail(
        flightRbac.status,
        flightRbac.errorCode,
        mapRbacError(flightRbac.errorCode),
        { prNumber }
      );
    }
    const slug = flightRbac.ok ? flightRbac.node.slug : (flightRbac.slug ?? "");
    const resolvedNodeId = flightRbac.ok
      ? flightRbac.node.nodeId
      : (flightRbac.nodeId ?? "");

    // 3. Merge target (operator-resolved, anti-spoof).
    const env = serverEnv();
    const parentOwner = env.NODE_SUBMODULE_PARENT_OWNER;
    const parentRepo = env.NODE_SUBMODULE_PARENT_REPO;
    if (!parentOwner || !parentRepo) {
      return fail(
        503,
        "merge_target_not_configured",
        "merge target repo not configured",
        { prNumber }
      );
    }
    const deployPlane = createOperatorDeployPlane(env);
    let owner: string;
    let repo: string;
    try {
      const nodeRepo = await deployPlane.resolveNodeRepo({
        parentOwner,
        parentRepo,
        slug,
      });
      owner = nodeRepo.owner;
      repo = nodeRepo.repo;
    } catch (error) {
      const code = (error as { code?: string })?.code;
      return fail(
        code === "catalog_missing" ? 404 : 503,
        code === "catalog_missing" ? "catalog_missing" : "node_repo_unresolved",
        code === "catalog_missing"
          ? "node repo not resolvable from catalog"
          : "node repo could not be resolved",
        { prNumber, slug }
      );
    }

    // 3a. Authorization path (`env_manager` bypass vs ordinary `node_flight`).
    let authzPath: "env_manager" | "node_flight" | undefined;
    const targetsParentMonorepo =
      owner.toLowerCase() === parentOwner.toLowerCase() &&
      repo.toLowerCase() === parentRepo.toLowerCase();
    if (targetsParentMonorepo) {
      let classification: Awaited<
        ReturnType<typeof deployPlane.classifyEnvManagerPr>
      >;
      try {
        classification = await deployPlane.classifyEnvManagerPr({
          owner,
          repo,
          prNumber,
        });
      } catch {
        classification = { isEnvManagerPr: false };
      }
      if (classification.isEnvManagerPr && classification.targetNodeRef) {
        const envRbac = await resolveNodeAndAuthorize({
          id: classification.targetNodeRef,
          userId: sessionUser.id,
          action: "node.manage_envs",
        });
        if (envRbac.ok) {
          authzPath = "env_manager";
        } else if (!flightRbac.ok) {
          return fail(
            envRbac.status,
            envRbac.errorCode,
            mapRbacError(envRbac.errorCode),
            { prNumber }
          );
        }
      }
    }
    if (!authzPath) {
      if (!flightRbac.ok) {
        return fail(403, "authz_denied", "not authorized", { prNumber });
      }
      authzPath = "node_flight";
    }

    // 4. VcsCapability configured?
    const container = getContainer();
    const vcs = container.vcsCapability;
    if (vcs === stubVcsCapability) {
      return fail(503, "vcs_not_configured", "VCS not configured", {
        prNumber,
      });
    }

    // 5. CI / state gate.
    let ci: Awaited<ReturnType<typeof vcs.getCiStatus>>;
    try {
      ci = await vcs.getCiStatus({ owner, repo, prNumber });
    } catch (error) {
      const g = classifyGithubOpError(error);
      return fail(g.status, g.errorCode, g.error, { prNumber });
    }
    const prCtx = {
      prNumber,
      prAuthor: ci.author,
      baseBranch: ci.baseBranch,
      allGreen: ci.allGreen,
    };
    const rejection = evaluateMergeGate(ci);
    if (rejection) {
      return fail(
        rejection.status,
        rejection.errorCode,
        rejection.error,
        prCtx
      );
    }

    // 6. Work-item & artifact merge gate (policy read from `main`, never PR head).
    const prUrl = `https://github.com/${owner}/${repo}/pull/${prNumber}`;
    const headSha = ci.headSha.toLowerCase();
    const operatorNodeId = getNodeId();
    const isOperatorSelf = resolvedNodeId === operatorNodeId;

    let policyMode: "strict" | "advisory" | "off" = "off";
    let gateOutcome = "exempt_env_manager";
    let candidateReleaseChecked: CandidateReleaseCheckStatus = "skipped_policy";
    let waived = false;
    let waiverReason: string | null = null;
    const receipts: MergeReadinessReceipt[] = [];
    const workAuthors: {
      readonly workItemId: string;
      readonly workAuthor: MergeReadinessWorkAuthor | null;
    }[] = [];
    const readinessDigests: string[] = [];

    if (authzPath !== "env_manager") {
      // Read node's repo-spec from `main`. In-repo operator uses `nodes/operator/.cogni/repo-spec.yaml`
      // (matching `deriveCatalogRepoSpecPath` for `infra/catalog/operator.yaml`).
      const repoSpecPath = targetsParentMonorepo
        ? `nodes/${slug}/.cogni/repo-spec.yaml`
        : ".cogni/repo-spec.yaml";
      let repoSpecText: string | null;
      try {
        repoSpecText = await deployPlane.fetchFileText({
          owner,
          repo,
          path: repoSpecPath,
          ref: "main",
        });
      } catch {
        return fail(
          503,
          "merge_gate_policy_unavailable",
          `could not read ${repoSpecPath} from main`,
          { ...prCtx, repoSpecPath }
        );
      }

      let policy = extractMergeGatePolicy({ merge_gate: undefined });
      if (repoSpecText !== null) {
        try {
          policy = extractMergeGatePolicy(parseRepoSpec(repoSpecText));
        } catch {
          return fail(
            503,
            "merge_gate_policy_invalid",
            `invalid repo-spec at ${repoSpecPath} on main`,
            { ...prCtx, repoSpecPath }
          );
        }
      } else {
        ctx.log.warn(
          {
            event: EVENT_NAMES.VCS_MERGE_GATE_CHECK,
            reqId: ctx.reqId,
            routeId: ctx.routeId,
            nodeId: resolvedNodeId,
            slug,
            prNumber,
            repoSpecPath,
            outcome: "policy_missing_default_advisory",
          },
          EVENT_NAMES.VCS_MERGE_GATE_CHECK
        );
      }

      policyMode = policy.mode;

      if (waiver) {
        if (!policy.allowOwnerWaiver) {
          return fail(
            403,
            "waiver_disabled",
            "owner waiver is disabled by this node's merge_gate policy",
            { ...prCtx, nodeId: resolvedNodeId, policyMode }
          );
        }
        const ownerRbac = await resolveNodeAndAuthorize({
          id: resolvedNodeId,
          userId: sessionUser.id,
          action: "node.administer",
        });
        if (!ownerRbac.ok) {
          if (ownerRbac.errorCode === "authz_unavailable") {
            return fail(503, "authz_unavailable", "authorization unavailable", {
              ...prCtx,
              nodeId: resolvedNodeId,
            });
          }
          return fail(
            403,
            "waiver_requires_owner",
            "merge-gate waiver requires node.administer authority",
            { ...prCtx, nodeId: resolvedNodeId }
          );
        }
        waived = true;
        waiverReason = waiver.reason;
        gateOutcome = "waived_by_owner";
      } else if (policy.mode === "off") {
        gateOutcome = "skipped_policy_off";
      } else if (requestedWorkItemIds.length === 0) {
        if (policy.mode === "strict") {
          return fail(
            422,
            "work_item_required",
            "strict merge_gate requires workItemId or workItemIds",
            { ...prCtx, nodeId: resolvedNodeId, policyMode }
          );
        }
        gateOutcome = "advisory_missing_work_item";
        ctx.log.warn(
          {
            event: EVENT_NAMES.VCS_MERGE_GATE_CHECK,
            reqId: ctx.reqId,
            routeId: ctx.routeId,
            nodeId: resolvedNodeId,
            slug,
            prNumber,
            policyMode,
            outcome: gateOutcome,
          },
          EVENT_NAMES.VCS_MERGE_GATE_CHECK
        );
      } else {
        const reader = isOperatorSelf
          ? container.localWorkMergeReadiness
          : container.workMergeReadiness;
        let advisoryIssue: string | undefined;

        for (const workItemId of requestedWorkItemIds) {
          const readiness = await reader.check({
            nodeId: resolvedNodeId,
            workItemId,
            prUrl,
            headSha,
          });
          if (!readiness.ok) {
            ctx.log.warn(
              {
                event: EVENT_NAMES.VCS_MERGE_GATE_CHECK,
                reqId: ctx.reqId,
                routeId: ctx.routeId,
                nodeId: resolvedNodeId,
                slug,
                prNumber,
                workItemId,
                policyMode,
                outcome: readiness.reason,
                upstreamStatus: readiness.status,
              },
              EVENT_NAMES.VCS_MERGE_GATE_CHECK
            );
            if (policy.mode === "strict") {
              if (readiness.reason === "invalid_input") {
                return fail(
                  400,
                  "invalid_input",
                  readiness.message,
                  { ...prCtx, nodeId: resolvedNodeId, workItemId },
                  { workItemId }
                );
              }
              if (readiness.reason === "not_authorized") {
                return fail(
                  422,
                  "merge_gate_not_authorized",
                  readiness.message,
                  { ...prCtx, nodeId: resolvedNodeId, workItemId },
                  { workItemId }
                );
              }
              if (readiness.reason === "not_found") {
                return fail(
                  422,
                  "work_item_not_found",
                  readiness.message,
                  { ...prCtx, nodeId: resolvedNodeId, workItemId },
                  { workItemId }
                );
              }
              const errorCode =
                readiness.errorCode === "artifacts_truncated"
                  ? "artifacts_truncated"
                  : "merge_gate_unavailable";
              return fail(
                503,
                errorCode,
                readiness.message,
                { ...prCtx, nodeId: resolvedNodeId, workItemId },
                { workItemId }
              );
            }
            advisoryIssue ??= `advisory_${readiness.reason}`;
            continue;
          }

          const { receipt } = readiness;
          receipts.push(receipt);
          readinessDigests.push(receipt.readinessDigest);
          workAuthors.push({
            workItemId: receipt.workItemId,
            workAuthor: receipt.workAuthor,
          });

          const receiptRejection = evaluateWorkGateReceipt({
            receipt,
            expectedNodeId: resolvedNodeId,
            expectedWorkItemId: workItemId,
            expectedPrUrl: prUrl,
            expectedHeadSha: headSha,
          });
          if (receiptRejection) {
            ctx.log.warn(
              {
                event: EVENT_NAMES.VCS_MERGE_GATE_CHECK,
                reqId: ctx.reqId,
                routeId: ctx.routeId,
                nodeId: resolvedNodeId,
                slug,
                prNumber,
                workItemId,
                policyMode,
                outcome: receiptRejection.errorCode,
                ...(receiptRejection.details ?? {}),
              },
              EVENT_NAMES.VCS_MERGE_GATE_CHECK
            );
            if (policy.mode === "strict") {
              return fail(
                receiptRejection.status,
                receiptRejection.errorCode,
                receiptRejection.error,
                {
                  ...prCtx,
                  nodeId: resolvedNodeId,
                  ...(receiptRejection.details ?? {}),
                },
                { ...(receiptRejection.details ?? {}) }
              );
            }
            advisoryIssue ??= `advisory_${receiptRejection.errorCode}`;
          }
        }

        // Candidate-a release cross-check for sovereign nodes with non-`allRowsNa` receipts.
        // Only skip as `skipped_all_na` when EVERY requested work item returned a receipt and all are N/A.
        if (receipts.length > 0) {
          const allReceiptsReturnedAndNa =
            receipts.length === requestedWorkItemIds.length &&
            receipts.every((r) => r.artifacts.validation?.allRowsNa === true);
          const needsCandidateCheck =
            !isOperatorSelf &&
            policy.requireCandidateRelease &&
            !allReceiptsReturnedAndNa;
          let served: boolean | undefined;
          if (needsCandidateCheck) {
            try {
              served =
                await container.candidateReleaseServed.hasServedCandidateRelease(
                  resolvedNodeId,
                  headSha
                );
            } catch {
              if (policy.mode === "strict") {
                return fail(
                  503,
                  "merge_gate_unavailable",
                  "could not verify candidate-a release status",
                  { ...prCtx, nodeId: resolvedNodeId }
                );
              }
              advisoryIssue ??= "advisory_candidate_release_check_failed";
            }
          }
          if (served !== undefined || !needsCandidateCheck) {
            const candidateGate = evaluateCandidateReleaseGate({
              receipts,
              expectedReceiptCount: requestedWorkItemIds.length,
              requireCandidateRelease: policy.requireCandidateRelease,
              isOperatorSelf,
              candidateReleaseServed: served,
            });
            candidateReleaseChecked = candidateGate.checked;
            if (candidateGate.rejection) {
              ctx.log.warn(
                {
                  event: EVENT_NAMES.VCS_MERGE_GATE_CHECK,
                  reqId: ctx.reqId,
                  routeId: ctx.routeId,
                  nodeId: resolvedNodeId,
                  slug,
                  prNumber,
                  headSha,
                  policyMode,
                  outcome: candidateGate.rejection.errorCode,
                },
                EVENT_NAMES.VCS_MERGE_GATE_CHECK
              );
              if (policy.mode === "strict") {
                return fail(
                  candidateGate.rejection.status,
                  candidateGate.rejection.errorCode,
                  candidateGate.rejection.error,
                  { ...prCtx, nodeId: resolvedNodeId, headSha }
                );
              }
              advisoryIssue ??= "advisory_candidate_release_missing";
            }
          }
        }

        gateOutcome = advisoryIssue ?? "passed";
      }
    }

    // 7. Merge.
    let result: Awaited<ReturnType<typeof vcs.mergePr>>;
    try {
      result = await vcs.mergePr({
        owner,
        repo,
        prNumber,
        method,
        ...(authzPath === "env_manager" ? { bypassQueue: true } : {}),
      });
    } catch (error) {
      const g = classifyGithubOpError(error);
      return fail(g.status, g.errorCode, g.error, prCtx);
    }
    if (!result.merged && !result.enqueued) {
      const f = classifyMergeFailure(result.status, result.message);
      return fail(f.status, f.errorCode, f.error, {
        ...prCtx,
        githubStatus: result.status,
      });
    }

    const enqueued = result.enqueued === true;

    // 8. Append-only receipt persistence (never fail 200 after GitHub already merged!).
    let receiptId: string | undefined;
    if (resolvedNodeId) {
      try {
        const persisted = await container.vcsMergeReceipts.insert({
          nodeId: resolvedNodeId,
          repoOwner: owner,
          repoName: repo,
          prNumber,
          headSha,
          mergeSha: result.sha ?? null,
          enqueued,
          mergeMethod: method,
          mergeActorPrincipalId: sessionUser.id,
          authzPath,
          policyMode,
          gateOutcome,
          workItemIds: requestedWorkItemIds,
          workAuthors: workAuthors.map((a) => ({ ...a })),
          readinessDigests,
          readinessSnapshots: receipts.map((r) => ({ ...r })),
          candidateReleaseChecked,
          waived,
          waiverReason,
        });
        receiptId = persisted.id;
      } catch (error) {
        ctx.log.error(
          {
            event: EVENT_NAMES.VCS_MERGE_RECEIPT_PERSIST_FAILED,
            reqId: ctx.reqId,
            routeId: ctx.routeId,
            nodeId: resolvedNodeId,
            repoOwner: owner,
            repoName: repo,
            prNumber,
            headSha,
            mergeSha8: result.sha?.slice(0, 8),
            errorName: error instanceof Error ? error.name : "UnknownError",
          },
          EVENT_NAMES.VCS_MERGE_RECEIPT_PERSIST_FAILED
        );
      }
    }

    // 9. Success.
    logEvent(
      ctx.log,
      EVENT_NAMES.VCS_MERGE_REQUEST_COMPLETE,
      {
        reqId: ctx.reqId,
        routeId: ctx.routeId,
        outcome: "success",
        status: 200,
        prNumber,
        prAuthor: ci.author,
        actorUserId: sessionUser.id,
        authzPath,
        policyMode,
        gateOutcome,
        workItemIds: requestedWorkItemIds,
        workAuthors,
        readinessDigests,
        candidateReleaseChecked,
        waived,
        receiptId,
        enqueued,
        mergeSha8: result.sha?.slice(0, 8),
        durationMs: durationMs(),
      },
      EVENT_NAMES.VCS_MERGE_REQUEST_COMPLETE
    );

    return NextResponse.json(
      mergeOperation.output.parse({
        merged: result.merged,
        enqueued,
        prNumber,
        ...(result.sha ? { sha: result.sha } : {}),
        baseBranch: "main",
        method,
        message: result.message,
        workItemIds: requestedWorkItemIds,
        policyMode,
        gateOutcome,
        ...(receiptId ? { receiptId } : {}),
      }),
      { status: 200 }
    );
  }
);
