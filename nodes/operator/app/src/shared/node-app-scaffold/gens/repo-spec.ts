// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@shared/node-app-scaffold/gens/repo-spec`
 * Purpose: Render a new node's `.cogni/repo-spec.yaml` — the web3-anchored identity + governance
 *   doc — so the operator can author a node-formation PR carrying the node's own identity instead of
 *   cloning the template's.
 * Scope: Pure transformer over server-verified DAO addresses + identity. `scope_id` is derived from
 *   `node_id` (uuidv5), never passed; `scope_key` defaults to `default`; payments stay
 *   `pending_activation` (formation is governance-only).
 * Invariants: REPO_SPEC_IS_IDENTITY_SSOT — `node_id` is the single identity authority. SCOPE_ID_IS_DERIVED
 *   — `scope_id = uuidv5("default", node_id)`, matching `features/nodes/repo-spec-builder`. FORMATION_IS_GOVERNANCE_ONLY.
 *   TEMPLATE_SPEC_SHAPE — minting should be value substitution against the node-template repo-spec,
 *   not a thinner generated replacement. BORN_REVIEWABLE — the template's default review `gates:`
 *   MUST remain. EPOCH_ACTIVE_BY_DEFAULT — the template's `activity_ledger:` block MUST remain so
 *   ledger ingest schedules are synthesized by @cogni/repo-spec. NO_LEGACY_DEPLOYMENT_BLOCK
 *   (task.5411) — the minted spec carries NO `deployment:` block; a node's workloads live in its own
 *   `.cogni/workloads/*.yaml` (rendered by gens/workload-manifest) and its secrets in the node's
 *   `.cogni/secrets-catalog.yaml`. The spec carries no `secret_refs` (retired, bug.5254; the
 *   schema refuses it).
 * Side-effects: none — pure function, no IO, no env.
 * Links: Cogni-DAO/node-template:.cogni/repo-spec.yaml, src/features/nodes/repo-spec-builder.ts, https://node-template.cognidao.org/knowledge/node-ci-sovereignty, task.5092, task.5079
 * @public
 */

import { v5 as uuidv5 } from "uuid";

import type { NodeKnowledgeRemote } from "../knowledge-remote";

export interface RenderRepoSpecInput {
  readonly slug: string;
  readonly repoOwner: string;
  readonly nodeId: string;
  readonly chainId: number;
  readonly daoContract?: string | undefined;
  readonly pluginContract?: string | undefined;
  readonly signalContract?: string | undefined;
  readonly tokenContract?: string | undefined;
  readonly knowledgeRemote?: NodeKnowledgeRemote | undefined;
  /**
   * One-line node mission (`intent.mission`) — the north-star the cognition
   * substrate surfaces at session start. Formation has no UI to capture this
   * yet, so a starter seed is emitted by default for the launch agent to refine.
   */
  readonly mission?: string | undefined;
  /**
   * `activity_ledger.approvers`: the wallets that administer this node (task.5494). The node-admin
   * sync turns them into OpenFGA `node:<id>#admin`. The mint passes the spawner's wallet. At least
   * one valid EVM address is required: an empty list would mint a node nobody can administer.
   */
  readonly approvers: readonly string[];
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function renderApprovers(approvers: readonly string[]): string {
  if (approvers.length === 0) {
    throw new Error("renderRepoSpec requires at least one approver wallet");
  }
  for (const wallet of approvers) {
    // Also keeps the YAML scalar safe: only `0x` + 40 hex chars reach the template.
    if (!EVM_ADDRESS.test(wallet)) {
      throw new Error("renderRepoSpec approver is not an EVM address");
    }
  }
  return approvers.map((wallet) => `    - "${wallet}"`).join("\n");
}

/** uuidv5 of the scope key under the node_id namespace — matches `repo-spec-builder`'s derivation. */
function deriveScopeId(nodeId: string): string {
  return uuidv5("default", nodeId);
}

/**
 * Starter `intent.mission` for a freshly-minted node: a refine-me seed so every
 * new node ships with a mission the launch agent narrows in `.cogni/repo-spec.yaml`
 * (and a matching `<slug>-agent-orientation` hub entry it refines as the repo grows).
 */
function starterMission(slug: string): string {
  return `Define ${slug}'s one-line mission here — refine in .cogni/repo-spec.yaml (surfaced at session start).`;
}

/** Render `.cogni/repo-spec.yaml` for a freshly-formed node (pending payment activation). */
export function renderRepoSpec(input: RenderRepoSpecInput): string {
  const scopeId = deriveScopeId(input.nodeId);
  const daoLines = [
    input.daoContract ? `  dao_contract: "${input.daoContract}"` : undefined,
    input.pluginContract
      ? `  plugin_contract: "${input.pluginContract}"`
      : undefined,
    input.signalContract
      ? `  signal_contract: "${input.signalContract}"`
      : undefined,
    input.tokenContract
      ? `  token_contract: "${input.tokenContract}"`
      : undefined,
    `  chain_id: "${input.chainId}"`,
    // Governance proposal-UI host for the PR-review `/propose/merge` deep-link.
    // Shared, env-agnostic — NOT the node's own app URL.
    `  base_url: "https://proposal.cognidao.org"`,
  ]
    .filter((l): l is string => l !== undefined)
    .join("\n");

  const sourceRef = `${input.repoOwner}/${input.slug}`;
  // YAML double-quoted scalar: collapse any embedded quotes so the spec stays parseable.
  const mission = (input.mission ?? starterMission(input.slug)).replace(
    /"/g,
    "'"
  );

  return `# Node Template — repo-spec
#
# Identity for the hub's node-template deployment; node_id MUST match
# infra/catalog/node-template.yaml. Forks renaming this scaffold MUST
# regenerate both UUIDs:
#   node_id:  openssl rand -hex 16 | sed 's/\\(.\\{8\\}\\)\\(.\\{4\\}\\)\\(.\\{4\\}\\)\\(.\\{4\\}\\)\\(.\\{12\\}\\)/\\1-\\2-\\3-\\4-\\5/'
#   scope_id: uuidv5(node_id, "default")
# See https://cognidao.org/knowledge/identity-keys-no-overload, https://node-template.cognidao.org/knowledge/node-tenancy-isolation.

schema_version: "0.1.4"

node_id: "${input.nodeId}"
scope_id: "${scopeId}"
scope_key: "default"

intent:
  name: ${input.slug}
  mission: "${mission}"

governance:
${daoLines}

${input.knowledgeRemote ? renderKnowledgeBlock(input.knowledgeRemote) : ""}

# App-tier workloads live in .cogni/workloads/*.yaml (story.5137): the operator's
# node-deploy verb reads them at the deployed sha. The \`cogni-node-app-v1\` profile
# secrets are supplied automatically. Declare a secret BEYOND the profile once, in
# .cogni/secrets-catalog.yaml, with \`workloads\` naming the services that receive it
# (names only; values live in OpenBao). This file has no secret list: \`secret_refs\`
# is retired and the schema refuses it.

# State substrate is declared separately from app compute. New nodes start on
# bounded shared Postgres and graduate to a dedicated provider-VM cell only
# through the platform's measured isolation policy.
state:
  database:
    environments:
      candidate-a: { tier: shared, budget_profile: shared-default-v1 }
      preview: { tier: shared, budget_profile: shared-default-v1 }
      production: { tier: shared, budget_profile: shared-default-v1 }

# Activity ledger ingestion + approver allowlist.
# \`approvers\` gates the \`(admin)/\` route group and write routes under
# \`/api/v1/attribution/*\`, and they are the node's admins in the operator
# (the node-admin sync). Minted with the spawner's wallet.
activity_ledger:
  epoch_length_days: 7
  approvers:
${renderApprovers(input.approvers)}
  activity_sources:
    github:
      attribution_pipeline: cogni-v0.0
      source_refs: ["${sourceRef}"]
      excluded_logins: ["cogni-operator[bot]"]

payments:
  status: pending_activation

# Token distributions — activate after verifying DAO-controlled minted inventory.
distributions:
  status: pending_activation

# Born-reviewable default gates. When this node is minted as a single-node fork
# (node-at-root, no \`nodes:\` registry) the operator's review path runs these gates
# against the repo-root \`.cogni/rules/\` below. The mint (\`renderRepoSpec\`) re-emits
# this same block onto the minted repo's identity spec — keep the two in lockstep.
# Gate set coordinated with the operator review path (Lane A). Tune per node.
gates:
  - type: review-limits
    id: review_limits
    with:
      max_changed_files: 50
      max_total_diff_kb: 1500
  - type: ai-rule
    with:
      rule_file: pr-syntropy-coherence.yaml
  - type: ai-rule
    with:
      rule_file: patterns-and-docs.yaml
  - type: ai-rule
    with:
      rule_file: repo-goal-alignment.yaml
`;
}

function renderKnowledgeBlock(remote: NodeKnowledgeRemote): string {
  return `knowledge:
  database: "${remote.database}"
  remote:
    provider: dolthub
    owner: "${remote.owner}"
    repo: "${remote.repo}"
    url: "${remote.url}"
    custody: cogni-owned`;
}
