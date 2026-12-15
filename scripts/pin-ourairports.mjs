// Builds src/content/airports/ourairports-iata.json from the pinned OurAirports airports.csv (T56, Q-U10;
// docs/plans/runway-importer-airport-names.md). Usage: node scripts/pin-ourairports.mjs <airports.csv> <retrievedOn YYYY-MM-DD>
// The CSV bytes must hash to the pinned sha256 (the output of the one approved download); anything else is refused.
// Selection is Unity's rule (Tools/ContentImport/import_airport_spotter.py extract_names), names kept in UTF-8.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SOURCE_SNAPSHOT = "b529623d2a0b09a9be78d37fc7a7a5e1e16e3451";
export const SOURCE_URL = `https://raw.githubusercontent.com/davidmegginson/ourairports-data/${SOURCE_SNAPSHOT}/airports.csv`;
export const LICENSE_URL = `https://github.com/davidmegginson/ourairports-data/blob/${SOURCE_SNAPSHOT}/LICENSE`;
export const PINNED_SHA256 = "0499dbd88de2fc735ac5c09f59796ccc3af544e17ffda807f793c0c6fe6c3d75";

const TYPE_ORDER = { large_airport: 0, medium_airport: 1, small_airport: 2 };

/** RFC 4180 reader: quoted fields may hold commas, doubled quotes and line breaks. Returns rows of strings. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else field += c;
  }
  if (quoted) throw new Error("CSV ends inside a quoted field");
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** Per IATA code: smallest type order (large, medium, small), scheduled_service = yes first, first row wins ties. Sorted by code. */
export function selectAirports(csvText) {
  const [header, ...rows] = parseCsv(csvText);
  if (!header) throw new Error("CSV is empty");
  const col = Object.fromEntries(["ident", "type", "name", "municipality", "iso_country", "iata_code", "scheduled_service"].map((name) => {
    const index = header.indexOf(name);
    if (index < 0) throw new Error(`CSV has no "${name}" column`);
    return [name, index];
  }));
  const best = new Map();
  for (const row of rows) {
    if (row.length === 1 && row[0] === "") continue; // blank line
    const code = (row[col.iata_code] ?? "").trim();
    const order = TYPE_ORDER[row[col.type]];
    if (code === "" || order === undefined) continue;
    const key = [order, row[col.scheduled_service] === "yes" ? 0 : 1];
    const held = best.get(code);
    if (held && (held.key[0] < key[0] || (held.key[0] === key[0] && held.key[1] <= key[1]))) continue;
    best.set(code, {
      key,
      value: {
        name: row[col.name] ?? "",
        municipality: (row[col.municipality] ?? "") === "" ? null : row[col.municipality],
        country: (row[col.iso_country] ?? "") === "" ? null : row[col.iso_country],
        ident: row[col.ident] ?? "",
      },
    });
  }
  return Object.fromEntries([...best.keys()].sort().map((code) => [code, best.get(code).value]));
}

/** The committed file's text: header fields first, then one airport per line (readable diffs). Deterministic: no clock. */
export function buildPinText(csvBytes, retrievedOn) {
  const sha256 = createHash("sha256").update(csvBytes).digest("hex");
  if (sha256 !== PINNED_SHA256) throw new Error(`Refused: sha256 ${sha256} is not the pinned ${PINNED_SHA256}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(retrievedOn)) throw new Error("retrievedOn must be YYYY-MM-DD");
  const airports = selectAirports(Buffer.from(csvBytes).toString("utf8"));
  const codes = Object.keys(airports);
  const lines = codes.map((code, i) => `    ${JSON.stringify(code)}: ${JSON.stringify(airports[code])}${i < codes.length - 1 ? "," : ""}`);
  const head = { sourceSnapshot: SOURCE_SNAPSHOT, sourceUrl: SOURCE_URL, licenseUrl: LICENSE_URL, sha256, retrievedOn, count: codes.length };
  return `{\n${Object.entries(head).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`).join("\n")}\n  "airports": {\n${lines.join("\n")}\n  }\n}\n`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [csvPath, retrievedOn] = process.argv.slice(2);
  if (!csvPath || !retrievedOn) {
    console.error("Usage: node scripts/pin-ourairports.mjs <airports.csv> <retrievedOn YYYY-MM-DD>");
    process.exit(2);
  }
  const out = new URL("../src/content/airports/ourairports-iata.json", import.meta.url);
  writeFileSync(out, buildPinText(readFileSync(csvPath), retrievedOn));
  console.log(`Wrote ${fileURLToPath(out)}`);
}
