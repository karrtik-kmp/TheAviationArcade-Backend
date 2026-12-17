# Plan: import Josh's 2026-12-17 snapshot (wave 12-20)

Status: **gated 2026-12-17: approved with changes** (senior-lead, backend-expert, game-domain-expert); the changes and the user's answers are in "Gate outcome" at the end, which overrides anything above it. Differences: [snapshot-2026-12-17-differences.md](snapshot-2026-12-17-differences.md).

User rulings (2026-12-17, relayed by the coordinator, recorded in root CLAUDE.md and PROJECT_STATE §3):
- The snapshot is the client content of record for every game. Code Search stays on its 11-17 master.
- Every wrong answer is kept, and 3 are drawn at random in every game and rank.
- The 21 Canadian Runway answers stay.
- Ids:
  - Identifier: `ai-aN` in sheet order into an empty module, matched by File Name.
  - Military: matched by File Name, else Original File Name; `mil-a1`…`a33` stable, new rows `mil-a34+`.
  - Tail: `ti-aN`.
- Rows without a photo are skipped with a warning.
- The Identifier `family`, `bodyType`, `engineCount` and `category` are stored.
- Military on hosted dev: the user approved a one-off command. Superseded below by pinned ids, which make it unnecessary; the user
  is told.

Unity's input (12-17): the server draws the 3 wrong answers and keeps 4 options per Flight, because the dealt mappers reject
anything else. Replays must return the same options. `mil-a1…a33` must stay stable (Card `aircraftKey`, bundled photo stand-in).

## Settled design

1. **The server draws 3 of N.**
   - `dealDeck` (`src/rules/dealer.ts:284-289`) already shuffles a copy of `item.wrong` and takes 3. Widen `DealItem.wrong` to
     `readonly string[]` and refuse fewer than 3.
   - With exactly 3, the RNG draws are identical, so existing golden decks stay byte-identical.
   - The deck is already stored with the Trip (`trip_decks.deck`), so replays need nothing new.
   - The wire still carries 4 options.
2. **Identifier natural key = `File Name | Rank`.**
   - Unique in the snapshot (File Name alone: 98 shared photos; File + Answer: 15 collisions; File + Rank: 0).
   - Ids are `ai-aN`, N = the 1-based count of **kept** rows in sheet order into an empty module. No `-k` suffix. Left-out rows
     use no number.
   - A rank change makes a new id and retires the old one. That is acceptable while Cards are not keyed on Identifier.
   - Unity takes ids from the backend export and does not recompute them.
3. **Military pinned ids.**
   - `MILITARY_PINNED_IDS` maps each 11-24 file name to its `mil-aN`: 32 entries, `mil-a7` excluded. It is generated once from
     the 11-24 sheet by the current parser before that parser is replaced.
   - The parser sets `pinnedId` from Original File Name.
   - Hosted dev: the 32 match their stored items. Fresh database: the same ids. New rows get `mil-a34+` in sheet order.
   - The C-17's Original File Name `MA_B1b_102326_1.jpg` is pinned to `mil-a5`, not `mil-a7`. So **no operator command is
     needed**: the import retires `mil-a7` (shown in the dry run, covered by the confirm). The `mil-a7` hold entry in
     `content-holds.ts` is deleted; the mechanism stays.
4. **Planner.**
   - `keyIsId` and `positionalIds` are removed.
   - `naturalKey(data, rank)`.
   - `ParsedRow.pinnedId?`: an unmatched row with a pinned id updates the stored item of that id, or creates it under that id.
     `maxNumber` = the maximum of the stored and pinned ids.

## Payloads (no migration: `content_items.data` and `content_release_items.deal` have no shape CHECKs; `db:generate` confirms)

| Module | Before | After |
|---|---|---|
| Aircraft Identifier | `{answer, wrong[3], sourceFile}` | `{answer, wrong[3..5], sourceFile, family, bodyType, engineCount: int\|null, category}` |
| Military | `{answer, wrong[3], sourceFile, photographer}` | `wrong[3..5]` |
| Runway Identifier | `{answer, wrong[3], sourceFile, names(4), state, size}` | `{answer, wrong[4], sourceFile, names(5)}` |
| Airport Spotter | unchanged | unchanged |
| Tail Identifier (new) | none | `{answer, wrong[3], sourceFile, photographer}` |

Per module:
- **Identifier:** blank wrong answers are dropped. Fewer than 3, or a repeat within the row, leaves the row out with a warning
  (rows 589, 591, 373, 380, 453).
- **Airport Spotter:**
  - `AIRPORT_SPOTTER_CORRECTIONS` is deleted (the 12-17 sheet is the only client layout).
  - A repeated File Name: the first row keeps it and later ones are left out with a warning (row 111).
  - A repeated code within a row is left out (row 152).
  - A code missing from the OurAirports pin (TXL) imports with a warning; the deal label is the bare code.
- **Runway:** a header-on-row-1 reader replaces the positional parser and the old-layout tests.
- **Tail:** a new module mapping. Not dealt yet (no `DEAL_POLICY` entry).

## Contract: API 0.67.0

- The changelog lists:
  - the 12-17 layouts (old layouts answer 400 "header not found");
  - the new payloads and export columns (client wording: Rank, Incorrect Answer N, File Name);
  - Tail import and export (200, was 404);
  - the 3-of-N draw.
- `trip-open.*` and `catalog` are unchanged.
- `dealer.v2.json` adds a `wide-wrong` pool (4-5 wrong answers) with cases. Existing cases stay byte-identical. Open gate
  question G-1: new cases in v2, or a `dealer.v3`?
- **Unity must change:**
  - the client-mode dealer mock: shuffle all N, take the first 3, match the new cases;
  - the importers: 12-17 headers, 3-5 wrong answers, ids from the backend, the same left-out rows;
  - a name fallback for TXL.
- **Admin must change:**
  - variable-length wrong answers;
  - the Identifier `family`, `bodyType`, `engineCount` and `category`, read-only;
  - Runway without state or size, with 4 wrong answers;
  - whole-item saves that send `data` back verbatim (otherwise 422 `client_answer_not_editable`);
  - Tail in the module picker;
  - the new export column names.

## Slices (file ownership)

| Slice | Files | Tests |
|---|---|---|
| S0a planner | `content-module.ts`, `import-plan.ts`, `content-item-edit.service.ts` | `import-plan.test.ts`: pinned id, rank-aware key, a re-run is all unchanged |
| S0b dealer (`rules-sync` check against Unity) | `src/rules/dealer.ts`, `dealer-fixture.ts`, `deal-items.ts`, `release-deck.ts`, `release-rules.ts` | `dealer.test.ts`, `release-deck.test.ts`, `contracts.test.ts` |
| S1 Identifier | `modules/aircraft-identifier.ts` | mapping and e2e |
| S2 Military | `modules/military.ts` (+ the generated pinned table), `content-holds.ts` | mapping, `military-*.e2e` |
| S3 Airport Spotter | `modules/airport-spotter.ts` | mapping, e2e |
| S4 Runway | `modules/runway-identifier.ts` | `runway-identifier.test.ts`, `runway-import.e2e.test.ts` |
| S5 Tail | new `modules/tail-identifier.ts`, `content-modules.ts` | new mapping test |
| S6 docs and seed | `docs/openapi.yaml`, `demo-seed-sources.ts`, `docs/TASKS.md`, README | openapi e2e |
| S7 integration | new `test/snapshot-2026-12-17.test.ts` | the real files (skipped when absent); the kept-row counts below; each sheet imported twice, the second run all unchanged |

- S0a and S0b first, in parallel. Then S1-S5 in parallel, then S6 and S7.
- Fixtures are in-memory rows. The e2e tests write their .xlsx with `xlsx.ts`, so no binary fixtures are committed.
- Every module slice has a re-run test: an added row creates, a changed row updates, a dropped row retires.
- Kept-row counts expected in S7: Identifier 921, Military 194, Airport Spotter 351, Tail 401, Runway 500.
- Verification:
  - `npm run typecheck`;
  - `npm test`;
  - the slice e2e files;
  - `npm run db:generate`: no changes;
  - `npm run contracts:write`: the diff is only the new dealer cases.

## Risks and open questions for the gate

- **G-1** Do new dealer cases fit in `dealer.v2`, or does this need `dealer.v3`? The contracts README says a change in what a
  policy means is a new file.
- **G-2** Legacy Identifier items on hosted dev are keyed by file stem, so the import retires them, and new ids continue above
  their highest number rather than starting at `ai-a1`. Starting at `ai-a1` would need a permanent deletion on dev (the user's
  explicit yes, audited). How many there are is unchecked; the user runs a read-only count.
- **G-3** Airport Spotter rows 110 and 111 (first one wins): if Josh fixes row 110 instead of 111, row 111 takes over the stored
  item. Ask Josh which row is right.
- **G-4** The root CLAUDE.md rule "Military = the 33-row 11-24 sheet" is updated by root (ruling 8).
- The one-off dev command the user approved is replaced by the pinned ids (design point 3). The user is told.

## Gate outcome (2026-12-17)

### User's answers

- **U-1 Identifier ids.**
  - Before the first snapshot import, the legacy Identifier items on hosted dev are permanently deleted. This is an audited
    operator command that the user runs; it is not reversible.
  - After that, ids start at `ai-a1` in every database, and a fresh database gives `ai-a1`…`ai-a921`.
- **U-2 Shared photos.**
  - One photo may serve several questions; rows 110 and 111 both import. This supersedes the 10-28 "never guess" ruling for
    rows whose File Name, Rank and Correct Answer are all the same.
  - Rows 110 and 111 (DFW, First Officer, same file) differ only in their wrong answers, so no key separates them. Such rows
    are paired with stored items in order: sheet order against stored id number.
- **U-3 TXL.** Row 267 is imported but held out of play by a `CONTENT_HOLDS` entry until Josh answers. "TXL name fallback" is
  dropped from the Unity list.
- **U-4 Military Cards.** One Card per answer: the new Military rows become Cards at the next clipper-cards publish. Publishing
  stays a staff step. New keys get no aircraft tags, and none are drafted.
- **U-5 Boeing spelling (user, 2026-12-17).** The Identifier importer keeps correcting Josh's "Boing" to "Boeing" (about 11 cells in the 12-17 sheet), an approved correction. Unity's 12-17 importer must apply the same fix so the labels match.

### Required changes (gate)

1. **Keep `keyIsId`.** Code Search and Matching need it, and only Identifier stops setting it.
   - Remove `positionalIds`, `ParsedRow.position` and `ParsedSheet.leftOut`.
   - S0a deletes `military.ts:236`. That file overlaps with S2, which is fine because S0a runs first.
   - Refuse a mapping that sets both `keyIsId` and `pinnedId`.
2. **Natural key.**
   - It is `naturalKey(data, rank)`, built from the canonical rank id with a `\u0000` separator.
   - The planner, the parser and `content-item-edit.service.ts:117` (with the new rank) build it the same way. A test per
     module checks `parse(row).naturalKey === mapping.naturalKey(row.data, row.rank)`.
   - Key per module:
     - Identifier: File Name + rank.
     - Airport Spotter: File Name + rank + correct code.
     - Military and Tail: File Name.
   - **Repeated keys (U-2):** a module may opt in (Identifier, Airport Spotter). Rows with the same key are paired with stored
     items of that key in order (sheet order against id number). Surplus rows create and surplus stored items retire.
     - Without the opt-in, a repeated key stays a row error.
     - `shortcut:` if Josh deletes the first of two same-key rows, the second updates the first's item. Upgrade if staff edits
       start to depend on the id.
   - A staff rank edit on an Identifier item changes its key, so the next client sheet retires the item and creates a new id.
     Tested, and stated in the changelog.
3. **Pinned ids** are planned in passes:
   - (a) Match every row by natural key first.
   - (b) `maxNumber` = the maximum of every stored id (retired included) and every id in `MILITARY_PINNED_IDS`, so a number is
     never reused.
   - (c) Resolve pins only for unmatched rows.
   - These are row errors: two rows with one pin; a pin whose item another row already matched by key; a pin that fails
     `idNumber`; a key match whose id differs from the row's pin.
   - A pin never matches a stored item with another id through Original File Name. A retired pinned item is updated with
     `reactivate` (confirm needed).
   - Pins are compared with `matchPhoto`'s fold. An admin export ignores pins.
   - Tests:
     - an empty module with new rows ahead of the pinned rows, giving `mil-a1..a6`, `a8..a33` by pin and `a34+` in sheet
       order;
     - starting from the 10-26 content and from the 11-24 content, both end with `mil-a5` = C-17, `mil-a7` retired with its
       cardKey unchanged, and no answer moved to another id;
     - a pin collision in both row orders;
     - a duplicate pin;
     - a retired pin;
     - a re-run that is all unchanged.
   - A planner **warning** whenever a key or pin match changes `answer` (cardKey stays frozen).
4. **Whole-item save:** `edit()` skips `validatePayload` when the data sent equals the stored data, so items in the old shape
   (Runway state/size, legacy Identifier) can still change rank. `exportRows` tolerates old shapes.
5. **Export round trip:**
   - Fixed columns: Identifier and Military `Incorrect Answer 1..5`; Runway 4; Airport Spotter and Tail 3. Blanks are dropped
     and order is kept.
   - `engineCount` is read back as an int whether the cell holds a number or text, and as `null` when blank. A blank `category`
     is `""`.
   - One e2e per module: export, re-import, dry run all unchanged. Cover 3, 4 and 5 wrong answers, a null `engineCount` and a
     blank category.
6. **`rowToDealItem`** requires 3-5 non-empty, distinct wrong answers, none equal to the answer. Fix the `release-rules.ts:221`
   text. Tests with 2, 3, 5 and 6 wrong answers and a duplicate. A `release-deck` test replays a frozen 5-wrong deal to the same
   choices.
7. **G-1: stay in `dealer.v2`** (all three reviewers).
   - S0b owns `contracts/README.md`:
     - `wrong: [3..5]`;
     - step 5 becomes "shuffle all N wrong answers, take the first 3";
     - `military-v2` and `identifier-v1` are marked as frozen historical fixtures.
   - The changelog says a v2 consumer must accept N > 3.
   - Run `rules-sync` on S0b.
   - Fix the `dealer.ts:48` comment that says "Tail has no rank". Tail's dealing policy is the next wave.
8. **Test ownership.**
   - Identifier, Military and Airport Spotter accept the old header names as aliases (Level, Wrong Answer N, file), so
     `test/fixtures.ts` and older admin exports keep working.
   - S2 owns the sheet block in `dealer.test.ts` (after S0b), the `mil-a7` hold in `demo-seed.ts`, and `demo-seed*.test.ts`.
     The hold mechanism keeps a synthetic test.
   - S1 owns the Identifier tests that read the real sheet.
9. **Runway**
   - "Check Pilot" is still read as Check Airman, with a warning per row, and that test stays.
   - `names` order is `[answer, ...wrong]`.
   - `ASSUMPTION:` code and name are drawn as a pair once Runway is dealt.
10. **Airport Spotter:** before `AIRPORT_SPOTTER_CORRECTIONS` is deleted, check each entry against the 12-17 sheet. Any
    correction the sheet does not carry becomes a client question.
11. **Identifier Cards:** Cards are keyed by the seeded family (`SEED_COMMERCIAL_CARD_KEYS`), not by item id, so retiring an id
    loses no Card.
    - The stored `family` is information only. Unity keeps sending a seeded `aircraftKey` until G-FAM/G-CARD close.
    - S7 prints the 37 sheet families against the seed keys.
12. **S7** checks that no 12-17 workbook has an `Id` header, so client sheets are never read as admin exports.
13. **Purge command (U-1)**, new slice S8:
    - An audited command `content:purge-module --module aircraft-identifier --confirm`. Dry run by default. It runs under the
      module lock.
    - It refuses if any item is referenced (grep every FK to `content_items`).
    - It writes one admin_audit row listing the ids.
    - It is run once on dev by the user, before the import.

### Hosted-dev runbook (the user runs it; nothing here runs from this repo)

1. Deploy, then run a read-only count of the Identifier and Military items.
2. Run the purge as a dry run, then with `--confirm`.
3. Military dry run. Expected:
   - `mil-a1`…`a31` matched, updated for the renamed files (`mil-a5` = C-17);
   - `mil-a32` and `a33` created by pin;
   - about 162 created from `mil-a34`;
   - **exactly one retirement, `mil-a7`**. Any other retirement: stop.
   - If the photo of the C-17 is linked to `mil-a7`, staff relink it to `mil-a5`.
4. Effect of the import: every updated Military item makes its preparation stale. No new Military release can be cut until
   staff re-save the preparations; the active release keeps dealing.
5. Then import Identifier, Airport Spotter, Tail and Runway. Each needs a dry run and a confirm, with the user's sign-off.
6. **After the Airport Spotter import, staff retire the TXL item (sheet row 267, answer TXL) by hand** and check it in the item list. The `CONTENT_HOLDS` entry (matching the file or the answer `TXL`) is read only by the dev demo seed: an admin import and dealing ignore it, so nothing else keeps that row out of play until Josh answers. A later client sheet that still lists the row will bring it back as an update; retire it again.

### Client questions (one list, to Unity's `CLIENT_CONTENT_IMPORT.md` via the coordinator)

- Kept counts differ from the plan text: Airport Spotter is 352 (not 351) because rows 110 and 111 both import (U-2); Identifier is 923 (not 921) because rows 589 and 591 keep 4 wrong answers (Incorrect Answer 3 is blank).
- Is Aircraft Family the Card key (G-FAM / T42-2)? 37 families against 23 cards; CRJ700/900 (Q21).
- Military: does any row carry a family (C14)? A B-1B photo (Q10)? 41 rows have no photographer.
- Airport Spotter:
  - row 267 TXL;
  - row 152, LAX twice;
  - rows 81 and 167 have no photo;
  - confirm rows 110 and 111 are meant to share a photo.
- Identifier: rows 589 and 591: Incorrect Answer 2 holds two names run together ("Boeing 787-9 DreamlinerBoeing 787-10 Dreamliner") and Incorrect Answer 3 is blank; rows 373, 380 and 453 repeat an answer.
- Tail: 14 rows have no photo.

### Slices (revised)

- S0a and S0b in parallel.
- Then S1-S5 in parallel, with S8 alongside.
- Then S6 (openapi 0.67.0, docs, seed) and S7 (integration against the real files).
