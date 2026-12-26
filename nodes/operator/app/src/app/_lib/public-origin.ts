// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/_lib/public-origin`
 * Purpose: The external origin a request reached the node through.
 * Scope: Reads request headers only. Does not read environment or config.
 * Invariants: Forwarded host and proto win over the raw `host` and `request.url`.
 * Side-effects: none
 * @internal
 */

/** External origin this request reached us through (forwarded headers first). */
export function publicOrigin(request: Request): string {
  const url = new URL(request.url);
  const host =
    request.headers.get("x-forwarded-host") ??
    request.headers.get("host") ??
    url.host;
  const proto =
    request.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "");
  return `${proto}://${host}`;
}
