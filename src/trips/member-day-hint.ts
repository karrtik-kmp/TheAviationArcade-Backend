import { and, eq, sql } from "drizzle-orm";
import type { BalanceChange, Posting } from "../balance/player-balance.js";
import type { Tx } from "../database/database.module.js";
import { hintLedger } from "../db/schema.js";
import type { PlayerRow } from "../db/schema.js";
import { hasFirstClassPass } from "../rules/first-class.js";
import { memberDayHintGrant } from "../rules/trips.js";
import type { HintGrant } from "../rounds/rounds.service.js";

/**
 * The First Class Pass day hint (T31, G1): ONE function for both callers, `POST /v1/me/daily-hint` and `POST /v1/trips` (open).
 * The caller is inside PlayerBalance.update (player row locked, `now` = the database clock) and has already checked the
 * `localDate` window (U12). Pays at most one `member_day_grant` row (ref = localDate) and only when `localDate` is later than
 * the latest date this player was ever paid (monotonic, G2). The `day_streak_grant` rows do not shadow it: the max is filtered
 * by kind, and served by the UNIQUE index hint_ledger_idempotency (player_id, kind, ref).
 */
export async function memberDayHint(
  tx: Tx,
  player: Pick<PlayerRow, "id" | "firstClassUntil">,
  localDate: string,
  now: Date,
): Promise<{ postings: Posting[]; grants: HintGrant[] }> {
  const pass = hasFirstClassPass(player.firstClassUntil, now);
  if (!pass) return { postings: [], grants: [] };
  const [last] = await tx
    .select({ ref: sql<string | null>`max(${hintLedger.ref})` })
    .from(hintLedger)
    .where(and(eq(hintLedger.playerId, player.id), eq(hintLedger.kind, "member_day_grant")));
  const hints = memberDayHintGrant(pass, localDate, last?.ref ?? null);
  if (hints === 0) return { postings: [], grants: [] };
  return {
    postings: [{ account: "hints", delta: hints, kind: "member_day_grant", ref: localDate }],
    grants: [{ kind: "member_day_grant", hints, ref: localDate }],
  };
}

/** Adds postings to a step's change without dropping its Status Points, Perfect Streak or earlier postings (G4). No postings: unchanged. */
export function withPostings(change: BalanceChange | undefined, postings: Posting[]): BalanceChange | undefined {
  if (postings.length === 0) return change;
  return { ...change, postings: [...(change?.postings ?? []), ...postings] };
}
