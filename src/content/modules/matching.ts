import type { ContentModuleMapping, ImportIssue, ParsedRow, ParsedSheet, PayloadCheck, StoredItem } from "../content-module.js";
import { SpreadsheetError } from "../xlsx.js";
import type { Cell, SheetRow } from "../xlsx.js";
import {
  MATCHING_PAIR_COUNT,
  checkMatchingPayload,
  matchingIdPattern,
  rankOfMatchingId,
  rankPosition,
  trimMatchingPayload,
} from "../matching-boards.js";
import type { MatchingModule, StoredMatchingPair } from "../matching-boards.js";
import { isRank } from "../../rules/ranks.js";
import { rankDisplayName, rankFromDisplayName } from "../../rules/catalog.js";

/**
 * ATC Match (`atc-match`) and Call Sign Match (`call-sign-match`): one finished 5-pair round per row, from the client's masters
 * as delivered (docs/plans/server-dealt-matching.md 2.3). The client sheet is `Round ID | Difficulty Level | Level Rank | ... |
 * IATA 1 | Airport / City 1 ...` (ATC) or `Level | Level Rank | Round ID | Callsign 1 | Airline 1 ...` (Call Sign); an admin
 * export is `Id | Version | Level | <the ten pair columns> | Status`.
 *
 * IDS COME FROM THE SHEET (`keyIsId`): the id prefix must name the Level. That rule runs at import only: there is no `validateItem`,
 * so a staff rank edit is allowed and may leave the prefix naming another rank (plan G9). `Source Round` / `Source Part` are not stored.
 */

type Spec = {
  module: MatchingModule;
  /** Pair columns, per pair, in the client's wording and export order. */
  columns: (n: number) => { left: string; right: string };
  clientIdHeader: string;
  clientLevelHeader: string;
  idExample: string;
};

const SPECS: Readonly<Record<MatchingModule, Spec>> = {
  "atc-match": {
    module: "atc-match",
    columns: (n) => ({ left: `Airport / City ${n}`, right: `IATA ${n}` }),
    clientIdHeader: "Round ID",
    clientLevelHeader: "Difficulty Level",
    idExample: "ATM-TR-0001 (TR, FO, CA, CK or CP, then four digits)",
  },
  "call-sign-match": {
    module: "call-sign-match",
    columns: (n) => ({ left: `Callsign ${n}`, right: `Airline ${n}` }),
    clientIdHeader: "Round ID",
    clientLevelHeader: "Level",
    idExample: "CSM-TRN-0001 (TRN, FO, CAP, CHK or CHP, then four digits)",
  },
};

const HEADER_SCAN_ROWS = 10;
const PAIRS = Array.from({ length: MATCHING_PAIR_COUNT }, (_, i) => i + 1);

export const ATC_MATCH_CLIENT_HEADER = [
  "Round ID", "Difficulty Level", "Level Rank", "Source Round", "Source Part",
  ...PAIRS.flatMap((n) => [`IATA ${n}`, `Airport / City ${n}`]),
] as const;
export const ATC_MATCH_EXPORT_HEADER = ["Id", "Version", "Level", ...PAIRS.flatMap((n) => [`IATA ${n}`, `Airport / City ${n}`]), "Status"] as const;
export const CALL_SIGN_MATCH_CLIENT_HEADER = ["Level", "Level Rank", "Round ID", ...PAIRS.flatMap((n) => [`Callsign ${n}`, `Airline ${n}`])] as const;
export const CALL_SIGN_MATCH_EXPORT_HEADER = ["Id", "Version", "Level", ...PAIRS.flatMap((n) => [`Callsign ${n}`, `Airline ${n}`]), "Status"] as const;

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

function createMapping(spec: Spec): ContentModuleMapping {
  const { module } = spec;
  const pattern = matchingIdPattern(module);
  const pairHeaders = PAIRS.map((n) => spec.columns(n));

  function findHeader(rows: SheetRow[]): { rowIndex: number; columns: Map<string, number>; admin: boolean; levelName: string } {
    for (let rowIndex = 0; rowIndex < Math.min(rows.length, HEADER_SCAN_ROWS); rowIndex++) {
      const columns = new Map<string, number>();
      (rows[rowIndex] ?? []).forEach((cell, column) => {
        const name = normalise(text(cell));
        if (name && !columns.has(name)) columns.set(name, column);
      });
      if (!pairHeaders.every((p) => columns.has(normalise(p.left)) && columns.has(normalise(p.right)))) continue;
      const admin = columns.has("id");
      if (!admin && !columns.has(normalise(spec.clientIdHeader))) continue;
      const levelName = admin ? "level" : normalise(spec.clientLevelHeader);
      if (!columns.has(levelName)) continue;
      return { rowIndex, columns, admin, levelName };
    }
    throw new SpreadsheetError(
      `Could not find the header row (${spec.clientIdHeader}, ${spec.clientLevelHeader}, ${pairHeaders[0]?.left}, ${pairHeaders[0]?.right} ...) in the first 10 rows.`,
    );
  }

  function parse(rows: SheetRow[]): ParsedSheet {
    const { rowIndex: headerIndex, columns, admin, levelName } = findHeader(rows);
    const cell = (row: SheetRow, name: string): string => text(row[columns.get(normalise(name)) ?? -1]);
    const idName = admin ? "id" : spec.clientIdHeader;
    const parsed: ParsedRow[] = [];
    const issues: ImportIssue[] = [];

    for (let index = headerIndex + 1; index < rows.length; index++) {
      const row = rows[index] ?? [];
      const sheetRow = index + 1;
      const id = cell(row, idName);
      const level = cell(row, levelName);
      const pairs: StoredMatchingPair[] = pairHeaders.map((p) => ({ left: cell(row, p.left), right: cell(row, p.right) }));
      if (id === "" && level === "" && pairs.every((p) => p.left === "" && p.right === "")) continue; // a blank row

      const problems: string[] = [];
      const rank = rankFromDisplayName(level);
      if (!rank) problems.push(level === "" ? "Level is missing." : "Level is not one of Trainee, First Officer, Captain, Check Airman, Chief Pilot.");
      if (id === "") problems.push(`${admin ? "Id" : spec.clientIdHeader} is missing.`);
      else if (!pattern.test(id)) problems.push(`Id must look like ${spec.idExample}.`);
      else if (rank && rankOfMatchingId(module, id) !== rank) problems.push(`Round '${id}' has an id prefix that does not match its level.`);

      if (!admin && columns.has("level rank") && rank) {
        const stated = cell(row, "Level Rank");
        if (stated !== String(rankPosition(rank))) problems.push(`Level Rank must be ${rankPosition(rank)} for ${rankDisplayName(rank)}.`);
      }

      let version: number | undefined;
      if (admin && columns.has("version")) {
        const result = parseVersion(row[columns.get("version") ?? -1]);
        if (result === "invalid") problems.push("Version must be a whole number of 1 or more.");
        else version = result;
      }

      const data = { pairs } as Record<string, unknown>;
      problems.push(...checkMatchingPayload(module, data));

      if (problems.length > 0 || !rank) {
        issues.push({ row: sheetRow, ...(id ? { id } : {}), level: "error", message: [...new Set(problems)].join(" ") });
        continue;
      }
      parsed.push({ row: sheetRow, id: admin ? id : undefined, naturalKey: id, version, rank, data });
    }
    return { kind: admin ? "admin_export" : "client_sheet", rows: parsed, issues };
  }

  /** The rank-free rules; surrounding whitespace is trimmed, nothing else changes. */
  function validatePayload(input: unknown): PayloadCheck {
    const data = trimMatchingPayload(input);
    const record = data !== null && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
    return { data: record, problems: checkMatchingPayload(module, data) };
  }

  /** The five left sides joined by a space (display only: the planner matches rounds by id). */
  function naturalKey(data: unknown): string {
    const pairs = (data as { pairs?: unknown } | null)?.pairs;
    if (!Array.isArray(pairs)) return "";
    return pairs.map((p) => String((p as { left?: unknown } | null)?.left ?? "")).join(" ");
  }

  function exportRows(items: readonly StoredItem[]): (string | number)[][] {
    const out: (string | number)[][] = [[...(module === "atc-match" ? ATC_MATCH_EXPORT_HEADER : CALL_SIGN_MATCH_EXPORT_HEADER)]];
    for (const item of items) {
      const pairs = ((item.data as { pairs?: unknown } | null)?.pairs ?? []) as Partial<StoredMatchingPair>[];
      const cells: string[] = [];
      for (let i = 0; i < MATCHING_PAIR_COUNT; i++) {
        const [left, right] = [pairs[i]?.left ?? "", pairs[i]?.right ?? ""];
        cells.push(...(module === "atc-match" ? [right, left] : [left, right])); // the export columns' order (ATC: IATA, then city)
      }
      out.push([item.id, item.version, isRank(item.rank) ? rankDisplayName(item.rank) : item.rank, ...cells, item.status]);
    }
    return out;
  }

  return {
    module,
    parse,
    validatePayload,
    // No validateItem: the id prefix is an import-time rule only (plan G9).
    keyIsId: true,
    naturalKey,
    formatId: () => undefined,
    idNumber: (id) => (pattern.test(id) ? Number(id.slice(-4)) : undefined),
    exportRows,
  };
}

export const atcMatchMapping: ContentModuleMapping = createMapping(SPECS["atc-match"]);
export const callSignMatchMapping: ContentModuleMapping = createMapping(SPECS["call-sign-match"]);
