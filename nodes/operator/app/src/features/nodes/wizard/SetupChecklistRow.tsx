// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/nodes/wizard/SetupChecklistRow`
 * Purpose: The one checklist row look (state icon, title, detail, action slot) shared by the node page's Setup
 *   checklist and the payment activation rows inside it.
 * Scope: Presentational, no hooks.
 * Side-effects: none
 * Links: src/features/nodes/setup/NodeSetupPanel.tsx, ./steps/PaymentActivationStep.client.tsx
 * @public
 */

import { CheckCircle, Circle, Loader2, XCircle } from "lucide-react";
import type { ReactElement, ReactNode } from "react";

export type ChecklistState = "done" | "working" | "todo" | "error";

function ChecklistIcon({ state }: { readonly state: ChecklistState }) {
  if (state === "done") {
    return <CheckCircle className="mt-0.5 size-5 shrink-0 text-primary" />;
  }
  if (state === "working") {
    return (
      <Loader2 className="mt-0.5 size-5 shrink-0 animate-spin text-warning" />
    );
  }
  if (state === "error") {
    return <XCircle className="mt-0.5 size-5 shrink-0 text-destructive" />;
  }
  return <Circle className="mt-1 size-4 shrink-0 text-muted-foreground/70" />;
}

export function ChecklistRow({
  state,
  title,
  detail,
  children,
}: {
  readonly state: ChecklistState;
  readonly title: string;
  readonly detail?: string | undefined;
  readonly children?: ReactNode;
}): ReactElement {
  return (
    <li className="flex items-start gap-3">
      <ChecklistIcon state={state} />
      <div className="min-w-0 flex-1">
        <p className="font-medium">{title}</p>
        {detail ? (
          <p className="mt-0.5 text-muted-foreground text-sm">{detail}</p>
        ) : null}
        {children ? <div className="mt-2">{children}</div> : null}
      </div>
    </li>
  );
}
