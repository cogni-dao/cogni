// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/vcs`
 * Purpose: Factory for VcsCapability — composes GitHubVcsAdapter with GitHub App credentials.
 * Scope: Creates VcsCapability from server environment. Does not implement transport.
 * Invariants:
 *   - NO_SECRETS_IN_CONTEXT: GitHub App credentials resolved from env, never passed to tools
 *   - GRACEFUL_DEGRADATION: Returns stub if GH_REVIEW_APP_ID not configured
 * Side-effects: none (factory only)
 * Links: task.0242, nodes/operator/app/src/adapters/server/vcs/github-vcs.adapter.ts
 * @internal
 */

import { createHash } from "node:crypto";

import type { VcsCapability } from "@cogni/operator-ai-tools";

import { GitHubVcsAdapter } from "@/adapters/server";
import type { ServerEnv } from "@/shared/env";

/**
 * Stub VcsCapability that throws when not configured.
 */
export const stubVcsCapability: VcsCapability = {
  listPrs: async () => {
    throw new Error(
      "VcsCapability not configured. Set GH_REVIEW_APP_ID and GH_REVIEW_APP_PRIVATE_KEY_BASE64."
    );
  },
  getCiStatus: async () => {
    throw new Error(
      "VcsCapability not configured. Set GH_REVIEW_APP_ID and GH_REVIEW_APP_PRIVATE_KEY_BASE64."
    );
  },
  mergePr: async () => {
    throw new Error(
      "VcsCapability not configured. Set GH_REVIEW_APP_ID and GH_REVIEW_APP_PRIVATE_KEY_BASE64."
    );
  },
  createBranch: async () => {
    throw new Error(
      "VcsCapability not configured. Set GH_REVIEW_APP_ID and GH_REVIEW_APP_PRIVATE_KEY_BASE64."
    );
  },
  dispatchCandidateFlight: async () => {
    throw new Error(
      "VcsCapability not configured. Set GH_REVIEW_APP_ID and GH_REVIEW_APP_PRIVATE_KEY_BASE64."
    );
  },
  approveWorkflowRuns: async () => {
    throw new Error(
      "VcsCapability not configured. Set GH_REVIEW_APP_ID and GH_REVIEW_APP_PRIVATE_KEY_BASE64."
    );
  },
};

/**
 * Create VcsCapability from server environment.
 *
 * Requires GH_REVIEW_APP_ID + GH_REVIEW_APP_PRIVATE_KEY_BASE64.
 * Returns stub if credentials not configured (graceful degradation).
 *
 * @param env - Server environment
 * @returns VcsCapability backed by GitHubVcsAdapter or stub
 */
export function createVcsCapability(env: ServerEnv): VcsCapability {
  const appId = env.GH_REVIEW_APP_ID;
  const privateKeyBase64 = env.GH_REVIEW_APP_PRIVATE_KEY_BASE64;

  if (!appId || !privateKeyBase64) {
    return stubVcsCapability;
  }

  const privateKey = Buffer.from(privateKeyBase64, "base64").toString("utf-8");

  return new GitHubVcsAdapter({ appId, privateKey });
}

/** Mints a one-repo push token through the operator App (POST /api/v1/vcs/push-token). */
export interface RepoPushTokenMinter {
  mintRepoPushToken(params: {
    owner: string;
    repo: string;
  }): Promise<{ token: string; expiresAt: string }>;
}

let pushTokenMinter: { key: string; minter: RepoPushTokenMinter } | null = null;

/**
 * The push-token minter, built from the operator App's credentials (GH_REVIEW_APP_*). Every token it mints is
 * narrowed by GitHub to one repo and to contents + pull_requests write. One instance per credential, so the
 * installation-id and token caches survive across requests. Null when unset (route → 503).
 */
export function createRepoPushTokenMinter(
  env: ServerEnv
): RepoPushTokenMinter | null {
  const appId = env.GH_REVIEW_APP_ID;
  const privateKeyBase64 = env.GH_REVIEW_APP_PRIVATE_KEY_BASE64;
  if (!appId || !privateKeyBase64) return null;
  const key = `${appId}:${createHash("sha256").update(privateKeyBase64).digest("hex")}`;
  if (pushTokenMinter?.key !== key) {
    const privateKey = Buffer.from(privateKeyBase64, "base64").toString(
      "utf-8"
    );
    pushTokenMinter = {
      key,
      minter: new GitHubVcsAdapter({ appId, privateKey }),
    };
  }
  return pushTokenMinter.minter;
}
