# contracts/

Published, machine-readable contracts. Each file is **generated** by `npm run contracts:write` (builds, then
runs `scripts/write-contracts.mjs`) from `src/rules/`; never hand-edit one. `test/contracts.test.ts` fails when
a committed file differs from what the code renders, byte for byte, and names the fix.

Consumers (the website `contracts/`, the Unity `Contracts/`) copy the file **verbatim**; they never edit it and
the backend never writes into another repo. When a value changes, change it in Unity and in `src/rules/`
together, run `npm run contracts:write`, commit, and let each consumer re-copy.

## catalog.v1.json

```
{ "format": "catalog.v1",
  "modules": [{ "id", "unity", "slug", "ticket" }],              // 8, in Unity ticket order (ticket 1..8)
  "ranks":   [{ "id", "unity", "name", "statusPoints" }],        // 5, lowest first
  "trip":    { "flightsPerTrip", "maxFlightsAtOwnRank" } }
```

- `modules[].id` is the backend module id on the wire (Unity `ModuleRegistry` BackendId); `unity` is the Unity
  `ModuleId` enum name; `slug` the ModuleRegistry public slug; `ticket` the 1-based approved ticket order.
- `ranks[].id` is the kebab id on the wire; `unity` the `FlightRank` enum name; `name` the player-facing title;
  `statusPoints` the lifetime Status Points needed to be certified at that rank (trainee = 0, strictly ascending).
  **Array order is load-bearing**: index in `ranks` is the rank order (Active Rank may not exceed Certified Rank).
- `trip.flightsPerTrip` is Flights per Trip (Unity: Rounds per Flight Segment). `trip.maxFlightsAtOwnRank` is the
  cap on own-rank Flights in a Trip for every dealt Module (dealer v2: up to 6 from the own
  rank, the rest from lower ranks, never higher; see `dealer.v2.json`).
- Format: 2-space indent, LF, one trailing newline, keys in the order shown.

### Versioning

Within `catalog.v1`, changes are **additive only** (a new field on an entry, a new top-level key); consumers
must ignore fields they do not know. Renaming or removing a field, changing an id, or reordering `ranks`
is breaking and ships as a new file `catalog.v2.json` (`format: "catalog.v2"`) beside v1 until each consumer has switched; with a single consumer that
switches in lockstep, v1 may be removed when v2 lands, and the consumer is told. Changing a value
(e.g. a threshold) or adding a module/rank entry is a content change: regenerate and notify consumers, whose
parity tests are meant to fail until they re-copy.

## dealer.v2.json

Golden Trip decks from the backend dealer (`src/rules/dealer.ts`), so any consumer can replay each case through
its own dealer and compare. It **replaces `dealer.v1.json`**, which is removed (its policy names changed meaning and
`nearest-ranks` is gone). Generated from `src/rules/dealer-fixture.ts` (frozen pools, case list and renderer; it
lives under `src/` so `nest build` compiles it for `scripts/write-contracts.mjs`; `test/dealer-cases.ts` re-exports
it). The expected decks are whatever `dealTripWithPolicy` deals, never hand-written.

```
{ "format": "dealer.v2", "rng": "fnv1a32-utf16+xorshift32",
  "flightsPerTrip": 10, "maxFlightsAtOwnRank": 6, "maxFlightsPerAirport": 2,
  "modulePolicy": { "<moduleId>": "capped" | "capped-distinct-answer" | "capped-per-airport" },   // only Modules the server deals
  "policyKey":    { "capped": null, "capped-distinct-answer": "dealAnswerKey", "capped-per-airport": "answer" },
  "pools":    { "<pool>": [{ "id", "rank", "photoKey", "answer", "wrong": [3..5] }] },   // array order = dealer input order
  "cases":    [{ "name", "pool", "policy", "rank", "seed",
                 "expect": { "deck": [{ "itemId", "choices": [4], "correctIndex", "repeat" }] } }],
  "coverage": [{ "pool", "policy", "perRank": { "<rank>": { "flights", "distinct", "constraintHeld" } } }] }
```

### The RNG

Seed = FNV-1a 32 over the seed string's UTF-16 code units (`h ^= unit; h = imul(h, 16777619) >>> 0`, offset
2166136261); that seeds xorshift32 (state 0 becomes 0x9E3779B9; `x ^= x << 13; x ^= x >>> 17; x ^= x << 5`, unsigned
32-bit). Shuffle is Fisher-Yates from the end with `Next(n) = u32 % n`. Consumption order: the own-rank shuffle, the
lower-rank shuffle, the final shuffle of the 10 Flights, the answer slots (`i % 4`, shuffled), then one distractor
shuffle per Flight. The pick steps below and the `repeat` marking draw nothing. The seed is the Unity session id (may
be empty or non-ASCII); the server uses the Trip id.

### The picker (port this)

One picker, configured by `{ key?, limit }` from the policy:

| `policy` | Module | `key(item)` | strict `limit` |
|---|---|---|---|
| `capped` | `identifier` | none | none |
| `capped-distinct-answer` | `aircraft-identifier-military` | `dealAnswerKey(answer)` (Unity `MilitaryContent.NormalizeAnswer`: letters and digits only, lower-cased per UTF-16 unit) | 1 |
| `capped-per-airport` | `airport-spotter` | `answer` as-is (the upper-case IATA code, ordinal comparison; Unity `CorrectCode`, `StringComparer.Ordinal`) | `maxFlightsPerAirport` (2) |

1. **Drop every item above the pilot's rank before shuffling.** Split the rest into `atRank` and `below`, each in pool
   order. Shuffle `atRank`, then `below`.
2. **Strict pass** at the policy's limit: `take(atRank, 6)`, `take(below, 10)`, `take(atRank, 10)`.
   - `take(source, upTo)` walks `source` in order and stops when the **total** number picked reaches `upTo` (it is the
     total, not a count per source), or reaches 10.
   - An item is taken when its key count is below the limit and its photo is unused. **The key check runs first, and a
     rejected item consumes nothing** (its photo stays free for a later item).
   - The third take is the own-rank top-up past 6. It runs before any relaxed take, so the key limit wins over the own-rank 6.
3. **Relaxed rounds**, only while fewer than 10 are picked and the policy has a key: for `limit = L+1, L+2, ...` (one step
   at a time), run the same three takes at that limit over the items not yet picked (photos still distinct). Stop at 10,
   or when a relaxed round takes nothing (`before = picked.length; round(limit); if (picked.length === before) break`).
   Every unpicked item's photo is then already used, which is provably equivalent to "no unpicked item is left"; a literal
   port of "while any unpicked" would loop forever.
4. **Repeat rounds** (spread evenly, least-shown first), while fewer than 10 and at least one item is picked: for
   `limit = L, L+1, ...`, run passes. At the **start of each pass** order the picked items by (times the item is already in
   the deck, ascending; then pick order), a stable sort, snapshotted once per pass while the counts are updated as items are
   appended. Append each item whose key count (repeats included) is below the limit, at most once per pass. A pass that
   appends nothing raises the limit. With no key (`capped`) every item is appended each pass, in that same order.
5. **Shuffle the 10** (the final shuffle), then `answerSlots[i] = i % 4` shuffled, then per Flight **shuffle all N wrong answers
   (3 to 5) and take the first 3**, with the answer put in its slot. N = 3 is the same shuffle as before; for N > 3 the
   shuffle draws more RNG. Then set `repeat` on the second and later occurrence of an `itemId` in deck
   order.

Consequences:
- A Trip is always 10 Flights, or 0 when the own rank and lower hold no dealable question. It never deals a rank above the pilot's.
- RNG use equals the pre-v2 commercial dealer's whenever the strict pass fills 10.
- `choices` stays at 4 per Flight.
- `repeat` is informational: no `/v1/trips` schema carries it and the server never reads it.

### Fields

- **Changelog (12-17 import, still `dealer.v2`):** `wrong` is 3 to 5 entries, and the new pool `wide-wrong` (items with 4 and
  5 wrong answers, dealt under all three policies) pins it. Every earlier pool and case is unchanged. **A v2 consumer must
  accept N > 3.** `military-v2` and `identifier-v1` are frozen historical fixtures: they stop matching Unity's bundle once
  the 12-17 snapshot is imported, and are never re-frozen.
- `pools[*]` items are already in dealer input order; deal them in that order. `rank` is the kebab id, `photoKey` the
  photo identity (Unity `ClientQuestion.PhotoId`). Pools: `military-v2` (the 32 photographed rows of the client's
  canonical 11-24 sheet, in sheet order, `mil-a7` out; Unity's `military_questions.json` must match once re-imported), `identifier-v1` (the 31 commercial rows in `identifier_questions.json`),
  `airport-v1` (the 45 rows of Unity's `Arcade/airport_questions.json`, Unity ids; `photoKey` = `photoId`, `answer` =
  `correctOptionId`, `wrong` = `optionIds` minus the correct code in `optionIds` order; a parity fixture from Unity's
  `demoOnly` pack, not approved content), and nine synthetic ones (`thin-trainee`, `duplicate-answers`, `duplicate-photos`,
  `too-small`, `short-pool`, `airport-strict-repeat`, `airport-precedence`, `all-higher`, `empty-pool`) plus `airport-step-relax` (LAX x5, DFW x5, ORD x2; pins the one-step relaxation) and `wide-wrong` (items with 4 and 5 wrong answers).
- `cases[*]`: each real pool under its own policy at every rank, plus the synthetic pools under all three policies, plus
  `airport-step-relax` under `capped-per-airport` at Trainee for three seeds, plus `wide-wrong` under all three policies at every rank (seed `trip-1`).
  `choices` are the four options in slots A-D. A deck is 10 Flights, or `[]` for an empty own-and-lower pool.
- `coverage`: for the three real pools under their own policy, per rank (`tripCoverage`, fixed seed `trip-coverage`).
  `flights` is 10, or 0 for an empty own-and-lower pool; `distinct` is the number of different questions in the Trip (below
  10 means the Trip repeats); `constraintHeld` is false when some Flight came from a relaxed round (repeats do not count
  against it). An empty rank is `{0, 0, true}`.
- Format: 2-space indent, LF, one trailing newline, keys in the order shown. Versioning: as for the catalog, but a policy
  rename or a change in what a policy means is a new file (`dealer.v3.json`). It ships beside v1 until each consumer has
  switched; with a single consumer that switches in lockstep, v1 may be removed when v2 lands, and the consumer is told
  (as here).

### Notes for the Unity port

- Port the picker as written above; do not infer it from the old `PickQuestions` / `PickMilitaryQuestions`.
- `dealAnswerKey` is exact only on U+0000 to U+01C4 (Node, CoreCLR and Unity Mono agree there); today's Military rows are ASCII.
- Airport keys are the raw code, compared ordinally; do not normalise.
- Keep the iteration order of every step: it decides which item a relaxed or repeat round takes.

The repo's `.gitattributes` pins `contracts/*.json` to LF so a Windows checkout (`core.autocrlf=true`) keeps the
bytes the test compares. Consumers should do the same for their vendored copy.

## grid.v1.json

Golden draws for Code Search (`grid-draw.v1`, `src/rules/grid-draw.ts`), the ladder, and the policy per Module.
Generated from `src/rules/grid-fixture.ts`; expected `boardIds` are whatever `drawGridBoards` returns, never
hand-written. Separate from `dealer.v2.json` (choice Modules), which does not list `code-search`.

```
{ "format": "grid.v1", "rng": "fnv1a32-utf16+xorshift32", "draw": "<recipe text>",
  "flightsPerTrip": 10, "maxGridSide": 8,
  "ladder":       [{ "rank", "unity", "gridSide", "targetCount", "cityClues", "durationSeconds", "directions": [..] }],  // 5, lowest first
  "modulePolicy": { "code-search": "grid-draw.v1" },
  "pool":         [{ "id", "rank" }],                                   // synthetic FIXTURE- ids, natural id order
  "cases":        [{ "name", "rank", "seed", "boardIds": [..] }],       // [] = cannot deal (fewer than 10 at the rank)
  "coverage":     { "perRank": { "<rank>": count } } }                  // min(10, boards at the rank) over `pool`
```

- Draw: keep the pool's boards of the rank in the given order; `rng` as in `dealer.v2.json` (FNV-1a 32 over the seed's
  UTF-16 units seeds xorshift32; `Next(n) = u32 % n`); then `for i in 0..9: j = i + Next(n - i); swap(order[i], order[j])`
  and deal `order[0..9]`. Unity `CodeSearchContent.Deal` has the same loop with `System.Random`; porting it to this RNG is
  the Unity change. The `seed` is the Trip id on the server.
- `ladder` is Unity `CodeSearchLadder.For` (`unity` = the `FlightRank` enum name, `directions` = `GridDirection` names).
- `pool` items carry only `id` and `rank`: the draw ignores a board's content. Ids start with `FIXTURE-` so no importer
  accepts them as real boards.
- Format: 2-space indent, LF, one trailing newline, keys in the order shown. Versioning rules are as for the catalog.

## trip-open.choice.v1.json

What `POST /v1/trips` carries for a Military Trip dealt from a content release (API 0.46.0, `docs/plans/server-dealt-trips.md`).
Generated from `src/trips/trip-open-fixture.ts` by `npm run contracts:write`: the Flights are whatever `dealReleaseDeck` plus the
route's own mapper (`deckToFlights`) produce over a synthetic `FIXTURE-` pool, with a fixed CDN host, signing key and `now`, so the signed
links are reproducible. Never hand-edit it.

```
{ "format": "trip-open.choice.v1", "note": "..", "now": "<ISO>", "cdnHost": "fixture.b-cdn.net",
  "release": { "version", "contentVersion" },                       // contentVersion = r<version>-<12 hex>
  "cases": [{ "rank", "tripId",                                      // Trainee and Captain; tripId seeds the deal
              "trip":    { "mode": "dealt", "release": { "version", "contentVersion" } },   // inside the response's `trip`
              "flights": [{ "flightNumber", "kind": "choice", "itemId", "cardKey" | null, "photo": ImageRef,
                            "credit" | null, "options": [{ "id": "A".."D", "label" }] x4, "correctIndex": 0..3, "repeat" }] }] }  // 10, root `flights`
```

- Vocabulary (ADR-0007): a backend Round is a Unity Flight; `flights[]` is the deck of the Trip's ten Rounds. An `itemId` can repeat
  within a Trip (`repeat` true from the second sighting), so key by `flightNumber`.
- `photo` is the full `ImageRef` of the release's frozen `(mediaId, version)`; links last 24 h and a replay of the open mints new ones.
- Unity compares shape and deal against its own decoder; the signed `url` values depend on the fixture's key and are not a contract.
- Format: 2-space indent, LF, one trailing newline. Versioning rules are as for the catalog.

## trip-open.matching.v1.json

What `POST /v1/trips` carries for an ATC Match or Call Sign Match Trip dealt from items (API 0.54.0,
`docs/plans/server-dealt-matching.md`; dev switch `DEAL_FROM_ITEMS`, off by default). Generated from `src/trips/trip-open-fixture.ts` by
`npm run contracts:write`: the boards go through the route's own mapper (`deckToMatchingBoards`) after the real draw (`drawGridBoards`) and
seed recipe over a synthetic `FIXTURE-` pool with a fixed Trip id. Never hand-edit it.

```
{ "format": "trip-open.matching.v1", "note": "..",
  "cases": [{ "rank", "tripId",
              "trip": { "mode": "dealt", "release": null },
              "matchingBoards": [{ "id", "seed": 0..2147483647, "pairs": [{ "id", "left", "right" }] x5 }] }] }   // 10, root `matchingBoards`
```

- Vocabulary (ADR-0007): a backend Round is a Unity Flight and a Flight Segment is a Trip; `matchingBoards[]` is the deck of the Trip's ten Rounds.
- Boards are 5 pairs at every rank, with no timer and no photos (`durationSeconds` and `leftImageUrl` are omitted). ATC: left = label, right =
  IATA code, pair `id` = the IATA code. Call Sign: left = callsign, right = airline, pair `id` = the callsign.
- Unity compares shape and deal against its own decoder. The fixture's pair text is not real content.
- Format: 2-space indent, LF, one trailing newline. Versioning rules are as for the catalog.

## trip-open.airport.v1.json

What `POST /v1/trips` carries for an Airport Spotter Trip dealt from items (API 0.57.0, `docs/plans/server-dealt-airport-spotter.md`; dev
switch `DEAL_FROM_ITEMS`, off by default). Generated from `src/trips/trip-open-fixture.ts` by `npm run contracts:write`: the Flights are the real
`capped-per-airport` deal (`dealAirportFlights`) through the route's own mapper (`deckToFlights`) over a synthetic `FIXTURE-` pool in natural id
order, with a fixed CDN host, signing key, Trip id and `now`. Never hand-edit it.

```
{ "format": "trip-open.airport.v1", "note": "..", "now": "<ISO>", "cdnHost": "fixture.b-cdn.net",
  "cases": [{ "rank", "tripId",
              "trip":    { "mode": "dealt", "release": null },
              "flights": [{ "flightNumber", "kind": "choice", "itemId", "cardKey": null, "photo": ImageRef,
                            "credit" | null, "options": [{ "id": "A".."D", "label": "<IATA code>" }] x4, "correctIndex": 0..3, "repeat" }] }] }  // 10, root `flights`
```

- Same `Flight` shape as `trip-open.choice.v1.json`, but `trip.release` is null and `cardKey` is always null. Labels are bare IATA codes: Unity
  builds the Trainee label (`CODE · Name`) from its bundled names. No timer, no crop. Rounds still send `aircraftKey: null`.
- Unity compares shape and deal against its own decoder; the signed `url` values depend on the fixture's key and are not a contract.
- Format: 2-space indent, LF, one trailing newline. Versioning rules are as for the catalog.
