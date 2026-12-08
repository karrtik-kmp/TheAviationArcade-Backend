import type { Tx } from "../database/database.module.js";
import { passGrants } from "../db/schema.js";

/**
 * The ONLY writer of pass_grants (append-only; docs/plans/staff-grants.md D4, B6). Takes the open transaction of `PlayerBalance.update`,
 * so the player row is locked. `recomputeFirstClassUntil` (purchase-grant.ts) then folds the new row into `first_class_until`.
 */
export async function insertPassGrant(
  tx: Tx,
  input: { playerId: string; endsAt: Date; previousUntil: Date | null; reason: string; actor: string; now: Date },
): Promise<number> {
  const [row] = await tx
    .insert(passGrants)
    .values({
      playerId: input.playerId,
      endsAt: input.endsAt,
      previousUntil: input.previousUntil,
      reason: input.reason,
      actor: input.actor,
      createdAt: input.now,
    })
    .returning({ id: passGrants.id });
  if (!row) throw new Error("pass_grants insert returned no row.");
  return row.id;
}
