# Pinned airport names (OurAirports)

`ourairports-iata.json` holds the name, municipality, country and ident of every IATA-coded large, medium or small airport in
OurAirports `airports.csv`. It is reference data for the staff list `GET /v1/admin/airports` (T56, Q-U10), names only.

- **Source:** https://raw.githubusercontent.com/davidmegginson/ourairports-data/b529623d2a0b09a9be78d37fc7a7a5e1e16e3451/airports.csv
  (git commit `b529623d2a0b09a9be78d37fc7a7a5e1e16e3451` of `davidmegginson/ourairports-data`, the commit Unity pins in
  `Tools/ContentImport/import_airport_spotter.py`).
- **Retrieved:** 2026-12-15. CSV sha256 `0499dbd88de2fc735ac5c09f59796ccc3af544e17ffda807f793c0c6fe6c3d75` (12,748,669 bytes).
- **Licence:** public domain (Unlicense), https://github.com/davidmegginson/ourairports-data/blob/b529623d2a0b09a9be78d37fc7a7a5e1e16e3451/LICENSE
- **Selection** (Unity's rule): rows with an `iata_code` and `type` large, medium or small airport; per code the largest type, then
  `scheduled_service = yes` first, first row wins ties. Names stay UTF-8 (Unity ASCII-folds them), so they equal Unity's up to folding.
- **Not committed:** the raw CSV (about 12 MB). Only the generated JSON is.
- **Regenerate** (only with a go-ahead for the one download; the server, the tests and the build never fetch anything):
  download the CSV from the URL above, then `node scripts/pin-ourairports.mjs <airports.csv> <YYYY-MM-DD>`. The script refuses a file
  whose sha256 is not the pinned one and writes deterministic output. Moving the pin means changing the commit, sha256 and URLs in
  `scripts/pin-ourairports.mjs`, this file, and the contract's `source` text together.
- **Loading:** `airport-names.ts` reads the JSON once at module load; a missing or malformed file stops the boot. `nest-cli.json`
  copies it into `dist/content/airports/`.
