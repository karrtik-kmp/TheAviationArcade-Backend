import { and, asc, desc, eq } from "drizzle-orm";
import type { Tx } from "../database/database.module.js";
import type { ReleaseDealRule } from "../db/enums.js";
import { contentReleaseActivations, contentReleaseItems, contentReleases } from "../db/schema.js";
import { pointerOf } from "../content/releases/release-rules.js";
import { isDeliverableDealRule, releaseContentVersion } from "./release-deck.js";
import type { ReleaseHeader, ReleaseItemRow } from "./release-deck.js";

/**
 * The release a module delivers right now (docs/plans/server-dealt-trips.md F3/F4). ONE function for the manifest and `openTrip`, so the
 * `contentVersion` a client reads is the one a Trip is dealt from.
 */
export type ActiveRelease = {
  version: number;
  contentVersion: string;
  dealRule: "capped-distinct-answer";
  rows: readonly ReleaseItemRow[];
};

/** Release rows are insert-only, so a (module, version) never changes: memoised per process (F7). Tests that wipe and re-create releases call the reset. */
const memo = new Map<string, ActiveRelease | null>();

export function resetActiveReleaseCache(): void {
  memo.clear();
}

/**
 * The newest activation row of the module (the pointer, by `sequence`) counts only if its own `created_at >= since` (a deactivation
 * or rollback after `since` is therefore client mode; a restore after `since` is a deliberate staff act and is honoured) and its
 * release has a deliverable deal rule (F1: `nearest-ranks` has no dealer). Otherwise null = client mode.
 */
export async function readActiveRelease(db: Pick<Tx, "select">, module: string, since: Date): Promise<ActiveRelease | null> {
  const [newest] = await db
    .select({
      sequence: contentReleaseActivations.sequence,
      releaseVersion: contentReleaseActivations.releaseVersion,
      history: contentReleaseActivations.history,
      createdAt: contentReleaseActivations.createdAt,
    })
    .from(contentReleaseActivations)
    .where(eq(contentReleaseActivations.module, module))
    .orderBy(desc(contentReleaseActivations.sequence))
    .limit(1);
  const { current } = pointerOf(newest);
  if (current === null || !newest || newest.createdAt.getTime() < since.getTime()) return null;

  const key = `${module}:${current}`;
  const hit = memo.get(key);
  if (hit !== undefined) return hit;

  const [header] = await db
    .select({
      module: contentReleases.module,
      version: contentReleases.version,
      basis: contentReleases.basis,
      itemCount: contentReleases.itemCount,
      dealRule: contentReleases.dealRule,
      flightKind: contentReleases.flightKind,
      createdAt: contentReleases.createdAt,
      createdBy: contentReleases.createdBy,
      note: contentReleases.note,
    })
    .from(contentReleases)
    .where(and(eq(contentReleases.module, module), eq(contentReleases.version, current)));
  if (!header) return null; // the FK makes this unreachable
  let value: ActiveRelease | null = null;
  const dealRule: ReleaseDealRule = header.dealRule;
  if (isDeliverableDealRule(dealRule)) {
    // Exactly the ReleaseItemRow columns: the version hash covers every key of the row.
    const rows: ReleaseItemRow[] = await db
      .select({
        itemId: contentReleaseItems.itemId,
        itemVersion: contentReleaseItems.itemVersion,
        position: contentReleaseItems.position,
        rank: contentReleaseItems.rank,
        cardKey: contentReleaseItems.cardKey,
        mediaId: contentReleaseItems.mediaId,
        mediaVersion: contentReleaseItems.mediaVersion,
        photoSha256: contentReleaseItems.photoSha256,
        credit: contentReleaseItems.credit,
        deal: contentReleaseItems.deal,
      })
      .from(contentReleaseItems)
      .where(and(eq(contentReleaseItems.module, module), eq(contentReleaseItems.releaseVersion, current)))
      .orderBy(asc(contentReleaseItems.position));
    const head: ReleaseHeader = header;
    value = { version: current, contentVersion: releaseContentVersion(head, rows), dealRule, rows };
  }
  memo.set(key, value);
  return value;
}
