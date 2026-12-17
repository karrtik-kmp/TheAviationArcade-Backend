import type { ContentModuleMapping, ImportIssue, PayloadCheck, ParsedRow, ParsedSheet, StoredItem } from "../content-module.js";
import { SpreadsheetError } from "../xlsx.js";
import type { Cell, SheetRow } from "../xlsx.js";
import { isRank } from "../../rules/ranks.js";
import { rankDisplayName, rankFromDisplayName } from "../../rules/catalog.js";
import type { Rank } from "../../rules/ranks.js";
import { AIRPORT_PIN } from "../airports/airport-names.js";

/**
 * Airport Spotter from Josh's 2026-12-17 "Airport Spotter - Master Questions.xlsx": header on sheet row 5 (found by
 * scanning the first rows, from column B): Rank | Correct Airport Code | Correct Airport Name | Incorrect Airport Code 1..3 |
 * Incorrect Airport Name 1..3 | File Name | provenance columns. The name columns and the provenance columns are not read:
 * airport display names come from the pinned OurAirports file, which is not client content. The old header names (LEVEL,
 * Correct Airport, Wrong Airport 1..3) are accepted as aliases, so older admin exports and test fixtures still parse.
 * The payload is `{ answer, wrong[3], sourceFile }`, the same shape the Trip dealer reads for Military.
 *
 * Ids are `apt-a<N>` (the planner assigns them). The natural key is the folded File Name + rank + correct code, and rows
 * may repeat it (user ruling 2026-12-17: one photo may serve several questions; rows 110 and 111 share file, rank and
 * answer): the planner pairs same-key rows with stored items in order.
 *
 * Left out with a warning (never guessed): a row without a photo, and a row that repeats an airport code. A code missing
 * from the OurAirports pin (TXL) imports with a warning; a hold on it is the content-holds table's job.
 */

export const AIRPORT_SPOTTER_ID = /^apt-a[1-9]\d{0,5}$/;

/** Each logical column and the header names it answers to: the 12-17 name first, then the older one. */
const HEADERS = {
  level: ["rank", "level"],
  answer: ["correct airport code", "correct airport"],
  wrong1: ["incorrect airport code 1", "wrong airport 1"],
  wrong2: ["incorrect airport code 2", "wrong airport 2"],
  wrong3: ["incorrect airport code 3", "wrong airport 3"],
  file: ["file name"],
} as const;
type Column = keyof typeof HEADERS;
const HEADER_SCAN_ROWS = 10;
const IMAGE_FILE = /\.(jpe?g|png)$/i;
const IATA = /^[A-Z]{3}$/;

export const AIRPORT_SPOTTER_EXPORT_HEADER = [
  "Id",
  "Version",
  "LEVEL",
  "Correct Airport",
  "Wrong Airport 1",
  "Wrong Airport 2",
  "Wrong Airport 3",
  "File name",
  "Status",
] as const;

/** Cell to trimmed text. Numbers and booleans are kept as written; blanks are "". */
function text(cell: Cell | undefined): string {
  if (cell === null || cell === undefined) return "";
  if (cell instanceof Date) return cell.toISOString();
  return String(cell).trim();
}

function normalise(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function findHeader(rows: SheetRow[]): { rowIndex: number; columns: Map<string, number>; at: Record<Column, number> } {
  for (let rowIndex = 0; rowIndex < Math.min(rows.length, HEADER_SCAN_ROWS); rowIndex++) {
    const columns = new Map<string, number>();
    (rows[rowIndex] ?? []).forEach((cell, column) => {
      const name = normalise(text(cell));
      if (name && !columns.has(name)) columns.set(name, column);
    });
    const at = {} as Record<Column, number>;
    for (const key of Object.keys(HEADERS) as Column[]) {
      const found = HEADERS[key].find((name) => columns.has(name));
      if (found === undefined) break;
      at[key] = columns.get(found) as number;
    }
    if (Object.keys(at).length === Object.keys(HEADERS).length) return { rowIndex, columns, at };
  }
  throw new SpreadsheetError(
    "Could not find the header row (Rank, Correct Airport Code, Incorrect Airport Code 1-3, File Name) in the first 10 rows.",
  );
}

function parseVersion(raw: Cell | undefined): number | undefined | "invalid" {
  const value = text(raw);
  if (value === "") return undefined;
  if (!/^[1-9]\d{0,8}$/.test(value)) return "invalid";
  return Number(value);
}

const PAYLOAD_KEYS = ["answer", "wrong", "sourceFile"] as const;

/**
 * The Airport Spotter payload rules, shared by the sheet parser and the staff edit endpoint: `{ answer,
 * wrong[3], sourceFile }`, all strings, no other keys. Each airport code is trimmed and upper-cased (as Unity's
 * importer does) and must then be exactly three letters A-Z; the four codes must be distinct. `sourceFile` (the
 * natural key) may be blank here: an import only warns, and the planner enforces a unique non-blank one.
 */
function validatePayload(input: unknown): PayloadCheck {
  const problems: string[] = [];
  const empty = { answer: "", wrong: ["", "", ""], sourceFile: "" };
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { data: empty, problems: ["The payload must be an object { answer, wrong, sourceFile }."] };
  }
  const record = input as Record<string, unknown>;
  const extra = Object.keys(record).filter((key) => !(PAYLOAD_KEYS as readonly string[]).includes(key));
  if (extra.length > 0) problems.push(`Unknown field(s): ${extra.slice(0, 5).join(", ")}.`);
  const str = (value: unknown, label: string): string => {
    if (typeof value === "string") return value.trim();
    problems.push(`${label} must be text.`);
    return "";
  };
  const code = (value: unknown, label: string): string => {
    const upper = str(value, label).toUpperCase();
    if (upper === "") problems.push(`${label} is missing.`);
    else if (!IATA.test(upper)) problems.push(`${label} must be a 3-letter airport code (got "${upper.slice(0, 20)}").`);
    return upper;
  };
  const answer = code(record["answer"], "Correct Airport");
  const sourceFile = str(record["sourceFile"], "File name");
  let wrong: string[] = ["", "", ""];
  if (Array.isArray(record["wrong"]) && record["wrong"].length === 3) {
    wrong = record["wrong"].map((value, i) => code(value, `Wrong Airport ${i + 1}`));
  } else {
    problems.push("wrong must be exactly three airport codes.");
  }
  const options = [answer, ...wrong];
  if (options.every((value) => IATA.test(value)) && new Set(options).size !== options.length) {
    problems.push(ALL_DIFFERENT);
  }
  return { data: { answer, wrong, sourceFile }, problems };
}

const ALL_DIFFERENT = "The correct and wrong airports must all be different.";

/** The module's natural key: folded File Name, rank and correct code, joined with NUL (the planner and the parser build it alike). */
const keyFor = (sourceFile: string, rank: Rank, answer: string): string => [sourceFile.normalize("NFC").trim().toLowerCase(), rank, answer].join("\u0000");

function parse(rows: SheetRow[]): ParsedSheet {
  const { rowIndex: headerIndex, columns, at } = findHeader(rows);
  const cell = (row: SheetRow, name: Column): string => text(row[at[name]]);
  const hasIdColumn = columns.has("id");
  const hasVersionColumn = columns.has("version");
  const parsed: ParsedRow[] = [];
  const issues: ImportIssue[] = [];
  // Without an Id column this is a client sheet. A Status column is never read.

  for (let index = headerIndex + 1; index < rows.length; index++) {
    const row = rows[index] ?? [];
    const sheetRow = index + 1;
    const level = cell(row, "level");
    const answer = cell(row, "answer");
    const wrong = [cell(row, "wrong1"), cell(row, "wrong2"), cell(row, "wrong3")];
    const file = cell(row, "file");
    const explicitId = hasIdColumn ? text(row[columns.get("id") ?? -1]) : "";

    const hasContent = answer !== "" || wrong.some((value) => value !== "") || file !== "";
    if (!hasContent) {
      if (level !== "" || explicitId !== "") {
        issues.push({
          row: sheetRow,
          ...(explicitId ? { id: explicitId } : {}),
          level: "warning",
          message: "Placeholder row (no airports) skipped.",
        });
      }
      continue;
    }

    const problems: string[] = [];
    const rank = rankFromDisplayName(level);
    if (!rank) problems.push(level === "" ? "Level is missing." : "Level is not one of Trainee, First Officer, Captain, Check Airman, Chief Pilot.");
    const check = validatePayload({ answer, wrong, sourceFile: file });
    const repeatsCode = check.problems.includes(ALL_DIFFERENT);
    problems.push(...check.problems.filter((problem) => problem !== ALL_DIFFERENT));

    let id: string | undefined;
    if (hasIdColumn) {
      id = explicitId;
      if (id === "") problems.push("Id is required when the sheet has an Id column.");
      else if (!AIRPORT_SPOTTER_ID.test(id)) problems.push("Id must look like apt-a12.");
    }

    let version: number | undefined;
    if (hasVersionColumn) {
      const result = parseVersion(row[columns.get("version") ?? -1]);
      if (result === "invalid") problems.push("Version must be a whole number of 1 or more.");
      else version = result;
    }

    const where = { row: sheetRow, ...(id ? { id } : {}) };
    if (problems.length > 0 || !rank) {
      issues.push({ ...where, level: "error", message: problems.join(" ") });
      continue;
    }
    // Never guessed: a question the sheet cannot answer is left out and reported for the client.
    if (repeatsCode) {
      issues.push({ ...where, level: "warning", message: "Left out: an airport code appears twice in the row (the client to fix)." });
      continue;
    }
    const sourceFile = String(check.data["sourceFile"]);
    if (sourceFile === "") {
      issues.push({ ...where, level: "warning", message: "Left out: the row has no photo (File Name is empty)." });
      continue;
    }
    if (!IMAGE_FILE.test(sourceFile)) issues.push({ ...where, level: "warning", message: "File name has no .jpg/.jpeg/.png extension." });
    const unpinned = [answer, ...wrong].map((code) => code.toUpperCase()).filter((code) => !Object.hasOwn(AIRPORT_PIN.airports, code));
    if (unpinned.length > 0) {
      issues.push({ ...where, level: "warning", message: `Airport code ${unpinned.join(", ")} is not in the pinned OurAirports names; the deal label is the bare code.` });
    }

    parsed.push({ row: sheetRow, id, naturalKey: keyFor(sourceFile, rank, String(check.data["answer"])), version, rank, data: check.data });
  }
  return { kind: hasIdColumn ? "admin_export" : "client_sheet", rows: parsed, issues };
}

function exportRows(items: readonly StoredItem[]): (string | number)[][] {
  const out: (string | number)[][] = [[...AIRPORT_SPOTTER_EXPORT_HEADER]];
  for (const item of items) {
    const data = item.data as { answer: string; wrong: string[]; sourceFile: string };
    out.push([
      item.id,
      item.version,
      isRank(item.rank) ? rankDisplayName(item.rank) : item.rank,
      data.answer,
      data.wrong[0] ?? "",
      data.wrong[1] ?? "",
      data.wrong[2] ?? "",
      data.sourceFile,
      item.status,
    ]);
  }
  return out;
}

export const airportSpotterMapping: ContentModuleMapping = {
  module: "airport-spotter",
  parse,
  validatePayload,
  repeatedKeys: true,
  naturalKey: (data, rank) => {
    const d = data as { sourceFile?: unknown; answer?: unknown } | null;
    return keyFor(String(d?.sourceFile ?? ""), rank, String(d?.answer ?? "").trim().toUpperCase());
  },
  formatId: (n) => {
    const id = `apt-a${n}`;
    return Number.isSafeInteger(n) && AIRPORT_SPOTTER_ID.test(id) ? id : undefined;
  },
  idNumber: (id) => (AIRPORT_SPOTTER_ID.test(id) ? Number(id.slice("apt-a".length)) : undefined),
  exportRows,
};
