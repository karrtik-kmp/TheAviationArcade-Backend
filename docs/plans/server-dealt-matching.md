# Plan: server-dealt ATC Match and Call Sign Match (M-MX), API 0.54.0 / migration 0048

Status: **gated 2026-12-10** (senior-lead, backend-expert, game-domain-expert: all approve with changes; §0a binding, overrides the rest). User answers pending (§0a). Base main 41014d7 (API 0.53.0, migration 0047).

This wave takes **API 0.54.0, migration 0048**. The gated Identifier S2 (`server-dealt-identifier.md` §0) also wanted 0048; it renumbers to 0052 (0049 is T47's, 0050 is T51's marketplace staff edit, 0051 is T58 leaderboards) and the next free minor when it is unblocked.

Same shape as [server-dealt-trips](server-dealt-trips.md), [server-dealt-identifier](server-dealt-identifier.md) and [code-search](code-search.md). Design: [releases-and-dealing](../design/releases-and-dealing.md) §4, §9 row M-MX (departure recorded in §2.4).

Root rule (`../../CLAUDE.md`): **use only client-supplied content. Never invent groupings, names or credits.**

Vocabulary: a backend Round = a Unity Flight; a backend Trip = a Unity Flight Segment (ADR-0007). A "board" is one matching Flight.

## 0a. Gate fixes 2026-12-10 (binding; override the sections below)

**Delivery preconditions.** Delivery stays OFF until all of these hold:
- U-1 is answered.
- U-2 is answered.
- Unity decodes `matchingBoards`.
- **A perfect matching Round can be verified.** Perfect Rounds pay +50 SP and +50 Miles, plus streak and Perfect Manifest bonuses (points-progression.md). With no tap order, the server cannot refuse a claimed zero-error Round. That breaks "the server computes every award", so a derived `matches` fact must exist before delivery, and the Unity tap-order question is blocking.

**Rulings.**
- **G1 Superseded 2026-12-17:** Josh set ATC at 5 pairs per round at every rank, so the 5-pair boards below are the rule, not a stopgap. Kept for the record: **The 12-02 ruling is unmet, not unmeetable.** The 12-02 ruling sets ATC at 5/10/15 pairs, shown a page of 5 at a time (SRS OI-34, MG-MOD-05). This wave deals 5-pair boards only, as a dark stopgap. Do not claim the ruling is wrong.
  - U-1 has three options:
    - (a) join the sheet's own `Source Round` parts 1 and 2 for First Officer and Captain at 10. The grouping is client-defined. The 57 clashing groups are skipped.
    - (b) "page of 5": a 10- or 15-pair board is 2 or 3 stored 5-pair rounds of that rank, shown one page at a time.
    - (c) 5 everywhere, which updates the ruling and the SRS.
  - The ASSUMPTION test reads "5 pairs because the master holds only 5-pair rounds; the 12-02 ruling is unmet".
- **G2 Timers.** The 2026-10-30 ATC table (35/30/25/20/20 s, bonus windows 15/15/10/5/10 s) is client-supplied. Carrying it on the server is an open decision (U-2), not a rejected one, and the speed bonus depends on it. Never send the Call Sign Check Airman and Chief Pilot clocks: Unity tags them Derived and Unspecified (TripProfiles.cs:90,92).
- **G3 Typed mode.** Typed mode is specified, not ambiguous: points-progression.md:89 and SRS MG-MOD-05 call for manual code entry at Check Airman and Chief Pilot (TripProfiles.cs:71-73). It is unbuilt. J-3 asks only whether alternate valid codes are accepted for ambiguous labels. The server sends no answer-mode field and no alternate-code list.

**Build rules.**
- **G4 `MAX_ROWS`.** Raise it globally to 7000. The zip-bomb bounds stay the 25 MB unpack cap and the entry cap.
  - Derive `test/xlsx.test.ts:98` (`A${MAX_ROWS+1}`) and `:117-118` (`AX${MAX_ROWS}`) from the constant. `xlsx.test.ts` joins M1.
  - Add a test that a 7001-row sheet is refused by both the scanner and the row check.
  - Drop the README/ARCHITECTURE "5,000 rows" claim: the text does not exist.
- **G5 Data read after the draw.** It repeats the module, approved, rank and version-equality predicates (as `trip-deck.ts:53-66`) and stores `itemVersion` from that read.
  - A mismatch or an invalid row opens the Trip in client mode, warned once per module+rank.
  - Test: a row retired or rank-edited between the two reads.
  - Document the trade-off: one bad row in a 750-row pool sends ~1.3% of opens to client mode. That is acceptable only because import and edit validate.
- **G6 Draw identity.** Pin the matching draw to a literal expected id list. Test that `/v1/content/{atc-match,call-sign-match}/trip-coverage` stays 404. Do not add the modules to `DEAL_POLICY` or `GRID_DEAL_POLICY`.
- **G7 Open and replay paths (M2).**
  - Add `readMatchingBoards(tx, tripId)` (`format === "matching.v1"`, else undefined). Call it on replay and open, and wire it into `mode`, the `Dealt` type and `trips.controller.ts:141`.
  - Gate on `module ∈ {atc-match, call-sign-match}` plus the switch. Do not generalise `dealsDeck`: Code Search stays exactly `module === "code-search"`.
  - Tests:
    - replay after the switch is turned off still returns the stored deck;
    - Military and Code Search bodies have no `matchingBoards` key;
    - `DEAL_FROM_ITEMS=code-search,atc-match` leaves Code Search output byte-identical;
    - `picks` on a matching Round is 400 `invalid_facts`.
- **G8 Fixture owner.** `src/trips/trip-open-fixture.ts` (`renderTripOpenMatchingJson`) and `contracts/README.md` join M3. The fixture is built through the service's own mapper (`deckToMatchingBoards`).
- **G9 Rank edit.** Matching has no `validateItem`. The id-prefix check runs at import only, and a rank-edited item may no longer match its prefix (documented). Add a test.
- **G10 Migration 0048.**
  - The meta snapshot and journal are generated by drizzle-kit, not hand-written.
  - Rollback is forward-only: once a `matching.v1` row exists, the CHECK cannot narrow, and the 0030 trigger blocks deck deletes.
- **G11 Large re-import.** The 6,001-row e2e includes a full-update re-import and asserts it finishes within the request budget. If it doesn't, batch the updates (`UPDATE ... FROM (VALUES ...)`).
- **G12 Seed and jsonb.**
  - `flightNumber` is 1-based (as `readDealtFlight`).
  - The replay-mapper test uses a real Postgres jsonb write and read, not `JSON.parse(JSON.stringify())`.
- **G13 Verification.**
  - M2 is verified by: unit, config, migration-0048, schema-parity, and the Military and Code Search guards. openapi parity goes green in M3.
  - Before M3 edits, check whether `OpenedTrip` is `additionalProperties: false` and the `api.test.ts` count (R9).
  - Record the loss of staged release and rollback in TASKS Decisions. A matching module never turns on `contentVersion` or the 409 flow while the switch is its only path.

**Future `matches` fact (not in this wave; agreed with Unity 2026-12-10, pinned here for its own slice).**
- Shape: `matches: [{left, right, hint?: true}]`, optional on the Round result and ordered by time.
- One element = one completed link attempt. Correct attempts are included.
- Identical wrong elements may repeat, because a wrong attempt locks nothing (MatchingRound.cs:108-149).
- A Reveal Pair hint is one element with `hint: true`. It never covers an already-matched pair.
- Derived from the list: `errorCount`, `attempts`, `finished`, `usedHint` and `perfect`.
- Refused: an id that isn't on the board, a pair matched correctly twice, any element after completion, and sent v1 facts that disagree with the derived ones.
- **Cap: 300 elements** (Unity option a). That is 8+ links per second over the longest 35 s clock, which no player reaches. 300 elements of the longest callsign ids (~43 bytes each) stay under the 16 KB JSON body limit (`app.setup.ts:145`). Over 300 is 400.

**Defaults taken (no user question).** U-4: dev switch only, production unset. U-5: global 7000. U-7: 0048 / 0.54.0, and Identifier S2 becomes 0052 (0050 went to T51 on 2026-12-14, 0051 to T58 on 2026-12-16). U-8: own rank only.

**User answers 2026-12-10 (binding).**
- **U-1:** ask Josh first. Build 5-pair boards dark and change nothing about 10/15 until he answers J-1.
- **U-2:** not yet. The server sends no timers this wave, and Unity keeps its table. Carry it later, once Josh confirms it is final and gives the Call Sign clocks (J-4).
- **U-3 (withdrawn 2026-12-17: N3, Josh, "No typing. Choosing from options at every rank", ATC and Call Sign; Unity ATC uses line-draw at Check Airman and Chief Pilot, 86cdd57):** typed mode was a **delivery precondition**. Matching delivery does not switch on until typed mode is built for ATC Check Airman and Chief Pilot. That needs its own Unity and Backend plan after J-3.
- **U-6:** yes. After the build is verified locally, the two masters may be imported into hosted dev. No deploy and no switch change.

## 0. Pending gate (what the gate must decide)

Nothing is built before the gate. If it passes, M1 then M2 then M3 are built dark: **delivery stays off** (`DEAL_FROM_ITEMS` unset everywhere) until Unity's decoder exists and U-1 and U-2 are answered.

Ask of each reviewer:
- **senior-lead:** the departure from the release store (§2.4), the shared `MAX_ROWS` raise (D-8), the three-slice cut.
- **backend-expert:** Military and Code Search byte-identity (§5 guards), the deck draw (D-4), replay and idempotency (D-5), migration 0048.
- **game-domain-expert:** 5 pairs at every rank against the 12-02 ruling (U-1), result facts (§2.6), typed mode (§2.8).

Dark until answered: delivery (U-1, U-2, U-4, Unity decoder); 10- and 15-pair ATC boards (U-1); timers (U-2); typed mode (U-3); a `matches` result check (Unity); `leftPhoto` (no photos exist).

## 1. Scope

**In**
- Two content modules, `atc-match` and `call-sign-match`: import of the client masters as delivered, export, list, edit (rank only), retire. One item = one stored round.
- `matching.v1` deck stored at Trip open; `matchingBoards` on `POST /v1/trips` (whole deck, WB-5); replay returns the stored deck.
- Migration 0048 (`trip_decks` format CHECK).
- Config: `DEAL_FROM_ITEMS` accepts the two modules (dev switch, off by default).
- `MAX_ROWS` 5000 to 7000 (the ATC master is 6,001 rows).

**Out (named, so nobody adds them)**
- Release store, `RELEASE_MODULES`, `contentVersion` for matching, manifest change (the manifest stays byte-identical).
- 10- and 15-pair ATC boards, and any assembled or merged board (§2.2).
- Server timers (`durationSeconds`, bonus windows) (§2.7).
- Typed mode; a `matches` / tap-order result check (§2.6, §2.8).
- `leftPhoto` / thumbnails; Tail, Airport, Identifier (their own plans).
- `trip-coverage` for these modules (stays 404; counts are fixed by the sheet).
- Any `src/rules/` change; `dealer.v2.json`, `grid.v1.json`, `trip-open.choice.v1.json` unchanged.
- A demo-pack import or seed script (U-4 of the parent plan: nothing from demo packs).

## 2. Rulings and sources (checked on the files)

### 2.1 What the client delivered (2026-11-15; `docs/Airplane Games/Airplane Games/`)

**`ATC_Match_Master_V2.xlsx`**
- 499,604 bytes, 14 zip entries, 3.26 MB unpacked.
- Sheets: `All Rounds` (6,000 rows, 15 columns) and `Level Guide`.
- Header: `Round ID, Difficulty Level, Level Rank, Source Round, Source Part, IATA 1, Airport / City 1 ... IATA 5, Airport / City 5`.
- Rounds per level: Trainee 750, First Officer 2000, Captain 1500, Check Airman 750, Chief Pilot 1000.
- Ids `ATM-TR|FO|CA|CK|CP-NNNN`: 6,000 unique, none blank.
- Per round: 5 distinct IATA codes (all `^[A-Z]{3}$`) and 5 distinct labels, also case-insensitively.
- 0 duplicate rounds, 801 airports, no photo columns.
- Level Guide says "Pairs Per Round 5" at every rank. Its notes say:
  - the original First Officer and Captain 10-pair rows were divided into two 5-pair rounds (`Source Round` and `Source Part` 1 or 2 keep the origin);
  - pair assignments were redistributed in 31 source rows;
  - all edits are documented on a Corrections sheet. **There is no `Corrections` sheet in the file.**

**`Call_Sign_Match_Master.xlsx`**
- 249,758 bytes, 11 zip entries, 2.66 MB unpacked.
- Sheets: `All Rounds` (3,750 rows, 13 columns) and `Level Guide`.
- Header: `Level, Level Rank, Round ID, Callsign 1, Airline 1 ... Callsign 5, Airline 5`.
- 750 rounds per level. Ids `CSM-TRN|FO|CAP|CHK|CHP-NNNN`, all unique.
- Each row is one complete matching round of five callsign-airline pairs.
- 0 incomplete rounds, 0 duplicate rounds, 0 conflicting mappings: 111 callsigns map 1:1 to 111 airlines.
- Distinct callsigns per level: 30 / 51 / 71 / 91 / 111.

**Stale docs:** both masters are stale in `docs/content-sources.md` ("Google Sheets, 5 (one per rank)") and in `PROJECT_STATE.md`; M3 corrects them. Whether V2 supersedes the old per-rank Google Sheets is a client question (J-2).

### 2.2 Whole rounds, not pairs: deal a stored round as-is (decided)

Every row is a finished 5-pair round, levelled by the client. Dealing one stored round as one board needs no invented grouping. **Assembling** boards (joining rounds into 10 or 15 pairs, or mixing pairs across rounds) would invent a grouping the sheet does not define, which the root rule forbids.

**The 12-02 ruling cannot be met.** It reversed OI-34, making ATC 5/10/15 pairs, and TASKS row 9 asked this plan to define a 10/15 build rule. This content can't supply it:
- the master never holds more than 5 pairs per round;
- the longest original row was 10 pairs, and no 15-pair source exists;
- the client's own answer to OI-34 and the Flight Manual both say "five airports".

**Default: 5 pairs at every rank, both modules.** Unity accepts it (`AtcMatchContent.IsBoardSize(5)` is true).

The one grouping the sheet does define is `Source Round` parts 1 and 2, the original 10-pair row (1,750 groups). Joining them would give 10-pair First Officer boards, but 57 of the 1,750 groups repeat a code or label across the two parts, and `MatchingBoardDefinition` refuses such a board. **Not built**; kept as the option under U-1. 15 pairs have no sheet-defined source and need a user-supplied rule.

### 2.3 Import path

**Mapping and import**
- New mappings live in `src/content/modules/matching.ts`, registered in `content-modules.ts`.
- `keyIsId`: the sheet's Round ID is the item id. `formatId` returns undefined; `idNumber` is the last four digits.
- The client file imports as delivered, with no conversion script. The first worksheet is `All Rounds`. The header is found in the first 10 rows by `round id` plus `iata 1` (ATC) or `callsign 1` (Call Sign).
- Rank comes from the Level column through `rankFromDisplayName` (for ATC, the column is `Difficulty Level`).
- Row errors:
  - an unknown level;
  - a bad id shape;
  - an id prefix that doesn't match the level (as Code Search does);
  - `Level Rank` not equal to the rank's position 1..5;
  - any `validatePayload` problem.

**Payload** `{ pairs: [{ left, right } x5] }`
- ATC: left = `Airport / City n`, right = `IATA n`.
- Call Sign: left = `Callsign n`, right = `Airline n`.
- `Source Round` and `Source Part` are not stored; a later 10-pair option would re-import them.

**`validatePayload`** (the one validator, also used by edit):
- exactly 5 pairs;
- each side trimmed and non-blank, at most 80 characters;
- lefts distinct and rights distinct (trim, case-insensitive). That is Unity's constructor rule, so the server never sends a board Unity refuses;
- ATC right matches `^[A-Z]{3}$`;
- text is kept exactly after trim, accents included: "São Paulo" is stored as the sheet writes it.

**Size cap**
- The 5 MB upload cap (`MAX_UPLOAD_BYTES`) is not the limit: the files are 0.5 MB and 0.25 MB. The unpack caps (25 MB, 100 entries) are fine too.
- **`MAX_ROWS` 5000 is the limit.** ATC has 6,001 rows and is refused with 400; Call Sign (3,751) passes. D-8 raises the one constant to 7000.
- Splitting the sheet by level is not an option: a client sheet is authoritative, and a partial upload retires the other levels.

**Export and re-import**
- Admin export: `Id | Version | Level | <the ten pair columns in the client's wording> | Status`.
- Re-import follows `client_answer_not_editable`, as for the other modules.

### 2.4 Release store or dev switch: dev switch (decided, departs from design §9 M-MX)

The design routed M-MX through the release store ("after R4"). That does not fit:
- `content_release_items` has `media_id`, `media_version` and `photo_sha256` NOT NULL, a media foreign key and a UNIQUE per photo. Matching items have no photos.
- Joining `RELEASE_MODULES` would pull in a choice-shaped spec (readiness, Card key, credit, preparation). It would also edit `release-store`, `release-deck`, `active-release` and `rounds.service`, the Military hot path.
- Membership would make the manifest `contentVersion` non-null and start the 409 `content_version_mismatch` flow for a module with no release.

What is lost: staged activation and rollback. That is acceptable, for two reasons:
- the deck is stored at open, so an open Trip never changes;
- the content is one immutable client master, replaced only by a confirmed re-import.

If staff later need staged releases for matching, that is its own plan (nullable media on the item table).

So this takes the Code Search path:
- `DEAL_FROM_ITEMS` lists the module;
- Trips deal from approved `content_items` at open;
- production leaves the switch unset.

### 2.5 Deck and replay

The `matching.v1` deck is stored in `trip_decks` with the Trip row and never changed:
- replay with the same Idempotency-Key returns the stored deck;
- a new key draws a new deck;
- a later import, retire or edit changes nothing already stored, because the deck copies the pair text.

### 2.6 Result facts: what the server can check

Rounds on a matching Trip stay on the v1 facts.

Checked:
- `attempts >= errorCount`;
- `answerMs` within 2 s of the server's own issue-to-result time;
- the minimum Round time;
- Round and Trip expiry;
- `aircraftKey` null (the existing rule for every module but the two Identifiers).

Not checkable:
- Unity's wrong matches are unbounded and retryable (`MatchingRound.TryMatch`);
- a Reveal Pair hint matches one pair with no error;
- Unity sends no tap order and has no matching `attempts` rule.

So there is no `errorCount` or `attempts` bound for matching, and no board-specific check.

`rounds.service.ts` is not edited: `isReleaseModule` is false for these modules, so the Military branch never runs.

A future `matches` fact (ordered pair-id taps, derived like `picks`) is named, not built, and waits on Unity.

### 2.7 Timers (U-2 of the parent plan, WB-1)

The server **omits** `durationSeconds`:
- Unity's `MatchingBoardWire.durationSeconds` is a plain float, so an absent value reads as 0.
- `MatchingBoardDefinition` refuses a non-positive duration.
- So Unity's new decoder must substitute its `TripProfiles` clock before building the board (a Unity question).

There is evidence that a client timer table exists:
- Unity commit `ffde163` (2026-11-02) applies "the client's 2026-10-30 rank table" for ATC: 35 / 30 / 25 / 20 / 20 s, with bonus windows 15 / 15 / 10 / 5 / 10 s.
- The same commit says `/v1` boards keep the old rule "until the backend carries the table".
- This contradicts the Backend design note that no client timer ruling exists, so it is a user question (U-2). Nothing is sent until it is answered.

Call Sign Check Airman and Chief Pilot clocks are tagged Derived and Unspecified in Unity, so they cannot be sent at all.

### 2.8 Typed mode

Unity profiles ATC Check Airman and Chief Pilot as 5-pair `AnswerMode.Typed`: type the IATA code, 100% accuracy. It is not built, and those ranks play line-draw on Captain's board. The server is mode-agnostic: same boards, no answer-mode field.

**Content risk for typing:** label to code is not a function across the sheet. 40 labels map to more than one code: Chicago ORD/MDW, London LHR/LGW/LTN/STN/SEN, Tokyo NRT/HND, Dallas, Houston, Paris and others.

Rounds holding an ambiguous label:

| Rank | Rounds |
|---|---|
| Trainee | 645 / 750 |
| First Officer | 1629 / 2000 |
| Captain | 1090 / 1500 |
| Check Airman | 318 / 750 |
| Chief Pilot | 434 / 1000 |

Line-draw is safe, because both sides are shown. Typing "MDW" for "Chicago" would be marked wrong. This is a question for Josh and Unity, not a Backend build.

### 2.9 Photos

Neither master has photos, so `leftPhoto` / `leftImageUrl` is omitted. Unity's ATC thumbnails are a bundled mapping, not server content.

## 3. Design

### 3.1 Decisions

| # | Decision | Why |
|---|---|---|
| D-1 | Two mappings (`atc-match`, `call-sign-match`) over one shared validator, `src/content/matching-boards.ts`: the payload shape, the id regexes (`ATM-(TR\|FO\|CA\|CK\|CP)-\d{4}`, `CSM-(TRN\|FO\|CAP\|CHK\|CHP)-\d{4}`) and `rowToMatchingBoard(module, row)`. | Code Search precedent (`grid-boards.ts`). |
| D-2 | Orientation and pair id. ATC: left = label, right = IATA, `pair.id` = the IATA code. Call Sign: left = callsign, right = airline, `pair.id` = the callsign as written. | Matches `MatchingPair(code, city, code)` and `CallSignContent` (`row.telephony, row.airline`); Unity requires distinct non-blank ids. ASSUMPTION; Unity to confirm. |
| D-3 | Dev switch: `DEAL_FROM_ITEMS_MODULES` gains the two modules; `dealsMatching(module, list)` lives in the new `src/trips/matching-deck.ts`. `trip-deck.ts` (Code Search) is not edited. | §2.4. |
| D-4 | Draw: select `(id, version)` of approved rows at the Trip's rank and sort by `compareIds`. Call `drawGridBoards(pool, rank, tripId)` unchanged: partial Fisher-Yates, own rank only, and fewer than 10 at the rank deals nothing. Then read `data` for the ten drawn ids only and validate each. A drawn row that no longer validates, or a pool under 10, opens the Trip in client mode, logged once per rank as Code Search does. | The draw needs only ids, so there is no board memo. The rule is already pinned by `grid.v1.json`, so the draw needs no new contract. |
| D-5 | Stored element `{ itemId, itemVersion, board: { id, seed, pairs: [{ id, left, right }] } }`, with `seed = fnv1a(tripId + ":" + flightNumber) & 0x7fffffff`. Wire boards are rebuilt in Unity's key order, because jsonb loses key order. | Replay returns exactly the stored deck. The mask keeps the seed a non-negative C# int. |
| D-6 | Wire: root `matchingBoards: MatchingBoard[10]` (Code Search precedent), `mode: "dealt"`, `release: null`. Board `{ id, seed, pairs: [{ id, left, right }] }`; `durationSeconds` and `leftImageUrl` are reserved and omitted. | Unity's `MatchingBoardWire` (`ApiWireModels.cs:112-126`). The brief's `boardId` and `leftPhoto` are descriptive; the decoder class says `id` and `leftImageUrl`. |
| D-7 | Round routes and `src/rounds/**` unchanged. | §2.6. |
| D-8 | `MAX_ROWS` 5000 to 7000 in `src/content/xlsx.ts`. It is one constant, which the scanner, the row check and the messages all read. The "5,000 rows" text in the README and ARCHITECTURE follows in M3. | ATC is 6,001 rows. U-5. |
| D-9 | Migration 0048: `trip_decks_format_check` becomes `IN ('grid.v1','choice.v1','matching.v1')`, and `DECK_FORMATS` gains `matching.v1`. No data change; the 0030 trigger is unaffected. | As 0041 did for `choice.v1`. |

## 4. Contract and API version (0.54.0)

The change is additive:
- `POST /v1/trips` (201 and 200) gains the OPTIONAL root `matchingBoards`, present only for a matching Trip dealt from items.
- The importable modules widen to `atc-match` and `call-sign-match` (openapi lines ~3240, ~7720, ~8391). `trip-coverage` still answers 404 for them.
- A new golden fixture, `contracts/trip-open.matching.v1.json`, is built from a synthetic `FIXTURE-` pool with a fixed seed.
- The changelog entry says: no timer, no photos, 5 pairs, and the dev switch is off by default. It also states the Round/Flight vocabulary mapping.
- `dealer.v2.json`, `grid.v1.json` and `trip-open.choice.v1.json` regenerate with no diff.

## 5. Tests

**Unit**
- `matching-boards`:
  - valid ATC and Call Sign rows;
  - 4 or 6 pairs refused;
  - a blank side;
  - a duplicate left or right (case-insensitive);
  - a non-IATA right;
  - an id and level prefix mismatch;
  - a `Level Rank` mismatch.
- `matching-mapping`: sheet parse (client header and admin header), export round trip, header found on row 1, and a file with both worksheets reads the first.
- `matching-deck`:
  - the deck equals `drawGridBoards` over the pool;
  - ten distinct board ids;
  - the seed recipe;
  - the wire key order;
  - the replay mapper deep-equals the open mapper after a jsonb round trip.
- `xlsx`: `MAX_ROWS` is at least 6001, and MAX_ROWS+1 is still refused (the existing test).
- Real files, when present (skipped otherwise, like the Military test):
  - ATC: 6,000 rows, by level 750 / 2000 / 1500 / 750 / 1000;
  - Call Sign: 3,750 rows, 750 per level;
  - every row validates;
  - ids are unique;
  - there are no photo fields.
- Config: `DEAL_FROM_ITEMS=atc-match,call-sign-match` is accepted and de-duplicated; an unknown name is refused with a message that doesn't echo the value.

**ASSUMPTION tests** (name starts `ASSUMPTION:`)
- a stored round is dealt as one board, never assembled (each board's pairs equal one stored row);
- boards have 5 pairs at every rank (the 12-02 ruling is not applied; U-1);
- the server sends no `durationSeconds` on a matching board (U-2);
- ATC left is the label and right the IATA code; Call Sign left is the callsign and right the airline (D-2);
- a pair id is the IATA code (ATC) or the callsign (Call Sign);
- a board is dealt from its own rank only;
- the seed is `fnv1a(tripId:flightNumber)` masked to a non-negative int32;
- a dealt matching Round takes the v1 facts only, with no board bound and `aircraftKey` null;
- a drawn row that no longer validates, or fewer than 10 rounds at the rank, opens the Trip in client mode;
- the two Source Round parts are not joined;
- sheet text is stored exactly after trim (accents kept).

**e2e**
- `test/matching-content.e2e.test.ts`:
  - import a synthetic 6,001-row ATC sheet and a 3,751-row Call Sign sheet (dry run, then apply with the plan hash);
  - list, export, rank edit, retire, restore;
  - a re-import with changed text asks for confirmation;
  - a partial sheet retires the rest, which is why D-8 is global.
- `test/matching-trips.e2e.test.ts`:
  - with the switch on, Trip open gives 10 distinct boards and `mode: "dealt"`;
  - the same key replays the same deck, and a new key draws a new deck;
  - a re-import between open and replay changes nothing;
  - the switch off gives client mode, and under 10 rounds at the rank gives client mode;
  - Round issue and close on a dealt Trip with v1 facts bank as in client mode;
  - a non-null `aircraftKey` is 400.
- `test/migration-0048.e2e.test.ts`, and `schema-parity` for the widened CHECK.

**Guards (Military and Code Search byte-identical)**
- These must pass:
  - `military-releases.e2e`;
  - `military-dealt-trips.e2e`;
  - the pinned `release-content-version` test;
  - `code-search-trips.e2e`;
  - `code-search-content.e2e`;
  - `contracts.test.ts`;
  - `openapi.e2e`;
  - `api.test.ts`, with the route count unchanged (no new route).
- `npm run contracts:write` must change only the new fixture.
- The slice review fails if a slice edits `src/content/releases/**`, `src/trips/{release-deck,active-release,trip-deck}.ts`, `src/rounds/**` or `src/rules/**`.
- `rules-sync` is not triggered.

## 6. Slices and file ownership

| Slice | Owner | Files (exclusive) | After |
|---|---|---|---|
| M1 content | Sonnet | `src/content/matching-boards.ts` (new), `src/content/modules/matching.ts` (new), `src/content/content-modules.ts`, `src/content/xlsx.ts`, their unit tests, a synthetic fixture | gate |
| M2 storage, deal, open | Sonnet | `src/db/schema.ts`, `src/db/enums.ts`, `drizzle/0048_*`, `src/trips/matching-deck.ts` (new), `src/trips/trips.service.ts`, `src/trips/trips.controller.ts`, `src/config/config.module.ts`, `.env.example`, the README env table, `test/migration-0048.e2e`, `test/schema-parity*`, the config test | M1 |
| M3 contract, e2e, docs | Sonnet, plus Haiku for mechanical rows | `docs/openapi.yaml`, the version constant, `scripts/write-contracts.mjs`, `contracts/trip-open.matching.v1.json`, `contracts/README.md`, `test/matching-content.e2e`, `test/matching-trips.e2e`, `test/api.test.ts`, `test/openapi.e2e`, `test/contracts.test.ts`. The lead writes `docs/TASKS.md` (row 9 and Decisions), the stale rows in `docs/content-sources.md` and `PROJECT_STATE.md` (the masters are delivered: V2, 11-15), and the `docs/design/releases-and-dealing.md` §9 M-MX row (dev switch, no release store) | M2 |

`openapi.e2e` parity is red between M2 and M3, only because M3 owns `openapi.yaml`. The wave review and the full checks run after M3.

Importing the real masters into any database is an ops step after M1, and needs U-6.

## 7. Risks

- **R1 Military or Code Search regression.** `trips.service.ts` is shared. The edit is an additive branch, and the guards in §5 are the check.
- **R2 Shared `MAX_ROWS` raise.** It moves the zip-bomb scanner's row limit for every module. Mitigation: the unpack and byte caps stay, and the existing over-limit test follows the constant.
- **R3 Dead code.** With the switch off, nothing reaches a player. The e2e tests call the open path with the switch on.
- **R4 Unity can't decode yet.** It can't read `matchingBoards` or handle an absent duration, so delivery stays off until it can.
- **R5 5-pair First Officer and Captain boards.** These differ from Unity's profile `Units` (10 and 15) and from the 12-02 ruling. Mitigation: U-1, and Unity confirming that a 5-pair server board plays.
- **R6 Ambiguous labels (40).** They matter only for typed mode (§2.8).
- **R7 Whole deck at open.** It shows ten boards with their answers, by ruling (WB-5). The pair identity is the answer, so it does not close the trust gap.
- **R8 Numbering.** Renumber if the order changes; Identifier S2 follows this wave.
- **R9 Not checked by the planner:**
  - `content.controller.ts` beyond the trip-coverage gate;
  - the `api.test.ts` count after T26;
  - hosted-dev state;
  - `OpenedTrip` in openapi lines ~10099-10135, in detail;
  - whether `trips.controller.ts` needs more than an additive body field.

## 8. Questions

**User (defaults taken)**
- **U-1 Pair counts.** Default: 5 at every rank. Alternatives:
  - (a) First Officer boards from `Source Round` parts 1+2. The grouping is sheet-defined; the 57 clashing groups are skipped. Not built.
  - (b) A user-supplied rule for 10 or 15. The plan will not invent one.
- **U-2 Timers.** Default: none from the server. Alternative: carry Unity's 10-30 ATC table, which needs a mirrored rules file plus a `speedBonusSeconds` field. Not built.
- **U-3 Typed mode.** Default: server unchanged; Unity plays line-draw until Josh rules (§2.8).
- **U-4 Delivery scope.** Default: dev switch only, production unset. Also: when to switch it on in hosted dev.
- **U-5 Row cap.** Default: raise `MAX_ROWS` globally to 7000. Alternative: a per-module cap (more code).
- **U-6 Hosted dev import.** May the two masters be imported into hosted dev now? They are text only, and inert while the switch is off.
- **U-7 Numbering.** This plan takes 0048 / 0.54.0; Identifier S2 becomes 0052 (0049 is T47's, 0050 is T51's, 0051 is T58's) and takes the next free minor.
- **U-8 Dealing.** Default: own rank only, as Code Search does; lower-rank mixing is not built.

**Josh (through the Unity session's `CLIENT_CONTENT_IMPORT.md`)**
- J-1 Confirm 5 airports per ATC round at every rank (the Flight Manual and the OI-34 answer say so). **Answered 2026-12-17: 5 at every rank.**
- J-2 Does V2 supersede the per-rank Google Sheets? Please send the missing `Corrections` sheet.
- J-3 Typed mode at Check Airman and Chief Pilot: what exactly is it, and how should ambiguous labels (Chicago, London, Tokyo) be handled?
- J-4 Timers per module and rank: is the 10-30 table final, and what are the Call Sign Check Airman and Chief Pilot clocks? **ATC answered 2026-12-17: 35/30/25/20/20 s Trainee to Chief Pilot, final, may be tuned by an app update after playtests. Call Sign Check Airman and Chief Pilot still open.**

**Unity (questions in `CLIENT_CONTENT_IMPORT.md`)**
- Add `matchingBoards` decoding on Trip open (`FlightSegmentEnvelopeWire`).
- Accept an absent `durationSeconds` and use the `TripProfiles` clock.
- Confirm a 5-pair board plays at First Officer and Captain.
- Confirm the pair id and orientation (D-2).
- Is tap order recorded, and how is `attempts` counted for matching? (For a later `matches` fact.)
- Typed mode status.
