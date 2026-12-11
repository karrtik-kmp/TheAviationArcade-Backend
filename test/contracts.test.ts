import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderCatalogJson } from "../src/rules/catalog.js";
import { renderDealerJson } from "../src/rules/dealer-fixture.js";
import { renderGridJson } from "../src/rules/grid-fixture.js";
import { RANKS } from "../src/rules/ranks.js";
import { renderTripOpenAirportJson, renderTripOpenChoiceJson, renderTripOpenMatchingJson } from "../src/trips/trip-open-fixture.js";

type CatalogFile = {
  format: string;
  modules: { id: string; unity: string; slug: string; ticket: number }[];
  ranks: { id: string; unity: string; name: string; statusPoints: number }[];
  trip: { flightsPerTrip: number; maxFlightsAtOwnRank: number };
};

const file = new URL("../contracts/catalog.v1.json", import.meta.url);

describe("contracts/catalog.v1.json", () => {
  it("is exactly what renderCatalogJson() produces (byte for byte)", () => {
    const committed = readFileSync(file, "utf8");
    expect(
      committed === renderCatalogJson(),
      "contracts/catalog.v1.json is out of date. Run `npm run contracts:write` and commit the result; never hand-edit it.",
    ).toBe(true);
  });

  it("is stable: 2-space indent, LF, one trailing newline, format tag first", () => {
    const text = renderCatalogJson();
    expect(text.endsWith("}\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(false);
    expect(text).not.toContain("\r");
    expect(text.startsWith('{\n  "format": "catalog.v1",\n')).toBe(true);
    expect(renderCatalogJson()).toBe(text);
  });

  describe("invariants", () => {
    const catalog = JSON.parse(renderCatalogJson()) as CatalogFile;

    it("has unique ids, unity names and slugs", () => {
      for (const list of [catalog.modules, catalog.ranks]) {
        expect(new Set(list.map((x) => x.id)).size).toBe(list.length);
        expect(new Set(list.map((x) => x.unity)).size).toBe(list.length);
      }
      expect(new Set(catalog.modules.map((m) => m.slug)).size).toBe(catalog.modules.length);
    });

    it("lists ranks lowest first, thresholds strictly ascending from trainee = 0", () => {
      expect(catalog.ranks.map((r) => r.id)).toEqual([...RANKS]);
      expect(catalog.ranks[0]).toMatchObject({ id: "trainee", statusPoints: 0 });
      for (let i = 1; i < catalog.ranks.length; i += 1) {
        expect(catalog.ranks[i]!.statusPoints).toBeGreaterThan(catalog.ranks[i - 1]!.statusPoints);
      }
    });

    it("lists modules in ticket order, tickets 1..8", () => {
      expect(catalog.modules.map((m) => m.ticket)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    });

    it("carries the trip constants", () => {
      expect(catalog.trip).toEqual({ flightsPerTrip: 10, maxFlightsAtOwnRank: 6 });
      expect(catalog.format).toBe("catalog.v1");
    });
  });
});

const dealerFile = new URL("../contracts/dealer.v2.json", import.meta.url);

describe("contracts/dealer.v2.json", () => {
  it("replaces dealer.v1.json: the stale v1 file is absent", () => {
    expect(existsSync(new URL("../contracts/dealer.v1.json", import.meta.url))).toBe(false);
  });

  it("is exactly what renderDealerJson() produces (byte for byte)", () => {
    const committed = readFileSync(dealerFile, "utf8");
    expect(
      committed === renderDealerJson(),
      "contracts/dealer.v2.json is out of date. Run `npm run contracts:write` and commit the result; never hand-edit it.",
    ).toBe(true);
  });

  it("is stable: 2-space indent, LF, one trailing newline, format tag first", () => {
    const text = renderDealerJson();
    expect(text.endsWith("}\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(false);
    expect(text).not.toContain("\r");
    expect(text.startsWith('{\n  "format": "dealer.v2",\n  "rng": "fnv1a32-utf16+xorshift32",\n')).toBe(true);
    expect(renderDealerJson()).toBe(text);
  });

  it("publishes the v2 keys in the agreed order", () => {
    expect(Object.keys(JSON.parse(renderDealerJson()))).toEqual([
      "format", "rng", "flightsPerTrip", "maxFlightsAtOwnRank", "maxFlightsPerAirport", "modulePolicy", "policyKey", "pools", "cases", "coverage",
    ]);
  });
});

const gridFile = new URL("../contracts/grid.v1.json", import.meta.url);

describe("contracts/grid.v1.json", () => {
  it("is exactly what renderGridJson() produces (byte for byte)", () => {
    const committed = readFileSync(gridFile, "utf8");
    expect(
      committed === renderGridJson(),
      "contracts/grid.v1.json is out of date. Run `npm run contracts:write` and commit the result; never hand-edit it.",
    ).toBe(true);
  });

  it("is stable: 2-space indent, LF, one trailing newline, format tag first", () => {
    const text = renderGridJson();
    expect(text.endsWith("}\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(false);
    expect(text).not.toContain("\r");
    expect(text.startsWith('{\n  "format": "grid.v1",\n  "rng": "fnv1a32-utf16+xorshift32",\n')).toBe(true);
    expect(renderGridJson()).toBe(text);
  });

  it("carries the ladder, the policy and a pool that exercises both can-deal and cannot-deal ranks", () => {
    const grid = JSON.parse(renderGridJson()) as {
      flightsPerTrip: number;
      ladder: { rank: string; unity: string; gridSide: number; directions: string[] }[];
      modulePolicy: Record<string, string>;
      pool: { id: string; rank: string }[];
      coverage: { perRank: Record<string, number> };
    };
    expect(grid.flightsPerTrip).toBe(10);
    expect(grid.ladder.map((r) => r.rank)).toEqual([...RANKS]);
    expect(grid.ladder.map((r) => r.unity)).toEqual(["Trainee", "FirstOfficer", "Captain", "CheckAirman", "ChiefPilot"]);
    expect(grid.ladder.map((r) => r.gridSide)).toEqual([6, 7, 8, 8, 8]);
    expect(grid.modulePolicy).toEqual({ "code-search": "grid-draw.v1" });
    expect(grid.pool.every((b) => b.id.startsWith("FIXTURE-"))).toBe(true);
    const counts = RANKS.map((rank) => grid.pool.filter((b) => b.rank === rank).length);
    expect(counts.every((n) => n > 0)).toBe(true);
    expect(counts.some((n) => n >= 10)).toBe(true);
    expect(counts.some((n) => n < 10)).toBe(true);
    expect(grid.coverage.perRank.trainee).toBe(10);
  });

  it("leaves dealer.v2.json without a grid policy", () => {
    expect(JSON.parse(readFileSync(dealerFile, "utf8")).modulePolicy).not.toHaveProperty("code-search");
  });
});

describe("contracts/trip-open.choice.v1.json (server-dealt Military Trips)", () => {
  const file = new URL("../contracts/trip-open.choice.v1.json", import.meta.url);
  const fixture = JSON.parse(renderTripOpenChoiceJson()) as {
    format: string;
    release: { version: number; contentVersion: string };
    cases: { rank: string; tripId: string; trip: { mode: string; release: unknown }; flights: any[] }[];
  };

  it("is exactly what renderTripOpenChoiceJson() produces (byte for byte): it regenerates with no diff", () => {
    expect(
      readFileSync(file, "utf8") === renderTripOpenChoiceJson(),
      "contracts/trip-open.choice.v1.json is out of date. Run `npm run contracts:write` and commit the result; never hand-edit it.",
    ).toBe(true);
  });

  it("covers Trainee and Captain with ten Flights each, a four-option choice and one correct answer per Flight, from a synthetic pool", () => {
    expect(fixture.format).toBe("trip-open.choice.v1");
    expect(fixture.release.contentVersion).toMatch(/^r[1-9][0-9]{0,8}-[0-9a-f]{12}$/);
    expect(fixture.cases.map((c) => c.rank)).toEqual(["trainee", "captain"]);
    for (const c of fixture.cases) {
      expect(c.trip).toEqual({ mode: "dealt", release: fixture.release });
      expect(c.flights).toHaveLength(10);
      expect(c.flights.map((f) => f.flightNumber)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      for (const f of c.flights) {
        expect(f.kind).toBe("choice");
        expect(f.itemId).toMatch(/^FIXTURE-/);
        expect(f.options.map((o: { id: string }) => o.id)).toEqual(["A", "B", "C", "D"]);
        expect(f.options[f.correctIndex].label).toMatch(/^Fixture Answer /);
        expect(f.photo.url).toMatch(/^https:\/\/fixture\.b-cdn\.net\//);
      }
    }
  });

  it("leaves dealer.v2.json byte-identical to its renderer (the deal itself is unchanged)", () => {
    expect(readFileSync(dealerFile, "utf8")).toBe(renderDealerJson());
  });
});

describe("contracts/trip-open.matching.v1.json (server-dealt ATC Match and Call Sign Match Trips)", () => {
  const file = new URL("../contracts/trip-open.matching.v1.json", import.meta.url);
  const fixture = JSON.parse(renderTripOpenMatchingJson()) as {
    format: string;
    cases: { rank: string; trip: unknown; matchingBoards: { id: string; seed: number; pairs: { id: string; left: string; right: string }[] }[] }[];
  };

  it("is exactly what renderTripOpenMatchingJson() produces (byte for byte): it regenerates with no diff", () => {
    expect(
      readFileSync(file, "utf8") === renderTripOpenMatchingJson(),
      "contracts/trip-open.matching.v1.json is out of date. Run `npm run contracts:write` and commit the result; never hand-edit it.",
    ).toBe(true);
  });

  it("holds ten distinct synthetic boards of five pairs, Unity key order, a non-negative int32 seed, no timer or photo", () => {
    expect(fixture.format).toBe("trip-open.matching.v1");
    const c = fixture.cases[0]!;
    expect(c.trip).toEqual({ mode: "dealt", release: null });
    expect(c.matchingBoards).toHaveLength(10);
    expect(new Set(c.matchingBoards.map((b) => b.id)).size).toBe(10);
    for (const b of c.matchingBoards) {
      expect(Object.keys(b)).toEqual(["id", "seed", "pairs"]);
      expect(b.id).toMatch(/^FIXTURE-/);
      expect(Number.isInteger(b.seed) && b.seed >= 0 && b.seed <= 0x7fffffff).toBe(true);
      expect(b.pairs).toHaveLength(5);
      expect(Object.keys(b.pairs[0]!)).toEqual(["id", "left", "right"]);
    }
  });
});

describe("contracts/trip-open.airport.v1.json (server-dealt Airport Spotter Trips)", () => {
  const file = new URL("../contracts/trip-open.airport.v1.json", import.meta.url);
  const fixture = JSON.parse(renderTripOpenAirportJson()) as {
    format: string;
    cases: { rank: string; trip: unknown; flights: any[] }[];
  };

  it("is exactly what renderTripOpenAirportJson() produces (byte for byte): it regenerates with no diff", () => {
    expect(
      readFileSync(file, "utf8") === renderTripOpenAirportJson(),
      "contracts/trip-open.airport.v1.json is out of date. Run `npm run contracts:write` and commit the result; never hand-edit it.",
    ).toBe(true);
  });

  it("holds ten Flights with release null, bare IATA code labels, null cardKey and a null credit, no timer or crop", () => {
    expect(fixture.format).toBe("trip-open.airport.v1");
    const c = fixture.cases[0]!;
    expect(c.trip).toEqual({ mode: "dealt", release: null });
    expect(c.flights).toHaveLength(10);
    expect(c.flights.map((f) => f.flightNumber)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    for (const f of c.flights) {
      expect(Object.keys(f)).toEqual(["flightNumber", "kind", "itemId", "cardKey", "photo", "credit", "options", "correctIndex", "repeat"]);
      expect(f.itemId).toMatch(/^FIXTURE-/);
      expect(f.cardKey).toBeNull();
      expect(f.options.map((o: { label: string }) => o.label).every((l: string) => /^[A-Z]{3}$/.test(l))).toBe(true);
      expect(f.correctIndex).toBeGreaterThanOrEqual(0);
      expect(f.correctIndex).toBeLessThanOrEqual(3);
      expect(new Set(f.options.map((o: { label: string }) => o.label)).size).toBe(4);
    }
    expect(c.flights.some((f) => f.credit === null)).toBe(true);
  });
});
