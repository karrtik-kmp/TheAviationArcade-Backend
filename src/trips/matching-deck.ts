import { Logger } from "@nestjs/common";
import { and, eq, inArray } from "drizzle-orm";
import { compareIds } from "../content/content-modules.js";
import { MATCHING_MODULES, rowToMatchingBoard } from "../content/matching-boards.js";
import type { MatchingBoardPair, MatchingModule } from "../content/matching-boards.js";
import type { Tx } from "../database/database.module.js";
import { contentItems, tripDecks } from "../db/schema.js";
import { fnv1a } from "../rules/dealer.js";
import { drawGridBoards } from "../rules/grid-draw.js";
import type { Rank } from "../rules/ranks.js";

/**
 * The stored `matching.v1` Trip deck of ATC Match and Call Sign Match (docs/plans/server-dealt-matching.md D-3..D-5, G5, G7). Same
 * arrangement as Code Search (`trip-deck.ts`, which is not touched): ten whole stored 5-pair rounds drawn by `grid-draw.v1` from
 * the Trip's own rank, copied into `trip_decks` with the Trip and never changed. Dev switch only (DEAL_FROM_ITEMS). Trade-off (G5):
 * the draw is over ids and the data read follows it, so one invalid row in a pool of ~750 sends about 1.3% of opens to client mode;
 * acceptable only because import and edit validate.
 */

/** Only the two matching modules ever get a matching.v1 deck, and only while the dev switch lists them. */
export function dealsMatching(module: string, dealFromItems: readonly string[]): module is MatchingModule {
  return (MATCHING_MODULES as readonly string[]).includes(module) && dealFromItems.includes(module);
}

export type MatchingWireBoard = { id: string; seed: number; pairs: MatchingBoardPair[] };
type DeckElement = { itemId: string; itemVersion: number; board: MatchingWireBoard };

const logger = new Logger("MatchingDeck");
const warned = new Set<string>();
function warnOnce(module: string, rank: Rank, why: string): void {
  const key = `${module}:${rank}`;
  if (warned.has(key)) return;
  warned.add(key);
  logger.warn(`${module} at ${rank}: ${why}; Trips open in client mode.`);
}

/** `fnv1a(tripId:flightNumber)` masked to a non-negative int32 (C# int). flightNumber is 1-based. */
export function matchingSeed(tripId: string, flightNumber: number): number {
  return (fnv1a(`${tripId}:${flightNumber}`) & 0x7fffffff);
}

/**
 * Draw and store the deck for a Trip that was just inserted. True when ten boards were stored; false = client mode (fewer than
 * ten approved rounds at the rank, or a drawn row that changed or no longer validates between the draw and the data read).
 */
export async function dealMatchingDeck(tx: Tx, module: MatchingModule, tripId: string, rank: Rank, now: Date): Promise<boolean> {
  const listed = await tx
    .select({ id: contentItems.id, version: contentItems.version })
    .from(contentItems)
    .where(and(eq(contentItems.module, module), eq(contentItems.status, "approved"), eq(contentItems.rank, rank)));
  listed.sort((a, b) => compareIds(a.id, b.id));
  const drawn = drawGridBoards(
    listed.map((row) => ({ ...row, rank })),
    rank,
    tripId,
  );
  if (drawn.length === 0) {
    warnOnce(module, rank, `${listed.length} approved rounds (10 needed)`);
    return false;
  }

  // The data read repeats the module, approved, rank and version predicates: a row retired, rank-edited or edited since the draw is not dealt.
  const fetched = await tx
    .select({ id: contentItems.id, version: contentItems.version, data: contentItems.data })
    .from(contentItems)
    .where(
      and(
        eq(contentItems.module, module),
        eq(contentItems.status, "approved"),
        eq(contentItems.rank, rank),
        inArray(
          contentItems.id,
          drawn.map((d) => d.id),
        ),
      ),
    );
  const byId = new Map(fetched.map((row) => [row.id, row]));
  const deck: DeckElement[] = [];
  for (const [i, entry] of drawn.entries()) {
    const row = byId.get(entry.id);
    const pairs = row && row.version === entry.version ? rowToMatchingBoard(module, row) : undefined;
    if (!row || !pairs) {
      warnOnce(module, rank, `drawn round ${entry.id} changed or no longer validates`);
      return false;
    }
    deck.push({ itemId: row.id, itemVersion: row.version, board: { id: row.id, seed: matchingSeed(tripId, i + 1), pairs } });
  }
  await tx.insert(tripDecks).values({ tripId, format: "matching.v1", deck, createdAt: now });
  return true;
}

/** The Trip's stored matching boards in deal order, or undefined when it has no `matching.v1` deck (client mode). */
export async function readMatchingBoards(tx: Tx, tripId: string): Promise<MatchingWireBoard[] | undefined> {
  const [row] = await tx.select({ format: tripDecks.format, deck: tripDecks.deck }).from(tripDecks).where(eq(tripDecks.tripId, tripId));
  if (!row || row.format !== "matching.v1") return undefined;
  return deckToMatchingBoards(row.deck);
}

/**
 * The one mapper from a stored deck to the response boards, for the open and the replay. jsonb does not keep key order, so each
 * board is rebuilt in Unity's order: id, seed, pairs[{ id, left, right }]. `durationSeconds` and `leftImageUrl` are not sent.
 */
export function deckToMatchingBoards(deck: unknown): MatchingWireBoard[] {
  if (!Array.isArray(deck)) throw new Error("Stored Trip deck is not a list.");
  return (deck as DeckElement[]).map(({ board }) => ({
    id: board.id,
    seed: board.seed,
    pairs: board.pairs.map((p) => ({ id: p.id, left: p.left, right: p.right })),
  }));
}

/** Test hook: forget the once-per-module-and-rank warnings. */
export function resetMatchingDeckWarnings(): void {
  warned.clear();
}
