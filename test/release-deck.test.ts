import { describe, expect, it } from "vitest";
import { dealTripWithPolicy, type DealItem } from "../src/rules/dealer.js";
import type { Rank } from "../src/rules/ranks.js";
import { dealReleaseDeck, isDeliverableDealRule, type ReleaseItemRow } from "../src/trips/release-deck.js";

function row(n: number, rank: Rank, answer = `Answer ${n}`): ReleaseItemRow {
  return {
    itemId: `FIXTURE-${n}`,
    itemVersion: 1,
    position: n,
    rank,
    cardKey: `mil:answer${n}`,
    mediaId: 100 + n,
    mediaVersion: 2,
    photoSha256: n.toString(16).padStart(64, "0"),
    credit: n % 2 ? `Credit ${n}` : null,
    deal: { answer, wrong: [`W${n}a`, `W${n}b`, `W${n}c`] },
  };
}
const pool = (count: number, rank: Rank): ReleaseItemRow[] => Array.from({ length: count }, (_, i) => row(i + 1, rank));
const asItems = (rows: ReleaseItemRow[]): DealItem[] =>
  rows.map((r) => ({ id: r.itemId, rank: r.rank as Rank, photoKey: r.photoSha256, answer: (r.deal as { answer: string }).answer, wrong: (r.deal as { wrong: string[] }).wrong }));

describe("dealReleaseDeck", () => {
  const rows = [...pool(8, "trainee"), ...pool(20, "first-officer").map((r, i) => ({ ...r, itemId: `FIXTURE-F${i}`, position: 100 + i, photoSha256: `f${i}`.padStart(64, "0") }))];

  it("is deterministic for the same inputs and differs by trip id", () => {
    expect(dealReleaseDeck(rows, "first-officer", "trip-1", "capped-distinct-answer")).toEqual(dealReleaseDeck(rows, "first-officer", "trip-1", "capped-distinct-answer"));
    expect(dealReleaseDeck(rows, "first-officer", "trip-1", "capped-distinct-answer")).not.toEqual(dealReleaseDeck(rows, "first-officer", "trip-2", "capped-distinct-answer"));
  });

  it("deals the same Flights, in the same order, as dealTripWithPolicy", () => {
    const deck = dealReleaseDeck(rows, "first-officer", "trip-1", "capped-distinct-answer");
    const direct = dealTripWithPolicy("capped-distinct-answer", asItems(rows), "first-officer", "trip-1");
    expect(deck.map((f) => f.itemId)).toEqual(direct.map((f) => f.itemId));
    expect(deck.map((f) => f.correctIndex)).toEqual(direct.map((f) => f.correctIndex));
    expect(deck.map((f) => f.options.map((o) => o.label))).toEqual(direct.map((f) => [...f.choices]));
    expect(deck.map((f) => f.repeat)).toEqual(direct.map((f) => f.repeat));
  });

  it("gives 4 options A-D with exactly one correct and carries the frozen row fields", () => {
    for (const f of dealReleaseDeck(rows, "first-officer", "trip-3", "capped-distinct-answer")) {
      const src = rows.find((r) => r.itemId === f.itemId) as ReleaseItemRow;
      expect(f.options.map((o) => o.id)).toEqual(["A", "B", "C", "D"]);
      const answer = (src.deal as { answer: string }).answer;
      expect(f.options.filter((o) => o.label === answer)).toHaveLength(1);
      expect(f.options[f.correctIndex]?.label).toBe(answer);
      expect(f).toMatchObject({ itemVersion: 1, cardKey: src.cardKey, mediaId: src.mediaId, mediaVersion: 2, credit: src.credit });
    }
  });

  it("flags D5 repeats on a thin pool: 10 Flights from 3 items", () => {
    const deck = dealReleaseDeck(pool(3, "trainee"), "trainee", "trip-1", "capped-distinct-answer");
    expect(deck).toHaveLength(10);
    expect(new Set(deck.map((f) => f.itemId)).size).toBe(3);
    expect(deck.filter((f) => f.repeat)).toHaveLength(7);
    expect(deck.filter((f) => !f.repeat)).toHaveLength(3);
  });

  it("a Trainee pool of 7 gives 10 Flights", () => {
    const deck = dealReleaseDeck(pool(7, "trainee"), "trainee", "trip-1", "capped-distinct-answer");
    expect(deck).toHaveLength(10);
    expect(new Set(deck.map((f) => f.itemId)).size).toBe(7);
  });

  it("replays a frozen 5-wrong deal to the same choices (N > 3: shuffle all 5, keep 3)", () => {
    const wide = pool(3, "trainee").map((r) => ({ ...r, deal: { answer: (r.deal as { answer: string }).answer, wrong: ["a", "b", "c", "d", "e"].map((w) => `W${r.position}${w}`) } }));
    const deck = dealReleaseDeck(wide, "trainee", "frozen-5-wrong", "capped-distinct-answer");
    expect(deck).toHaveLength(10);
    for (const f of deck) {
      const wrongs = f.options.filter((_, i) => i !== f.correctIndex).map((o) => o.label);
      expect(new Set(wrongs).size).toBe(3);
    }
    expect(deck.slice(0, 4).map((f) => `${f.itemId} ${f.correctIndex} ${f.options.map((o) => o.label).join("|")}`)).toMatchInlineSnapshot(`
      [
        "FIXTURE-1 1 W1e|Answer 1|W1d|W1b",
        "FIXTURE-3 2 W3e|W3a|Answer 3|W3b",
        "FIXTURE-3 3 W3b|W3a|W3e|Answer 3",
        "FIXTURE-2 2 W2c|W2d|Answer 2|W2a",
      ]
    `);
  });

  it("returns an empty deck as is when nothing at or below the rank exists", () => {
    expect(dealReleaseDeck(pool(5, "captain"), "trainee", "trip-1", "capped-distinct-answer")).toEqual([]);
  });

  it("deals capped-distinct-answer releases and refuses nearest-ranks (not deliverable, plan F1)", () => {
    const rows = pool(12, "trainee");
    expect(dealReleaseDeck(rows, "trainee", "trip-1", "capped-distinct-answer").map((f) => f.itemId))
      .toEqual(dealTripWithPolicy("capped-distinct-answer", asItems(rows), "trainee", "trip-1").map((f) => f.itemId));
    expect(isDeliverableDealRule("nearest-ranks")).toBe(false);
    expect(() => dealReleaseDeck(rows, "trainee", "trip-1", "nearest-ranks")).toThrow(/not deliverable/);
  });
});
