// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/nodes/wizard/types`
 * Purpose: Shared prop contracts for the node page's setup steps.
 * Scope: Pure types. `WizardNode` is the server-projected row + precomputed external URLs the client steps
 *   need; `WizardStepProps` is the uniform step contract.
 * Invariants: Steps never read `nodes.status` (SPEC_FACTS_NOT_STATUS, task.5504). What a step may do comes
 *   from the setup facts the page passes in; the server row is the single resume point.
 * Side-effects: none
 * Links: src/features/nodes/setup-facts.ts, src/features/nodes/setup/NodeSetupPanel.tsx
 * @public
 */

import type { FC } from "react";

export interface WizardNode {
  readonly id: string;
  readonly slug: string;
  readonly daoAddress: string | null;
  readonly chainId: number | null;
  readonly operatorWalletAddress: string | null;
  readonly splitAddress: string | null;
  /** Wallet the wizard created for this node (public address), pending its repo-spec PR (story.0083). */
  readonly pendingNodeWalletAddress?: string | null;
  readonly publishPrUrl: string | null;
  readonly failureReason: string | null;
  /** Precomputed server-side so client steps stay presentational. */
  readonly nodeRepoUrl: string | null;
  readonly knowledgeRepoUrl: string | null;
  readonly daoUrl: string | null;
  /** Direct GitHub link to the node's own `.cogni/repo-spec.yaml` — provenance for activation. */
  readonly repoSpecUrl: string | null;
  /** The payment activation PR on the node's repo, when the row has a wallet and a Split recorded. */
  readonly paymentActivation: {
    readonly repoSpecActive: boolean;
    readonly activationPrUrl: string | null;
    readonly activationPrState: "open" | "merged" | null;
  } | null;
}

/** What the Setup checklist knows about Payments; the only status-free input of `PaymentActivationStep`. */
export interface PaymentsSetupFacts {
  /** The Payments item state. `done` means the spec declares payments AND production serves that build. */
  readonly state: "open" | "in_spec_deploying" | "done" | "unknown";
  /** The node repo-spec on `main` declares `payments_in.credits_topup`. */
  readonly paymentsInSpec: boolean;
  /** The node repo-spec on `main` declares `operator_wallet.address` (it may precede the row copy). */
  readonly walletInSpec: boolean;
}

export interface WizardStepProps {
  readonly node: WizardNode;
}

export type WizardStepComponent = FC<WizardStepProps>;
