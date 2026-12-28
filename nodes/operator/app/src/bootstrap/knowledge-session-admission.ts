// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/knowledge-session-admission`
 * Purpose: The operator's write-admission budgets for the published knowledge branch runner.
 * Scope: Three numbers handed to `DoltBranchSessionRunner`. The published defaults (queue 30s,
 *   acquire 5s, lock 2s) are tuned for a lighter writer than the operator, whose store ran these
 *   budgets in production before the swap to the published package.
 * Invariants: ONE_OWNER: the runner owns admission; the operator only names its budgets.
 * Side-effects: none
 * Links: https://cognidao.org/knowledge/operator-knowledge-defork
 * @public
 */

export const KNOWLEDGE_SESSION_ADMISSION = {
  /** How long a queued write waits for its turn. */
  queueWaitMs: 90_000,
  /** How long to wait for a session-pinned connection once admitted. */
  acquireTimeoutMs: 15_000,
  /** How long to spin for the cross-replica advisory lock. */
  lockWaitMs: 90_000,
} as const;
