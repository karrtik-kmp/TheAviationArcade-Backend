import { createHash } from "node:crypto";
import { z } from "zod";
import { uidOfAccountPrincipal } from "../../accounts/account-principal.js";
import { ApiError } from "../../common/errors.js";
import { normalizeCallsign } from "../../players/callsign-rules.js";

export const PLAYER_SEARCH_DEFAULT_LIMIT = 25;
export const PLAYER_SEARCH_MAX_LIMIT = 100;

/** Every field is one string: a repeated key (an array), a nested key or an unknown key fails the strict schema. */
export const playerSearchQuery = z.strictObject({
  q: z.string().min(1).max(200),
  cursor: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/).optional(),
  limit: z.string().regex(/^[0-9]{1,3}$/).optional(),
});
export type PlayerSearchQuery = z.infer<typeof playerSearchQuery>;

const bad = (message: string) => new ApiError(400, "invalid_request", message);

export type PlayerSearchTarget = { kind: "principal"; principal: string } | { kind: "prefix"; prefix: string };

/**
 * D1: `q` is an exact principal of the configured project, or a Callsign prefix of 3 to 16 of A-Z / 0-9 (case-insensitive).
 * Anything else is 400 (no email, no bare uid, no wildcard characters ever reach the LIKE).
 */
export function parseSearchTarget(rawQ: string, projectId: string): PlayerSearchTarget {
  const q = rawQ.trim();
  if (q.startsWith("firebase:")) {
    if (uidOfAccountPrincipal(q, projectId) === undefined) throw bad(`Expected a principal of the form firebase:${projectId}:<uid>.`);
    return { kind: "principal", principal: q };
  }
  const prefix = normalizeCallsign(q);
  if (prefix === null) throw bad("q must be a Callsign prefix of 3 to 16 letters or digits, or a principal.");
  return { kind: "prefix", prefix };
}

export function parseSearchLimit(raw: string | undefined): number {
  const limit = raw === undefined ? PLAYER_SEARCH_DEFAULT_LIMIT : Number(raw);
  if (limit < 1 || limit > PLAYER_SEARCH_MAX_LIMIT) throw bad("limit must be 1 to 100.");
  return limit;
}

/** First 22 base64url characters of SHA-256 over the normalised prefix: `ace` and `ACE` share cursors (G5). */
export function prefixDigest(prefix: string): string {
  return createHash("sha256").update(prefix).digest("base64url").slice(0, 22);
}

const CURSOR = /^pl1\.([A-Z0-9]{3,16})\.([A-Za-z0-9_-]{22})$/;

/** Opaque to clients: base64url of `pl1.<last callsign>.<prefix digest>`. */
export function encodeSearchCursor(lastCallsign: string, digest: string): string {
  return Buffer.from(`pl1.${lastCallsign}.${digest}`).toString("base64url");
}

/** The last Callsign, or undefined when the text is not a cursor made under this prefix (or is a non-canonical spelling). */
export function decodeSearchCursor(cursor: string, digest: string): string | undefined {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(cursor)) return undefined;
  const match = CURSOR.exec(Buffer.from(cursor, "base64url").toString("utf8"));
  if (!match || match[2] !== digest) return undefined;
  return encodeSearchCursor(match[1] as string, digest) === cursor ? (match[1] as string) : undefined;
}
