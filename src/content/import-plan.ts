import { createHash } from "node:crypto";
import type { ContentModuleMapping, ImportIssue, ItemStatus, ParsedRow, SheetKind } from "./content-module.js";
import type { Rank } from "../rules/ranks.js";

export type ExistingItem = { id: string; rank: Rank; status: ItemStatus; version: number; data: unknown };

/** One changed field of an updated row, as the dry run shows it. `field` is e.g. `answer`, `wrong[1]`, `rank`, `status`. */
export type FieldDiff = { field: string; from: unknown; to: unknown };

export type PlannedRow = {
  row: number;
  id: string;
  action: "create" | "update" | "unchanged";
  rank: Rank;
  data: Record<string, unknown>;
  /** The stored version the row was planned against (matched rows only). The write must still find it. */
  expectedVersion?: number;
  /** For an update: what changes. */
  diff?: FieldDiff[];
  /** A client-sheet update of a retired item: it comes back as approved. */
  reactivate?: boolean;
};

/** A stored item a client sheet no longer lists. */
export type PlannedRetirement = { id: string; naturalKey: string; expectedVersion: number };

export type ImportPlan = {
  kind: SheetKind;
  /** What created/updated items record as their source. */
  source: "client_sheet" | "admin";
  rows: PlannedRow[];
  retirements: PlannedRetirement[];
  /** Conflicts and row errors found while planning. */
  issues: ImportIssue[];
  counts: { created: number; updated: number; unchanged: number; retired: number };
  /** A client-sheet import that overwrites or retires stored content must be confirmed with the dry run's planHash. */
  requiresConfirm: boolean;
};

/** JSON with sorted object keys, so two payloads compare equal whatever order jsonb returned them in. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, v]) => `${JSON.stringify(key)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function flatten(value: unknown, path: string, out: Map<string, unknown>): void {
  if (Array.isArray(value)) {
    value.forEach((v, i) => flatten(v, `${path}[${i}]`, out));
  } else if (value !== null && typeof value === "object") {
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) flatten(v, path ? `${path}.${key}` : key, out);
  } else {
    out.set(path, value ?? null);
  }
}

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Field-level differences between a stored item and the incoming rank and data. Sorted by field name. */
export function diffItem(stored: { rank: string; data: unknown }, incoming: { rank: string; data: unknown }): FieldDiff[] {
  const before = new Map<string, unknown>();
  const after = new Map<string, unknown>();
  flatten({ rank: stored.rank, ...asObject(stored.data) }, "", before);
  flatten({ rank: incoming.rank, ...asObject(incoming.data) }, "", after);
  const fields = [...new Set([...before.keys(), ...after.keys()])].sort();
  return fields
    .filter((field) => canonicalJson(before.get(field) ?? null) !== canonicalJson(after.get(field) ?? null))
    .map((field) => ({ field, from: before.get(field) ?? null, to: after.get(field) ?? null }));
}

const CONFLICT_HINT = "export, edit and re-import";
export const CLIENT_CONTENT_ONLY =
  "client_answer_not_editable: answers and other client content change only through the client's sheet; an edited export may change the rank only.";

export type PlanOptions = {
  kind: SheetKind;
  mapping: Pick<ContentModuleMapping, "naturalKey" | "formatId" | "idNumber" | "keyIsId" | "repeatedKeys" | "pinnedIds" | "keyLabel">;
};

const byIdNumber = (idNumber: (id: string) => number | undefined) => (a: { id: string }, b: { id: string }) =>
  (idNumber(a.id) ?? 0) - (idNumber(b.id) ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Decide what each parsed row does against the stored items. Pure, so the import runs it twice: once for
 * the dry run / early 422, and again under the module lock against the rows as they are right then.
 *
 * Client sheet (no Id column: the client's own spreadsheet; authoritative):
 * - Each row is matched to a stored item by natural key (exact). Unmatched rows are created with the next
 *   free id (highest numeric suffix + 1, in sheet order; in an empty module that is simply row order).
 * - A matched row with different rank or data is an update; a retired match comes back as approved.
 * - Stored approved items the file no longer lists are retired.
 * - A blank or repeated natural key is a row error, into an empty module too (user, 2026-10-28), so later
 *   sheets can always match by it: we never guess a match.
 *
 * The natural key is `mapping.naturalKey(data, rank)`; a module with `repeatedKeys` lets several rows share one key and pairs them
 * with the stored items of that key in order (sheet order against id number; surplus rows create, surplus stored items retire).
 *
 * A row with `pinnedId` (Military) is planned in passes: (a) every row is matched by natural key; (b) the id sequence starts above
 * every stored id (retired too) and every pin the module reserves; (c) only an unmatched row uses its pin: it updates the stored
 * item of that id (a retired one comes back) or is created under it. Two rows with one pin, a pin whose item another row matched,
 * an invalid pin, and a key match whose id differs from the pin are row errors.
 *
 * A match (by key or pin) that changes `answer` raises a warning: the Card key stays frozen.
 *
 * A module with `keyIsId` is the same, except the "natural key" is the id itself: the parser derives it from the
 * sheet, a stored item matches by its id, and an unmatched row is created under that id (no sequence). It takes no pins.
 *
 * Admin export (Id column: our export, edited): the Id is the identity.
 * - No Version: create if the id is new; unchanged if identical; otherwise a conflict.
 * - With Version: the id must exist and the version must equal the stored one; then update if only the rank differs,
 *   unchanged if nothing does, and an error if the payload differs (client content; B4 / OI-10). Anything else is a conflict. Never retires; stored items absent from the file are untouched.
 * - A repeated id is an error.
 */
export function planImport(parsed: readonly ParsedRow[], existing: ReadonlyMap<string, ExistingItem>, options: PlanOptions): ImportPlan {
  const rows: PlannedRow[] = [];
  const issues: ImportIssue[] = [];
  const retirements: PlannedRetirement[] = [];
  const { kind, mapping } = options;
  const keyLabel = mapping.keyLabel ?? "File name";
  // keyIsId modules: the stored item's key is its id (ParsedRow.naturalKey is the id the sheet gives the row).
  const keyIsId = mapping.keyIsId === true;
  const repeatedKeys = mapping.repeatedKeys === true;
  if (keyIsId && parsed.some((r) => r.pinnedId !== undefined)) throw new Error("A content module mapping with keyIsId cannot take rows with a pinnedId.");
  const storedKey = (stored: { id: string; rank: Rank; data: unknown }) => (keyIsId ? stored.id : mapping.naturalKey(stored.data, stored.rank));

  const sameContent = (stored: ExistingItem, item: ParsedRow) =>
    stored.rank === item.rank && canonicalJson(stored.data) === canonicalJson(item.data);

  if (kind === "admin_export") {
    const seen = new Map<string, number>();
    let maxNumber = 0;
    // Resulting natural key per id: every stored item (retired too), then the file's rows on top.
    const keys = new Map<string, string>();
    for (const stored of existing.values()) {
      maxNumber = Math.max(maxNumber, mapping.idNumber(stored.id) ?? 0);
      keys.set(stored.id, storedKey(stored));
    }
    const idCeiling = maxNumber + parsed.length; // new ids continue the sequence; they may not jump
    for (const item of parsed) {
      const id = item.id ?? "";
      const first = seen.get(id);
      if (first !== undefined) {
        issues.push({ row: item.row, id, level: "error", message: `Duplicate id (first used on row ${first}).` });
        continue;
      }
      seen.set(id, item.row);

      const stored = existing.get(id);
      const same = stored !== undefined && sameContent(stored, item);
      const base = { row: item.row, id, rank: item.rank, data: item.data };

      if (item.version === undefined) {
        if (!stored) {
          const number = mapping.idNumber(id);
          if (keyIsId) {
            if (number === undefined) {
              issues.push({ row: item.row, id, level: "error", message: "Id is not a valid id for this module." });
              continue;
            }
          } else if (number === undefined || number > idCeiling) {
            issues.push({
              row: item.row,
              id,
              level: "error",
              message: `New ids must continue the existing sequence (at most ${mapping.formatId(idCeiling) ?? "the last valid id"} for this file).`,
            });
            continue;
          }
          rows.push({ ...base, action: "create" });
        } else if (same) rows.push({ ...base, action: "unchanged", expectedVersion: stored.version });
        else {
          issues.push({ row: item.row, id, level: "conflict", message: `Id already exists with different content; ${CONFLICT_HINT}.` });
        }
        continue;
      }

      if (!stored) {
        issues.push({ row: item.row, id, level: "conflict", message: `Version given but the id does not exist; ${CONFLICT_HINT}.` });
      } else if (stored.version !== item.version) {
        issues.push({
          row: item.row,
          id,
          level: "conflict",
          message: `Version ${item.version} is out of date (stored is ${stored.version}); ${CONFLICT_HINT}.`,
        });
      } else if (same) {
        rows.push({ ...base, action: "unchanged", expectedVersion: stored.version });
      } else if (canonicalJson(stored.data) !== canonicalJson(item.data)) {
        // The payload is client content: it changes only through the client's own sheet (ruling 12-01 B4 / OI-10, API 0.40.0).
        issues.push({ row: item.row, id, level: "error", message: CLIENT_CONTENT_ONLY });
      } else {
        rows.push({ ...base, action: "update", expectedVersion: stored.version, diff: diffItem(stored, item) });
      }
    }

    // Natural keys stay unique and non-blank module-wide, so later client sheets can always match by them.
    for (const r of rows) if (r.action !== "unchanged") keys.set(r.id, keyIsId ? r.id : mapping.naturalKey(r.data, r.rank));
    const owners = new Map<string, string[]>();
    for (const [id, key] of keys) owners.set(key, [...(owners.get(key) ?? []), id]);
    for (const r of rows) {
      if (r.action === "unchanged") continue;
      // With keyIsId the id is the key and unique by construction, but the file name must still not be blank.
      const key = keyIsId ? mapping.naturalKey(r.data, r.rank) : (keys.get(r.id) ?? "");
      if (key === "") {
        issues.push({ row: r.row, id: r.id, level: "error", message: `${keyLabel} is empty; every question needs a unique ${keyLabel.toLowerCase()}.` });
        continue;
      }
      if (keyIsId || repeatedKeys) continue;
      const others = (owners.get(key) ?? []).filter((other) => other !== r.id);
      if (others.length > 0) {
        issues.push({
          row: r.row,
          id: r.id,
          level: "error",
          message: `${keyLabel} "${key}" is already used by ${others.join(", ")}; it must be unique across the module.`,
        });
      }
    }
  } else {
    const byKey = new Map<string, ExistingItem[]>();
    let maxNumber = 0;
    for (const stored of existing.values()) {
      const key = storedKey(stored);
      byKey.set(key, [...(byKey.get(key) ?? []), stored]);
      maxNumber = Math.max(maxNumber, mapping.idNumber(stored.id) ?? 0);
    }
    const byId = byIdNumber(mapping.idNumber);
    // Within one key, approved items pair first (a retired one only when the sheet has more rows), then by id number.
    for (const list of byKey.values()) list.sort((a, b) => Number(a.status === "retired") - Number(b.status === "retired") || byId(a, b));
    // Pass (b): a number is never reused, so every stored id (retired too) and every pin counts, before any new id is handed out.
    for (const id of [...(mapping.pinnedIds ?? []), ...parsed.flatMap((r) => (r.pinnedId === undefined ? [] : [r.pinnedId]))]) {
      maxNumber = Math.max(maxNumber, mapping.idNumber(id) ?? 0);
    }
    const seenKeys = new Map<string, { first: number; count: number }>();
    const seenPins = new Map<string, number>();
    const matched = new Set<string>();

    // Pass (a): match every row by natural key. undefined = no match yet; null = the row has an error and is dropped.
    const matchByKey = (item: ParsedRow): ExistingItem | undefined | null => {
      const key = item.naturalKey;
      // Always required, even into an empty module (user, 2026-10-28): later sheets match by file name,
      // so every stored question must have a unique, non-blank one from the start.
      if (key === "") {
        issues.push({
          row: item.row,
          level: "error",
          message: `${keyLabel} is empty; every row needs a unique ${keyLabel.toLowerCase()} so later sheets can match it to this question.`,
        });
        return null;
      }
      if (item.pinnedId !== undefined) {
        const firstPin = seenPins.get(item.pinnedId);
        if (firstPin !== undefined) {
          issues.push({ row: item.row, level: "error", message: `Id "${item.pinnedId}" is already pinned by row ${firstPin}; two rows cannot share one id.` });
          return null;
        }
        seenPins.set(item.pinnedId, item.row);
      }
      const seen = seenKeys.get(key);
      if (seen !== undefined && !repeatedKeys) {
        issues.push({
          row: item.row,
          level: "error",
          message: `${keyLabel} "${key}" is repeated (first used on row ${seen.first}); it must be unique to match rows to existing questions.`,
        });
        return null;
      }
      const index = seen?.count ?? 0;
      seenKeys.set(key, { first: seen?.first ?? item.row, count: index + 1 });

      const candidates = byKey.get(key) ?? [];
      if (candidates.length > 1 && !repeatedKeys) {
        issues.push({
          row: item.row,
          level: "error",
          message: `${keyLabel} "${key}" matches ${candidates.length} stored questions (${candidates.map((c) => c.id).join(", ")}); cannot tell which this row is.`,
        });
        return null;
      }
      const stored = candidates[index];
      if (stored && item.pinnedId !== undefined && item.pinnedId !== stored.id) {
        issues.push({
          row: item.row,
          id: stored.id,
          level: "error",
          message: `${keyLabel} "${key}" is stored as ${stored.id}, but this row is pinned to ${item.pinnedId}.`,
        });
        return null;
      }
      if (stored) matched.add(stored.id);
      return stored;
    };
    const matches = parsed.map(matchByKey);

    // Pass (c): unmatched rows use their pin, else take the next free id.
    parsed.forEach((item, i) => {
      let stored = matches[i];
      if (stored === null) return;
      if (!stored) {
        if (keyIsId) {
          if (mapping.idNumber(item.naturalKey) === undefined) {
            issues.push({ row: item.row, level: "error", message: `"${item.naturalKey}" is not a valid id for this module.` });
            return;
          }
          rows.push({ row: item.row, id: item.naturalKey, rank: item.rank, data: item.data, action: "create" });
          return;
        }
        const pin = item.pinnedId;
        if (pin !== undefined) {
          if (mapping.idNumber(pin) === undefined) {
            issues.push({ row: item.row, level: "error", message: `Pinned id "${pin}" is not a valid id for this module.` });
            return;
          }
          if (matched.has(pin)) {
            issues.push({ row: item.row, id: pin, level: "error", message: `Pinned id "${pin}" already belongs to another row of this file.` });
            return;
          }
          stored = existing.get(pin);
          if (stored) matched.add(pin);
          else {
            rows.push({ row: item.row, id: pin, rank: item.rank, data: item.data, action: "create" });
            return;
          }
        } else {
          const id = mapping.formatId(maxNumber + 1);
          if (id === undefined) {
            issues.push({ row: item.row, level: "error", message: "Too many questions: there is no id left for this row." });
            return;
          }
          maxNumber += 1;
          rows.push({ row: item.row, id, rank: item.rank, data: item.data, action: "create" });
          return;
        }
      }
      const storedAnswer = asObject(stored.data).answer;
      if (storedAnswer !== item.data.answer) {
        issues.push({
          row: item.row,
          id: stored.id,
          level: "warning",
          message: `The answer of ${stored.id} changes ("${String(storedAnswer)}" to "${String(item.data.answer)}"); its Card key stays as it was.`,
        });
      }
      const base = { row: item.row, id: stored.id, rank: item.rank, data: item.data, expectedVersion: stored.version };
      const reactivate = stored.status === "retired";
      if (sameContent(stored, item) && !reactivate) {
        rows.push({ ...base, action: "unchanged" });
      } else {
        const diff = diffItem(stored, item);
        if (reactivate) diff.push({ field: "status", from: "retired", to: "approved" });
        rows.push({ ...base, action: "update", diff, ...(reactivate ? { reactivate: true } : {}) });
      }
    });

    for (const stored of existing.values()) {
      if (stored.status === "approved" && !matched.has(stored.id)) {
        retirements.push({ id: stored.id, naturalKey: storedKey(stored), expectedVersion: stored.version });
      }
    }
    retirements.sort(byId);
  }

  const count = (action: PlannedRow["action"]) => rows.filter((r) => r.action === action).length;
  const counts = { created: count("create"), updated: count("update"), unchanged: count("unchanged"), retired: retirements.length };
  return {
    kind,
    source: kind === "client_sheet" ? "client_sheet" : "admin",
    rows,
    retirements,
    issues,
    counts,
    requiresConfirm: kind === "client_sheet" && (counts.updated > 0 || counts.retired > 0),
  };
}

/**
 * sha256 over the canonical plan: every row's action, id, content, diff and the stored version it was
 * planned against, plus the retirements. Row numbers are left out. A dry run returns it; the apply must
 * present it, and it only matches while stored content is as the dry run saw it.
 */
export function planHash(plan: ImportPlan): string {
  const canonical = canonicalJson({
    kind: plan.kind,
    rows: plan.rows.map((r) => ({
      id: r.id,
      action: r.action,
      rank: r.rank,
      data: r.data,
      version: r.expectedVersion ?? null,
      diff: r.diff ?? null,
      reactivate: r.reactivate ?? false,
    })),
    retirements: plan.retirements.map((r) => ({ id: r.id, version: r.expectedVersion })),
  });
  return createHash("sha256").update(canonical).digest("hex");
}
