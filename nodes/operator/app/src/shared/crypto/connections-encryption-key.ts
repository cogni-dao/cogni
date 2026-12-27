// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@shared/crypto/connections-encryption-key`
 * Purpose: Canonical decoder for `CONNECTIONS_ENCRYPTION_KEY` (32-byte AES-256-GCM key).
 * Scope: Accepts strict 64-char hex (local `.env.local` / `bootstrap.sh`) or canonical
 *   32-byte standard base64 / base64url (OpenBao `infra/secrets-catalog.yaml` `generate: base64`).
 * Invariants:
 *   - EXACT_32_BYTES: rejects any input that does not decode cleanly to exactly 32 bytes.
 *   - CANONICAL_BASE64: rejects non-canonical trailing bits or garbage characters.
 * Side-effects: none
 * @public
 */

const HEX_32_RE = /^[0-9a-fA-F]{64}$/;
const BASE64_32_RE = /^[A-Za-z0-9+/]{43}=?$/;
const BASE64URL_32_RE = /^[A-Za-z0-9_-]{43}=?$/;

export function decodeConnectionsEncryptionKey(
  raw: string | undefined
): Buffer | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;

  if (HEX_32_RE.test(trimmed)) {
    const buf = Buffer.from(trimmed, "hex");
    return buf.length === 32 ? buf : null;
  }

  if (BASE64_32_RE.test(trimmed)) {
    const unpadded = trimmed.replace(/=+$/, "");
    const buf = Buffer.from(unpadded, "base64");
    if (buf.length !== 32) return null;
    return buf.toString("base64").replace(/=+$/, "") === unpadded ? buf : null;
  }

  if (BASE64URL_32_RE.test(trimmed)) {
    const unpadded = trimmed.replace(/=+$/, "");
    const buf = Buffer.from(unpadded, "base64url");
    if (buf.length !== 32) return null;
    return buf.toString("base64url").replace(/=+$/, "") === unpadded
      ? buf
      : null;
  }

  return null;
}
