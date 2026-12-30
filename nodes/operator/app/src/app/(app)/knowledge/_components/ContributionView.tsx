// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/(app)/knowledge/_components/ContributionView`
 * Purpose: Full-page view of a single contribution — the permalink target for an
 *   inbox contribution. Renders metadata, shared diff, copy-link, and terminal
 *   merge / reject actions for open contributions.
 * Scope: Presentation. Fetches and mutates the record via React Query
 *   (cookie-session).
 * Side-effects: IO (GET /api/v1/knowledge/contributions/[id], POST merge/close).
 * @internal
 */

"use client";

import { ContributionCommitsList } from "@cogni/knowledge-base-ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components";
import { closeContribution } from "../_api/closeContribution";
import { fetchContribution } from "../_api/fetchContribution";
import { fetchContributionCommits } from "../_api/fetchContributionCommits";
import { mergeContribution } from "../_api/mergeContribution";
import { ContributionActions } from "./ContributionActions";
import { ContributionDiff, diffHasHtmlEntry } from "./ContributionDiff";
import { CopyForAiButton } from "./CopyForAiButton";
import { CopyLinkButton } from "./CopyLinkButton";
import { RelativeTime } from "./RelativeTime";

export function ContributionView({ id }: { readonly id: string }) {
  const queryClient = useQueryClient();
  const [actionError, setActionError] = useState<{
    readonly kind: "merge" | "reject";
    readonly message: string;
  } | null>(null);
  const [htmlForId, setHtmlForId] = useState<string | null>(null);
  const hasHtml = htmlForId === id;

  const query = useQuery({
    queryKey: ["knowledge", "contribution", id],
    queryFn: () => fetchContribution(id),
    staleTime: 15_000,
    retry: false,
  });

  const commitsQuery = useQuery({
    queryKey: ["knowledge", "contribution-commits", id],
    queryFn: () => fetchContributionCommits(id),
    enabled: Boolean(query.data),
    staleTime: 15_000,
    retry: false,
  });

  const invalidateContribution = () => {
    queryClient.invalidateQueries({ queryKey: ["knowledge"] });
    queryClient.invalidateQueries({
      queryKey: ["knowledge", "contribution", id],
    });
    queryClient.invalidateQueries({
      queryKey: ["knowledge", "contribution-commits", id],
    });
  };

  const mergeMutation = useMutation({
    mutationFn: (contributionId: string) => mergeContribution(contributionId),
    onMutate: () => setActionError(null),
    onSuccess: invalidateContribution,
    onError: (error) =>
      setActionError({ kind: "merge", message: errorMessage(error) }),
  });

  const closeMutation = useMutation({
    mutationFn: (vars: { contributionId: string; reason: string }) =>
      closeContribution(vars.contributionId, vars.reason),
    onMutate: () => setActionError(null),
    onSuccess: invalidateContribution,
    onError: (error) =>
      setActionError({ kind: "reject", message: errorMessage(error) }),
  });

  return (
    <div
      className={`mx-auto flex w-full min-w-0 flex-col gap-3 p-5 md:p-6 ${hasHtml ? "max-w-6xl" : "max-w-4xl"}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link
          href="/knowledge?mode=inbox"
          className="inline-flex w-fit items-center gap-1.5 text-muted-foreground text-xs hover:text-foreground"
        >
          <ArrowLeft aria-hidden="true" className="size-3.5" />
          Inbox
        </Link>
        {query.data && (
          <div className="flex flex-wrap items-center gap-2 text-muted-foreground text-xs">
            <span
              className={`inline-flex rounded px-1.5 py-0.5 font-mono text-xs uppercase leading-none tracking-wider ${stateTone(query.data.state)}`}
            >
              {query.data.state}
            </span>
            <RelativeTime iso={query.data.createdAt} />
            <CopyLinkButton
              path={`/knowledge/contributions/${query.data.contributionId}`}
              label="Copy contribution link"
            />
          </div>
        )}
      </div>

      {query.isLoading && (
        <p className="py-12 text-center text-muted-foreground text-sm">
          Loading contribution…
        </p>
      )}

      {query.error && (
        <div className="flex flex-col items-center gap-2 rounded-lg border border-border/60 bg-muted/20 px-6 py-16 text-center">
          <p className="font-medium text-sm">Contribution not found.</p>
          <p className="max-w-md text-muted-foreground text-xs leading-relaxed">
            No contribution with id <code className="font-mono">{id}</code>{" "}
            exists, or it isn't visible to you.
          </p>
        </div>
      )}

      {query.data && (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <h1 className="w-full min-w-0 break-words font-semibold text-lg leading-snug tracking-tight sm:w-auto sm:flex-1 md:text-xl">
              {query.data.message}
            </h1>
            <ContributionActions
              key={query.data.contributionId}
              item={query.data}
              busy={mergeMutation.isPending}
              rejectBusy={closeMutation.isPending}
              onMerge={(item) => mergeMutation.mutate(item.contributionId)}
              onReject={async (item, reason) => {
                await closeMutation.mutateAsync({
                  contributionId: item.contributionId,
                  reason,
                });
              }}
            />
          </div>

          {actionError && (
            <Alert variant="destructive">
              <AlertTitle>
                {actionError.kind === "reject"
                  ? "Couldn't reject"
                  : "Couldn't merge"}
              </AlertTitle>
              <AlertDescription className="flex flex-col items-start gap-2">
                <span>{actionError.message}</span>
                {actionError.kind === "merge" && (
                  <CopyForAiButton
                    item={query.data}
                    reason={actionError.message}
                  />
                )}
              </AlertDescription>
            </Alert>
          )}

          <ContributionCommitsList
            audit={query.data}
            commits={commitsQuery.data?.commits}
            isLoading={commitsQuery.isLoading}
            error={
              commitsQuery.error instanceof Error
                ? commitsQuery.error.message
                : commitsQuery.error
                  ? String(commitsQuery.error)
                  : null
            }
          />

          <ContributionDiff
            contributionId={query.data.contributionId}
            onLoaded={(diff) =>
              setHtmlForId(
                diffHasHtmlEntry(diff) ? query.data.contributionId : null
              )
            }
          />
        </>
      )}
    </div>
  );
}

function stateTone(state: string): string {
  return state === "open"
    ? "bg-warning/15 text-warning"
    : state === "merged"
      ? "bg-success/15 text-success"
      : "bg-muted text-muted-foreground";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Contribution action failed.";
}
