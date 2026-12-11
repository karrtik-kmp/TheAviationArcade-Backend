# `matches` fact for ATC Match and Call Sign Match (T42 M-MX follow-up, 2026-12-10)

Status: **gate passed 2026-12-10** (senior-lead, backend-expert, game-domain-expert: approve with changes; folded in as §Gate below, which wins over the sections above). Spec pinned in [server-dealt-matching.md](server-dealt-matching.md) §0a ("Future `matches` fact"),
agreed with Unity 2026-12-10. Asked for by the coordinator 2026-12-10 (user: "Yes, send both"). One of the four switch-on blockers for
matching delivery. Local only until verified; no switch changes.

## Why

A dealt matching Round pays Perfect (+50 SP, +50 Miles, streak and Perfect Manifest bonuses) on the client's word today: Unity sends no
tap order, so the server cannot refuse a claimed zero-error board. "The server computes every award" needs the facts derived from what
the player did, as `picks` does for Military (dealt-picks.md).

## Wire

`POST /v1/rounds/{id}/result` gains an optional `matches`:

```json
"matches": [{ "left": "<pair id>", "right": "<pair id>", "hint": true }]
```

- `left` is the pair id of the left tile, `right` the pair id of the right tile, in time order. A link is correct when `left === right`.
- `hint: true` marks the Reveal Pair (Co-Pilot) element; it must have `left === right`. Otherwise `hint` is absent (`false` is refused,
  strict schema).
- Zod: array, max **300**, element `{ left: string 1..64, right: string 1..64, hint?: literal(true) }`, strict. Over 300 is 400
  `invalid_request` (the 16 KB body limit holds: 300 × ~43 bytes).
- Additive, optional: API **0.55.0**, minor bump; openapi `RoundResult.matches`; contracts regenerated.

## Where it applies

- Only on a Round whose Trip holds a stored `matching.v1` deck (read through the existing deck reader for the Round's `flightNumber`;
  the board is `boards[flightNumber - 1]`). `matches` anywhere else is 400 `invalid_facts` ("matches only apply to a dealt matching
  Round"), as `picks` is for non-dealt Rounds.
- **Required on a dealt matching Round from day one** (no `*_REQUIRED` switch). Safe because delivery is off everywhere: no client gets a
  dealt board until `DEAL_FROM_ITEMS` is set, and that waits on Unity's mapper, which will send `matches`. A dealt matching result
  without `matches` is 400 `invalid_facts`. This closes the Perfect hole the moment delivery turns on.
- Client-mode matching Rounds (no deck) are unchanged: v1 facts as today.

## Derivation (pure function `deriveMatchFacts(matches, board, hintSpent)` in `src/rounds/dealt-matches.ts`)

Walk the list with a `matched` set of pair ids:

| Element | Rule |
|---|---|
| id not on the board (either side) | refuse |
| after every pair is matched | refuse ("after completion") |
| `left` or `right` already matched | refuse (Unity ignores a drag onto a locked tile, `MatchingRound.TryMatch` → `Ignored`; it is never an attempt) |
| `hint: true` | `left === right` else refuse; at most one hint element; needs `hintSpent` (the Round's server `hintUsed`, set by the hint route) else refuse; marks the pair matched, no error |
| `left === right` | correct; marks the pair matched |
| `left !== right` | wrong; `errorCount++`; locks nothing (identical wrong elements may repeat) |

Derived:
- `finished` = every board pair matched.
- `errorCount` = wrong elements.
- `attempts` = `errorCount + (finished ? 1 : 0)`. That is Unity's existing convention for every module (`TripSession.cs:342`,
  ASSUMPTION B6), so Unity's v1 fields stay as they are. A test is named `ASSUMPTION: matching attempts follow Unity's errors + finished`.
- `usedHint` = a hint element is present.
- `perfect` is not a field: `bankRound` already derives it from `finished`, `errorCount` and `usedHint`.

## Disagreement

The pinned spec refuses, unlike `picks` (which logs): if the body's `finished`, `errorCount`, `attempts` or `usedHint` differ from the
derived values, 400 `invalid_facts` naming the field (client/derived). The derived facts are what bank.

`round.hintUsed` true with no hint element is allowed (a hint spent after the board completed reveals nothing). Banking keeps using the
existing `hintPaid: round.hintUsed` and the body's `usedHint` as today.

## Not changed

- `checkFlightFacts`, the minimum Round time, `answerMs`, expiry, `aircraftKey` null: unchanged and still run after derivation.
- Military `picks`: unchanged. `matches` on a Military Round and `picks` on a matching Round are both refused.
- No migration (the board is in the stored deck; nothing new is stored. The raw `matches` list is not persisted, as `picks` is not).
- No switch. `DEAL_FROM_ITEMS` unchanged everywhere.

## Slices

One implementer:
1. `src/rounds/dealt-matches.ts` + unit tests (every refusal row, the derivation, the cap, ASSUMPTION test).
2. `rounds.controller.ts` schema; `rounds.service.ts` wiring (read the matching board for dealt matching Rounds; required; refuse on
   disagreement); e2e in `test/matching-trips.e2e.test.ts` or a new `test/matching-results.e2e.test.ts` (perfect board banks; wrong
   claimed perfect refused; missing `matches` refused; client-mode unchanged; Military with `matches` refused; hint with/without spend;
   replay of a completed Round ignores the body as today).
3. openapi 0.55.0 + `contracts:write` + README note; TASKS row; brief to Unity.

## Gate questions

- senior-lead: required-from-day-one instead of a switch; refuse-on-disagreement (spec) vs log (`picks`).
- backend-expert: reading the board inside the locked completion transaction; schema bounds; 16 KB.
- game-domain-expert: `attempts` convention; hint rules (one per Round, needs a spent hint, never on a matched pair); ignored drags not
  being elements.

## Gate (2026-12-10, binding; wins over the text above)

- **G1 Board read.** Next to the Military `readDealtFlight` (rounds.service.ts:290), inside the transaction after the Round lock:
  `MATCHING_MODULES.includes(round.module) ? (await readMatchingBoards(tx, trip.id))?.[round.flightNumber - 1]` with a deck present.
  Gated on the module list, **not** `dealsMatching` (the switch): an open Trip that holds a deck stays checked if `DEAL_FROM_ITEMS` is
  later unset. A plain SELECT of an immutable row, no extra lock. A deck that exists but has no board at `flightNumber - 1` is a server
  fault (throw), not client mode.
- **G2 Refusals keep the Round open.** Every new refusal is `invalid_facts` returned before any write, so the Round stays open and a
  corrected resend banks (e2e asserts it). The completed-Round replay (rounds.service.ts:235-260) runs first and ignores the body, including a
  missing or bad `matches`; zod still rejects a malformed body. Tested.
- **G3 Cross refusals.** `matches` with no board (client mode, Military) and `picks` on a matching Round are both refused. A dealt matching
  result without `matches` is refused. `dealtFlightRefusal` is not called for matching.
- **G4 Hint.** `hintSpent` = the Round's server `hintUsed` only (Unity spends through `/v1/rounds/{id}/hint` before revealing,
  TripSession.cs:294-307; one hint per Flight, TripProfiles.cs:13). A hint element with `hintSpent` false is refused. `hintSpent` is
  necessary, not sufficient: Unity can spend and then reveal nothing (board already complete, TripSession.cs:302-303), so the expected
  `usedHint` is `hintElement || round.hintUsed`, and the body's `usedHint` must equal it. Banking uses that value. The server does not
  check that the hint names the first unmatched pair (`TryRevealPair` takes the lowest left slot of a shuffle the server cannot see).
- **G5 Disagreement refused, unlike `picks`.** §0a binds it (server-dealt-matching.md:69); `picks` predates it and logs only. Each
  refusal is logged with the field name (client/derived). `timeRemainingFraction`, `answerMs` and expiry are not derived and keep their
  existing checks; an expired Round never banks.
- **G6 Pages.** Off-page drags are Ignored in Unity (MatchingRound.cs:116) and never sent. The server does not model pages. A 5-pair board
  is one page (MatchingRound.cs:79). ASSUMPTION test for that.
- **G7 Partial boards.** An unfinished board (timeout, give-up) derives `finished=false`, `attempts=errorCount`. An empty `matches` is
  accepted (finished false, nothing wrong) and does not trip "required". Tested.
- **G8 Body size.** Pair ids are the IATA code (ATC) or the callsign text (Call Sign, up to `MAX_PAIR_TEXT` 80). An element can be ~200
  bytes, so 300 do not fit the 16 KB default. `POST /v1/rounds/:id/result` gets its own `express.json({ limit: "64kb" })` in
  app.setup.ts, before the default parser (as the 160 KB coverage import). Element ids are strings 1..80. Test: 300 max-length elements
  accepted by the parser; 301 is 400.
- **G9 Tests also:** hint on a matched pair, two hint elements, each of the four disagreement fields, concurrent double submit banks once,
  existing matching e2e tests that submit dealt results without `matches` are found and updated. Test name:
  `ASSUMPTION: matching attempts follow Unity's errors + finished (backend B6 open)`.
- **G10 Version.** Next minor (0.55.0 if this lands first). No migration.
- **G11 Docs.** TASKS row and the Unity brief say switch-on is blocked until Unity sends `matches`; the brief uses Flight (backend Round) and
  Trip (backend Flight Segment).
## Change 2026-12-11 (Unity review, API 0.57.1)

The hint route has no idempotency key, so a hint can be spent while its response is lost; the client then sends `usedHint: false` with no
hint element, and the G4 rule refused every resend (the Flight could never bank). Now: with a spent hint and no hint element, `usedHint`
`false` or `true` is accepted; the Round still banks as hinted (`hintElement || round.hintUsed`, no Perfect). `usedHint: true` with no element
and no spent hint stays refused; with a hint element it must be `true`. The 300-link cap stays (unreachable on the 35 s clocks).