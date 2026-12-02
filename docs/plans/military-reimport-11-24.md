# Plan: Military Aircraft Identifier: accept the 11-24 sheet's blank file cell (TASKS brief 4b)

Status: **revised after the plan gate and the user's rulings (2026-12-02); ready to build.**

## Rulings

- The 11-24 sheet is canonical (user, 2026-12-02): `../docs/Airplane Games/Airplane Games/Military Airplane Identifier v1.xlsx`,
  33 rows.
- Ids are agreed with Unity, which numbers them by sheet row:
  - `mil-a1`…`a31` are unchanged;
  - `mil-a32` = Black Hawk;
  - `mil-a33` = C-130;
  - `mil-a5` (C-17) uses `MA_B1b_102326_1.jpg`;
  - `mil-a7` (B-1B) has a blank file cell and stays out.
- The contract pool `military-v2` holds the 32 rows (`0a1c1e3`).
- **The importer accepts a blank file name on a held-out row** (user, 2026-12-02). Unity does the same: the row is left out with no
  error, and its id number stays reserved.
- **Military client sheets keep matching stored questions by file name** (user, 2026-12-02, reaffirming 10-28). The gate's
  position-identity proposal was declined.
- **Hosted dev keeps `mil-a7` approved as is** (user, 2026-12-02, reaffirming 12-01). The proposal to retire it was declined.
- If a dev player ever holds a B-1B Clipper Card when `mil-a7` is later retired, they keep it (user, 2026-12-02; existing rule).

## Consequence for hosted dev (not built, recorded)

Under file-name matching, the 11-24 sheet's C-17 row carries `MA_B1b_102326_1.jpg`, which matches dev's stored `mil-a7`. The plan
would update `mil-a7` to the C-17 and retire `mil-a5`. That goes against "keep `mil-a7` as is", and it also hands the B-1B's frozen
Card key to the C-17 (a Card key is frozen at create).

**So the 11-24 sheet is not imported into hosted dev.** Dev keeps the 10-26 content (31 items) until Q10 is answered and the user
rules again. The dry run shows this plan as an update needing confirmation, so staff must not confirm it. The runbook and TASKS say
so.

The same applies later: when a real B-1B photo arrives on a new file name, file matching will create it under the next free id,
not `mil-a7`. That needs a manual step, or a new ruling, at that time. Unity is told.

## What this wave builds

Military only. Identifier, Airport Spotter and Code Search are untouched.

A. **Parser** (`src/content/modules/military.ts`). In a **client sheet** (no Id column), a row with content and a blank `file` is
   **left out**.
   - The check comes right after the `hasContent` check, before rank and payload validation (Unity leaves such rows out before it
     validates anything).
   - It gives a `warning` issue: `Left out: no photo file. Row N (\`<answer>\`, Unity number mil-a<P>). Answers: a / b / c / d`.
     It has no `id` (review): in a module with stored items, P names no stored question, so an id there would mislead.
   - The row is not imported.
   - An admin export (Id column) with a blank file stays an error, as today.

B. **Unity's position numbering, in an empty module only.**
   - Define P = sheetRow − (first non-blank row after the header − 1). This is exactly Unity's
     `import_military_content.py` rule: blank and Level-only rows in the middle also use up a number. Both delivered sheets give
     P = row − 3.
   - The Military parser sets an optional `position` on each `ParsedRow`, and lists left-out rows in an optional
     `ParsedSheet.leftOut: { row, position }[]`.
   - When the module is empty, a new optional mapping flag `positionalIds` (Military only; the planner refuses it together with
     `keyIsId`) makes `planImport` create each row as `mil-a<P>`, instead of the next free number. The 11-24 sheet then gives
     `mil-a1`…`a6`, `a8`…`a33` (`mil-a7` never exists), which equals `military-v2`.
   - When the module holds items, planning is exactly today's file-name matching. A left-out row writes nothing. Its warning stays.
   - The blank-key error in the planner stays as a backstop.

C. **Plan hash:** unchanged for every existing sheet. No new field goes into the canonical plan.

D. **The real-sheet e2e test** drops its "fill the blank cell" workaround and imports the 11-24 sheet as delivered into an empty
   module.

E. **API:** no schema change. `ImportIssue` already allows a `warning` with an optional `id`. openapi's description of client-sheet
   imports gains one sentence: Military left-out rows, and the empty-module numbering.

**Not in this wave:**
- the demo seed (it stays on the 10-26 sheet, which is what dev holds);
- any change to hosted dev;
- the content hold in `content-holds.ts`, which stays and still guards dev's `mil-a7`;
- Clipper Card family mapping (J2).

## Tests (named)

- `military.ts` parse: a blank file on a content row in a client sheet is a `Left out` warning, with `id` `mil-a<P>`, no error, and
  the row is not in `rows`. A blank file in an admin export is still an error.
- Positions:
  - each of these uses up a number: a blank row in the middle, a Level-only placeholder in the middle, a left-out row;
  - a fully blank row directly under the header moves the anchor (P counts from the first non-blank row);
  - this mirrors Unity's importer.
- Empty module plus the real 11-24 sheet: it imports with no error, and its ids equal the `military-v2` ids exactly (`mil-a7`
  absent).
- Existing module (10-26 content stored) plus the 11-24 sheet: today's behaviour is pinned as an `ASSUMPTION:` test. The C-17 row
  matches `mil-a7` by file (update, `requiresConfirm`), and the left-out row writes nothing. This records why dev must not import
  it.
- The planner refuses `positionalIds` together with `keyIsId`.
- Airport Spotter, Identifier and Code Search plans and hashes are unchanged (existing suites).
