# api · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derek @core-dev
- **Last reviewed:** 2026-10-31
- **Status:** draft

## Purpose

HTTP API endpoints using Next.js App Router. Contract-validated entry points that delegate to feature services.

## Pointers

- [App AGENTS.md](../AGENTS.md)
- [Architecture](https://node-template.cognidao.org/knowledge/hexagonal-layering-contract)
- [Feature Development Guide](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/guides/feature-development.md)

## Boundaries

```json
{
  "layer": "app",
  "may_import": ["features", "contracts", "shared"],
  "must_not_import": [
    "adapters/server",
    "adapters/worker",
    "core",
    "ports",
    "components"
  ]
}
```

## Public Surface

- **Exports:** none
- **Routes (if any):**
  - `/api/v1/nodes/[id]/deploy-state` [GET] — node.flight-gated deploy probes, allocated leases/orphans, bounded all-state receipts and optional exact `cogniKey`/`environment` lookup. Independent ledger/native coverage; public Akash state never proves handle-bearing closure.
  - `/api/v1/deploy/workloads/releases/[releaseId]` [GET] — one release's derived state (queued|deploying|active|parked|superseded|failed), park reason, lead-time timestamps and attempt step timelines; same per-env gate as `/deploy/workloads` GET, other node/env releases are 404 (task.5400)
  - `/api/v1/deploy/databases/reset` [POST] — one control to reset a node's CANDIDATE database (story.5036 slice 2): `{nodeId, env}`, `env` must be `candidate-a` (else 422 `env_not_resettable`, nothing written); records a NEW release of the serving `app` sha carrying a reset request (`MIGRATION_RESET_REQUEST_ID=<releaseId>`) through the one release writer; same per-env gate as `/deploy/workloads` POST (`node.flight` OR `node.manage_envs`); 409 `reset_unsupported` unless the node's repo-spec at the serving sha declares `state.database.reset: supported`, and for the operator node until cohort 0b; 409 `reset_blocked_test_envs` while the node holds an open test env; 429 `reset_rate_limited` within 10 min of the last reset; explicit-only (design v12): no binding resets on divergence; logs `deploy.database.reset_requested`
  - `/api/v2/test-envs` [POST], `/api/v2/test-envs/{id}` [GET, DELETE] — per-dev TEST ENVS on candidate-a (story.5159): a throwaway copy of a node's `app` at one SHA under its own workload key `te<6 letters>` and host, never queued behind or superseding another lane; 202 `{testEnvId, host, state}`, read `{state, host, requestedAt, readyAt, readyMs, expiresAt}`, DELETE closes it; same per-env gate as `/deploy/workloads` POST (`node.flight` OR `node.manage_envs`); cap 5 per node (409 `test_env_cap`); 4 h TTL. `proxy.ts` is untouched: handlers authenticate as v1 handlers do
  - `/api/v1/deploy/workloads/lanes` [GET] — queue awareness + KPIs per `{node, env, workload}` lane: serving release, in-flight release (state, attempts, who recorded it), trailing-24h superseded/parked history (who replaced whom), release success ratio, lead p50/p90 and supersede count (24h, 7d); read-only, same per-env gate as `/deploy/workloads` GET (task.5479, bug.5621)
  - `/api/v1/deploy/maintenance-cancel` [POST] — target-node env-manager-gated cancellation of unchanged unexecuted candidate intent; exact Git preconditions, no runtime mutation
  - `/api/v1/nodes/[id]/observability/langfuse/api/public/v2/observations` [GET] — developer-gated native Langfuse observation reads with independent receipt ownership, bounded native pagination and privacy projection
  - `/api/auth/[...nextauth]` [GET, POST]
  - `/api/setup/verify` [POST] - DAO formation verification
  - `/api/v1/nodes` [GET, POST] - managed-node registry: list owner's nodes + create a new registration
  - `/api/v1/dashboard/nodes` [GET] - authenticated principal's display-safe node operations overview (owner-scoped in v0)
  - `/api/v1/nodes/[id]` [GET, PATCH] - read + state-machine-aware update of a registered node row
  - `/api/v1/nodes/[id]/developers` [POST] - owner-gated approve/reject for registered agent developer flight authority
  - `/api/v1/nodes/[id]/reconcile-merge-queue` [POST] - env-manager-gated convergence of a node repo's live merge queue to the git-owned operator policy
  - `/api/v1/nodes/[id]/launch-pack` [GET] - owner-gated AI-assistant handoff for post-publish node launch
  - `/api/v1/nodes/[id]/launch-pack/v2` [GET] - owner-gated successor handoff with maintained canonical guidance; the legacy route retains its published metadata
  - `/api/v1/nodes/[id]/publish` [POST] - mints the node repo, opens the submodule deployment PR, advances dao_formed → published
  - `/api/v1/nodes/[id]/activate-distributions` [POST] - terminal owner/developer-gated repo-spec PR; verifies distributor ownership/token and paired CAS publishing authority before recording active
  - `/api/v1/nodes/[id]/distributions-status` [GET] - owner/developer-gated read of the git-plane activation record (repo-spec main + open/merged activation PR + distributor addresses)
  - `/api/v1/nodes/[id]/reset-dao` [POST] - owner-only destructive reset of a node's DAO record (clears dao/token, status -> dao_pending) so it can be re-formed
  - `/api/v1/nodes/[id]/observability/db/schema` [GET] - developer-gated (`node.flight`) read of a node's APPLIED migration state per `?env=`, from operator-held deployment metadata reported by the node's own migrator; distinguishes `never_reported` from reported-with-zero. The operator never queries a node database.
  - `/api/v1/deploy/infra-reconcile` [POST] - operator-node-only infra reconcile through the operator GitHub App; preserves the requested lane's deployed app source pin. `preview` is env-manager-gated (`node.manage_envs`), `production`/`candidate-a` production-promoter-gated
  - `/api/internal/billing/ingest` [POST] - LiteLLM generic_api callback receiver (bearer auth, Docker-internal only)
  - `/api/internal/ops/governance/schedules/sync` [POST] - deploy-time governance sync trigger (bearer auth)
  - `/api/v1/chat/completions` [POST] - OpenAI-compatible chat completions (streaming + non-streaming, `cogni_status` extension); see [completions spec](https://node-template.cognidao.org/knowledge/chat-completions-api)
  - `/api/v1/ai/chat` [POST] - streaming chat with server-authoritative thread persistence
  - `/api/v1/activity` [GET]
  - `/api/v1/citations/[id]` [GET] - depth-1 citation links for a knowledge or work-item endpoint, each with this side's `label` and `tone` from the published citation definitions (bug.0011)
  - `/api/v1/public/attribution/epochs` [GET] - closed epochs list (public, no auth)
  - `/api/v1/public/attribution/epochs/[id]/user-projections` [GET] - closed epoch user projections (public)
  - `/api/v1/public/attribution/epochs/[id]/claimants` [GET] - closed epoch claimant attribution (public)
  - `/api/v1/public/attribution/epochs/[id]/statement` [GET] - epoch statement (public)
  - `/api/v1/attribution/epochs` [GET] - all epochs (SIWE auth)
  - `/api/v1/attribution/epochs/[id]/activity` [GET] - epoch activity events (SIWE auth)
  - `/api/v1/attribution/epochs/[id]/claimants` [GET] - claimant-aware finalized attribution (SIWE auth)
  - `/api/v1/attribution/epochs/[id]/user-projections` [GET, PATCH=410] - read per-user unsigned projections; edits are deprecated
  - `/api/v1/attribution/epochs/[id]/review-subject-overrides` [GET, PATCH, DELETE] - review-time subject overrides (SIWE + approver)
  - `/api/v1/attribution/epochs/[id]/pool-components` [POST] - record pool component (SIWE + approver)
  - `/api/v1/users/me` [GET, PATCH] - current profile
  - `/api/v1/users/me/ownership` [GET] - current ownership summary derived from linked identities
  - `/api/v1/work/summaries` [GET] - one bounded summary page, auth + logging + the published `handleWorkSummariesRequest` (task.0056); limit default 25, max 100
  - `/api/v1/work/board` [GET] - first page (<=20) of each visible board column, auth + logging + the published `handleWorkBoardRequest` (task.0056)
  - `/api/v1/metrics/**` [GET, POST compute] - goal-metric reads (list, detail, `goals`, ranged `/history`, exact `/observations/[id]`, `/subjects/[id]`, live `/compute`); each route is auth + logging + `metricHandlers()` from `_facades/metrics.server.ts`, which binds the published `@cogni-dao/metrics/http` core (story.0021)
  - `/api/v1/work/items` [GET, POST] - list/create node-local work items (Bearer or SIWE auth)
  - `/api/v1/work/items/[id]` [GET, PATCH, DELETE] - read/update/delete a node-local work item (Bearer or SIWE auth)
  - `/api/v1/work/items/[id]/claims` [POST] - claim an operator work-item execution session (Bearer or SIWE auth)
  - `/api/v1/work/items/[id]/heartbeat` [POST] - refresh the authenticated user's active work-item session
  - `/api/v1/work/items/[id]/pr` [POST] - link branch/PR metadata to the active work-item session and durable work item
  - `/api/v1/work/items/[id]/coordination` [GET] - read current operator coordination state for a work item
  - `/api/v1/agent/access-requests` [GET, POST] — bearer caller lists or requests its own node access.
  - `/api/v1/admin/ai-access` [GET, POST, DELETE] and `/preview` [POST] — node-admin gated AI access decisions and preview.
  - `/api/v1/agent/register` [POST] - unauthenticated machine actor registration (returns Bearer API key)
  - `/api/v1/agent/credentials/{upgrade,rotate,confirm,revoke}` [POST] - handlers in `agent/credentials/`; package entrypoint `@cogni-dao/agent-grants/credentials`
  - `/api/v1/agent/runs` [GET] - machine-authenticated run list
  - `/api/v1/agent/runs/[runId]/stream` [GET] - machine-authenticated run stream SSE
  - `/api/v1/knowledge/contributions/[id]/commits` [GET, POST] - list/append authenticated contribution branch commits
  - `/api/v1/knowledge/contributions/[id]/merge-check` [POST] - authenticated admitted native conflict check of immutable committed roots; does not merge or grant merge authority
- `/api/v1/knowledge/domains/[domain]` [GET, PATCH, DELETE] — bearer/session principal, immutable ID, partial metadata patch, delete only empty non-baseline domains; domain operations retain private admission.
- Fixed service target `scheduler-worker-custodied-routing` on `/api/v1/deploy/infra-reconcile`: own-production custodian only; additive Git publication or receipt rollback; publication is not rollout proof.
- **Files considered API:** v1/_/route.ts, admin/_/route.ts

## Responsibilities

- This directory **does**: validate HTTP requests/responses with contracts; delegate to features
- This directory **does not**: contain business logic, direct port usage, or data transformations

## Usage

```bash
curl -X POST http://localhost:3000/api/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model": "gpt-4o", "messages": [{"role": "user", "content": "Hello"}]}'
```

## Standards

- All routes must validate with contract schemas
- Parse input before processing, parse output before responding
- Use NextResponse for consistent HTTP responses

## Dependencies

- **Internal:** contracts (for validation), shared (for types)
- **External:** next (NextResponse)

## Change Protocol

- Update this file when **Routes** change
- Bump **Last reviewed** date
- Ensure contract tests pass

## Notes

- v1 API prefix for versioned product routes
