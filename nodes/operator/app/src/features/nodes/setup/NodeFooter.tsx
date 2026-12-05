// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/nodes/setup/NodeFooter`
 * Purpose: The node page's footer: where this node's DAO, repo, repo-spec and knowledge hub live, and the link
 *   that copies the AI-developer prompt (it was a full step of the old wizard; now it is one link).
 * Scope: Presentational. Links render only when known.
 * Side-effects: none (LaunchPackCopyButton owns its fetch)
 * Links: src/features/nodes/wizard/LaunchPackCopyButton.client.tsx, task.5504
 * @public
 */

import { ExternalLink } from "lucide-react";
import type { ReactElement } from "react";

import { LaunchPackCopyButton } from "@/features/nodes/wizard/LaunchPackCopyButton.client";

interface Props {
  readonly nodeId: string;
  readonly links: ReadonlyArray<{
    readonly label: string;
    readonly href: string | null;
  }>;
}

export function NodeFooter({ nodeId, links }: Props): ReactElement {
  const known = links.flatMap((link) =>
    link.href ? [{ label: link.label, href: link.href }] : []
  );
  return (
    <footer className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
      {known.map((link) => (
        <a
          key={link.label}
          href={link.href}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-11 items-center gap-1.5 text-primary hover:underline"
        >
          {link.label}
          <ExternalLink className="size-3.5" aria-hidden="true" />
        </a>
      ))}
      <LaunchPackCopyButton
        nodeId={nodeId}
        variant="link"
        size="md"
        className="min-h-11 gap-2"
        label="Copy your AI-dev prompt"
      />
    </footer>
  );
}
