// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/nodes/[id]/activate-payments`
 * Purpose: Open the payment-activation PR into the NODE'S OWN repo - write
 *   `payments_in.credits_topup.*` (95/5 at-cost) + `payments.status: active` into that repo's
 *   `.cogni/repo-spec.yaml` via the cogni-operator GitHub App. It writes NO wallet (bug.5656).
 * Scope: Bearer/session auth + owner-or-developer gating. The Split is deployed client-side (wagmi)
 *   and its address PATCHed onto the node row BEFORE this call; this route is the missing
 *   write-back path - the wizard previously only hand-pasted YAML and never committed it to the
 *   node's repo (the gap this closes).
 * Invariants:
 *   - GH_APP_INSTALL_REQUIRED, NODE_SOVEREIGNTY (PR only; never force-push to node main).
 *   - SPEC_FACTS_NOT_STATUS (task.5504): the row's `status` gates nothing. The route needs the row's wallet
 *     and Split, and "already active" is only what the repo-spec says (`payments_in.credits_topup`).
 *   - SINGLE_HOME: targets the node's OWN repo through the shared locator `resolveNodeSpecLocation` (the same
 *     one the node page, payment-prereqs and node-wallet read) - never `getGithubRepo()` which is hardcoded
 *     to the operator monorepo. It writes ONLY the repo-root `.cogni/repo-spec.yaml`; a spec under a path
 *     prefix (an in-repo node) is 409 `unsupported_repo_spec_path`.
 *   - WALLET_CUSTODY: operator never holds node keys; this only records addresses.
 *   - WALLET_MATCHES_GIT (bug.5656): before opening the PR, the repo-spec `operator_wallet.address` on
 *     `main` must equal the row's `operatorWalletAddress` (case-insensitive), else 409 `wallet_mismatch`.
 *   - OWNER_OR_DEVELOPER: node owner session OR `node.flight` authorizes activation.
 *   - IDEMPOTENT: re-running detects an already-active spec (`alreadyActive`) or an already-spliced PR (`no_changes`).
 *   - NO_FALSE_READY: opening a PR is not readiness. Readiness is the node page's Payments item: the spec
 *     declares `payments_in` AND production serves that build.
 * Side-effects: IO (GitHub REST API, Postgres)
 * Links: src/adapters/server/vcs/github-repo-write.ts, src/features/nodes/setup-facts.ts,
 *   src/app/api/v1/nodes/[id]/publish/route.ts, task.5083, task.5504
 * @public
 */

import { extractOperatorWalletConfig, parseRepoSpec } from "@cogni/repo-spec";
import { NextResponse } from "next/server";
import { resolveRouteIdentity } from "@/app/_lib/auth/route-identity";
import { getSessionUser } from "@/app/_lib/auth/session";
import { resolveNodeAndAuthorize } from "@/app/_lib/node-rbac";
import { createNodeRepoWriter } from "@/bootstrap/capabilities/node-repo-write";
import { resolveServiceDb } from "@/bootstrap/container";
import { nodeIdOrSlug } from "@/features/nodes/node-lookup";
import {
  isRootSpecLocation,
  resolveNodeSpecLocation,
} from "@/features/nodes/setup-facts";
import { nodes } from "@/shared/db/nodes";
import { serverEnv } from "@/shared/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface RouteParams {
  params: Promise<{ id: string }>;
}

function activationNodePayload(node: typeof nodes.$inferSelect) {
  return {
    id: node.id,
    slug: node.slug,
    status: node.status,
    operatorWalletAddress: node.operatorWalletAddress,
    splitAddress: node.splitAddress,
    repoUrl: node.repoUrl,
  };
}

/** Fixed reason: upstream error text can embed hosts or credentials. */
function specUnreadable(): NextResponse {
  return NextResponse.json(
    { error: "node repo-spec read failed", reason: "repo_spec_unreadable" },
    { status: 502 }
  );
}

export async function POST(_request: Request, routeArgs: RouteParams) {
  const auth = await resolveRouteIdentity(getSessionUser);
  if (!auth.ok) {
    return auth.response;
  }
  const sessionUser = auth.user;
  if (!sessionUser) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { id } = await routeArgs.params;

  const env = serverEnv();
  if (!env.GH_REVIEW_APP_ID || !env.GH_REVIEW_APP_PRIVATE_KEY_BASE64) {
    return NextResponse.json(
      {
        error: "operator not configured for repo write",
        reason: "GH_REVIEW_APP_ID + GH_REVIEW_APP_PRIVATE_KEY_BASE64 required",
      },
      { status: 503 }
    );
  }

  const db = resolveServiceDb();
  const existing = await db
    .select()
    .from(nodes)
    .where(nodeIdOrSlug(id))
    .limit(1);
  const node = existing[0];
  if (!node) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const isOwner = node.ownerUserId === sessionUser.id;
  if (!isOwner) {
    const gate = await resolveNodeAndAuthorize({
      id: node.id,
      userId: sessionUser.id,
      action: "node.flight",
    });
    if (!gate.ok) {
      const body =
        gate.errorCode === "authz_unavailable"
          ? {
              error: "authorization not configured",
              errorCode: gate.errorCode,
            }
          : { error: "not authorized", errorCode: gate.errorCode };
      return NextResponse.json(body, { status: gate.status });
    }
  }

  // Both addresses must be present on the row: the node wallet (own Privy/operator wallet) and the
  // deployed Split. Activation cannot write a half-configured rail.
  if (!node.operatorWalletAddress || !node.splitAddress) {
    return NextResponse.json(
      {
        error: "node missing wallet or Split address for activation",
        hasNodeWallet: Boolean(node.operatorWalletAddress),
        hasSplit: Boolean(node.splitAddress),
      },
      { status: 409 }
    );
  }

  // The SAME locator every setup route and the node page use. Mint owner is env-scoped + FAIL CLOSED for
  // wizard-born rows: a test/candidate operator must have zero access to the real org.
  const location = resolveNodeSpecLocation(node, env.NODE_MINT_OWNER);
  if (!location) {
    return NextResponse.json(
      {
        error: "operator not configured for node minting",
        reason: "NODE_MINT_OWNER required (env-scoped node-repo owner)",
      },
      { status: 503 }
    );
  }
  // The writer edits `.cogni/repo-spec.yaml` at the repo root; an in-repo node's spec lives under a prefix.
  if (!isRootSpecLocation(location)) {
    return NextResponse.json(
      {
        error: "unsupported_repo_spec_path",
        reason:
          "payment activation writes the repo-root .cogni/repo-spec.yaml; this node's spec lives under a path prefix",
      },
      { status: 409 }
    );
  }

  const writer = createNodeRepoWriter(env);

  let specText: string | null;
  try {
    specText = await writer.fetchFileText({
      owner: location.owner,
      repo: location.repo,
      path: location.path,
      ref: "main",
    });
  } catch {
    return specUnreadable();
  }
  if (specText === null) return specUnreadable();
  let spec: ReturnType<typeof parseRepoSpec>;
  try {
    spec = parseRepoSpec(specText);
  } catch {
    return specUnreadable();
  }

  // Idempotent: "already active" is what the node's repo-spec says, never the row status.
  if (spec.payments_in?.credits_topup) {
    return NextResponse.json({
      node: activationNodePayload(node),
      alreadyActive: true,
    });
  }

  // WALLET_MATCHES_GIT: the wallet the Split was built from must be the one the node declares in git.
  const declaredWallet = extractOperatorWalletConfig(spec)?.address;
  if (
    !declaredWallet ||
    declaredWallet.toLowerCase() !== node.operatorWalletAddress.toLowerCase()
  ) {
    return NextResponse.json(
      {
        error: "wallet_mismatch",
        reason:
          "repo-spec operator_wallet.address on main must equal the node's recorded operator wallet; run 'Read node repo-spec' after merging the wallet to main",
        declaredInRepoSpec: declaredWallet ?? null,
        recordedOnRow: node.operatorWalletAddress,
      },
      { status: 409 }
    );
  }

  let result: Awaited<ReturnType<typeof writer.openPaymentsActivationPr>>;
  try {
    result = await writer.openPaymentsActivationPr({
      owner: location.owner,
      repo: location.repo,
      slug: node.slug,
      nodeWalletAddress: node.operatorWalletAddress,
      splitAddress: node.splitAddress,
    });
  } catch (err) {
    const status = (err as { status?: number })?.status;
    const reason = err instanceof Error ? err.message : "unknown";
    return NextResponse.json(
      { error: "payment activation write-back failed", reason },
      { status: typeof status === "number" ? status : 502 }
    );
  }

  return NextResponse.json({
    node: activationNodePayload(node),
    activation: result,
  });
}
