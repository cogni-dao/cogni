// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decodeConnectionsEncryptionKey } from "./connections-encryption-key";

describe("decodeConnectionsEncryptionKey", () => {
  const key = randomBytes(32);

  it("decodes strict 64-char hex keys (local .env.local)", () => {
    expect(decodeConnectionsEncryptionKey(key.toString("hex"))).toEqual(key);
    expect(
      decodeConnectionsEncryptionKey(key.toString("hex").toUpperCase())
    ).toEqual(key);
    expect(
      decodeConnectionsEncryptionKey(`  ${key.toString("hex")}  `)
    ).toEqual(key);
  });

  it("decodes canonical 32-byte standard base64 and base64url keys (OpenBao)", () => {
    expect(decodeConnectionsEncryptionKey(key.toString("base64"))).toEqual(key);
    expect(decodeConnectionsEncryptionKey(key.toString("base64url"))).toEqual(
      key
    );
    expect(
      decodeConnectionsEncryptionKey(key.toString("base64").replace(/=+$/, ""))
    ).toEqual(key);
  });

  it("rejects empty, wrong-length, garbage, and non-canonical base64 keys", () => {
    expect(decodeConnectionsEncryptionKey(undefined)).toBeNull();
    expect(decodeConnectionsEncryptionKey("")).toBeNull();
    expect(decodeConnectionsEncryptionKey("   ")).toBeNull();
    expect(decodeConnectionsEncryptionKey("deadbeef")).toBeNull();
    expect(
      decodeConnectionsEncryptionKey(randomBytes(16).toString("base64"))
    ).toBeNull();
    // Non-canonical trailing bits in 43rd base64 char (32 bytes = 256 bits, 43*6 = 258 bits -> last 2 bits must be 0)
    const canonical = key.toString("base64").replace(/=+$/, "");
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const lastIdx = alphabet.indexOf(canonical[42]!);
    const badLast = alphabet[(lastIdx ^ 1) % 64]!;
    const nonCanonical = `${canonical.slice(0, 42)}${badLast}=`;
    expect(decodeConnectionsEncryptionKey(nonCanonical)).toBeNull();
  });
});
