import { Logger } from "@nestjs/common";
import { and, eq, ne } from "drizzle-orm";
import { compareIds } from "../content/content-modules.js";
import { rowToDealItem } from "../content/deal-items.js";
import type { Tx } from "../database/database.module.js";
import { contentItems, mediaItems, mediaVersions, tripDecks } from "../db/schema.js";
import { dealTripWithPolicy } from "../rules/dealer.js";
import type { DealItem } from "../rules/dealer.js";
import type { Rank } from "../rules/ranks.js";
import type { ReleaseDeckFlight } from "./release-deck.js";

/**
 * The stored `choice.v1` Trip deck of a server-dealt Airport Spotter Trip (docs/plans/server-dealt-airport-spotter.md D-1..D-7, G2-G8).
 * Dev switch only (DEAL_FROM_ITEMS): approved items with a linked, published photo are dealt by `capped-per-airport`, and the ten Flights
 * are stored with the Trip (pinning item version and media version), so a replay answers the same deck. No release, no `cardKey`.
 */

/** Only Airport Spotter gets this deck, and only while the dev switch lists it. */
export function dealsAirport(module: string, dealFromItems: readonly string[]): boolean {
  return module === "airport-spotter" && dealFromItems.includes(module);
}

/** One dealable item with the photo facts read in the same statement (G2). */
export type AirportPoolRow = {
  item: DealItem;
  itemVersion: number;
  mediaId: number;
  mediaVersion: number;
  credit: string | null;
};

const logger = new Logger("AirportDeck");
const warned = new Set<string>();
function warnOnce(rank: Rank, why: string): void {
  if (warned.has(rank)) return;
  warned.add(rank);
  logger.warn(`airport-spotter at ${rank}: ${why}; Trips open in client mode.`);
}

const LETTERS = ["A", "B", "C", "D"] as const;

/**
 * The deck for one Trip: the pool in `compareIds` order (G5), dealt by `capped-per-airport` seeded by the trip id, mapped to stored
 * elements. Labels are the bare IATA codes (G8). Empty when the pool holds nothing at the rank or lower.
 */
export function dealAirportFlights(pool: readonly AirportPoolRow[], rank: Rank, tripId: string): ReleaseDeckFlight[] {
  const ordered = [...pool].sort((a, b) => compareIds(a.item.id, b.item.id));
  const byId = new Map(ordered.map((r) => [r.item.id, r]));
  return dealTripWithPolicy("capped-per-airport", ordered.map((r) => r.item), rank, tripId).map((f) => {
    const row = byId.get(f.itemId) as AirportPoolRow;
    return {
      itemId: row.item.id,
      itemVersion: row.itemVersion,
      cardKey: null,
      mediaId: row.mediaId,
      mediaVersion: row.mediaVersion,
      credit: row.credit,
      options: f.choices.map((label, i) => ({ id: LETTERS[i] as "A" | "B" | "C" | "D", label })),
      correctIndex: f.correctIndex,
      repeat: f.repeat,
    };
  });
}

/**
 * Read the pool in ONE statement (G2: item -> media -> published version, so the item, photo and credit cannot disagree) and store the
 * deck for a Trip that was just inserted. Demo-owned photos are left out unless the dev-demo waiver is on (user answer 2026-12-10).
 * True when a deck was stored; false = client mode (nothing dealable at the rank or lower; warned once per rank).
 */
export async function dealAirportDeck(
  tx: Tx,
  tripId: string,
  rank: Rank,
  now: Date,
  demo: { demoPrincipal: string | undefined; waiver: "dev-demo" | undefined },
): Promise<boolean> {
  const excludeDemo = demo.demoPrincipal !== undefined && demo.waiver === undefined;
  const rows = await tx
    .select({
      id: contentItems.id,
      rank: contentItems.rank,
      data: contentItems.data,
      version: contentItems.version,
      mediaId: mediaItems.id,
      mediaVersion: mediaVersions.version,
      sha256: mediaVersions.sha256,
      credit: mediaVersions.creditName,
    })
    .from(contentItems)
    .innerJoin(mediaItems, eq(mediaItems.id, contentItems.mediaId))
    .innerJoin(mediaVersions, and(eq(mediaVersions.mediaId, mediaItems.id), eq(mediaVersions.version, mediaItems.publishedVersion)))
    .where(
      and(
        eq(contentItems.module, "airport-spotter"),
        eq(contentItems.status, "approved"),
        eq(mediaItems.state, "published"),
        excludeDemo ? ne(mediaItems.owner, demo.demoPrincipal as string) : undefined,
      ),
    );
  const pool: AirportPoolRow[] = [];
  for (const r of rows) {
    const item = rowToDealItem(r);
    // G4: the photo identity is the published bytes, so one photograph is never dealt twice under two items.
    if (item) pool.push({ item: { ...item, photoKey: r.sha256 }, itemVersion: r.version, mediaId: r.mediaId, mediaVersion: r.mediaVersion, credit: r.credit });
  }
  const deck = dealAirportFlights(pool, rank, tripId);
  if (deck.length === 0) {
    warnOnce(rank, `${pool.length} dealable photographed items`);
    return false;
  }
  await tx.insert(tripDecks).values({ tripId, format: "choice.v1", deck, createdAt: now });
  return true;
}

/** Test hook: forget the once-per-rank warnings. */
export function resetAirportDeckWarnings(): void {
  warned.clear();
}
