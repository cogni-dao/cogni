// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/(app)/knowledge/_components/ContributionDetail`
 * Purpose: Slide-over Sheet for a single contribution. Renders metadata + the
 *   dolt_diff (via shared `ContributionDiff`) + Merge / Reject actions for open
 *   contributions (Reject captures a required reason) + a copy-link to the
 *   contribution permalink.
 * Scope: merge/close mutations handed up via callback.
 * @internal
 */

"use client";

import { ContributionCommitsList } from "@cogni/knowledge-base-ui";
import type { ContributionRecord } from "@cogni/node-contracts";
import { useQuery } from "@tanstack/react-query";
import { type ReactElement, useState } from "react";

import {
  Alert,
  AlertDescription,
  AlertTitle,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components";
import { fetchContributionCommits } from "../_api/fetchContributionCommits";
import { ContributionActions } from "./ContributionActions";
import { ContributionDiff, diffHasHtmlEntry } from "./ContributionDiff";
import { CopyForAiButton } from "./CopyForAiButton";
import { CopyLinkButton } from "./CopyLinkButton";
import { RelativeTime } from "./RelativeTime";

interface ContributionDetailProps {
  readonly item: ContributionRecord | null;
  readonly open: boolean;
  readonly busy: boolean;
  readonly rejectBusy: boolean;
  readonly actionError?: {
    readonly kind: "merge" | "reject";
    readonly message: string;
  } | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly onMerge: (item: ContributionRecord) => void;
  readonly onReject: (
    item: ContributionRecord,
    reason: string
  ) => Promise<void> | void;
}

export function ContributionDetail({
  item,
  open,
  busy,
  rejectBusy,
  actionError = null,
  onOpenChange,
  onMerge,
  onReject,
}: ContributionDetailProps): ReactElement {
  const [htmlForId, setHtmlForId] = useState<string | null>(null);
  const contributionId = item?.contributionId ?? null;
  const hasHtml = contributionId !== null && htmlForId === contributionId;

  const commitsQuery = useQuery({
    queryKey: ["knowledge", "contribution-commits", contributionId],
    queryFn: () => fetchContributionCommits(contributionId as string),
    enabled: open && contributionId !== null,
    staleTime: 15_000,
    retry: false,
  });

  return (
    <Sheet
      open={open}
      onOpenChange={(o) => {
        if (!o) {
          setHtmlForId(null);
        }
        onOpenChange(o);
      }}
    >
      <SheetContent
        className={
          hasHtml
            ? "w-full overflow-y-auto sm:max-w-6xl"
            : "w-full overflow-y-auto sm:max-w-4xl"
        }
      >
        {item && (
          <>
            <SheetHeader className="gap-2">
              <div className="flex flex-wrap items-center gap-2 text-muted-foreground text-xs">
                <span
                  className={`inline-flex rounded px-1.5 py-0.5 font-mono text-xs uppercase leading-none tracking-wider ${item.state === "open" ? "bg-warning/15 text-warning" : item.state === "merged" ? "bg-success/15 text-success" : "bg-muted text-muted-foreground"}`}
                >
                  {item.state}
                </span>
                <RelativeTime iso={item.createdAt} />
                <span aria-hidden="true">·</span>
                <span
                  className="font-mono"
                  title={`${item.commitCount} commits @ ${(item.headCommit ?? item.baseCommit).slice(0, 7)}`}
                >
                  {item.commitCount} commit{item.commitCount === 1 ? "" : "s"}
                </span>
                <CopyLinkButton
                  path={`/knowledge/contributions/${item.contributionId}`}
                  label="Copy contribution link"
                />
              </div>
              <div className="flex flex-wrap items-start justify-between gap-2">
                <SheetTitle className="w-full min-w-0 break-words text-lg leading-snug sm:w-auto sm:flex-1">
                  {item.message}
                </SheetTitle>
                <ContributionActions
                  key={item.contributionId}
                  item={item}
                  busy={busy}
                  rejectBusy={rejectBusy}
                  onMerge={onMerge}
                  onReject={onReject}
                />
              </div>
            </SheetHeader>

            <div className="mt-4 flex min-w-0 flex-col gap-3 px-1">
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
                        item={item}
                        reason={actionError.message}
                      />
                    )}
                  </AlertDescription>
                </Alert>
              )}

              <ContributionCommitsList
                audit={item}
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
                contributionId={item.contributionId}
                onLoaded={(diff) =>
                  setHtmlForId(
                    diffHasHtmlEntry(diff) ? item.contributionId : null
                  )
                }
              />
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
