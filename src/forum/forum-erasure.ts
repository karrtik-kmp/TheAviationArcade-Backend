import { Injectable } from "@nestjs/common";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { DatabaseService } from "../database/database.module.js";
import { databaseClock } from "../database/clock.js";
import { forumAppeals } from "../db/schema.js";

/**
 * Account erasure hook (docs/plans/community-forum.md G9). Appeals of sanctions outlive the player (no foreign key, so a returning member
 * cannot appeal the same ban twice: UNIQUE sanction_id stays); their text does not. Blank the body and stamp `erased_at`. Idempotent: an
 * already blanked appeal keeps its first stamp. Runs before `PlayerBalance.erase`; if the erase then fails, a retry is harmless.
 * Comments, likes and appeals of removals go by cascade, reports lose their reporter by SET NULL, and sanctions, actions and audit rows stay (U-1).
 */
@Injectable()
export class ForumErasure {
  constructor(private readonly database: DatabaseService) {}

  async blankAppeals(principal: string): Promise<number> {
    const rows = await this.database.db
      .update(forumAppeals)
      .set({ body: "", erasedAt: sql`${databaseClock()}` })
      .where(and(eq(forumAppeals.memberId, principal), isNotNull(forumAppeals.sanctionId), isNull(forumAppeals.erasedAt)))
      .returning({ id: forumAppeals.id });
    return rows.length;
  }
}
