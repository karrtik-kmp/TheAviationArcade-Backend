import type { ContentModuleMapping, ImportIssue, PayloadCheck, ParsedRow, ParsedSheet, StoredItem } from "../content-module.js";
import { SpreadsheetError } from "../xlsx.js";
import type { Cell, SheetRow } from "../xlsx.js";
import { isRank } from "../../rules/ranks.js";
import { rankDisplayName, rankFromDisplayName } from "../../rules/catalog.js";

/**
 * Tail Identifier (module id tail-identifier) from the client's 2026-12-17 "Tail Identifier - Master Questions" sheet: header on
 * sheet row 5 (found by scanning the first rows), then Rank | Correct Answer | Incorrect Answer 1-3 | File Name | ... | Photographer.
 * Ids are ti-a<N>, N = the kept rows in sheet order into an empty module; later sheets match by File Name. Not dealt yet.
 */

export const TAIL_ID = /^ti-a[1-9]\d{0,5}$/;

const REQUIRED_HEADERS = ["rank", "correct answer", "incorrect answer 1", "incorrect answer 2", "incorrect answer 3", "file name"] as const;
const HEADER_SCAN_ROWS = 10;

export const TAIL_EXPORT_HEADER = [
  "Id",
  "Version",
  "Rank",
  "Correct Answer",
  "Incorrect Answer 1",
  "Incorrect Answer 2",
  "Incorrect Answer 3",
  "File Name",
  "Photographer",
  "Status",
] as const;

function text(cell: Cell | undefined): string {
  if (cell === null || cell === undefined) return "";
  if (cell instanceof Date) return cell.toISOString();
  return String(cell).trim();
}

function normalise(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Same fold as `matchPhoto` (content-holds.ts): trimmed, NFC, case-insensitive. */
const foldKey = (value: string): string => value.normalize("NFC").trim().toLowerCase();

function findHeader(rows: SheetRow[]): { rowIndex: number; columns: Map<string, number> } {
  for (let rowIndex = 0; rowIndex < Math.min(rows.length, HEADER_SCAN_ROWS); rowIndex++) {
    const columns = new Map<string, number>();
    (rows[rowIndex] ?? []).forEach((cell, column) => {
      const name = normalise(text(cell));
      if (name && !columns.has(name)) columns.set(name, column);
    });
    if (REQUIRED_HEADERS.every((name) => columns.has(name))) return { rowIndex, columns };
  }
  throw new SpreadsheetError("Could not find the header row (Rank, Correct Answer, Incorrect Answer 1-3, File Name) in the first 10 rows.");
}

function parseVersion(raw: Cell | undefined): number | undefined | "invalid" {
  const value = text(raw);
  if (value === "") return undefined;
  if (!/^[1-9]\d{0,8}$/.test(value)) return "invalid";
  return Number(value);
}

const PAYLOAD_KEYS = ["answer", "wrong", "sourceFile", "photographer"] as const;

/** `{ answer, wrong[3], sourceFile, photographer }`: strings, no other keys, answer + 3 wrong present and all distinct. Blank `sourceFile`/`photographer` pass here (the import warns or leaves the row out). */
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
  const sourceFile = str(record["sourceFile"], "File Name");
  const photographer = str(record["photographer"], "Photographer");
  let wrong: string[] = ["", "", ""];
  if (Array.isArray(record["wrong"]) && record["wrong"].length === 3) {
    wrong = record["wrong"].map((value, i) => str(value, `Incorrect Answer ${i + 1}`));
  } else {
    problems.push("wrong must be exactly three answers.");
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
  const cell = (row: SheetRow, name: string): string => text(row[columns.get(name) ?? -1]);
  const hasIdColumn = columns.has("id");
  const hasVersionColumn = columns.has("version");
  const parsed: ParsedRow[] = [];
  const issues: ImportIssue[] = [];

  for (let index = headerIndex + 1; index < rows.length; index++) {
    const row = rows[index] ?? [];
    const sheetRow = index + 1;
    const level = cell(row, "rank");
    const answer = cell(row, "correct answer");
    const rawWrong = [cell(row, "incorrect answer 1"), cell(row, "incorrect answer 2"), cell(row, "incorrect answer 3")];
    const sourceFile = cell(row, "file name");
    const photographer = cell(row, "photographer");
    const explicitId = hasIdColumn ? cell(row, "id") : "";
    const wrong = hasIdColumn ? rawWrong : rawWrong.filter((value) => value !== "");

    if (answer === "" && rawWrong.every((value) => value === "") && sourceFile === "" && photographer === "") {
      if (level !== "" || explicitId !== "") {
        issues.push({ row: sheetRow, ...(explicitId ? { id: explicitId } : {}), level: "warning", message: "Placeholder row (no answers) skipped." });
      }
      continue;
    }

    if (!hasIdColumn) {
      const left = (why: string) => issues.push({ row: sheetRow, level: "warning", message: `Left out: ${why}. Row ${sheetRow} (\`${answer}\`).` });
      if (sourceFile === "") {
        left("no photo file");
        continue;
      }
      if (wrong.length < 3) {
        left(`only ${wrong.length} incorrect answer(s), 3 needed`);
        continue;
      }
      if (new Set([answer, ...wrong].map(normalise)).size !== wrong.length + 1) {
        left("an answer is repeated within the row");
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
      else if (!TAIL_ID.test(id)) problems.push("Id must look like ti-a12.");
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
    if (photographer === "") issues.push({ row: sheetRow, ...(id ? { id } : {}), level: "warning", message: "Photographer is missing." });

    parsed.push({ row: sheetRow, id, naturalKey: foldKey(sourceFile), version, rank, data: check.data });
  }
  return { kind: hasIdColumn ? "admin_export" : "client_sheet", rows: parsed, issues };
}

function exportRows(items: readonly StoredItem[]): (string | number)[][] {
  const out: (string | number)[][] = [[...TAIL_EXPORT_HEADER]];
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

export const tailIdentifierMapping: ContentModuleMapping = {
  module: "tail-identifier",
  parse,
  validatePayload,
  naturalKey: (data) => foldKey(String((data as { sourceFile?: unknown } | null)?.sourceFile ?? "")),
  formatId: (n) => {
    const id = `ti-a${n}`;
    return Number.isSafeInteger(n) && TAIL_ID.test(id) ? id : undefined;
  },
  idNumber: (id) => (TAIL_ID.test(id) ? Number(id.slice("ti-a".length)) : undefined),
  exportRows,
};
