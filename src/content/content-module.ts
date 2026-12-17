import type { ModuleId } from "../rules/modules.js";
import type { Rank } from "../rules/ranks.js";
import type { SheetRow } from "./xlsx.js";

/** One problem found in a row. `row` is the 1-based sheet row; 0 would mean "the file", which is never used. */
export type ImportIssue = {
  row: number;
  id?: string;
  level: "error" | "conflict" | "warning";
  message: string;
};

/**
 * Where a file came from. A client sheet has no Id column (the client's own spreadsheet): the planner
 * matches its rows to stored items by natural key and is authoritative. An admin export has an Id column
 * (our export, edited): rows carry their Id and Version, and it never retires anything.
 */
export type SheetKind = "client_sheet" | "admin_export";

/** A sheet row the module mapping accepted. `id` is set for an admin export and left to the planner for a client sheet. */
export type ParsedRow = {
  row: number;
  id: string | undefined;
  /** The module's natural key (Military: the trimmed `file` value). May be "" when the sheet left it blank. */
  naturalKey: string;
  /** From an optional Version column. Present = the caller edited a row it exported at this version. */
  version: number | undefined;
  rank: Rank;
  /** The module payload stored in content_items.data. */
  data: Record<string, unknown>;
  /**
   * Client sheet only: the id this row must have (Military: the id its file already had). An unmatched row takes the stored item of
   * that id or is created under it; a key match whose id differs is a row error. Never with `keyIsId`. An admin export ignores it.
   */
  pinnedId?: string;
};

export type ParsedSheet = {
  kind: SheetKind;
  rows: ParsedRow[];
  issues: ImportIssue[];
};

export type ItemStatus = "approved" | "retired";

/** A stored item as the exporter sees it. */
export type StoredItem = { id: string; rank: Rank; status: ItemStatus; version: number; data: unknown };

/** Result of checking one module payload: the normalised payload (trimmed text) and every problem found. */
export type PayloadCheck = { data: Record<string, unknown>; problems: string[] };

/**
 * How one module's spreadsheet maps to content_items. A module with no mapping cannot be imported (404).
 * Parsing may throw SpreadsheetError for file-level problems (header row not found).
 */
export interface ContentModuleMapping {
  readonly module: ModuleId;
  /** What the natural key is called in the planner's duplicate-key messages. Unset = "File name" (Runway: "Airport code"). */
  readonly keyLabel?: string;
  /** Parse the first worksheet. Row-level problems become issues; accepted rows are returned in sheet order. */
  parse(rows: SheetRow[]): ParsedSheet;
  /**
   * The ONE payload validator: the sheet parser and the staff edit endpoint both call it, so neither can be
   * looser. Returns the normalised payload (surrounding whitespace trimmed) and the problems; no problems = valid.
   * It does not judge the natural key's uniqueness (the planner does) and tolerates a blank one (import warns).
   */
  validatePayload(data: unknown): PayloadCheck;
  /**
   * Natural key of a stored payload and its rank; equals ParsedRow.naturalKey for the same question. A module whose key includes
   * the rank joins the parts with `\u0000` (a staff rank edit then changes the key: the next client sheet retires the item and
   * creates a new id). Modules whose key ignores the rank just ignore the argument. With `keyIsId` it is display only:
   * the planner never calls it for matching, and it differs from ParsedRow.naturalKey (which is then the row's id).
   */
  naturalKey(data: unknown, rank: Rank): string;
  /**
   * The module's ids come from the sheet, not from a sequence. The parser puts each client-sheet row's id in
   * `ParsedRow.naturalKey` (unique, non-blank); the planner matches a stored item by its id (not by its payload) and a created
   * row takes that key as its id (it must satisfy `idNumber`, else a row error). Retirements, counts and `planHash` work as
   * usual. An admin export may add any id of the right shape (no sequence ceiling), and the "file name unique module-wide"
   * check does not apply. Military and Airport Spotter leave this unset.
   */
  readonly keyIsId?: true;
  /**
   * Opt-in: several client-sheet rows may share one natural key (one photo, several questions). Rows of a key are paired with the
   * stored items of that key in order (sheet order against id number); surplus rows create, surplus stored items retire.
   * Unset = a repeated key is a row error.
   * shortcut: if the client deletes the first of two same-key rows, the second row updates the first's item; upgrade if staff
   * edits start to depend on the id.
   */
  readonly repeatedKeys?: true;
  /** Every id this module reserves through `ParsedRow.pinnedId`, so new ids are always numbered above them. */
  readonly pinnedIds?: readonly string[];
  /**
   * Optional rank-aware check of one stored item (Code Search: the id prefix names the rank, and the board fits the rung's
   * grid). Returns the problems, empty when fine. The sheet parser runs the same rules itself; `ContentItemEditService.edit`
   * calls this on every edit, a rank-only change included, because `validatePayload` has no rank. Unset = no rank rule.
   */
  validateItem?(id: string, rank: Rank, data: unknown): string[];
  /** The id for the Nth item of the module (Military: mil-a<N>), or undefined when N is beyond what an id can express. */
  formatId(n: number): string | undefined;
  /** The N in an id made by formatId, or undefined for any other shape (with `keyIsId`: the id shape check; a `-2` suffix keeps N). */
  idNumber(id: string): number | undefined;
  /** Header row plus one row per item (retired ones too, with a Status column that import ignores), in the order given, in the client's column wording. */
  exportRows(items: readonly StoredItem[]): (string | number)[][];
}
