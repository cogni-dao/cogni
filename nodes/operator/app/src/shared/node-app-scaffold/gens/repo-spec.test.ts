// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@shared/node-app-scaffold/gens/repo-spec`
 * Purpose: Pin BORN_REVIEWABLE — the minted `.cogni/repo-spec.yaml` must carry the default review
 *   gates, and the ai-rule filenames must match the external node-template's inherited rules — and
 *   NO_LEGACY_DEPLOYMENT_BLOCK: the minted spec carries no `deployment:` block; workloads live in
 *   `.cogni/workloads/*.yaml` (task.5411).
 * Scope: Pure unit test over `renderRepoSpec` output; does not exercise the mint network path.
 * Invariants: minted spec has gates, has no `nodes:` registry (single-node-fork signal), and its
 *   ai-rule `rule_file`s match the template contract.
 * Side-effects: none.
 * Links: src/shared/node-app-scaffold/gens/repo-spec, infra/catalog/node-template.yaml
 * @public
 */

import {
  COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS,
  hasDeclaredNodeDeployment,
  parseRepoSpec,
  RETIRED_SECRET_REFS_MESSAGE,
  resolveRuntimeProfileSecretRefs,
} from "@cogni/repo-spec";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { renderRepoSpec } from "./repo-spec";

const TEMPLATE_RULE_FILES = [
  "pr-syntropy-coherence.yaml",
  "patterns-and-docs.yaml",
  "repo-goal-alignment.yaml",
];

const SPAWNER_WALLET = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";
const TEMPLATE_DEFAULT_APPROVER = "0x070075F1389Ae1182aBac722B36CA12285d0c949";

const rendered = renderRepoSpec({
  slug: "my-node",
  repoOwner: "cogni-dao-test",
  nodeId: "11111111-2222-4333-8444-555555555555",
  chainId: 8453,
  approvers: [SPAWNER_WALLET],
  daoContract: "0x1111111111111111111111111111111111111111",
  pluginContract: "0x2222222222222222222222222222222222222222",
  signalContract: "0x3333333333333333333333333333333333333333",
  tokenContract: "0x4444444444444444444444444444444444444444",
  knowledgeRemote: {
    database: "knowledge_my_node",
    owner: "cogni-dao-test",
    repo: "my-node",
    url: "https://doltremoteapi.dolthub.com/cogni-dao-test/my-node",
  },
});

interface ParsedGate {
  type: string;
  with?: { rule_file?: string };
}
interface ParsedSpec {
  node_id: string;
  intent?: { name: string; mission?: string };
  activity_ledger?: {
    epoch_length_days: number;
    approvers: string[];
    activity_sources: {
      github?: {
        attribution_pipeline: string;
        source_refs: string[];
        excluded_logins?: string[];
      };
    };
  };
  knowledge?: {
    database: string;
    remote: {
      provider: string;
      owner: string;
      repo: string;
      url: string;
      custody: string;
    };
  };
  payments: { status: string };
  distributions: { status: string };
  gates?: ParsedGate[];
  nodes?: unknown;
}

describe("renderRepoSpec — BORN_REVIEWABLE", () => {
  const spec = parseYaml(rendered) as ParsedSpec;
  const gates = spec.gates ?? [];

  it("is parseable identity + governance YAML", () => {
    expect(spec.node_id).toBe("11111111-2222-4333-8444-555555555555");
    expect(spec.intent?.name).toBe("my-node");
    expect(spec.payments.status).toBe("pending_activation");
    expect(spec.distributions.status).toBe("pending_activation");
  });

  it("emits a starter intent.mission seed for the launch agent to refine", () => {
    expect(spec.intent?.mission).toBeTruthy();
    expect(spec.intent?.mission).toContain("my-node");
  });

  it("honours an explicit mission when provided", () => {
    const withMission = parseYaml(
      renderRepoSpec({
        slug: "my-node",
        repoOwner: "cogni-dao-test",
        nodeId: "11111111-2222-4333-8444-555555555555",
        chainId: 8453,
        approvers: [SPAWNER_WALLET],
        mission: "Mirror Polymarket copy-trades for the DAO.",
      })
    ) as ParsedSpec;
    expect(withMission.intent?.mission).toBe(
      "Mirror Polymarket copy-trades for the DAO."
    );
  });

  it("keeps the node-template activity ledger so epoch ingest is active", () => {
    expect(spec.activity_ledger).toMatchObject({
      epoch_length_days: 7,
      activity_sources: {
        github: {
          attribution_pipeline: "cogni-v0.0",
          source_refs: ["cogni-dao-test/my-node"],
          excluded_logins: ["cogni-operator[bot]"],
        },
      },
    });
    // Approvers are the spawner's wallet, not the template default (task.5494).
    expect(spec.activity_ledger?.approvers).toEqual([SPAWNER_WALLET]);
  });

  it("emits the default review gates so minted nodes are born-reviewable", () => {
    const types = gates.map((g) => g.type);
    expect(types).toContain("review-limits");
    expect(types.filter((t) => t === "ai-rule").length).toBeGreaterThanOrEqual(
      1
    );
  });

  it("emits a parseable Cogni-owned DoltHub knowledge remote", () => {
    expect(() => parseRepoSpec(rendered)).not.toThrow();
    expect(spec.knowledge).toEqual({
      database: "knowledge_my_node",
      remote: {
        provider: "dolthub",
        owner: "cogni-dao-test",
        repo: "my-node",
        url: "https://doltremoteapi.dolthub.com/cogni-dao-test/my-node",
        custody: "cogni-owned",
      },
    });
  });

  it("has NO `nodes:` registry — resolves as a single-node fork", () => {
    expect(spec.nodes).toBeUndefined();
  });

  it("references the external node-template ai-rule set", () => {
    const ruleFiles = gates
      .filter((g) => g.type === "ai-rule")
      .map((g) => g.with?.rule_file)
      .filter((rf): rf is string => typeof rf === "string");
    expect(ruleFiles).toEqual(TEMPLATE_RULE_FILES);
  });
});

describe("renderRepoSpec — NO_LEGACY_DEPLOYMENT_BLOCK (task.5411)", () => {
  const parsed = parseRepoSpec(rendered);

  it("mints no deployment: block (workloads live in .cogni/workloads)", () => {
    expect(hasDeclaredNodeDeployment(parsed)).toBe(false);
    expect(rendered).not.toMatch(/^deployment:/m);
  });

  it("carries no secret list; the profile supplies the full contract", () => {
    expect(rendered).not.toMatch(/^\s*secret_refs:/m);
    expect(rendered).not.toContain("EVM_RPC_URL");
    expect(
      resolveRuntimeProfileSecretRefs({
        runtimeProfile: "cogni-node-app-v1",
      }).map((ref) => ref.key)
    ).toEqual([...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS]);
  });

  it("tells a new node to use the catalog; the schema refuses secret_refs", () => {
    expect(rendered).toContain(".cogni/secrets-catalog.yaml");
    expect(() =>
      parseRepoSpec(`${rendered}\nsecret_refs:\n  - key: EXTRA_KEY\n`)
    ).toThrow(RETIRED_SECRET_REFS_MESSAGE);
  });
});

describe("renderRepoSpec — SPAWNER_IS_FIRST_APPROVER (task.5494)", () => {
  const spec = parseYaml(rendered) as ParsedSpec;

  it("writes the given approvers and not the template default", () => {
    expect(spec.activity_ledger?.approvers).toEqual([SPAWNER_WALLET]);
    expect(rendered).not.toContain(TEMPLATE_DEFAULT_APPROVER);
  });

  it("writes every approver in order", () => {
    const second = "0x2222222222222222222222222222222222222222";
    const two = parseYaml(
      renderRepoSpec({
        slug: "my-node",
        repoOwner: "cogni-dao-test",
        nodeId: "11111111-2222-4333-8444-555555555555",
        chainId: 8453,
        approvers: [SPAWNER_WALLET, second],
      })
    ) as ParsedSpec;
    expect(two.activity_ledger?.approvers).toEqual([SPAWNER_WALLET, second]);
  });

  it("round-trips through the real repo-spec parser", () => {
    expect(parseRepoSpec(rendered).activity_ledger?.approvers).toEqual([
      SPAWNER_WALLET,
    ]);
  });

  it("refuses to mint a node nobody can administer, or a non-address approver", () => {
    const base = {
      slug: "my-node",
      repoOwner: "cogni-dao-test",
      nodeId: "11111111-2222-4333-8444-555555555555",
      chainId: 8453,
    };
    expect(() => renderRepoSpec({ ...base, approvers: [] })).toThrow(
      /at least one approver/
    );
    expect(() =>
      renderRepoSpec({ ...base, approvers: ['0x1"\nevil: true'] })
    ).toThrow(/not an EVM address/);
  });
});
