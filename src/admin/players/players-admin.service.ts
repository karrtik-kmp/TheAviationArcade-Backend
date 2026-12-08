import { Injectable } from "@nestjs/common";
import { eq, sql } from "drizzle-orm";
import { ApiError } from "../../common/errors.js";
import { DatabaseService } from "../../database/database.module.js";
import type { Database } from "../../database/database.module.js";
import { players } from "../../db/schema.js";
import { decodeSearchCursor, encodeSearchCursor, prefixDigest } from "./player-search.js";
import type { PlayerSearchTarget } from "./player-search.js";

export type AdminPlayerRow = { principal: string; callsign: string | null; anonymous: boolean; createdAt: string };
export type AdminPlayerPage = { players: AdminPlayerRow[]; nextCursor: string | null };

const READ_SNAPSHOT = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

const rowOf = (r: { id: string; callsign: string | null; anonymousSince: Date | null; createdAt: Date }): AdminPlayerRow => ({
  principal: r.id,
  callsign: r.callsign,
  anonymous: r.anonymousSince !== null,
  createdAt: r.createdAt.toISOString(),
});

const COLUMNS = { id: players.id, callsign: players.callsign, anonymousSince: players.anonymousSince, createdAt: players.createdAt };

/**
 * The prefix query, exported so the EXPLAIN test runs exactly this text. `COLLATE "C"` on the filter, the keyset and the order
 * matches the index expression of migration 0042 by construction. `prefix` is [A-Z0-9] only, so it holds no LIKE wildcard.
 */
export function prefixQuery(db: Pick<Database, "select">, prefix: string, after: string | undefined, take: number) {
  const callsign = sql`${players.callsign} COLLATE "C"`;
  return db
    .select(COLUMNS)
    .from(players)
    .where(after === undefined ? sql`${callsign} LIKE ${`${prefix}%`}` : sql`${callsign} LIKE ${`${prefix}%`} AND ${callsign} > ${after}`)
    .orderBy(callsign)
    .limit(take);
}

/** Staff read-only player search (T14). No email, no balances: four fields per row. */
@Injectable()
export class PlayersAdminService {
  constructor(private readonly database: DatabaseService) {}

  async search(target: PlayerSearchTarget, cursor: string | undefined, limit: number): Promise<AdminPlayerPage> {
    return this.database.withTransaction(async (tx) => {
      if (target.kind === "principal") {
        const rows = await tx.select(COLUMNS).from(players).where(eq(players.id, target.principal));
        return { players: rows.map(rowOf), nextCursor: null };
      }
      const digest = prefixDigest(target.prefix);
      let after: string | undefined;
      if (cursor !== undefined) {
        after = decodeSearchCursor(cursor, digest);
        if (after === undefined) throw new ApiError(400, "invalid_request", "cursor is not valid for this q.");
      }
      const rows = await prefixQuery(tx, target.prefix, after, limit + 1);
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        players: page.map(rowOf),
        nextCursor: rows.length > limit && last?.callsign ? encodeSearchCursor(last.callsign, digest) : null,
      };
    }, READ_SNAPSHOT);
  }
}
