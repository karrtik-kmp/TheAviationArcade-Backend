import type { ContentModuleMapping, ImportIssue, PayloadCheck, ParsedRow, ParsedSheet, StoredItem } from "../content-module.js";
import { SpreadsheetError } from "../xlsx.js";
import type { Cell, SheetRow } from "../xlsx.js";
import { isRank } from "../../rules/ranks.js";
import { MILITARY_PINNED_IDS, pinnedMilitaryId } from "./military-pins.js";
import { rankDisplayName, rankFromDisplayName } from "../../rules/catalog.js";

/**
 * Military Aircraft Identifier (module id aircraft-identifier-military) from the client's sheets: the 12-17 "Master Questions" layout
 * (title rows, header on sheet row 5 from column B: Rank, Correct Answer, Incorrect Answer 1-5, File Name, ..., Original File Name,
 * Photographer) and the older 11-24 layout (Level, Wrong Answer 1-3, file), found by scanning the first rows. Ids are mil-a<N>: a row
 * whose Original File Name (or File Name) is in MILITARY_PINNED_IDS keeps the id that file had in the 11-24 sheet; other rows take the
 * next free number, matched by File Name afterwards. Values are stored as written except for trimming surrounding whitespace; typos in
 * file names are kept and only reported as warnings.
 */

export const MILITARY_ID = /^mil-a[1-9]\d{0,5}$/;

/** Header names per column, canonical (the 12-17 wording) first, then the older aliases. */
const HEADERS = {
  rank: ["rank", "level"],
  answer: ["correct answer"],
  wrong: [1, 2, 3, 4, 5].map((n) => [`incorrect answer ${n}`, `wrong answer ${n}`]),
  file: ["file name", "file"],
  original: ["original file name"],
  photographer: ["photographer"],
} as const;
const MIN_WRONG = 3;
const MAX_WRONG = 5;
const HEADER_SCAN_ROWS = 10;
const IMAGE_FILE = /\.(jpe?g|png)$/i;

export const MILITARY_EXPORT_HEADER = [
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
  "Photographer",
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

type Columns = { map: Map<string, number>; at: (row: SheetRow, names: readonly string[]) => string };

/** The first of the leading rows that has every required header (under either wording). */
function findHeader(rows: SheetRow[]): { rowIndex: number; columns: Columns } {
  for (let rowIndex = 0; rowIndex < Math.min(rows.length, HEADER_SCAN_ROWS); rowIndex++) {
    const map = new Map<string, number>();
    (rows[rowIndex] ?? []).forEach((cell, column) => {
      const name = normalise(text(cell));
      if (name && !map.has(name)) map.set(name, column);
    });
    const has = (names: readonly string[]) => names.some((n) => map.has(n));
    const required = [HEADERS.rank, HEADERS.answer, ...HEADERS.wrong.slice(0, MIN_WRONG), HEADERS.file, HEADERS.photographer];
    if (required.every(has)) {
      const at = (row: SheetRow, names: readonly string[]): string => {
        const name = names.find((n) => map.has(n));
        return name === undefined ? "" : text(row[map.get(name) as number]);
      };
      return { rowIndex, columns: { map, at } };
    }
  }
  throw new SpreadsheetError(
    "Could not find the header row (Rank, Correct Answer, Incorrect Answer 1-3, File Name, Photographer) in the first 10 rows.",
  );
}

function parseVersion(raw: Cell | undefined): number | undefined | "invalid" {
  const value = text(raw);
  if (value === "") return undefined;
  if (!/^[1-9]\d{0,8}$/.test(value)) return "invalid";
  return Number(value);
}

const PAYLOAD_KEYS = ["answer", "wrong", "sourceFile", "photographer"] as const;

/**
 * The Military payload rules, shared by the sheet parser and the staff edit endpoint: `{ answer, wrong[3..5],
 * sourceFile, photographer }`, all strings, no other keys; answer and every wrong answer present after
 * trimming and all distinct after normalising. `sourceFile` (the natural key) and `photographer` may be
 * blank here: an import only warns, and the planner enforces a unique non-blank `sourceFile`.
 */
function validatePayload(input: unknown): PayloadCheck {
  const problems: string[] = [];
  const empty = { answer: "", wrong: ["", "", ""], sourceFile: "", photographer: "" };
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { data: empty, problems: ["The payload must be an object { answer, wrong, sourceFile, photographer }."] };
  }
  const record = input as Record<string, unknown>;
  const extra = Object.keys(record).filter((key) => !(PAYLOAD_KEYS as readonly string[]).includes(key));
  if (extra.length > 0) problems.push(`Unknown field(s): ${extra.slice(0, 5).join(", ")}.`);
  const str = (value: unknown, label: string): string => {
    if (typeof value === "string") return value.trim();
    problems.push(`${label} must be text.`);
    return "";
  };
  const answer = str(record["answer"], "Correct Answer");
  const sourceFile = str(record["sourceFile"], "file");
  const photographer = str(record["photographer"], "Photographer");
  let wrong: string[] = ["", "", ""];
  if (Array.isArray(record["wrong"]) && record["wrong"].length >= MIN_WRONG && record["wrong"].length <= MAX_WRONG) {
    wrong = record["wrong"].map((value, i) => str(value, `Incorrect Answer ${i + 1}`));
  } else {
    problems.push("wrong must be three to five answers.");
  }
  if (answer === "") problems.push("Correct Answer is missing.");
  wrong.forEach((value, i) => {
    if (value === "") problems.push(`Incorrect Answer ${i + 1} is missing.`);
  });
  if (answer !== "" && wrong.every((value) => value !== "")) {
    const options = [answer, ...wrong].map(normalise);
    if (new Set(options).size !== options.length) problems.push("The correct and wrong answers must all be different.");
  }
  return { data: { answer, wrong, sourceFile, photographer }, problems };
}

function parse(rows: SheetRow[]): ParsedSheet {
  const { rowIndex: headerIndex, columns } = findHeader(rows);
  const hasIdColumn = columns.map.has("id");
  const hasVersionColumn = columns.map.has("version");
  const parsed: ParsedRow[] = [];
  const issues: ImportIssue[] = [];
  // Without an Id column this is a client sheet: ids are the planner's job (a pinned row keeps its old id, a row matched by
  // `File Name` keeps the stored one, the rest take the next free mil-aN). A Status column, if present, is never read.

  for (let index = headerIndex + 1; index < rows.length; index++) {
    const row = rows[index] ?? [];
    const sheetRow = index + 1;
    const level = columns.at(row, HEADERS.rank);
    const answer = columns.at(row, HEADERS.answer);
    const allWrong = HEADERS.wrong.map((names) => columns.at(row, names));
    const wrong = allWrong.filter((value) => value !== ""); // blanks dropped, order kept
    const sourceFile = columns.at(row, HEADERS.file);
    const original = columns.at(row, HEADERS.original);
    const photographer = columns.at(row, HEADERS.photographer);
    const explicitId = hasIdColumn ? columns.at(row, ["id"]) : "";

    const hasContent = answer !== "" || wrong.length > 0 || sourceFile !== "" || photographer !== "";
    if (!hasContent) {
      // Entirely blank rows are ignored; a row with only a Rank (or Id) is a placeholder worth mentioning.
      if (level !== "" || explicitId !== "") {
        issues.push({
          row: sheetRow,
          ...(explicitId ? { id: explicitId } : {}),
          level: "warning",
          message: "Placeholder row (no answers) skipped.",
        });
      }
      continue;
    }

    // A client-sheet row with content but no photo file is left out. A warning, because the import only blocks on errors and conflicts.
    if (!hasIdColumn && sourceFile === "") {
      issues.push({
        row: sheetRow,
        level: "warning",
        message: `Left out: no photo file. Row ${sheetRow} (\`${answer}\`). Answers: ${[answer, ...wrong].join(" / ")}`,
      });
      continue;
    }
    // A client-sheet row with fewer than 3 wrong answers, or an answer repeated within the row, is left out with a warning.
    if (!hasIdColumn && answer !== "") {
      const options = [answer, ...wrong].map(normalise);
      if (wrong.length < MIN_WRONG || new Set(options).size !== options.length) {
        issues.push({
          row: sheetRow,
          level: "warning",
          message: `Left out: ${wrong.length < MIN_WRONG ? `only ${wrong.length} incorrect answer(s)` : "an answer is repeated in the row"}. Row ${sheetRow} (\`${answer}\`). Answers: ${[answer, ...wrong].join(" / ")}`,
        });
        continue;
      }
    }

    const problems: string[] = [];
    const rank = rankFromDisplayName(level);
    if (!rank) problems.push(level === "" ? "Rank is missing." : "Rank is not one of Trainee, First Officer, Captain, Check Airman, Chief Pilot.");
    const check = validatePayload({ answer, wrong, sourceFile, photographer });
    problems.push(...check.problems);

    let id: string | undefined;
    if (hasIdColumn) {
      id = explicitId;
      if (id === "") problems.push("Id is required when the sheet has an Id column.");
      else if (!MILITARY_ID.test(id)) problems.push("Id must look like mil-a12.");
    }

    let version: number | undefined;
    if (hasVersionColumn) {
      const result = parseVersion(columns.map.has("version") ? row[columns.map.get("version") as number] : undefined);
      if (result === "invalid") problems.push("Version must be a whole number of 1 or more.");
      else version = result;
    }

    if (problems.length > 0 || !rank) {
      issues.push({ row: sheetRow, ...(id ? { id } : {}), level: "error", message: problems.join(" ") });
      continue;
    }

    if (!IMAGE_FILE.test(sourceFile)) {
      issues.push({
        row: sheetRow,
        ...(id ? { id } : {}),
        level: "warning",
        message: sourceFile === "" ? "File name is empty." : "File name has no .jpg/.jpeg/.png extension.",
      });
    }
    if (photographer === "") issues.push({ row: sheetRow, ...(id ? { id } : {}), level: "warning", message: "Photographer is missing." });

    const pinnedId = hasIdColumn ? undefined : ((original && pinnedMilitaryId(original)) || pinnedMilitaryId(sourceFile));
    parsed.push({
      row: sheetRow,
      id,
      naturalKey: sourceFile.normalize("NFC"),
      version,
      rank,
      data: check.data,
      ...(pinnedId ? { pinnedId } : {}),
    });
  }
  // The 12-17 layout (header "Rank") carries the 11-24 file names in "Original File Name"; without them no row keeps its mil-aN.
  if (!hasIdColumn && columns.map.has("rank") && parsed.length > 0 && (!columns.map.has("original file name") || !parsed.some((r) => r.pinnedId))) {
    issues.push({
      row: headerIndex + 1,
      level: "warning",
      message: !columns.map.has("original file name")
        ? 'No "Original File Name" column: no row can keep its pinned mil-a<N> id, so every row takes a new number.'
        : "No row's Original File Name is in the pinned 11-24 table: no row keeps its pinned mil-a<N> id.",
    });
  }
  return { kind: hasIdColumn ? "admin_export" : "client_sheet", rows: parsed, issues };
}

function exportRows(items: readonly StoredItem[]): (string | number)[][] {
  const out: (string | number)[][] = [[...MILITARY_EXPORT_HEADER]];
  for (const item of items) {
    const data = item.data as { answer: string; wrong: string[]; sourceFile: string; photographer: string };
    out.push([
      item.id,
      item.version,
      isRank(item.rank) ? rankDisplayName(item.rank) : item.rank,
      data.answer,
      ...Array.from({ length: MAX_WRONG }, (_, n) => data.wrong?.[n] ?? ""),
      data.sourceFile,
      data.photographer,
      item.status,
    ]);
  }
  return out;
}

export const militaryMapping: ContentModuleMapping = {
  module: "aircraft-identifier-military",
  parse,
  validatePayload,
  // Every pinned number plus the retired mil-a7: a number is never reused, even if a later sheet drops the pinned rows.
  pinnedIds: [...new Set([...Object.values(MILITARY_PINNED_IDS), "mil-a7"])],
  naturalKey: (data) => String((data as { sourceFile?: unknown } | null)?.sourceFile ?? "").trim().normalize("NFC"),
  formatId: (n) => {
    const id = `mil-a${n}`;
    return Number.isSafeInteger(n) && MILITARY_ID.test(id) ? id : undefined;
  },
  idNumber: (id) => (MILITARY_ID.test(id) ? Number(id.slice("mil-a".length)) : undefined),
  exportRows,
};
