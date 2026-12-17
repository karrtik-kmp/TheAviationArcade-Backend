import { RANKS, type Rank, rankIndex } from "./ranks.js";
import { type ModuleId } from "./modules.js";
import { FLIGHTS_PER_TRIP, MAX_FLIGHTS_AT_OWN_RANK, MAX_FLIGHTS_PER_AIRPORT } from "./catalog.js";

/**
 * The Trip dealer, contract v2 (`contracts/dealer.v2.json`). One picker serves every dealt Module, configured by data
 * (an optional key and a strict per-key limit), with the same seeded RNG as the Unity in-process mock so the server and
 * the mock deal the same Trip for the same (pool, rank, seed). Unity sources, under
 * `Assets/_Project/Scripts/Infrastructure/DevMock/`:
 *   - `InProcessMockBackend.cs`          BuildDeck, Fnv1a, DeckRandom
 *   - `InProcessMockBackend.Military.cs` BuildMilitaryDeck
 *   - `MilitaryContent.cs`               NormalizeAnswer                              (`dealAnswerKey`)
 * The picker itself is a v2 ruling (hard cap, repeats, per-airport limit) that Unity ports from this file and
 * `contracts/README.md`. Change both together; keep test names aligned with `MilitaryMockDeckTests` / `InProcessMockDeckParityTests`.
 *
 * Pure: no clock, no randomness beyond the seed, no I/O. Callers pass the pool in natural id order (the order of
 * the Unity bundle): the shuffles are positional, so the same set in another order deals another Trip.
 */

/**
 * The three rules a dealt Module is dealt by (dealer v2). All keep up to 6 Flights from the own rank and never deal a
 * higher rank:
 *  - `capped`                 no key (Aircraft Identifier).
 *  - `capped-distinct-answer` key `dealAnswerKey(answer)`, strict limit 1 (Military).
 *  - `capped-per-airport`     key `answer` as-is (the IATA code, ordinal), strict limit `MAX_FLIGHTS_PER_AIRPORT` (Airport Spotter).
 */
export type DealPolicy = "capped" | "capped-distinct-answer" | "capped-per-airport";

/** One dealable question. `photoKey` is the photo identity (Unity `PhotoId`); a blank key cannot be dealt. */
export type DealItem = {
  readonly id: string;
  readonly rank: Rank;
  readonly photoKey: string;
  readonly answer: string;
  /** 3 to 5 wrong answers; the dealer shuffles all of them and takes the first 3. */
  readonly wrong: readonly string[];
};

export const MIN_WRONG_ANSWERS = 3;
export const MAX_WRONG_ANSWERS = 5;

/** One dealt Flight: the item and its four labelled options (slots A-D). */
export type DealtFlight = {
  readonly itemId: string;
  readonly choices: readonly [string, string, string, string];
  readonly correctIndex: 0 | 1 | 2 | 3;
  /** True for the second and later occurrence of an `itemId` in deck order. Informational: the server never reads it. */
  readonly repeat: boolean;
};

/**
 * Which rule each Module is dealt by. A Module with no entry is NOT dealt by the server: Tail has ranks now but its
 * dealing policy is a later decision, and ATC, Call Sign and Code Search generate boards. ASSUMPTION: `dealTrip` and `tripCoverage` throw `DealNotSupportedError`
 * for them rather than guess a rule.
 */
export const DEAL_POLICY: Partial<Readonly<Record<ModuleId, DealPolicy>>> = {
  identifier: "capped",
  "aircraft-identifier-military": "capped-distinct-answer",
  "airport-spotter": "capped-per-airport",
};

/** Thrown when a Module has no entry in `DEAL_POLICY`. */
export class DealNotSupportedError extends Error {
  readonly code = "deal_not_supported";
  constructor(readonly moduleId: string) {
    super(`Module "${moduleId}" is not dealt by the server (no DEAL_POLICY entry).`);
    this.name = "DealNotSupportedError";
  }
}

function policyFor(moduleId: ModuleId): DealPolicy {
  const policy = Object.hasOwn(DEAL_POLICY, moduleId) ? DEAL_POLICY[moduleId] : undefined;
  if (!policy) throw new DealNotSupportedError(moduleId);
  return policy;
}

// ---- answer key ----

/** True for what C# `char.IsLetterOrDigit(char)` is true for: categories L* (Lu Ll Lt Lm Lo) and Nd. */
const LETTER_OR_DIGIT = /^[\p{L}\p{Nd}]$/u;

/**
 * The key a `capped-distinct-answer` Trip counts answers on: a port of Unity `MilitaryContent.NormalizeAnswer`
 * (`answer.Where(char.IsLetterOrDigit).Select(char.ToLowerInvariant)`), deliberately NOT the Card key
 * `normalizeAnswerText` in `clipper-cards.ts` (which keeps punctuation and does NFC).
 *
 * It works on UTF-16 code units, as C# `char` does, never on code points:
 *  - A lone surrogate unit is category Cs, so it is dropped. A supplementary-plane letter or digit (for example
 *    U+1D7CE MATHEMATICAL BOLD DIGIT ZERO) is two surrogate units, so C# drops it whole.
 *  - Lower-casing is per unit and simple, like `char.ToLowerInvariant`: no context (final sigma stays plain sigma)
 *    and no length change. U+0130 is left unchanged (JS `toLowerCase` would give "i" + U+0307); this is the same
 *    on .NET, CoreCLR and Unity Mono.
 *  - No normalisation: NFC and NFD forms of the same text differ.
 *
 * Measured (independent review, over every BMP unit): Node matches CoreCLR (.NET 10) except for 21 Unicode 16/17
 * additions, and differs from Unity Mono/IL2CPP (6.13) for 333 units. All three agree on U+0000 to U+01C4, and
 * U+0130 is unchanged on all three. So the port is exact only on that range; outside it use `dealAnswerKeyIsPortable`
 * to guard content. A known Mono divergence: U+01C5 (Dz, titlecase) is lower-cased by Node but left unchanged by Mono.
 */
export function dealAnswerKey(answer: string): string {
  if (!answer) return "";
  let key = "";
  for (let i = 0; i < answer.length; i++) {
    const unit = answer[i] as string;
    if (!LETTER_OR_DIGIT.test(unit)) continue;
    key += unit.charCodeAt(0) === 0x0130 ? unit : unit.toLowerCase();
  }
  return key;
}

/**
 * True when every UTF-16 unit of `text` is in U+0000 to U+01C4, the range where Node, CoreCLR and Unity Mono/IL2CPP
 * agree on `dealAnswerKey`. B5 and the importer use it to guard content; today's client Military rows are ASCII.
 */
export function dealAnswerKeyIsPortable(text: string): boolean {
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x01c4) return false;
  return true;
}

// ---- RNG (Unity Fnv1a + DeckRandom) ----

/** FNV-1a 32 over the UTF-16 code units: a stable seed on every runtime. */
export function fnv1a(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

/** xorshift32; seed 0 becomes 0x9E3779B9. Shuffle is Fisher-Yates from the end with `Next(n) = u32 % n`. */
/** Exported for tests only (the seed-0 substitution). */
export class DeckRandom {
  private state: number;

  constructor(seed: number) {
    this.state = seed === 0 ? 0x9e3779b9 : seed >>> 0;
  }

  shuffle<T>(items: T[]): void {
    for (let i = items.length - 1; i > 0; i--) {
      const j = this.nextIndex(i + 1);
      const swap = items[i] as T;
      items[i] = items[j] as T;
      items[j] = swap;
    }
  }

  /** `Next(n)`: the next u32 modulo `maxExclusive`. Public so `grid-draw.v1` draws with the same stream. */
  nextIndex(maxExclusive: number): number {
    return this.nextUInt() % maxExclusive;
  }

  nextUInt(): number {
    let x = this.state;
    x = (x ^ (x << 13)) >>> 0;
    x = (x ^ (x >>> 17)) >>> 0;
    x = (x ^ (x << 5)) >>> 0;
    this.state = x;
    return x;
  }
}

// ---- picking ----

const SLOTS = 4;

/** The key, when the policy has one, and the strict per-key limit. Identifier has neither. */
type PickConfig = { readonly key?: (item: DealItem) => string; readonly limit: number };

const PICK_CONFIG: Readonly<Record<DealPolicy, PickConfig>> = {
  capped: { limit: Number.POSITIVE_INFINITY },
  "capped-distinct-answer": { key: (item) => dealAnswerKey(item.answer), limit: 1 },
  "capped-per-airport": { key: (item) => item.answer, limit: MAX_FLIGHTS_PER_AIRPORT },
};

/**
 * The v2 picker. Higher ranks are dropped before shuffling; the own rank and the lower ranks are shuffled apart. Then:
 *  1. strict pass at the policy's limit: own rank up to 6, lower ranks up to 10, own rank up to 10 (`upTo` is the TOTAL
 *     picked). An item is taken when its key count is below the limit (checked first; a rejected item consumes nothing)
 *     and its photo is unused;
 *  2. relaxed rounds while short of 10 (keyed policies only): the limit steps up one at a time, the same three takes
 *     over the items not yet picked, photos still distinct;
 *     A relaxed round that takes nothing ends the loop (every unpicked photo is then already used);
 *  3. repeat rounds while short of 10: each pass orders the picked items by how often they are already in the deck
 *     (ascending, stable: pick order breaks ties; snapshotted at the start of the pass) and appends each whose key count
 *     (repeats included) is below the limit, once per pass; a pass that appends nothing raises the limit. Starts at the strict limit.
 * `constraintHeld` is false iff some Flight came from a relaxed round. Steps 1-3 draw no RNG after the two shuffles.
 */
function pick(pool: readonly DealItem[], rank: Rank, random: DeckRandom, config: PickConfig): { deck: DealItem[]; constraintHeld: boolean } {
  const own = rankIndex(rank);
  const atRank: DealItem[] = [];
  const below: DealItem[] = [];
  for (const item of pool) {
    const level = rankIndex(item.rank);
    if (level === own) atRank.push(item);
    else if (level < own) below.push(item);
  }
  random.shuffle(atRank);
  random.shuffle(below);

  const picked: DealItem[] = [];
  const photos = new Set<string>();
  const counts = new Map<string, number>();
  const keyOf = (item: DealItem): string | undefined => config.key?.(item);
  const bump = (key: string | undefined): void => {
    if (key !== undefined) counts.set(key, (counts.get(key) ?? 0) + 1);
  };

  const take = (source: readonly DealItem[], upTo: number, limit: number): void => {
    for (const item of source) {
      if (picked.length >= upTo || picked.length >= FLIGHTS_PER_TRIP) return;
      const key = keyOf(item);
      if (key !== undefined && (counts.get(key) ?? 0) >= limit) continue;
      if (photos.has(item.photoKey)) continue;
      photos.add(item.photoKey);
      bump(key);
      picked.push(item);
    }
  };
  const round = (limit: number): void => {
    take(atRank, MAX_FLIGHTS_AT_OWN_RANK, limit);
    take(below, FLIGHTS_PER_TRIP, limit);
    take(atRank, FLIGHTS_PER_TRIP, limit); // the own-rank top-up past 6 (P1), before any relaxed round (P2)
  };

  round(config.limit);
  const strictCount = picked.length;
  if (config.key) {
    // Stop at 10, or when a relaxed round takes nothing: every unpicked item's photo is then already used, so no
    // higher limit could take it either (a literal "while any unpicked" would loop forever).
    for (let limit = config.limit + 1; picked.length < FLIGHTS_PER_TRIP; limit++) {
      const before = picked.length;
      round(limit);
      if (picked.length === before) break;
    }
  }
  const constraintHeld = picked.length === strictCount;

  const deck = [...picked];
  if (picked.length > 0) {
    for (let limit = config.limit; deck.length < FLIGHTS_PER_TRIP; ) {
      // Spread evenly, least-shown first: the order is snapshotted at the start of the pass (stable sort by how often the
      // item is already in the deck, then pick order); the counts are updated as items are appended.
      const shown = new Map<DealItem, number>();
      for (const item of deck) shown.set(item, (shown.get(item) ?? 0) + 1);
      const order = [...picked].sort((a, b) => (shown.get(a) ?? 0) - (shown.get(b) ?? 0));
      let appended = false;
      for (const item of order) {
        if (deck.length >= FLIGHTS_PER_TRIP) break;
        const key = keyOf(item);
        if (key !== undefined && (counts.get(key) ?? 0) >= limit) continue;
        bump(key);
        deck.push(item);
        appended = true;
      }
      if (!appended) limit++;
    }
  }

  random.shuffle(deck);
  return { deck, constraintHeld };
}

/**
 * The pool the server may deal: items whose `photoKey` is not blank or whitespace-only. Unity's importer drops
 * photo-less rows, but its dealers do NOT: `BuildDeck`/`BuildMilitaryDeck` deal a blank PhotoId (the first is
 * taken, later blanks dedupe on ""). So `dealTrip` deals what it is given, and callers (B4's pool builder, B5)
 * run the pool through this first. `tripCoverage` does.
 */
export function dealablePool(pool: readonly DealItem[]): DealItem[] {
  return pool.filter((item) => item.photoKey.trim() !== "");
}

function dealDeck(policy: DealPolicy, pool: readonly DealItem[], rank: Rank, seed: string): { flights: DealtFlight[]; constraintHeld: boolean } {
  const random = new DeckRandom(fnv1a(seed));
  for (const item of pool) {
    if (item.wrong.length < MIN_WRONG_ANSWERS || item.wrong.length > MAX_WRONG_ANSWERS) {
      throw new Error(`Item "${item.id}" must have ${MIN_WRONG_ANSWERS} to ${MAX_WRONG_ANSWERS} wrong answers.`);
    }
  }
  const { deck, constraintHeld } = pick(pool, rank, random, PICK_CONFIG[policy]);

  const answerSlots = deck.map((_, i) => i % SLOTS);
  random.shuffle(answerSlots);

  const seen = new Set<string>();
  const flights = deck.map((item, i): DealtFlight => {
    const distractors = [...item.wrong];
    random.shuffle(distractors); // all N, then the first 3 are used
    const answer = answerSlots[i] as 0 | 1 | 2 | 3;
    const choices: string[] = [];
    for (let slot = 0, next = 0; slot < SLOTS; slot++) choices.push(slot === answer ? item.answer : (distractors[next++] as string));
    const repeat = seen.has(item.id);
    seen.add(item.id);
    return { itemId: item.id, choices: choices as unknown as DealtFlight["choices"], correctIndex: answer, repeat };
  });
  return { flights, constraintHeld };
}

/**
 * The Trip for a policy: pick (see `pick`), the final shuffle, `answerSlots[i] = i % 4` shuffled, then per Flight the
 * wrong answers (3 to 5) shuffled, the first three kept, and the answer put in its slot. RNG consumption order: the two pick shuffles, the final
 * shuffle, the answer slots, then one distractor shuffle per Flight; the last three run over the 10 Flights. The pool is
 * dealt as given (a blank photo key behaves as in Unity; see `dealablePool`). Throws unless every item has 3 to 5
 * wrong answers. A Trip is always 10 Flights (questions repeat when the own rank and below hold fewer than 10 different
 * ones); an empty own-and-lower pool deals no Flights.
 */
export function dealTripWithPolicy(policy: DealPolicy, pool: readonly DealItem[], rank: Rank, seed: string): DealtFlight[] {
  return dealDeck(policy, pool, rank, seed).flights;
}

/**
 * The Trip dealt to a pilot at `rank` for `seed` (the server uses the trip id), by the Module's rule.
 * Deterministic in (moduleId, pool order, rank, seed). Throws `DealNotSupportedError` for a Module with no
 * `DEAL_POLICY` entry.
 */
export function dealTrip(moduleId: ModuleId, pool: readonly DealItem[], rank: Rank, seed: string): DealtFlight[] {
  return dealTripWithPolicy(policyFor(moduleId), pool, rank, seed);
}

/** The seed `tripCoverage` deals with. Fixed so the result is repeatable. */
const COVERAGE_SEED = "trip-coverage";

/** What a Trip at one rank holds: its Flights, how many are different questions, and whether the strict limit held. */
export type RankCoverage = { flights: number; distinct: number; constraintHeld: boolean };

/**
 * What a Trip at each rank would hold for this Module's pool, dealt at a fixed seed over what `dealablePool` keeps
 * (blank photos are excluded). `flights` is 10, or 0 when the own rank and below hold no dealable question.
 * `distinct` is the number of different questions in the Trip: below 10 means the Trip repeats. `constraintHeld` is
 * false when some Flight needed the per-key limit relaxed (Airport Spotter First Officer on the demo pack); repeats do
 * not count against it. `distinct` is min(10, distinct photos at the own rank and below) on every seed; `constraintHeld`
 * can depend on the seed only when one photo carries two keys. Throws `DealNotSupportedError` for an undealt Module.
 */
export function tripCoverage(moduleId: ModuleId, pool: readonly DealItem[]): Record<Rank, RankCoverage> {
  const policy = policyFor(moduleId);
  const dealable = dealablePool(pool);
  const out = {} as Record<Rank, RankCoverage>;
  for (const rank of RANKS) {
    const { flights, constraintHeld } = dealDeck(policy, dealable, rank, COVERAGE_SEED);
    out[rank] = { flights: flights.length, distinct: new Set(flights.map((f) => f.itemId)).size, constraintHeld };
  }
  return out;
}
