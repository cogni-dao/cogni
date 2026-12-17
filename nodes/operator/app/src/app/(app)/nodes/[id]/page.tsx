// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/(app)/nodes/[id]/page`
 * Purpose: Helps the node owner decide the next thing to do for this node: deploy, finish setup, or grant access.
 *   Every owned node shows the same panels (Deployments, Setup, Access), then the governance footer and the
 *   danger zone.
 * Scope: Owner-only (`readOwnedNode`). One repo-spec read (`readNodeSetup`) feeds the Setup checklist and the
 *   header's "Setup N of M"; one single-node operations read feeds Deployments and the production build the
 *   Payments item checks. Each panel streams in its own Suspense boundary with loading and error states.
 * Invariants: SPEC_FACTS_NOT_STATUS (task.5504): no status field chooses between panels or decides an action.
 *   The row's `failed` status only adds the failure item and keeps the reset control visible.
 * Links: https://cognidao.org/knowledge/operator-node-page, src/features/nodes/setup-facts.ts, task.5504
 * @public
 */

import { getDaoUrl } from "@cogni/node-shared";
import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { cache, type ReactElement, Suspense } from "react";
import { readAccessibleNodeOperation } from "@/app/_facades/nodes/operations.server";
import {
  readNodeSetup,
  readPaymentActivation,
} from "@/app/_lib/node-setup.server";
import { readOwnedNode } from "@/app/_lib/owned-node-read";
import { resolveServiceDb } from "@/bootstrap/container";
import { PageContainer, SectionCard, Skeleton } from "@/components";
import { NodeAccess } from "@/features/nodes/access/NodeAccess";
import { listAccessRequests } from "@/features/nodes/access-requests";
import { nodeRepoUrlForSlug } from "@/features/nodes/launch-pack";
import { NodeOperationsDetail } from "@/features/nodes/operations/NodeOperationsTable.client";
import { ResetDaoDangerZone } from "@/features/nodes/ResetDaoDangerZone.client";
import { NodeFooter } from "@/features/nodes/setup/NodeFooter";
import { NodeSetupPanel } from "@/features/nodes/setup/NodeSetupPanel";
import {
  deriveSetupChecklist,
  type ProductionBuildFacts,
} from "@/features/nodes/setup-facts";
import type { WizardNode } from "@/features/nodes/wizard/types";
import { getServerSessionUser } from "@/lib/auth/server";
import { serverEnv } from "@/shared/env";
import {
  buildNodeKnowledgeRemote,
  knowledgeRemoteWebUrl,
} from "@/shared/node-app-scaffold/knowledge-remote";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface PageProps {
  params: Promise<{ id: string }>;
}

type OwnedNode = NonNullable<Awaited<ReturnType<typeof readOwnedNode>>>;

/** One single-node operations read per request, shared by the Deployments and Setup panels. */
const readOperation = cache((userId: string, nodeId: string) =>
  readAccessibleNodeOperation(userId, nodeId)
);

type Operation = Awaited<ReturnType<typeof readOperation>>;

/** What production serves, from the one deploy-state reader. `null` = the deploy read failed. */
function productionBuildFacts(
  operation: Operation
): ProductionBuildFacts | null {
  if (!operation || operation.modules.deployment.state !== "available") {
    return null;
  }
  const production = operation.modules.deployment.environments.find(
    (environment) => environment.env === "production"
  );
  return { buildSha: production?.buildSha ?? null };
}

function PanelSkeleton({ title }: { readonly title: string }): ReactElement {
  return (
    <SectionCard title={title} className="w-full">
      <div className="space-y-3" aria-busy="true">
        <Skeleton className="h-5 w-full" />
        <Skeleton className="h-5 w-3/4" />
      </div>
    </SectionCard>
  );
}

function PanelError({ title }: { readonly title: string }): ReactElement {
  return (
    <SectionCard title={title} className="w-full">
      <p className="text-destructive text-sm" role="alert">
        Could not load {title.toLowerCase()}. Reload to try again.
      </p>
    </SectionCard>
  );
}

async function DeploymentsPanel({
  node,
  userId,
}: {
  readonly node: OwnedNode;
  readonly userId: string;
}): Promise<ReactElement> {
  try {
    const [operation, setup] = await Promise.all([
      readOperation(userId, node.id),
      readNodeSetup(node),
    ]);
    if (!operation) return <PanelError title="Deployments" />;
    const checklist = deriveSetupChecklist(
      setup,
      node,
      productionBuildFacts(operation)
    );
    return (
      <NodeOperationsDetail
        node={operation}
        setupSummary={`Setup ${checklist.doneCount} of ${checklist.totalCount}`}
        deploymentControls={
          operation.modules.deployment.state === "available"
            ? {
                nodeId: node.id,
                environments: operation.modules.deployment.environments.map(
                  (environment) => ({
                    env: environment.env,
                    inReach: environment.declared,
                  })
                ),
              }
            : undefined
        }
      />
    );
  } catch {
    return <PanelError title="Deployments" />;
  }
}

async function SetupPanel({
  node,
  userId,
  wizardNode,
}: {
  readonly node: OwnedNode;
  readonly userId: string;
  readonly wizardNode: Omit<WizardNode, "paymentActivation">;
}): Promise<ReactElement> {
  try {
    const [setup, operation, paymentActivation] = await Promise.all([
      readNodeSetup(node),
      readOperation(userId, node.id).catch(() => null),
      readPaymentActivation(node),
    ]);
    const checklist = deriveSetupChecklist(
      setup,
      node,
      productionBuildFacts(operation)
    );
    return (
      <NodeSetupPanel
        checklist={checklist}
        node={{ ...wizardNode, paymentActivation }}
      />
    );
  } catch {
    return <PanelError title="Setup" />;
  }
}

async function AccessPanel({
  nodeId,
}: {
  readonly nodeId: string;
}): Promise<ReactElement> {
  try {
    const requests = await listAccessRequests(resolveServiceDb(), nodeId);
    return <NodeAccess nodeId={nodeId} requests={requests} />;
  } catch {
    return <PanelError title="Access" />;
  }
}

export default async function NodeDashboardPage({
  params,
}: PageProps): Promise<ReactElement> {
  const session = await getServerSessionUser();
  if (!session) {
    redirect("/");
  }

  const { id } = await params;
  const node = await readOwnedNode({
    id,
    userId: session.id,
    routeId: "nodes.detail",
  });
  if (!node) {
    notFound();
  }

  const env = serverEnv();
  const nodeRepoUrl = nodeRepoUrlForSlug({
    slug: node.slug,
    mintOwner: env.NODE_MINT_OWNER,
    publishPrUrl: node.publishPrUrl,
  });
  const repoSpecUrl = nodeRepoUrl
    ? `${nodeRepoUrl.replace(/\/$/, "")}/blob/main/.cogni/repo-spec.yaml`
    : null;
  const knowledgeRemote = env.DOLTHUB_OWNER
    ? buildNodeKnowledgeRemote(node.slug, env.DOLTHUB_OWNER)
    : null;
  const knowledgeRepoUrl = knowledgeRemote
    ? knowledgeRemoteWebUrl(knowledgeRemote)
    : null;
  const daoUrl =
    node.daoAddress && node.chainId
      ? getDaoUrl(node.chainId, node.daoAddress)
      : null;

  const wizardNode = {
    id: node.id,
    slug: node.slug,
    daoAddress: node.daoAddress,
    chainId: node.chainId,
    operatorWalletAddress: node.operatorWalletAddress,
    splitAddress: node.splitAddress,
    pendingNodeWalletAddress: node.pendingNodeWalletAddress,
    publishPrUrl: node.publishPrUrl,
    failureReason: node.failureReason,
    nodeRepoUrl,
    knowledgeRepoUrl,
    daoUrl,
    repoSpecUrl,
  };

  return (
    <PageContainer maxWidth="3xl">
      <Link
        href="/nodes"
        className="inline-flex items-center gap-1.5 text-muted-foreground text-sm hover:text-foreground"
      >
        <ArrowLeft className="size-4" />
        Nodes
      </Link>

      <Suspense fallback={<PanelSkeleton title={node.slug} />}>
        <DeploymentsPanel node={node} userId={session.id} />
      </Suspense>

      <Suspense fallback={<PanelSkeleton title="Setup" />}>
        <SetupPanel node={node} userId={session.id} wizardNode={wizardNode} />
      </Suspense>

      <Suspense fallback={<PanelSkeleton title="Access" />}>
        <AccessPanel nodeId={node.id} />
      </Suspense>

      <NodeFooter
        nodeId={node.id}
        links={[
          { label: "DAO", href: daoUrl },
          { label: "Node repo", href: nodeRepoUrl },
          { label: "Repo spec", href: repoSpecUrl },
          { label: "Knowledge hub", href: knowledgeRepoUrl },
        ]}
      />

      {node.daoAddress != null || node.status === "failed" ? (
        <ResetDaoDangerZone nodeId={node.id} slug={node.slug} />
      ) : null}
    </PageContainer>
  );
}
