# Josh's 2026-12-17 snapshot: differences from the importers (wave 12-20)

Status: **differences report, no code yet** (2026-12-17). Source: `../docs/Airplane Games/2026-12-17/` (five folders; Runway's
"Production Administration" ignored). Read with the repo's own `read-excel-file` from a scratch script; nothing in the client
folders was run. **No sheet parses with today's importers.** Code Search keeps the 11-17 master (coordinator, 12-17), so it is
not in this report.

## Shared layout (Identifier, Military, Airport Spotter, Tail)

- Each workbook has a first sheet "Questions" (the importers read only the first sheet) plus an "Images" sheet. Images is a
  photo inventory: File Name, Original File Name, Source, and a count of questions per photo. It is not needed for import.
- Column A is empty. Row 2 is the title, row 3 says "Questions", and the **header is on row 5**, so it is inside the 10-row
  header scan.
- The headers are renamed:
  - `Rank` (was Level);
  - `Incorrect Answer N` (was Wrong Answer N);
  - `File Name` (was file).
- New provenance columns: Image Status, Original File Name, Source, Photographer, Instagram Link, Page URL.
- The only rank spellings are the five canonical ones. **No "Check Pilot" appears anywhere.**
- Every referenced photo exists in its folder with the exact case.

## Per module

| Module | Rows | Ranks (T / FO / C / CA / CP) | Photos | Parses today? |
|---|---|---|---|---|
| Aircraft Identifier | 926 | 93 / 288 / 359 / 130 / 56 | 824 files, every row has one; 98 photos used by 2-3 rows | No: header names, and ids (from `ai-aN` file stems) cannot come from `AI_<MAKE>_<MODEL>_…` names |
| Military | 195 | 11 / 58 / 97 / 20 / 9 | 194 files; B-1B row 43 has none | No: header names. With the names aliased: 194 rows, 0 errors, 41 "Photographer missing" warnings |
| Airport Spotter | 355 | 35 / 58 / 126 / 74 / 62 | 353 files; 2 rows blank | No: header names |
| Tail Identifier | 415 | 96 / 139 / 139 / 26 / 15 | 401 files; 14 rows blank | No importer exists (module id `tail-identifier` exists everywhere else) |
| Runway Identifier | 500 | 100 each | 500 files, all present | No: a new column layout (below) |

### Aircraft Identifier

- **New columns:**
  - `Aircraft Family`: 37 values, filled on every row.
  - `Body Type`: Narrowbody 525, Widebody 389, Other 12.
  - `Engine Count`: 1, 2, 3 or 4.
  - `Category`: 13 values, filled on 318 rows.
- These are the fields the plan's G-FAM question waits on. Family is the likely Card key.
- **Wrong answers:**
  - 741 rows have 3 wrong answers, 183 have 5 and 2 have 4.
  - Rows 589 and 591 have only 2 wrong answers.
- **Rows Unity's rule leaves out:** three rows repeat an answer within the row: 373, 380 and 453.
- **The "Missing Photos" sheet** is a log of resolved old names. Its one unresolved entry (Boeing 737 MAX 8) is not in
  Questions.
- **Ids:** none of the new file names fits `ai-aN`. Old 11-18 names survive only in `Original File Name` (255 of them).

### Military

- **Same aircraft, new place:** the 33 aircraft of the 11-24 sheet are all present with the same answers, ranks and
  photographers. They now sit at sheet rows 37-69, after 31 new rows, and **every file is renamed** (`MAI_…`). The old names
  are kept in `Original File Name`, which matches 33 of 33.
- **Re-import, two problems:**
  - Matching by `File Name` would create about 33 duplicates of the stored items.
  - Unity's positional numbering (P = row − 5) would make the old 33 into `mil-a32`…`mil-a64`.
- **C-17 and B-1B:**
  - The C-17's new file is its own (`MAI_BOEING_C-17_GLOBEMASTER_III_…`). Its original name is still `MA_B1b_102326_1.jpg`.
  - The B-1B (row 43) has no file, so it is "left out" by the existing rule.
  - The `mil-a7` hold in `content-holds.ts` no longer matches anything.
- **Wrong answers 4-5:** filled on 15 rows.
- **Client-content rule:** the root rule still says Military is exactly the 33-row 11-24 sheet.

### Airport Spotter

- **Columns:** `Correct Airport Code` and `Incorrect Airport Code 1-3` hold the IATA codes. The new Name columns differ in
  wording from the pinned OurAirports names in 384 cells. Names are served from the pin, so this is information only.
- **Rows for Josh:**
  - 81 and 167: no file.
  - 110 and 111: both use `API_DFW_10222026_001.jpg`. `API_DFW_10222026_006.jpg` is unreferenced, probably row 111's photo.
  - 152: LAX twice among the answers.
  - 267: TXL (Berlin Tegel, closed), which is not in the pin.
- **Corrections table:** `AIRPORT_SPOTTER_CORRECTIONS` is keyed to v1 sheet rows. It must not apply to this sheet.

### Tail Identifier

- **Columns:** `Correct Answer` and `Incorrect Answer 1-3`, all airline names (232 distinct correct answers).
- **Photos:**
  - 14 rows have no photo: rows 98-102 "Reference link only", and 9 rows "File not found".
  - File names follow `TI_<AIRLINE>_<date>_<n>.jpg`.
- **First Tail sheet with answers:** it answers TASKS Q7 and MG-MOD-03.
- **Ranks are thin at the top:** Check Airman 26, Chief Pilot 15.

### Runway Identifier (`Runway_Identifier_Satellite_Master.xlsx`)

- **Header on row 1**, A-L:
  - `Rank`;
  - `Correct Answer Airport Code` and `Correct Answer Airport Name` ("City — Airport");
  - four wrong pairs `Wrong Answer #N Airport Code` / `Airport Name`;
  - `File Name`.
- **Compared with the 11-04/11-15 layout:**
  - The rank moved from L to A and the file from E to L.
  - State and size are gone.
  - There are **4 wrong answers** (the payload holds 3).
- **Rows:**
  - 500 distinct codes, 100 per rank, all photos present.
  - File names follow `RI_<CODE>_<YYYYMMDD>_0001.jpg`.
- **Canada:** 21 correct answers are Canadian (Y codes: YVR, YYZ, YUL …). Nothing in the sheet marks a country. Canada is out
  until after launch (user, 12-01), so these 21 rows need a rule (Y prefix, checked by name) or Josh's list.

## Decisions needed before building

1. **Wrong answers 4-5** (Identifier 185 rows, Military 15, Runway 4 on every row):
   - keep them all in the payload and deal 3 (the Identifier plan's intent); or
   - drop the extras with a warning.

   This affects the payload, the export, the contracts and Unity.
2. **Identifier ids:** the file stem can no longer be the id.
   - Proposed: `ai-aN` assigned by the planner in sheet order into an empty module (as Military does), matching by `File Name`
     afterwards.
   - Existing `ai-aN` items: none are on dev as dealt content, so a clean start is possible. Unity's numbering must agree.
3. **Military ids and dev:**
   - Proposed: match stored items by `File Name`, else by `Original File Name`, so the 33 keep `mil-a1`…`mil-a33`. New rows
     get the next free ids (`mil-a34`…).
   - The user's one-off dev command (12-17) still applies to `mil-a7`: retire it and free its file name, so the C-17 row does
     not match it through `MA_B1b_102326_1.jpg`.
   - Unity numbers by position. **Unity must switch to the backend's ids** (or the same matching) before it re-imports.
4. **Tail ids:** proposed `ti-aN`, planner-assigned and matched by `File Name`, mirroring Military. Photo-less rows are
   skipped with a warning, as Runway does.
5. **Rows without a photo** (Airport Spotter 2, Tail 14, Military 1): skip with a warning (proposed), as Runway does.
6. **Runway Canada:** the Y-prefix rule, checked against the airport name, or Josh's list.
7. **New Identifier columns:** store `family`, `bodyType`, `engineCount` and `category` in the payload (documented in the
   openapi for the Admin). Whether they drive Cards waits on Josh (G-FAM).
8. **Content rule:** the root CLAUDE.md "Military is exactly the 33 rows" and the Q10/Q12 notes need a ruling from root that
   the snapshot is the client's content now.
