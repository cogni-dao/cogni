// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/knowledge/contributions/page`
 * Purpose: Route `/knowledge/contributions` cleanly to the Inbox tab so direct
 *   visits never fall through to `/knowledge/[id]` with `id="contributions"`.
 * Scope: Server redirect only after session check.
 * Invariants: Protected route (server-side auth check).
 * Side-effects: HTTP redirect.
 * @public
 */

import { redirect } from "next/navigation";

import { getServerSessionUser } from "@/lib/auth/server";

export default async function KnowledgeContributionsIndexPage() {
  const user = await getServerSessionUser();
  if (!user) {
    redirect("/");
  }
  redirect("/knowledge?mode=inbox");
}
