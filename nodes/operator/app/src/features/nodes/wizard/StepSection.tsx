// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/nodes/wizard/StepSection`
 * Purpose: Borderless step body — a heading + content block. Inside a Setup checklist row the row already
 *   carries the title, so `EmbeddedSteps` drops the step's own heading (task.5504).
 * Scope: Presentational. Token-only styling.
 * Side-effects: none
 * Links: ./SetupChecklistRow.tsx, src/features/nodes/setup/NodeSetupPanel.tsx
 * @public
 */

"use client";

import {
  createContext,
  type ReactElement,
  type ReactNode,
  useContext,
} from "react";

const EmbeddedContext = createContext(false);

/** Wrap a step that renders inside a checklist row: its `StepSection` shows no heading. */
export function EmbeddedSteps({
  children,
}: {
  readonly children: ReactNode;
}): ReactElement {
  return (
    <EmbeddedContext.Provider value={true}>{children}</EmbeddedContext.Provider>
  );
}

interface Props {
  readonly title: string;
  readonly children: ReactNode;
}

export function StepSection({ title, children }: Props): ReactElement {
  const embedded = useContext(EmbeddedContext);
  return (
    <section className="space-y-5">
      {embedded ? null : (
        <h3 className="font-semibold text-foreground text-lg">{title}</h3>
      )}
      {children}
    </section>
  );
}
