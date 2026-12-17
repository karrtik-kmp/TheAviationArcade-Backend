import { existsSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { militaryMapping } from "../src/content/modules/military.js";
import { readFirstSheet } from "../src/content/xlsx.js";
import { FLIGHTS_PER_TRIP, MAX_FLIGHTS_AT_OWN_RANK, MAX_FLIGHTS_PER_AIRPORT, RANK_CATALOG } from "../src/rules/catalog.js";
import { militaryCardKey } from "../src/rules/clipper-cards.js";
import {
  DEAL_POLICY,
  DealNotSupportedError,
  DeckRandom,
  dealAnswerKey,
  dealAnswerKeyIsPortable,
  dealablePool,
  dealTrip,
  dealTripWithPolicy,
  fnv1a,
  tripCoverage,
  type DealItem,
  type DealPolicy,
  type DealtFlight,
  type RankCoverage,
} from "../src/rules/dealer.js";
import { MODULE_IDS, type ModuleId } from "../src/rules/modules.js";
import { DEALER_POOLS, dealerCases, renderDealerJson } from "./dealer-cases.js";
import { RANKS, rankIndex, type Rank } from "../src/rules/ranks.js";

// Dealer contract v2. Mirrors Unity MilitaryMockDeckTests and InProcessMockDeckParityTests (names kept aligned),
// on in-memory pools, plus the user's rulings of 2026-12-02 (P1-P4, D5, hard cap, Airport Spotter).

const MILITARY = "aircraft-identifier-military" as const;
const COMMERCIAL = "identifier" as const;
const AIRPORT = "airport-spotter" as const;

function item(id: string, rank: Rank, answer: string, photoKey = `photo-${id}`): DealItem {
  return { id, rank, photoKey, answer, wrong: [`${id}-w1`, `${id}-w2`, `${id}-w3`] };
}

/** `perRank` items for every rank, ids `Rank-n`, distinct answers and photos. */
function evenPool(perRank: number): DealItem[] {
  const pool: DealItem[] = [];
  for (const rank of RANKS) for (let i = 0; i < perRank; i++) pool.push(item(`${rank}-${i}`, rank, `${rank} aircraft ${i}`));
  return pool;
}

/** Items by rank index list, ids q0.. (the same pools the independent reference port dealt for the goldens). */
function indexedPool(ranks: readonly number[]): DealItem[] {
  return ranks.map((r, i) => ({
    id: `q${i}`,
    rank: RANKS[r] as Rank,
    photoKey: `p${i}`,
    answer: `Ans ${i}`,
    wrong: [`w${i}a`, `w${i}b`, `w${i}c`] as const,
  }));
}

const byId = (pool: readonly DealItem[]) => new Map(pool.map((p) => [p.id, p]));
const seeds = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}-${i}`);
const flat = (deck: readonly DealtFlight[]) => deck.map((f) => `${f.itemId}:${f.correctIndex}:${f.choices.join(",")}`).join("/");
const distinctIds = (deck: readonly DealtFlight[]) => new Set(deck.map((f) => f.itemId)).size;
const answersOf = (pool: readonly DealItem[], deck: readonly DealtFlight[]) => {
  const by = byId(pool);
  return deck.map((f) => (by.get(f.itemId) as DealItem).answer);
};
const countBy = (values: readonly string[]) => {
  const out = new Map<string, number>();
  for (const v of values) out.set(v, (out.get(v) ?? 0) + 1);
  return out;
};
/** The dealable questions at the pilot's rank or below: what a Trip can draw on. */
const ownAndLower = (pool: readonly DealItem[], rank: Rank) => pool.filter((p) => rankIndex(p.rank) <= rankIndex(rank));

// ---- the client's Military sheet, when the docs folder is present ----

const CLIENT_FILE = new URL("../../docs/Airplane Games/Airplane Games/Military Airplane Identifier v1.xlsx", import.meta.url);
const haveSheet = existsSync(CLIENT_FILE);
let sheetPool: DealItem[] = [];
let sheetAnswers: string[] = [];
let sheetLeftOut: string[] = [];

beforeAll(async () => {
  if (!haveSheet) return;
  const parsed = militaryMapping.parse(await readFirstSheet(readFileSync(CLIENT_FILE)));
  // The parser leaves out the blank-file B-1B row (sheet row 10); Unity's number for a row is its sheet row - 3, which MILITARY_PINNED_IDS
  // carries for every other file name, so each parsed row's pin must be exactly that number.
  sheetLeftOut = parsed.issues.filter((i) => i.message.startsWith("Left out")).map((i) => `mil-a${i.row - 3}`);
  sheetPool = parsed.rows.map((row) => {
    const data = row.data as { answer: string; wrong: [string, string, string]; sourceFile: string };
    expect(row.pinnedId).toBe(`mil-a${row.row - 3}`);
    return { id: row.pinnedId as string, rank: row.rank, photoKey: data.sourceFile, answer: data.answer, wrong: data.wrong };
  });
  sheetAnswers = sheetPool.map((p) => p.answer);
});

describe("RNG: Unity Fnv1a and DeckRandom", () => {
  it("FNV-1a 32 over UTF-16 code units", () => {
    expect(fnv1a("")).toBe(2166136261);
    expect(fnv1a("a")).toBe(0xe40c292c); // published FNV-1a test vector
    expect(fnv1a("trip-1")).toBe(3993263260); // from an independent Python port
    // Code units, not UTF-8 bytes: U+00E9 is one unit (0xE9), U+1F600 is two surrogate units.
    expect(fnv1a("é")).toBe(Math.imul(2166136261 ^ 0xe9, 16777619) >>> 0); // a single unit 0xE9
    expect(fnv1a("\u{1F600}")).not.toBe(fnv1a("é"));
  });

  it("a blank seed is a valid seed and deals", () => {
    expect(dealTrip(MILITARY, evenPool(4), "captain", "")).toHaveLength(FLIGHTS_PER_TRIP);
  });
});

describe("dealAnswerKey: byte-exact port of MilitaryContent.NormalizeAnswer", () => {
  it("keeps letters and digits only, lower-cased; empty stays empty", () => {
    expect(dealAnswerKey("Eurofighter Typhoon")).toBe("eurofightertyphoon");
    expect(dealAnswerKey("eurofighter  TYPHOON.")).toBe("eurofightertyphoon");
    expect(dealAnswerKey("Boeing C-17 Globemaster III")).toBe("boeingc17globemasteriii");
    expect(dealAnswerKey("")).toBe("");
    expect(dealAnswerKey(" -./ ")).toBe("");
  });

  it("ASSUMPTION: NFC and NFD forms of the same text give different keys (no normalisation, as in C#)", () => {
    expect(dealAnswerKey("é")).toBe("é");
    expect(dealAnswerKey("é")).toBe("e"); // the combining mark (Mn) is dropped, the base letter stays
    expect(dealAnswerKey("Café")).not.toBe(dealAnswerKey("Café"));
  });

  it("ASSUMPTION: U+0130 stays as it is (.NET ToLowerInvariant does not map it to i); JS toLowerCase would", () => {
    expect(dealAnswerKey("İ")).toBe("İ");
    expect(dealAnswerKey("Iİ")).toBe("iİ");
    expect("İ".toLowerCase()).toBe("i̇"); // the JS behaviour the port deliberately does not use
    expect(dealAnswerKey("İstanbul")).not.toBe(dealAnswerKey("istanbul"));
  });

  it("works per UTF-16 code unit: supplementary-plane letters and digits are dropped, as C# char tests drop them", () => {
    expect(dealAnswerKey("a\u{1D7CE}b")).toBe("ab"); // MATHEMATICAL BOLD DIGIT ZERO is Nd in code points, two surrogates in UTF-16
    expect(dealAnswerKey("x\u{20000}y")).toBe("xy"); // CJK extension B ideograph
  });

  it("lower-cases each unit alone: no final sigma, no context", () => {
    expect(dealAnswerKey("ΟΔΟΣ")).toBe("οδοσ"); // sigma, not final sigma
    expect(dealAnswerKey("Ａ１")).toBe("ａ１"); // fullwidth A and 1 are Lu and Nd
  });

  it("keeps other decimal digits (Nd) and drops numbers that are not (Nl, No)", () => {
    expect(dealAnswerKey("٣")).toBe("٣"); // Arabic-Indic digit three
    expect(dealAnswerKey("Ⅷ")).toBe(""); // Roman numeral eight (Nl)
    expect(dealAnswerKey("²")).toBe(""); // superscript two (No)
  });

  it.skipIf(!haveSheet)("on the military-v2 rows, an equal Card key implies an equal deal key", () => {
    expect(sheetAnswers.length).toBeGreaterThanOrEqual(31);
    const groups = new Map<string, Set<string>>();
    for (const answer of sheetAnswers) {
      const card = militaryCardKey(answer);
      const set = groups.get(card) ?? new Set<string>();
      set.add(dealAnswerKey(answer));
      groups.set(card, set);
    }
    for (const [card, keys] of groups) expect([...keys], card).toHaveLength(1);
    // And the deal key is the coarser one on these rows: it never splits what the Card key joins.
    expect(new Set(sheetAnswers.map(dealAnswerKey)).size).toBeLessThanOrEqual(groups.size);
  });
});

describe("Military dealer (capped-distinct-answer): MilitaryMockDeckTests", () => {
  it.skipIf(!haveSheet)("Every_rank_gets_ten_flights_with_distinct_photos_and_answers_where_the_pool_allows (client sheet)", () => {
    const by = byId(sheetPool);
    for (const rank of RANKS) {
      const reachable = ownAndLower(sheetPool, rank);
      const expected = Math.min(FLIGHTS_PER_TRIP, new Set(reachable.map((p) => p.photoKey)).size);
      for (const seed of seeds(`dev-mock-mil-${rank}`, 25)) {
        const deck = dealTrip(MILITARY, sheetPool, rank, seed);
        expect(deck, rank).toHaveLength(FLIGHTS_PER_TRIP);
        const unique = deck.filter((f) => !f.repeat);
        expect(unique, rank).toHaveLength(expected);
        expect(new Set(unique.map((f) => by.get(f.itemId)?.photoKey)).size, rank).toBe(unique.length);
        expect(new Set(unique.map((f) => dealAnswerKey(by.get(f.itemId)?.answer ?? ""))).size, rank).toBe(unique.length);
      }
    }
  });

  it("Every_rank_gets_ten_distinct_photos_and_answers (synthetic pool)", () => {
    const pool = evenPool(4);
    for (const rank of RANKS.slice(2)) {
      for (const seed of seeds("dev-mock-mil", 25)) {
        const deck = dealTrip(MILITARY, pool, rank, seed);
        const by = byId(pool);
        expect(deck).toHaveLength(FLIGHTS_PER_TRIP);
        expect(new Set(deck.map((f) => by.get(f.itemId)?.photoKey)).size).toBe(FLIGHTS_PER_TRIP);
        expect(new Set(deck.map((f) => dealAnswerKey(by.get(f.itemId)?.answer ?? ""))).size).toBe(FLIGHTS_PER_TRIP);
      }
    }
  });

  it("Own_rank_comes_first_up_to_six_and_the_rest_fills_from_lower_ranks_only", () => {
    const pool = evenPool(8);
    const by = byId(pool);
    for (const rank of RANKS.slice(1)) {
      for (const seed of seeds(`dev-mock-mil-rank-${rank}`, 20)) {
        const levels = dealTrip(MILITARY, pool, rank, seed).map((f) => rankIndex(by.get(f.itemId)?.rank as Rank));
        expect(Math.max(...levels), seed).toBeLessThanOrEqual(rankIndex(rank));
        expect(levels.filter((l) => l === rankIndex(rank)), seed).toHaveLength(MAX_FLIGHTS_AT_OWN_RANK);
      }
    }
  });

  it("A_repeated_correct_answer_is_asked_once_per_trip_until_the_pool_runs_out_of_other_answers", () => {
    const pool = Array.from({ length: 12 }, (_, i) => item(`d${i}`, "trainee", i < 4 ? "Eurofighter Typhoon" : `Aircraft ${i}`));
    pool[1] = item("d1", "trainee", "eurofighter  TYPHOON.");
    for (const seed of seeds("dev-mock-mil-dup", 20)) {
      const deck = dealTrip(MILITARY, pool, "trainee", seed);
      // 12 questions hold only 9 distinct answers: the nine come first (limit 1), then the limit relaxes to 2 for the tenth.
      expect(deck).toHaveLength(FLIGHTS_PER_TRIP);
      expect(distinctIds(deck)).toBe(10);
      const keys = countBy(deck.map((f) => dealAnswerKey(byId(pool).get(f.itemId)?.answer ?? "")));
      expect(keys.get("eurofightertyphoon")).toBe(2);
      expect([...keys.values()].filter((n) => n === 1)).toHaveLength(8);
      expect(tripCoverage(MILITARY, pool).trainee).toEqual({ flights: 10, distinct: 10, constraintHeld: false });
    }
  });

  it("Options_are_the_rows_own_four_with_the_answer_always_present", () => {
    const pool = evenPool(4);
    const by = byId(pool);
    for (const rank of RANKS) {
      for (const flight of dealTrip(MILITARY, pool, rank, `dev-mock-mil-options-${rank}`)) {
        const source = by.get(flight.itemId) as DealItem;
        expect(flight.choices).toHaveLength(4);
        expect([...flight.choices].sort()).toEqual([source.answer, ...source.wrong].sort());
        expect(flight.choices[flight.correctIndex]).toBe(source.answer);
      }
    }
  });

  it("Options_are_reshuffled_between_trips", () => {
    const orders = new Set(seeds("dev-mock-mil-shuffle", 12).map((s) => dealTrip(MILITARY, evenPool(4), "captain", s).map((f) => f.choices.join(",")).join("|")));
    expect(orders.size).toBeGreaterThan(1);
  });

  it("Answer_slots_are_balanced_across_A_to_D", () => {
    for (const rank of RANKS) {
      for (const seed of seeds(`dev-mock-mil-slots-${rank}`, 10)) {
        const deck = dealTrip(MILITARY, evenPool(4), rank, seed);
        for (let slot = 0; slot < 4; slot++) {
          const n = deck.filter((f) => f.correctIndex === slot).length;
          expect(n, `${rank} ${seed} slot ${slot}`).toBeGreaterThanOrEqual(2);
          expect(n, `${rank} ${seed} slot ${slot}`).toBeLessThanOrEqual(3);
        }
      }
    }
  });

  it("Same_session_id_deals_the_same_trip_and_other_ids_differ", () => {
    const pool = evenPool(4);
    const deal = (id: string) => flat(dealTrip(MILITARY, pool, "captain", id));
    expect(deal("dev-mock-mil-fixed")).toBe(deal("dev-mock-mil-fixed"));
    expect(new Set(seeds("dev-mock-mil", 8).map(deal)).size).toBeGreaterThan(1);
  });

  it("does not mutate the pool it is given", () => {
    const pool = evenPool(4);
    const before = JSON.stringify(pool);
    dealTrip(MILITARY, pool, "captain", "x");
    expect(JSON.stringify(pool)).toBe(before);
  });
});

describe("Commercial dealer (capped): InProcessMockDeckParityTests", () => {
  const pool = evenPool(20);
  const by = byId(pool);
  const levelOf = (f: DealtFlight) => rankIndex(by.get(f.itemId)?.rank as Rank);

  it("A_trip_is_ten_flights_at_every_rank", () => {
    for (const rank of RANKS) expect(dealTrip(COMMERCIAL, pool, rank, `dev-mock-seed-${rank}`)).toHaveLength(FLIGHTS_PER_TRIP);
  });

  it("Every_flight_offers_four_distinct_choices_including_its_answer", () => {
    for (const seed of seeds("dev-mock-seed", 64)) {
      for (const flight of dealTrip(COMMERCIAL, pool, "captain", seed)) {
        const source = by.get(flight.itemId) as DealItem;
        expect(new Set(flight.choices).size).toBe(4);
        expect(flight.choices[flight.correctIndex]).toBe(source.answer);
      }
    }
  });

  it("Answers_are_spread_across_A_to_D_in_every_trip", () => {
    for (const seed of seeds("dev-mock-seed", 64)) {
      expect(new Set(dealTrip(COMMERCIAL, pool, "trainee", seed).map((f) => f.correctIndex)).size, seed).toBe(4);
    }
  });

  it("A_photo_is_never_dealt_twice_in_a_trip", () => {
    const shared = evenPool(20).map((p, i) => ({ ...p, photoKey: `photo-${i % 12}` })); // photos repeat across items
    const sharedBy = byId(shared);
    for (const rank of RANKS) {
      for (const seed of seeds("dev-mock-seed", 64)) {
        const photos = dealTrip(COMMERCIAL, shared, rank, seed).map((f) => sharedBy.get(f.itemId)?.photoKey);
        expect(new Set(photos).size, `${seed} at ${rank}`).toBe(photos.length);
      }
    }
  });

  it("A_trip_deals_only_the_players_rank_and_below_with_at_most_six_at_the_rank", () => {
    for (const rank of RANKS) {
      for (const seed of seeds("dev-mock-seed", 64)) {
        const levels = dealTrip(COMMERCIAL, pool, rank, seed).map(levelOf);
        expect(Math.max(...levels), seed).toBeLessThanOrEqual(rankIndex(rank));
        if (rank !== "trainee") {
          const own = levels.filter((l) => l === rankIndex(rank)).length;
          expect(own, seed).toBeGreaterThanOrEqual(1);
          expect(own, seed).toBeLessThanOrEqual(MAX_FLIGHTS_AT_OWN_RANK);
        }
      }
    }
  });

  it("The_deck_is_deterministic_for_a_seed_and_varies_between_seeds", () => {
    const fingerprint = (s: string) => flat(dealTrip(COMMERCIAL, pool, "captain", s));
    expect(fingerprint("dev-mock-seed")).toBe(fingerprint("dev-mock-seed"));
    expect(new Set(seeds("dev-mock-seed", 64).map(fingerprint)).size).toBeGreaterThan(1);
  });
});

describe("v1 reproduction: capped is v1's lower-ranks rule whenever the old Trip held 10", () => {
  type Frozen = { name: string; pool: string; rank: Rank; seed: string; deck: { itemId: string; choices: string[]; correctIndex: number }[] };
  const frozen = (JSON.parse(readFileSync(new URL("./fixtures/dealer-v1-identifier-decks.json", import.meta.url), "utf8")) as { cases: Frozen[] }).cases;

  it("the frozen v1 decks cover every identifier-v1 case and the full synthetic v1 decks", () => {
    expect(frozen.filter((c) => c.pool === "identifier-v1")).toHaveLength(RANKS.length * 3);
    expect(frozen.length).toBeGreaterThanOrEqual(RANKS.length * 3 + 9);
    expect(frozen.every((c) => c.deck.length === FLIGHTS_PER_TRIP)).toBe(true);
  });

  it("dealTripWithPolicy(capped) reproduces every v1 deck exactly, with repeat false on every Flight", () => {
    for (const c of frozen) {
      const deck = dealTripWithPolicy("capped", DEALER_POOLS[c.pool] as DealItem[], c.rank, c.seed);
      expect(
        deck.map((f) => ({ itemId: f.itemId, choices: [...f.choices], correctIndex: f.correctIndex })),
        c.name,
      ).toEqual(c.deck);
      expect(
        deck.every((f) => f.repeat === false),
        c.name,
      ).toBe(true);
    }
  });
});

describe("ruling tests: hard cap, D5, P1-P4 (user 2026-12-02)", () => {
  it("hard cap (OI-33/C13): no dealt game ever deals a rank above the pilot's, and own rank is at most 6 when lower ranks can fill", () => {
    const pool = evenPool(12);
    const by = byId(pool);
    for (const moduleId of [COMMERCIAL, MILITARY, AIRPORT] as const) {
      for (const rank of RANKS) {
        for (const seed of seeds(`cap-${moduleId}`, 15)) {
          const levels = dealTrip(moduleId, pool, rank, seed).map((f) => rankIndex(by.get(f.itemId)?.rank as Rank));
          expect(levels, `${moduleId} ${rank}`).toHaveLength(FLIGHTS_PER_TRIP);
          expect(Math.max(...levels), `${moduleId} ${rank} ${seed}`).toBeLessThanOrEqual(rankIndex(rank));
          if (rank !== "trainee") expect(levels.filter((l) => l === rankIndex(rank)).length, `${moduleId} ${rank} ${seed}`).toBeLessThanOrEqual(MAX_FLIGHTS_AT_OWN_RANK);
        }
      }
    }
  });

  it("D5: where the own rank and below hold fewer than 10 questions, the Trip repeats to 10 Flights, in every game", () => {
    const pool = [...Array.from({ length: 4 }, (_, i) => item(`t${i}`, "trainee", `ABC${i}`.replace(/\d/, "XYZ"[i] ?? "Q"))), item("hi", "captain", "ZZZ")];
    for (const moduleId of [COMMERCIAL, MILITARY, AIRPORT] as const) {
      for (const seed of seeds("d5", 20)) {
        const deck = dealTrip(moduleId, pool, "trainee", seed);
        expect(deck, moduleId).toHaveLength(FLIGHTS_PER_TRIP);
        expect(distinctIds(deck), moduleId).toBe(4);
        expect(deck.filter((f) => f.repeat), moduleId).toHaveLength(6);
        expect(deck.map((f) => f.itemId), moduleId).not.toContain("hi");
      }
    }
  });

  it("P1: when the lower ranks cannot fill the Trip, the own rank tops up past 6 before any repeat", () => {
    const thin = [...Array.from({ length: 12 }, (_, i) => item(`c${i}`, "captain", `Captain ${i}`)), item("t0", "trainee", "Trainee 0")];
    const thinBy = byId(thin);
    for (const moduleId of [COMMERCIAL, MILITARY]) {
      for (const seed of seeds("p1", 20)) {
        const deck = dealTrip(moduleId, thin, "captain", seed);
        expect(deck, moduleId).toHaveLength(FLIGHTS_PER_TRIP);
        expect(deck.filter((f) => thinBy.get(f.itemId)?.rank === "captain"), moduleId).toHaveLength(9);
        expect(deck.some((f) => f.repeat), moduleId).toBe(false);
      }
    }
  });

  it("P1: Aircraft Identifier Trainee stays at ten different own-rank Flights when the Trainee pool holds them", () => {
    const pool = evenPool(12);
    for (const seed of seeds("p1-trainee", 20)) {
      const deck = dealTrip(COMMERCIAL, pool, "trainee", seed);
      expect(distinctIds(deck)).toBe(FLIGHTS_PER_TRIP);
      expect(deck.some((f) => f.repeat)).toBe(false);
    }
  });

  it("P2 (Airport Spotter): the per-airport limit wins over the own-rank 6, so the Trip takes more own-rank questions before a lower one that would break it", () => {
    const codes = ["LAX", "DFW", "ORD", "SFO", "BOS", "DEN", "SEA", "ATL", "MIA"];
    const pool = [...codes.map((code, i) => item(`own${i}`, "captain", code)), ...Array.from({ length: 8 }, (_, i) => item(`low${i}`, "trainee", "LAX"))];
    // Own rank: 9 airports, one each. Lower rank: 8 questions, all LAX. LAX is capped at 2, so at most 1 lower LAX can join the own LAX.
    const by = byId(pool);
    for (const seed of seeds("p2-airport", 30)) {
      const result = dealTrip(AIRPORT, pool, "captain", seed);
      expect(result).toHaveLength(FLIGHTS_PER_TRIP);
      expect(countBy(answersOf(pool, result)).get("LAX") ?? 0, seed).toBeLessThanOrEqual(MAX_FLIGHTS_PER_AIRPORT);
      expect(result.some((f) => f.repeat), seed).toBe(false);
      expect(result.filter((f) => by.get(f.itemId)?.rank === "captain").length, seed).toBeGreaterThanOrEqual(8);
    }
    expect(
      seeds("p2-airport", 30).some((s) => dealTrip(AIRPORT, pool, "captain", s).filter((f) => f.itemId.startsWith("own")).length > MAX_FLIGHTS_AT_OWN_RANK),
    ).toBe(true);
  });

  it("P2 (Military): the distinct-answer rule wins over the own-rank 6: the Trip takes a 7th own-rank question before a lower-rank duplicate answer", () => {
    const pool = [
      ...Array.from({ length: 9 }, (_, i) => item(`own${i}`, "captain", `Own Aircraft ${i}`)),
      ...Array.from({ length: 8 }, (_, i) => item(`low${i}`, "first-officer", "One Shared Lower Answer")),
    ];
    for (const seed of seeds("p2-mil", 30)) {
      const deck = dealTrip(MILITARY, pool, "captain", seed);
      expect(deck).toHaveLength(FLIGHTS_PER_TRIP);
      const lower = deck.filter((f) => f.itemId.startsWith("low"));
      expect(lower, seed).toHaveLength(1); // the shared answer is dealt once, never twice
      expect(deck.filter((f) => f.itemId.startsWith("own")), seed).toHaveLength(9); // the own rank passed 6
      expect(deck.some((f) => f.repeat), seed).toBe(false);
    }
  });

  it("P3: when the limit must relax it relaxes one step at a time (3 per airport, then 4), never all at once", () => {
    const pool = [
      ...Array.from({ length: 5 }, (_, i) => item(`lax${i}`, "trainee", "LAX")),
      ...Array.from({ length: 5 }, (_, i) => item(`dfw${i}`, "trainee", "DFW")),
      ...Array.from({ length: 2 }, (_, i) => item(`ord${i}`, "trainee", "ORD")),
    ];
    for (const seed of seeds("p3", 30)) {
      const deck = dealTrip(AIRPORT, pool, "trainee", seed);
      expect(deck).toHaveLength(FLIGHTS_PER_TRIP);
      expect(deck.some((f) => f.repeat)).toBe(false);
      const counts = countBy(answersOf(pool, deck));
      expect(counts.get("LAX"), seed).toBe(4);
      expect(counts.get("DFW"), seed).toBe(4);
      expect(counts.get("ORD"), seed).toBe(2);
    }
    const coverage = tripCoverage(AIRPORT, pool);
    expect(coverage.trainee).toEqual({ flights: 10, distinct: 10, constraintHeld: false });
  });

  it("P4: a repeat may come straight after its original (no spacing rule)", () => {
    const one = [item("only", "trainee", "LAX")];
    const deck = dealTrip(AIRPORT, one, "trainee", "p4");
    expect(deck.map((f) => f.itemId)).toEqual(Array(10).fill("only"));
    expect(deck.map((f) => f.repeat)).toEqual([false, ...Array(9).fill(true)]);
    // And on a larger short pool an adjacent repeat shows up for some seed.
    const pool = evenPool(1).slice(0, 2);
    expect(seeds("p4", 40).some((s) => dealTrip(COMMERCIAL, pool, "chief-pilot", s).some((f, i, all) => i > 0 && f.itemId === all[i - 1]?.itemId))).toBe(true);
  });

  it("Military never deals a higher rank (replaces the ASSUMPTION that Military filled from higher ranks)", () => {
    const pool = [
      ...Array.from({ length: 2 }, (_, i) => item(`cap${i}`, "captain", `Captain ${i}`)),
      ...Array.from({ length: 4 }, (_, i) => item(`fo${i}`, "first-officer", `FO ${i}`)),
      ...Array.from({ length: 4 }, (_, i) => item(`ca${i}`, "check-airman", `CA ${i}`)),
      ...Array.from({ length: 4 }, (_, i) => item(`tr${i}`, "trainee", `Trainee ${i}`)),
      ...Array.from({ length: 4 }, (_, i) => item(`cp${i}`, "chief-pilot", `Chief ${i}`)),
    ];
    const by = byId(pool);
    for (const seed of seeds("never-higher", 30)) {
      const deck = dealTrip(MILITARY, pool, "captain", seed);
      const ranks = deck.map((f) => by.get(f.itemId)?.rank);
      expect(ranks.some((r) => r === "check-airman" || r === "chief-pilot"), seed).toBe(false);
      expect(deck).toHaveLength(FLIGHTS_PER_TRIP);
      // 2 + 4 + 4 distinct questions at the rank or below: exactly 10, so no repeats.
      expect(distinctIds(deck)).toBe(10);
    }
  });
});

describe("repeat rounds", () => {
  it("repeat marks the second and later occurrence of an itemId in deck order, and the first is never a repeat", () => {
    const pool = evenPool(1).slice(0, 3);
    for (const seed of seeds("rep", 20)) {
      const deck = dealTrip(COMMERCIAL, pool, "chief-pilot", seed);
      const seen = new Set<string>();
      for (const f of deck) {
        expect(f.repeat, seed).toBe(seen.has(f.itemId));
        seen.add(f.itemId);
      }
    }
  });

  it("the strict-then-relaxed repeat keeps the airport cap where it can: Trainee LAX x2, DFW x1, BOS x1", () => {
    const pool = DEALER_POOLS["airport-strict-repeat"] as DealItem[];
    for (const seed of seeds("strict-repeat", 20)) {
      const deck = dealTrip(AIRPORT, pool, "trainee", seed);
      expect(deck).toHaveLength(FLIGHTS_PER_TRIP);
      expect(deck.map((f) => f.itemId)).not.toContain("asr-5"); // the Chief Pilot row is higher: dropped
      const airports = countBy(answersOf(pool, deck));
      // DFW and BOS fill up to the cap first, then everything steps to 3, then LAX alone to 4: not 4/4/2.
      // The 10th Flight goes to whichever picked item comes first in pick order, so only the multiset is fixed.
      expect([...airports.values()].sort()).toEqual([3, 3, 4]);
      expect(deck.filter((f) => !f.repeat)).toHaveLength(4);
    }
    expect(tripCoverage(AIRPORT, pool).trainee).toEqual({ flights: 10, distinct: 4, constraintHeld: true });
  });

  it("an item is repeated only after the limit that stops it is raised: Military Trainee has 7 distinct questions and repeats 3 of them to fill 10 Flights", () => {
    const pool = DEALER_POOLS["military-v2"] as DealItem[];
    for (const seed of seeds("mil-trainee", 20)) {
      const deck = dealTrip(MILITARY, pool, "trainee", seed);
      expect(deck).toHaveLength(FLIGHTS_PER_TRIP);
      expect([...countBy(deck.map((f) => f.itemId)).values()].sort()).toEqual([1, 1, 1, 1, 2, 2, 2]);
    }
  });

  it("P5 (ruling 2026-12-02): repeats are spread evenly, least-shown first: Airport Trainee deals its 4 photos {3,3,2,2} times, 5 LAX and 5 DFW", () => {
    const pool = DEALER_POOLS["airport-v1"] as DealItem[];
    for (const seed of seeds("p5-airport", 60)) {
      const deck = dealTrip(AIRPORT, pool, "trainee", seed);
      expect(deck).toHaveLength(FLIGHTS_PER_TRIP);
      const perItem = [...countBy(deck.map((f) => f.itemId)).values()].sort();
      expect(perItem, seed).toEqual([2, 2, 3, 3]);
      const airports = countBy(answersOf(pool, deck));
      expect(airports.get("LAX"), seed).toBe(5);
      expect(airports.get("DFW"), seed).toBe(5);
    }
  });

  it("P5 (ruling 2026-12-02): Military Trainee deals its 7 questions {2,2,2,1,1,1,1} times", () => {
    const pool = DEALER_POOLS["military-v2"] as DealItem[];
    for (const seed of seeds("p5-military", 60)) {
      const deck = dealTrip(MILITARY, pool, "trainee", seed);
      expect([...countBy(deck.map((f) => f.itemId)).values()].sort(), seed).toEqual([1, 1, 1, 1, 2, 2, 2]);
    }
  });

  it("P5: with no key (Aircraft Identifier) repeats are spread evenly too: 3 questions deal {4,3,3}", () => {
    const pool = evenPool(1).slice(0, 3);
    for (const seed of seeds("p5-capped", 30)) {
      const deck = dealTrip(COMMERCIAL, pool, "chief-pilot", seed);
      expect([...countBy(deck.map((f) => f.itemId)).values()].sort(), seed).toEqual([3, 3, 4]);
    }
  });

  it("an empty own-and-lower pool deals 0 Flights and covers {0, 0, true}", () => {
    expect(dealTrip(MILITARY, [], "captain", "x")).toEqual([]);
    expect(dealTrip(COMMERCIAL, [], "captain", "x")).toEqual([]);
    expect(dealTrip(AIRPORT, [], "captain", "x")).toEqual([]);
    const high = [item("c", "chief-pilot", "Chief")];
    for (const moduleId of [COMMERCIAL, MILITARY, AIRPORT] as const) expect(dealTrip(moduleId, high, "trainee", "x"), moduleId).toEqual([]);
    expect(tripCoverage(MILITARY, high).trainee).toEqual({ flights: 0, distinct: 0, constraintHeld: true });
    expect(tripCoverage(MILITARY, high)["chief-pilot"]).toEqual({ flights: 10, distinct: 1, constraintHeld: true });
  });
});

describe("ASSUMPTION: rows and photos", () => {
  it("ASSUMPTION: rows without a photo cannot be dealt: dealablePool drops them and tripCoverage counts only that", () => {
    const pool = [...evenPool(3), item("nophoto", "trainee", "No Photo Aircraft", ""), item("blank", "trainee", "Blank Photo Aircraft", "  ")];
    expect(dealablePool(pool).map((p) => p.id)).toEqual(evenPool(3).map((p) => p.id));
    for (const policy of ["capped", "capped-distinct-answer", "capped-per-airport"] as const) {
      for (const seed of seeds("nophoto", 10)) {
        const ids = dealTripWithPolicy(policy, dealablePool(pool), "trainee", seed).map((f) => f.itemId);
        expect(ids, policy).not.toContain("nophoto");
        expect(ids, policy).not.toContain("blank");
      }
    }
    const withBoth = tripCoverage(MILITARY, pool);
    expect(withBoth).toEqual(tripCoverage(MILITARY, evenPool(3)));
  });

  it("ASSUMPTION: the commercial rule does not dedupe answers; it dedupes by photo only", () => {
    const pool = Array.from({ length: 12 }, (_, i) => item(`s${i}`, "trainee", "Airbus A320"));
    expect(distinctIds(dealTrip(COMMERCIAL, pool, "trainee", "same-answers"))).toBe(FLIGHTS_PER_TRIP);
    // Military holds one answer per Trip while it can, and relaxes it only to fill 10 (every answer is the same here).
    expect(distinctIds(dealTrip(MILITARY, pool, "trainee", "same-answers"))).toBe(FLIGHTS_PER_TRIP);
    expect(tripCoverage(MILITARY, pool).trainee.constraintHeld).toBe(false);
    expect(tripCoverage(COMMERCIAL, pool).trainee.constraintHeld).toBe(true);
    // Same photo, different answers: every rule still deals each photo once (then repeats it).
    const photos = Array.from({ length: 12 }, (_, i) => item(`s${i}`, "trainee", `Answer ${i}`, "one-photo"));
    for (const policy of ["capped", "capped-distinct-answer", "capped-per-airport"] as const) {
      expect(distinctIds(dealTripWithPolicy(policy, photos, "trainee", "same-photo")), policy).toBe(1);
    }
  });

  it("ASSUMPTION: a key rejection consumes nothing: a lower item blocked by key leaves its photo free for a later item", () => {
    // p-shared: the first row has a blocked answer; the second row (same photo, another answer) may be dealt instead.
    const pool = [
      item("a", "trainee", "LAX", "pa"),
      item("b", "trainee", "LAX", "pb"),
      item("c", "trainee", "LAX", "pc"),
      item("d", "trainee", "DFW", "pc"),
    ];
    const deals = seeds("consume", 40).map((s) => dealTrip(AIRPORT, pool, "trainee", s).filter((f) => !f.repeat).map((f) => f.itemId));
    // Photo pc can be dealt through c (LAX) or d (DFW); when c is rejected by the LAX limit, d must still be reachable.
    expect(deals.some((ids) => ids.includes("d"))).toBe(true);
    // Three photos exist, so every Trip deals exactly three different questions: a photo-consuming rejection would deal fewer.
    for (const ids of deals) expect(ids).toHaveLength(3);
    for (const ids of deals) expect(ids.includes("c") && ids.includes("d")).toBe(false);
  });
});

describe("tripCoverage", () => {
  it("returns flights, distinct and constraintHeld per rank", () => {
    const all = (c: RankCoverage) => c;
    expect(tripCoverage(MILITARY, evenPool(4))).toEqual({
      trainee: all({ flights: 10, distinct: 4, constraintHeld: true }),
      "first-officer": { flights: 10, distinct: 8, constraintHeld: true },
      captain: { flights: 10, distinct: 10, constraintHeld: true },
      "check-airman": { flights: 10, distinct: 10, constraintHeld: true },
      "chief-pilot": { flights: 10, distinct: 10, constraintHeld: true },
    });
    expect(tripCoverage(COMMERCIAL, evenPool(1))).toEqual({
      trainee: { flights: 10, distinct: 1, constraintHeld: true },
      "first-officer": { flights: 10, distinct: 2, constraintHeld: true },
      captain: { flights: 10, distinct: 3, constraintHeld: true },
      "check-airman": { flights: 10, distinct: 4, constraintHeld: true },
      "chief-pilot": { flights: 10, distinct: 5, constraintHeld: true },
    });
    expect(tripCoverage(MILITARY, [])).toEqual(
      Object.fromEntries(RANKS.map((rank) => [rank, { flights: 0, distinct: 0, constraintHeld: true }])),
    );
  });

  it("distinct is seed-independent, even when one photo carries two answer keys: the distinct photos", () => {
    const pool = [item("a", "trainee", "X", "p1"), item("b", "trainee", "Y", "p1"), item("c", "trainee", "X", "p2")];
    for (const policy of ["capped", "capped-distinct-answer", "capped-per-airport"] as const) {
      for (const seed of seeds("cov", 40)) expect(distinctIds(dealTripWithPolicy(policy, pool, "trainee", seed)), policy).toBe(2);
    }
  });

  it("the three rules differ on the same pool (only the keyed ones hold back repeated answers)", () => {
    const pool = Array.from({ length: 10 }, (_, i) => item(`q${i}`, "trainee", i < 6 ? "LAX" : `Other ${i}`));
    expect(tripCoverage(COMMERCIAL, pool).trainee).toEqual({ flights: 10, distinct: 10, constraintHeld: true });
    expect(tripCoverage(AIRPORT, pool).trainee).toEqual({ flights: 10, distinct: 10, constraintHeld: false });
    expect(tripCoverage(MILITARY, pool).trainee).toEqual({ flights: 10, distinct: 10, constraintHeld: false });
  });

  it.skipIf(!haveSheet)("the client's Military sheet deals a full Trip at every rank", () => {
    for (const { flights } of Object.values(tripCoverage(MILITARY, sheetPool))) expect(flights).toBe(FLIGHTS_PER_TRIP);
  });
});

describe("real pools: coverage and properties over many seeds", () => {
  const REAL: { pool: string; moduleId: ModuleId; policy: DealPolicy }[] = [
    { pool: "military-v2", moduleId: MILITARY, policy: "capped-distinct-answer" },
    { pool: "identifier-v1", moduleId: COMMERCIAL, policy: "capped" },
    { pool: "airport-v1", moduleId: AIRPORT, policy: "capped-per-airport" },
  ];

  it("the Module for each real pool is dealt by that pool's policy", () => {
    for (const { moduleId, policy } of REAL) expect(DEAL_POLICY[moduleId]).toBe(policy);
  });

  it("Military coverage: Trainee 10 Flights over 7 distinct, every higher rank 10/10 (distinct answers)", () => {
    const cov = tripCoverage(MILITARY, DEALER_POOLS["military-v2"] as DealItem[]);
    expect(RANKS.map((r) => `${cov[r].flights}/${cov[r].distinct}/${cov[r].constraintHeld}`)).toEqual([
      "10/7/true",
      "10/10/true",
      "10/10/true",
      "10/10/true",
      "10/10/true",
    ]);
  });

  it("Airport Spotter coverage: Trainee repeats its 4 questions, First Officer relaxes the cap, the rest hold it", () => {
    const cov = tripCoverage(AIRPORT, DEALER_POOLS["airport-v1"] as DealItem[]);
    expect(RANKS.map((r) => `${cov[r].flights}/${cov[r].distinct}/${cov[r].constraintHeld}`)).toEqual([
      "10/4/true",
      "10/10/false",
      "10/10/true",
      "10/10/true",
      "10/10/true",
    ]);
  });

  it("Airport Spotter Trainee (LAX and DFW repeats): 4 questions over 2 airports fill 10 Flights, 5 of each", () => {
    const pool = DEALER_POOLS["airport-v1"] as DealItem[];
    for (const seed of seeds("apt-trainee", 40)) {
      const deck = dealTrip(AIRPORT, pool, "trainee", seed);
      expect(deck).toHaveLength(FLIGHTS_PER_TRIP);
      expect(distinctIds(deck)).toBe(4);
      const airports = countBy(answersOf(pool, deck));
      expect([airports.get("LAX"), airports.get("DFW")]).toEqual([5, 5]);
    }
  });

  it("Airport Spotter First Officer: 10 Flights with the cap relaxed, no airport above 3", () => {
    const pool = DEALER_POOLS["airport-v1"] as DealItem[];
    const by = byId(pool);
    for (const seed of seeds("apt-fo", 200)) {
      const deck = dealTrip(AIRPORT, pool, "first-officer", seed);
      expect(deck).toHaveLength(FLIGHTS_PER_TRIP);
      expect(deck.every((f) => !f.repeat)).toBe(true);
      expect(deck.every((f) => rankIndex(by.get(f.itemId)?.rank as Rank) <= rankIndex("first-officer"))).toBe(true);
      expect(Math.max(...countBy(answersOf(pool, deck)).values()), seed).toBeLessThanOrEqual(3);
    }
    expect(tripCoverage(AIRPORT, pool)["first-officer"]).toEqual({ flights: 10, distinct: 10, constraintHeld: false });
  });

  it("every airport-v1 answer is a three-letter upper-case IATA code, and wrong answers differ from it", () => {
    for (const p of DEALER_POOLS["airport-v1"] as DealItem[]) {
      expect(p.answer, p.id).toMatch(/^[A-Z]{3}$/);
      for (const w of p.wrong) {
        expect(w, p.id).toMatch(/^[A-Z]{3}$/);
        expect(w, p.id).not.toBe(p.answer);
      }
    }
    expect(DEALER_POOLS["airport-v1"]).toHaveLength(45);
  });

  it("property: Flights is 10, distinct = min(10, distinct photos at the own rank and lower), never a higher rank, photos never repeat among first occurrences", () => {
    for (const { pool: name, moduleId } of REAL) {
      const pool = DEALER_POOLS[name] as DealItem[];
      const by = byId(pool);
      for (const rank of RANKS) {
        const reachable = ownAndLower(pool, rank);
        const expectedDistinct = Math.min(FLIGHTS_PER_TRIP, new Set(reachable.map((p) => p.photoKey)).size);
        for (const seed of seeds(`prop-${name}-${rank}`, 120)) {
          const deck = dealTrip(moduleId, pool, rank, seed);
          expect(deck, `${name} ${rank} ${seed}`).toHaveLength(reachable.length === 0 ? 0 : FLIGHTS_PER_TRIP);
          expect(distinctIds(deck), `${name} ${rank} ${seed}`).toBe(expectedDistinct);
          for (const f of deck) expect(rankIndex(by.get(f.itemId)?.rank as Rank), `${name} ${rank}`).toBeLessThanOrEqual(rankIndex(rank));
          const firsts = deck.filter((f) => !f.repeat);
          expect(new Set(firsts.map((f) => by.get(f.itemId)?.photoKey)).size).toBe(firsts.length);
        }
      }
    }
  });
});

describe("modules the server does not deal", () => {
  const dealt: ModuleId[] = [COMMERCIAL, MILITARY, AIRPORT];

  it("DEAL_POLICY v2 covers exactly identifier (capped), military (capped-distinct-answer) and airport-spotter (capped-per-airport)", () => {
    expect(DEAL_POLICY).toEqual({
      identifier: "capped",
      "aircraft-identifier-military": "capped-distinct-answer",
      "airport-spotter": "capped-per-airport",
    } satisfies Partial<Record<ModuleId, DealPolicy>>);
  });

  it("Airport Spotter is dealt now (flips the earlier DealNotSupportedError ASSUMPTION)", () => {
    const pool = DEALER_POOLS["airport-v1"] as DealItem[];
    expect(() => dealTrip(AIRPORT, pool, "captain", "x")).not.toThrow();
    expect(() => tripCoverage(AIRPORT, pool)).not.toThrow();
    expect(dealTrip(AIRPORT, pool, "captain", "x")).toHaveLength(FLIGHTS_PER_TRIP);
  });

  it("ASSUMPTION: a Module without a policy throws DealNotSupportedError from dealTrip and tripCoverage", () => {
    for (const moduleId of MODULE_IDS.filter((m) => !dealt.includes(m))) {
      expect(() => dealTrip(moduleId, evenPool(4), "captain", "x"), moduleId).toThrow(DealNotSupportedError);
      expect(() => tripCoverage(moduleId, evenPool(4)), moduleId).toThrow(DealNotSupportedError);
    }
    expect(() => dealTrip("tail-identifier", [], "trainee", "x")).toThrow(/not dealt by the server/);
    // Prototype keys are not modules.
    expect(() => dealTrip("constructor" as ModuleId, evenPool(4), "captain", "x")).toThrow(DealNotSupportedError);
  });
});

describe("blank photos inside dealTrip behave like Unity (the filter is dealablePool's job)", () => {
  const photoless = (): DealItem[] => indexedPool([0, 0, 0]).map((p, i) => (i === 0 ? { ...p, photoKey: "" } : p));

  it("a blank PhotoId is dealt once, takes its place in the RNG stream, and the Trip then repeats to 10", () => {
    for (const moduleId of [COMMERCIAL, MILITARY] as const) {
      const deck = dealTrip(moduleId, photoless(), "trainee", "trip-1");
      expect(deck, moduleId).toHaveLength(FLIGHTS_PER_TRIP);
      expect(distinctIds(deck), moduleId).toBe(3);
    }
  });

  it("later blank photos dedupe on the empty string", () => {
    const pool = indexedPool([0, 0, 0]).map((p, i) => (i < 2 ? { ...p, photoKey: "" } : p));
    expect(distinctIds(dealTrip(COMMERCIAL, pool, "trainee", "x"))).toBe(2);
  });
});

describe("RNG seed 0 and item shape", () => {
  it("seed 0 is replaced by 0x9E3779B9 (golden xorshift32 outputs from an independent port)", () => {
    const zero = new DeckRandom(0);
    expect([zero.nextUInt(), zero.nextUInt()]).toEqual([1359758873, 3761132862]);
    const explicit = new DeckRandom(0x9e3779b9);
    expect([explicit.nextUInt(), explicit.nextUInt()]).toEqual([1359758873, 3761132862]);
    expect(new DeckRandom(1).nextUInt()).toBe(270369); // plain seed, no substitution
  });

  it("throws unless every item has 3 to 5 wrong answers", () => {
    const bad = { ...item("bad", "trainee", "Bad"), wrong: ["a", "b"] } as unknown as DealItem;
    expect(() => dealTrip(COMMERCIAL, [bad], "trainee", "x")).toThrow(/3 to 5 wrong/);
    expect(() => dealTrip(MILITARY, [bad], "trainee", "x")).toThrow(/3 to 5 wrong/);
    expect(() => dealTrip(AIRPORT, [bad], "trainee", "x")).toThrow(/3 to 5 wrong/);
    const six = { ...item("six", "trainee", "Six"), wrong: ["a", "b", "c", "d", "e", "f"] } as unknown as DealItem;
    expect(() => dealTrip(MILITARY, [six], "trainee", "x")).toThrow(/3 to 5 wrong/);
  });

  it("deals 4 and 5 wrong-answer items: four choices, each wrong one from the item, every wrong answer reachable", () => {
    const pool = DEALER_POOLS["wide-wrong"] as DealItem[];
    expect(new Set(pool.map((p) => p.wrong.length))).toEqual(new Set([3, 4, 5]));
    const byId = new Map(pool.map((p) => [p.id, p]));
    const shown = new Map<string, Set<string>>();
    for (let n = 0; n < 60; n++) {
      for (const f of dealTrip(COMMERCIAL, pool, "chief-pilot", `wide-${n}`)) {
        const source = byId.get(f.itemId)!;
        expect(new Set(f.choices).size).toBe(4);
        expect(f.choices[f.correctIndex]).toBe(source.answer);
        const wrongs = f.choices.filter((_, i) => i !== f.correctIndex);
        for (const w of wrongs) expect(source.wrong).toContain(w);
        const seen = shown.get(f.itemId) ?? new Set<string>();
        wrongs.forEach((w) => seen.add(w));
        shown.set(f.itemId, seen);
      }
    }
    // Over many seeds a 5-wrong item shows all five (the first 3 of a shuffle of all N, not the first 3 stored).
    for (const p of pool.filter((x) => x.wrong.length === 5)) expect(shown.get(p.id)?.size, p.id).toBe(5);
  });

});

describe("dealAnswerKey portability", () => {
  it("ASSUMPTION: U+01C5 is lower-cased by Node but left unchanged by Unity Mono (known divergence, outside the portable range)", () => {
    expect(dealAnswerKey("\u01c5")).toBe("\u01c6"); // Node output; Mono keeps U+01C5
    expect(dealAnswerKeyIsPortable("\u01c5")).toBe(false);
  });

  it("dealAnswerKeyIsPortable is true only for UTF-16 units in U+0000 to U+01C4", () => {
    expect(dealAnswerKeyIsPortable("")).toBe(true);
    expect(dealAnswerKeyIsPortable("Eurofighter Typhoon \u0130 \u01c4")).toBe(true);
    expect(dealAnswerKeyIsPortable("a\u{1F600}")).toBe(false);
  });

  it.skipIf(!haveSheet)("the client's Military rows are portable today", () => {
    for (const answer of sheetAnswers) expect(dealAnswerKeyIsPortable(answer), answer).toBe(true);
  });
});

describe("golden decks (regression: recorded from this dealer; Unity parity is DealerContractParityTests on dealer.v2.json)", () => {
  it("one commercial item, seed s1: the Trip repeats it ten times, only the first is not a repeat", () => {
    const deck = dealTrip(COMMERCIAL, indexedPool([0]), "trainee", "s1");
    expect(deck).toHaveLength(FLIGHTS_PER_TRIP);
    expect(deck.every((f) => f.itemId === "q0")).toBe(true);
    expect(deck.filter((f) => !f.repeat)).toHaveLength(1);
    for (const f of deck) expect(f.choices[f.correctIndex]).toBe("Ans 0");
  });

  it("commercial, captain, twelve items over three ranks, seed trip-1 (a full strict pass: the same deck as v1)", () => {
    const deck = dealTrip(COMMERCIAL, indexedPool([2, 2, 2, 1, 1, 0, 0, 0, 2, 1, 0, 2]), "captain", "trip-1");
    expect(deck.map((f) => `${f.itemId}:${f.correctIndex}`)).toEqual(["q6:3", "q8:3", "q9:0", "q11:2", "q1:1", "q2:0", "q10:1", "q5:0", "q0:2", "q7:1"]);
    expect(deck[0]?.choices).toEqual(["w6b", "w6c", "w6a", "Ans 6"]);
    expect(deck[9]?.choices).toEqual(["w7a", "Ans 7", "w7c", "w7b"]);
  });

  it("military, captain, twelve items over five ranks, seed trip-1: never higher than captain", () => {
    const pool = indexedPool([0, 1, 2, 3, 4, 1, 0, 2, 3, 4, 1, 2]);
    const by = byId(pool);
    const deck = dealTrip(MILITARY, pool, "captain", "trip-1");
    expect(deck).toHaveLength(FLIGHTS_PER_TRIP);
    expect(Math.max(...deck.map((f) => rankIndex(by.get(f.itemId)?.rank as Rank)))).toBeLessThanOrEqual(2);
    expect(distinctIds(deck)).toBe(8); // q0 q1 q2 q5 q6 q7 q10 q11: the captain-and-lower rows, then repeats
  });
});

describe("contracts/dealer.v2.json cases (B4): self-consistency", () => {
  const cases = dealerCases();
  const published = JSON.parse(renderDealerJson()) as {
    cases: typeof cases;
    pools: Record<string, DealItem[]>;
    coverage: { pool: string; policy: DealPolicy; perRank: Record<Rank, RankCoverage> }[];
    modulePolicy: Record<string, string>;
    policyKey: Record<string, string | null>;
    maxFlightsPerAirport: number;
  };

  it("replays every fixture case through dealTripWithPolicy to the same deck, with repeat", () => {
    expect(published.cases.length).toBe(cases.length);
    expect(new Set(published.cases.map((c) => c.name)).size).toBe(published.cases.length);
    for (const c of published.cases) {
      const deck = dealTripWithPolicy(c.policy, published.pools[c.pool] as DealItem[], c.rank, c.seed);
      expect(deck.map((f) => ({ itemId: f.itemId, choices: [...f.choices], correctIndex: f.correctIndex, repeat: f.repeat })), c.name).toEqual(c.expect.deck);
    }
  });

  it("covers each real pool under its own policy at every rank, and the synthetic pools under every policy", () => {
    const own: [string, DealPolicy][] = [
      ["military-v2", "capped-distinct-answer"],
      ["identifier-v1", "capped"],
      ["airport-v1", "capped-per-airport"],
    ];
    for (const [pool, policy] of own) {
      for (const rank of RANKS) {
        const found = cases.filter((c) => c.pool === pool && c.policy === policy && c.rank === rank);
        expect(found.length, `${pool} ${rank}`).toBeGreaterThanOrEqual(3);
      }
    }
    const airportOnly = ["airport-step-relax"];
    for (const pool of Object.keys(DEALER_POOLS).filter((p) => !own.some(([o]) => o === p) && !airportOnly.includes(p))) {
      for (const policy of ["capped", "capped-distinct-answer", "capped-per-airport"] as const) {
        for (const rank of RANKS) expect(cases.some((c) => c.pool === pool && c.policy === policy && c.rank === rank), `${pool} ${policy} ${rank}`).toBe(true);
      }
    }
    // The airport-only pool is dealt under `capped-per-airport` alone, at Trainee, for three seeds.
    expect(cases.filter((c) => c.pool === "airport-step-relax").map((c) => `${c.policy}/${c.rank}/${c.seed}`)).toEqual([
      "capped-per-airport/trainee/trip-1",
      "capped-per-airport/trainee/trip-2",
      "capped-per-airport/trainee/trip-3",
    ]);
    // P3 pinned in the contract: every deck is 4 / 4 / 2 over LAX, DFW and ORD, never 5 / 3 / 2.
    for (const c of cases.filter((x) => x.pool === "airport-step-relax")) {
      const counts = countBy(answersOf(DEALER_POOLS["airport-step-relax"] as DealItem[], c.expect.deck.map((f) => ({ itemId: f.itemId }) as DealtFlight)));
      expect([counts.get("LAX"), counts.get("DFW"), counts.get("ORD")], c.name).toEqual([4, 4, 2]);
    }
  });

  it("includes the four cases Unity asked for, by behaviour", () => {
    const find = (pool: string, rank: Rank) => cases.find((c) => c.pool === pool && c.rank === rank && c.seed === "trip-1")!;
    const milTrainee = find("military-v2", "trainee");
    expect(milTrainee.expect.deck.filter((f) => f.repeat)).toHaveLength(3);
    const aptTrainee = find("airport-v1", "trainee");
    expect(aptTrainee.expect.deck).toHaveLength(FLIGHTS_PER_TRIP);
    expect(new Set(aptTrainee.expect.deck.map((f) => f.itemId)).size).toBe(4);
    const aptFo = find("airport-v1", "first-officer");
    expect(aptFo.expect.deck).toHaveLength(FLIGHTS_PER_TRIP);
    expect(published.coverage.find((c) => c.pool === "airport-v1")?.perRank["first-officer"].constraintHeld).toBe(false);
    expect(cases.some((c) => c.pool === "empty-pool" && c.expect.deck.length === 0)).toBe(true);
    expect(cases.some((c) => c.pool === "all-higher" && c.rank === "trainee" && c.expect.deck.length === 0)).toBe(true);
  });

  it("no pool has a blank or whitespace photoKey, and every string is portable for dealAnswerKey", () => {
    for (const [name, pool] of Object.entries(DEALER_POOLS)) {
      expect(new Set(pool.map((p) => p.id)).size, `${name} ids`).toBe(pool.length);
      for (const p of pool) {
        expect(p.photoKey.trim(), `${name} ${p.id} photoKey`).not.toBe("");
        expect(p.wrong.length).toBeGreaterThanOrEqual(3);
        expect(p.wrong.length).toBeLessThanOrEqual(5);
        for (const text of [p.answer, ...p.wrong]) expect(dealAnswerKeyIsPortable(text), `${name} ${p.id} ${text}`).toBe(true);
      }
      expect(dealablePool(pool).length, name).toBe(pool.length);
    }
  });

  it("the synthetic pools exercise what they are named for", () => {
    const deal = (policy: DealPolicy, pool: string, rank: Rank) => dealTripWithPolicy(policy, DEALER_POOLS[pool] as DealItem[], rank, "trip-1");
    expect(distinctIds(deal("capped", "thin-trainee", "trainee"))).toBe(3);
    expect(deal("capped", "thin-trainee", "trainee")).toHaveLength(FLIGHTS_PER_TRIP);
    const keys = deal("capped-distinct-answer", "duplicate-answers", "chief-pilot").map((f) => dealAnswerKey(f.choices[f.correctIndex] as string));
    expect(new Set(keys).size).toBe(keys.length);
    const photoOf = new Map(DEALER_POOLS["duplicate-photos"]!.map((p) => [p.id, p.photoKey]));
    for (const policy of ["capped", "capped-distinct-answer"] as const) {
      const photos = deal(policy, "duplicate-photos", "captain").filter((f) => !f.repeat).map((f) => photoOf.get(f.itemId));
      expect(new Set(photos).size).toBe(photos.length);
    }
    for (const rank of RANKS) expect(distinctIds(deal("capped", "too-small", rank))).toBeLessThan(FLIGHTS_PER_TRIP);
    expect(distinctIds(deal("capped-distinct-answer", "too-small", "chief-pilot"))).toBe(9);
    expect(deal("capped", "all-higher", "check-airman")).toEqual([]);
    expect(deal("capped", "empty-pool", "captain")).toEqual([]);
  });

  it("publishes the three real pools' coverage under their own policy, equal to tripCoverage", () => {
    expect(published.coverage.map((c) => `${c.pool}/${c.policy}`)).toEqual([
      "military-v2/capped-distinct-answer",
      "identifier-v1/capped",
      "airport-v1/capped-per-airport",
    ]);
    expect(published.coverage[0]!.perRank).toEqual(tripCoverage(MILITARY, DEALER_POOLS["military-v2"] as DealItem[]));
    expect(published.coverage[1]!.perRank).toEqual(tripCoverage(COMMERCIAL, DEALER_POOLS["identifier-v1"] as DealItem[]));
    expect(published.coverage[2]!.perRank).toEqual(tripCoverage(AIRPORT, DEALER_POOLS["airport-v1"] as DealItem[]));
  });

  it("publishes the module policies, the policy keys and the per-airport limit", () => {
    expect(published.modulePolicy).toEqual({
      "aircraft-identifier-military": "capped-distinct-answer",
      identifier: "capped",
      "airport-spotter": "capped-per-airport",
    });
    expect(published.policyKey).toEqual({ capped: null, "capped-distinct-answer": "dealAnswerKey", "capped-per-airport": "answer" });
    expect(published.maxFlightsPerAirport).toBe(MAX_FLIGHTS_PER_AIRPORT);
  });

  it.skipIf(!haveSheet)("military-v2 equals the canonical 11-24 sheet parsed through militaryMapping: mil-a7 out, ids mil-a<row>, photoKey = id, sheet order", () => {
    const frozen = DEALER_POOLS["military-v2"] as DealItem[];
    const expected = sheetPool.map((p) => ({ id: p.id, rank: p.rank, photoKey: p.id, answer: p.answer, wrong: [...p.wrong] }));
    expect(sheetLeftOut).toEqual(["mil-a7"]);
    expect(sheetPool).toHaveLength(32);
    expect(frozen).toHaveLength(32);
    expect(frozen.map((p) => ({ id: p.id, rank: p.rank, photoKey: p.photoKey, answer: p.answer, wrong: [...p.wrong] }))).toEqual(expected);
  });

  const UNITY_MILITARY = "C:/Unity/Projects/AviationArcade_v2/Assets/_Project/Resources/ClientContent/military_questions.json";
  const unityMilitary = existsSync(UNITY_MILITARY)
    ? (JSON.parse(readFileSync(UNITY_MILITARY, "utf8")) as { questions: { id: string; photoId: string; level: string; answer: string; wrong: string[] }[] }).questions
    : [];
  it.skipIf(unityMilitary.length === 0)("military-v2 equals Unity's bundled military_questions.json: all 32 rows, or before Unity re-imports the 11-24 sheet, the 29 rows without mil-a5/a32/a33 (this machine only)", () => {
    const unityName = (rank: Rank) => RANK_CATALOG[rank].unity;
    const reimported = unityMilitary.some((q) => q.id === "mil-a32");
    const notYetBundled = new Set(["mil-a5", "mil-a32", "mil-a33"]);
    const expected = (DEALER_POOLS["military-v2"] as DealItem[]).filter((p) => reimported || !notYetBundled.has(p.id));
    expect(unityMilitary).toHaveLength(reimported ? 32 : 29);
    expect(expected.map((p) => ({ id: p.id, photoId: p.photoKey, level: unityName(p.rank), answer: p.answer, wrong: [...p.wrong] }))).toEqual(
      unityMilitary.map((q) => ({ id: q.id, photoId: q.photoId, level: q.level, answer: q.answer, wrong: q.wrong })),
    );
  });

  const UNITY_AIRPORT = "C:/Unity/Projects/AviationArcade_v2/Assets/_Project/Resources/ClientContent/Arcade/airport_questions.json";
  it.skipIf(!existsSync(UNITY_AIRPORT))("airport-v1 equals Unity's airport_questions.json: ids, photoId, correctOptionId, optionIds minus the answer (this machine only)", () => {
    const unity = (JSON.parse(readFileSync(UNITY_AIRPORT, "utf8")) as { records: { id: string; photoId: string; rank: string; correctOptionId: string; optionIds: string[] }[] }).records;
    expect((DEALER_POOLS["airport-v1"] as DealItem[]).map((p) => ({ id: p.id, photoId: p.photoKey, rank: RANK_CATALOG[p.rank].unity, answer: p.answer, wrong: [...p.wrong] }))).toEqual(
      unity.map((q) => ({ id: q.id, photoId: q.photoId, rank: q.rank, answer: q.correctOptionId, wrong: q.optionIds.filter((o) => o !== q.correctOptionId) })),
    );
  });
});
