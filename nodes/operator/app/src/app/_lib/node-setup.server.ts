// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/_lib/node-setup.server`
 * Purpose: Read the node's repo-spec on `main` ONCE per page request. The result is the only input of the
 *   node page's Setup checklist (`deriveSetupChecklist`) and of its panels (task.5504).
 * Scope: Delivery composition. Locates the spec with the shared `resolveNodeSpecLocation`, reads it with the
 *   operator repo writer's `fetchFileText`, parses it with `parseRepoSpec`. React `cache()` shares the read
 *   across the page's Suspense panels for one request only; a refresh reads again.
 * Invariants:
 *   - THREE_OUTCOMES: `spec`, `absent` (no repo or no file yet, e.g. before publish) or `unknown` (the read failed).
 *     A failed read is never reported as absent.
 *   - BOUNDED_READ: a 5 s timeout. A slow GitHub read gives `unknown`, never a hung page.
 *   - ONE_TERMINAL_EVENT: exactly one `node.setup.read_complete` per call. Never a spec body, address or err.message.
 * Side-effects: IO (GitHub REST read; the repo `main` commit only when the spec declares payments)
 * Links: src/features/nodes/setup-facts.ts, https://cognidao.org/knowledge/operator-node-page, task.5504
 * @internal
 */

import { parseRepoSpec } from "@cogni/repo-spec";
import { cache } from "react";

import { createNodeRepoWriter } from "@/bootstrap/capabilities/node-repo-write";
import { getCurrentTraceId } from "@/bootstrap/otel";
import {
  isRootSpecLocation,
  type NodeSpecLocationInput,
  type NodeSpecRead,
  resolveNodeSpecLocation,
} from "@/features/nodes/setup-facts";
import type { WizardNode } from "@/features/nodes/wizard/types";
import { serverEnv } from "@/shared/env";
import { EVENT_NAMES, makeLogger } from "@/shared/observability";

export const NODE_SETUP_READ_TIMEOUT_MS = 5000;

/** The GitHub App has no installation on the repo: it does not exist (yet). */
const GITHUB_APP_NOT_INSTALLED_CODE = "github_app_not_installed";

const log = makeLogger({ component: "node-setup" });

class SetupReadTimeout extends Error {
  constructor() {
    super("node setup read timed out");
    this.name = "SetupReadTimeout";
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SetupReadTimeout()), ms);
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function readSpec(node: NodeSpecLocationInput): Promise<NodeSpecRead> {
  const env = serverEnv();
  if (!env.GH_REVIEW_APP_ID || !env.GH_REVIEW_APP_PRIVATE_KEY_BASE64) {
    return { kind: "unknown", reason: "unconfigured" };
  }
  const location = resolveNodeSpecLocation(node, env.NODE_MINT_OWNER);
  if (!location) return { kind: "unknown", reason: "unconfigured" };

  try {
    const writer = createNodeRepoWriter(env);
    const read = async (): Promise<NodeSpecRead> => {
      const text = await writer.fetchFileText({
        owner: location.owner,
        repo: location.repo,
        path: location.path,
        ref: "main",
      });
      if (text === null) return { kind: "absent", reason: "no_file" };
      let spec: ReturnType<typeof parseRepoSpec>;
      try {
        spec = parseRepoSpec(text);
      } catch {
        return { kind: "unknown", reason: "spec_invalid" };
      }
      // The repo's main commit matters only for the Payments item (NO_FALSE_READY): skip the call otherwise.
      const mainSha = spec.payments_in?.credits_topup
        ? await writer.getMainCommitSha({
            owner: location.owner,
            repo: location.repo,
          })
        : null;
      return { kind: "spec", text, spec, mainSha };
    };
    return await withTimeout(read(), NODE_SETUP_READ_TIMEOUT_MS);
  } catch (error) {
    if (error instanceof SetupReadTimeout) {
      return { kind: "unknown", reason: "timeout" };
    }
    if (
      (error as { code?: unknown } | null)?.code ===
      GITHUB_APP_NOT_INSTALLED_CODE
    ) {
      return { kind: "absent", reason: "no_repo" };
    }
    return { kind: "unknown", reason: "read_failed" };
  }
}

async function readNodeSetupUncached(
  node: NodeSpecLocationInput & { readonly id: string }
): Promise<NodeSpecRead> {
  const startedAt = performance.now();
  const result = await readSpec(node);
  // ONE_TERMINAL_EVENT. The operator-local registry constant is logged directly (as payment-prereqs does):
  // `logEvent` only accepts the shared EventName union.
  log.info(
    {
      event: EVENT_NAMES.NODE_SETUP_READ_COMPLETE,
      reqId: getCurrentTraceId() ?? crypto.randomUUID(),
      routeId: "nodes.detail",
      nodeId: node.id,
      outcome: result.kind,
      ...(result.kind === "spec" ? {} : { reason: result.reason }),
      durationMs: Math.round(performance.now() - startedAt),
    },
    "node-setup: read complete"
  );
  return result;
}

/** One repo-spec read per page request, shared by every panel that passes the same `node` row object. */
export const readNodeSetup = cache(readNodeSetupUncached);

/**
 * The payment activation PR on the node's repo, for the Payments rows. Needs the row's wallet and Split (the PR is
 * built from them) and the repo-root spec the writer edits; best-effort: a GitHub hiccup must not break the page.
 */
export async function readPaymentActivation(
  node: NodeSpecLocationInput & {
    readonly operatorWalletAddress: string | null;
    readonly splitAddress: string | null;
  }
): Promise<WizardNode["paymentActivation"]> {
  if (!node.operatorWalletAddress || !node.splitAddress) return null;
  const env = serverEnv();
  const location = resolveNodeSpecLocation(node, env.NODE_MINT_OWNER);
  if (!location || !isRootSpecLocation(location)) return null;
  try {
    const status = await withTimeout(
      createNodeRepoWriter(env).getPaymentsActivationStatus({
        owner: location.owner,
        repo: location.repo,
        slug: node.slug,
        nodeWalletAddress: node.operatorWalletAddress,
        splitAddress: node.splitAddress,
      }),
      NODE_SETUP_READ_TIMEOUT_MS
    );
    return {
      repoSpecActive: status.repoSpecActive,
      activationPrUrl: status.activationPr?.url ?? null,
      activationPrState: status.activationPr?.state ?? null,
    };
  } catch {
    return null;
  }
}
