// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@shared/util/utf8`
 * Purpose: UTF-8 byte-safe string slicing and JSON serialization helpers.
 * Scope: Pure server-side helpers for enforcing byte budgets across stream/persistence layers.
 * Invariants: Never splits UTF-16 surrogate pairs; measures UTF-8 bytes via Buffer.byteLength.
 * Side-effects: none
 * @internal
 */

export const DEFAULT_TRUNCATION_SUFFIX = "\n…[truncated]";

/**
 * Slice a JS string so its UTF-8 encoding fits within `maxBytes`,
 * never splitting a UTF-16 surrogate pair.
 */
export function sliceUtf8(str: string, maxBytes: number): string {
  if (maxBytes <= 0 || str.length === 0) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;

  let lo = 0;
  let hi = Math.min(str.length, maxBytes);
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(str.slice(0, mid), "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  if (lo > 0) {
    const code = str.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      lo -= 1;
    }
  }
  return str.slice(0, lo);
}

/**
 * Slice a JS string to fit `maxBytes` UTF-8 bytes, appending `suffix` when truncated.
 */
export function sliceUtf8WithSuffix(
  str: string,
  maxBytes: number,
  suffix = DEFAULT_TRUNCATION_SUFFIX
): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;

  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (maxBytes <= suffixBytes) {
    return sliceUtf8(suffix, maxBytes);
  }
  return `${sliceUtf8(str, maxBytes - suffixBytes)}${suffix}`;
}

export function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return '"[unserializable]"';
  }
}
