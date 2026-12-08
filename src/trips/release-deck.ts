import { canonicalJson, sha256Hex } from "../content/documents/canonical.js";
import type { ReleaseDealRule } from "../db/enums.js";
import { dealTripWithPolicy, type DealItem } from "../rules/dealer.js";
import type { Rank } from "../rules/ranks.js";

/** The release header columns `releaseContentVersion` hashes (a `content_releases` row). */
export type ReleaseHeader = {
  readonly module: string;
  readonly version: number;
  readonly basis: string;
  readonly itemCount: number;
  readonly dealRule: string;
  readonly flightKind: string;
  readonly createdAt: Date;
  readonly createdBy: string;
  readonly note: string | null;
};

/** The item columns the deal and the stored deck need (a `content_release_items` row). */
export type ReleaseItemRow = {
  readonly itemId: string;
  readonly itemVersion: number;
  readonly position: number;
  readonly rank: string;
  readonly cardKey: string | null;
  readonly mediaId: number;
  readonly mediaVersion: number;
  readonly photoSha256: string;
  readonly credit: string | null;
  readonly deal: unknown; // { answer, wrong: [3 strings] }
};

/** One element of a stored `choice.v1` deck (server-dealt Trips, F6/F10). No URLs: links are minted on read. */
export type ReleaseDeckFlight = {
  readonly itemId: string;
  readonly itemVersion: number;
  readonly cardKey: string | null;
  readonly mediaId: number;
  readonly mediaVersion: number;
  readonly credit: string | null;
  readonly options: readonly { readonly id: "A" | "B" | "C" | "D"; readonly label: string }[];
  readonly correctIndex: 0 | 1 | 2 | 3;
  readonly repeat: boolean;
};

const VERSION_RECIPE = 1; // bump only with a new pinned test value: it changes every release's contentVersion

/**
 * `r<version>-<first 12 hex of sha256(canonical JSON of the recipe)>`. Computed, never stored (F7). Rows are ordered by
 * `position` so the input order cannot matter; Dates become ISO strings because canonical JSON refuses a Date.
 */
export function releaseContentVersion(header: ReleaseHeader, rows: readonly ReleaseItemRow[]): string {
  const items = [...rows].sort((a, b) => a.position - b.position);
  const recipe = { v: VERSION_RECIPE, header: { ...header, createdAt: header.createdAt.toISOString() }, items };
  return `r${header.version}-${sha256Hex(canonicalJson(recipe)).slice(0, 12)}`;
}

/**
 * Only releases dealt by the v2 rule are delivered (plan F1). `nearest-ranks` (releases before 0.37.0) has no dealer any more, so such a
 * release is not eligible: the caller keeps client mode, and staff re-upload it to deliver it.
 */
export function isDeliverableDealRule(rule: ReleaseDealRule): rule is "capped-distinct-answer" {
  return rule === "capped-distinct-answer";
}

const LETTERS = ["A", "B", "C", "D"] as const;

/**
 * The deck for one Trip: `dealTripWithPolicy` (which already orders the answers) over the release rows in `position` order,
 * seeded by the trip id, mapped to stored elements. An empty result is returned as is; the caller throws (F2).
 */
export function dealReleaseDeck(rows: readonly ReleaseItemRow[], rank: Rank, tripId: string, dealRule: ReleaseDealRule): ReleaseDeckFlight[] {
  if (!isDeliverableDealRule(dealRule)) throw new Error(`release deal rule ${dealRule} is not deliverable`);
  const ordered = [...rows].sort((a, b) => a.position - b.position);
  const byId = new Map(ordered.map((r) => [r.itemId, r]));
  const pool: DealItem[] = ordered.map((r) => {
    const deal = r.deal as { answer: string; wrong: [string, string, string] };
    return { id: r.itemId, rank: r.rank as Rank, photoKey: r.photoSha256, answer: deal.answer, wrong: deal.wrong };
  });
  return dealTripWithPolicy("capped-distinct-answer", pool, rank, tripId).map((f) => {
    const row = byId.get(f.itemId) as ReleaseItemRow;
    return {
      itemId: row.itemId,
      itemVersion: row.itemVersion,
      cardKey: row.cardKey,
      mediaId: row.mediaId,
      mediaVersion: row.mediaVersion,
      credit: row.credit,
      options: f.choices.map((label, i) => ({ id: LETTERS[i] as "A" | "B" | "C" | "D", label })),
      correctIndex: f.correctIndex,
      repeat: f.repeat,
    };
  });
}
