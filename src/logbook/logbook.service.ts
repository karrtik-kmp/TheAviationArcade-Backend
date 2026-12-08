import { Injectable } from "@nestjs/common";
import { eq } from "drizzle-orm";
import { ApiError } from "../common/errors.js";
import { DatabaseService } from "../database/database.module.js";
import { players } from "../db/schema.js";
import { catalogInForce } from "../trips/catalog-in-force.js";
import { loadLogbook } from "./logbook-load.js";
import { logbookEtag } from "./logbook.js";
import type { Logbook } from "./logbook.js";

export type LogbookOutcome =
  | { kind: "ok"; etag: string; logbook: Logbook }
  | { kind: "not_modified"; etag: string }
  | { kind: "no_player" }
  /** The content documents are not seeded yet: the same retryable 503 `complete` answers. */
  | { kind: "unavailable"; error: ApiError };

/** What the staff awards read returns: the same Logbook sections as the player's, plus who they belong to. */
export type StaffAwardsOutcome =
  | { kind: "ok"; principal: string; callsign: string | null; anonymous: boolean; logbook: Logbook }
  | { kind: "no_player" }
  | { kind: "unavailable"; error: ApiError };

/**
 * `GET /v1/me/logbook` (slice T5): ONE read-only REPEATABLE READ transaction, so the player row, the counters, the
 * segments, the Cards, the earned awards and the catalog documents all come from a single snapshot (a completion committing
 * in between is seen whole or not at all, and the ETag always names the body it came with). No lock is taken and nothing is
 * written, so a read can neither wait behind a Round nor bump any counter. The ETag is decided first from the player row and
 * the catalog versions alone; a matching `If-None-Match` stops there (a 304 reads two small things, not the history).
 *
 * Response size is bounded: 20 segment rows, exactly 28 awards, a fixed set of counters, and one row per distinct Clipper
 * Card the player holds. Cards are the only list that grows, and only with content: a Card key exists only for a commercial
 * family the key gate admits (23 today) or a Military question's answer, and the clipper-cards document caps the whole set at
 * 5,000 Cards. Roughly 150 bytes per Card: about 8 KB today (23 + 27 distinct answers) and under 1 MB at the cap.
 */
@Injectable()
export class LogbookService {
  constructor(private readonly database: DatabaseService) {}

  async read(principal: string, notModified: (etag: string) => boolean): Promise<LogbookOutcome> {
    return this.database.withTransaction(
      async (tx): Promise<LogbookOutcome> => {
        const [player] = await tx
          .select({ id: players.id, createdAt: players.createdAt, logbookVersion: players.logbookVersion })
          .from(players)
          .where(eq(players.id, principal));
        if (!player) return { kind: "no_player" };

        let catalog: Awaited<ReturnType<typeof catalogInForce>>;
        try {
          catalog = await catalogInForce(tx);
        } catch (error) {
          // Returned, not thrown: a thrown error would make withTransaction discard a healthy pooled connection.
          if (error instanceof ApiError) return { kind: "unavailable", error };
          throw error;
        }
        const etag = logbookEtag({
          playerId: player.id,
          createdAt: player.createdAt,
          logbookVersion: player.logbookVersion,
          awardsVersion: catalog.version,
          tagsVersion: catalog.tagsVersion,
        });
        if (notModified(etag)) return { kind: "not_modified", etag };

        const logbook = await loadLogbook(tx, player, catalog);
        return { kind: "ok", etag, logbook };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  /** Staff read (T14): the same snapshot and the same `loadLogbook` as `read`, with no ETag. */
  async readForStaff(principal: string): Promise<StaffAwardsOutcome> {
    return this.database.withTransaction(
      async (tx): Promise<StaffAwardsOutcome> => {
        const [player] = await tx
          .select({ id: players.id, logbookVersion: players.logbookVersion, callsign: players.callsign, anonymousSince: players.anonymousSince })
          .from(players)
          .where(eq(players.id, principal));
        if (!player) return { kind: "no_player" };
        let catalog: Awaited<ReturnType<typeof catalogInForce>>;
        try {
          catalog = await catalogInForce(tx);
        } catch (error) {
          if (error instanceof ApiError) return { kind: "unavailable", error };
          throw error;
        }
        const logbook = await loadLogbook(tx, player, catalog);
        return { kind: "ok", principal: player.id, callsign: player.callsign, anonymous: player.anonymousSince !== null, logbook };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }
}
