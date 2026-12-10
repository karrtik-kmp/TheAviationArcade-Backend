import { createHash, timingSafeEqual } from "node:crypto";
import { localDateTimeOf } from "./trips.js";
import type { LocalDate } from "./trips.js";

/**
 * Rewarded-ad hint (T32, docs/plans/rewarded-ad-hint.md, MG-ADS-07): pure rules for the LevelPlay server-to-server callback.
 * Not mirrored in Unity (the game never computes this); the server alone decides.
 */

/** The network recorded on every event row; the dedupe key is (network, event_id). */
export const AD_NETWORK = "levelplay";
/** A verified rewarded video is worth exactly this many hints. LevelPlay's `[REWARDS]` is signed and checked but never the amount. */
export const AD_REWARD_HINTS_PER_EVENT = 1;
/** At most this many granted per local day (MG-ADS-07, Pass holders included). */
export const AD_REWARD_HINTS_PER_DAY = 2;
/** Hard backstop (U-B): at most this many granted in any rolling 24 hours, whatever offset the client claims. */
export const AD_REWARDS_PER_24H = 4;
/** ASSUMPTION (engineering default, not a client ruling): a claimed offset further than this from the last Trip's offset is ignored. */
export const AD_OFFSET_TOLERANCE_MINUTES = 15;
/** A callback timestamp further ahead of the database clock than this is replaced by the database clock (outcome clock_ahead). */
export const AD_CLOCK_AHEAD_MINUTES = 15;

// ---- Signature -------------------------------------------------------------------------------------------

export type LevelPlaySignedFields = { timestamp: string; eventId: string; appUserId: string; rewards: string };

/**
 * `md5(timestamp + eventId + appUserId + rewards + privateKey)`, lowercase hex, over the strings exactly as received (decoded once,
 * never parsed: "1" and "01" sign differently). MD5 is LevelPlay's choice, not ours.
 */
export function levelPlaySignature(fields: LevelPlaySignedFields, privateKey: string): string {
  return createHash("md5").update(fields.timestamp + fields.eventId + fields.appUserId + fields.rewards + privateKey, "utf8").digest("hex");
}

const HEX32 = /^[0-9a-f]{32}$/;

/** True when `received` (any case) is 32 hex digits equal to the expected signature. Constant time; never sees unequal lengths. */
export function levelPlaySignatureMatches(fields: LevelPlaySignedFields, privateKey: string, received: string): boolean {
  const lower = received.toLowerCase();
  if (!HEX32.test(lower)) return false;
  return timingSafeEqual(Buffer.from(lower, "utf8"), Buffer.from(levelPlaySignature(fields, privateKey), "utf8"));
}

// ---- Timestamp -------------------------------------------------------------------------------------------

/**
 * `YYYYMMDDHHMM` read as UTC (ASSUMPTION: the LevelPlay docs do not name the zone; confirm with the dashboard Test call). Null for
 * anything else, including an impossible date.
 */
export function parseLevelPlayTimestamp(value: string): Date | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(value);
  if (!m) return null;
  const [year, month, day, hour, minute] = m.slice(1).map(Number) as [number, number, number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute));
  const same =
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day && date.getUTCHours() === hour && date.getUTCMinutes() === minute;
  return same ? date : null;
}

/** The event instant: the callback time, or the database clock when it claims to be more than 15 minutes ahead of it. */
export function adEventTime(parsed: Date, dbNow: Date): { at: Date; clockAhead: boolean } {
  return parsed.getTime() > dbNow.getTime() + AD_CLOCK_AHEAD_MINUTES * 60_000 ? { at: dbNow, clockAhead: true } : { at: parsed, clockAhead: false };
}

// ---- The local day ---------------------------------------------------------------------------------------

/** `custom_utcOffsetMinutes` as sent: a plain integer string within -720..840, else undefined (treated as absent). */
export function parseClaimedOffset(value: string | undefined): number | undefined {
  if (value === undefined || !/^-?\d{1,4}$/.test(value)) return undefined;
  const n = Number(value);
  return n >= -720 && n <= 840 ? n : undefined;
}

/**
 * U-B (D5 reading): the claimed offset, unless it is more than AD_OFFSET_TOLERANCE_MINUTES from the last Trip's offset, then the last
 * Trip's. No claim: the last Trip's. Neither: 0 (UTC). The claim is unsigned and untrusted; the 24 hour cap bounds what it can do.
 */
export function resolveAdOffset(claimed: number | undefined, lastTripOffset: number | null): number {
  if (claimed === undefined) return lastTripOffset ?? 0;
  if (lastTripOffset === null) return claimed;
  return Math.abs(claimed - lastTripOffset) > AD_OFFSET_TOLERANCE_MINUTES ? lastTripOffset : claimed;
}

/** The calendar date of the event instant plus the offset. */
export function adLocalDate(eventTime: Date, offsetMinutes: number): LocalDate {
  return localDateTimeOf(eventTime, offsetMinutes).date;
}

// ---- The cap ---------------------------------------------------------------------------------------------

/** Rewards still available: the smaller of the daily and the rolling 24 hour allowance, never negative. */
export function adRewardsRemaining(usedToday: number, usedLast24h: number): number {
  return Math.max(0, Math.min(AD_REWARD_HINTS_PER_DAY - usedToday, AD_REWARDS_PER_24H - usedLast24h));
}

/** A verified, known event is granted while any allowance remains, else recorded as capped. */
export function adRewardOutcome(usedToday: number, usedLast24h: number): "granted" | "capped" {
  return adRewardsRemaining(usedToday, usedLast24h) > 0 ? "granted" : "capped";
}
