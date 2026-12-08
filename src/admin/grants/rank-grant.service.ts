import { Injectable } from "@nestjs/common";
import { insertRankGrant } from "../../balance/rank-grant.js";
import { PlayerBalance } from "../../balance/player-balance.js";
import { ApiError } from "../../common/errors.js";
import { adminAudit } from "../../db/schema.js";
import { certifiedRankFor, RANK_THRESHOLDS } from "../../rules/ranks.js";
import type { Rank } from "../../rules/ranks.js";
import type { GrantableRank } from "./grant-schemas.js";

type Outcome = { kind: "not_higher" } | { kind: "granted"; grantId: number; fromRank: Rank; delta: number; createdAt: Date };

/** Staff rank grant (docs/plans/staff-grants.md D1, B8): credits Status Points up to the target rank's threshold, inside PlayerBalance.update. */
@Injectable()
export class RankGrantService {
  constructor(private readonly balance: PlayerBalance) {}

  async grant(actor: string, principal: string, input: { rank: GrantableRank; reason: string }) {
    const result = await this.balance.update<Outcome>(principal, async (locked) => {
      const sp = locked.player.statusPoints;
      const threshold = RANK_THRESHOLDS[input.rank];
      // A refusal is a value with no `change`: nothing is written and the version does not move. Checked first, so delta > 0.
      if (sp >= threshold) return { value: { kind: "not_higher" as const } };
      const delta = threshold - sp;
      const fromRank = certifiedRankFor(sp);
      const grantId = await insertRankGrant(locked.tx, {
        playerId: principal,
        fromRank,
        toRank: input.rank,
        spDelta: delta,
        reason: input.reason,
        actor,
        now: locked.now,
      });
      await locked.tx.insert(adminAudit).values({
        actor,
        action: "rank_grant",
        target: principal,
        detail: { grantId, fromRank, toRank: input.rank, spDelta: delta, reasonLength: [...input.reason].length },
        createdAt: locked.now,
      });
      return { value: { kind: "granted" as const, grantId, fromRank, delta, createdAt: locked.now }, change: { statusPoints: delta } };
    });
    if (result.kind === "no_player") throw new ApiError(404, "player_not_found", "No such player.");
    if (result.kind === "insufficient") throw new Error("A rank grant posts no ledger entry.");
    const { value, player } = result;
    if (value.kind === "not_higher") {
      throw new ApiError(409, "rank_not_higher", "The player is already at or above that rank. Nothing was changed.");
    }
    return {
      grantId: value.grantId,
      principal,
      fromRank: value.fromRank,
      toRank: input.rank,
      statusPointsGranted: value.delta,
      statusPoints: player.statusPoints,
      version: player.version,
      createdAt: value.createdAt.toISOString(),
    };
  }
}
