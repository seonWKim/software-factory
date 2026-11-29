import { createHash } from "node:crypto";

/**
 * A short stable hash (cyrb53) as 14 hex characters. It builds stored keys (alarm pattern keys, filed-pattern keys),
 * so its output must never change: tests/hash.test.ts pins it.
 */
export function cyrb53(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0");
}

/** The hex SHA-256 of a string, bytes, or parts hashed in order, cut to `len`. It builds stored IDs and hashes: never change it. */
export const sha256Hex = (input: string | Uint8Array | readonly (string | Uint8Array)[], len?: number): string =>
  [input].flat().reduce((hash, part) => hash.update(part), createHash("sha256")).digest("hex").slice(0, len);
