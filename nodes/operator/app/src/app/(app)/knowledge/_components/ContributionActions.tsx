// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/(app)/knowledge/_components/ContributionActions`
 * Purpose: Compact merge / reject action controls for open knowledge contributions.
 *   Renders inline buttons by default and expands a reject-reason form only when clicked.
 * Scope: Presentation + local reject-reason state only; mutations are owned by callers.
 * @internal
 */

"use client";

import type { ContributionRecord } from "@cogni/node-contracts";
import { GitMerge, X } from "lucide-react";
import { useRef, useState } from "react";

import { Button, Input } from "@/components";

interface ContributionActionsProps {
  readonly item: ContributionRecord;
  readonly busy: boolean;
  readonly rejectBusy: boolean;
  readonly onMerge: (item: ContributionRecord) => void;
  readonly onReject: (
    item: ContributionRecord,
    reason: string
  ) => Promise<void> | void;
}

const REASON_MAX = 512;

export function ContributionActions({
  item,
  busy,
  rejectBusy,
  onMerge,
  onReject,
}: ContributionActionsProps) {
  const [rejecting, setRejecting] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const rejectTriggerRef = useRef<HTMLButtonElement>(null);

  if (item.state !== "open") {
    return null;
  }

  const disabled = busy || rejectBusy;
  const trimmedReason = rejectReason.trim();
  const closeRejectForm = () => {
    setRejecting(false);
    setRejectReason("");
    requestAnimationFrame(() => rejectTriggerRef.current?.focus());
  };

  if (rejecting) {
    return (
      <form
        className="flex w-full min-w-0 flex-wrap items-center gap-2 rounded-md border border-border/60 bg-muted/20 p-2"
        onKeyDown={(e) => {
          if (e.key === "Escape" && !disabled) {
            e.stopPropagation();
            closeRejectForm();
          }
        }}
        onSubmit={async (e) => {
          e.preventDefault();
          if (disabled || trimmedReason === "") return;
          try {
            await onReject(item, trimmedReason);
            setRejectReason("");
            setRejecting(false);
          } catch {
            // Keep the typed reason so the reviewer can retry after an error.
          }
        }}
      >
        <Input
          id={`reject-reason-${item.contributionId}`}
          aria-label="Reject reason"
          autoFocus
          className="h-8 min-w-48 flex-1 text-sm"
          placeholder="Reason for rejecting…"
          maxLength={REASON_MAX}
          value={rejectReason}
          disabled={disabled}
          onChange={(e) => setRejectReason(e.target.value)}
        />
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-8"
            disabled={disabled}
            onClick={closeRejectForm}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            variant="destructive"
            className="h-8 gap-1.5"
            disabled={disabled || trimmedReason === ""}
          >
            <X aria-hidden="true" className="size-3.5" />
            {rejectBusy ? "Rejecting..." : "Confirm reject"}
          </Button>
        </div>
      </form>
    );
  }

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      <Button
        ref={rejectTriggerRef}
        type="button"
        size="sm"
        variant="ghost"
        className="h-8 gap-1.5 text-destructive hover:bg-destructive/10 hover:text-destructive"
        disabled={disabled}
        onClick={() => setRejecting(true)}
      >
        <X aria-hidden="true" className="size-3.5" />
        Reject
      </Button>
      <Button
        type="button"
        size="sm"
        className="h-8 gap-1.5"
        disabled={disabled}
        onClick={() => onMerge(item)}
      >
        <GitMerge aria-hidden="true" className="size-3.5" />
        {busy ? "Merging..." : "Merge to main"}
      </Button>
    </div>
  );
}
