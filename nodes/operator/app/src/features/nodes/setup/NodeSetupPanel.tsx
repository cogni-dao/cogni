// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/nodes/setup/NodeSetupPanel`
 * Purpose: Helps the node owner decide the next thing to do to finish setting up this node: the Setup checklist
 *   (DAO, Repo, Payments, Distributions), each open item carrying its existing step as its action.
 * Scope: Presentational over `deriveSetupChecklist`'s output. An item's action renders only while it is open
 *   and its prerequisites are done; a locked item says what it waits for, an unknown item says the repo-spec
 *   could not be read. No status field decides anything here.
 * Invariants: SPEC_FACTS_NOT_STATUS, UNKNOWN_DISABLES_ACTIONS (see `setup-facts.ts`).
 * Side-effects: none (the step components own their IO)
 * Links: src/features/nodes/setup-facts.ts, https://cognidao.org/knowledge/operator-node-page, task.5504
 * @public
 */

import type { ReactElement, ReactNode } from "react";

import { SectionCard } from "@/components";
import { DistributionsCard } from "@/features/nodes/DistributionsCard.client";
import type { SetupChecklist, SetupItem } from "@/features/nodes/setup-facts";
import {
  ChecklistRow,
  type ChecklistState,
} from "@/features/nodes/wizard/SetupChecklistRow";
import { EmbeddedSteps } from "@/features/nodes/wizard/StepSection";
import { DaoStep } from "@/features/nodes/wizard/steps/DaoStep.client";
import { PaymentActivationStep } from "@/features/nodes/wizard/steps/PaymentActivationStep.client";
import { RepoStep } from "@/features/nodes/wizard/steps/RepoStep.client";
import type {
  PaymentsSetupFacts,
  WizardNode,
} from "@/features/nodes/wizard/types";

interface Props {
  readonly checklist: SetupChecklist;
  readonly node: WizardNode;
}

const UNKNOWN_DETAIL =
  "Could not read this node's repo-spec. Reload to try again.";

interface RowView {
  readonly state: ChecklistState;
  readonly detail: string | undefined;
  readonly action: ReactNode;
}

function paymentsFacts(
  item: SetupItem,
  checklist: SetupChecklist
): PaymentsSetupFacts {
  return {
    state:
      item.state === "done" ||
      item.state === "in_spec_deploying" ||
      item.state === "unknown"
        ? item.state
        : "open",
    paymentsInSpec: checklist.facts.paymentsInSpec,
    walletInSpec: checklist.facts.walletInSpec,
  };
}

function rowView(
  item: SetupItem,
  checklist: SetupChecklist,
  node: WizardNode
): RowView {
  const { facts } = checklist;
  switch (item.id) {
    case "failed":
      return {
        state: "error",
        detail: item.detail ?? undefined,
        action: null,
      };
    case "dao":
      if (item.state === "done") {
        return { state: "done", detail: "DAO formed.", action: null };
      }
      if (item.state === "unknown") {
        return { state: "todo", detail: UNKNOWN_DETAIL, action: null };
      }
      return {
        state: "todo",
        detail: "Form this node's DAO with your wallet.",
        action: item.actionUnlocked ? (
          <EmbeddedSteps>
            <DaoStep node={node} />
          </EmbeddedSteps>
        ) : null,
      };
    case "repo":
      if (item.state === "done") {
        return { state: "done", detail: "Node repo created.", action: null };
      }
      if (item.state === "unknown") {
        return { state: "todo", detail: UNKNOWN_DETAIL, action: null };
      }
      return {
        state: "todo",
        detail: item.actionUnlocked
          ? "Create the node's codebase, knowledge hub and deploy request."
          : (item.lockedReason ?? undefined),
        action: item.actionUnlocked ? (
          <EmbeddedSteps>
            <RepoStep node={node} />
          </EmbeddedSteps>
        ) : null,
      };
    case "payments": {
      if (item.state === "done") {
        return { state: "done", detail: "Payments are live.", action: null };
      }
      if (item.state === "unknown") {
        return { state: "todo", detail: UNKNOWN_DETAIL, action: null };
      }
      const inSpec = item.state === "in_spec_deploying";
      return {
        state: inSpec ? "working" : "todo",
        detail: inSpec
          ? "In the repo-spec, deploying."
          : item.actionUnlocked
            ? "Create the node wallet, deploy the Split and open the activation PR."
            : (item.lockedReason ?? undefined),
        action:
          inSpec || item.actionUnlocked ? (
            <EmbeddedSteps>
              <PaymentActivationStep
                node={node}
                setup={paymentsFacts(item, checklist)}
              />
            </EmbeddedSteps>
          ) : null,
      };
    }
    case "distributions":
      if (item.state === "done") {
        return {
          state: "done",
          detail: "Distributions are active.",
          action: null,
        };
      }
      if (item.state === "unknown") {
        return { state: "todo", detail: UNKNOWN_DETAIL, action: null };
      }
      return {
        state: "todo",
        detail: item.actionUnlocked
          ? "Pay contributors in the DAO token."
          : (item.lockedReason ?? undefined),
        action: item.actionUnlocked ? (
          <DistributionsCard
            embedded
            nodeId={node.id}
            slug={node.slug}
            repoSpecUrl={node.repoSpecUrl}
            tokenAddress={facts.tokenAddress}
            daoAddress={facts.daoAddress}
            pluginAddress={facts.pluginAddress}
            chainId={facts.chainId}
            distributionsActive={facts.distributionsActive}
            recordedDistributorAddress={facts.recordedDistributorAddress}
          />
        ) : null,
      };
  }
}

export function NodeSetupPanel({ checklist, node }: Props): ReactElement {
  const visible = checklist.items.filter((item) => item.state !== "hidden");
  return (
    <SectionCard title="Setup" className="w-full">
      <ol className="space-y-5">
        {visible.map((item) => {
          const view = rowView(item, checklist, node);
          return (
            <ChecklistRow
              key={item.id}
              state={view.state}
              title={item.label}
              detail={view.detail}
            >
              {view.action}
            </ChecklistRow>
          );
        })}
      </ol>
    </SectionCard>
  );
}
