# Plan: S-picks, server-derived facts from tapped options on a dealt Flight (API 0.49.0, no migration)

Status: **gated 2026-12-08** (senior-lead, backend-expert, game-domain-expert: approve with changes G1-G9 below; they override §1-§7
where they differ). Requested by the Unity session 2026-12-08 (user approval relayed, "S-picks for dealt
Flights"). Follows [server-dealt-trips](server-dealt-trips.md) D-6, WB-6 and F11, and design
[releases-and-dealing](../design/releases-and-dealing.md) §4.3. Starts after T30 (API 0.48.0, migration 0043; d6ab27b). Renumbered from 0.48.0 on 2026-12-09.

## 0. Gate fixes (binding)

- **G1 Bounds, confirmed from Unity code** (Unity session 2026-12-08 and game-domain-expert; `IdentifierRound.cs:139-175, 204-218`,
  `OnlineIdentifierSession.cs:549-564`): a Flight is a Miss as soon as no wrong option is left; a hint (at most one, only while ≥ 2
  wrong options are left) removes one wrong option. `hinted = input.usedHint || round.hintUsed` (a spent server hint with
  `usedHint=false` is valid: the Flight can end between the spend and the local `UseHint`). Valid `picks` (W = distinct wrong ids):

  | | correct id present (last) | no correct id |
  |---|---|---|
  | unhinted | W ≤ 2 | W ≤ 3 (3 = Miss; 0-2 = timeout) |
  | hinted | W ≤ 1 | W ≤ 2 (2 = Miss; 0-1 = timeout) |

  These are facts, not ASSUMPTIONs (rules 4-6 and 8 are replaced). A Miss (`[w,w,w]`, hinted `[w,w]`) is accepted and banks a
  zero-score Round. The v1-only path (`dealtFlightRefusal`, errorCount ≤ 3, attempts ≤ 4) is unchanged, so no v1 body that is 200
  today becomes 400.
- **G2 Derived wins, no mismatch refusal.** The derived `finished`, `errorCount`, `attempts` replace the client's; a disagreement is a
  warn log (round id, the three pairs; no principal), never a 400. Only an invalid pick sequence (G1, unknown id, right not last) is
  refused. `picksDisagreement` becomes the log helper. A client that lies upward gets the derived (honest) score.
- **G3 Duplicates in Zod.** `picks` is `z.array(z.enum(["A","B","C","D"])).max(4).refine(unique)` in the controller body, and the
  openapi keeps `uniqueItems: true`, so the openapi parity test (`test/openapi.e2e.test.ts:969-1014`) sees one 400 shape. Add parity
  and valid/invalid cases for `["E"]`, 5 entries, a duplicate, `[]` and a non-array. Keep the `(U9: ...)` text the test parses from
  the dealt-Round description (`openapi.e2e.test.ts:1054-1056`). Update the `Expected {...}` hint at `rounds.controller.ts:80`.
- **G4 Flag wiring.** `RoundsService` injects `@Inject(APP_CONFIG) Pick<AppConfig,"dealtPicksRequired">` (pattern
  `role-store.ts:202`); `DEALT_PICKS_REQUIRED` copies `FIREBASE_ANONYMOUS_PLAYERS` (blank/unset = off, `"true"|"false"` only). The flag
  is the real anti-cheat control: until it is on, a v1-only body keeps trusting client facts.
- **G5 Flipping the flag on hosted dev or prod is a hosting change that needs the user's explicit sign-off** (Backend CLAUDE.md). README
  env row says so.
- **G6 Placement.** Build `facts` once right after `readDealtFlight` (`rounds.service.ts:~282`) and use `facts.*` at the
  `dealtFlightRefusal`, `checkFlightFacts`, `bankRound` and `rounds` update sites; `usedHint`, `timeRemainingFraction`, `answerMs` stay on
  `input`. Picks refusals return `invalid_facts` after `too_fast`/`expired` (those win), with no write. A replay with well-formed
  picks returns the original award; a malformed body is 400 from the pipe first.
- **G7 Wire rules for Unity.** `picks` are option ids A-D (not indexes, a departure from design §4.3 recorded by S2), effective picks
  only (no repeat or post-settle taps), sent only when `trip.mode` is `dealt` (picks on a non-dealt Round stay 400).
- **G8 Docs (S2).** Design §4.3: ids not indexes, derived-wins, and `answer` (line ~291) marked not built, redundant under R-7.
  server-dealt-trips D-6/F11/§5 marked built.
- **G9 Tests.** Unit table from G1 (every cell, plus each boundary +1 refused); `[w,w,w]` and hinted `[w,w]` accepted with
  finished false; `round.hintUsed` with `usedHint:false` counts as hinted. E2E: stored `rounds` row and award for a client lying
  upward (derived wins); picks on client-mode Military (dealing off) 400; flag on/off for a v1-only body; replay with different
  well-formed picks returns the first award.

## 1. Decisions

- **Field.** `picks`: an optional array on `RoundResultWithFlightFactsRequest`, Zod
  `z.array(z.enum(["A","B","C","D"])).max(4).optional()` in `src/rounds/rounds.controller.ts`; the body stays strict. Option ids in
  tap order (departs from design §4.3's int indexes; ids match `ReleaseDeckFlight.options[].id`). `[]` is legal (timeout, no tap).
  A bad id or more than 4 entries is 400 `invalid_request` from the existing pipe.
- **Required or optional.** Optional on the wire in 0.49.0. Present on a dealt Military Round: derived path, v1 facts are
  cross-checks. Absent: today's WB-6 v1 path. A boolean env flag `DEALT_PICKS_REQUIRED` (default false) makes a dealt Round without
  `picks` 400 `invalid_request`. Rollout: Unity ships, then hosted dev flips the flag, then prod. Alternative (ranked second): no
  flag, a later wave makes the schema require it.
- **Non-dealt Rounds.** `picks` on a Round with no `choice.v1` deck (client-mode Military, every other module) is 400
  `invalid_request` ("picks only apply to a dealt Military Round"): reject, never ignore.
- **Storage.** Nothing new. Derived `finished`, `errorCount`, `attempts` go into the existing `rounds` columns. No migration. The
  design's `rounds.response jsonb` and the result `answer` object are out of scope (`answer` is redundant under WB-5).

## 2. Semantics

Existing facts (`src/rules/flight-facts.ts`): `attempts >= errorCount`, `attempts >= 1` when finished; F11 (Unity):
attempts = errorCount + (finished ? 1 : 0); scoring uses only `finished`, `errorCount`, `usedHint`.

Derivation, `correctId = options[correctIndex].id`:
- `finished = picks.length > 0 && last === correctId`
- `errorCount = count(pick !== correctId)`
- `attempts = picks.length`

Validation (refusal strings in `dealt-identity.ts`):
1. every id is in this Flight's options;
2. no duplicates;
3. the correct id appears only last;
4. wrong picks ≤ 3;
5. hinted (`input.usedHint || round.hintUsed`): wrong picks ≤ 2;
6. `ASSUMPTION:` when the correct id is present, wrong picks ≤ 2 (a third distinct wrong ends the Flight). Unity to confirm;
7. the hint-removed option is unknown to the server (documented limit);
8. a timeout is no correct pick, 0-3 wrong (0-2 hinted).

Cross-check: if the client's `finished`, `errorCount` or `attempts` differ from the derived values, 400 `invalid_request`
"picks disagree with ..."; nothing banked, the Round stays open. Derived values are what score (`dealtFlightRefusal`,
`checkFlightFacts`, `bankRound`, the `rounds` update). `usedHint`, `timeRemainingFraction`, `answerMs` stay client facts. Fallback if
rollout shows false mismatches: derived wins plus a warn log.

Error codes: `invalid_request` 400 throughout (the service's existing `invalid_facts` → "Flight facts rejected: <reason>"). No
new code; `ERROR_CODES` and the OpenAPI enum unchanged.

Replay: a completed Round returns the stored award before the body is read; unchanged. Test that a replay with different picks
returns the first award.

## 3. Code

- `src/rounds/dealt-identity.ts` (pure): `deriveChoiceFacts(picks, flight, hinted)` and `picksDisagreement(client, derived)`.
- `src/rounds/rounds.service.ts`: `picks?` on `RoundResultInput`, `picksRequired` from config; after `readDealtFlight` apply the
  rules above, then use `facts.*` instead of `input.*` at the refusal, `checkFlightFacts`, `bankRound` and `rounds` update sites.
- `src/rounds/rounds.controller.ts`: `picks` in the body schema.
- `src/config/config.module.ts`: `DEALT_PICKS_REQUIRED` (pattern of `FIREBASE_ANONYMOUS_PLAYERS`), `.env.example`.

## 4. Contract and docs

`docs/openapi.yaml` 0.49.0 with a changelog entry; `picks` (enum A-D, maxItems 4, uniqueItems) on the request; rewrite the
dealt-Round paragraph. Version strings in `test/api.test.ts` and `test/session-cookie.e2e.test.ts`. `npm run contracts:write` with no
diff expected.

## 5. Tests

- Unit (new `test/dealt-picks.test.ts`): the derivation table (`[]`, right only, wrong then right, 3 wrong, 2 wrong then right);
  refusals (duplicate, unknown id, right not last, 4 wrong); the ASSUMPTION rows (3 wrong then right refused; hinted 3 wrong
  refused, 2 allowed); each disagreement field; `round.hintUsed` counts as hinted.
- E2E (`test/military-dealt-trips.e2e.test.ts`): right only (row holds finished, 0, 1); wrong then right scores errorCount 1;
  mismatch 400 then retry 200; malformed picks 400; hinted caps; picks on client-mode Military and another module 400; v1-only still
  200; the flag on gives 400 for v1-only; replay with different picks returns the original award. Config flag parsing.

## 6. Slices

- **S1 (Sonnet)**: everything in §3-§5.
- **S2 (Haiku docs)**: design §4.3 note and R4 row, server-dealt-trips D-6/F11/§5 marked built, TASKS, README env row.

## 7. Risks

- Rule 6 and the hint cap depend on Unity's exact semantics; a wrong guess rejects a legitimate Flight.
- Strict mismatch blocks banking if Unity's local counters drift; ship the flag off and keep the "derived wins" fallback ready.
- `usedHint` is client-claimed; harmless (wrong count still scores honestly).
- No audit trail of picks; add `rounds.picks` later if disputes appear.
