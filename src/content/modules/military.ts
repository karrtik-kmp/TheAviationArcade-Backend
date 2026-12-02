import type { ContentModuleMapping, ImportIssue, PayloadCheck, ParsedRow, ParsedSheet, StoredItem } from "../content-module.js";
import { SpreadsheetError } from "../xlsx.js";
import type { Cell, SheetRow } from "../xlsx.js";
import { isRank } from "../../rules/ranks.js";
import { rankDisplayName, rankFromDisplayName } from "../../rules/catalog.js";

/**
 * Military Aircraft Identifier (module id aircraft-identifier-military) from the client's sheet "Military Airplane Identifier v1.xlsx":
 * header on sheet row 3 (found by scanning the first rows), then one question per row. Ids are the Unity
 * ids mil-a<P>, P = the sheet row counted from the first non-blank row under the header (blank, placeholder and left-out
 * rows in the middle use up a number); a new module gets exactly these, later sheets match by file name. Values are stored as written except for trimming surrounding
 * whitespace; typos in file names are kept and only reported as warnings.
 */

export const MILITARY_ID = /^mil-a[1-9]\d{0,5}$/;

const REQUIRED_HEADERS = ["level", "correct answer", "wrong answer 1", "wrong answer 2", "wrong answer 3", "file", "photographer"] as const;
const HEADER_SCAN_ROWS = 10;
const IMAGE_FILE = /\.(jpe?g|png)$/i;

export const MILITARY_EXPORT_HEADER = [
  "Id",
  "Version",
  "Level",
  "Correct Answer",
  "Wrong Answer 1",
  "Wrong Answer 2",
  "Wrong Answer 3",
  "file",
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

/** Column index per header name, from the first of the leading rows that has every required header. */
function findHeader(rows: SheetRow[]): { rowIndex: number; columns: Map<string, number> } {
  for (let rowIndex = 0; rowIndex < Math.min(rows.length, HEADER_SCAN_ROWS); rowIndex++) {
    const columns = new Map<string, number>();
    (rows[rowIndex] ?? []).forEach((cell, column) => {
      const name = normalise(text(cell));
      if (name && !columns.has(name)) columns.set(name, column);
    });
    if (REQUIRED_HEADERS.every((name) => columns.has(name))) return { rowIndex, columns };
  }
  throw new SpreadsheetError(
    "Could not find the header row (Level, Correct Answer, Wrong Answer 1-3, file, Photographer) in the first 10 rows.",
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
 * The Military payload rules, shared by the sheet parser and the staff edit endpoint: `{ answer, wrong[3],
 * sourceFile, photographer }`, all strings, no other keys; answer and the three wrong answers present after
 * trimming and all four distinct after normalising. `sourceFile` (the natural key) and `photographer` may be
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
  if (Array.isArray(record["wrong"]) && record["wrong"].length === 3) {
    wrong = record["wrong"].map((value, i) => str(value, `Wrong Answer ${i + 1}`));
  } else {
    problems.push("wrong must be exactly three answers.");
  }
  if (answer === "") problems.push("Correct Answer is missing.");
  wrong.forEach((value, i) => {
    if (value === "") problems.push(`Wrong Answer ${i + 1} is missing.`);
  });
  if (answer !== "" && wrong.every((value) => value !== "")) {
    const options = [answer, ...wrong].map(normalise);
    if (new Set(options).size !== options.length) problems.push("The correct and wrong answers must all be different.");
  }
  return { data: { answer, wrong, sourceFile, photographer }, problems };
}

function parse(rows: SheetRow[]): ParsedSheet {
  const { rowIndex: headerIndex, columns } = findHeader(rows);
  const cell = (row: SheetRow, name: string): string => text(row[columns.get(name) ?? -1]);
  const hasIdColumn = columns.has("id");
  const hasVersionColumn = columns.has("version");
  const parsed: ParsedRow[] = [];
  const issues: ImportIssue[] = [];
  const leftOut: { row: number; position: number }[] = [];
  // Unity's id number (import_military_content.py): P = sheet row - (first non-blank row after the header - 1). Blank and
  // Level-only rows in the middle use up a number too. Both delivered sheets have the header on row 3, so P = row - 3.
  const anchorIndex = rows.findIndex((row, index) => index > headerIndex && row.some((c) => text(c) !== ""));
  const anchorRow = anchorIndex < 0 ? 0 : anchorIndex + 1;
  // Without an Id column this is a client sheet: ids are the planner's job (matched by `file`, else the next
  // free mil-aN; into an empty module mil-a<position>). Placeholder rows (only a Level) are skipped and create nothing,
  // but they still use up a position number, as in Unity.
  // A Status column, if present, is never read: it is informational in our export.

  for (let index = headerIndex + 1; index < rows.length; index++) {
    const row = rows[index] ?? [];
    const sheetRow = index + 1;
    const level = cell(row, "level");
    const answer = cell(row, "correct answer");
    const wrong = [cell(row, "wrong answer 1"), cell(row, "wrong answer 2"), cell(row, "wrong answer 3")];
    const sourceFile = cell(row, "file");
    const photographer = cell(row, "photographer");
    const explicitId = hasIdColumn ? cell(row, "id") : "";

    const hasContent = answer !== "" || wrong.some((value) => value !== "") || sourceFile !== "" || photographer !== "";
    if (!hasContent) {
      // Entirely blank rows are ignored; a row with only a Level (or Id) is a placeholder worth mentioning.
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

    // A client-sheet row with content but no photo file is left out, as Unity leaves it out before it validates anything.
    // Its number stays reserved (see `position`). A warning, because the import only blocks on errors and conflicts.
    const position = hasIdColumn ? undefined : sheetRow - (anchorRow - 1);
    if (!hasIdColumn && sourceFile === "" && position !== undefined) {
      // No `id` on the issue: into a module with stored items, P does not name a stored question (file matching decides), and
      // an id here would read as "mil-a<P> is left out" next to another row's update of that id. The Unity number is in the text.
      issues.push({
        row: sheetRow,
        level: "warning",
        message: `Left out: no photo file. Row ${sheetRow} (\`${answer}\`, Unity number mil-a${position}). Answers: ${[answer, ...wrong].join(" / ")}`,
      });
      leftOut.push({ row: sheetRow, position });
      continue;
    }

    const problems: string[] = [];
    const rank = rankFromDisplayName(level);
    if (!rank) problems.push(level === "" ? "Level is missing." : "Level is not one of Trainee, First Officer, Captain, Check Airman, Chief Pilot.");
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
      const result = parseVersion(row[columns.get("version") ?? -1]);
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

    parsed.push({
      row: sheetRow,
      id,
      naturalKey: sourceFile.normalize("NFC"),
      version,
      rank,
      data: check.data,
      ...(position !== undefined ? { position } : {}),
    });
  }
  return { kind: hasIdColumn ? "admin_export" : "client_sheet", rows: parsed, issues, ...(leftOut.length > 0 ? { leftOut } : {}) };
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
      data.wrong[0] ?? "",
      data.wrong[1] ?? "",
      data.wrong[2] ?? "",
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
  positionalIds: true,
  validatePayload,
  naturalKey: (data) => String((data as { sourceFile?: unknown } | null)?.sourceFile ?? "").trim().normalize("NFC"),
  formatId: (n) => {
    const id = `mil-a${n}`;
    return Number.isSafeInteger(n) && MILITARY_ID.test(id) ? id : undefined;
  },
  idNumber: (id) => (MILITARY_ID.test(id) ? Number(id.slice("mil-a".length)) : undefined),
  exportRows,
};
