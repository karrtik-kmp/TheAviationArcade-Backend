import { describe, expect, it } from "vitest";
import { DEALER_POOLS } from "./dealer-cases.js";
import { dealAirportFlights, dealsAirport } from "../src/trips/airport-deck.js";
import type { AirportPoolRow } from "../src/trips/airport-deck.js";
import { deckToFlights } from "../src/trips/trip-deck.js";
import { dealTripWithPolicy } from "../src/rules/dealer.js";
import type { DealItem } from "../src/rules/dealer.js";
import { RANKS } from "../src/rules/ranks.js";
import type { Rank } from "../src/rules/ranks.js";
import { compareIds } from "../src/content/content-modules.js";

// The Airport Spotter deal (docs/plans/server-dealt-airport-spotter.md, slice A1): the pure half of airport-deck.ts. The one-statement
// pool read, the demo rule and the replay are in test/airport-trips.e2e.test.ts.

const asRows = (items: readonly DealItem[]): AirportPoolRow[] =>
  items.map((item, i) => ({ item, itemVersion: 1, mediaId: 100 + i, mediaVersion: 1, credit: i % 2 === 0 ? `Credit ${i}` : null }));
const pool = (name: string) => DEALER_POOLS[name] as readonly DealItem[];
const answerOf = (items: readonly DealItem[], id: string) => (items.find((i) => i.id === id) as DealItem).answer;
const tally = (xs: string[]) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>());

describe("dealsAirport", () => {
  it("is true only for airport-spotter with the switch listing it", () => {
    expect(dealsAirport("airport-spotter", ["airport-spotter"])).toBe(true);
    expect(dealsAirport("airport-spotter", ["atc-match", "code-search"])).toBe(false);
    expect(dealsAirport("airport-spotter", [])).toBe(false);
    expect(dealsAirport("identifier", ["airport-spotter"])).toBe(false);
  });
});

describe("dealAirportFlights", () => {
  const items = pool("airport-v1");
  const rows = asRows(items);

  it("is dealTripWithPolicy(capped-per-airport) over the pool in compareIds order, seeded by the trip id", () => {
    const shuffled = [...rows].reverse();
    for (const rank of RANKS) {
      const expected = dealTripWithPolicy("capped-per-airport", [...items].sort((a, b) => compareIds(a.id, b.id)), rank, "trip-x");
      const deck = dealAirportFlights(shuffled, rank, "trip-x");
      expect(deck.map((f) => [f.itemId, f.correctIndex, f.repeat])).toEqual(expected.map((f) => [f.itemId, f.correctIndex, f.repeat]));
      expect(deck.map((f) => f.options.map((o) => o.label))).toEqual(expected.map((f) => [...f.choices]));
    }
  });

  it("orders ids numerically on the suffix (apt-a2 before apt-a10) so input order cannot matter", () => {
    const synth = ["apt-a10", "apt-a2", "apt-a1"].map((id, n): DealItem => ({ id, rank: "trainee", photoKey: id, answer: ["LAX", "DFW", "ORD"][n] as string, wrong: ["A", "B", "C"] }));
    const r = asRows(synth);
    const a = dealAirportFlights(r, "trainee", "t");
    const b = dealAirportFlights([...r].reverse(), "trainee", "t");
    expect(a).toEqual(b);
  });

  it("stores the element shape: bare IATA labels A-D, cardKey null, the pinned item, media and credit", () => {
    const deck = dealAirportFlights(rows, "trainee", "trip-1");
    expect(deck).toHaveLength(10);
    for (const f of deck) {
      const row = rows.find((r) => r.item.id === f.itemId) as AirportPoolRow;
      expect(Object.keys(f).sort()).toEqual(["cardKey", "correctIndex", "credit", "itemId", "itemVersion", "mediaId", "mediaVersion", "options", "repeat"]);
      expect(f.cardKey).toBeNull();
      expect([f.mediaId, f.mediaVersion, f.itemVersion, f.credit]).toEqual([row.mediaId, row.mediaVersion, row.itemVersion, row.credit]);
      expect(f.options.map((o) => o.id)).toEqual(["A", "B", "C", "D"]);
      expect(f.options.every((o) => /^[A-Z]{3}$/.test(o.label))).toBe(true);
      expect(f.options[f.correctIndex]?.label).toBe(answerOf(items, f.itemId));
    }
  });

  it("Airport Trainee deals its 4 photos 3/2/3/2: 5 LAX and 5 DFW (P5)", () => {
    for (const seed of ["trip-1", "trip-2", "trip-3"]) {
      const deck = dealAirportFlights(rows, "trainee", seed);
      const perPhoto = [...tally(deck.map((f) => f.itemId)).values()].sort();
      expect(perPhoto).toEqual([2, 2, 3, 3]);
      const perAirport = tally(deck.map((f) => answerOf(items, f.itemId)));
      expect([perAirport.get("LAX"), perAirport.get("DFW"), perAirport.size]).toEqual([5, 5, 2]);
    }
  });

  it("First Officer relaxes the per-airport cap to 3 and no further (P3)", () => {
    const deck = dealAirportFlights(rows, "first-officer", "trip-1");
    const firsts = deck.filter((f) => !f.repeat).map((f) => answerOf(items, f.itemId));
    expect(Math.max(...tally(firsts).values())).toBe(3);
  });

  // P2 (cap beats own-rank 6) and P3 are pinned on these pools in test/dealer.test.ts; here we only prove the Airport deal IS that dealer.
  it("deals the cap-precedence and step-relax pools exactly as dealTripWithPolicy (P2, P3 pinned in dealer.test.ts)", () => {
    for (const name of ["airport-precedence", "airport-step-relax"]) {
      const its = pool(name);
      for (const rank of RANKS) {
        const expected = dealTripWithPolicy("capped-per-airport", [...its].sort((a, b) => compareIds(a.id, b.id)), rank, "trip-1");
        expect(dealAirportFlights(asRows(its), rank, "trip-1").map((f) => [f.itemId, f.repeat]), `${name} ${rank}`).toEqual(
          expected.map((f) => [f.itemId, f.repeat]),
        );
      }
    }
  });

  it("never deals a higher rank", () => {
    const order: readonly Rank[] = RANKS;
    for (const rank of RANKS) {
      const deck = dealAirportFlights(rows, rank, "trip-2");
      for (const f of deck) {
        const own = (items.find((i) => i.id === f.itemId) as DealItem).rank;
        expect(order.indexOf(own)).toBeLessThanOrEqual(order.indexOf(rank));
      }
    }
  });

  it("an empty pool, or one with nothing at the rank or lower, deals nothing (client mode)", () => {
    expect(dealAirportFlights([], "trainee", "t")).toEqual([]);
    expect(dealAirportFlights(asRows(pool("all-higher")), "trainee", "t")).toEqual([]);
  });

  it("a short pool repeats to 10 Flights (D5, G7)", () => {
    const deck = dealAirportFlights(asRows(pool("airport-strict-repeat").slice(0, 4)), "trainee", "t");
    expect(deck).toHaveLength(10);
    expect(deck.some((f) => f.repeat)).toBe(true);
  });

  it("ASSUMPTION: the photo identity is the published sha256, so two items on the same bytes are never both dealt", () => {
    const twins = pool("airport-strict-repeat")
      .slice(0, 4)
      .map((item): DealItem => ({ ...item, photoKey: "same-sha" }));
    const deck = dealAirportFlights(asRows(twins), "trainee", "t");
    expect(deck.filter((f) => !f.repeat)).toHaveLength(1);
  });

  it("survives a jsonb round trip and maps to wire Flights (open and replay share deckToFlights)", () => {
    const deck = dealAirportFlights(rows, "captain", "trip-9");
    const stored = JSON.parse(JSON.stringify(deck)) as typeof deck;
    const at = new Date("2026-12-01T00:00:00Z");
    const versions = rows.map((r) => ({
      mediaId: r.mediaId, version: r.mediaVersion, sha256: "a".repeat(64), contentType: "image/png" as const, byteSize: 10, width: 64, height: 48,
      creditName: r.credit, creditRequired: false, licenceName: "CC0", licenceWaiver: null, licenceUrl: null, sourceUrl: null, attributionText: null,
      rightsStatement: "v1_own" as const, rightsStatedBy: "x", rightsStatedAt: at, description: null, title: null, publishedAt: at, createdBy: "x", createdAt: at, updatedAt: at, updatedBy: "x",
    }));
    const wire = deckToFlights(stored, versions, undefined, new Date("2026-12-10T00:00:00Z"));
    expect(wire.map((f) => f.flightNumber)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(wire.map((f) => [f.itemId, f.cardKey, f.credit, f.correctIndex, f.repeat])).toEqual(deck.map((f) => [f.itemId, null, f.credit, f.correctIndex, f.repeat]));
  });
});
