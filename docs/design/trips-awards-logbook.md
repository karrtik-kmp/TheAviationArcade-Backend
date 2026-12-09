# Trips, Field Awards, Clipper Cards, Logbook and the content manifest

**Status:** designed 2026-10-29; slices T1 (pure rules), T2 (segments and Rounds) and T3 (complete) built 2026-10-29, T4 (content documents and the manifest), T5 (Logbook) and T6 (admin edit and publish) built 2026-11-02. Contract: the `x-planned` operations and schemas in
[`../openapi.yaml`](../openapi.yaml) (the parity test asserts they answer 404 today); the built ones are served. Owner: this session (backend repo).

Binding inputs: `docs/TASKS.md` Decisions 2026-10-29 "contract round 1" and "contract round 2", D-1, D-3, D-5, C5, C12.
Everything below that is not one of those rulings is a proposal; the open points are numbered at the end (U = user
decides, J = client/Josh decides, A = `ASSUMPTION:` test until ruled).

## 0. Vocabulary

| Backend (type names) | Unity (descriptions, ADR-0007) | Wire (ruled names) |
|---|---|---|
| Round | Flight | `/v1/rounds`, `roundId` |
| Flight Segment (10 Rounds) | Trip | `/v1/trips`, `tripId`, `trip` |
| Module | game | `module` (Unity `ModuleRegistry` BackendId) |

Trap: Unity's `LifetimeTotals.Rounds` / `PerfectRounds` / `BestRoundStreak` and `RecentFlightsLog.RoundRecord`
predate ADR-0007 and mean **Trips**. The Logbook contract uses `trips`, `allCorrectTrips`, `bestTripStreak`.

## 1. Sources read

| Fact | Source |
|---|---|
| Trip sketch: `POST /v1/trips {moduleId, flightCount, localDate, utcOffsetMinutes, contentVersion}`, `tripId` on Rounds, Flight facts `{aircraftKey, answerMs, attempts}`, `complete` → `fieldAwards`/`clipperCards`/`replayed`; pull manifest | Unity `docs/architecture/ADR-0008-backend-sync.md` §2, §3 |
| 10 Flights per Trip, 1 hint per Flight, per-module/rank timers | `Assets/_Project/Scripts/Gameplay/Trip/TripProfiles.cs` |
| Trip = start, deal, settle each Flight (outbox key per Flight), complete only after all 10 acknowledged; no explicit abandon | `Application/Services/Trip/TripSession.cs` |
| 28 Field Awards, code ids, metrics | `Gameplay/Achievements/Achievements.cs` (`AchievementCatalog.Starter`, `AchievementMetric`, `PilotRecord.Value`) |
| `FlightFact`, counters, Go Around, Ace streak, Red-Eye window 22:00–05:00, Quick ID < 2 s, scopes | `Gameplay/Achievements/AwardCounters.cs` |
| Tag table (authored by us, pending the client's grid), normalisation letters+digits | `Gameplay/Achievements/AircraftTags.cs` |
| Card record (first collected, times identified, ever-perfect latch) | `Gameplay/Logbook/CardRecord.cs`, `LogbookCollection.cs` |
| RECENT FLIGHTS = last 20 Trips | `Gameplay/Logbook/RecentFlightsLog.cs` (`Capacity = 20`) |
| TODAY / STREAK cells, site-day rules | `Gameplay/Progression/DailyFlightLog.cs` |
| Career totals | `Gameplay/Progression/LifetimeFlightStats.cs` |
| Hint grants: starter 5, +1 per 4 completed Trips, +1 per 7 consecutive played days | `Gameplay/Economy/HintBank.cs` |
| Manifest wire model and client | `Infrastructure/Networking/ApiWireModels.cs` (`ManifestWire`, `ModuleWire`), `HttpContentManifestService.cs` |
| Perfect Streak is per Trip (session) | `docs/design/specs/logbook-hangar-debrief.md` §1 (ruling 2026-09-03; D-3) |
| Field Award rulings and open client questions | `docs/implementation/CLIENT_CONTENT_IMPORT.md` "Field Awards", "Military" |
| Sheet text, thresholds, rulings, reviewer notes | `Assets/_Project/Content/ClientContent/Snapshots/field-awards.json` (snapshot of `../docs/Field Awards #1.xlsx`, sha256 `a41ae3b7…`) |
| Commercial Card families | `Resources/ClientContent/identifier_questions.json` (`family`) |
| Catalog contract, dealer B1–B5 | `../docs/briefs/cross-repo-catalog-dealer.md` |
| PlayerBalance invariants, the open Field-Award/version question | `../docs/briefs/backend.md` (S2 interface, open questions) |

## 2. Flight Segment lifecycle

```
                POST /v1/trips (abandons the previous open segment; a full one is completed instead)
                        |
                        v
   +--------------- open ----------------+
   |  rounds_banked 0..10                |  POST /v1/rounds {tripId}  -> Round n (n = banked + 1)
   |  one open Round at a time           |  POST /v1/rounds/:id/result -> banks Round n, n += 1
   |  expires 30 min after last activity |  (re-issue while Round n is open: abandon it, same n)
   +---+-------------+-----------------+-+
       |             |                 |
 banked = 10   POST .../abandon   expiry or a newer
 POST .../complete   (banked < 10)  segment (banked < 10)
       |             |                 |
       v             v                 v
   completed      abandoned        abandoned   (status `abandoned`; `trip_expired` vs `trip_closed` on later calls)
```

Rules:

1. **One open segment per player** (unique partial index, as Rounds have today). The one-open-Round index stays.
2. **Opening** snapshots module, rank (Active Rank, contract round 1 (4)) and Pleasure Cruise for the whole segment;
   records `localDate`, `utcOffsetMinutes`, `contentVersion`. Resets the Perfect Streak to 0 (D-3).
3. **Rounds** carry `trip_id` and `flight_number`. A Round's module/rank/Pleasure Cruise come from the segment.
   Issue when 10 are banked: 409 `trip_full`. Re-issue while the current Round is open: it is abandoned (no refund for
   a spent hint, as today) and the new Round keeps the flight number (U5). The 30 min Round expiry and 3 s floor stay.
4. **Complete** only with 10 banked Rounds (409 `trip_incomplete` otherwise); allowed after `expiresAt` once full;
   idempotent replay. Opening a new segment while a full one is still open completes the full one first (U4).
5. **Abandon** (optional for the app): banked < 10 → `abandoned`; full → 409 `trip_full`; completed → 410
   `trip_closed`; already abandoned/expired → 200 `replayed`.
6. **Expiry** is lazy: there is no sweeper. A segment past `expiresAt` with fewer than 10 banked Rounds is treated as
   abandoned by every route that touches it, and is marked so by the next write (U4).
7. **Account deletion** cascades segments with the player, like Rounds.

A perfect Trip (10 Flights finished, 0 errors, no hint paid or claimed) also pays a Trip bonus of 1,000 SP / 1,000 Miles, or 1,500 SP / 1,500 Miles with the First Class Pass, evaluated at the 10th Round's bank time (plan [perfect-trip-bonus](../plans/perfect-trip-bonus.md), T30). It is stored in `trips.bonus_status_points` / `trips.bonus_miles` with a `trip_bonus` Miles ledger row, returned as `perfectTripBonus` on completion, and not counted in `trip.miles` / `statusPoints`.

Unity mapping: `TripSession.StartAsync` → `POST /v1/trips`; `SubmitAsync` → issue + result; `CompleteAsync` →
`complete`. `StartAsync` already flushes the outbox before starting, so a pending `complete` reaches the server before
the next `POST /v1/trips` (and rule 4 covers it if it does not).

## 3. What the client reports, what the server computes

| | Client reports | Server computes |
|---|---|---|
| Open | module, `flightCount` (= 10), `localDate`, `utcOffsetMinutes`, `contentVersion` | rank and Pleasure Cruise (Active Rank), expiry, streak reset; checks `localDate` against server time + offset (±15 min) |
| Round result | `finished`, `errorCount`, `usedHint`, `timeRemainingFraction` (today) + `aircraftKey`, `answerMs`, `attempts` | award (`bankRound`), per-segment streak, paid-or-claimed hint, local played day, day streak, 7-day hint grant |
| Complete | nothing (no body) | outcome, Go Around, Red-Eye, Cards, Field Award counters and awards, Trip hint grant |

### 3.1 Perfect Streak per segment (D-3)

`bankRound(state, input, now)` stays pure; the caller passes `state.perfectStreak` = the segment's streak instead of
the lifetime one. Storage: `players.perfect_streak` keeps meaning "the live streak" but is reset to 0 when a segment
opens, completes or is abandoned (U13); `trips.best_streak` keeps the debrief's best. So `Progress.perfectStreak` and
`UgsMirrorProgress.perfectStreak` keep their names and types; only the meaning narrows (documented as
`x-planned-properties` on `Progress`). Streak Miles still pay on the streak carried into a Round (README question 4).

Not to be confused with **Ace in the Cockpit** (`five-in-a-row`): its perfect-Flight streak runs ACROSS segments over
Identifier Rounds only (Unity `AwardCounters.PerfectFlightStreak`), a separate counter.

### 3.2 Flight facts (`RoundResultWithFlightFactsRequest`)

- `aircraftKey`, module by module:
  - `identifier`: the Unity family of the question's correct answer (`identifier_questions.json` `family`, e.g. `787`).
    That is the commercial Card key (contract round 2 (4): commercial Cards keep Unity's families).
    **Gate (T2/T3 rule):** the value must be an exact key of the seeded commercial Card catalog (U9;
    `SEED_COMMERCIAL_CARD_KEYS`, checked by `cardKeyFor(module, value, catalog)`). Anything else (a typo, `a320`, a
    Military key such as `mil:...`) answers the Round result with **400 `invalid_request`** and banks nothing, so a case
    variant or an unknown family can never create a second Card. (Alternative, not chosen: bank the Round and give it no
    Card; that would hide a client bug and silently drop Card progress.) After T4 the gate still reads the code constant, not the
    clipper-cards document (see "Not done in T4"); moving it is a later slice.
  - `aircraft-identifier-military`: **proposed** — the content item id (`mil-a4`); the server reads the item's
    `answer` from `content_items` (approved or retired, A6) and derives the Card key. Reason: ADR-0008 §2/§3 asks for
    "a roster id for military", the ruling keys the Card by the answer text, and only the id lets the server check the
    value against stored content. Alternative: send the answer text (U3).
  - every other module: null.
- `answerMs` ≤ server issue-to-result time + 2,000 ms (A5); feeds Bogey Identified. A Bogey answer under 2 s still
  waits out the 3 s floor (429 `round_too_fast`, retry), so the two rules do not conflict.
- `attempts` ≥ `errorCount`, ≥ 1 when finished (A4). It is recorded; scoring keeps using `errorCount`.
- "Correct" = `finished`; "perfect" = finished, `errorCount` 0, no hint (paid or claimed) — Unity `FlightFact`.

### 3.3 Days, the day streak and the 7-day hint

A Round's **local day** = date(server time of its result + the segment's `utcOffsetMinutes`). Per player
(`player_counters`): `last_played_date`, `flights_on_last_played_date`, `day_streak`, `best_day_streak`, updated in the
Round result transaction with `HintBank.RecordFlight`'s rule: day ≤ last → count it on the last day, no streak change;
day = last + 1 → streak + 1; later → streak = 1. On every increment where `day_streak % 7 == 0` the server posts
`hint_ledger` `+1`, kind `day_streak_grant`, ref = the local date (idempotent by UNIQUE(player, kind, ref)). A Round
of an abandoned segment still counts as play (A2), as in Unity. The phone clock never enters: a rewound clock cannot
make an earlier day "new" (site-day ruling, ADR-0008 §2), and a changed offset can at most move the day forward.

### 3.4 Trip hint grant

At `complete`, `trips_completed += 1`; when `trips_completed % 4 == 0`, `hint_ledger` `+1`, kind `trip_grant`, ref =
tripId (Unity `HintBank.CompleteTrip`). Every completed segment counts, any module, Pleasure Cruise included (A1).
New kinds need the `hint_ledger_kind_check` drop/re-add migration, the `HINT_LEDGER_KINDS` list and the S5 parity
test (contract round 2 (3)).

### 3.5 Clipper Cards

Collected at `complete` only (A7: an abandoned segment collects nothing). This follows ADR-0008 §2 (`complete`
returns the newly collected Cards) and Unity's counters (`LifetimeFlightStats.RecordTrip` at Trip end), but differs
from Unity's Logbook, which collects a Card on each correct Flight as it settles (`OnlineIdentifierSession.CollectIfEarned`);
see §11. Every finished Round with a non-null `aircraftKey` upserts `player_clipper_cards(player,
card_key)`: first time = collected (returned in `clipperCards`), later = `times_identified + 1`; latches
`ever_perfect` (perfect Round) and `ever_hint_free` (finished without a hint); keeps `fastest_correct_ms`.

Card keys:
- Commercial: Unity family (`787`), `keySource: unity_family`.
- Military (contract round 2 (4)): `mil:` + the client's answer text normalised (A14: NFC, format characters
  removed, dash variants folded to `-`, whitespace runs one space, spaces around `/` removed, trimmed, lower-cased),
  `keySource: client_answer_text`. The `mil:` namespace means a Military key can never equal a commercial family key
  (A20). Eurofighter Typhoon (`mil-a4`, `mil-a8`, `mil-a26`) is one Card; T-28 (`a17`/`a23`) and AW139 (`a22`/`a27`)
  likewise. The sheet has **27 distinct correct answers** (31 rows; checked against the real xlsx 2026-10-29). The three
  C-130 answers stay three Cards until the client supplies a family mapping (J2). `Boeing F/A-18 Super Hornet` is **not**
  a client answer (it is only a wrong option in `mil-a4`; the sheet's answer is `Boeing F/A-18E/F Super Hornet`), so it
  is no Card and the "two Super Hornet Cards" case does not exist today.
- **The Military key is computed once, at the item's first import, and FROZEN on the content item** (a `card_key`
  field written by the importer, T2/T3). A later staff or client text edit of the answer (a typo fix, a changed
  dash) keeps the key, so collected Cards, `times_identified` and the tag table entry survive. The Round result and
  `complete` read the frozen key from the item, never re-derive it; only a new item (a new row) gets a new key, and two
  items whose answers normalise equal share one Card by design (Typhoon x3). Normalisation changes in later releases
  therefore cannot orphan existing Cards.

Note the three normalisations in play: this Card key (A14); Unity's tag lookup
`AircraftTagTable.Normalize` (letters and digits only); the dealer's `normalizeAnswer` (letters and digits, brief B3).
The tag document is keyed by Card key, so only one is used for awards.

### 3.6 Field Awards: all 28

Ids are the Unity code ids (contract round 1 (2)); title, criteria and threshold cell are the sheet's, verbatim; the
numeric target comes from the threshold cell plus the client's rulings in the snapshot. No award pays Miles or SP.
Scopes follow Unity `AwardCounters` (its doc comment records them as user-approved).

| # | Code id (sheet id) | Sheet title | Metric | Target | Server rule |
|---|---|---|---|---|---|
| 1 | first-flight (first-solo) | First Solo | trips-completed | 1 | completed segments, any module |
| 2 | frequent-flyer | Frequent Flyer | trips-completed | 25 | |
| 3 | century (logbook-100) | Logbook 100 | flights-completed | 100 | Rounds in completed segments |
| 4 | sharp-eyes (vfr-certified) | VFR Certified | identifier-full-trips | 1 | completed Identifier-module segments (both Identifiers), all correct |
| 5 | flawless-five (five-by-five) | Five-by-Five | identifier-full-trips | 5 | not necessarily consecutive |
| 6 | five-in-a-row (ace-in-the-cockpit) | Ace in the Cockpit | best-perfect-flight-streak | 5 | perfect Identifier Rounds in a row across completed segments; other modules neither extend nor break it |
| 7 | week-on-the-line (line-pilot) | Line Pilot | best-day-streak | 7 | §3.3 |
| 8 | regular (30-days-on-the-ramp) | 30 Days on the Ramp | best-day-streak | 30 | not hidden (sheet) |
| 9 | first-card (first-clipper-card) | First Clipper Card | cards-collected | 1 | commercial + Military Cards |
| 10 | collector (curator-of-the-skies) | Curator of the Skies | cards-collected | 25 | |
| 11 | textbook (textbook-landing) | Textbook Landing | perfect-cards | 10 | Cards with `ever_perfect` |
| 12 | high-flyer | High Flyer | miles-earned | 100,000 | Miles earned in completed segments |
| 13 | coast-to-coast | Coast to Coast | miles-earned | 10,000 | same metric (J10) |
| 14 | no-instrument-flight | No-Instrument Flight | best-hint-free-trip-streak | 5 | consecutive completed segments, any module, no hint |
| 15 | red-eye-special | Red-Eye Special | night-trips | 1 | completion local time in [22:00, 05:00) (A3) |
| 16 | fleet-admiral | Fleet Admiral | cards-collected | 50 | client ruling 2026-10-28 |
| 17 | centennial-streak | Centennial Streak | best-day-streak | 100 | |
| 18 | go-around | Go Around | go-arounds | 1 | all-correct segment right after a completed segment that was not; first ever never counts; any module (J1); "correct" = any correct Flight, hinted or second-try included (A18, J12) |
| 19 | globe-trotter | Globe Trotter | miles-earned | 24,901 | client confirmed "lifetime Miles earned" |
| 20 | quad-engine-royalty | Quad-Engine Royalty | quad-engine-cards | 2 | Cards tagged quad-engine (jets only, client ruling) |
| 21 | the-great-rivalry | The Great Rivalry | rivalry-balance | 10 | min(Boeing Cards, Airbus Cards) |
| 22 | heavy-metal | Heavy Metal | heavy-cards | 5 | Cards tagged heavy (the sheet's list) |
| 23 | regional | Regional | regional-cards | 5 | Cards tagged regional-jet |
| 24 | bogey-identified | Bogey Identified | quick-fighter-id | 1 | a Military Card tagged fighter-attack and not piston with `fastest_correct_ms` < 2,000 |
| 25 | top-gun-ace | Top Gun Ace | fighter-aces | 10 | Military Cards tagged fighter-attack with `ever_hint_free` |
| 26 | rotorhead | Rotorhead | rotary-identified | 4 | Military Cards tagged military-rotary |
| 27 | vertical-horizon | Vertical Horizon | vtol-identified | 1 | Military Cards tagged vtol |
| 28 | executive-platinum | Executive Platinum | cards-collected | 100 | |

Evaluation runs once per `complete`, inside the transaction, against the catalog version in force (recorded on the
segment). An award whose `current >= target` and that has no row yet is inserted into `player_field_awards` and
returned in `fieldAwards`. Earned awards are never removed (Unity: "an award never un-earns"; U7 for raised targets).
Tag-derived counts (20–27) are computed from the Cards and the tag document in force, so a tag correction moves them
at the next `complete` without a data migration.

**Locked, not hidden.** Every award is always on the board with `current/target`; with today's content several cannot
be reached (CLIENT_CONTENT_IMPORT: Fleet Admiral 50, Executive Platinum 100 and The Great Rivalry cannot; Regional
needs 5 regional Cards but only E175 and CRJ exist; **Rotorhead needs 4 rotary Cards but the client's 27 Military
answers hold only 2, the AW139 and the AS332 Super Puma**). **Vertical Horizon depends on J5**: the only VTOL-tagged
aircraft among the client's answers are those same two helicopters (our provisional table tags helicopters as VTOL); if
the client's grid says helicopters are not VTOL, it has no reachable aircraft until a Harrier or F-35B is delivered.
They simply stay locked; the server never invents content or lowers a target (J6). Military Cards change
reachability: Curator of the Skies (25) becomes reachable with 12 commercial Cards plus the 27 distinct Military
answers, and Quad-Engine Royalty with the C-17 (J3).

### 3.7 Go Around and the other segment counters

`player_counters` (one row per player) holds the Unity `AwardCounters` that cards cannot derive: identifier full
trips, perfect-flight streak and best, hint-free trip streak and best, night trips, go-arounds, previous trip outcome,
plus trips/flights/correct/all-correct/miles totals and the best in-segment streak (Logbook `lifetime`). All are
updated at `complete` from the segment's 10 Rounds in flight order (`WithTrip`), then the awards are evaluated. They
are a cache of what the stored segments and Rounds already say: slice T3 includes a re-derivation test that rebuilds
them from `trips` + `rounds` and compares.

## 4. Data model sketch (migrations 0009–0011)

```
trips                                   -- 0009
  id uuid PK, player_id -> players ON DELETE CASCADE
  module CHECK IN MODULE_LIST, rank CHECK IN RANK_LIST, pleasure_cruise bool
  status CHECK IN ('open','completed','abandoned')
  flight_count int CHECK = 10, rounds_banked int CHECK 0..10
  local_date date, utc_offset_minutes int CHECK -720..840, content_version text CHECK length 1..64
  opened_at, expires_at (CHECK > opened_at), closed_at NULL
  -- set at complete:
  outcome CHECK NULL OR IN ('all_correct','not_all_correct'), correct int 0..10, hint_used bool,
  best_streak int 0..10, miles int >= 0, status_points int >= 0, go_around bool, night_trip bool,
  completion_local_date date, catalog_version int
  CHECK status <> 'completed' OR (rounds_banked = 10 AND outcome IS NOT NULL)
  UNIQUE (player_id) WHERE status = 'open'; INDEX (player_id, closed_at DESC) WHERE status = 'completed'

rounds (0009, ALTER)
  + trip_id uuid NULL -> trips ON DELETE CASCADE, + flight_number int NULL CHECK 1..10
  + aircraft_key text NULL, + card_key text NULL, + answer_ms int NULL CHECK 0..1800000, + attempts int NULL CHECK >= 0
  + local_date date NULL (set when banked)
  UNIQUE (trip_id, flight_number) WHERE status = 'completed'
  CHECK (trip_id IS NULL) = (flight_number IS NULL)
  -- NULL trip_id only for pre-Trip dev rows (A11); new Rounds always have one

hint_ledger_kind_check (0009, drop/re-add): + 'trip_grant', 'day_streak_grant'

player_counters (0009)                  -- PK player_id -> players ON DELETE CASCADE, every int CHECK >= 0
  trips_completed, flights_completed, correct_flights, all_correct_trips, miles_earned bigint, best_trip_streak,
  identifier_full_trips, perfect_flight_streak, best_perfect_flight_streak, hint_free_trip_streak,
  best_hint_free_trip_streak, night_trips, go_arounds, previous_trip_outcome NULL|enum,
  last_played_date date NULL, flights_on_last_played_date, day_streak, best_day_streak, updated_at

player_clipper_cards (0010)             -- PK (player_id, card_key), player -> players ON DELETE CASCADE
  module CHECK IN ('identifier','aircraft-identifier-military'), first_collected_at, first_trip_id uuid,
  times_identified int >= 1, ever_perfect bool, ever_hint_free bool, fastest_correct_ms int NULL

player_field_awards (0010)              -- PK (player_id, award_id), player -> players ON DELETE CASCADE
  award_id CHECK IN FIELD_AWARD_IDS (28 literals; S5 parity test against src/rules/field-awards.ts)
  earned_at, trip_id uuid, catalog_version int

content_documents (0011)                -- PK (name, version); immutable rows
  name CHECK IN ('field-awards','clipper-cards','aircraft-tags'), version int >= 1, format text,
  body jsonb, sha256 text CHECK hex64, byte_size int > 0, created_at, created_by (principal), note text
  -- the manifest lists MAX(version) per name; old versions stay fetchable
```

Every table above that holds player state is written only inside `PlayerBalance.update`'s transaction, through `p.tx`
(the balance guard already allows callers' own tables there). `drizzle-kit generate` per slice; applied migrations are
immutable; enum literals get TS lists and the S5 parity test.

## 5. PlayerBalance: every award through `update`

| Write | `Step` | Version bump | Mirror |
|---|---|---|---|
| Open segment | abandon/complete the previous one (own tables) + `perfectStreak: 0` | only if the streak was not 0 (invariant 3) | enqueued when it bumps |
| Round in segment, result | as today + `day_streak_grant` posting when due | always (completed Round, D-1) | paced (C3) |
| Complete | `trip_grant` posting when due, `perfectStreak: 0`, cards/counters/awards in own tables, `republish: true`, `mirrorNow: true` | when a hint or the streak changes (U2) | **due now**: the "write at Trip end" hook S7 built (`Step.mirrorNow`) |
| Abandon | `perfectStreak: 0` | if it changes | paced |

Lock order: player (PlayerBalance) → trip → round → counters/cards. No network call inside `fn`. A `complete` of a
segment the caller does not own maps `no_player`/missing to 404 `trip_not_found`, as Round routes do.

## 6. Logbook derivation (`GET /v1/me/logbook`)

One read transaction, no lock, no writes: `recentTrips` = the 20 newest completed `trips` (index above); `daily` and
`lifetime` and `counters` from `player_counters`; `clipperCards` from `player_clipper_cards`; `fieldAwards` = the
catalog in force × (`player_field_awards` ∪ current metric values). `version` = `players.logbook_version` (**overridden at T5 by the user ruling of 2026-10-29: the Logbook has its own counter and
ETag, see "T5 as built"; `players.version` keeps its U2 meaning**). The app still owns the presentation flags ("announced", "unseen"; ADR-0008 §1).

`current` is the metric value capped at the target in force, reported as is. A stored award never un-earns (U7), so after
a staff edit raises a target an award can read `earned: true` with `current < target` (25 / 50 and earned). The
Logbook and the app show it as earned and must not derive "earned" from `current >= target`. Targets are integers >= 1;
the evaluator clamps a bad catalog value (`effectiveTarget`), and the T4 publish check rejects one.

## 7. Manifest, versions and caching

- `content_documents` rows are immutable; publishing a change inserts `version + 1` for that name.
- Manifest `version` = a short hash over the sorted `(name, version, sha256)` list plus the module entries, so it is
  stable across instances and restarts without a counter. `ETag` = `"<version>"`; `If-None-Match` → 304;
  `Cache-Control: no-cache`. Documents: `ETag` = `"<sha256>"`, `Cache-Control: private, max-age=31536000, immutable`.
  These are the planned exceptions to the global `/v1` `no-store`.
- Unity compatibility: `ManifestWire` / `ModuleWire` fields keep names and types (`version`, `generatedAtUtc`,
  `modules[] {id, enabled, contentVersion, assetBundleUrl}`). Changes: `documents[]` is new (ignored by today's
  `HttpContentManifestService`, which Unity extends to fetch changed documents and fall back to the bundled
  snapshot); `enabled` is always true (Remote Config is the kill switch, contract round 1 (3)); `contentVersion` and
  `assetBundleUrl` are null until releases (5.2+); no `minClientVersion` (Unity hard-codes 1; the 426 gate is the
  server's tool).
- Seed (slice T4), never hand-typed: `field-awards` v1 from the sheet snapshot with the Unity code ids and the targets in
  §3.6; `clipper-cards` v1 from `content_items` (Military, keyed per §3.5) plus the commercial families (U9);
  `aircraft-tags` v1 with per-entry `source` (U8). **Decided 2026-11-02: not a migration-time import but an idempotent seed at
  start and after each import (see "T4 as built")**, because `clipper-cards` depends on rows that may be imported after migrating.
- Bytes (T4): the served bytes are the canonical JSON of the stored `body` (UTF-8, keys sorted at every depth, no whitespace,
  integers only), not stored bytes; see "T4 as built".
- Auth: the manifest and documents require a token like every non-health route (U11).

## 8. Admin edits (C12) → manifest versions

Built in slice T6 (see "T6 as built"): staff routes read the draft catalog, edit an award's `title`, `criteria`, `target` or `hidden`
(never its id or metric), edit Card names and tags, then **publish**, which writes a new `content_documents` version and one
`admin_audit` row (`action = 'content_publish'`, a new CHECK value). The next manifest read shows the new version; Unity pulls it. A
re-import of a later Field Awards sheet goes through the same plan, confirm, apply path as 5.0 imports (rows matched
by sheet row and title, never guessed): **not built, a follow-up.** Remote Config gets at most a pointer (the manifest version) and the kill
switches (contract round 1 (3)): not built either. Military content edits (5.0) change `clipper-cards` only through a publish.

## 9. UGS copy impact

Proposal (U1): **no change for Field Awards**; the copy gets no award data (balances, rank, streak, `version`, `uid`; it is `schemaVersion` 3 since 2026-11-02, when `evaluatedAt` became required, and adding awards would need a version 4). Field Award
and Card progress stay server-only and reach the app through the Logbook and `complete`. Reasons: the copy is a
first-paint fallback for balances (C3) and a 5 MB-limited, write-budgeted value; the Logbook is not on the first
paint; adding awards would force a new `schemaVersion` and a `version` bump on every award. What does change: the copy's
`perfectStreak` follows §3.1, and `complete` asks for a copy write now (`mirrorNow`). If the user wants awards in the
copy: add `fieldAwardsEarned: FieldAwardId[]` in a later `schemaVersion` (4) and bump `version` at every earning `complete`
(PlayerBalance needs a "touch" bump without a balance change, a change to invariant 3).

## 10. Deferred: server answer checks (with B1–B5 and releases)

Trips v1 records client-reported facts (contract round 2 (2)). When the dealer (brief B3/B4) and releases land,
`POST /v1/trips` returns the dealt deck (seed = tripId, policy per module, pool = the release), the result reports
the chosen option instead of `finished`/`aircraftKey`, and the server derives correctness, the Card key and the
errors itself; `contentVersion` is then checked against the release (unknown → a new 409/422 code). The v1 fields stay
accepted and become derived, so the change is additive. Until then the trust gap ADR-0008 §3 records stays open.

## 11. Contradictions with Unity ADR-0008 and the briefs

1. **Progress hydration.** ADR-0008 §2: `GET /v1/me/progress` grows `fieldAwards[]`, `clipperCards[]`, `counters`.
   Contract round 2 puts them in `GET /v1/me/logbook`; Progress gets nothing new (U2).
2. **Military Card key.** ADR-0008 §3: "Military keys are the website roster ids". Contract round 2: normalised answer
   text. This design uses the ruling for the key and proposes the item id on the wire (U3).
3. **Remote Config.** ADR-0008 §3 "push into UGS: thresholds, flags, `minContentVersion`". Contract round 1 (3):
   Remote Config is kill switch / pointer only; thresholds travel in the catalog document.
4. **`POST /v1/rounds` "gains a tripId".** Here the body becomes `{ tripId }`; module/rank come from the segment.
5. **Military Cards in Unity.** `Achievements.cs` (`PerfectCards` "Military gives no cards") and CLIENT_CONTENT_IMPORT
   ("No Clipper Cards") predate contract round 2 (4); Unity's evaluator must count Military Cards in cards-collected,
   perfect-cards and the tag counts, and drop `MilitaryPerfect` (it would double count).
6. **Clocks.** Unity judges Red-Eye and days on the phone clock; the server uses its clock plus the reported offset
   (ADR-0008 §2's own site-day ruling, made concrete).
7. **Dealing rank.** Unity's mock deals at Certified Rank; contract round 1 (4) deals at Active Rank (Unity changes).
8. **Rotorhead/Vertical Horizon wording.** The sheet says "Collect Clipper Cards for military helicopters" (Rotorhead);
   Unity's text says "Identify". With Military Cards both readings count the same aircraft.
9. **Normalisations** (§3.5): ruling key vs Unity tag key vs dealer dedupe key differ; harmless for today's content,
   but the dealer brief's `normalizeAnswer` and this Card key should be reconciled when the dealer lands.
10. **When a Card is collected.** Unity collects a Card per correct Flight as it settles
    (`OnlineIdentifierSession.CollectIfEarned`), so a quit Trip keeps its Cards; this design collects at `complete`
    (A7, U6). If the user prefers Unity's behaviour, the upsert moves into the Round result and `complete` reports the
    segment's new Cards from `first_trip_id`.
11. **backend.md brief** open question "Does recording Field Award progress bump `players.version` and appear in the
    copy?" stays open as U1/U2.

## 12. Open questions

### User decides

**Resolved 2026-10-29 (user): every U item below takes the recommended answer.** U1 copy stays `schemaVersion` 2
without Field Awards. U2 no bump. U3 content item id. U4 30 min after last activity; a full segment is completed.
U5 yes. U6 yes, as written. U7 as written. U8 seed Unity's table marked `provisional`; tag awards count it until
the client's grid (J5). U9 yes. U10 show the client's text verbatim; staff edits come with T6 and are recorded.
U11 sign-in required. U12 reject with 422 `local_date_mismatch` beyond ±15 min. U13 confirmed. U14 **add** a
required `Idempotency-Key` to `POST /v1/trips` (same key replays the segment it opened). The original questions
stay below for the record.

- **U1** UGS copy: keep `schemaVersion` 2 without Field Awards (recommended), or add earned ids in v3?
- **U2** Does earning a Field Award bump `players.version` (needs a PlayerBalance "touch")? Recommended: no, while
  awards are not in Progress or the copy.
- **U3** Military `aircraftKey` on the wire: content item id (recommended) or the answer text?
- **U4** Segment expiry: 30 min after the last activity (proposed), and a full segment is completed, not abandoned,
  when superseded or expired.
- **U5** Re-issuing a Round in a segment keeps its flight number; an abandoned Round never counts.
- **U6** An abandoned segment keeps its Rounds' Miles/SP and counts for the day streak, but gets no Cards, counters,
  awards or Trip hint. Confirm (Unity's Logbook keeps Cards from a quit Trip, §11 item 10).
- **U7** Admin threshold edits: earned awards stay earned when a target rises; a lowered target is awarded at the
  next `complete` (not on read).
- **U8** Aircraft tags: Unity's table is authored by us (pending the client's attribute grid). Seed it marked
  `provisional` and let the tag awards (20–27) count it, or keep provisional-tag awards locked until the grid arrives?
  (The quad-engine jets list and the heavy list are client rulings either way.)
- **U9** Seed the commercial Card catalog once from Unity's families/Card ids until the Identifier importer (D-2)?
- **U10** Sheet typos (`fligfhts`, `airfract`, the stray bullet and unclosed bracket in Heavy Metal): show verbatim,
  or allow recorded staff edits (T6)?
- **U11** Manifest and documents: authenticated (as written) or public, so the app can pull before sign-in?
- **U12** `localDate` check: 422 `local_date_mismatch` beyond ±15 min (as written), or accept and only record?
- **U13** `Progress.perfectStreak` / copy `perfectStreak` become the open segment's streak (0 when none). Confirm.
- **U14** `POST /v1/trips` without an `Idempotency-Key` (as written: a retry only abandons an empty segment). Add one?

### Client (Josh) decides

- **J1** Go Around scope: one counter over every Arcade game (our reading, ADR-0008 "waiting on Josh"), or per game?
- **J2** Military Card families: do the three C-130 answers (`Lockheed C-130 Hercules`, `Lockheed Martin C-130J Super
  Hercules`, `Lockheed Martin HC-130J Combat King II`) share one Card? (The F/A-18 spellings are no longer a question:
  only `Boeing F/A-18E/F Super Hornet` is a correct answer; `Boeing F/A-18 Super Hornet` is a wrong option.)
- **J3** Do Military Cards count for Curator/Fleet Admiral/Executive Platinum, Quad-Engine Royalty (C-17), Heavy
  Metal and The Great Rivalry (Boeing military types)?
- **J4** Beriev A-50 four-engine? A380 a heavy? (CLIENT_CONTENT_IMPORT)
- **J5** The aircraft attribute grid (replaces the provisional tags; e.g. do helicopters count as VTOL for Vertical
  Horizon, as our table says?).
- **J6** Unreachable targets with today's content (Fleet Admiral, Executive Platinum, The Great Rivalry, Regional):
  more Card content or lower targets?
- **J7** Quad-Engine Royalty criteria lists the A400M, the ruling excludes it: fix the text?
- **J8** Military dealer rule (C13): higher ranks, the 6-Flight cap, rows without a photo (affects the deferred dealer).
- **J9** Does Plane of the Day count as play for day streaks (Unity says it keeps the streak alive; the backend has no
  Plane of the Day)?
- **J10** Coast to Coast / Globe Trotter: Miles earned in completed Trips only (as High Flyer says), or every banked
  Round?
- **J11** Study (untimed) mode: does it report to the backend, and can it ever earn Bogey Identified (Unity: never)?
- **J12** Go Around says "a full green trip (10 green flights)": does "green" mean a perfect light (first pick, no hint),
  or any correct Flight? (Unity paints only a perfect Flight green and a hinted or second-try Flight yellow, but counts
  any correct Flight toward a green Trip; we follow the counting, A18.)

### ASSUMPTION tests (until ruled)

A1 every completed segment counts for the Trip hint, any module, Pleasure Cruise included · A2 a Round of an abandoned
segment counts for the day streak · A3 Red-Eye local time = server time of the 10th banked Round + the offset given at
open · A4 `attempts` ≥ `errorCount` (≥ 1 when finished) is the only consistency rule · A5 `answerMs` ≤ server elapsed
+ 2 s · A6 retired Military item ids are accepted · A7 Cards only at `complete` · A8 a segment's rank is fixed at open
even if Active Rank changes · A9 a re-issued Round keeps the flight number and the streak · A10 `identifier-full-trips`
and the Ace streak count both Identifier modules · A11 pre-Trip Rounds (`trip_id` NULL, local dev data) count toward
nothing · A12 Military tag awards count only Military Cards, the other tag awards count every Card · A13 Go Around: any
module on both sides of the pair (J1); the previous outcome is that of the player's previous COMPLETED segment, so an
abandoned segment neither sets nor clears it; the first completed segment never counts · A14 Card key normalisation (T1): Unicode NFC; remove every Unicode format character (category Cf: zero-width space,
soft hyphen, BOM, joiners, bidi marks); fold the dash variants U+2010-U+2015, U+2212, U+FE58, U+FE63, U+FF0D to `-`;
every run of Unicode whitespace (JS `\s` plus U+0085) becomes one space; spaces around `/` are removed; trim; simple
`toLowerCase`; NFC again. Other punctuation is kept and there is no full case folding (`ß` stays `ß`). The Military key
is this text behind the `mil:` prefix, computed once at first import and frozen on the content item (section 3.5), so
later edits and later changes to these steps never move an existing Card · A15 completing an empty segment is a caller
bug and throws (Unity's `WithTrip` ignores it) · A16 a Military Card counts once in perfect-cards through its own
`everPerfect`; Unity's separate `MilitaryPerfect` set is dropped · A17 the evaluator relies on one Card row per key (the
table's primary key) and on `fastestCorrectMs` being the fastest correct answer of any hint state (Unity Bogey takes the
minimum over correct Flights) · A18 Go Around "green": the client wrote "a full green trip (10 green fligfhts)"; Unity
paints only a perfect Flight green (first pick, no hint) and a hinted or second-try Flight yellow, but its
`AwardCounters` counts any correct Flight toward a green Trip. We keep the counting rule: a Trip is green when all ten
Flights are correct, hints and second tries included, so 10 hinted-but-correct Flights after a non-full Trip earn Go
Around (client question J12; only `tripOutcome` changes if the client says "perfect") · A19 Red-Eye is 22:00 inclusive to
05:00 exclusive on the segment's local clock (the sheet says "between 10:00 PM and 5:00 AM"; the boundary is Unity's
reading) · A20 Military Card keys carry a `mil:` prefix so they can never collide with a commercial family key; the tag
table is keyed the same way. Also tested as ASSUMPTION (J-items): J10 the Miles awards count Miles earned in COMPLETED
segments only (Globe Trotter's "lifetime Miles earned" could include abandoned-segment Rounds); A10 both Identifiers share
the Ace streak and the full-Trip count; A2 and A13-"completed only" have placeholder unit tests that the T2/T3 e2e tests
replace. A13-A20 are named `ASSUMPTION` tests in `test/trips.test.ts` and `test/field-awards.test.ts`. T3 adds A21-A24 (e2e, `test/trips.e2e.test.ts`): A21 a PARTIAL open segment past its expiry answers `complete` with 410 `trip_expired` (and is marked abandoned), not 409 `trip_incomplete` · A22 the summary's `localDate` is the LOCAL DAY OF COMPLETION (server time of the 10th banked Round + the segment's offset), not the opening day (the two differ across midnight) · A23 `clipperCards` are listed by Card key (code point order) and `fieldAwards` in catalog (sheet) order, on the first answer and on every replay · A24 the Trip hint of a segment completed implicitly by `POST /v1/trips` is paid at that open and is in the open response's `progress.hints`. The expected-value notes of A13 (abandoned segment between the pair), A18 (hinted-but-correct Trips are green) and A2 now also have HTTP tests.

**Known limitation (A3, DST).** A segment reports one `utcOffsetMinutes` at open and the server applies it to every
Round and to the completion time. A segment that spans a daylight-saving change, or a player who travels across zones
mid-segment, is judged on the opening offset: Red-Eye and the local day can be an hour or more off for that segment.
The offset is fixed per segment on purpose (one clock per Trip); the next segment reports a fresh offset.

## 13. Implementation slices

| # | Slice | Size | Contents | Gate |
|---|---|---|---|---|
| T1 | Pure rules | S | `src/rules/trips.ts` (day-streak step, `withTrip` counters, outcome, Go Around, night window, hint cadence), `src/rules/field-awards.ts` (28 ids, metric evaluation, Card key normalisation); test names aligned with Unity EditMode tests (`FieldAwardsTests`, `AchievementBoardTests`, `HintBankTests`, `DailyFlightLogTests`, `LifetimeFlightStatsTests`, `LogbookCollectionTests`); ASSUMPTION tests | `npm test`. **Built 2026-10-29** (see "T1 as built" below) |
| T2 | Segments and Rounds | M | **Built 2026-10-29** (see "T2 as built" below). migration 0009 (incl. the open request's `Idempotency-Key`, unique per player, U14); `src/trips/` module; `POST /v1/trips`, `abandon`; Rounds require `tripId`; Flight facts; D-3 in `bankRound`'s caller; day streak + `day_streak_grant`; drop `x-planned` from those ops and the planned Round changes; schema parity lists | e2e: open/abandon/supersede/expiry, replay, concurrency (two opens, issue vs abandon), openapi parity |
| T3 | Complete | M | **Built 2026-10-29** (see "T3 as built" below). migration 0010; Cards, counters, 28 awards, `trip_grant`, `mirrorNow`; catalog from a code constant until T4; re-derivation test | e2e: replay returns the same lists, nothing paid twice, concurrent completes, Go Around sequence, 4th-Trip grant |
| T4 | Content documents and manifest | M | **Built 2026-11-02** (see "T4 as built" below). migration 0011; seed field-awards/clipper-cards/aircraft-tags v1; `GET /v1/content/manifest`, `GET /v1/content/documents/{name}/{version}`; ETag/304; T3 reads the catalog from documents | e2e: Unity-compatible manifest, 304, immutable bytes = sha256 |
| T5 | Logbook | S | **Built 2026-11-02** (see "T5 as built" below). migration 0012 (`players.logbook_version`); `GET /v1/me/logbook` | e2e against a seeded history; schema parity |
| T6 | Admin edit and publish (C12) | M | **Built 2026-11-02** (see "T6 as built" below). staff routes, version checks, publish, audit; after U7/U10 | e2e: an edit reaches the manifest; Unity pulls it (cross-repo gate in ADR-0008 S2). **Also:** a `clipper-cards` v1 sealed from a small or trial Military set stays incomplete until a publish (T6 must make re-publishing it easy); consumers of Cards need a fallback for a Card key not in the document; clients verify `sha256` against the manifest |

Order (user, 2026-10-29): interleaved with the dealer slices from the brief, one at a time: T2 → B1 → B2 → T3 → B3 →
B4 → B5 → T4 → T5 → T6, then server answer checks and dealing with releases (§10). Each slice: focused commit,
independent review for T2–T4 and T6, verification recorded in `docs/TASKS.md`.

### T6 as built (2026-11-02)

Migration `0013_content_drafts_and_publish` (generated; 0000-0012 untouched; a second `db:generate` reports no changes): table
`content_drafts`, and `admin_audit_action_check` now allows `content_publish` (`ADMIN_AUDIT_ACTIONS`, the `schema.ts` literal and the S5
parity lists, unit and live, agree). Five staff routes under `/v1/admin/content/documents` (`src/content/documents/`: pure
`drafts.ts`, `draft-store.ts`, `content-admin.service.ts`, `content-admin.controller.ts`): list, `GET` and `PATCH .../{name}/draft`,
`POST .../draft/discard`, `POST .../publish`. Same class guards as `ContentController` (`@StaffOnly`, `@SkipClientVersion`; the website also
sends `X-Client: web`); the actor is the verified token's principal and no body field can name one. API 0.11.0; new error codes
`version_conflict` (409), `nothing_to_publish` (409), `content_invalid` (422).

**The draft is an overlay, not a copy.** One mutable row per document name, created by the first edit: `edits` is
`{ awards: { id: { title?, criteria?, target?, hidden? } } }` for `field-awards`, `{ names: { cardKey: name } }` for `clipper-cards`,
`{ tags: { cardKey: [tag] } }` for `aircraft-tags`, and `version` is the draft revision (no row = 0). The document a publish would write is the
version in force with the overlay applied (the preview, shown by `GET .../draft` as `body`). So a draft cannot go stale against a newer
version (it applies on top of whatever is in force), published rows are never touched, and "what changed" is a plain comparison of the preview
with the document in force (`changed`, `changes`). The stored overlay is parsed again on every read: a hand-edited row that no longer
validates is 422 `content_invalid` (never published) and `discard` is the way out.

**Concurrency.** Every edit, discard and publish of one name first takes `pg_advisory_xact_lock(hashtextextended('content-draft:<name>'))`
(blocking, bounded by the pool's `lock_timeout`, which maps to a retryable 503), then compares the request's `draftVersion` with the row's: a
mismatch is 409 `version_conflict` and nothing is written, so an edit never overwrites another editor's (repo rule) and a publish racing an edit
either includes it or refuses it, never drops it. A publish reads the next version (`max(version) + 1` of the name, under the lock), inserts it
through the insert-only writer in `document-store.ts` (`ON CONFLICT DO NOTHING`; a lost insert is 409 too), writes one audit row and resets the
draft (`edits = {}`, revision + 1), all in one transaction. A retry of a publish that succeeded carries the old `draftVersion` and is 409, never a
second row. The advisory lock (not a row lock) also covers the case where no draft row exists yet.

**Publish check** (before any insert): the preview is validated with the T4 validator (`validateDocument`: 28 ids exactly once, each award's metric
its own, integer targets 1..1e9, the body `version` equal to the row's, unique Card keys, tag lists); a failure is 422 `content_invalid`. The edit
request schemas are stricter still (strict objects, so `id`, `metric`, sheet text and rulings are 400; titles 1-200, criteria 1-2000, Card names
1-500, trimmed; no U+0000 or unpaired surrogate; at most 28 awards (each id once) / 25 Card names / 25 tag entries per request; the global 16 KB body limit can answer 413 before any of these checks). An unchanged
document is 409 `nothing_to_publish` (the defined refusal, so a double click or a retry can never mint an identical version).

**Review fixes (wave review of T5 and T6, 2026-11-02).** (a) **Client tags.** Dropping a tag whose source is `client_sheet` or `client_ruling` is
refused (422 `content_invalid`) unless that entry carries `acknowledgeClientTagRemoval: true`; the acknowledgement is stored in the overlay
(`ackClientTagRemoval`), belongs to one edit of one Card (a later edit of it without the flag clears it and asks again), is checked again at publish
(a hand-edited draft cannot skip it), and the `tags` change carries `removedClientTags` and `acknowledgedRemoval`, so it is in the audit row.
(b) **Editors.** The overlay keeps `history: [{ principal, action: edit|discard, at, draftVersion }]` (newest 1000), so no schema change: it survives a
discard (even of a draft that no longer validates, whose history is salvaged), and a publish copies `editors` (distinct principals) and `history` into the
audit `detail`, then clears it; `content_drafts.updated_by` stays "last writer". (c) **Card removal.** A `clipper-cards` publish whose changes include
`card-removed` needs `acknowledgeCardRemoval: true` in the body, else 422 `content_invalid` with the Card keys (chosen over 409 because the request is
well-formed and the state is unchanged, it is the document that needs confirming; the same code as the tag acknowledgement). The audit row records
`acknowledgedCardRemoval`. Players' stored Cards are never touched: the Logbook lists Cards from stored rows. (d) A publish also takes the seed's
advisory lock (after the draft lock), because a publish racing the seed of version 1 could otherwise read "nothing in force" and then "next version 2" and
write a duplicate of v1 (found by the new race test); `seedContentDocuments` reports a name seeded only when its insert happened. (e) `list` and `GET draft`
read in one REPEATABLE READ, READ ONLY transaction. (f) `ifNoneMatchHits` lives in `src/common/http-cache.ts`; the Logbook sends `Vary: Authorization`.

**Audit.** One `content_publish` row per publish: `actor` = the staff principal, `target` = the document name, `detail` = `{ name, version,
previousVersion, sha256, byteSize, draftVersion, editors, history, acknowledgedCardRemoval?, note?, changeCount, changes }` with the first 200 changes (`{ kind, key, field?, from?, to? }`).
`content_documents.created_by` is the same principal and `note` the staff note. This is the "recorded staff edit" of U10: a sheet typo is fixed by
a title or criteria edit and both the old and the new text are in the audit row.

**clipper-cards and the T4 caveat.** A publish of `clipper-cards` always rebuilds the Cards from the approved Military items as they are then (the
commercial families plus one Card per Card key, the T4 seal limits applied), so a v1 sealed from a small or trial set catches up with one publish, and
`GET .../draft` already shows the difference (`card-added`, `card-removed`, `card-items`). Names: the draft's, else the published Card's, else the
content's, so a staff-edited name survives later republishes and an import that changes an answer's text does not silently rename a Card. A Card of a
retired item drops out (consistent with the seed: approved items only). With no `clipper-cards` row and no approved Military item, publish is 409
`nothing_to_publish`; with items but no row it writes version 1. The consumers' rules from T4 stand: a Card key may be missing from the document
a client holds (fall back), and clients verify `sha256` against the manifest.

**Effects, each pinned by a test.** An edit changes nothing a player can read (manifest, document 2, `catalogInForce`, Logbook body and ETag, player
rows). A publish changes the manifest `version` and the document entry, `catalogInForce().version`, the Logbook ETag and `catalogVersion`, writes no
player row, and later completions record `catalog_version` = the new version. A raised target keeps an earned award earned (U7: `earned` is the
stored fact; `current < target` is possible), the old completion replays unchanged (the replay reads the stored rows) and still records version 1.
The process-local memo is keyed by (name, version, sha256) and the "in force" query reads the highest row every time, so another process that
memoised version 1 sees version 2 at once and a restarted process agrees; a second app instance serves the same manifest.

Choices not settled by the spec (none is a user ruling): (1) the draft is an overlay in `content_drafts`, one row per name, revision-checked (not a
copy, not per-field versions: two editors working on different awards of one document still conflict on the revision, and the loser rereads);
(2) the version check is `draftVersion` in the body, not `If-Match`; (3) a new error code each for a stale draft, an unchanged draft and an invalid
document, rather than reusing `plan_changed` or `import_invalid`; the conflict message names the current revision, there is no extra response field;
(4) tag edits replace a Card's whole tag list; a tag already on the entry keeps its `source`, a staff-added tag is `provisional` (ASSUMPTION: it is
neither the client's sheet nor a ruling), and a Card with no entry may be given one (manufacturer null) if it is a Card of the catalog; (5)
`thresholdCell` (the sheet's verbatim cell) is not editable, so after a `target` edit it can disagree with `target`; the audit row carries both
values; (6) `clipper-cards` membership is derived from the content at publish time and is not edited, only names are; (7) a publish keeps the draft
row and raises its revision (revisions never repeat, so a stale tab can never match a newer draft); (8) discard with no draft writes nothing; (9) a
publish returns `manifestVersion` read after the commit (informational: another publish may already have moved it); (10) a stored draft that no
longer validates blocks reading, editing and publishing it (422) until discarded; (11) audit `createdAt` is the process clock like `content_import`,
while the document's `created_at` is the database clock; (12) a view or audit row lists at most 200 changes, `changeCount` is the true number.

Not done (follow-ups): Remote Config pointer and kill switches; re-importing a later Field Awards sheet through plan, confirm and apply; an
`If-Match` form; moving the commercial `aircraftKey` gate (section 3.2) from `SEED_COMMERCIAL_CARD_KEYS` to the `clipper-cards` document; website
admin screens and the Unity pull (messages in `docs/TASKS.md`).

### T5 as built (2026-11-02)

Migration `0012_logbook_version` (generated; 0000-0011 untouched; a second `db:generate` reports no changes): `players.logbook_version
integer NOT NULL DEFAULT 1` with `CHECK (logbook_version >= 1)`. One route, `GET /v1/me/logbook` (`src/logbook/`: pure builders
`logbook.ts`, read-only `logbook.service.ts`, `logbook.controller.ts`). API 0.10.0; `x-planned` is gone from the contract (no operation is
planned any more). No change to Progress, the UGS copy (U1) or any other route.

**The counter lives on `players`, written by `PlayerBalance.update`.** The player row is already locked there, so the bump is atomic with
the write that causes it and needs no new lock order. `Step` gains `logbook?: true`: the bump is `logbook_version + 1` inside the one
UPDATE of the call (invariant 2 holds), or a lone UPDATE of that column when the step has no `change` and no `profile`. A lone bump touches
neither `version` nor `updated_at` and enqueues nothing (nothing in Progress or the UGS copy moved), which is exactly the user ruling: a
completion that pays no hint and resets no streak raises `logbook_version` and not `version`. The balance guard already forbids any direct
write to `players` outside `src/balance` (drizzle and raw SQL); a seeded test records that a `logbookVersion` bump is flagged, so no new guard
rule or table was needed.

**Which writes bump it (it rises iff the response changes), each pinned by a test:**

| Write | Bumps | Why |
|---|---|---|
| a Round banked (`completeRound`, first time) | yes | `daily` (flightsOnLastPlayedDate, day streak) is in the response; it moves on every banked Round whatever it pays |
| a segment completed through `POST /v1/trips/:id/complete` (first time) | yes | recent Trips, lifetime, counters, Cards, awards |
| the lazy completion inside `POST /v1/trips` | yes | same data; the open call carries `logbook` only on the completing path |
| replay of `complete` or of a Round result, concurrent completes | no | write nothing; a burst of 6 bumps once |
| abandon (explicit, superseded by an open, or lazy on expiry) | no | ASSUMPTION: an abandoned segment is not in `recentTrips`, and the Rounds it banked were counted when banked. This reads "Trips ... change" in the ruling as "what the Logbook returns" |
| open, issue a Round, spend a hint, refused result, shop, Active Rank, `PUT /v1/me`, UGS link, reads | no | nothing the Logbook shows moves (Active Rank, hints and links change Progress, not the Logbook) |
| catalog publish (field-awards or aircraft-tags version) | no counter; **the ETag changes** | see below |
| account deletion | row gone | a recreated account has a new `created_at` in its tag |

**The ETag** is `"lb-" + 32 hex`, SHA-256 over `[LOGBOOK_FORMAT, player id, created_at (ms), logbook_version, field-awards version in force,
aircraft-tags version in force]`. The body is a pure function of the player's stored rows plus those two documents, so the tag names exactly
that: the counter covers every player write, the two versions cover a publish (which changes `fieldAwards` text, targets and the tag-derived
`current` values with no player write), the player id and `created_at` stop another player or a deleted-and-recreated account (counter
restarted at 1) ever sharing a tag, and `LOGBOOK_FORMAT` retires every tag when the derivation changes in code. The versions are the ones
`catalogInForce` applies (highest VALID document), so an invalid newest row changes nothing. The `clipper-cards` document is not read, so
it is not in the tag.

**Time-derived fields: there are none.** `daily` is stored data (the app decides what "today" is), `recentTrips` lists completed segments
only (an open or expiring one never appears), and nothing is stamped with the request time or `evaluatedAt`. Tests: the same state gives the
same bytes and tag a second apart, and an open segment running out (expiry is time passing, not a stored change) moves neither. Any field that
did depend on the clock would have to enter the hash.

**The read** is one `REPEATABLE READ, READ ONLY` transaction (`DatabaseService.withTransaction` takes an optional transaction config): the
player row, `catalogInForce`, counters, the 20 newest completed segments, the Cards and the earned rows are one snapshot, so a completion
committing in between is seen whole or not at all and the tag always belongs to its body. No `FOR UPDATE`, no `PlayerBalance`, no write
(a source scan pins that, and a held player lock does not block a read). The tag is decided first from two small reads, so a matching
`If-None-Match` is a 304 without reading the history. Order of answers: 426 / 401 / 429 as every route (guards), then 404
`player_not_found`, then 503 `service_unavailable` (`catalogInForce` finds no valid document; returned out of the transaction, not thrown, so
the pooled connection is kept), then 304 or 200. An `If-None-Match` never turns a 404 or 503 into a 304.

**Field Awards.** `current` and `target` come from `evaluateFieldAwards` (metric capped at the effective target); **`earned` and `earnedAt`
come only from `player_field_awards`**. So a raised target reads `earned: true` with `current < target`; a lowered one reads `earned: false`
with `current = target` until the next completion stores it (ASSUMPTION test: it is the only reading that does not invent a fact the
completion has not recorded). `fieldAwards.earned` counts stored rows, `total` is the catalog length (28), `catalogVersion` the field-awards
version in force now (not the one an award was earned under).

**Cards.** Listed from `player_clipper_cards` alone, oldest first (`first_collected_at`, then key): `key`, `module`, `firstCollectedAt`,
`timesIdentified`, `everPerfect` (the contract's fields). The route never joins `clipper-cards`, so a key no document names (a retired
Military item, a family added later, a v1 sealed from a small set) still appears; names and art are the app's join against the document it
pulled. There is therefore no fallback label to invent.

**Size bound.** 20 Trip rows, exactly 28 awards, a fixed set of counters, and one record (about 150 bytes) per distinct Card held. Cards are
the only list that grows, and only with content: a key exists only for a commercial family the key gate admits (23) or a Military answer, and the
`clipper-cards` document caps the set at 5,000, so under 1 MB at the cap and about 8 KB today (23 + 27 answers). No row cap is applied: a
silent truncation would be worse than a list bounded by content.

**Caching.** `Cache-Control: private, no-cache` on 200 and 304 (store, always revalidate; `private` because the body is per player, unlike
the manifest's plain `no-cache`); errors stay `no-store`. `If-None-Match` handling is the manifest's `ifNoneMatchHits` (exact, weak, list, `*`).
The 429 limiter counts a 304 like any request.

Choices not settled by the spec (none is a user ruling): (1) the counter is a `players` column, not a table; (2) abandon does not bump (above);
(3) `private, no-cache`, not the manifest's `no-cache`; (4) the ETag folds in the player id and `created_at`, not only counters and versions;
(5) `earned` is the stored fact, so a lowered target reads unearned until the next completion; (6) the aircraft-tags version is in the tag
although the segment does not record it; (7) `recentTrips[].localDate` is the completion day (A22), as in the completion summary; (8) Cards carry
only the contract's five fields and no display name; (9) no row cap on Cards; (10) a lone bump leaves `updated_at` alone; (11) `Logbook.version`
starts at 1 and is not comparable to `Progress.version` (documented in openapi). Not done (by design): the publish route and its re-sealing of
`clipper-cards` (T6), and any move of the commercial key gate to the document.

### T4 as built (2026-11-02)

Migration `0011_content_documents` (generated; 0000-0010 untouched; a second `db:generate` reports no changes). Table
`content_documents` as section 4, plus: `format = name || '.v1'`, `body @> '{}'` (an object), `created_at` default `now()` (the
database clock), `created_by` 1-256 chars, `note` at most 500. `name` has a TS list (`CONTENT_DOCUMENT_NAMES`, `src/db/enums.ts`)
and is in the S5 parity tests, unit and live. **Immutability** is three things: a BEFORE UPDATE OR DELETE row trigger appended by
hand to the generated SQL (drizzle-kit does not model triggers; the snapshot is unaffected and the second `db:generate` is clean),
the single writer `src/content/documents/document-store.ts` (insert-only; `test/content-documents.test.ts` scans `src/` for any other
write, with seeded violations), and no update path anywhere. Not covered: TRUNCATE, and a superuser disabling the trigger.

**Canonical bytes.** `jsonb` keeps neither key order nor whitespace, so bytes are not stored. They are `canonicalBytes(body)`
(`canonical.ts`): UTF-8, no BOM, no whitespace, no trailing newline, object keys sorted by UTF-16 code unit at every depth, array
order kept, numbers are safe integers only, strings escaped as `JSON.stringify` does; U+0000, lone surrogates, fractions, -0 and
non-plain objects throw (they could not survive jsonb or UTF-8). `sha256` and `byte_size` are written from those bytes at insert and
re-checked at every serve and by `catalogInForce`; a mismatch is a 500 (never served) and the row is skipped by `catalogInForce`. The
GET answer is sent as a Buffer with `Content-Type: application/json; charset=utf-8`; a test hashes the raw response and compares it
with the manifest, and compares the v1 bytes with the generator's.

**Routes.** `GET /v1/content/manifest` and `GET /v1/content/documents/{name}/{version}` (`src/content/documents/`), signed-in players
only (U11, no staff rule). Both are under the client version gate (426 when `MIN_CLIENT_BUILD` is set and no build is sent; `X-Client: web`
passes) and the per-principal rate limit (a 304 counts). The manifest is `ManifestWire` plus `documents[]`; `modules` is all eight in Unity
ticket order, `enabled: true`, `contentVersion` and `assetBundleUrl` null; `documents` is the highest version per name, sorted by name.
`version` = `m-` + 16 hex of SHA-256 over the canonical JSON of `{ v: 1, documents: [{name, version, sha256}], modules }`: a pure function of
the stored rows, so identical on every instance and after a restart (tested across a second and a restarted app). It is the strong ETag
(`"m-..."`) with `Cache-Control: no-cache`. **`generatedAtUtc`** = the newest `created_at` among the listed documents (database clock), a
constant epoch when none: it is when the manifest last changed, not the request time, so a strong ETag always names identical bytes. A
document is `ETag "<sha256>"`, `Cache-Control: private, max-age=31536000, immutable`, also on its 304. `If-None-Match` accepts an exact
tag, a weak `W/` tag, a list or `*`. The Cache-Control exceptions apply to successful 200/304 answers only: 401, 404, 429 and the 500 for a
corrupt row stay `no-store`. Unknown name, unknown version and a malformed version (`0`, `01`, `abc`, `1.5`, more than 9 digits) are all 404
`not_found`.

**The seed (decision, replaces "one migration-time import").** A migration cannot seed `clipper-cards`: it needs `content_items` rows, a
fresh database has none until the first import (and a migration should not carry content bytes). So the seed is a plain function
(`seedContentDocuments`) run (1) at application start, awaited before the server listens, and (2) after every successful, non-replay content
import. Per call, in one transaction under `pg_advisory_xact_lock` (so concurrent callers in one process, two instances, or a boot racing an
import serialise and the later one sees the earlier one's rows): a name that already has ANY row is never touched, and every insert is
`ON CONFLICT DO NOTHING`, so a later seed can never change the bytes of an existing version. `field-awards` v1 and `aircraft-tags` v1 are
generated from the code constants (`buildFieldAwardsBody`, `buildAircraftTagsBody`) whenever their name has no row, on a fresh and an existing
database alike; `clipper-cards` v1 is generated from the commercial families plus the approved Military items and is sealed only when its name
has no row AND such items exist. Each name is seeded in its own savepoint: one that fails is logged and left out (reported in `failed`) and cannot roll back the others,
and the manifest lists what exists. An approved Military item over a clipper-cards schema limit (id over 64 characters, Card key over 512,
answer over 500, more than 1000 items on one Card, more than 5000 Cards) is skipped with a logged warning instead of blocking the document;
the `note` of the row records `N approved, M sealed, K skipped`, and nothing is sealed if every item was skipped. Fresh database: the manifest lists two documents until the first import seals the third (and its version
changes). Existing database with content: all three at the first start. A golden digest test pins the two code-derived v1 byte strings, so
a changed constant cannot make a fresh database seal different v1 bytes than existing ones hold (it must ship as version 2). A database that is
down at start does not stop the process (the platform tests start it that way and readiness reports it): the failure is logged, the seed
retries in the background (1 s doubling to 30 s), and the first manifest read seeds first if it has not succeeded yet. After v1 exists, content
changes reach the app only as a new version (T6 publish): **a v1 sealed from a small or trial set stays incomplete until a publish.** Boot-time seeding by every instance is safe: the lock and `ON CONFLICT` make it
idempotent.

**Document bodies** follow the planned openapi schemas, now built. `field-awards` is the 28 `FIELD_AWARD_CATALOG` definitions without
`provisional` (the openapi definition has no such field; it is derived from the metric on read: the eight tag-metric awards), `source` from
`FIELD_AWARD_CATALOG_SOURCE`. `aircraft-tags` is `SEED_AIRCRAFT_TAG_ENTRIES` unchanged (including the nine pre-tagged Military aircraft that
are not client answers). `clipper-cards`: the 23 commercial families in seed order (`name` = the family, `itemIds` empty until the Identifier
importer, D-2), then one Military Card per distinct Card key (the key frozen on the item, else `militaryCardKey(answer)`) in the natural id order
of its first item: `name` = that item's answer as stored, `itemIds` = every approved item holding the key. **Document-body validation**
(`parseFieldAwards`, `parseAircraftTags`, `parseClipperCards`: strict zod plus checks) runs before any insert, when a row is served, and in
`catalogInForce`: exactly the 28 ids once, each award's metric equal to its id's own metric (a metric is code), integer targets 1..1,000,000,000,
the body's `version` equal to the row's, unique Card keys, no repeated tag. This is not the T6 publish check (no staff route exists yet).

**One definition of "in force".** `documentInForce(db, name)` returns the highest VALID version of a name (shape, digest and length): it reads
ONE metadata row at a time, newest first, and walks to the next older row only when a row is invalid (no row cap). `catalogInForce(db)` (async,
takes the caller's transaction) uses it for `field-awards` and `aircraft-tags`, and the manifest uses it for every name, so the manifest never
advertises a row that cannot be fetched and a bad newest row is absent from both while the previous version applies to both (tested).
Verdicts are memoised per process by (name, version, sha256), which is safe because rows are immutable; the body is fetched, and zod, canonical
bytes and SHA-256 run, only the first time a row is seen, so a completion normally does none of it under the player lock (tested with a validation
counter). A bad row is logged once per (name, version, sha256), not per completion; when the awards and tags in force come from different
fallbacks (a newer row skipped) the applied version pair is logged once per pair. `version` = the field-awards version applied, recorded on the
segment and on each earned award; the tag document's version is not recorded (one column). With no valid `field-awards` or `aircraft-tags` row
(the seed has not run yet) `catalogInForce` throws the existing `service_unavailable`: a retryable 503 with `Retry-After: 5`, nothing written
(documented on `complete` and `POST /v1/trips`). The manifest never fails because a seed failed: it lists what exists, and only when the table has no
row at all does it try the seed once. `readCompletion` orders a replay's awards by `FIELD_AWARD_IDS`, not by the catalog in force, so a replay lists
what the first answer listed whatever has been published since. With only the seed in the table the behaviour is exactly T3's (the existing suite
passes unchanged apart from the re-derivation test, which now reads the catalog at the recorded `catalog_version`).

**Consumers.** Clients should verify the served bytes' SHA-256 against the manifest's `sha256`, and need a fallback for a Card key that is not in
the `clipper-cards` document (a v1 sealed from a small set, a retired item's Card, a commercial family added by the importer later).

Choices not settled by the spec (none is a user ruling): (1) seed at start and after imports, not in a migration (above); (2) `generatedAtUtc` as
the newest document `created_at`; (3) canonical bytes are rebuilt from jsonb, not stored, and keys are sorted, so a document does not keep the
sheet's field order (array order carries the sheet order); (4) a bad newest document is skipped in `catalogInForce` rather than failing
completion, and the manifest lists the same selection (no disagreement: both use "in force"); T6's publish check should still stop a bad version being published; (5)
`clipper-cards` lists approved Military items only (a retired item's Card, collectable by A6, is not listed) and a commercial `name` is the
family string; (6) a malformed version is 404, not 400; (7) the immutability trigger is hand-added to the generated migration; (8) the
`provisional` flag is not published (derived from the metric); (9) a database that is down at start does not stop the server.

Not done in T4 (by design): the commercial `aircraftKey` gate (section 3.2) still reads the code constant `SEED_COMMERCIAL_CARD_KEYS`, not the
`clipper-cards` document (changing it would change Round-result behaviour; a later slice or T6 moves it);
the publish check and staff edit routes (T6); the Logbook (T5).

### T3 as built (2026-10-29)

Migration `0010_trip_completion` (generated; 0000-0009 untouched, a second `db:generate` reports no changes): tables
`player_clipper_cards` (PK (player, card_key), CHECKs on module and `times_identified`) and `player_field_awards` (PK (player,
award_id), `award_id` CHECK = the 28 literals, parity-tested against `FIELD_AWARD_IDS`), both `ON DELETE CASCADE` from `players`,
each with an index on (player, trip) for the replay. Nothing else: `hint_ledger_kind_check` already holds `trip_grant` (0009) and the
`trips` result columns, the `trips_completed_check` and all of `player_counters` came with 0009. Design section 4 listed these two
tables as 0010 and `content_documents` as 0011; that numbering holds.

Code: `src/trips/trip-completion.ts` (`completeFullTrip`, `storedCompletion`, `summaryOf`, `completionChange`), `src/trips/catalog-in-force.ts`
(the code-constant catalog T4 replaces), `src/trips/counters-store.ts` (`toCounters`, shared with `RoundsService`),
`TripsService.completeTrip`, `POST /v1/trips/:id/complete` in `TripsController`, error code `trip_incomplete`.

Behaviour as built:
1. **One transaction, one pass.** Inside `PlayerBalance.update`: lock the segment, lock its ten banked Rounds in flight order, fold
   them through `applyCompletedTrip`, upsert `player_counters`, upsert the Card of every FINISHED Round with a stored `card_key`
   (`recordSighting`: first sighting inserts with `first_trip_id`, later ones update the counts and latches), evaluate all 28 awards
   (`evaluateFieldAwards` on the counters, every Card and the tag table, with the earned ids as `alreadyEarned`), insert the new awards,
   write the segment's result columns (`status = completed`, `closed_at = now`), and post the Trip hint. The Perfect Streak returns to 0.
2. **Version.** `change` exists only when a `trip_grant` posts or the stored streak was not 0 (U2: earning an award does not bump). The
   step is always `republish` + `mirrorNow`, so the UGS copy is queued at the current version, due now, even when nothing bumped.
3. **Replay.** A completed segment answers from the tables: Cards with `first_trip_id = tripId`, awards with `trip_id = tripId`, the hint
   from the `trip_grant` ledger row (`posted`). The first answer is produced by the same reader after the writes, so both are the same
   lists. A replay writes nothing, enqueues nothing and bumps nothing. Concurrent calls serialise on the player lock: one completes,
   the rest replay (`replayed: true`).
4. **Complete-then-open (T2 item 1 replaced).** `POST /v1/trips` with a full open segment runs `completeFullTrip` in the same
   transaction as the open (change = hint posting + streak 0, `republish` + `mirrorNow`) and then opens the new segment. The 409 `trip_full`
   on that route is gone. `POST /v1/rounds` on a full segment is still 409 `trip_full`, and abandoning a full segment is still 409
   `trip_full` (it would throw away its Cards, counters and awards).
5. **Errors.** Unknown or foreign segment 404 `trip_not_found`; fewer than ten banked 409 `trip_incomplete`; an abandoned segment
   410 `trip_closed`; a partial segment past its expiry 410 `trip_expired` (marked abandoned, streak released; A21). A full segment
   completes at any time, also after `expiresAt`.
6. **Counters are a cache.** `test/trips.e2e.test.ts` "the stored counters equal a re-derivation" rebuilds `player_counters` from stored
   Rounds and segments with `deriveDayLog` + `deriveTripCounters`, the Cards with `recordSighting`, and the earned award set with
   `evaluateFieldAwards`, over a history with an abandoned segment, a night trip, hints, a miss, Military and the 4th-segment hint.
7. **Write allowlists.** The balance guard gets a new rule and allowlist (`AWARD_WRITERS`: only `trip-completion.ts` may write
   `player_clipper_cards` / `player_field_awards`) and `trip-completion.ts` joins `TRIP_WRITERS`; both allowlists have stale-entry tests.

Not done in T3 (by design): the Logbook route (T5), reading the catalog and tags from `content_documents` (T4: `catalogInForce()` is
the seam), the manifest. The catalog version recorded on segments and awards is the constant `1`.

Choices that want the user's ruling (none blocks T3, each is A-marked above):
- **C1.** `POST /v1/trips`' response does not carry the lists of the segment it completed implicitly; the app reads them by calling
  `complete` on that `tripId` (a replay). Alternative: add an optional `completed` field to the open response (a contract change).
- **C2.** A21: partial + expired is 410 `trip_expired`, not 409 `trip_incomplete`.
- **C3.** A22: the summary's `localDate` is the completion day, not the opening day.
- **C4.** `player_clipper_cards.first_trip_id` and `player_field_awards.trip_id` carry no foreign key to `trips` (the rows belong to the player;
  a cascade from a segment must never delete a Card). Account deletion still removes them through `players`.

### T2 as built (2026-10-29)

Migration `0009_trips_and_segments` (generated; 0000-0008 untouched): tables `trips` (all columns of the section 4 sketch, the
completion columns stay NULL until T3, plus `idempotency_key` with UNIQUE (player_id, idempotency_key) and the one-open partial
index) and `player_counters` (T2 writes only the day fields); `rounds` gains `trip_id`, `flight_number`, `aircraft_key`, `card_key`,
`answer_ms`, `attempts`, `local_date` and `day_streak_grant` (a marker so a replay reports the same hint grant); `content_items` gains
`card_key` (the frozen Military Card key); `hint_ledger_kind_check` gains `trip_grant` and `day_streak_grant`.

Deviations from the plan above, all deliberate:
1. **A full open segment blocks `POST /v1/trips`** with 409 `trip_full` (body carries `tripId`). Section 2 rule 4 ("opening a
   new segment while a full one is open completes it first") needs `complete`, which is T3, and abandoning a full segment
   would throw away its Cards, counters and awards. Interim only; REPLACED in T3 by complete-then-open (see "T3 as built"). A full segment can be
   neither abandoned (409 `trip_full`) nor reissued (409 `trip_full`) until then, and a full segment never expires, so a dev
   player who banks ten Rounds waits for T3 (tests close such a segment by hand with SQL).
2. **Result on a segment that expired first** is 410 `trip_expired`. This is DEFENSIVE: the Round's and the segment's clocks start
   together, so in normal play both run out at once and the Round's own answer, `round_expired`, wins and stays stable on retries
   (also after the segment was marked or a newer segment replaced it, which abandons the Round). A hint is refused (410) when the
   Round's segment is closed or expired. Marking an expired segment (and releasing the streak) happens on
   the 410 itself, in the same transaction; an expired segment is closed *at its expiry* (`closed_at = expires_at`), which is how
   later calls tell `trip_expired` from `trip_closed`. The expiry mark leaves the segment's already-expired open Round alone so it
   keeps answering `round_expired`.
3. **`GET /v1/me/progress` reads the streak as 0** when the stored streak belongs to no live segment (none open, or the open one
   expired and not yet marked): U13 asks for "0 when none is open", and expiry is lazy.
4. **The Military Card key is frozen at first import or, for rows imported before 0009, at first use**: `content_items.card_key`
   is written by the importer on create (`militaryCardKey(answer)`) and by the first Round that names an item without one. Staff
   edits and the importer's update path never touch it. The Round stores the key it used in `rounds.card_key`; T3 reads that.
5. **Day streak bookkeeping lives in `player_counters` from T2** (created lazily on a player's first banked Round); T3 adds the
   Award counters to the same row. The Round's local day is stored in `rounds.local_date`.
6. **An Idempotency-Key replay (all four fields equal, see 7) is answered before the date freshness check**, so a retry after a dropped response is answered even when its
   `localDate` aged out of the tolerance or a newer segment has since replaced it (the replay reports the segment as it stands:
   abandoned if it was replaced).
7. **Idempotency-Key reuse (API review fix 2026-10-29; U14 narrowed, user ruling 2026-11-02):** compare module, localDate, utcOffsetMinutes and
   contentVersion with the stored opening intent; any mismatch is 422 `idempotency_key_reused`. flightCount is fixed
   at ten by validation. Compare before date freshness so unchanged requests still replay after midnight.
8. **Progress views** (every route and the UGS mirror snapshot) read the Perfect Streak through `withLiveStreak`, so they agree with
   GET /v1/me/progress.
9. `aircraftKey` for `aircraft-identifier-military` is the content item id (U3, resolved). Commercial keys are gated against
   `SEED_COMMERCIAL_CARD_KEYS` (`checkFlightFacts`, pure, `src/rules/flight-facts.ts`).

### T1 as built (2026-10-29)

Pure TypeScript only: no route, no Nest provider, no migration; `bankRound` and every built route are unchanged
(the per-segment Perfect Streak needs no `bankRound` change: it already takes `state.perfectStreak`, so T2 passes the
segment's streak and resets the stored one at open/complete/abandon).

| File | Contents |
|---|---|
| `src/rules/trips.ts` | `FLIGHTS_PER_TRIP` 10, `nextTripStreak` / `OPENING_TRIP_STREAK` / `bestTripStreak` (D-3), `flightFact`, `tripOutcome`, `localDateTimeOf` / `addDays` / `daysBetween`, `isNightHour`, `PlayerCounters` + `EMPTY_COUNTERS` (the `player_counters` row), `recordPlayedDay` (+ 7-day hint), `flightsToday`, `liveDayStreak`, `tripHintGrant` (+1 per 4), `applyCompletedTrip` / `withTrip` (Unity `WithTrip`, Go Around, Red-Eye), `deriveDayLog` / `deriveTripCounters` (T3 re-derivation) |
| `src/rules/clipper-cards.ts` | Card keys (`commercialCardKey`, `militaryCardKey` = `mil:` + `normalizeAnswerText`, `cardKeyFor(module, value, commercialCatalog)` -> card / no_card / unknown_aircraft, `cardKeySource`) and `recordSighting` (the `player_clipper_cards` upsert as a pure function) |
| `src/rules/aircraft-tags.ts` | `AircraftTagEntry` / table type and the seed from Unity `AircraftTags.cs`, keyed by Card key, every manufacturer and tag `provisional` except the two client-ruled tags (quad-engine, heavy) |
| `src/rules/field-award-catalog.ts` | the 28 definitions as data: Unity code ids, sheet title / criteria / threshold cell verbatim from the snapshot, target, metric, `hidden`, `provisional` (the eight tag awards), rulings |
| `src/rules/field-awards.ts` | `FIELD_AWARD_IDS` / `FIELD_AWARD_METRICS`, `metricValue`, `evaluateFieldAwards(catalog, {counters, cards, tags}, alreadyEarned)`, `nearlyThere`, `awardCountLabel` |

Differences from Unity found while porting (design and Unity disagree; the design wins, Unity changes):
1. Military Cards count in cards-collected, perfect-cards and the tag metrics (Unity: "Military gives no cards" and a
   separate `MilitaryPerfect` set). Already listed in section 11 item 5.
2. Bogey, Top Gun, Rotorhead and Vertical Horizon read Military Cards (`fastestCorrectMs`, `everHintFree`, tags) instead
   of Unity's per-name sets in `AwardCounters`; same results for the same history.
3. `AwardCounters.WithTrip` takes per-Flight modules; a segment has one module, so `applyCompletedTrip` takes the
   segment's module.
4. Unity's `PilotRecord` falls back to legacy totals for an old save (`IdentifierFullTrips`, Ace streak); the server has
   no legacy data, so there is no fallback.
5. Unity's tag lookup normalises to letters and digits and prefix-matches; here tags are keyed by Card key and looked up
   exactly (section 3.5 note).

