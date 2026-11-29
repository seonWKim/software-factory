import { createHash } from "node:crypto";


/** The hex SHA-256 of a string, bytes, or parts hashed in order, cut to `len`. It builds stored IDs and hashes: never change it. */
export const sha256Hex = (input: string | Uint8Array | readonly (string | Uint8Array)[], len?: number): string =>
  [input].flat().reduce((hash, part) => hash.update(part), createHash("sha256")).digest("hex").slice(0, len);
