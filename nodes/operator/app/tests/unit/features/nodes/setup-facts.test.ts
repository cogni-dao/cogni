// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/nodes/setup-facts`
 * Purpose: Fixture coverage for the node page's Setup checklist (task.5504): an active catalog node with no
 *   payments (node-template), a published wizard node (red), a `dao_pending` row whose spec does not exist
 *   yet, and a `failed` row. Plus the payments NO_FALSE_READY rule, the in-repo node, unknown reads and the
 *   shared spec locator.
 * Scope: Pure functions only. No IO.
 * Invariants: SPEC_FACTS_NOT_STATUS, NO_FALSE_READY, UNKNOWN_DISABLES_ACTIONS, ACTION_NEEDS_PREREQS.
 * Side-effects: none
 * Links: src/features/nodes/setup-facts.ts, https://cognidao.org/knowledge/operator-node-page
 * @internal
 */

import { parseRepoSpec } from "@cogni/repo-spec";
import { describe, expect, it } from "vitest";

import {
  deriveSetupChecklist,
  isInRepoNode,
  isRootSpecLocation,
  type NodeSpecRead,
  resolveNodeSpecLocation,
  type SetupItem,
  type SetupItemId,
  type SetupRow,
} from "@/features/nodes/setup-facts";

const TEMPLATE_ID = "11111111-1111-4111-8111-111111111111";
const RED_ID = "22222222-2222-4222-8222-222222222222";
const PENDING_ID = "33333333-3333-4333-8333-333333333333";
const DAO = "0x1111111111111111111111111111111111111111";
const PLUGIN = "0x2222222222222222222222222222222222222222";
const SIGNAL = "0x3333333333333333333333333333333333333333";
const TOKEN = "0x4444444444444444444444444444444444444444";
const WALLET = "0x5555555555555555555555555555555555555555";
const SPLIT = "0x6666666666666666666666666666666666666666";
const MAIN_SHA = "a".repeat(40);

function spec(
  nodeId: string,
  over: Record<string, unknown> = {},
  governance: Record<string, unknown> = {}
): NodeSpecRead {
  const parsed = parseRepoSpec({
    node_id: nodeId,
    governance: {
      dao_contract: DAO,
      plugin_contract: PLUGIN,
      signal_contract: SIGNAL,
      chain_id: "8453",
      ...governance,
    },
    ...over,
  });
  return { kind: "spec", text: "", spec: parsed, mainSha: MAIN_SHA };
}

const PAYMENTS_IN = {
  payments_in: {
    credits_topup: {
      provider: "cogni-usdc-backend-v1",
      receiving_address: SPLIT,
    },
  },
};

function row(over: Partial<SetupRow> = {}): SetupRow {
  return {
    id: TEMPLATE_ID,
    status: "active",
    repoSpecPath: ".cogni/repo-spec.yaml",
    chainId: null,
    daoAddress: null,
    pluginAddress: null,
    tokenAddress: null,
    operatorWalletAddress: null,
    splitAddress: null,
    failureReason: null,
    ...over,
  };
}

function byId(items: readonly SetupItem[], id: SetupItemId): SetupItem {
  const found = items.find((entry) => entry.id === id);
  if (!found) throw new Error(`no ${id} item`);
  return found;
}

describe("deriveSetupChecklist", () => {
  it("node-template: an active catalog row with governance in its spec and no payments shows DAO and Repo done, Payments open", () => {
    const checklist = deriveSetupChecklist(spec(TEMPLATE_ID), row(), {
      buildSha: "deadbeef",
    });

    expect(byId(checklist.items, "dao").state).toBe("done");
    expect(byId(checklist.items, "repo").state).toBe("done");
    const payments = byId(checklist.items, "payments");
    expect(payments.state).toBe("open");
    expect(payments.actionUnlocked).toBe(true);
    // No token in the row or the spec: Distributions waits for it.
    const distributions = byId(checklist.items, "distributions");
    expect(distributions.state).toBe("open");
    expect(distributions.actionUnlocked).toBe(false);
    expect(distributions.lockedReason).toBe("Waiting for the DAO token.");
    expect(checklist.doneCount).toBe(2);
    expect(checklist.totalCount).toBe(4);
    // The status was `active`, yet Payments is not done: the spec has no payments_in.
    expect(checklist.facts.paymentsInSpec).toBe(false);
  });

  it("node-template: DAO, token and chain come from the spec when the catalog row left them null", () => {
    const checklist = deriveSetupChecklist(
      spec(TEMPLATE_ID, {}, { token_contract: TOKEN }),
      row(),
      { buildSha: null }
    );
    expect(checklist.facts).toMatchObject({
      daoAddress: DAO,
      pluginAddress: PLUGIN,
      tokenAddress: TOKEN,
      chainId: 8453,
    });
    const distributions = byId(checklist.items, "distributions");
    expect(distributions.actionUnlocked).toBe(true);
  });

  it("red: a published wizard row with its repo-spec shows DAO and Repo done and unlocks Payments", () => {
    const checklist = deriveSetupChecklist(
      spec(RED_ID, {}, { token_contract: TOKEN }),
      row({
        id: RED_ID,
        status: "published",
        repoSpecPath: null,
        daoAddress: DAO,
        pluginAddress: PLUGIN,
        tokenAddress: TOKEN,
        chainId: 8453,
      }),
      { buildSha: null }
    );

    expect(byId(checklist.items, "dao").state).toBe("done");
    expect(byId(checklist.items, "repo").state).toBe("done");
    expect(byId(checklist.items, "payments").actionUnlocked).toBe(true);
    expect(byId(checklist.items, "distributions").actionUnlocked).toBe(true);
    expect(checklist.doneCount).toBe(2);
  });

  it("dao_pending: with no spec yet DAO is the only unlocked action", () => {
    const checklist = deriveSetupChecklist(
      { kind: "absent", reason: "no_repo" },
      row({ id: PENDING_ID, status: "dao_pending", repoSpecPath: null }),
      null
    );

    const dao = byId(checklist.items, "dao");
    expect(dao.state).toBe("open");
    expect(dao.actionUnlocked).toBe(true);
    for (const id of ["repo", "payments", "distributions"] as const) {
      const entry = byId(checklist.items, id);
      expect(entry.state).toBe("open");
      expect(entry.actionUnlocked).toBe(false);
    }
    expect(byId(checklist.items, "repo").lockedReason).toBe(
      "Create the DAO first."
    );
    expect(checklist.doneCount).toBe(0);
    expect(checklist.totalCount).toBe(4);
  });

  it("failed: the failure reason is the first item and does not count toward Setup N of M", () => {
    const checklist = deriveSetupChecklist(
      { kind: "absent", reason: "no_file" },
      row({
        id: PENDING_ID,
        status: "failed",
        repoSpecPath: null,
        failureReason: "publish exploded",
      }),
      null
    );

    expect(checklist.items[0]).toMatchObject({
      id: "failed",
      state: "open",
      detail: "publish exploded",
    });
    expect(checklist.totalCount).toBe(4);
    expect(checklist.doneCount).toBe(0);
  });

  it("a non-failed row never produces a failure item, whatever its status", () => {
    for (const status of [
      "dao_pending",
      "published",
      "active",
      "wallet_ready",
    ]) {
      const checklist = deriveSetupChecklist(
        { kind: "absent", reason: "no_file" },
        row({ status }),
        null
      );
      expect(checklist.items.some((entry) => entry.id === "failed")).toBe(
        false
      );
    }
  });

  it("an in-repo node hides Repo and still unlocks Payments once the DAO is done", () => {
    const checklist = deriveSetupChecklist(
      spec(TEMPLATE_ID),
      row({ repoSpecPath: "nodes/operator/.cogni/repo-spec.yaml" }),
      { buildSha: null }
    );
    expect(byId(checklist.items, "repo").state).toBe("hidden");
    expect(byId(checklist.items, "payments").actionUnlocked).toBe(true);
    expect(checklist.totalCount).toBe(3);
  });

  describe("Payments NO_FALSE_READY", () => {
    const withPayments = spec(TEMPLATE_ID, PAYMENTS_IN);

    it("is done only when the spec declares payments AND production serves main", () => {
      const done = deriveSetupChecklist(withPayments, row(), {
        buildSha: MAIN_SHA,
      });
      expect(byId(done.items, "payments").state).toBe("done");
      expect(done.doneCount).toBe(3);
    });

    it("is in_spec_deploying when production serves a different build", () => {
      const deploying = deriveSetupChecklist(withPayments, row(), {
        buildSha: "b".repeat(40),
      });
      const payments = byId(deploying.items, "payments");
      expect(payments.state).toBe("in_spec_deploying");
      expect(payments.actionUnlocked).toBe(false);
      expect(deploying.doneCount).toBe(2);
    });

    it("is unknown, never done, when production cannot be read", () => {
      const unknown = deriveSetupChecklist(withPayments, row(), null);
      expect(byId(unknown.items, "payments").state).toBe("unknown");
    });

    it("is unknown when the repo's main commit could not be read", () => {
      const noSha =
        withPayments.kind === "spec"
          ? { ...withPayments, mainSha: null }
          : withPayments;
      const unknown = deriveSetupChecklist(noSha, row(), {
        buildSha: MAIN_SHA,
      });
      expect(byId(unknown.items, "payments").state).toBe("unknown");
    });
  });

  it("distributions is done when the spec says active", () => {
    const checklist = deriveSetupChecklist(
      spec(
        TEMPLATE_ID,
        {
          distributions: {
            status: "active",
            distributor_address: "0x7777777777777777777777777777777777777777",
          },
        },
        { token_contract: TOKEN, emissions_holder: DAO }
      ),
      row(),
      { buildSha: null }
    );
    expect(byId(checklist.items, "distributions").state).toBe("done");
    expect(checklist.facts.recordedDistributorAddress).toBe(
      "0x7777777777777777777777777777777777777777"
    );
  });

  it("an unreadable spec makes unresolved items unknown and keeps every action locked", () => {
    const checklist = deriveSetupChecklist(
      { kind: "unknown", reason: "timeout" },
      row({ id: PENDING_ID, repoSpecPath: null }),
      null
    );
    for (const id of ["dao", "repo", "payments", "distributions"] as const) {
      const entry = byId(checklist.items, id);
      expect(entry.state).toBe("unknown");
      expect(entry.actionUnlocked).toBe(false);
    }
  });

  it("a verified DAO on the row is done even when the spec cannot be read", () => {
    const checklist = deriveSetupChecklist(
      { kind: "unknown", reason: "read_failed" },
      row({ daoAddress: DAO }),
      null
    );
    expect(byId(checklist.items, "dao").state).toBe("done");
    expect(byId(checklist.items, "repo").state).toBe("unknown");
  });

  it("a wallet declared in the spec is a fact even before the row records it", () => {
    const checklist = deriveSetupChecklist(
      spec(TEMPLATE_ID, { operator_wallet: { address: WALLET } }),
      row(),
      { buildSha: null }
    );
    expect(checklist.facts.walletInSpec).toBe(true);
    expect(checklist.facts.operatorWalletAddress).toBe(WALLET);
  });
});

describe("node spec location", () => {
  const wizardRow = {
    slug: "red",
    repoOwner: "Cogni-DAO",
    repoName: "cogni",
    repoSpecPath: null,
  };

  it("a wizard row reads the minted repo at the default path", () => {
    expect(resolveNodeSpecLocation(wizardRow, "cogni-nodes")).toEqual({
      owner: "cogni-nodes",
      repo: "red",
      path: ".cogni/repo-spec.yaml",
    });
    expect(resolveNodeSpecLocation(wizardRow, undefined)).toBeNull();
  });

  it("a projected row reads its own repo and path", () => {
    const projected = {
      slug: "node-template",
      repoOwner: "cogni-dao",
      repoName: "node-template",
      repoSpecPath: ".cogni/repo-spec.yaml",
    };
    const location = resolveNodeSpecLocation(projected, undefined);
    expect(location).toEqual({
      owner: "cogni-dao",
      repo: "node-template",
      path: ".cogni/repo-spec.yaml",
    });
    expect(location && isRootSpecLocation(location)).toBe(true);
    expect(isInRepoNode(projected)).toBe(false);
  });

  it("an in-repo node's spec lives under a path prefix, so the root writers refuse it", () => {
    const inRepo = {
      slug: "operator",
      repoOwner: "cogni-dao",
      repoName: "cogni",
      repoSpecPath: "nodes/operator/.cogni/repo-spec.yaml",
    };
    const location = resolveNodeSpecLocation(inRepo, "cogni-nodes");
    expect(location?.repo).toBe("cogni");
    expect(location && isRootSpecLocation(location)).toBe(false);
    expect(isInRepoNode(inRepo)).toBe(true);
    expect(isInRepoNode(wizardRow)).toBe(false);
  });
});
