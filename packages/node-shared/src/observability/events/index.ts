// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@shared/observability/logging/events`
 * Purpose: Event name registry for structured logging - prevents ad-hoc strings and schema drift.
 * Scope: Define valid event names as const registry. Does not define full payload schemas (for now).
 * Invariants: All event names registered here; logEvent() enforces base fields (reqId always).
 * Side-effects: none
 * Notes: Use EVENT_NAMES.* constants when logging. Later: add strict payload types if needed.
 * Links: Used by logEvent() in logger.ts; consumed by all logging callsites.
 * @public
 */

// ============================================================================
// Event Name Registry (as const)
// ============================================================================

export const WORK_ITEMS_LIST_ERROR_CODES = {
  INVALID_INPUT: "invalid_input",
  INVALID_CURSOR: "invalid_cursor",
  BACKEND_UNAVAILABLE: "backend_unavailable",
  INTERNAL_ERROR: "internal_error",
} as const;

export const KNOWLEDGE_CONTRIBUTION_DIFF_ERROR_CODES = {
  NOT_FOUND: "contribution_not_found",
  BACKEND_UNAVAILABLE: "backend_unavailable",
  DIFF_FAILED: "diff_failed",
} as const;

export const EVENT_NAMES = {
  WORK_ITEMS_LIST_COMPLETE: "work.items.list_complete",
  // Review and validation artifacts (task.0028): a write, a refusal (400, 404, 409) and a read, each one terminal event; codes and counts only, never a body, a row or a url.
  WORK_ITEMS_ARTIFACT_RECORDED: "work.items.artifact_recorded",
  WORK_ITEMS_ARTIFACT_REFUSED: "work.items.artifact_refused",
  WORK_ITEMS_ARTIFACTS_READ: "work.items.artifacts_read",
  // A refused work item write (task.0122): one terminal event per refusal with its errorCode (invalid_input, gate_unmet, revision_conflict, ...); codes and ids only, never a body.
  WORK_ITEMS_CREATE_REFUSED: "work.items.create_refused",
  WORK_ITEMS_PATCH_REFUSED: "work.items.patch_refused",
  // The success twins: one terminal event per accepted create or patch, ids and counts only.
  WORK_ITEMS_CREATE_SUCCESS: "work.items.create_success",
  WORK_ITEMS_PATCH_SUCCESS: "work.items.patch_success",
  // Released attribution builder: missing durable run facts are observable, never replaced with guessed values.
  WORK_ITEMS_ATTRIBUTION_RUN_MISSING: "work.items.attribution_run_missing",
  // GET /api/v1/work/items/{id}: one terminal event per read, named by `@cogni/work-items` `WORK_ITEM_READ_EVENTS` (story.0085); a parity test pins them.
  WORK_ITEMS_GET_SUCCESS: "work.items.get_success",
  WORK_ITEMS_GET_REFUSED: "work.items.get_refused",
  // An item envelope part (links, artifacts, readings) that could not be read in time or failed: the envelope is served without it and marked unavailable. One warn per degraded part.
  WORK_ITEMS_ENVELOPE_DEGRADED: "work.items.envelope_degraded",
  // The work-items store's own signals (task.0122): a stage that ran slow or failed, the status gate's PR read failing, a retired flag written.
  ADAPTER_WORK_ITEMS_STAGE_START: "adapter.work_items.stage_start",
  ADAPTER_WORK_ITEMS_STAGE_COMPLETE: "adapter.work_items.stage_complete",
  ADAPTER_WORK_ITEMS_STAGE_ERROR: "adapter.work_items.stage_error",
  ADAPTER_WORK_ITEMS_GATE_PR_READ_FAILED:
    "adapter.work_items.gate_pr_read_failed",
  ADAPTER_WORK_ITEMS_DEPLOY_VERIFIED_WRITE:
    "adapter.work_items.deploy_verified_write",
  // Work-item PR repo pin at boot (task.0122): unset or malformed leaves it unpinned; entries that are not owner/repo are ignored. Once at boot, never per request.
  ADAPTER_WORK_ITEMS_PR_REPO_UNPINNED: "adapter.work_items.pr_repo_unpinned",
  ADAPTER_WORK_ITEMS_PR_REPO_IGNORED: "adapter.work_items.pr_repo_ignored",
  // Agent atom read counters (story.0061): one line per flush with key and read counts; a drop or a failed flush with its count. Never ids.
  KNOWLEDGE_READ_COUNTS_FLUSHED: "knowledge.read_counts_flushed",
  KNOWLEDGE_READ_COUNT_WRITE_FAILED: "knowledge.read_count_write_failed",
  // A citing patch's (atom, item) pairs recorded, or not recorded (story.0061): counts and reason only.
  KNOWLEDGE_CITE_PAIRS_RECORDED: "knowledge.cite_pairs_recorded",
  KNOWLEDGE_CITE_PAIRS_WRITE_FAILED: "knowledge.cite_pairs_write_failed",
  // AI Domain - Server
  // Published in-process provider events; parity is pinned by the Operator provider test.
  AGENT_TOOL_AUTHZ: "agent_tool.authz",
  AGENT_RUN_DENIED: "agent_run.denied",
  AGENT_RUN_START_DENIED: "agent_run.start_denied",
  AGENT_CODING_SHELL_WITHHELD: "agent_coding.shell_withheld",
  AI_COMPLETION: "ai.completion",
  AI_LLM_CALL: "ai.llm_call",
  AI_LLM_CALL_COMPLETED: "ai.llm_call_completed",
  AI_TOOL_CALL_ERROR: "ai.tool_call.error",
  /** One structured authz decision per evaluated tool call (authz v0 audit). */
  AI_TOOL_AUTHZ_DECISION: "ai.tool_authz.decision",
  /** One structured summary per mission-loop cycle on the work-prioritizer slot (story.5108). */
  AI_WORK_PRIORITIZER_CYCLE: "ai.work_prioritizer.cycle",
  AI_CHAT_RECEIVED: "ai.chat_received",
  AI_CHAT_RESPONSE_STARTED: "ai.chat_response_started",
  AI_CHAT_STREAM_CLOSED: "ai.chat_stream_closed",
  AI_CHAT_CLIENT_ABORTED: "ai.chat_client_aborted",
  AI_MODELS_LIST_SUCCESS: "ai.models_list_success",
  AI_ACTIVITY_QUERY_COMPLETED: "ai.activity.query_completed",
  AI_BILLING_COMMIT_COMPLETE: "ai.billing.commit_complete",
  AI_RELAY_PUMP_ERROR: "ai.relay.pump_error",

  // AI Domain - Client
  CLIENT_CHAT_MODEL_INVALID_RETRY: "client.chat.model_invalid_retry",
  CLIENT_CHAT_STREAM_ERROR: "client.chat.stream_error",
  CLIENT_CHAT_STREAM_CHUNK_PARSE_FAIL: "client.chat.stream_chunk_parse_fail",
  CLIENT_AI_MODEL_PREF_READ_FAIL: "client.ai.model_pref_read_fail",
  CLIENT_AI_MODEL_PREF_WRITE_FAIL: "client.ai.model_pref_write_fail",
  CLIENT_AI_MODEL_PREF_CLEAR_FAIL: "client.ai.model_pref_clear_fail",
  CLIENT_AI_MODEL_PREF_INVALID: "client.ai.model_pref_invalid",

  // Payments Domain - Server
  PAYMENTS_INTENT_CREATED: "payments.intent_created",
  PAYMENTS_STATE_TRANSITION: "payments.state_transition",
  PAYMENTS_VERIFIED: "payments.verified",
  PAYMENTS_CONFIRMED: "payments.confirmed",
  PAYMENTS_STATUS_READ: "payments.status_read",
  PAYMENTS_FUNDING_COMPLETE: "payments.funding_complete",
  PAYMENTS_STEWARD_WITHDRAWAL: "payments.steward_withdrawal",

  // Payments Domain - Client
  CLIENT_PAYMENTS_CREDITS_SUMMARY_HTTP_ERROR:
    "client.payments.credits_summary_http_error",
  CLIENT_PAYMENTS_CREDITS_SUMMARY_NETWORK_ERROR:
    "client.payments.credits_summary_network_error",
  CLIENT_PAYMENTS_HTTP_ERROR: "client.payments.http_error",
  CLIENT_PAYMENTS_FLOW_WALLET_WRITE_ERROR:
    "client.payments.flow_wallet_write_error",
  CLIENT_PAYMENTS_FLOW_SIMULATION_FAILED:
    "client.payments.flow_simulation_failed",
  CLIENT_PAYMENTS_FLOW_RECEIPT_ERROR: "client.payments.flow_receipt_error",

  // Setup Domain - Server
  SETUP_DAO_VERIFY_COMPLETE: "setup.dao_verify_complete",

  // Node Formation Domain - Server (wizard)
  NODE_FORMATION_CREATE_COMPLETE: "feature.node_formation.create_complete",
  NODE_RECONCILE_ACTIONS_COMPLETE: "feature.node_reconcile_actions.complete",
  NODE_FORMATION_UPDATE_COMPLETE: "feature.node_formation.update_complete",
  NODE_REFERENCE_READ_COMPLETE: "feature.node_reference.read_complete",
  NODE_PROMOTE_COMPLETE: "feature.node_promote.complete",
  NODE_PUBLISH_COMPLETE: "feature.node_publish.complete",
  NODE_PUBLISH_SECRET_SHAPE_GENERATED:
    "feature.node_publish.secret_shape_generated",
  NODE_DEVELOPER_DECISION_COMPLETE: "feature.node_developer_decision.complete",
  NODE_OBSERVABILITY_LOGS_COMPLETE: "feature.node_observability_logs.complete",
  NODE_OBSERVABILITY_TRACES_COMPLETE:
    "feature.node_observability_traces.complete",
  NODE_OBSERVABILITY_DB_SCHEMA_COMPLETE:
    "feature.node_observability_db_schema.complete",
  NODE_DEPLOY_STATE_COMPLETE: "feature.node_deploy_state.complete",
  NODE_WORKLOAD_DEPLOY_COMPLETE: "feature.node_workload_deploy.complete",
  NODE_OPERATIONS_READ_COMPLETE: "feature.node_operations_read.complete",
  VCS_FLIGHT_REQUEST_COMPLETE: "feature.vcs_flight.request_complete",
  VCS_MERGE_REQUEST_COMPLETE: "feature.vcs_merge.request_complete",
  VCS_PUSH_TOKEN_REQUEST_COMPLETE: "feature.vcs_push_token.request_complete",
  VCS_REVIEW_REQUEST_COMPLETE: "feature.vcs_review.request_complete",
  VCS_RUN_CI_REQUEST_COMPLETE: "feature.vcs_run_ci.request_complete",

  // Adapter Events
  ADAPTER_LITELLM_COMPLETION_RESULT: "adapter.litellm.completion_result",
  ADAPTER_LITELLM_STREAM_RESULT: "adapter.litellm.stream_result",
  ADAPTER_LITELLM_USAGE_ERROR: "adapter.litellm.usage_error",
  ADAPTER_MIMIR_ERROR: "adapter.mimir.error",
  ADAPTER_TAVILY_ERROR: "adapter.tavily.error",
  ADAPTER_LANGGRAPH_INPROC_ERROR: "adapter.langgraph_inproc.error",
  ADAPTER_GIT_LS_FILES_ERROR: "adapter.git_ls_files.error",
  ADAPTER_GIT_LS_FILES_LIST: "adapter.git_ls_files.list",
  ADAPTER_RIPGREP_ERROR: "adapter.ripgrep.error",
  ADAPTER_RIPGREP_SEARCH: "adapter.ripgrep.search",
  ADAPTER_RIPGREP_OPEN: "adapter.ripgrep.open",
  ADAPTER_TIGERBEETLE_ERROR: "adapter.tigerbeetle.error",

  // Ledger Domain
  LEDGER_ALLOCATIONS_UPDATED: "ledger.allocations_updated",
  LEDGER_REVIEW_SUBJECT_OVERRIDES_UPDATED:
    "ledger.review_subject_overrides_updated",
  LEDGER_POOL_COMPONENT_RECORDED: "ledger.pool_component_recorded",
  LEDGER_IDENTITY_RESOLVED_AT_READ: "ledger.identity_resolved_at_read",
  LEDGER_FINALIZE_SUBMITTED: "ledger.finalize_submitted",
  LEDGER_FINALIZE_NO_POLLERS: "ledger.finalize_no_pollers",
  LEDGER_COLLECT_TRIGGERED: "ledger.collect_triggered",

  // BYO-AI Auth Domain
  BYO_AUTH_DEVICE_CODE_COMPLETE: "byo_auth.device_code.complete",
  BYO_AUTH_EXCHANGE_COMPLETE: "byo_auth.exchange.complete",
  ADAPTER_OPENAI_DEVICE_AUTH_ERROR: "adapter.openai_device_auth.error",

  // Scheduling Domain
  SCHEDULE_CREDIT_GATE_REJECTED: "schedules.credit_gate_rejected",
  SCHEDULE_DETAIL_READ: "schedules.detail_read",
  SCHEDULE_HISTORY_READ: "schedules.history_read",
  KNOWLEDGE_MERGE_CHECK_COMPLETE: "knowledge.merge_check.complete",
  KNOWLEDGE_CONTRIBUTION_DIFF_COMPLETE: "knowledge.contribution_diff.complete",
  AI_THREAD_READ: "ai.thread_read",

  // Governance Domain
  GOVERNANCE_SYNC_COMPLETE: "governance.sync.complete",

  // Sandbox Execution Events
  SANDBOX_EXECUTION_STARTED: "sandbox.execution.started",
  SANDBOX_EXECUTION_COMPLETE: "sandbox.execution.complete",

  // Treasury Domain
  TREASURY_SNAPSHOT_COMPLETE: "feature.treasury_snapshot.complete",
  TREASURY_CONFIG_MISSING: "feature.treasury_snapshot.config_missing",

  // Signal Execution Domain
  SIGNAL_EXECUTION_COMPLETE: "feature.signal_execution.complete",
  SIGNAL_DISPATCH_SKIPPED: "feature.signal_dispatch.skipped",
  ADAPTER_EVM_RPC_ERROR: "adapter.evm_rpc.error",

  // Review Domain
  REVIEW_COMPLETE: "feature.review.complete",
  ADAPTER_GITHUB_REVIEW_ERROR: "adapter.github_review.error",

  // Invariant Warnings
  INV_PROVIDER_META_MODEL_MISSING: "inv_provider_meta_model_missing",
  INV_MODELS_CONTRACT_VALIDATION_FAILED:
    "inv_models_contract_validation_failed",

  // Error Codes
  AI_MODELS_CACHE_FETCH_FAILED: "ai.models_cache_fetch_failed",
  AI_CHAT_STREAM_FINALIZATION_LOST: "ai.chat_stream_finalization_lost",
  MODEL_VALIDATION_FAILED: "model_validation_failed",

  // Test Events
  TEST_EVENT: "TEST_EVENT",

  // Langfuse Lifecycle (per OBSERVABILITY.md#langfuse-integration)
  LANGFUSE_TRACE_CREATED: "langfuse.trace_created",
  LANGFUSE_TRACE_COMPLETED: "langfuse.trace_completed",

  // Poly trade capability lifecycle (shipped PR #900 CP4.25, pre-existing
  // inline strings migrated to the registry in CP4.3e observability pass)
  POLY_TRADE_CAPABILITY_TEST_MODE: "poly.trade.capability.test_mode",
  POLY_TRADE_CAPABILITY_UNAVAILABLE: "poly.trade.capability.unavailable",
  POLY_TRADE_CAPABILITY_ENV_OK: "poly.trade.capability.env_ok",
  POLY_TRADE_CAPABILITY_READY: "poly.trade.capability.ready",
  POLY_COPY_TRADE_EXECUTE: "poly.copy_trade.execute",

  // Poly copy-trade mirror (task.0315 Phase 1 — emitted only on poly node)
  POLY_MIRROR_POLL_SINGLETON_CLAIM: "poly.mirror.poll.singleton_claim",
  POLY_MIRROR_POLL_STOPPED: "poly.mirror.poll.stopped",
  POLY_MIRROR_POLL_TICK_ERROR: "poly.mirror.poll.tick_error",
  POLY_MIRROR_POLL_SKIPPED: "poly.mirror.poll.skipped",
  POLY_MIRROR_POLL_BOOT_FAILED: "poly.mirror.poll.boot_failed",
  // Target-set reconciler (bug.0338 fix — separate from the ledger reconciler
  // below which walks CLOB order status). Ticks every 30s, diffs the active
  // target set against running per-target polls, starts/stops as needed.
  POLY_MIRROR_TARGETS_RECONCILE_TICK: "poly.mirror.targets.reconcile.tick",
  POLY_MIRROR_TARGETS_RECONCILE_TICK_ERROR:
    "poly.mirror.targets.reconcile.tick_error",
  POLY_MIRROR_TARGETS_RECONCILE_STOPPED:
    "poly.mirror.targets.reconcile.stopped",
  // Ledger reconciler (task.0323 §2)
  POLY_MIRROR_RECONCILE_SINGLETON_CLAIM:
    "poly.mirror.reconcile.singleton_claim",
  POLY_MIRROR_RECONCILE_STOPPED: "poly.mirror.reconcile.stopped",
  POLY_MIRROR_RECONCILE_TICK_ERROR: "poly.mirror.reconcile.tick_error",
  POLY_MIRROR_SOURCE_ERROR: "poly.mirror.source_error",
  POLY_MIRROR_DECISION: "poly.mirror.decision",
  POLY_WALLET_WATCH_FETCH: "poly.wallet_watch.fetch",
  POLY_WALLET_WATCH_NORMALIZE_ERROR: "poly.wallet_watch.normalize_error",
  POLY_WALLET_WATCH_WS_HEARTBEAT: "poly.wallet_watch.ws.heartbeat",
  POLY_WALLET_BALANCE_POLYGON_READ_FAILED:
    "poly.wallet.balance.polygon_read_failed",
  POLY_WALLET_BALANCE_OPEN_ORDERS_FAILED:
    "poly.wallet.balance.open_orders_failed",
  POLY_WALLET_OVERVIEW_COMPLETE: "feature.poly_wallet_overview.complete",
  POLY_WALLET_EXECUTION_COMPLETE: "feature.poly_wallet_execution.complete",
  POLY_WALLET_ROTATE_CLOB_CREDS_COMPLETE:
    "poly.wallet.rotate_clob_creds.complete",
  ADAPTER_ORDER_LEDGER_SNAPSHOT_ERROR: "adapter.order_ledger.snapshot_error",

  // Poly reconciler not-found branch (task.0328 CP2)
  // Emitted at debug when a row is within the grace window.
  POLY_RECONCILER_NOT_FOUND: "poly.reconciler.not_found",
  // Emitted at info when a stale row is promoted to canceled.
  POLY_RECONCILER_NOT_FOUND_UPGRADE: "poly.reconciler.not_found_upgrade",
} as const;

export type EventName = (typeof EVENT_NAMES)[keyof typeof EVENT_NAMES];

// ============================================================================
// Base Field Enforcement (for logEvent() helper)
// ============================================================================

/**
 * Required base fields for all events.
 * reqId is ALWAYS required; routeId required for HTTP request events.
 */
export interface EventBase {
  reqId: string;
  routeId?: string;
}
