# Plan: T30 bonus order and perfect-Trip bonus (API 0.48.0, migration 0043)

Status: **gated 2026-12-08** (senior-lead, backend-expert, game-domain-expert: approve with changes G1-G10 below, which override
§3-§5 where they differ).

## 0. Gate fixes (binding)

- **G1 Store the bonus on the Trip.** Migration 0043 adds `trips.bonus_status_points` and `trips.bonus_miles` (integer NOT NULL
  DEFAULT 0, CHECK ≥ 0) and widens the Miles ledger CHECK with `trip_bonus`. `completeFullTrip` writes both columns in its existing
  `.set()` and posts the Miles row (UNIQUE player+kind+ref is the backstop). `storedCompletion`/`readCompletion` read the columns:
  `perfectTripBonus` is null when both are 0. The "SP == Miles" shortcut is dropped. Reconciliation helpers become
  `SUM(rounds.sp_awarded) + SUM(trips.bonus_status_points)` (`test/api.test.ts:~122-157` and any `expectLedger*`).
  `trips.miles`/`statusPoints` stay Rounds-only. ARCHITECTURE notes SP now has a non-Round source.
- **G2 Pass evaluation point.** `hasFirstClassPass(player.firstClassUntil, last.completedAt)`, the 10th Round's bank time, so `/complete`
  timing cannot move it. Stored, so a replay never re-evaluates. Test: Pass active at the 10th Round but lapsed at `/complete` pays 1,500;
  Pass starting after the 10th Round pays 1,000.
- **G3 Rank of the next Trip.** On complete-then-open (`trips.service.ts:~170-189`) compute the new Trip's active/certified rank and
  `pleasureCruise` from `player.statusPoints + done.bonusStatusPoints`. E2E: a bonus that crosses a threshold changes the next Trip's
  rank, and `progress` in the `/complete` response shows the new rank.
- **G4 Plumbing.** `completeFullTrip` takes the player (`firstClassUntil`); `FullTripCompletion` returns the bonus; `completionChange`
  merges `statusPoints` and must not drop it on the `postings.length === 0` branch; both callers updated.
- **G5 `perfectTripBonus(flights, firstClassPass)`** requires exactly `FLIGHTS_PER_TRIP` flights, all `perfect`; any other length is null.
- **G6 Migration.** Generate 0043 with `db:generate` only after T14 is committed; check the SQL is the CHECK drop/add pair plus the
  two columns; include the meta. `test/migration-0043.e2e.test.ts`: a `trip_bonus` row accepted, an unknown kind refused, the columns
  default 0, a pre-migration completed Trip replays `perfectTripBonus: null`. Rollback: the CHECK widening reverses only while no
  `trip_bonus` rows exist. S-picks takes the next free numbers at its own time; the store branch (MP-3 Miles kinds) renumbers on rebase.
- **G7 OpenAPI strictness.** `PerfectTripBonus` with `additionalProperties: false`, integer fields; required and nullable on
  `FlightSegmentCompletion`; update the literal at `test/openapi.e2e.test.ts:~1166` and add `rejects` cases (extra key, missing field).
  Rewrite `pleasureCruiseCapPerRound` (`:6793`) and the round-award order text (`:2416`); `scoring.ts` header and streak comment.
- **G8 Tests that change** (run the full suite to confirm): `rules.test.ts:110-117` (standard + streak 1 + Pass → SP 45 / Miles 50),
  `:119-125` (Pleasure Cruise + streak 3 → SP 10 / Miles 25); every e2e completing an all-perfect Trip that asserts SP, Miles,
  `players.version` or ledger counts (a perfect Trip now bumps `players.version`); economy-view tests; the openapi completion shape.
  Add: base payout unchanged without Pass or streak; Pleasure Cruise without streak 10/10; bonus Miles do not move `milesEarned`.
- **G9 Test names** (backend `it()` text = Unity method name with spaces): `Pleasure_cruise_cap_is_applied_before_the_first_class_multiplier`
  (keep), `The_streak_bonus_is_added_after_the_pleasure_cruise_cap`, `The_streak_bonus_is_added_after_the_first_class_multiplier`,
  `The_first_class_multiplier_does_not_apply_to_the_streak_bonus`, `Cap_then_first_class_then_streak_in_one_round` (PC + Pass + streak 5:
  SP 15 / Miles 40), Unity's `Pleasure_cruise_caps_the_base_payout_at_10` renamed
  `Pleasure_cruise_caps_the_base_payout_at_10_and_the_streak_is_added_after`, `A_perfect_trip_pays_1000_status_points_and_1000_miles`,
  `A_perfect_trip_bonus_gets_the_first_class_multiplier`, `A_hint_breaks_the_perfect_trip_bonus`, `An_error_breaks_the_perfect_trip_bonus`,
  `An_unfinished_flight_breaks_the_perfect_trip_bonus`, `The_perfect_trip_bonus_ignores_pleasure_cruise`,
  `The_perfect_trip_bonus_does_not_need_the_speed_bonus`. No `ASSUMPTION:` for Q1-Q4 (user rulings); `ASSUMPTION:` only for Q5-Q6 defaults.
- **G10 Records and Unity.** TASKS: Q5 and Q6 as decisions (not client-sourced); Standard Manifest +250 and Flawless Dispatch as open,
  awaiting the user or Josh; a `rules-sync` divergence entry until Unity ports; `points-progression.md` open Q2/Q4 answered by the 12-01
  ruling (record in TASKS, not in the client Markdown). §6 Risks: Pleasure Cruise farming (user accepted it with that risk stated).
  Unity message: server is authoritative, the client's prediction differs until ported; the in-process mock pays the bonus too.
- **Slices:** S1a (Sonnet) rules + unit tests (`src/rules/scoring.ts`, `src/rules/trips.ts`, `test/rules.test.ts` and the new unit file);
  S1b (Sonnet, after S1a) ledger kind, schema, migration, completion, service, admin view, openapi, e2e and the reconciliation helpers;
  S2 (Haiku) docs. Starts after T14 commits (API 0.47.0, migration 0042).
S-picks follows T30 and takes the next free version.

## 1. Sources

| Claim | Source | Status |
|---|---|---|
| Base earn: 50/50 perfect, 30 standard, +20 speed, streak +5 Miles per game, cap +25 | `../docs/points-progression.md:29-32` | client spec, built |
| Pleasure Cruise caps base payout at 10 SP / 10 Miles per game | `../docs/points-progression.md:~97-100` | client spec, built |
| Perfect Manifest (10 games, zero errors) = +1,000 SP / +1,000 Miles | `../docs/points-progression.md:44` | client number, not built |
| +50% applies to "all base earnings and set bonuses" (1,700 → 2,550) | `../docs/points-progression.md:52-61` | client spec: +50% applies to the Trip bonus |
| Order "cap → +50% → streak bonus" | `docs/TASKS.md:47,222`, `../docs/briefs/scope-final-2026-12-01.md:55-58` | user ruling 2026-12-01 |
| Perfect-Trip bonus "per game; a hint breaks it; shown on the results screen" (OI-30) | `../docs/SRS.md:655,210`, scope brief :37,58 | user ruling 2026-12-01 |

Unity `ScoreCalculator.cs` today: streak Miles added, then cap, then ×1.5 (the opposite of the ruling). No perfect-Trip logic in Unity.

## 2. Open questions

**User answers 2026-12-08 (this session):** Q1 every perfect Trip pays, any Module, no limit. Q2 perfect = 10 Flights finished,
0 errors, no hint; speed not required. Q3 no Pleasure Cruise cap on the bonus (1,000, or 1,500 with the Pass). Q4 the ruled order
is confirmed, including Pleasure Cruise 10 + streak Miles and no +50% on streak Miles. Q5-Q7 stand as the plan's defaults.
These are user rulings, so their tests are named plainly (no `ASSUMPTION:`).

1. "Per game" meaning: one bonus per perfect Trip in any Module, no daily or lifetime limit?
2. "Perfect Trip": all 10 Rounds finished, 0 errors, no hint (paid or claimed); speed not required?
3. Pleasure Cruise cap on the Trip bonus: not applied (it is a Trip-level set bonus)?
4. Consequence of the ruled order: a Pleasure Cruise Round pays 10 + streak Miles (up to 35), and streak Miles get no +50%.
5. Bonus Miles do not count toward Coast to Coast / Globe Trotter (`milesEarned` stays Rounds-only).
6. No `promotion` field; clients read rank from `progress`.
7. Not in T30: Standard Manifest +250 (unruled), the Flawless Dispatch Endorsement. No backfill for earlier Trips.

## 3. Changes

- **Rules** `src/rules/scoring.ts`: `base = completion + speed` → Pleasure Cruise cap → ×1.5 half-up (Pass) → `miles += streakMiles`.
  Constants `PERFECT_TRIP_BONUS_STATUS_POINTS = 1000`, `PERFECT_TRIP_BONUS_MILES = 1000`. `src/rules/trips.ts`: pure
  `perfectTripBonus(flights, firstClassPass)` (null unless 10 flights all `perfect`; ×1.5 half-up with a Pass).
- **Ledger** Miles kind `trip_bonus` (ref = tripId) in `src/balance/ledger-kinds.ts` and the `schema.ts` CHECK; migration 0043 by
  `db:generate` (drop and re-add the CHECK, 0021 pattern) plus `test/migration-0043.e2e.test.ts`.
- **Completion** `src/trips/trip-completion.ts`: `CompletionLists.perfectTripBonus: {statusPoints, miles} | null`; `completeFullTrip`
  computes it with `hasFirstClassPass`, posts the Miles row and credits SP via `BalanceChange.statusPoints`; `storedCompletion`
  reads the `trip_bonus` row (SP == Miles by spec; `shortcut:` comment + a unit test pinning the equality). Both callers in
  `trips.service.ts` (complete-then-open and `/complete`). `trips.miles`/`statusPoints` stay Rounds-only.
- **Admin economy view** `src/admin/economy-view.ts`: the two constants; fix the `pleasureCruiseCapPerRound` description.
- **openapi** 0.48.0: required nullable `perfectTripBonus` on `FlightSegmentCompletion`, `PerfectTripBonus` schema, the round-award
  and economy descriptions. No new route.

## 4. Tests

Named order tests (aligned with the Unity names below): cap before +50%; streak after +50%; streak after cap; cap → +50% → streak in
one Round. Perfect-Trip: pays 1,000/1,000; a hint breaks it; an error breaks it; an unfinished Round breaks it; ASSUMPTION rows for
the open questions. E2E: pays once with one ledger row; replay returns the same bonus and writes nothing; concurrent completes pay
once; hinted Trip null; complete-then-open pays and the replay reports it; Pass holder 1,500; pre-migration Trip replays null.
Updated expectations in `test/rules.test.ts` (streak + Pass, Pleasure Cruise + streak), `openapi.e2e` completion shape,
economy-view tests.

## 5. Slices

- S1 (Sonnet): rules, ledger, migration, completion, admin view, openapi, tests.
- S2 (Haiku): TASKS rows (3.3, MG-PRG-07/08, MG-ECO, item 5, IAP-4), design `trips-awards-logbook.md`, verification entry.
- Unity message (with S-picks, together): the order change and test names (`Bonus_order_*`), the perfect-Trip constants and
  `PerfectTripBonus`, the results-shape field, and what breaks (`Pleasure_cruise_caps_the_base_payout_at_10` → 10 SP / 35 Miles).
- `rules-sync` check once Unity ports; until then a deliberate, documented divergence.

## 6. Risks

Pleasure Cruise Miles exceed 10 after the reorder (contradicts the client doc's wording; ruled). The hint and "per game" points rest
on the user ruling only. A 1,000-1,500 SP bonus can cross a rank threshold. Migration 0043 needs T14's 0042 first.
