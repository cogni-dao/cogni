// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@adapters/server/ai/execution-scope`
 * Purpose: AsyncLocalStorage-based execution scope for billing, abort signal, and usage source.
 * Scope: Provides per-run billing context, abort signal, and usage source (SourceSystem) to static inner providers via Node-native ALS. Does not carry shared contract types — billing is app-local.
 * Invariants:
 *   - ALS_NOT_SHARED: ExecutionScope is app-local, never exported to @cogni/graph-execution-core
 *   - BILLING_SET_BY_LAUNCHER: runInScope is called by the launcher (chat, schedule, webhook)
 *   - ABORT_CHAT_ONLY: abortSignal is temporary tech debt for browser disconnect, not durable cancellation
 *   - REVIEW_SUBJECT_IS_HOST_BOUND (story.5102): `codeSubject` is set only by the internal graph
 *     run route, only for catalog entries that declare it, and only after owner/repo matched
 *     `resolveNodeRepo(nodeId)`. Graphs that do not declare it never receive it.
 *   - ACTING_PRINCIPAL_FOR_WRITES (task.0133): a work-item or EDO write made by a graph tool records `principalId` as its actor,
 *     `subjectUserId` as the requester and `runId` with `runKind` as the run. The launcher sets all four; a write with no
 *     principal is refused. An unknown run kind never blocks a write: it omits the `Run:` line.
 * Side-effects: none (ALS is process-scoped, no I/O)
 * Links: https://node-template.cognidao.org/knowledge/graph-run-launch-contract
 * @public
 */

import { AsyncLocalStorage } from "node:async_hooks";

import type { SourceSystem } from "@cogni/ai-core";
import type { WriteRunKind } from "@cogni/work-items";
import type { BillingContext, LlmService } from "@/ports";

/**
 * Per-run execution scope set by the launcher, read by static inner providers.
 *
 * Contains only billing + optional abort + resolved LlmService. Tracing flows via OTel.
 * Shared ExecutionContext (actorUserId, sessionId, etc.) flows via runGraph(req, ctx).
 */
export interface ExecutionScope {
  readonly billing: BillingContext;
  /** The run this scope serves, set by the launcher. Every run write records it as the run (task.0133). */
  readonly runId?: string;
  /** The run record's kind (`graph_runs.run_kind`), set by the launcher; absent when the record is missing or unreadable (the write then carries no `Run:` line). */
  readonly runKind?: WriteRunKind;
  /** The acting principal of a tool write: the operator's system principal, as before attribution carried a run. */
  readonly principalId?: string;
  /** The authenticated caller this run serves (the run's actor; never the system principal). Recorded as the write's requester. */
  readonly subjectUserId?: string;
  /** Actor who initiated this run. Used by tools that need user-scoped operations (e.g., schedule CRUD). */
  readonly actorUserId?: string;
  /** Chat-only temporary tech debt — browser disconnect, not durable cancellation. */
  readonly abortSignal?: AbortSignal;
  /** Resolved LlmService for this run (from ModelProviderPort.createLlmService). */
  readonly llmService: LlmService;
  /** Billing source system for usage attribution (from ModelProviderPort.usageSource). */
  readonly usageSource: SourceSystem;
  /** Node this run executes on (authz v0 node policy + audit). */
  readonly nodeId?: string;
  /** Execution grant backing a scheduled run (audit only; API/chat runs carry none). */
  readonly grantId?: string;
  /**
   * Host-validated repository + commits a review run may read (story.5102). When set, the
   * node-code capability builds a fresh reader for `owner/repo@headSha` per call.
   */
  readonly codeSubject?: ExecutionCodeSubject;
}

/** Host-bound code subject of a run (validated by the internal graph run route). */
export interface ExecutionCodeSubject {
  readonly nodeId: string;
  readonly owner: string;
  readonly repo: string;
  readonly baseSha: string;
  readonly headSha: string;
}

const executionScopeStorage = new AsyncLocalStorage<ExecutionScope>();

/**
 * Get the current execution scope. Throws if called outside runInScope.
 */
export function getExecutionScope(): ExecutionScope {
  const scope = executionScopeStorage.getStore();
  if (!scope) {
    throw new Error(
      "getExecutionScope() called outside runInScope — billing context not available"
    );
  }
  return scope;
}

/** The current execution scope, or undefined outside runInScope. For observers that must never throw (story.0061). */
export function findExecutionScope(): ExecutionScope | undefined {
  return executionScopeStorage.getStore();
}

/**
 * Run a function within an execution scope.
 * Sets billing + abort for the duration of the call (and all async continuations).
 */
export function runInScope<T>(scope: ExecutionScope, fn: () => T): T {
  return executionScopeStorage.run(scope, fn);
}
