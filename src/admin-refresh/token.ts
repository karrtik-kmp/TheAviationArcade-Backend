import { createHash, timingSafeEqual } from "node:crypto";

/**
 * The shapes the refresh routes accept (docs/plans/admin-session-refresh.md R2, R3). The opaque token is 256 bits: 43 base64url characters
 * with no padding. Its hash is the SHA-256 of the 32 DECODED bytes, in lower-case hex on the wire and a 32-byte bytea in the table.
 */
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const HASH_PATTERN = /^[0-9a-f]{64}$/;
export const ENVELOPE_MAX_BYTES = 4096;
/** Longest base64url text of ENVELOPE_MAX_BYTES bytes, so a longer string is refused before it is decoded. */
export const ENVELOPE_MAX_CHARS = Math.ceil((ENVELOPE_MAX_BYTES * 4) / 3);

/** The 32 token bytes, or undefined unless `token` is canonical base64url of exactly 32 bytes (it must re-encode to itself). */
export function decodeToken(token: string): Buffer | undefined {
  if (!TOKEN_PATTERN.test(token)) return undefined;
  const bytes = Buffer.from(token, "base64url");
  return bytes.length === 32 && bytes.toString("base64url") === token ? bytes : undefined;
}

/** SHA-256 of the decoded token bytes. */
export const hashToken = (tokenBytes: Buffer): Buffer => createHash("sha256").update(tokenBytes).digest();

/** The envelope bytes (1 to 4096), or undefined unless `text` is canonical unpadded base64url (decode then re-encode must match). */
export function decodeEnvelope(text: string): Buffer | undefined {
  if (text.length < 1 || text.length > ENVELOPE_MAX_CHARS || !/^[A-Za-z0-9_-]+$/.test(text)) return undefined;
  const bytes = Buffer.from(text, "base64url");
  return bytes.length >= 1 && bytes.length <= ENVELOPE_MAX_BYTES && bytes.toString("base64url") === text ? bytes : undefined;
}

export const encodeEnvelope = (bytes: Buffer): string => bytes.toString("base64url");

/** Constant-time equality of two buffers of any length (different lengths are simply unequal). */
export function sameBytes(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}
