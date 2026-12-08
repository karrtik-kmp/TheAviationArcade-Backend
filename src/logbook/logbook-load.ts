import { and, asc, desc, eq } from "drizzle-orm";
import type { Tx } from "../database/database.module.js";
import { playerClipperCards, playerCounters, playerFieldAwards, trips } from "../db/schema.js";
import type { CardModule } from "../rules/clipper-cards.js";
import type { FieldAwardId } from "../rules/field-awards.js";
import { EMPTY_COUNTERS } from "../rules/trips.js";
import type { catalogInForce } from "../trips/catalog-in-force.js";
import { toCounters } from "../trips/counters-store.js";
import { summaryOf } from "../trips/trip-completion.js";
import { RECENT_TRIPS, buildLogbook } from "./logbook.js";
import type { Logbook } from "./logbook.js";

/**
 * The body of a Logbook for one player: the counters, recent Trips, Cards and earned awards, read inside the caller's
 * transaction and built by `buildLogbook`. Shared by the player read (`LogbookService.read`, after its ETag check) and the
 * staff awards read, so both views are built by the same code from the same rows.
 */
export async function loadLogbook(
  tx: Tx,
  player: { id: string; logbookVersion: number },
  catalog: Awaited<ReturnType<typeof catalogInForce>>,
): Promise<Logbook> {
  const principal = player.id;
  const [counterRow] = await tx.select().from(playerCounters).where(eq(playerCounters.playerId, principal));
  const tripRows = await tx
    .select()
    .from(trips)
    .where(and(eq(trips.playerId, principal), eq(trips.status, "completed")))
    .orderBy(desc(trips.closedAt), desc(trips.id))
    .limit(RECENT_TRIPS);
  const cardRows = await tx
    .select()
    .from(playerClipperCards)
    .where(eq(playerClipperCards.playerId, principal))
    .orderBy(asc(playerClipperCards.firstCollectedAt), asc(playerClipperCards.cardKey));
  const awardRows = await tx.select().from(playerFieldAwards).where(eq(playerFieldAwards.playerId, principal));

  return buildLogbook({
    logbookVersion: player.logbookVersion,
    counters: counterRow ? toCounters(counterRow) : EMPTY_COUNTERS,
    recentTrips: tripRows.map((row) => {
      const s = summaryOf(row);
      return {
        tripId: s.tripId,
        module: s.module,
        localDate: s.localDate,
        flights: s.flights,
        correct: s.correct,
        miles: s.miles,
        statusPoints: s.statusPoints,
        completedAt: s.completedAt,
      };
    }),
    cards: cardRows.map((row) => ({
      key: row.cardKey,
      module: row.module as CardModule,
      timesIdentified: row.timesIdentified,
      everPerfect: row.everPerfect,
      everHintFree: row.everHintFree,
      fastestCorrectMs: row.fastestCorrectMs,
      firstCollectedAt: row.firstCollectedAt,
    })),
    earned: new Map(awardRows.map((row) => [row.awardId as FieldAwardId, row.earnedAt])),
    catalog,
  });
}
