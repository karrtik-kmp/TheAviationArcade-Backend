import type { ContentModuleMapping, ImportIssue, PayloadCheck, ParsedRow, ParsedSheet, StoredItem } from "../content-module.js";
import { SpreadsheetError } from "../xlsx.js";
import type { Cell, SheetRow } from "../xlsx.js";
import { isRank } from "../../rules/ranks.js";
import { rankDisplayName, rankFromDisplayName } from "../../rules/catalog.js";

/**
 * Aircraft Identifier (commercial; module `identifier`) from the client's "Airplane Identifier - Master Questions.xlsx"
 * (Josh's 2026-12-17 snapshot): header on sheet row 5 from column B (found by scanning the first rows), then one photo question
 * per row: Rank, Correct Answer, Incorrect Answer 1-5, Category, File Name, ..., Aircraft Family, Body Type, Engine Count. Other
 * columns (Image Status, Original File Name, Source, Photographer, links) are ignored. The older names stay as aliases
 * (Level, Wrong Answer N, file) so test fixtures and older admin exports still read.
 *
 * The payload is `{ answer, wrong[3..5], sourceFile, family, bodyType, engineCount: int|null, category }`; blank wrong answers are
 * dropped and the server draws 3 at deal time. A blank family, body type or category is "", a blank engine count is null.
 *
 * IDS ARE THE PLANNER'S: `ai-a<N>`, N = the 1-based count of kept rows in sheet order into an empty module. The natural key is
 * File Name (folded) + rank, and several rows may share one (`repeatedKeys`): they pair with stored items in order. A staff rank
 * edit changes the key, so the next client sheet retires that item and creates a new id.
 *
 * CORRECTIONS (client sheets only; an admin export is taken as written), each a warning "Corrected on import: ...":
 * `\bBoing\b` -> `Boeing` in the answer labels; a file name `<stem>/<jpg|jpeg|png>` -> `<stem>.<ext lower-case>`.
 *
 * LEFT OUT, each a warning "Left out: ..." (a row Unity would also refuse): no photo file, an empty answer, fewer than 3 wrong
 * answers, a wrong answer that repeats within the row or equals the correct answer (case-insensitive).
 */

/** `ai-a<N>`. */
export const IDENTIFIER_ID = /^ai-a[1-9]\d{0,5}$/;

const HEADER_SCAN_ROWS = 10;
const IMAGE_FILE = /\.(jpe?g|png)$/i;
const BOING = /\bBoing\b/;
const BOING_ALL = /\bBoing\b/g;
const SLASH_EXTENSION = /^(.+)[/\\](jpe?g|png)$/i;
const MAX_WRONG = 5;

export const IDENTIFIER_EXPORT_HEADER = [
  "Id",
  "Version",
  "Rank",
  "Correct Answer",
  "Incorrect Answer 1",
  "Incorrect Answer 2",
  "Incorrect Answer 3",
  "Incorrect Answer 4",
  "Incorrect Answer 5",
  "File Name",
  "Aircraft Family",
  "Body Type",
  "Engine Count",
  "Category",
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

/** Trimmed, NFC, case-insensitive: how `matchPhoto` (and content-holds) compare a file name. */
const foldFile = (value: string): string => value.normalize("NFC").trim().toLowerCase();

/** The natural key of one question: its photo and its rank ("" without a photo, which the planner refuses). */
const keyOf = (sourceFile: string, rank: string): string => (foldFile(sourceFile) === "" ? "" : `${foldFile(sourceFile)}\u0000${rank}`);

type Columns = Map<string, number>;

/** Index of the first header present under any of the names, or -1. */
const columnOf = (columns: Columns, ...names: string[]): number => {
  for (const name of names) {
    const index = columns.get(name);
    if (index !== undefined) return index;
  }
  return -1;
};

const wrongNames = (n: number): string[] => [`incorrect answer ${n}`, `wrong answer ${n}`];

function hasRequired(columns: Columns): boolean {
  return (
    columnOf(columns, "rank", "level") >= 0 &&
    columnOf(columns, "correct answer") >= 0 &&
    [1, 2, 3].every((n) => columnOf(columns, ...wrongNames(n)) >= 0) &&
    columnOf(columns, "file name", "file") >= 0
  );
}

function findHeader(rows: SheetRow[]): { rowIndex: number; columns: Columns } {
  for (let rowIndex = 0; rowIndex < Math.min(rows.length, HEADER_SCAN_ROWS); rowIndex++) {
    const columns: Columns = new Map();
    (rows[rowIndex] ?? []).forEach((cell, column) => {
      const name = normalise(text(cell));
      if (name && !columns.has(name)) columns.set(name, column);
    });
    if (hasRequired(columns)) return { rowIndex, columns };
  }
  throw new SpreadsheetError("Could not find the header row (Rank, Correct Answer, Incorrect Answer 1-3, File Name) in the first 10 rows.");
}

function parseVersion(raw: Cell | undefined): number | undefined | "invalid" {
  const value = text(raw);
  if (value === "") return undefined;
  if (!/^[1-9]\d{0,8}$/.test(value)) return "invalid";
  return Number(value);
}

const PAYLOAD_KEYS = ["answer", "wrong", "sourceFile", "family", "bodyType", "engineCount", "category"] as const;

/**
 * The Identifier payload rules, shared by the sheet parser and the staff edit endpoint: `{ answer, wrong[3..5], sourceFile,
 * family, bodyType, engineCount, category }`, no other keys; the answer and every wrong answer present after trimming and all
 * distinct after normalising (trim, collapse whitespace, lower-case). `sourceFile` may be blank here: an import only warns.
 * A missing family, body type, engine count or category (a legacy stored item) reads as "" / null, so it stays valid.
 */
function validatePayload(input: unknown): PayloadCheck {
  const problems: string[] = [];
  const empty = { answer: "", wrong: ["", "", ""], sourceFile: "", family: "", bodyType: "", engineCount: null, category: "" };
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { data: empty, problems: ["The payload must be an object { answer, wrong, sourceFile, family, bodyType, engineCount, category }."] };
  }
  const record = input as Record<string, unknown>;
  const extra = Object.keys(record).filter((key) => !(PAYLOAD_KEYS as readonly string[]).includes(key));
  if (extra.length > 0) problems.push(`Unknown field(s): ${extra.slice(0, 5).join(", ")}.`);
  const str = (value: unknown, label: string): string => {
    if (typeof value === "string") return value.trim();
    problems.push(`${label} must be text.`);
    return "";
  };
  const optional = (key: string, label: string): string => (record[key] === undefined ? "" : str(record[key], label));
  const answer = str(record["answer"], "Correct Answer");
  const sourceFile = str(record["sourceFile"], "File Name");
  const family = optional("family", "Aircraft Family");
  const bodyType = optional("bodyType", "Body Type");
  const category = optional("category", "Category");
  const rawCount = record["engineCount"] ?? null;
  let engineCount: number | null = null;
  if (rawCount !== null) {
    if (typeof rawCount === "number" && Number.isSafeInteger(rawCount) && rawCount >= 0) engineCount = rawCount;
    else problems.push("Engine Count must be a whole number or blank.");
  }
  let wrong: string[] = [];
  if (Array.isArray(record["wrong"]) && record["wrong"].length >= 3 && record["wrong"].length <= MAX_WRONG) {
    wrong = record["wrong"].map((value, i) => str(value, `Incorrect Answer ${i + 1}`));
  } else {
    problems.push("wrong must be 3 to 5 answers.");
  }
  if (answer === "") problems.push("Correct Answer is missing.");
  wrong.forEach((value, i) => {
    if (value === "") problems.push(`Incorrect Answer ${i + 1} is missing.`);
  });
  if (answer !== "" && wrong.length > 0 && wrong.every((value) => value !== "")) {
    const options = [answer, ...wrong].map(normalise);
    if (new Set(options).size !== options.length) problems.push("The correct and wrong answers must all be different.");
  }
  return { data: { answer, wrong: wrong.length > 0 ? wrong : empty.wrong, sourceFile, family, bodyType, engineCount, category }, problems };
}

/** Why the question cannot be dealt, or undefined. Same comparison as `validatePayload`, so a kept row never fails it. */
function leaveOutReason(answer: string, wrong: readonly string[], sourceFile: string): string | undefined {
  if (sourceFile === "") return "no photo file";
  if (!answer) return "an answer cell is empty";
  if (wrong.length < 3) return `only ${wrong.length} wrong answer${wrong.length === 1 ? "" : "s"}, at least 3 are needed`;
  const folded = wrong.map(normalise);
  if (folded.includes(normalise(answer))) return `the correct answer \`${answer}\` is also listed as a wrong answer`;
  if (new Set(folded).size < folded.length) return "two wrong answers are the same, so the player would see duplicate choices";
  return undefined;
}

function parse(rows: SheetRow[]): ParsedSheet {
  const { rowIndex: headerIndex, columns } = findHeader(rows);
  const at = (row: SheetRow, ...names: string[]): Cell | undefined => row[columnOf(columns, ...names)];
  const cell = (row: SheetRow, ...names: string[]): string => text(at(row, ...names));
  const hasIdColumn = columns.has("id");
  const hasVersionColumn = columns.has("version");
  const parsed: ParsedRow[] = [];
  const issues: ImportIssue[] = [];

  for (let index = headerIndex + 1; index < rows.length; index++) {
    const row = rows[index] ?? [];
    const sheetRow = index + 1;
    const level = cell(row, "rank", "level");
    let answer = cell(row, "correct answer");
    let wrong = Array.from({ length: MAX_WRONG }, (_, i) => cell(row, ...wrongNames(i + 1))).filter((value) => value !== "");
    let sourceFile = cell(row, "file name", "file");
    const explicitId = hasIdColumn ? cell(row, "id") : "";

    // A row with neither an answer nor a file is skipped; one with a Rank or other cells only is worth a mention.
    if (answer === "" && sourceFile === "") {
      if (level !== "" || explicitId !== "" || wrong.length > 0) {
        issues.push({
          row: sheetRow,
          ...(explicitId ? { id: explicitId } : {}),
          level: "warning",
          message: "Placeholder row (no answer and no file) skipped.",
        });
      }
      continue;
    }

    const warnings: string[] = [];
    if (!hasIdColumn) {
      // 1. the file name fix
      const slash = SLASH_EXTENSION.exec(sourceFile);
      if (slash) {
        const fixed = `${slash[1]}.${(slash[2] ?? "").toLowerCase()}`;
        warnings.push(`Corrected on import: file name \`${sourceFile}\` corrected to \`${fixed}\`.`);
        sourceFile = fixed;
      }
      // 2. the label fixes
      const fixLabel = (label: string, name: string): string => {
        if (!BOING.test(label)) return label;
        warnings.push(`Corrected on import: ${name} "Boing" corrected to "Boeing" (\`${label}\`).`);
        return label.replace(BOING_ALL, "Boeing");
      };
      answer = fixLabel(answer, "Correct Answer");
      wrong = wrong.map((label, i) => fixLabel(label, `Incorrect Answer ${i + 1}`));
      // 3. the leave-out check, before any validation
      const reason = leaveOutReason(answer, wrong, sourceFile);
      if (reason !== undefined) {
        for (const message of warnings) issues.push({ row: sheetRow, level: "warning", message });
        issues.push({
          row: sheetRow,
          level: "warning",
          message: `Left out: ${reason}. Row ${sheetRow} (\`${sourceFile}\`). Answers: ${[answer, ...wrong].join(" / ")}`,
        });
        continue;
      }
    }

    const problems: string[] = [];
    const rank = rankFromDisplayName(level);
    if (!rank) problems.push(level === "" ? "Rank is missing." : "Rank is not one of Trainee, First Officer, Captain, Check Airman, Chief Pilot.");

    const rawCount = cell(row, "engine count");
    let engineCount: number | null = null;
    if (rawCount !== "") {
      if (/^\d{1,3}$/.test(rawCount)) engineCount = Number(rawCount);
      else problems.push("Engine Count must be a whole number or blank.");
    }
    const check = validatePayload({
      answer,
      wrong,
      sourceFile,
      family: cell(row, "aircraft family"),
      bodyType: cell(row, "body type"),
      engineCount,
      category: cell(row, "category"),
    });
    problems.push(...check.problems);

    let id: string | undefined;
    if (hasIdColumn) {
      id = explicitId;
      if (id === "") problems.push("Id is required when the sheet has an Id column.");
      else if (!IDENTIFIER_ID.test(id)) problems.push("Id must look like ai-a12.");
    }

    let version: number | undefined;
    if (hasVersionColumn) {
      const result = parseVersion(at(row, "version"));
      if (result === "invalid") problems.push("Version must be a whole number of 1 or more.");
      else version = result;
    }

    if (problems.length > 0 || !rank) {
      issues.push({ row: sheetRow, ...(id ? { id } : {}), level: "error", message: problems.join(" ") });
      continue;
    }

    for (const message of warnings) issues.push({ row: sheetRow, ...(id ? { id } : {}), level: "warning", message });
    const kept = String(check.data["sourceFile"]);
    if (!IMAGE_FILE.test(kept)) {
      issues.push({ row: sheetRow, ...(id ? { id } : {}), level: "warning", message: kept === "" ? "File name is empty." : "File name has no .jpg/.jpeg/.png extension." });
    }

    parsed.push({ row: sheetRow, id, naturalKey: keyOf(kept, rank), version, rank, data: check.data });
  }
  return { kind: hasIdColumn ? "admin_export" : "client_sheet", rows: parsed, issues };
}

/** Tolerant of items stored in an older shape (no family, body type, engine count or category). */
function exportRows(items: readonly StoredItem[]): (string | number)[][] {
  const out: (string | number)[][] = [[...IDENTIFIER_EXPORT_HEADER]];
  const str = (value: unknown): string => (typeof value === "string" ? value : "");
  for (const item of items) {
    const data = (item.data ?? {}) as Record<string, unknown>;
    const wrong = Array.isArray(data["wrong"]) ? data["wrong"].map(str) : [];
    const count = data["engineCount"];
    out.push([
      item.id,
      item.version,
      isRank(item.rank) ? rankDisplayName(item.rank) : item.rank,
      str(data["answer"]),
      ...Array.from({ length: MAX_WRONG }, (_, i) => wrong[i] ?? ""),
      str(data["sourceFile"]),
      str(data["family"]),
      str(data["bodyType"]),
      typeof count === "number" ? count : "",
      str(data["category"]),
      item.status,
    ]);
  }
  return out;
}

export const aircraftIdentifierMapping: ContentModuleMapping = {
  module: "identifier",
  parse,
  validatePayload,
  repeatedKeys: true,
  naturalKey: (data, rank) => keyOf(String((data as { sourceFile?: unknown } | null)?.sourceFile ?? ""), rank),
  formatId: (n) => {
    const id = `ai-a${n}`;
    return Number.isSafeInteger(n) && IDENTIFIER_ID.test(id) ? id : undefined;
  },
  idNumber: (id) => (IDENTIFIER_ID.test(id) ? Number(id.slice("ai-a".length)) : undefined),
  exportRows,
};
