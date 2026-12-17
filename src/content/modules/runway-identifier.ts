import type { ContentModuleMapping, ImportIssue, ParsedRow, ParsedSheet, PayloadCheck, StoredItem } from "../content-module.js";
import { SpreadsheetError } from "../xlsx.js";
import type { Cell, SheetRow } from "../xlsx.js";
import { isRank } from "../../rules/ranks.js";
import type { Rank } from "../../rules/ranks.js";
import { rankDisplayName, rankFromDisplayName } from "../../rules/catalog.js";

/**
 * Runway Identifier (T56; Josh's 2026-12-17 "Runway_Identifier_Satellite_Master.xlsx"). The client sheet has a header on row 1, read
 * by name: Rank | Correct Answer Airport Code | Correct Answer Airport Name | Wrong Answer #1..#4 Airport Code / Airport Name
 * (interleaved) | File Name. Our own admin export (first cell "Id" plus a "Version" cell) is read by its own column names.
 *
 * Payload `{ answer, wrong[4], sourceFile, names }` (names keyed by code: the answer and the four wrong ones); the natural key is the
 * answer's airport code; ids `rwy-a<N>` (the planner assigns them, the file name is not the key).
 * Rulings 2026-12-15: exact duplicate rows collapse, differing duplicates are all errors, photo-less rows are skipped,
 * "Check Pilot" is Check Airman (warned). ASSUMPTION: a file name made only of X is the sheets' placeholder (no photo name).
 * ASSUMPTION: code and name are drawn as a pair once Runway is dealt (the answer's name always travels with its code).
 */

export const RUNWAY_IDENTIFIER_ID = /^rwy-a[1-9]\d{0,5}$/;

export const RUNWAY_EXPORT_HEADER = [
  "Id",
  "Version",
  "Airport Name",
  "Code",
  "File name",
  "Wrong 1",
  "Wrong 2",
  "Wrong 3",
  "Wrong 4",
  "Wrong Name 1",
  "Wrong Name 2",
  "Wrong Name 3",
  "Wrong Name 4",
  "Level",
  "Status",
] as const;

const IATA = /^[A-Z]{3}$/;
const WRONG = 4;
const nums = [1, 2, 3, 4] as const;
const NAME_MAX = 200;
const PLACEHOLDER_FILE = /^X+$/i;
// Same plain-text rule as the Marketplace import (src/marketplace/bookshop-import.ts): no markup, no control characters.
const MARKUP = /<\s*[a-z/!?]/i;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/;

/** Cell to trimmed text. Numbers and booleans are kept as written; blanks are "". */
function text(cell: Cell | undefined): string {
  if (cell === null || cell === undefined) return "";
  if (cell instanceof Date) return cell.toISOString();
  return String(cell).trim();
}

function normalise(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function parseVersion(raw: Cell | undefined): number | undefined | "invalid" {
  const value = text(raw);
  if (value === "") return undefined;
  if (!/^[1-9]\d{0,8}$/.test(value)) return "invalid";
  return Number(value);
}

const PAYLOAD_KEYS = ["answer", "wrong", "sourceFile", "names"] as const;

/** The ONE payload validator (sheet parser and staff edit route). See the file comment for the shape. */
function validatePayload(input: unknown): PayloadCheck {
  const problems: string[] = [];
  const empty = { answer: "", wrong: ["", "", "", ""], sourceFile: "", names: {} };
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { data: empty, problems: ["The payload must be an object { answer, wrong, sourceFile, names }."] };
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

  const answer = code(record["answer"], "Code");
  const sourceFile = str(record["sourceFile"], "File name");
  if (sourceFile === "") problems.push("File name is missing.");
  else if (sourceFile.length > NAME_MAX) problems.push(`File name is longer than ${NAME_MAX} characters.`);
  else if (MARKUP.test(sourceFile) || CONTROL.test(sourceFile) || /[\n\t]/.test(sourceFile)) problems.push("File name must be one line of plain text.");
  let wrong: string[] = ["", "", "", ""];
  if (Array.isArray(record["wrong"]) && record["wrong"].length === WRONG) {
    wrong = record["wrong"].map((value, i) => code(value, `Wrong code ${i + 1}`));
  } else {
    problems.push("wrong must be exactly four airport codes.");
  }
  const options = [answer, ...wrong];
  const codesOk = options.every((value) => IATA.test(value));
  const distinct = new Set(options).size === options.length;
  if (codesOk && !distinct) problems.push("The correct and wrong airports must all be different.");

  const names: Record<string, string> = {};
  const rawNames = record["names"];
  if (rawNames === null || typeof rawNames !== "object" || Array.isArray(rawNames)) {
    problems.push("names must be an object mapping each of the five codes to its airport name.");
  } else {
    const entries = Object.entries(rawNames as Record<string, unknown>);
    for (const [key, value] of entries) {
      const label = `Airport name for ${key.trim().toUpperCase().slice(0, 20)}`;
      const name = typeof value === "string" ? value.trim() : "";
      if (typeof value !== "string") problems.push(`${label} must be text.`);
      else if (name === "") problems.push(`${label} is missing.`);
      else if (name.length > NAME_MAX) problems.push(`${label} is longer than ${NAME_MAX} characters.`);
      else if (MARKUP.test(name) || CONTROL.test(name)) problems.push(`${label} contains markup (<...) or control characters; only plain text is accepted.`);
      else if (/[\n\t]/.test(name)) problems.push(`${label} must be one line.`);
      names[key.trim().toUpperCase()] = name;
    }
    if (codesOk && distinct) {
      const keys = Object.keys(names).sort();
      if (entries.length !== WRONG + 1 || keys.join() !== [...options].sort().join()) problems.push("names must have exactly the five codes (the correct and the four wrong ones).");
    }
  }
  return { data: { answer, wrong, sourceFile, names }, problems };
}

/** One sheet row, by field, before checks. */
type Entry = {
  row: number;
  id: string;
  version: Cell | undefined;
  name: string;
  code: string;
  file: string;
  wrong: string[];
  wrongNames: string[];
  level: string;
  /** All trimmed cells, compared for the exact-duplicate rule. */
  cells: string[];
};

function isAdminExport(first: SheetRow | undefined): boolean {
  if (!first || text(first[0]) !== "Id") return false;
  return first.some((cell) => ["version", "airport name"].includes(normalise(text(cell))));
}

/** Column index by normalised header; the first of the aliases that is present wins. */
function columnReader(rows: SheetRow[], what: string, required: readonly (readonly string[])[]): (raw: SheetRow, names: readonly string[]) => string {
  const columns = new Map<string, number>();
  (rows[0] ?? []).forEach((cell, column) => {
    const name = normalise(text(cell));
    if (name && !columns.has(name)) columns.set(name, column);
  });
  const missing = required.filter((aliases) => !aliases.some((alias) => columns.has(normalise(alias)))).map((aliases) => aliases[0]);
  if (missing.length > 0) throw new SpreadsheetError(`Could not read the ${what}: missing column(s) ${missing.join(", ")}.`);
  return (raw, names) => {
    const found = names.find((name) => columns.has(normalise(name)));
    return found === undefined ? "" : text(raw[columns.get(normalise(found)) as number]);
  };
}

const LEVEL = ["Level", "Rank"] as const;

function clientEntries(rows: SheetRow[]): Entry[] {
  const wrongCode = (n: number) => `Wrong Answer #${n} Airport Code`;
  const wrongName = (n: number) => `Wrong Answer #${n} Airport Name`;
  const read = columnReader(rows, "Runway Identifier sheet (header on row 1)", [
    ["Rank"], ["Correct Answer Airport Code"], ["Correct Answer Airport Name"], ["File Name"],
    ...nums.flatMap((n) => [[wrongCode(n)], [wrongName(n)]]),
  ]);
  const out: Entry[] = [];
  for (let index = 1; index < rows.length; index++) {
    const raw = rows[index] ?? [];
    if (raw.every((cell) => text(cell) === "")) continue;
    const wrong = nums.map((n) => read(raw, [wrongCode(n)]));
    const wrongNames = nums.map((n) => read(raw, [wrongName(n)]));
    const name = read(raw, ["Correct Answer Airport Name"]);
    const code = read(raw, ["Correct Answer Airport Code"]);
    const file = read(raw, ["File Name"]);
    const level = read(raw, ["Rank"]);
    out.push({ row: index + 1, id: "", version: undefined, name, code, file, wrong, wrongNames, level, cells: [level, code, name, file, ...wrong, ...wrongNames] });
  }
  return out;
}

function exportEntries(rows: SheetRow[]): Entry[] {
  const versionColumn = (rows[0] ?? []).findIndex((cell) => normalise(text(cell)) === "version");
  const read = columnReader(rows, "export", [...RUNWAY_EXPORT_HEADER.filter((n) => n !== "Status" && n !== "Level").map((n): readonly string[] => [n]), LEVEL]);
  const out: Entry[] = [];
  for (let index = 1; index < rows.length; index++) {
    const raw = rows[index] ?? [];
    const cell = (name: string): string => read(raw, [name]);
    const entry: Entry = {
      row: index + 1,
      id: cell("Id"),
      version: raw[versionColumn],
      name: cell("Airport Name"),
      code: cell("Code"),
      file: cell("File name"),
      wrong: nums.map((n) => cell(`Wrong ${n}`)),
      wrongNames: nums.map((n) => cell(`Wrong Name ${n}`)),
      level: read(raw, LEVEL),
      cells: [],
    };
    if (entry.id === "" && entry.code === "" && entry.file === "" && entry.level === "") continue;
    out.push(entry);
  }
  return out;
}

function parse(rows: SheetRow[]): ParsedSheet {
  const admin = isAdminExport(rows[0]);
  const issues: ImportIssue[] = [];
  let entries = admin ? exportEntries(rows) : clientEntries(rows);
  const at = (e: Entry) => ({ row: e.row, ...(e.id ? { id: e.id } : {}) });
  const failed = new Set<number>();
  const error = (e: Entry, message: string) => {
    failed.add(e.row);
    issues.push({ ...at(e), level: "error", message });
  };

  if (!admin) {
    // Duplicates first, on every row (photo-less ones too): equal rows collapse into the first, differing rows are all errors.
    const byCode = new Map<string, Entry[]>();
    for (const e of entries) if (e.code !== "") byCode.set(e.code.toUpperCase(), [...(byCode.get(e.code.toUpperCase()) ?? []), e]);
    const dropped = new Set<number>();
    for (const [code, group] of byCode) {
      if (group.length < 2) continue;
      const head = group[0] as Entry;
      if (group.every((e) => e.cells.join("\u0000") === head.cells.join("\u0000"))) {
        for (const e of group.slice(1)) {
          dropped.add(e.row);
          issues.push({ row: e.row, level: "warning", message: `Same as row ${head.row}, collapsed (airport code ${code}).` });
        }
      } else {
        const where = group.map((e) => e.row).join(", ");
        for (const e of group) error(e, `Airport code ${code} appears on rows ${where} with different content; for Josh to fix.`);
      }
    }
    entries = entries.filter((e) => !dropped.has(e.row));
    // Photo-less rows are not stored.
    entries = entries.filter((e) => {
      if (failed.has(e.row)) return true;
      if (e.file !== "" && !PLACEHOLDER_FILE.test(e.file)) return true;
      issues.push({ row: e.row, level: "warning", message: "No photo file name yet; row skipped." });
      return false;
    });
  }

  const kept: (ParsedRow & { file: string })[] = [];
  for (const e of entries) {
    if (failed.has(e.row)) continue;
    const problems: string[] = [];
    const rank: Rank | undefined = e.level.toLowerCase() === "check pilot" ? "check-airman" : rankFromDisplayName(e.level);
    if (!rank) problems.push(e.level === "" ? "Level is missing." : "Level is not one of Trainee, First Officer, Captain, Check Airman, Chief Pilot.");
    const answer = e.code.toUpperCase();
    const wrong = e.wrong.map((value) => value.toUpperCase());
    const names: Record<string, string> = { [answer]: e.name };
    wrong.forEach((value, i) => (names[value] = e.wrongNames[i] ?? ""));
    const check = validatePayload({ answer: e.code, wrong: e.wrong, sourceFile: e.file, names });
    problems.push(...check.problems);
    let id: string | undefined;
    if (admin) {
      id = e.id;
      if (id === "") problems.push("Id is required when the sheet has an Id column.");
      else if (!RUNWAY_IDENTIFIER_ID.test(id)) problems.push("Id must look like rwy-a12.");
    }
    let version: number | undefined;
    if (admin) {
      const result = parseVersion(e.version);
      if (result === "invalid") problems.push("Version must be a whole number of 1 or more.");
      else version = result;
    }
    if (problems.length > 0 || !rank) {
      error(e, problems.join(" "));
      continue;
    }
    if (e.level.toLowerCase() === "check pilot") {
      issues.push({ ...at(e), level: "warning", message: 'Level "Check Pilot" read as Check Airman. Client to confirm.' });
    }
    kept.push({ row: e.row, id, naturalKey: String(check.data["answer"]), version, rank, data: check.data, file: String(check.data["sourceFile"]) });
  }

  // The media link joins on the photo name, so two different airports may not share one.
  const byFile = new Map<string, typeof kept>();
  for (const k of kept) byFile.set(k.file, [...(byFile.get(k.file) ?? []), k]);
  const shared = new Set<number>();
  for (const [file, group] of byFile) {
    if (new Set(group.map((k) => k.naturalKey)).size < 2) continue;
    const where = group.map((k) => k.row).join(", ");
    for (const k of group) {
      shared.add(k.row);
      issues.push({ row: k.row, ...(k.id ? { id: k.id } : {}), level: "error", message: `File name "${file}" is used on rows ${where} for different airports; each photo belongs to one airport.` });
    }
  }
  issues.sort((a, b) => a.row - b.row);
  const parsed: ParsedRow[] = kept.filter((k) => !shared.has(k.row)).map(({ file: _file, ...row }) => row);
  return { kind: admin ? "admin_export" : "client_sheet", rows: parsed, issues };
}

function exportRows(items: readonly StoredItem[]): (string | number)[][] {
  const out: (string | number)[][] = [[...RUNWAY_EXPORT_HEADER]];
  for (const item of items) {
    // Old stored shapes (wrong[3], state, size) export too: missing wrong answers are blank, state and size are not exported.
    const data = item.data as { answer: string; wrong?: string[]; sourceFile: string; names?: Record<string, string> };
    const names = data.names ?? {};
    const wrong = nums.map((_, i) => data.wrong?.[i] ?? "");
    out.push([
      item.id,
      item.version,
      names[data.answer] ?? "",
      data.answer,
      data.sourceFile,
      ...wrong,
      ...wrong.map((code) => names[code] ?? ""),
      isRank(item.rank) ? rankDisplayName(item.rank) : item.rank,
      item.status,
    ]);
  }
  return out;
}

export const runwayIdentifierMapping: ContentModuleMapping = {
  module: "runway-identifier",
  keyLabel: "Airport code",
  parse,
  validatePayload,
  naturalKey: (data) => String((data as { answer?: unknown } | null)?.answer ?? "").trim().toUpperCase(),
  formatId: (n) => {
    const id = `rwy-a${n}`;
    return Number.isSafeInteger(n) && RUNWAY_IDENTIFIER_ID.test(id) ? id : undefined;
  },
  idNumber: (id) => (RUNWAY_IDENTIFIER_ID.test(id) ? Number(id.slice("rwy-a".length)) : undefined),
  exportRows,
};
