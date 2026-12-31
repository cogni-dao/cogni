// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/unit/features/nodes/launch-pack`
 * Purpose: Unit tests for the AI-assistant launch handoff packet.
 * Scope: Pure builder, canonical reference fixtures, and credential-realm instructions.
 * Side-effects: none
 * Links: src/features/nodes/launch-pack.ts
 * @public
 */

import { describe, expect, it } from "vitest";

import { nodeLaunchPackOperation } from "@/contracts/nodes.launch-pack.v1.contract";
import { nodeLaunchPackV2Operation } from "@/contracts/nodes.launch-pack.v2.contract";
import {
  buildNodeLaunchPack,
  buildNodeLaunchPackV2,
  candidateUrlForSlug,
  NODE_LAUNCH_PACK_KNOWLEDGE_ID,
  NODE_STARTER_SHELF_IDS,
  nodeRepoUrlForSlug,
  ownerFromGithubPrUrl,
} from "@/features/nodes/launch-pack";

describe("candidateUrlForSlug", () => {
  it("uses the candidate-a node host convention", () => {
    expect(candidateUrlForSlug("atlas")).toBe(
      "https://atlas-test.cognidao.org"
    );
  });
});

describe("ownerFromGithubPrUrl", () => {
  it("extracts the GitHub owner from a PR URL", () => {
    expect(
      ownerFromGithubPrUrl("https://github.com/cogni-test-org/cogni/pull/1559")
    ).toBe("cogni-test-org");
  });

  it("returns null for absent, invalid, or non-GitHub URLs", () => {
    expect(ownerFromGithubPrUrl(null)).toBeNull();
    expect(ownerFromGithubPrUrl("not a url")).toBeNull();
    expect(
      ownerFromGithubPrUrl("https://gitlab.com/cogni-test-org/cogni/pull/1559")
    ).toBeNull();
  });
});

describe("nodeRepoUrlForSlug", () => {
  it("uses the configured mint owner when present", () => {
    expect(
      nodeRepoUrlForSlug({
        slug: "atlas",
        mintOwner: "cogni-nodes",
        publishPrUrl: "https://github.com/cogni-test-org/cogni/pull/1559",
      })
    ).toBe("https://github.com/cogni-nodes/atlas");
  });

  it("falls back to the parent PR owner when mint owner is absent", () => {
    expect(
      nodeRepoUrlForSlug({
        slug: "atlas",
        mintOwner: undefined,
        publishPrUrl: "https://github.com/cogni-test-org/cogni/pull/1559",
      })
    ).toBe("https://github.com/cogni-test-org/atlas");
  });

  it("returns null when no owner can be recovered", () => {
    expect(
      nodeRepoUrlForSlug({
        slug: "atlas",
        mintOwner: undefined,
        publishPrUrl: null,
      })
    ).toBeNull();
  });
});

describe("buildNodeLaunchPack", () => {
  it("returns prompt + JSON pointers for a published node", () => {
    const pack = buildNodeLaunchPack({
      nodeId: "11111111-1111-4111-8111-111111111111",
      slug: "atlas",
      status: "published",
      operatorOrigin: "https://test.cognidao.org/",
      nodeRepoUrl: "https://github.com/Cogni-DAO/atlas",
      knowledgeRepoUrl: "https://www.dolthub.com/repositories/cogni-dao/atlas",
      publishPrUrl: "https://github.com/Cogni-DAO/cogni/pull/42",
    });

    expect(pack.kind).toBe("cogni.node.launch_pack.v0");
    expect(pack.launchPackUrl).toBe(
      "https://test.cognidao.org/api/v1/nodes/11111111-1111-4111-8111-111111111111/launch-pack"
    );
    expect(() => nodeLaunchPackOperation.output.parse(pack)).not.toThrow();
    expect(pack.knowledgeBlock.id).toBe(NODE_LAUNCH_PACK_KNOWLEDGE_ID);
    expect(pack.knowledgeBlock.url).toBe(
      `https://cognidao.org/knowledge/${NODE_LAUNCH_PACK_KNOWLEDGE_ID}`
    );
    expect(pack.parentDeploymentPrUrl).toBe(
      "https://github.com/Cogni-DAO/cogni/pull/42"
    );
    expect(pack.nodeRepoUrl).toBe("https://github.com/Cogni-DAO/atlas");
    expect(pack.knowledgeRepoUrl).toBe(
      "https://www.dolthub.com/repositories/cogni-dao/atlas"
    );
    expect(pack.prompt).toContain("Launch Cogni node atlas.");
    expect(pack.prompt).toContain(
      "Node repo URL: https://github.com/Cogni-DAO/atlas"
    );
    expect(pack.prompt).not.toContain("Launch pack URL:");
    expect(pack.prompt).not.toContain(pack.launchPackUrl);
    expect(pack.prompt).toContain(
      "Cogni operator endpoint root: https://cognidao.org"
    );
    expect(pack.prompt).toContain(
      "Cogni knowledge block: https://cognidao.org/knowledge/cicd-e2e-required-sequence"
    );
    expect(pack.prompt).toContain(
      "DoltHub knowledge repo: https://www.dolthub.com/repositories/cogni-dao/atlas"
    );
    expect(pack.prompt).toContain("Parent deployment PR:");
    expect(pack.prompt).toContain("Candidate URL:");

    // Identity + goal: a ZERO-privilege external dev who requests branch-push for its own account.
    expect(pack.prompt).toContain(
      "You are the AI developer taking this node from spawned scaffold to first deployed customization."
    );
    expect(pack.prompt).toContain("ZERO privileged GitHub access");
    expect(pack.prompt).toContain("branch-push on the node repo");
    expect(pack.prompt).toContain("style-kit customization");
    expect(pack.prompt).not.toContain(
      ".claude/skills/node-wizard-scorecard/SKILL.md"
    );
    expect(pack.prompt).not.toContain("@node-wizard-scorecard");
    expect(pack.prompt).not.toContain("Its first response");

    expect(pack.prompt).toContain(".env.cogni");
    expect(pack.prompt).toContain("<node-base-url>/api/v1/agent/register");
    expect(pack.prompt).toContain("node-local cognition");
    expect(pack.prompt).toContain("Local Conductor workspace:");
    expect(pack.prompt).toContain(
      "auto-registers this node's `COGNI_NODE_API_KEY` when absent"
    );
    expect(pack.prompt).toContain(
      "saves it in the canonical primary checkout's `.env.cogni`"
    );
    expect(pack.prompt).toContain("symlinks that file into this workspace");
    expect(pack.prompt).toContain("Non-Conductor or manual clone:");
    expect(pack.prompt).toContain("COGNI_OPERATOR_NODE_API_KEY");
    expect(pack.prompt).toContain("COGNI_OPERATOR_API_KEY");
    expect(pack.prompt).toContain("canonical variable wins");
    expect(pack.prompt).toContain("owning operator host");
    expect(pack.prompt).toContain("/api/v1/agent/me");
    expect(pack.prompt).toContain("grantsAvailable:false");
    expect(pack.prompt).toContain("unknown");
    expect(pack.prompt).toContain("never try another key or host on 401/403");
    expect(pack.prompt).toContain("no Langfuse or Grafana keys");
    expect(pack.prompt).toContain("stable user-level Codex cognition hook");
    expect(pack.prompt).toContain("Open `/hooks` once");
    expect(pack.prompt).toContain(
      "later local worktrees reuse the same trusted hook path"
    );

    // DELEGATION, not duplication: the prompt points at the reusable guides for
    // the ordered e2e procedure and must NOT hardcode the operator vcs routes —
    // that is exactly what drifted (run-checks → run-ci). Locking the absence of
    // those paths keeps the kickstart from re-growing a parallel runbook.
    expect(pack.prompt).toContain("cicd-e2e-required-sequence");
    expect(pack.prompt).not.toContain("node-launch-handoff");
    expect(pack.prompt).not.toContain("developer-rbac-request");
    expect(pack.prompt).not.toContain("node-access-request-guide");
    expect(pack.prompt).not.toContain("/api/v1/vcs/run-ci");
    expect(pack.prompt).not.toContain("/api/v1/vcs/run-checks");
    expect(pack.prompt).not.toContain("/api/v1/vcs/flight");
    expect(pack.prompt).not.toContain("/api/v1/vcs/merge");

    // Branch-push framing present, but the contribution FLOW is delegated to the guide — the launch
    // pack must NOT embed the fork mechanism (it points at cicd-e2e-required-sequence). Self-merge /
    // the retired graph path stays purged.
    expect(pack.prompt).toContain("branch-push");
    expect(pack.prompt).not.toContain("fork the node repo");
    expect(pack.prompt).not.toContain("merge your own PR");
    expect(pack.prompt).not.toContain("/api/v1/chat/completions");

    // Node-specific guardrails (the bits that ARE node-scoped, not generic CICD).
    expect(pack.prompt).toContain("knowledge.remote");
    expect(pack.prompt).toContain("do not add a DOLTHUB_REMOTE_URL");
    expect(pack.prompt).toContain("Do not push to `main`");

    // RBAC owner-approve is the lone human step, fired immediately (node-scoped
    // URL stays in the prompt because it interpolates THIS node's id).
    expect(pack.prompt).toContain("developer-access request");
    expect(pack.prompt).toContain(
      `/api/v1/nodes/11111111-1111-4111-8111-111111111111/access-requests`
    );
    expect(pack.prompt).toContain("the only human step");
    expect(pack.prompt).toContain("never self-approve");

    expect(pack.prompt).not.toContain("browser-session-flight-auth.md");
    expect(pack.prompt).not.toContain("node-app-secrets");
    expect(pack.prompt).not.toContain("OpenBao");
    expect(pack.prompt).toContain("operator API");

    // Knowledge shelves: a spawned node's registry boots EMPTY (no seeder runs
    // on a spawned node), so the launch pack is the only thing that tells the
    // first agent to register them. Append-only registry ⇒ the exact id list and
    // the "no DELETE" warning are both load-bearing (task.5196).
    expect(pack.prompt).toContain(
      "Register this node's knowledge shelves BEFORE your first knowledge write"
    );
    expect(pack.prompt).toContain("/api/v1/knowledge/domains");
    expect(pack.prompt).toContain(
      "meta, mission, strategy, method, use-service, build-agents, build-product"
    );
    for (const id of NODE_STARTER_SHELF_IDS) {
      expect(pack.prompt).toContain(id);
    }
    expect(pack.prompt).toContain("APPEND-ONLY");
    expect(pack.prompt).toContain("cogni-domain-taxonomy");
    expect(pack.prompt).toContain(
      "`.cogni/repo-spec.yaml` does not declare knowledge shelves"
    );
    // Shelves are hub-relative: a node must not inherit the operator's internals.
    expect(pack.prompt).toContain("not the operator's");
    expect(pack.prompt).toContain("`knowledge_<slug>` database");

    expect(pack.prompt).toContain(".claude/skills/node-styling/SKILL.md");
    expect(pack.prompt).toContain(
      "https://node-template.cognidao.org/knowledge/knowledge-starter-atoms"
    );
    expect(pack.prompt).toContain(
      "https://node-template.cognidao.org/knowledge/node-template-shared-index"
    );
    expect(pack.prompt).toContain(
      "https://cognidao.org/knowledge/operator-service-index"
    );
    expect(pack.prompt).toContain(
      "https://cognidao.org/knowledge/local-agent-development"
    );
    expect(pack.prompt).toContain(".claude/skills/local-dev/SKILL.md");
    expect(pack.prompt).not.toContain("node-formation-styling-guide");
    expect(pack.prompt).toContain("agent-first validation");
    expect(pack.prompt).toContain("scorecard");
    expect(pack.prompt).toContain("blocked scorecard row");
    expect(pack.prompt).toContain("/version");
  });

  it("cites the reviewed successor references and rejects legacy primary metadata", () => {
    const pack = buildNodeLaunchPackV2({
      nodeId: "11111111-1111-4111-8111-111111111111",
      slug: "atlas",
      status: "published",
      operatorOrigin: "https://cognidao.org",
      nodeRepoUrl: null,
      knowledgeRepoUrl: null,
      publishPrUrl: null,
    });
    const operatorRefs = [
      ...new Set(
        [
          ...pack.prompt.matchAll(
            /https:\/\/cognidao\.org\/knowledge\/([a-z0-9-]+)/g
          ),
        ].map((match) => match[1])
      ),
    ].sort();
    expect(operatorRefs).toEqual([
      "agent-check-own-access",
      "agent-evaluation-loop",
      "cicd-e2e-required-sequence",
      "langfuse-eval-expert",
      "local-agent-development",
      "node-ai-traces-read",
      "operator-service-index",
    ]);
    const templateRefs = [
      ...new Set(
        [
          ...pack.prompt.matchAll(
            /https:\/\/node-template\.cognidao\.org\/knowledge\/([a-z0-9-]+)/g
          ),
        ].map((match) => match[1])
      ),
    ].sort();
    expect(templateRefs).toEqual([
      "cogni-domain-taxonomy",
      "use-node-mcp-bootstrap",
    ]);
    expect(pack.knowledgeBlock).toEqual({
      id: "cicd-e2e-required-sequence",
      title: "Ship a node change through the operator",
      url: "https://cognidao.org/knowledge/cicd-e2e-required-sequence",
    });
    expect(nodeLaunchPackV2Operation.output.safeParse(pack).success).toBe(true);
    expect(nodeLaunchPackOperation.output.safeParse(pack).success).toBe(false);
    expect(
      nodeLaunchPackV2Operation.output.safeParse({
        ...pack,
        knowledgeBlock: {
          id: "node-launch-handoff",
          title: "AI assistant launch pack for node formation",
          url: "https://cognidao.org/knowledge/node-launch-handoff",
        },
      }).success
    ).toBe(false);
  });
});
