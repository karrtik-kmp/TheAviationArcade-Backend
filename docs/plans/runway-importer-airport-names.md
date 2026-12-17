# Plan: Runway Identifier importer and airport names (T56; 5.P, MG-MOD-04, Q-U10; AD-CNT-02/06)

Source: pipeline Task 56 (`../../tasks/todo.md`), user rulings 2026-12-15 (`../../docs/PROJECT_STATE.md` §3 12-15), CLAUDE.md exception
"airport names may come from a pinned OurAirports file". Unparks slice I2 (`docs/design/releases-and-dealing.md` §5, §9, §10).
Out of scope: a Runway deal policy (Q-U11 open), any switch (`DEAL_FROM_ITEMS` etc.), deploy, the Canada sheet (below).

Versions are the next free ones at commit time; expected: contract `x-planned` **API 0.61.0**, build **0.62.0**. **No migration**
(`content_items_module_check` and `rounds_module_check` already list `runway-identifier`, `src/db/schema.ts`).

## What the client's files hold (measured 2026-12-15)

| File | Rows | Header | Duplicate codes | "Check Pilot" | Real photo name | Image folder |
|---|---|---|---|---|---|---|
| `docs/Runway Identifier V1.xlsx` (re-delivery **2026-11-04**, the ruled source) | 421 | **none** (Q9) | 0 | 200 | 120 (the rest blank or `XXXXX` placeholders) | 120 files, 52 match a row's name |
| `docs/Airplane Games/Runway Identifier V1.xlsx` (2026-11-15, newer) | 385 | none | 0 | 183 | ~274 minus placeholders | 263 files, 190 match |
| `docs/Airplane Games/Canada_Runway_Identifier_Completed.xlsx` (2026-11-18) | 489 | yes, other columns (ICAO + IATA, "Check Airman") | — | — | — | 479 files |

The ruling's counts (499 rows, 33 differing duplicates, about 22 importable) describe the **10-28** sheet, which the 11-04 file replaced.
The rules apply unchanged; the expected result differs: from the 11-04 file **120 items import**, 0 duplicates. Kept rows have no blank
cell, no markup, no shared photo name, names up to 60 characters. Reported to the coordinator and the user; which file staff import on
dev is their call (the importer reads either US file). The Canada sheet has another layout and is not in this task.

Layout of the US sheets, by position (no header row): A airport name, B code, C state, D size ("Smaller Regional", "Secondary (Medium
Hub)", "Major (Large Hub)"), E photo file name, F–H wrong codes 1–3, I–K wrong names 1–3, L level. The names are the **client's**.

## Importer (`src/content/modules/runway-identifier.ts`, a `ContentModuleMapping`)

- **Layout:** the FIRST row with cell A exactly `Id` and a `Version` or `Airport Name` cell = our admin export (named columns, below).
  Otherwise the client layout by position. A sheet with no row of at least 12 cells is a file error (400); a shorter row is padded with
  "" and fails the payload checks as a row error. A first row with no 3-letter code in B and the word "code" or "level" in any cell is
  taken as a header and skipped with a warning (in case Josh adds one).
- **Natural key = the airport code** (B, trimmed, upper-cased). Ids `rwy-a<N>`, assigned by the planner like `apt-a<N>`.
- **Duplicates** (ruling): rows with the same code whose 12 trimmed cells are all equal collapse into the first (a warning on each later
  row: "same as row N, collapsed"). Rows with the same code that differ in any cell are **all** row errors ("code X appears on rows N, M
  with different content; for Josh to fix"). Checked first, on every row, photo-less ones included: a differing pair where one row has
  no photo is two errors; an exact photo-less pair collapses, then the survivor is skipped (one collapse and one skip warning). An admin
  export never collapses: two rows with one code are errors (the planner's key check).
- **Photo names unique:** two kept rows with different codes and the same `sourceFile` are row errors (the media link joins on it).
  The planner's duplicate-key messages say "File name"; the mapping gains an optional `keyLabel` (default "File name", Runway
  "Airport code") so they read right.
- **Photo-less rows are skipped, not stored** (ruling): a blank file name skips the row with a warning ("no photo file name yet").
  **ASSUMPTION** (named so in a test, the contract and TASKS): a trimmed file name matching `^X+$` (any case) is the sheets' placeholder
  and counts as no photo name. Skipped rows are not items, so a client sheet re-import retires a stored item whose row lost its photo
  name, as for any row the sheet no longer carries.
- **Level:** `rankFromDisplayName`; **"Check Pilot" maps to Check Airman with a warning on each such row** (ruling). Anything else unknown
  is a row error.
- **Payload** (the ONE `validatePayload`, also used by the staff edit route): `{ answer, wrong[3], sourceFile, names, state, size }`.
  Codes trimmed, upper-cased, 3 letters A–Z, four distinct. `names`: `{ <code>: <name> }` whose keys are exactly the four codes, each 1..200 characters, plain text (no markup or control characters, one line). `state` 0..40, `size` 0..60
  text, kept as written (client content; no enum). `sourceFile` is stored as written, without an extension check: the sheets give names
  without one (`RI_ABE_102826_1`, the delivered file is `RI_ABE_102826_1.jpg`); the media link step joins on the name.
- **Staff edits:** Runway `data` is client content: a PATCH that changes it is 422 `client_answer_not_editable`, as for the other client modules
  (rank, retire, restore and the media link work).
- **Export** (`exportRows`): `Id, Version, Airport Name, Code, State, Size, File name, Wrong 1, Wrong 2, Wrong 3, Wrong Name 1, Wrong Name 2,
  Wrong Name 3, Level, Status`; parsed back as an admin export.
- Registered in `content-modules.ts`. Staff reads, edit, retire, restore, export and media link are then the generic content routes
  (`/v1/admin/content/runway-identifier/...`), as for the other modules: no new item routes. `trip-coverage` stays 404 (no policy).
- Not added to `release-modules.ts` or any dealer (Q-U11).

## Airport names (Q-U10)

- **Pin:** OurAirports `airports.csv` at git commit `b529623d2a0b09a9be78d37fc7a7a5e1e16e3451` of `davidmegginson/ourairports-data`, the
  same commit Unity pins (`Tools/ContentImport/import_airport_spotter.py`, `OURAIRPORTS_SNAPSHOT`). Unity pins only the commit and
  ASCII-folds names for its fonts; the backend adds a sha256 of the CSV bytes and keeps UTF-8, so names equal Unity's up to ASCII
  folding. Public domain (Unlicense). No parity claim in the contract.
- **In the repo:** `src/content/airports/ourairports-iata.json` = `{ sourceSnapshot, sourceUrl, licenseUrl, sha256, retrievedOn, count,
  airports: { <IATA>: { name, municipality, country, ident } } }` and `src/content/airports/README.md` (source, date, licence, how to
  regenerate). Not the raw 12 MB CSV. `nest-cli.json` `compilerOptions.assets` copies `content/airports/*.json` into `dist` (verified by
  a file-exists check after `nest build`), because the Docker image ships only `dist`.
- **Selection** (Unity's rule): rows with an `iata_code` and `type` large/medium/small airport; per code the smallest type order, then
  `scheduled_service = yes` first, first row wins ties.
- **Generator:** `scripts/pin-ourairports.mjs <airports.csv> <retrievedOn YYYY-MM-DD>`: sha256 over the exact bytes first, refused unless
  it equals the pinned value (recorded in the script and README as the output of the one download); a real CSV parser (quoted commas;
  an installed one, else a careful hand parser, never a split on commas); deterministic output (sorted keys, no clock). Its pure part
  (CSV text in, object out) is unit tested.
- **The one download** (~12 MB from GitHub at the commit) happens only with the user's go-ahead, never by the server, tests or an
  implementer on its own.
- **Loading:** `JSON.parse(readFileSync(new URL("./ourairports-iata.json", import.meta.url), "utf8"))` at module load, frozen map. A
  missing or malformed file fails the boot with a clear message (never an empty map).

## Staff airport list (new, read-only)

`GET /v1/admin/airports` in its own controller (`@Roles("admin")`, `@SkipClientVersion`, `@SessionCookieAllowed`; non-admin and the
demo account 403 through RolesGuard, like every admin route), no query →
`{ source: { snapshot, url, license }, airports: [{ code, name, municipality, country, modules }] }`, sorted by code.
- Codes: every code in **approved** (not retired) items of `airport-spotter` (answer + wrong), `runway-identifier` (answer + wrong) and
  `code-search` (`targets[].code`, IATA by ruling 2026-11-19). `modules` lists the module ids using the code, sorted.
- `name`, `municipality`, `country` are the pinned OurAirports values, or `null` when the pin has no record for the code (the Admin flags
  those). The Runway sheet's own names stay on its items; the list does not mix them in.
- One query `SELECT module, data FROM content_items WHERE module IN (...) AND status = 'approved'`; codes extracted in TypeScript,
  joined with the frozen map. A few thousand codes; no paging.

## Contract

`docs/openapi.yaml`: the planned route and its schemas (`x-planned: true`); each passage that names the importable modules and any
`{module}` enum gain `runway-identifier`; the Runway payload documented like the other modules' item `data`; the `XXXXX` ASSUMPTION
stated; no change to public or player routes. `contracts:write` regenerated, never hand-edited. Contract first (0.61.0), build second
(0.62.0). TASKS rows 5.P and MG-MOD-04 record both.

## Tests

- Unit `test/runway-identifier.test.ts`: positional layout, header-less and with a header, admin export round trip and its duplicate-code
  error; exact duplicate collapsed with a warning; differing duplicates all rows errors (also with one row photo-less); exact photo-less
  pair; blank file name skipped; `ASSUMPTION:` `XXXXX` is no photo name; shared photo name across codes is an error; "Check Pilot" →
  `check-airman` with a warning; bad code, repeated option (answer among the wrong codes), missing name, `names` keys not the four codes,
  markup in a name, a short row are errors; the **real 11-04 sheet** (copied verbatim to
  `test/fixtures/runway-identifier-2026-11-04.xlsx`, deleted in the 12-17 wave: replaced by the 12-17 layout (docs/plans/snapshot-2026-12-17-import.md)): 120 rows, 0 errors, and the exact counts of "Check Pilot" and skip warnings.
- Unit `test/airport-names.test.ts`: the pinned file loads; `sourceSnapshot` equals the Unity commit constant; header fields; a few known
  codes (e.g. ABE, LAX); the generator's pure part on a small fake CSV (selection rule, quoted commas, sorted output) and the sha256
  refusal. Build check: the JSON is in `dist/content/airports/`. A missing or corrupt file fails at start.
- e2e `test/runway-import.e2e.test.ts`: dry run of the fixture (all ~500 warnings returned, no truncation) + confirm → 120 items
  `rwy-a1..`; re-import unchanged with no confirm; a sheet with one photo name blanked retires that item (needs confirm); item list,
  rank-only edit, payload edit rule as for Airport Spotter, media link with `med-<n>` bumps the version; `trip-coverage` 404; non-admin 403.
- e2e `test/admin-airports.e2e.test.ts`: codes from seeded Airport, Runway and Code Search items; a code in several modules (`modules`
  sorted); a retired-only code absent; a code missing from the pin has `name: null`; non-admin and demo 403.

Not built: Runway deal policy and dealing (Q-U11, M-RW), the Canada sheet, a staff airport editor, names on player routes (Airport
Spotter Trainee labels stay client-side until a dealing task asks for them).

## Review gate (2026-12-15): senior-lead and backend-expert, both "approve with changes"; all taken above

JSON inside `src/` with nest assets and an `import.meta.url` loader, boot fails loudly; generator takes the date as an argument, hashes
bytes first, real CSV parsing, pure part tested; parity with Unity only up to ASCII folding; `keyLabel` for the planner messages; header
detection on the first row only; short rows; the `XXXXX` ASSUMPTION; duplicate-then-skip order with its tests; shared photo names an
error; airport query shape and its own controller; extra tests (warning volume, retirements, media link, trip-coverage 404, modules
sorting). Not taken: "the demo admin may read the list" (the backend never gives the demo account `admin`; every admin route is 403 for it).
