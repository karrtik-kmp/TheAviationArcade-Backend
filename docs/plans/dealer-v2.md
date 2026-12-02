# Plan: dealer contract v2 (hard cap, repeats, Airport Spotter, `mil-a7` out), API 0.37.0

Status: **approved by the plan gate with changes, all folded in (2026-12-02).** senior-lead, backend-expert and game-domain-expert
each approved with changes. The user answered the four open precedence questions the same day.

## Rulings this implements

- **Hard cap** (brief 12-01 item 4, OI-33, C13): up to 6 Flights from the pilot's own rank, the rest from lower ranks, **never
  higher**, for every dealt game, Military and Airport Spotter included.
- **D5** (user 2026-12-02, "D5 everywhere"): where the own rank and below hold fewer than 10 dealable questions, the Trip repeats
  questions to fill 10 Flights, in every environment. The 12-01 dev-only switch is withdrawn.
- **Airport Spotter** (user 2026-12-02, "Yes, all of it"): at most 2 Flights per airport where possible, relaxed only for Flights
  that can't be filled otherwise, with the same deterministic order in the app and the backend.
- **Awards** (same ruling): a repeated Flight counts as a normal Flight toward streaks and per-Flight awards, and a Clipper Card is
  earned once. No backend code change: Cards merge by key per Trip (`trip-completion.ts:216-237`), Rounds are scored per Flight, and
  `timesIdentified` counts each Round.
- **`mil-a7`** leaves the frozen Military pool, so the frozen pool matches Unity's 29-row bundle. Hosted dev content is not touched:
  dev keeps `mil-a7` until Josh answers Q10 (user ruling 12-01).
- **Precedence** (user 2026-12-02, answers to the plan gate):
  - P1: when the lower ranks can't fill the Trip, the own rank **tops up past 6** before any repeat. Aircraft Identifier Trainee
    stays at 10 different own-rank Flights.
  - P2: the per-airport limit (Airport Spotter) and the distinct-answer rule (Military) **win over the own-rank 6**. The Trip takes a
    7th own-rank question before a lower-rank one that would break the limit.
  - P3: when the limit must relax, it relaxes **one step at a time** (3 per airport, then 4).
  - P4: a repeat **may** come straight after its original.
  - P5 (user 2026-12-02): repeats are spread evenly, least-shown first. Airport `airport-v1` Trainee deals its 4 photos 3, 2, 3 and 2
    times (5 LAX, 5 DFW); Military Trainee deals each of its 5 twice.

## Facts (explored 2026-12-02, checked by the gate)

- **The server deals none of these Trips.** `dealTrip` has no caller in `src/`. Identifier and Military are client-mode Trips:
  Unity's mock deals them, and the dealer contract is the parity check its tests replay. So v2 changes the reference dealer, the
  contract, the coverage route and the release gate. No Trip route changes.
- **Repeats break no server path.** `rounds` has no item column and is unique on `(trip_id, flight_number)`. The Military result
  only checks that the `aircraftKey` exists. Cards merge by key.
- **Coverage, own rank plus lower**, with the outcome under v2 (domain expert, 5,000 seeds):

| Game | Trainee | First Officer | Captain | Check Airman | Chief Pilot |
|---|---|---|---|---|---|
| Military: questions / distinct answers | 5 / 5 | 10 / 10 | 16 / 15 | 24 / 21 | 29 / 25 |
| Military under v2 | 5 distinct, then repeats | 10, answers distinct | 10, answers distinct | 10, answers distinct | 10, answers distinct |
| Airport Spotter: questions / airports | 4 / 2 (LAX 2, DFW 2) | 19 / 5 | 29 / 8 | 43 / 9 | 45 / 9 |
| Airport Spotter under v2 | 4 distinct, then repeats (5 LAX, 5 DFW) | **10, cap relaxed in every deck** (5 airports allow 8) | 10, cap held | 10, cap held | 10, cap held |

  Aircraft Identifier never repeats, and its Trainee Trip is 10 own-rank Flights (P1).

## The v2 dealing rule

**One picker, configured by data.** `pick(pool, rank, rng, { key?, limit })`:

| Module | `modulePolicy` | `key` | strict `limit` |
|---|---|---|---|
| `identifier` | `capped` | none | (none) |
| `aircraft-identifier-military` | `capped-distinct-answer` | `dealAnswerKey(answer)` (v1's Military key) | 1 |
| `airport-spotter` | `capped-per-airport` | `answer` as-is, ordinal (the upper-case IATA code; Unity `CorrectCode`, `StringComparer.Ordinal`) | 2 (`MAX_FLIGHTS_PER_AIRPORT`) |

Steps (RNG as v1):
1. Drop every item above the pilot's rank **before shuffling**. Split the rest into `atRank` and `below` in pool order. Shuffle
   `atRank`, then `below`.
2. **Strict pass** (limit L): `take(atRank, 6)`, `take(below, 10)`, `take(atRank, 10)`.
   - `upTo` is the **total** picked count, as in v1.
   - An item is taken when its photo is unused and its key count is below the limit.
   - The key check runs first, and a rejected item consumes nothing.
   - The third take is the own-rank top-up past 6 (P1). It runs before any relaxed take, so the key limit wins over the own-rank 6 (P2).
3. **Relaxed rounds**, while fewer than 10: for limit = L+1, L+2, ... (P3), run the same three takes over the items not yet picked,
   with photos still distinct. Stop at 10, or when a relaxed round takes nothing (every unpicked item's photo is then already used, which
   is provably equivalent to "no unpicked item is left"; a literal port of "while any unpicked" would loop forever). Identifier has
   no key, so this step never runs for it.
4. **Repeat rounds**, while fewer than 10 and at least one item was picked: run rounds with limit = L, L+1, .... At the **start of each
   pass**, order the picked items by (times the item is already in the deck, ascending; then pick order), a stable sort. Snapshot the
   order once per pass, but update the counts as items are appended. Append each item whose key count is below the limit, at most once
   per pass. When a pass appends nothing, raise the limit. Identifier (no key) appends every item each pass, in that same order.
   Repeats are spread evenly, least-shown first (P5). The repeats keep the airport cap where they can.
5. Shuffle the 10 (v1's final shuffle), then the answer slots, then one distractor shuffle per Flight, as v1. Then set `repeat` on
   the second and later occurrence of an `itemId` **in deck order**. That step draws no RNG.

- An empty own-and-lower pool deals **no Flights**; otherwise a Trip is always 10.
- RNG consumption equals v1's whenever the strict pass fills 10. For short pools, the final, slot and distractor shuffles run over 10
  items. Steps 2-4 and the `repeat` marking draw nothing.
- `constraintHeld` is true iff no Flight came from a relaxed round (step 3). Repeats (step 4) don't count against it.
  - Airport Spotter First Officer: false.
  - Airport and Military Trainee: true.
  - It is evaluated at `COVERAGE_SEED`. It can depend on the seed only when one photo carries two keys.
- `choices` stays at 4 per Flight. More choices at higher Airport ranks (ruling A4) would need a new contract version.

## Contract: `contracts/dealer.v2.json`, replacing v1

v2's policy values change meaning and `nearest-ranks` goes, so it is a new file, `format: "dealer.v2"`. **`dealer.v1.json` is
removed in the same commit.**
- Unity is its only consumer: the website vendors only `openapi.yaml`, and Unity switches in lockstep (agreed with Unity 12-01:
  "one contract version" after 0.36.0).
- `scripts/write-contracts.mjs` deletes a stale v1, and `test/contracts.test.ts` asserts it is absent.
- The briefs (D5, PROJECT_STATE B7) say "`dealer.v1.json`". This is a deliberate deviation: the root session gets the reason and
  updates that wording.

```
{ "format": "dealer.v2", "rng": "fnv1a32-utf16+xorshift32",
  "flightsPerTrip": 10, "maxFlightsAtOwnRank": 6, "maxFlightsPerAirport": 2,
  "modulePolicy": { "identifier": "capped", "aircraft-identifier-military": "capped-distinct-answer",
                    "airport-spotter": "capped-per-airport" },
  "policyKey":    { "capped": null, "capped-distinct-answer": "dealAnswerKey", "capped-per-airport": "answer" },
  "pools":    { "<pool>": [{ "id", "rank", "photoKey", "answer", "wrong": [3] }] },
  "cases":    [{ "name", "pool", "policy", "rank", "seed",
                 "expect": { "deck": [{ "itemId", "choices": [4], "correctIndex", "repeat" }] } }],
  "coverage": [{ "pool", "policy", "perRank": { "<rank>": { "flights", "distinct", "constraintHeld" } } }] }
```

- `repeat`: always emitted, a boolean. It is informational: no request or response schema in `/v1/trips` carries it, the server
  never reads it, and whether players see it is the app's or the user's call.
- `coverage.perRank.<rank>`: `flights` is 10, or 0 for an empty own-and-lower pool. `distinct` is the **short-deck field**: below 10
  means the Trip repeats. `constraintHeld` is as defined above. An empty rank is `{0, 0, true}`.
- Pools:
  - `military-v1` (29 rows, `mil-a7` out) and `identifier-v1` (unchanged).
  - `airport-v1`: 45 rows, frozen from Unity's `Arcade/airport_questions.json` in file order. It uses Unity ids;
    `photoKey` = `photoId`, `answer` = `correctOptionId`, and `wrong` = `optionIds` minus the correct code, **in `optionIds`
    order**. It is a parity fixture from Unity's corrected demo pack (`demoOnly`, row 21's `BOS` distractor is Unity's), not
    approved content. A fixture test asserts every `answer` matches `^[A-Z]{3}$`.
  - Synthetic pools:
    - a repeat case;
    - an airport case where the strict repeat changes the result (Trainee LAX×2, DFW×1, BOS×1);
    - a precedence case where lower items are blocked only by the key;
    - an all-higher case (0 Flights);
    - an empty case.
- Cases: each real pool under its own policy at every rank, plus the synthetic ones. Coverage: all three real pools under their own
  policy.
- `contracts/README.md`: the dealer section is rewritten for v2, including the steps above for the Unity port, the key ordering, and
  "upTo is the total". The versioning line becomes: "beside v1 until each consumer has switched; with a single consumer that
  switches in lockstep, v1 may be removed when v2 lands, and the consumer is told". The stale catalog line ("Unity's Military dealer
  has no such cap today") is fixed.

## Backend changes

**Slice A (dealer and contract):**
- `src/rules/dealer.ts`: the v2 picker.
  - `DEAL_POLICY` gains `airport-spotter`, and the "not dealt" comment is fixed.
  - `DealtFlight.repeat`.
  - `tripCoverage` returns `{ flights, distinct, constraintHeld }` per rank, with its doc and seed caveat rewritten.
  - `dealTripWithPolicy`'s "shorter than 10" doc is fixed.
- `src/rules/catalog.ts`: `MAX_FLIGHTS_PER_AIRPORT = 2`. It is published only in `dealer.v2.json`; `catalog.v1.json` is unchanged.
- `src/rules/dealer-fixture.ts`: the v2 renderer and the pools above. `src/rules/grid-draw.ts:10` comment.
- `scripts/write-contracts.mjs`, `contracts/README.md`, `contracts/dealer.v2.json`; delete `contracts/dealer.v1.json`.
- Freeze v1's full `identifier-v1` decks into `test/fixtures/dealer-v1-identifier-decks.json` **before** removing v1. A test proves
  `capped` reproduces each deck, with `repeat: false`.
- Tests in `test/dealer.test.ts`, reworked:
  - ruling tests for P1-P4, each named after its ruling;
  - Military never deals higher (this replaces the ASSUMPTION "no own-rank cap of 6 for Military");
  - Airport Spotter is now dealt (this flips the `DealNotSupportedError` ASSUMPTION);
  - repeats, and the strict-then-relaxed repeat;
  - the Airport First Officer result on `airport-v1` (`constraintHeld: false`, 10 Flights);
  - property tests on the real pools over many seeds: `distinct` = min(10, distinct photos), and `constraintHeld` as computed;
  - the 29-row parity test against Unity's bundle, which fixes today's known failure.
  Also `test/contracts.test.ts`, `test/grid-draw.test.ts`, and `test/dealer-cases.ts`.

**Slice B (coverage route, release gate, migration, contract):**
- Coverage route `POST /v1/admin/content/:module/trip-coverage` (`content.service.ts:332-372`). Both branches return `ranks[]` =
  `{ rank, flights, distinct, constraintHeld }`, and `dealable` goes.
  - Code Search maps `flights = distinct = boards` and `constraintHeld: true`. Its short boards stay client mode, not repeats.
  - Airport Spotter now answers instead of 404.
  - `policy` enum: `capped`, `capped-distinct-answer`, `capped-per-airport`, `grid-draw.v1`.
  - This is **breaking** for a route nothing calls yet. It is recorded as breaking in the 0.37.0 changelog (the repo's pre-1.0 minor
    bump), and the website is told to re-copy `openapi.yaml`.
- Release gate (`release-rules.ts`, Military only):
  - `coverageErrors` refuses a release that leaves a rank with no question at its rank or below. Pools only grow with rank, so in
    effect it needs at least one dealable Trainee question. Message: `"<rank>: no approved question at this rank or below, so a
    Trip cannot be dealt; add one."`
  - `distinct < 10` is **not** an upload error. Staff see it on the coverage route with `itemIds`, and the upload response is
    unchanged.
  - This loosens thin pools (D5 makes them playable until Josh sends more, Q10) and tightens top-heavy ones: a release with no
    Trainee question is now refused, where nearest-ranks let it through.
  - Fix the stale comments ("C13 is open", `ownRankCounts`).
  - Releases stay "recorded, not delivered". Activating an older `nearest-ranks` release is not re-gated, and that is acceptable.
- **Migration 0035** (new, generated): widen the `content_releases.deal_rule` CHECK to `('nearest-ranks','capped-distinct-answer')`.
  - Old rows keep `nearest-ranks`, which is true: v1 gated them. No backfill.
  - Set `RELEASE_DEAL_RULES` to both values.
  - `release-store.ts` writes `DEAL_POLICY[RELEASE_MODULE]`, not a literal.
  - Update `test/schema-parity.ts` and add a migration test.
  - It is applied on the next dev deploy, which needs the user's sign-off.
- `docs/openapi.yaml` **0.37.0**: the coverage schema and its description, the release gate text, and the changelog.
- e2e tests touched:
  - `content.e2e` (it reads `dealer.v1.json` and has "a pool of 3 deals 3");
  - `identifier-content.e2e`, `content-items-edit.e2e`, `code-search-content.e2e` and `code-search-seed.e2e`;
  - `airport-spotter.e2e` (the 404 becomes an answer);
  - `military-releases.e2e` (the deal rule, the gate flip and the CHECK);
  - `release-rules.test.ts` (the gate flip);
  - **new**: a Military Trip with the same `aircraftKey` twice gives one Card, `timesIdentified` 2, and both Flights count toward
    the perfect-Flight streak.

**Docs:**
- `docs/design/releases-and-dealing.md`;
- `docs/TASKS.md`: row 4 (it names `dealer.v2.json`), MG-MOD-R2 and MG-MOD-01, and the verification entry;
- `docs/ARCHITECTURE.md` if it names the policies.

## Unity (their session; they get the shape before the build)

They will:
- port the picker to the three mock dealers;
- re-vendor `dealer.v2.json` and point `DealerContractParityTests` at it;
- turn the never-a-repeat and higher-rank tests into the v2 rulings;
- replace "Military create refuses" and "Airport pack playable" with "at least one question at the rank or below";
- add or derive `repeat` on their deck DTOs;
- check that nothing in a session is keyed by question id;
- take `airport-v1`'s mapping as stated above.

Client gap for `CLIENT_CONTENT_IMPORT.md`, extending Q12: Airport Trainee has 4 questions over 2 airports, and First Officer has 5
airports. Ask Josh for at least 10 Trainee questions across 5 or more airports, and for more non-LAX airports.

## Order and verification

1. Send Unity the shape (done when this plan is approved).
2. Slice A. Then the `rules-sync` agent, which checks that `src/rules/` mirrors Unity once Unity has ported.
3. Slice B.
4. One `code-reviewer` pass over A and B.
5. Commit, push, and the TASKS entry.

Checks, run from PowerShell (vitest needs the upper-case drive): `npm run typecheck`, `npm run contracts:write`, `npx vitest run`,
and the e2e files touched, on a private database.

Separate, and not blocked by this wave: brief item 1b (the Military Trip check on dev; dev keeps `mil-a7`). The memory note on the
Trainee decks was updated 2026-12-02.
