// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/nodes/setup-facts`
 * Purpose: Helps the node owner decide the next thing to do for a node. One pure function turns the node's
 *   repo-spec read, its registry row and the production build into the Setup checklist (DAO, Repo,
 *   Payments, Distributions) that the node page renders and the setup routes gate on (task.5504).
 * Scope: Pure. No IO, no env, no clock. The server helper `readNodeSetup` does the single repo-spec read;
 *   every setup route reads the same location through `resolveNodeSpecLocation`.
 * Invariants:
 *   - SPEC_FACTS_NOT_STATUS: no item reads `nodes.status`, except the explicit `failed` row item (the row's
 *     failure reason is recorded nowhere else).
 *   - NO_FALSE_READY: Payments is `done` only when the spec declares `payments_in.credits_topup` AND the
 *     production build is the repo's `main` commit. Spec-only is `in_spec_deploying`; an unreadable
 *     production build is `unknown`, never `done`.
 *   - UNKNOWN_DISABLES_ACTIONS: a failed spec read is `unknown`, and an `unknown` item never unlocks its action.
 *   - ACTION_NEEDS_PREREQS: an action unlocks only when its prerequisites are done (Repo hidden counts as met).
 * Side-effects: none
 * Links: https://cognidao.org/knowledge/operator-node-page, https://cognidao.org/knowledge/node-formation-contract,
 *   src/app/_lib/node-setup.server.ts, task.5504
 * @public
 */

import { extractDaoConfig, type RepoSpec } from "@cogni/repo-spec";

export const DEFAULT_REPO_SPEC_PATH = ".cogni/repo-spec.yaml";

export interface NodeSpecLocationInput {
  readonly slug: string;
  readonly repoOwner: string;
  readonly repoName: string;
  readonly repoSpecPath: string | null;
}

export interface NodeSpecLocation {
  readonly owner: string;
  readonly repo: string;
  readonly path: string;
}

/**
 * Where the node's repo-spec lives. A row with a projected `repoSpecPath` (catalog reconcile)
 * names its own `repoOwner`/`repoName`/`repoSpecPath`. A wizard-born row has `repoSpecPath = null`
 * AND `repoOwner`/`repoName` pointing at the PARENT monorepo (the submodule-pin target), so reading
 * them would read the operator's own spec: fall back to the env-scoped mint owner + slug + the
 * default path, the node repo `publish` writes. EVERY setup route and the node page use this one locator.
 */
export function resolveNodeSpecLocation(
  node: NodeSpecLocationInput,
  mintOwner: string | undefined
): NodeSpecLocation | null {
  if (node.repoSpecPath) {
    return {
      owner: node.repoOwner,
      repo: node.repoName,
      path: node.repoSpecPath,
    };
  }
  if (!mintOwner) return null;
  return {
    owner: mintOwner,
    repo: node.slug,
    path: DEFAULT_REPO_SPEC_PATH,
  };
}

/**
 * The operator's repo writers (wallet, payments and distributions PRs) edit `.cogni/repo-spec.yaml` at the
 * ROOT of the repo they are given. A location under a path prefix (an in-repo node such as the operator) would
 * make them edit the parent's root spec, so those routes refuse it.
 */
export function isRootSpecLocation(location: NodeSpecLocation): boolean {
  return location.path === DEFAULT_REPO_SPEC_PATH;
}

/**
 * An in-repo node lives inside the operator monorepo: its catalog row has no `source_repo`, so the projected
 * spec path carries the node's path prefix. A wizard-born row has no projected path, and a `source_repo` row
 * keeps the spec at the repo root.
 */
export function isInRepoNode(row: {
  readonly repoSpecPath: string | null;
}): boolean {
  return (
    row.repoSpecPath != null && row.repoSpecPath !== DEFAULT_REPO_SPEC_PATH
  );
}

/** One read of the node's repo-spec on `main`. `absent` means no repo or no file yet; `unknown` means the read failed. */
export type NodeSpecRead =
  | {
      readonly kind: "spec";
      readonly text: string;
      readonly spec: RepoSpec;
      /** `main` head commit of the spec's repo; read only when the spec declares payments. */
      readonly mainSha: string | null;
    }
  | { readonly kind: "absent"; readonly reason: "no_file" | "no_repo" }
  | {
      readonly kind: "unknown";
      readonly reason:
        | "read_failed"
        | "spec_invalid"
        | "timeout"
        | "unconfigured";
    };

export interface SetupRow {
  readonly id: string;
  /** Read ONLY for the explicit `failed` item. */
  readonly status: string;
  readonly repoSpecPath: string | null;
  readonly chainId: number | null;
  readonly daoAddress: string | null;
  readonly pluginAddress: string | null;
  readonly tokenAddress: string | null;
  readonly operatorWalletAddress: string | null;
  readonly splitAddress: string | null;
  readonly failureReason: string | null;
}

/** What production serves; `null` (not an object) means the deploy read failed. */
export interface ProductionBuildFacts {
  readonly buildSha: string | null;
}

export type SetupItemId =
  | "failed"
  | "dao"
  | "repo"
  | "payments"
  | "distributions";

export type SetupItemState =
  | "done"
  | "open"
  | "unknown"
  | "in_spec_deploying"
  | "hidden";

export interface SetupItem {
  readonly id: SetupItemId;
  readonly label: string;
  readonly state: SetupItemState;
  /** An open item's action may run only when its prerequisites are done. */
  readonly actionUnlocked: boolean;
  /** Why an open item is locked (shown in place of its action). */
  readonly lockedReason: string | null;
  /** Failure reason for the `failed` item. */
  readonly detail: string | null;
}

/** The addresses and flags the setup actions read, from the spec first and the row second. */
export interface SetupFacts {
  readonly specNodeId: string | null;
  readonly daoAddress: string | null;
  readonly pluginAddress: string | null;
  readonly tokenAddress: string | null;
  readonly chainId: number | null;
  readonly operatorWalletAddress: string | null;
  /** The repo-spec itself declares `operator_wallet.address` (it may precede the row's copy). */
  readonly walletInSpec: boolean;
  readonly paymentsInSpec: boolean;
  readonly distributionsActive: boolean;
  readonly recordedDistributorAddress: string | null;
}

export interface SetupChecklist {
  /** Failed item first, then DAO, Repo, Payments, Distributions. Includes `hidden` items. */
  readonly items: readonly SetupItem[];
  readonly doneCount: number;
  /** Count of visible, non-failure items (the M in "Setup N of M"). */
  readonly totalCount: number;
  readonly facts: SetupFacts;
}

function chainIdFromSpec(spec: RepoSpec): number | null {
  const raw = spec.governance?.chain_id;
  if (raw == null) return null;
  const parsed = typeof raw === "string" ? Number(raw) : raw;
  return Number.isFinite(parsed) ? parsed : null;
}

/** Wrap fetched spec text as a `NodeSpecRead` (for routes that already hold the text). `mainSha` is not read here. */
export function specReadFromText(
  text: string,
  parse: (text: string) => RepoSpec
): NodeSpecRead {
  try {
    return { kind: "spec", text, spec: parse(text), mainSha: null };
  } catch {
    return { kind: "unknown", reason: "spec_invalid" };
  }
}

/** The addresses and flags the setup actions read: the row's value when set, else the repo-spec's. */
export function deriveSetupFacts(
  specResult: NodeSpecRead,
  row: Pick<
    SetupRow,
    | "chainId"
    | "daoAddress"
    | "pluginAddress"
    | "tokenAddress"
    | "operatorWalletAddress"
  >
): SetupFacts {
  const spec = specResult.kind === "spec" ? specResult.spec : null;
  return {
    specNodeId: spec?.node_id ?? null,
    daoAddress: row.daoAddress ?? spec?.governance?.dao_contract ?? null,
    pluginAddress:
      row.pluginAddress ?? spec?.governance?.plugin_contract ?? null,
    tokenAddress: row.tokenAddress ?? spec?.governance?.token_contract ?? null,
    chainId: row.chainId ?? (spec ? chainIdFromSpec(spec) : null),
    operatorWalletAddress:
      row.operatorWalletAddress ?? spec?.operator_wallet?.address ?? null,
    walletInSpec: Boolean(spec?.operator_wallet?.address),
    paymentsInSpec: Boolean(spec?.payments_in?.credits_topup),
    distributionsActive: spec?.distributions?.status === "active",
    recordedDistributorAddress:
      spec?.distributions?.distributor_address ?? null,
  };
}

function item(
  id: SetupItemId,
  label: string,
  state: SetupItemState,
  unlock: { readonly unlocked: boolean; readonly reason?: string | null } = {
    unlocked: false,
  }
): SetupItem {
  return {
    id,
    label,
    state,
    actionUnlocked: state === "open" && unlock.unlocked,
    lockedReason:
      state === "open" && !unlock.unlocked ? (unlock.reason ?? null) : null,
    detail: null,
  };
}

/** Open, or unknown when the spec read failed (an unknown item never unlocks). */
function openOrUnknown(specResult: NodeSpecRead): SetupItemState {
  return specResult.kind === "unknown" ? "unknown" : "open";
}

export function deriveSetupChecklist(
  specResult: NodeSpecRead,
  row: SetupRow,
  productionBuild: ProductionBuildFacts | null
): SetupChecklist {
  const facts = deriveSetupFacts(specResult, row);
  const spec = specResult.kind === "spec" ? specResult.spec : null;

  // DAO: the spec declares a complete governance block, or the row already holds a verified DAO.
  const daoDone =
    row.daoAddress != null || (spec != null && extractDaoConfig(spec) !== null);
  const dao = daoDone
    ? item("dao", "DAO", "done")
    : item("dao", "DAO", openOrUnknown(specResult), { unlocked: true });

  // Repo: the node's own repo-spec exists and names this node. Hidden for an in-repo node.
  const inRepo = isInRepoNode(row);
  let repo: SetupItem;
  if (inRepo) {
    repo = item("repo", "Repo", "hidden");
  } else if (spec != null && spec.node_id === row.id) {
    repo = item("repo", "Repo", "done");
  } else {
    repo = item("repo", "Repo", openOrUnknown(specResult), {
      unlocked: daoDone,
      reason: "Create the DAO first.",
    });
  }
  const repoMet = repo.state === "done" || repo.state === "hidden";

  // Payments: declared in the spec AND production serves a build of the repo's main commit.
  let paymentsState: SetupItemState;
  if (facts.paymentsInSpec && specResult.kind === "spec") {
    const servesMain =
      productionBuild != null &&
      specResult.mainSha !== null &&
      productionBuild.buildSha === specResult.mainSha;
    paymentsState =
      productionBuild == null || specResult.mainSha === null
        ? "unknown"
        : servesMain
          ? "done"
          : "in_spec_deploying";
  } else {
    paymentsState = openOrUnknown(specResult);
  }
  const payments = item("payments", "Payments", paymentsState, {
    unlocked: daoDone && repoMet,
    reason: "Create the repo first.",
  });

  // Distributions: the spec says `distributions.status: active`.
  const distributions = item(
    "distributions",
    "Distributions",
    facts.distributionsActive ? "done" : openOrUnknown(specResult),
    {
      unlocked: daoDone && facts.tokenAddress != null,
      reason: daoDone ? "Waiting for the DAO token." : "Create the DAO first.",
    }
  );

  const core = [dao, repo, payments, distributions];
  const visible = core.filter((entry) => entry.state !== "hidden");
  const items: SetupItem[] =
    row.status === "failed"
      ? [
          {
            id: "failed",
            label: "Setup failed",
            state: "open",
            actionUnlocked: true,
            lockedReason: null,
            detail:
              row.failureReason ??
              "Bootstrap failed. Reset the DAO below to start over.",
          },
          ...core,
        ]
      : core;

  return {
    items,
    doneCount: visible.filter((entry) => entry.state === "done").length,
    totalCount: visible.length,
    facts,
  };
}
