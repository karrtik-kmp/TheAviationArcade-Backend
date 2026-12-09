# Plan: T31 member hints, a daily hint and a faster Trip hint for First Class Pass members (API 0.51.0, migration 0045)

Status: **gated 2026-12-09**. Reviewed by senior-lead, backend-expert and game-domain-expert, all "approve with fixes". User answers
are recorded in §0. Base: main 6cfb981 (API 0.50.0, migration 0044). This wave is **API 0.51.0, migration 0045**; renumber only if
something else lands first.

## 0. Gate fixes and user answers (binding; they override §1-§9 where they differ)

- **G1 (user answer 2026-12-09, Q1/Q4): the daily hint is paid on any day the app opens, not only on a Trip open.**
  - BLK-14 says "added automatically at midnight, nothing to collect"; this is the closest server-judged form of it.
  - New route `POST /v1/me/daily-hint`, body `{ localDate, utcOffsetMinutes }`, strict.
    - It uses the same `localDateMatches` / 422 `local_date_mismatch` check as Trip open.
    - It answers 200 `{ hintGrants: HintGrant[], progress }`. `hintGrants` is `[]` when nothing is due: a non-member, already paid, or a date not later than the last one paid. Never an error.
    - Account required as for other `/v1/me` writes. Guests may call it, but get nothing without a Pass.
  - Unity calls it on Home load. `POST /v1/trips` (open) also grants, in the same way, so a client that skips the call still gets it.
  - Both paths share ONE function: player lock, then a `member_day_grant` posting, ref = localDate.
  - A day the app is never opened pays nothing; no back-fill.
  - A Pass bought mid-day pays that same day if nothing was paid for that date yet. This corrects the plan's Q4 and needs its own test.
  - A POST, not a side effect on `GET /v1/me/progress`: GETs stay read-only.
  - `trips.member_day_grant` stays, so a replayed open reports what it paid. The daily-hint route's replay is naturally idempotent: a second call pays `[]`.
- **G2 (user answer 2026-12-09, Q2): keep the monotonic date guard.** Pay only when `localDate > max(ref)` of `member_day_grant` rows for this player.
  - Filter the max on kind, and read it through the `hint_ledger_idempotency` index (index-use test after `ANALYZE`, as in 16b1b15).
  - Tests:
    - a `day_streak_grant` with a later ref does not shadow the guard;
    - "claim D+1 via +840, then the real local D+1 pays 0, then D+2 pays".
- **G3 (D5 vs D6):** D6 (2026-12-02, `localDate` + `utcOffsetMinutes`, 15-minute window against the DB clock) supersedes commerce brief D5's "last Trip offset" rule for this grant. Add this as one line in §2.
- **G4 (balance-change merge):** `completionChange` may be `undefined`, and `streakReset` returns `{}` or `{change}`. Merge the postings explicitly without dropping `statusPoints` or `perfectStreak`.
  - A grant-nothing open makes no empty `BalanceChange` and no version bump.
  - Test: ONE open that does all of these: an implicit completion with `trip_grant`, a perfect-Trip bonus, a streak reset and `member_day_grant`. Assert exact ledger rows, the hints balance and a single version bump.
- **G5:** widen `HintGrant.kind` in `src/rounds/rounds.service.ts:70` (add the file to S1's ownership). Grep for any exhaustive hint-kind switch.
- **G6 (Trip cadence clock):** the Pass is judged at the 10th Round's `completedAt` (T30 G2).
  - Tests:
    - a Pass refunded or lapsed between the 10th Round and `/complete` pays cadence 4;
    - implicit completion at open gives the identical `trip_grant` to `/complete`.
  - The known `firstClassUntil`-only shortcut stays commented.
- **G7 (midnight tests):** set `setTestDatabaseClockSkew` in `beforeEach` and reset it in `afterEach`.
  - Cover both window edges (23:45 and 00:15) at offsets -720, 0, +330 and +840.
  - Cover a Pass that expires between two calls.
  - A 422 `local_date_mismatch` writes no ledger row and no version bump.
  - Reconciliation: hints = SUM(hint_ledger).
- **G8:** the economy-view fields come from the rule constants (`TRIPS_PER_HINT_MEMBER`, `MEMBER_HINTS_PER_DAY`), with no second literal. Check the OpenAPI `additionalProperties:false` and `test/economy-view.test.ts`.
- **G9 (vocabulary):** inside the code, backend names stay. In openapi text and the Unity message, say "10th Flight" and "Trip", state the mapping once, and say "First Class Pass".
- **G10:** `ASSUMPTION:`-prefixed test names:
  - Q2 monotonic;
  - Q5 cadence on cumulative `tripsCompleted` with no catch-up when the Pass starts mid-count;
  - Q6, where an implicit completion's Trip hint shows only in `progress.hints`.
- **Client questions to Unity** (message only; Unity logs them in CLIENT_CONTENT_IMPORT.md): confirm Home calls `POST /v1/me/daily-hint` on load, and confirm that a day without opening the app pays nothing, which is our reading of BLK-14.

## 1. Scope

In: (a) +1 hint per local day for a Pass member, granted at `POST /v1/trips` (open); (b) the Trip hint every 2 completed Trips for a
member instead of 4; (c) both judged on the database clock, the app's `localDate` and `utcOffsetMinutes` (D6), reported to the client.
Out: a claim route, back-filling missed days, hint expiry or a cap (ruled: banked, no expiry), the rewarded-ad hint (T32), any change
to the 7-day streak hint, Pass sales or grants (store wave), Unity UI.

## 2. Rulings and sources

| Claim | Source | Status |
|---|---|---|
| +1 hint per site day, banked, no expiry; Trip bonus every 2 Trips with the Pass, 4 for everyone else; stacks with the 7-day streak hint; judged by the server | U7 (2026-11-04): `../docs/SRS.md` MG-FCP-03 (:244) and OI-31 (:656); `../docs/briefs/commerce.md:35,93-98`; Unity `MONETIZATION_PLAN.md:15`; BLK-14 and BLK-24 (closed) and CF-30 in Unity `CLIENT_FEEDBACK_BACKLOG.md:201,211,923`; `docs/TASKS.md:224-226` | user ruling, settled |
| "Site day" = the player's local date | OI-32 (2026-12-01), `../docs/SRS.md:657`, `../docs/PROJECT_STATE.md:105` (B6) | user ruling |
| The member's daily hint takes `localDate` + `utcOffsetMinutes` exactly as the Trip routes do (U12 window, `local_date_mismatch`) | D6 (2026-12-02), `docs/TASKS.md:24,38`, SRS OI-32 | user ruling |
| Once per local day, "not farmable with a rewound clock", Trip rate 2 "at Trip completion", all judged with the DB clock | `../docs/briefs/commerce.md:93-98` (U7 section, D5 day source) | brief, user-approved |
| A refunded Pass stops future grants; hints already banked are kept (CF-30) | commerce brief D6 (`commerce.md:46`) | ruling; falls out of judging `firstClassUntil` at `now` |
| Current code: `TRIPS_PER_HINT = 4` for everyone (`src/rules/trips.ts:23`), `tripHintGrant` (`:257`), ledger kinds (`src/balance/ledger-kinds.ts:13`), CHECK (`src/db/schema.ts:370`) | code at 6cfb981 | fact |

## 3. Design

### 3.1 When the daily hint is granted: on Trip open, lazily

`TripsService.openTrip` (`src/trips/trips.service.ts:113`) is the only player route that already carries `localDate` and
`utcOffsetMinutes`, validates them (`localDateMatches`, U12: server time plus offset, 15 minutes either side) and runs inside
`PlayerBalance.update` with the player row locked and the DB clock (`locked.now`). So: **no new route, no new input**. Chosen over:

- a dedicated claim route (new surface, a second place to validate the date, the client must remember to call it);
- the Round result (where `day_streak_grant` lives): it has no client `localDate`, only server time plus the Trip's offset, so it
  would not be "taken exactly as the Trip routes do", and the hint would arrive after Flight 1 instead of at the start.

Placement in `openTrip`: after the idempotency replay branch and after `localDateMatches` (a refused date writes nothing; a replay never
grants again), next to the implicit completion of a full open Trip. The grant is one more posting in the same `BalanceChange`.

Rule (pure, `src/rules/trips.ts`, mirrors `recordPlayedDay`'s "a day on or before the last day changes nothing"):

```
memberDayHintGrant(firstClassPass, localDate, lastGrantDate | null): 0 | 1
  = firstClassPass && (lastGrantDate === null || daysBetween(lastGrantDate, localDate) > 0) ? 1 : 0
```

`firstClassPass = hasFirstClassPass(player.firstClassUntil, now)` with `now = locked.now` (DB clock, strictly-before-expiry rule).
`lastGrantDate` = `SELECT max(ref) FROM hint_ledger WHERE player_id = $1 AND kind = 'member_day_grant'` (ISO dates sort as text; the
existing UNIQUE index `(player_id, kind, ref)` serves it). Ledger row: `{account:"hints", delta:1, kind:"member_day_grant", ref: localDate}`.

**Reusing the `day_streak_grant` pattern.** Same shape: ledger ref = the local date, the ledger UNIQUE `(player, kind, ref)` as the
backstop, a boolean on the row that triggered it so a replay reports the same grant (`rounds.day_streak_grant` is the model; here
`trips.member_day_grant`, set on the Trip that paid, false otherwise).

**Idempotent and concurrent.** `PlayerBalance.update` locks the player row first, so two simultaneous opens (same or different
keys) serialize; the second sees the first's ledger row and `localDate <= last` and pays 0. Same-key replay returns the stored Trip
before any of this runs and reports `hintGrants` from `trips.member_day_grant`. UNIQUE `(player, kind, ref)` makes a double pay
impossible even if the lock were bypassed.

**Farming with a chosen `localDate`.** The U12 window (15 minutes) ties `localDate` to the DB clock plus the offset; the offset is
`-720..+840` (`trips.controller.ts:17`), so at one instant at most three dates are acceptable and a far-future or far-past date is
`422 local_date_mismatch`. Two further guards: the date must be strictly later than the last granted date (monotonic: after claiming
D+1 via UTC+14, claiming D via UTC-12 pays nothing), and the Pass is judged on the DB clock. Residual: a player can claim up to one
day early with a high offset, a one-off lead of at most one hint, then 1 per real day. This is the same exposure the day streak has
(its day also takes the Trip's offset) and the brief's "not farmable with a rewound clock" is met (the phone clock never enters).
Accepted (see section 8).

### 3.2 Trip cadence: stateless modulo on the existing counter

`player_counters.tripsCompleted` already counts completed Trips (`applyCompletedTrip`, `src/rules/trips.ts:312`). The rule becomes
`tripHintGrant(tripsCompleted, firstClassPass)`: `tripsCompleted % (firstClassPass ? 2 : 4) === 0`. Constants:
`TRIPS_PER_HINT = 4` (unchanged), `TRIPS_PER_HINT_MEMBER = 2`. `CompletedTrip` gains `firstClassPass: boolean` (required, so no caller
forgets it); `applyCompletedTrip` passes it through.

Membership is judged **at the completing Trip, at the 10th Round's bank time**: `hasFirstClassPass(player.firstClassUntil,
last.completedAt)` in `completeFullTrip` (`src/trips/trip-completion.ts:193`, the same value the perfect-Trip bonus uses: T30 G2), so
`/complete` timing, and the implicit completion at open, cannot move it, and both callers agree. Compute it once and use it for the
bonus and the hint. The existing `shortcut:` caveat there applies (a Pass bought after the 10th Round and before `/complete` reads as
active).

**Lapse or purchase mid-count.** No state, no catch-up, no loss: the cumulative count is judged only at each completion. Examples:
3 done as a non-member, Pass bought, 4th Trip completes: 4 % 2 = 0, one hint (the same hint a non-member gets on the 4th). 5 done,
Pass active at the 6th: 6 % 2 = 0, a hint; non-member the same Trip: none. Pass lapses after the 6th: next hint at the 8th. Buying
the Pass never pays "immediately": hints come only at a Trip completion. `trip_grant` ref stays the tripId. `/complete` replay is
unchanged (it reads the `trip_grant` ledger row, `storedCompletion`).

### 3.3 Ledger kind, migration, contract

- `HINT_LEDGER_KINDS` and the `hint_ledger_kind_check` literal gain `member_day_grant` (comment: credit, ref = local date, one per
  date). `HintKind` follows.
- **Migration 0045** by `npm run db:generate` (drop and re-add the CHECK, as 0021/0043/0044; include `meta`): the CHECK pair plus
  `ALTER TABLE trips ADD COLUMN member_day_grant boolean NOT NULL DEFAULT false`. Review the SQL by eye before committing.
  Rollback: the CHECK narrows only while no `member_day_grant` rows exist; the column drops freely.
- **API 0.51.0**, additive, no breaking change:
  - `HintGrant.kind` enum gains `member_day_grant` (`hints: 1`, `ref` = the local date); description updated.
  - `FlightSegmentEnvelope` gains optional `hintGrants` (array of `HintGrant`), present on `POST /v1/trips` (201 and 200) only, like
    `mode` and `release`; empty array when nothing was granted; the replay (200) repeats the grant that Trip paid. `progress.hints`
    already shows the new balance. It does not list the Trip hint of an implicitly completed Trip (the open response still does not
    carry completion lists; `/complete` replays them), unchanged.
  - `Progress`, `/v1/me/progress` and `progress-view.ts`: **no change**. `firstClassPass` is already there; the grant is event-like and
    lives in the open response. A "daily hint available" read is not built (open question Q3).
  - Admin economy view (`src/admin/economy-view.ts:70`, openapi `:6884`): add `tripsPerEarnedHintWithPass: 2` and
    `memberHintsPerDay: 1` (required, integers); update `test/economy-view.test.ts:27`.
  - `docs/openapi.yaml` rewrite the `POST /v1/trips` description, the `/complete` hint text ("every 4th, or every 2nd with the Pass"),
    `HintGrant`, a changelog entry; version strings in `test/api.test.ts` and `test/session-cookie.e2e.test.ts`;
    `npm run contracts:write`, commit the regenerated `contracts/` (never hand-edit).
- **Unity contract note** (message with the release): hint grants for members are the server's; send nothing new. Read
  `hintGrants[]` from the Trip open response (`member_day_grant`) and from `/rounds/{id}/result` (`day_streak_grant`) and
  `/complete` (`trip_grant`); all three can appear on one day and stack. Unity drops its local "+1 per 4 Trips" for members (SRS
  MG-FCP-03). The server's balance wins; Unity's prediction of the cadence is `% 2` with the Pass at the 10th Round's bank time.

### 3.4 Stacking with the 7-day streak hint

Yes (ruled). They are independent ledger kinds with different refs and different triggers (`day_streak_grant` at a banked Round,
`member_day_grant` at open); the same local day can pay both (and a `trip_grant`). Nothing couples them.

## 4. Code (file ownership by slice)

- `src/rules/trips.ts`: `TRIPS_PER_HINT_MEMBER`, `MEMBER_HINTS_PER_DAY = 1`, `memberDayHintGrant`, `tripHintGrant(count, pass)`,
  `CompletedTrip.firstClassPass`, header comment ("+1 per 4 Trips, 2 with the Pass").
- `src/trips/trip-completion.ts`: compute `pass` once, pass to `applyCompletedTrip`, keep the posting.
- `src/trips/trips.service.ts` (`openTrip`): read last grant date, call the rule, merge the posting into `change` (create the change when
  `completionChange`/`streakReset` gave none), insert `member_day_grant` on the new Trip row; replay branch reads
  `existing.memberDayGrant`; `OpenTripOutcome` and `Inner` carry `hintGrants`.
- `src/trips/trips.controller.ts`: return `hintGrants` on `opened`/`replayed`.
- `src/trips/trip-store.ts`: nothing unless `TripView` is the place that carries the flag (prefer the outcome field).
- `src/balance/ledger-kinds.ts`, `src/db/schema.ts` (CHECK literal, `trips.memberDayGrant`), `drizzle/0045_*.sql` + meta.
- `src/admin/economy-view.ts`, `docs/openapi.yaml`, `contracts/` (generated).

## 5. Tests

Naming: backend `it()` text = the Unity method name with spaces; the rules rows are what Unity mirrors.

**Rules unit (`test/trips.test.ts` or the file that holds `tripHintGrant` today, plus a new `test/member-hints.test.ts`):**
`A_non_member_gets_a_trip_hint_every_4_trips` (existing, kept), `A_member_gets_a_trip_hint_every_2_trips`,
`A_member_gets_no_trip_hint_on_an_odd_trip`, `The_trip_hint_cadence_uses_the_total_trips_completed_when_the_pass_starts_mid_count`
(3 done, member at the 4th: 1; 5 done, member at the 6th: 1; non-member at the 6th: 0), `A_lapsed_member_returns_to_every_4_trips`,
`A_member_gets_one_hint_for_a_new_local_date`, `A_member_gets_no_day_hint_on_the_same_local_date`,
`A_member_gets_no_day_hint_for_an_earlier_local_date`, `A_non_member_gets_no_day_hint`,
`The_day_hint_and_the_seven_day_streak_hint_are_independent`, `A_pass_that_expires_exactly_now_gives_no_day_hint`.
`ASSUMPTION:` rows: `ASSUMPTION: a date earlier than the last granted date pays nothing even for a traveller who moved west`;
`ASSUMPTION: missed days are never back-filled`; `ASSUMPTION: the Trip hint cadence uses the Pass at the 10th Round's bank time`
(the last is a user-visible default taken from T30 G2, not a ruling). Update every existing `applyCompletedTrip`/`withTrip`/
`deriveTripCounters` test for the new field; economy-view test.

**E2E (new `test/member-hints.e2e.test.ts`, `setTestDatabaseClockSkew` for the DB clock, a helper to give the player a Pass):**
- member opens a Trip: `hintGrants` has one `member_day_grant` (`ref` = localDate), hints +1, one ledger row, `trips.member_day_grant`
  true, `players.version` bumped; non-member: `hintGrants: []`, no row, hints unchanged.
- same day, second open (new key): no second grant; same-key replay returns the same `hintGrants` and writes nothing; replay of the
  second Trip returns `[]`.
- midnight crossing: open at 23:50 local, then skew the clock past local midnight and open with the next `localDate`: second grant;
  repeat at offsets +840, -720, 0 (the same UTC instant is a different local date) and at +330 (half hour).
- the U12 window: `localDate` two days off, or the date one day off outside 15 minutes, is 422 `local_date_mismatch` and grants
  nothing and writes nothing; a date inside the 15 minute window around local midnight passes.
- monotonic: claim with UTC+14 (date D+1), then open with UTC-12 (date D): no grant; the next real day grants D+2 only when
  `localDate > D+1`.
- lapse: Pass active on day 1 (granted), expired on day 2 (none), renewed day 3 (granted); a Pass expiring exactly at `now` pays none;
  a refunded Pass (`firstClassUntil` cleared) keeps banked hints and stops grants.
- Trip hint: member completes Trips 1-4 (grants at 2 and 4, ref = tripId, `/complete` replay shows the same `hintGrants`);
  non-member grants at 4 and 8; Pass bought after 3 Trips grants at the 4th; Pass active at the 10th Round's bank time but lapsed at
  `/complete` pays the member cadence; implicit completion at open uses the same rule.
- stacking: a day that is the 7th consecutive played day with a Pass pays `day_streak_grant`, `member_day_grant` and (on a 2nd Trip)
  `trip_grant`, balance +3, three distinct ledger rows.
- concurrency: six parallel opens (distinct keys) for one member on one date: exactly one grant row, one Trip survives as before;
  six concurrent `/complete`: one `trip_grant`; the ledger UNIQUE refuses a hand-inserted duplicate.
- `test/migration-0045.e2e.test.ts`: a `member_day_grant` row accepted, an unknown kind refused, `trips.member_day_grant` defaults
  false, a pre-migration Trip replays `hintGrants: []`.
- openapi: `HintGrant` enum parity (`test/openapi.e2e.test.ts`), the envelope `hintGrants` valid and invalid cases (extra key, bad
  kind), the economy view schema; `test/schema-parity.*` for the CHECK; reconciliation: `hints` balance equals the sum of ledger deltas.
- Existing e2e that count hint ledger rows or `players.version` for members (grep `trip_grant`, `day_streak_grant` in
  `test/trips.e2e.test.ts`) stay green for non-members; run the full suite.

## 6. Slices

- **S1 (Sonnet), after T30 and the store wave are committed:** all of section 4 and section 5, API 0.51.0, migration 0045, regenerated
  `contracts/`. Files owned: `src/rules/trips.ts`, `src/trips/*`, `src/balance/ledger-kinds.ts`, `src/db/schema.ts`, `drizzle/0045_*`,
  `src/admin/economy-view.ts`, `docs/openapi.yaml`, `contracts/`, the tests above. Split if wanted: S1a rules + unit tests
  (`src/rules/trips.ts`, rules tests), S1b the rest.
- **S2 (Haiku), docs only:** `docs/TASKS.md` (T31 row, MG-FCP-03 row `:542` to built, items `:24,38,224`), `docs/ARCHITECTURE.md` (hint
  kinds), `README` if hint kinds are listed, `docs/design/trips-awards-logbook.md` (the hint rule), `../docs/SRS.md` MG-FCP-03,
  verification entry. Unity message (with the release): section 3.3 contract note and the test names above.
- `rules-sync` check once Unity ports; until then a documented divergence (Unity has `+1 per 4 Trips` only).

## 7. Verification

`npm run typecheck`, the full test suite, `npm run contracts:write` (diff expected only for this change), migration applied on a fresh
DB and on a DB at 0044, B-check against the Unity names, e2e across midnight and offsets as listed.

## 8. Risks

- One-off early claim via a high offset (at most one extra hint, then 1/day); same exposure as the day streak. Mitigated by the
  monotonic date rule. If it matters, require `localDate` equal to the date of server time plus the offset at 0 tolerance (not
  possible at a midnight straddle) or clamp offsets to the player's last offset; not proposed.
- Granting on open (not on a banked Round) lets a member bank the day's hint without playing a Flight; "per site day" is satisfied,
  "per played day" is not required by any ruling.
- Open now writes a balance change for members, so the first open of a local day bumps `players.version` and enqueues the UGS copy.
- Migration order: 0045 collides with any parallel wave; renumber on rebase (store-branch Miles kinds precedent, T30 G6).
- The Pass is judged from `firstClassUntil` only (no start time), so the shortcut at `trip-completion.ts:190` applies.

## 9. Open questions and assumptions (for the user)

1. **ASSUMPTION (placement):** the daily hint is granted at Trip open, not at the first banked Round and not by a claim route. Any Trip
   open counts, including one later abandoned. Confirm, or move to the first banked Round (then it would share `rounds` replay state with
   `day_streak_grant`).
2. **ASSUMPTION (monotonic):** a `localDate` not later than the last granted one pays nothing (a traveller who flies west can lose a
   day). Alternative: dedupe on the exact date only (allows the one-off lead plus a second claim per real day at a day boundary).
3. **Open (Unity):** does the Home screen need a "daily hint ready" indicator before a Trip is opened? Not built; it would be a
   read on `GET /v1/me/progress` (a `memberDayHintAvailable` field needing `localDate` + `utcOffsetMinutes` query params like
   `GET /v1/me/ad-rewards`). Unity to say.
4. **ASSUMPTION:** missed days are not back-filled; buying the Pass pays nothing until the next local day's open or the next Trip
   completion.
5. **ASSUMPTION:** the Trip cadence uses the Pass at the 10th Round's bank time (T30 G2), counted on the cumulative `tripsCompleted`
   (all modules), with no catch-up for Trips completed before the Pass.
6. **Open:** a hint granted by an implicit completion at open is not listed in the open response (as today); only `progress.hints`
   shows it. Confirm that is enough for Unity.

### Critical Files for Implementation
- H:\Work\TheAviationArcade\Backend\src\rules\trips.ts
- H:\Work\TheAviationArcade\Backend\src\trips\trips.service.ts
- H:\Work\TheAviationArcade\Backend\src\trips\trip-completion.ts
- H:\Work\TheAviationArcade\Backend\src\db\schema.ts
- H:\Work\TheAviationArcade\Backend\docs\openapi.yaml
