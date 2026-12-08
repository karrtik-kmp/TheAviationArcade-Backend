import type { Tx } from "../database/database.module.js";
import { rankGrants } from "../db/schema.js";
import type { Rank } from "../rules/ranks.js";

/** The ONLY writer of rank_grants (append-only; docs/plans/staff-grants.md D2). Takes the open transaction of `PlayerBalance.update`. */
export async function insertRankGrant(
  tx: Tx,
  input: { playerId: string; fromRank: Rank; toRank: Rank; spDelta: number; reason: string; actor: string; now: Date },
): Promise<number> {
  const [row] = await tx
    .insert(rankGrants)
    .values({
      playerId: input.playerId,
      fromRank: input.fromRank,
      toRank: input.toRank,
      spDelta: input.spDelta,
      reason: input.reason,
      actor: input.actor,
      createdAt: input.now,
    })
    .returning({ id: rankGrants.id });
  if (!row) throw new Error("rank_grants insert returned no row.");
  return row.id;
}
