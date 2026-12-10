/**
 * Ledger entry kinds. The SQL CHECK lists in src/db/schema.ts (miles_ledger_kind_check, hint_ledger_kind_check) are
 * the only database-side guard and are written out there as literals: adding a kind here needs a generated migration
 * that changes the CHECK. Keep both lists equal (test/schema-parity.test.ts and .e2e.test.ts enforce it).
 */
export const MILES_LEDGER_KINDS = [
  "round_award", // credit: Miles earned by a Round
  "hint_pack", // debit: the Miles hint pack (/v1/shop/miles-hint-pack), Miles spent on hints
  "store_purchase", // credit: a store Miles pack
  "trip_bonus", // credit: the perfect-Trip set bonus (ref = tripId); does not count toward milesEarned (T30)
  "store_refund", // debit: clawback of a refunded store Miles pack, at most the Miles still held
] as const;
// member_day_grant: credit, the First Class Pass hint for a new local day (ref = the local date, one per date; T31)
// ad_reward: credit, +1 for a verified LevelPlay rewarded video (ref = the LevelPlay eventId, one per event; T32)
export const HINT_LEDGER_KINDS = ["starter", "hint_pack", "round_spend", "trip_grant", "day_streak_grant", "member_day_grant", "ad_reward", "store_purchase", "store_refund"] as const;

export type MilesKind = (typeof MILES_LEDGER_KINDS)[number];
export type HintKind = (typeof HINT_LEDGER_KINDS)[number];
