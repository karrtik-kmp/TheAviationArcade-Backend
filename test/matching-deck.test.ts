import { describe, expect, it } from "vitest";
import { fnv1a } from "../src/rules/dealer.js";
import { drawGridBoards } from "../src/rules/grid-draw.js";
import { dealsMatching, deckToMatchingBoards, matchingSeed } from "../src/trips/matching-deck.js";

const TRIP = "00000000-0000-4000-8000-000000000001";

describe("matching deck (docs/plans/server-dealt-matching.md D-4, D-5, G6, G7, G12)", () => {
  it("dealsMatching: only the two matching modules, only while the switch lists them", () => {
    expect(dealsMatching("atc-match", ["atc-match"])).toBe(true);
    expect(dealsMatching("call-sign-match", ["code-search", "call-sign-match"])).toBe(true);
    expect(dealsMatching("atc-match", [])).toBe(false);
    expect(dealsMatching("atc-match", ["call-sign-match"])).toBe(false);
    expect(dealsMatching("code-search", ["code-search"])).toBe(false);
    expect(dealsMatching("aircraft-identifier-military", ["atc-match"])).toBe(false);
  });

  it("ASSUMPTION: the seed is fnv1a(tripId:flightNumber), flightNumber 1-based, masked to a non-negative int32", () => {
    for (let n = 1; n <= 10; n++) {
      const seed = matchingSeed(TRIP, n);
      expect(seed).toBe(fnv1a(`${TRIP}:${n}`) & 0x7fffffff);
      expect(seed).toBeGreaterThanOrEqual(0);
      expect(seed).toBeLessThanOrEqual(0x7fffffff);
    }
    expect(matchingSeed(TRIP, 1)).not.toBe(matchingSeed(TRIP, 2));
    expect(matchingSeed(TRIP, 1)).toBe(1318322299); // pinned literal: catches a recipe changed in code and test together
  });

  it("ASSUMPTION: a board is dealt from its own rank only; the draw over a 750-round pool is pinned to a literal id list", () => {
    const pool = [
      ...Array.from({ length: 750 }, (_, i) => ({ id: `ATM-TR-${String(i + 1).padStart(4, "0")}`, rank: "trainee" as const })),
      ...Array.from({ length: 20 }, (_, i) => ({ id: `ATM-FO-${String(i + 1).padStart(4, "0")}`, rank: "first-officer" as const })),
    ];
    const ids = drawGridBoards(pool, "trainee", TRIP).map((b) => b.id);
    expect(ids).toEqual(["ATM-TR-0625", "ATM-TR-0082", "ATM-TR-0685", "ATM-TR-0573", "ATM-TR-0718", "ATM-TR-0712", "ATM-TR-0544", "ATM-TR-0265", "ATM-TR-0063", "ATM-TR-0619"]);
    expect(new Set(ids).size).toBe(10);
    expect(drawGridBoards(pool.slice(750, 758), "first-officer", TRIP)).toEqual([]); // under 10 at the rank: nothing dealt
  });

  it("deckToMatchingBoards rebuilds Unity's key order (id, seed, pairs[id, left, right]) from jsonb-shuffled keys", () => {
    const stored = [
      {
        itemVersion: 3,
        itemId: "ATM-TR-0001",
        board: { pairs: [{ right: "JFK", left: "New York", id: "JFK", extra: 1 }], seed: 7, id: "ATM-TR-0001", durationSeconds: 9 },
      },
    ];
    const [board] = deckToMatchingBoards(stored);
    expect(JSON.stringify(board)).toBe('{"id":"ATM-TR-0001","seed":7,"pairs":[{"id":"JFK","left":"New York","right":"JFK"}]}');
    expect(() => deckToMatchingBoards({})).toThrow();
  });
});
