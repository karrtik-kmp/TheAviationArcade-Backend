import { Injectable } from "@nestjs/common";
import { PlayerBalance } from "../../balance/player-balance.js";
import { ApiError } from "../../common/errors.js";
import { adminAudit } from "../../db/schema.js";
import { insertPassGrant } from "../../purchases/pass-grant.js";
import { recomputeFirstClassUntil } from "../../purchases/purchase-grant.js";

type Outcome =
  | { kind: "not_future" | "guest" | "not_extended" }
  | { kind: "granted"; grantId: number; previousUntil: Date | null; createdAt: Date };

/** Staff First Class Pass grant (docs/plans/staff-grants.md D3, B2, B4, B7), inside PlayerBalance.update. */
@Injectable()
export class PassGrantService {
  constructor(private readonly balance: PlayerBalance) {}

  async grant(actor: string, principal: string, input: { endsAt: Date; reason: string }) {
    const { endsAt, reason } = input;
    const result = await this.balance.update<Outcome>(principal, async (locked) => {
      // Judged in this order, all with locked.now: end_date_not_future, then the 409s. A refusal is a value with no `change`.
      if (endsAt <= locked.now) return { value: { kind: "not_future" as const } };
      if (locked.player.anonymousSince !== null) return { value: { kind: "guest" as const } };
      const previousUntil = locked.player.firstClassUntil;
      if (previousUntil !== null && previousUntil > locked.now && endsAt <= previousUntil) return { value: { kind: "not_extended" as const } };
      const grantId = await insertPassGrant(locked.tx, { playerId: principal, endsAt, previousUntil, reason, actor, now: locked.now });
      const firstClassUntil = await recomputeFirstClassUntil(locked.tx, principal);
      await locked.tx.insert(adminAudit).values({
        actor,
        action: "pass_grant",
        target: principal,
        detail: {
          grantId,
          endsAt: endsAt.toISOString(),
          previousUntil: previousUntil?.toISOString() ?? null,
          firstClassUntil: firstClassUntil?.toISOString() ?? null,
          reasonLength: [...reason].length,
        },
        createdAt: locked.now,
      });
      return {
        value: { kind: "granted" as const, grantId, previousUntil, createdAt: locked.now },
        change: { firstClassUntil },
      };
    });
    if (result.kind === "no_player") throw new ApiError(404, "player_not_found", "No such player.");
    if (result.kind === "insufficient") throw new Error("A Pass grant posts no ledger entry.");
    const { value, player } = result;
    switch (value.kind) {
      case "not_future":
        throw new ApiError(422, "end_date_not_future", "endsAt must be in the future. Nothing was changed.");
      case "guest":
        throw new ApiError(409, "grant_target_guest", "A guest cannot get a First Class Pass grant. Nothing was changed.");
      case "not_extended":
        throw new ApiError(409, "pass_not_extended", "endsAt must be later than the Pass the player already has. Nothing was changed.");
      case "granted":
        return {
          grantId: value.grantId,
          principal,
          firstClassUntil: player.firstClassUntil?.toISOString() ?? null,
          previousUntil: value.previousUntil?.toISOString() ?? null,
          version: player.version,
          createdAt: value.createdAt.toISOString(),
        };
    }
  }
}
