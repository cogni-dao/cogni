// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/knowledge/_api/fetchContributionCommits`
 * Purpose: Client-side fetch wrapper for a contribution's commit log.
 * Scope: Calls GET /api/v1/knowledge/contributions/[id]/commits with cookie credentials.
 * Invariants: Cookie-session only.
 * Side-effects: IO
 * @internal
 */

import type { ContributionCommitsResponse } from "@cogni/node-contracts";

export async function fetchContributionCommits(
  id: string
): Promise<ContributionCommitsResponse> {
  const response = await fetch(
    `/api/v1/knowledge/contributions/${encodeURIComponent(id)}/commits`,
    {
      method: "GET",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      cache: "no-store",
    }
  );
  if (!response.ok) {
    const error = await response.json().catch(() => ({
      error: "Failed to fetch contribution commits",
    }));
    throw new Error(error.error || `HTTP ${response.status}`);
  }
  return response.json() as Promise<ContributionCommitsResponse>;
}
