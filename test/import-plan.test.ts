import { describe, expect, it } from "vitest";
import type { ParsedRow, SheetKind } from "../src/content/content-module.js";
import { CLIENT_CONTENT_ONLY, canonicalJson, diffItem, planHash, planImport } from "../src/content/import-plan.js";
import type { ExistingItem } from "../src/content/import-plan.js";
import { compareIds } from "../src/content/content-modules.js";
import { codeSearchMapping } from "../src/content/modules/code-search.js";
import { militaryMapping } from "../src/content/modules/military.js";

/** The Military mapping without its reserved ids, so these planner tests number from mil-a1. */
const plainMapping = { ...militaryMapping, pinnedIds: undefined };

const data = (answer: string, n = 0) => ({ answer, wrong: ["b", "c", "d"], sourceFile: `f${n}.jpg`, photographer: "P" });

/** An admin-export row: has an Id (and maybe a Version). */
const row = (n: number, answer = `A${n}`, version?: number, rank: ParsedRow["rank"] = "trainee"): ParsedRow => ({
  row: n + 3,
  id: `mil-a${n}`,
  naturalKey: `f${n}.jpg`,
  version,
  rank,
  data: data(answer, n),
});
/** A client-sheet row: no Id, matched by its file name. */
const sheetRow = (n: number, answer = `A${n}`, rank: ParsedRow["rank"] = "trainee", file = `f${n}.jpg`): ParsedRow => ({
  row: n + 3,
  id: undefined,
  naturalKey: file,
  version: undefined,
  rank,
  data: { ...data(answer, n), sourceFile: file },
});
const stored = (n: number, answer = `A${n}`, version = 1, rank: ExistingItem["rank"] = "trainee", status: ExistingItem["status"] = "approved"): [string, ExistingItem] => [
  `mil-a${n}`,
  { id: `mil-a${n}`, rank, status, version, data: data(answer, n) },
];

const plan = (rows: ParsedRow[], existing: [string, ExistingItem][], kind: SheetKind) =>
  planImport(rows, new Map(existing), { kind, mapping: plainMapping });
const admin = (rows: ParsedRow[], existing: [string, ExistingItem][] = []) => plan(rows, existing, "admin_export");
const sheet = (rows: ParsedRow[], existing: [string, ExistingItem][] = []) => plan(rows, existing, "client_sheet");

describe("planImport: admin export (Id column)", () => {
  it("creates new ids and counts them", () => {
    const p = admin([row(1), row(2)]);
    expect(p.rows.map((r) => r.action)).toEqual(["create", "create"]);
    expect(p.counts).toEqual({ created: 2, updated: 0, unchanged: 0, retired: 0 });
    expect(p.issues).toEqual([]);
    expect(p.source).toBe("admin");
    expect(p.requiresConfirm).toBe(false);
  });

  it("without a Version: identical content is unchanged, different content is a conflict (never overwritten)", () => {
    const p = admin([row(1), row(2, "Changed")], [stored(1), stored(2)]);
    expect(p.rows.map((r) => [r.id, r.action])).toEqual([["mil-a1", "unchanged"]]);
    expect(p.issues).toEqual([
      expect.objectContaining({ row: 5, id: "mil-a2", level: "conflict", message: expect.stringContaining("export, edit and re-import") }),
    ]);
  });

  it("a differing rank counts as different content", () => {
    expect(admin([row(1, "A1", undefined, "captain")], [stored(1)]).issues).toHaveLength(1);
  });

  it("with a matching Version: update (with a field diff) when the rank differs, unchanged when nothing does", () => {
    const p = admin([row(1, "A1", 1, "captain"), row(2, "A2", 1)], [stored(1), stored(2)]);
    expect(p.issues).toEqual([]);
    expect(p.rows).toMatchObject([
      { id: "mil-a1", action: "update", expectedVersion: 1, diff: [{ field: "rank", from: "trainee", to: "captain" }] },
      { id: "mil-a2", action: "unchanged" },
    ]);
    expect(p.counts).toEqual({ created: 0, updated: 1, unchanged: 1, retired: 0 });
    expect(p.requiresConfirm).toBe(false); // admin exports keep the Version check instead
  });

  it("with a matching Version, a changed payload is a client_answer_not_editable row error, with or without a rank change (B4 / OI-10)", () => {
    for (const edited of [row(1, "New", 1), row(1, "New", 1, "captain")]) {
      const p = admin([edited, row(2, "A2", 1)], [stored(1), stored(2)]);
      expect(p.issues).toEqual([{ row: 4, id: "mil-a1", level: "error", message: CLIENT_CONTENT_ONLY }]);
      expect(p.rows.map((r) => [r.id, r.action])).toEqual([["mil-a2", "unchanged"]]);
    }
  });

  it("with a stale Version, or a Version for an id that does not exist: conflict", () => {
    const p = admin([row(1, "New", 1), row(9, "X", 1)], [stored(1, "A1", 2)]);
    expect(p.rows).toEqual([]);
    expect(p.issues.map((i) => [i.id, i.level])).toEqual([
      ["mil-a1", "conflict"],
      ["mil-a9", "conflict"],
    ]);
    expect(p.issues[0]?.message).toContain("out of date");
  });

  it("a repeated id in one file is an error on the later row", () => {
    const p = admin([row(1), { ...row(2), id: "mil-a1" }]);
    expect(p.rows).toHaveLength(1);
    expect(p.issues).toEqual([{ row: 5, id: "mil-a1", level: "error", message: "Duplicate id (first used on row 4)." }]);
  });

  it("never retires: stored items absent from the file are left alone", () => {
    const p = admin([row(1)], [stored(1), stored(2)]);
    expect(p.rows.map((r) => r.id)).toEqual(["mil-a1"]);
    expect(p.retirements).toEqual([]);
    expect(p.counts.retired).toBe(0);
  });

  it("a retired item given unchanged stays unchanged: Status is not an input", () => {
    const p = admin([row(1, "A1", 1)], [stored(1, "A1", 1, "trainee", "retired")]);
    expect(p.rows.map((r) => r.action)).toEqual(["unchanged"]);
  });
});

describe("planImport: admin export natural keys and id sequence", () => {
  it("a blank file name on a created or updated row is an error", () => {
    const blank = { ...row(1), naturalKey: "", data: { ...data("A1", 1), sourceFile: "" } };
    expect(admin([blank]).issues).toEqual([expect.objectContaining({ row: 4, id: "mil-a1", level: "error", message: expect.stringContaining("File name is empty") })]);
    const update = { ...row(1, "Edited", 1), naturalKey: " ", data: { ...data("Edited", 1), sourceFile: " " } };
    expect(admin([update], [stored(1)]).issues).toHaveLength(1);
  });

  it("a file name shared with a stored item (retired too) is an error, on a create and on an update", () => {
    const clash = { ...row(2), naturalKey: "f1.jpg", data: { ...data("A2", 2), sourceFile: "f1.jpg" } };
    const created = admin([clash], [stored(1, "A1", 1, "trainee", "retired")]);
    expect(created.issues).toEqual([expect.objectContaining({ row: 5, id: "mil-a2", level: "error", message: expect.stringContaining("already used by mil-a1") })]);
    const moved = { ...row(2, "A2", 1), naturalKey: "f1.jpg", data: { ...data("A2", 2), sourceFile: "f1.jpg" } };
    expect(admin([moved], [stored(1), stored(2)]).issues).toHaveLength(1);
  });

  it("two new rows of one file taking the same file name are both errors; renaming a stored item's file is client content", () => {
    const a = { ...row(1, "A1", 1), naturalKey: "f2.jpg", data: { ...data("A1", 1), sourceFile: "f2.jpg" } };
    const b = { ...row(2, "A2", 1), naturalKey: "f1.jpg", data: { ...data("A2", 2), sourceFile: "f1.jpg" } };
    expect(admin([a, b], [stored(1), stored(2)]).issues.map((i) => i.message)).toEqual([CLIENT_CONTENT_ONLY, CLIENT_CONTENT_ONLY]);
    const c = { ...row(3), naturalKey: "f9.jpg", data: { ...data("A3", 3), sourceFile: "f9.jpg" } };
    const d = { ...row(4), naturalKey: "f9.jpg", data: { ...data("A4", 4), sourceFile: "f9.jpg" } };
    expect(admin([c, d]).issues.map((i) => i.row)).toEqual([6, 7]);
  });

  it("new ids may not jump past the highest stored id plus the rows in the file", () => {
    expect(admin([row(6)], [stored(1), stored(2), stored(3), stored(4), stored(5)]).issues).toEqual([]);
    const far = admin([row(500)], [stored(1)]);
    expect(far.issues).toEqual([expect.objectContaining({ id: "mil-a500", level: "error", message: expect.stringContaining("continue the existing sequence") })]);
    // Two rows into an empty module: ids up to mil-a2 only.
    expect(admin([row(3), row(4)]).issues.map((i) => i.id)).toEqual(["mil-a3", "mil-a4"]);
    expect(admin([row(2), row(1)]).issues).toEqual([]);
  });

  it("a client sheet with no id left (beyond mil-a999999) is a row error, not a crash", () => {
    const p = sheet([sheetRow(1)], [stored(999999)]);
    expect(p.rows).toEqual([]);
    expect(p.issues).toEqual([expect.objectContaining({ row: 4, level: "error", message: expect.stringContaining("Too many questions") })]);
  });
});

describe("planImport: client sheet (no Id column, authoritative)", () => {
  it("into an empty module: ids by row order, mil-a1 upward, creates only, no confirm needed", () => {
    const p = sheet([sheetRow(1), sheetRow(2), sheetRow(3)]);
    expect(p.rows.map((r) => [r.id, r.action])).toEqual([["mil-a1", "create"], ["mil-a2", "create"], ["mil-a3", "create"]]);
    expect(p.source).toBe("client_sheet");
    expect(p.requiresConfirm).toBe(false);
  });

  it("into an empty module a repeated file name is a row error on the later row (user, 2026-10-28)", () => {
    const p = sheet([sheetRow(1, "A", "trainee", "same.jpg"), sheetRow(2, "B", "trainee", "same.jpg")]);
    expect(p.issues).toEqual([expect.objectContaining({ row: 5, level: "error", message: expect.stringContaining('"same.jpg" is repeated (first used on row 4)') })]);
  });

  it("into an empty module a blank or whitespace-only file name is a row error", () => {
    const p = sheet([sheetRow(1), sheetRow(2, "B", "trainee", "")]);
    expect(p.issues).toEqual([expect.objectContaining({ row: 5, level: "error", message: expect.stringContaining("File name is empty") })]);
  });

  it("re-importing the same rows is all unchanged: nothing to confirm, nothing retired", () => {
    const p = sheet([sheetRow(1), sheetRow(2)], [stored(1), stored(2)]);
    expect(p.rows.map((r) => [r.id, r.action])).toEqual([["mil-a1", "unchanged"], ["mil-a2", "unchanged"]]);
    expect(p.counts).toEqual({ created: 0, updated: 0, unchanged: 2, retired: 0 });
    expect(p.requiresConfirm).toBe(false);
  });

  it("a row inserted mid-sheet keeps every existing id; the new row gets the next free id", () => {
    // Sheet order is now f1, NEW, f2, f3: positional ids would shift f2 and f3.
    const p = sheet([sheetRow(1), sheetRow(9, "New", "captain", "new.jpg"), sheetRow(2), sheetRow(3)], [stored(1), stored(2), stored(3)]);
    expect(p.rows.map((r) => [r.id, r.action])).toEqual([
      ["mil-a1", "unchanged"],
      ["mil-a4", "create"],
      ["mil-a2", "unchanged"],
      ["mil-a3", "unchanged"],
    ]);
  });

  it("new ids continue after the highest numeric suffix, including gaps and retired items, in sheet order", () => {
    const p = sheet(
      [sheetRow(1), sheetRow(7, "X", "trainee", "x.jpg"), sheetRow(8, "Y", "trainee", "y.jpg")],
      [stored(1), stored(12, "A12", 1, "trainee", "retired")],
    );
    expect(p.rows.map((r) => [r.id, r.action])).toEqual([["mil-a1", "unchanged"], ["mil-a13", "create"], ["mil-a14", "create"]]);
  });

  it("a changed answer or rank is an update with a field-level diff, and needs confirmation", () => {
    const p = sheet([sheetRow(1, "New answer", "captain"), sheetRow(2)], [stored(1), stored(2)]);
    expect(p.rows[0]).toMatchObject({
      id: "mil-a1",
      action: "update",
      expectedVersion: 1,
      diff: [
        { field: "answer", from: "A1", to: "New answer" },
        { field: "rank", from: "trainee", to: "captain" },
      ],
    });
    expect(p.counts).toEqual({ created: 0, updated: 1, unchanged: 1, retired: 0 });
    expect(p.requiresConfirm).toBe(true);
  });

  it("diffs array elements by index", () => {
    const changed = { ...sheetRow(1), data: { ...data("A1", 1), wrong: ["b", "X", "d"] } };
    expect(sheet([changed], [stored(1)]).rows[0]?.diff).toEqual([{ field: "wrong[1]", from: "c", to: "X" }]);
    expect(diffItem({ rank: "trainee", data: { a: 1 } }, { rank: "trainee", data: { a: 1 } })).toEqual([]);
  });

  it("stored approved items missing from the file are retired and listed; already-retired ones are not touched", () => {
    const p = sheet([sheetRow(1)], [stored(1), stored(2), stored(3), stored(4, "A4", 3, "trainee", "retired")]);
    expect(p.retirements).toEqual([
      { id: "mil-a2", naturalKey: "f2.jpg", expectedVersion: 1 },
      { id: "mil-a3", naturalKey: "f3.jpg", expectedVersion: 1 },
    ]);
    expect(p.counts.retired).toBe(2);
    expect(p.requiresConfirm).toBe(true);
  });

  it("a retired item that reappears is updated back to approved (a status diff), and needs confirmation", () => {
    const p = sheet([sheetRow(1)], [stored(1, "A1", 4, "trainee", "retired")]);
    expect(p.rows[0]).toMatchObject({ id: "mil-a1", action: "update", reactivate: true, expectedVersion: 4 });
    expect(p.rows[0]?.diff).toEqual([{ field: "status", from: "retired", to: "approved" }]);
    expect(p.requiresConfirm).toBe(true);
  });

  it("into a non-empty module a repeated file name is a row error on the later row", () => {
    const p = sheet([sheetRow(1), sheetRow(2, "Other", "trainee", "f1.jpg")], [stored(1)]);
    expect(p.issues).toEqual([expect.objectContaining({ row: 5, level: "error", message: expect.stringContaining('"f1.jpg" is repeated (first used on row 4)') })]);
  });

  it("into a non-empty module a missing file name is a row error (never guessed)", () => {
    const p = sheet([sheetRow(1), sheetRow(2, "B", "trainee", "")], [stored(1)]);
    expect(p.issues).toEqual([expect.objectContaining({ row: 5, level: "error", message: expect.stringContaining("File name is empty") })]);
  });

  it("two stored items sharing a file name make a row that matches them ambiguous: an error", () => {
    const twin: [string, ExistingItem] = ["mil-a2", { id: "mil-a2", rank: "trainee", status: "approved", version: 1, data: data("A2", 1) }];
    const p = sheet([sheetRow(1)], [stored(1), twin]);
    expect(p.issues).toEqual([expect.objectContaining({ row: 4, level: "error", message: expect.stringContaining("mil-a1, mil-a2") })]);
  });

  it("file names match exactly: a different case is a new question (and the old one is retired)", () => {
    const p = sheet([sheetRow(1, "A1", "trainee", "F1.jpg")], [stored(1)]);
    expect(p.rows.map((r) => r.action)).toEqual(["create"]);
    expect(p.retirements.map((r) => r.id)).toEqual(["mil-a1"]);
  });
});

describe("planHash", () => {
  const base = () => sheet([sheetRow(1, "New"), sheetRow(2)], [stored(1), stored(2), stored(3)]);

  it("is a sha256 hex, stable for the same plan, ignoring sheet row numbers", () => {
    expect(planHash(base())).toMatch(/^[0-9a-f]{64}$/);
    expect(planHash(base())).toBe(planHash(base()));
    const moved = sheet([{ ...sheetRow(1, "New"), row: 40 }, sheetRow(2)], [stored(1), stored(2), stored(3)]);
    expect(planHash(moved)).toBe(planHash(base()));
  });

  it("changes when the stored version, the incoming content, the retirements or the kind change", () => {
    const original = planHash(base());
    expect(planHash(sheet([sheetRow(1, "New"), sheetRow(2)], [stored(1, "A1", 2), stored(2), stored(3)]))).not.toBe(original);
    expect(planHash(sheet([sheetRow(1, "Newer"), sheetRow(2)], [stored(1), stored(2), stored(3)]))).not.toBe(original);
    expect(planHash(sheet([sheetRow(1, "New"), sheetRow(2)], [stored(1), stored(2)]))).not.toBe(original);
    expect(planHash(sheet([sheetRow(1, "New"), sheetRow(2)], [stored(1), stored(2), stored(3, "A3", 2)]))).not.toBe(original);
  });
});

describe("helpers", () => {
  it("canonicalJson ignores key order", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }] })).toBe(canonicalJson({ a: [{ c: 2, d: 1 }], b: 1 }));
    expect(canonicalJson({ a: 1 })).not.toBe(canonicalJson({ a: 2 }));
  });

  it("compareIds sorts naturally: mil-a2 before mil-a10", () => {
    expect(["mil-a10", "mil-a2", "mil-a1"].sort(compareIds)).toEqual(["mil-a1", "mil-a2", "mil-a10"]);
  });
});

describe("planImport: keyIsId modules (Code Search: the id comes from the sheet)", () => {
  const cdata = (code: string) => ({ letters: "ABC", targets: [{ code }] });
  /** A client-sheet row: the parser puts the id it read in naturalKey. */
  const crow = (key: string, code = "AAA", rank: ParsedRow["rank"] = "trainee"): ParsedRow => ({
    row: 4,
    id: undefined,
    naturalKey: key,
    version: undefined,
    rank,
    data: cdata(code),
  });
  const cstored = (id: string, code = "AAA", version = 1, status: ExistingItem["status"] = "approved"): [string, ExistingItem] => [
    id,
    { id, rank: "trainee", status, version, data: cdata(code) },
  ];
  const cplan = (rows: ParsedRow[], existing: [string, ExistingItem][], kind: SheetKind) =>
    planImport(rows, new Map(existing), { kind, mapping: codeSearchMapping });

  it("a client sheet creates each row under the id it carries, with gaps, no sequence", () => {
    const p = cplan([crow("CS-TR-0001"), crow("CS-TR-0011", "BBB"), crow("CS-TR-0031", "CCC")], [], "client_sheet");
    expect(p.issues).toEqual([]);
    expect(p.rows.map((r) => [r.id, r.action])).toEqual([
      ["CS-TR-0001", "create"],
      ["CS-TR-0011", "create"],
      ["CS-TR-0031", "create"],
    ]);
    expect(p.counts).toEqual({ created: 3, updated: 0, unchanged: 0, retired: 0 });
  });

  it("a key that is not an id of the module is a row error, never guessed", () => {
    const p = cplan([crow("mil-a1"), crow("CS-TR-12"), crow("ai-a5")], [], "client_sheet");
    expect(p.rows).toEqual([]);
    expect(p.issues.map((i) => [i.level, i.message])).toEqual([
      ["error", expect.stringContaining('"mil-a1" is not a valid id')],
      ["error", expect.stringContaining('"CS-TR-12" is not a valid id')],
      ["error", expect.stringContaining('"ai-a5" is not a valid id')],
    ]);
  });

  it("a repeated key is a row error on the later row; a blank one too", () => {
    const p = cplan([crow("CS-TR-0001"), crow("CS-TR-0001", "BBB"), crow("")], [], "client_sheet");
    expect(p.rows.map((r) => r.id)).toEqual(["CS-TR-0001"]);
    expect(p.issues).toHaveLength(2);
    expect(p.issues.every((i) => i.level === "error")).toBe(true);
  });

  it("matches stored items by id: a re-run is all unchanged", () => {
    const p = cplan([crow("CS-TR-0001"), crow("CS-TR-0002", "BBB")], [cstored("CS-TR-0001"), cstored("CS-TR-0002", "BBB")], "client_sheet");
    expect(p.issues).toEqual([]);
    expect(p.rows.map((r) => [r.id, r.action, r.expectedVersion])).toEqual([
      ["CS-TR-0001", "unchanged", 1],
      ["CS-TR-0002", "unchanged", 1],
    ]);
    expect(p.requiresConfirm).toBe(false);
  });

  it("a changed board is an update with a diff (and needs confirmation)", () => {
    const p = cplan([crow("CS-TR-0001", "ZZZ")], [cstored("CS-TR-0001")], "client_sheet");
    expect(p.rows[0]).toMatchObject({ id: "CS-TR-0001", action: "update", expectedVersion: 1 });
    expect(p.rows[0]?.diff?.map((d) => d.field)).toEqual(["targets[0].code"]);
    expect(p.requiresConfirm).toBe(true);
  });

  it("approved items the sheet no longer lists are retired, reported by id, in id order; retired ones return as approved", () => {
    const p = cplan([crow("CS-TR-0002")], [cstored("CS-TR-0001"), cstored("CS-TR-0002"), cstored("CS-TR-0010"), cstored("CS-TR-0003", "AAA", 1, "retired")], "client_sheet");
    expect(p.retirements.map((r) => [r.id, r.naturalKey])).toEqual([
      ["CS-TR-0001", "CS-TR-0001"],
      ["CS-TR-0010", "CS-TR-0010"],
    ]);
    const back = cplan([crow("CS-TR-0003")], [cstored("CS-TR-0003", "AAA", 1, "retired")], "client_sheet");
    expect(back.rows[0]).toMatchObject({ id: "CS-TR-0003", action: "update", reactivate: true });
  });

  it("an admin export may add any id of the right shape (no sequence ceiling)", () => {
    const rows: ParsedRow[] = [
      { ...crow("CS-TR-0900", "NEW"), id: "CS-TR-0900" },
      { ...crow("CS-TR-0001"), id: "CS-TR-0001" },
    ];
    const p = cplan(rows, [cstored("CS-TR-0001")], "admin_export");
    expect(p.issues).toEqual([]);
    expect(p.rows.map((r) => [r.id, r.action])).toEqual([
      ["CS-TR-0900", "create"],
      ["CS-TR-0001", "unchanged"],
    ]);
  });

  it("an admin export refuses an id of the wrong shape", () => {
    const bad = cplan([{ ...crow("x", "NEW"), id: "CS-TR-9" }], [], "admin_export");
    expect(bad.issues).toEqual([expect.objectContaining({ level: "error", id: "CS-TR-9" })]);
  });
});

describe("planImport: natural key with rank, repeated keys, pinned ids", () => {
  const key = (file: string, rank: string) => `${file}\u0000${rank}`;
  const rankedMapping = {
    ...plainMapping,
    naturalKey: (d: unknown, rank: string) => `${(d as { sourceFile: string }).sourceFile}\u0000${rank}`,
  };
  /** A client row of a rank-keyed module. */
  const rrow = (file: string, rank: ParsedRow["rank"] = "trainee", answer = "A", extra: Partial<ParsedRow> = {}): ParsedRow => ({
    row: 4,
    id: undefined,
    naturalKey: key(file, rank),
    version: undefined,
    rank,
    data: { ...data(answer), sourceFile: file },
    ...extra,
  });
  const rstored = (n: number, file: string, rank: ExistingItem["rank"] = "trainee", answer = "A", status: ExistingItem["status"] = "approved"): [string, ExistingItem] => [
    `mil-a${n}`,
    { id: `mil-a${n}`, rank, status, version: 1, data: { ...data(answer), sourceFile: file } },
  ];
  const run = (rows: ParsedRow[], existing: [string, ExistingItem][], mapping: object = rankedMapping, kind: SheetKind = "client_sheet") =>
    planImport(rows, new Map(existing), { kind, mapping: mapping as typeof militaryMapping });
  const ids = (p: ReturnType<typeof run>) => p.rows.map((r) => [r.id, r.action]);

  it("matches by the rank-aware key: the same file at another rank is a different question; a re-run is all unchanged", () => {
    const existing = [rstored(1, "a.jpg", "trainee"), rstored(2, "a.jpg", "captain")];
    const again = run([rrow("a.jpg", "trainee"), rrow("a.jpg", "captain")], existing);
    expect(again.issues).toEqual([]);
    expect(ids(again)).toEqual([["mil-a1", "unchanged"], ["mil-a2", "unchanged"]]);
    expect(again.requiresConfirm).toBe(false);
    // A rank change is a new key: the old item retires and a new id is created.
    const moved = run([rrow("a.jpg", "first-officer"), rrow("a.jpg", "captain")], existing);
    expect(ids(moved)).toEqual([["mil-a3", "create"], ["mil-a2", "unchanged"]]);
    expect(moved.retirements.map((r) => [r.id, r.naturalKey])).toEqual([["mil-a1", key("a.jpg", "trainee")]]);
  });

  it("the admin-export path builds the key with the new rank too", () => {
    const edit: ParsedRow = { ...rrow("a.jpg", "captain"), id: "mil-a1", version: 1 };
    const p = run([edit], [rstored(1, "a.jpg", "trainee"), rstored(2, "a.jpg", "captain")], rankedMapping, "admin_export");
    // The edited item takes the key of mil-a2: a clash for a module without repeatedKeys, none with it.
    expect(p.issues).toEqual([expect.objectContaining({ id: "mil-a1", level: "error", message: expect.stringContaining("already used by mil-a2") })]);
    const ok = run([edit], [rstored(1, "a.jpg", "trainee"), rstored(2, "a.jpg", "captain")], { ...rankedMapping, repeatedKeys: true }, "admin_export");
    expect(ok.issues).toEqual([]);
    expect(ok.rows[0]).toMatchObject({ id: "mil-a1", action: "update" });
  });

  describe("repeatedKeys", () => {
    const rep = { ...rankedMapping, repeatedKeys: true as const };
    const same = (answer: string, row: number): ParsedRow => ({ ...rrow("a.jpg", "trainee", answer), row });

    it("without the flag a repeated key stays a row error", () => {
      const p = run([same("A", 4), same("B", 5)], []);
      expect(p.rows).toHaveLength(1);
      expect(p.issues).toEqual([expect.objectContaining({ row: 5, level: "error", message: expect.stringContaining("is repeated (first used on row 4)") })]);
    });

    it("two rows, two stored: paired in order (sheet order against id number), a re-run is unchanged", () => {
      const p = run([same("A", 4), same("B", 5)], [rstored(11, "a.jpg", "trainee", "B"), rstored(2, "a.jpg", "trainee", "A")], rep);
      expect(p.issues).toEqual([]);
      expect(ids(p)).toEqual([["mil-a2", "unchanged"], ["mil-a11", "unchanged"]]);
      expect(p.retirements).toEqual([]);
    });

    it("three rows, two stored: the surplus row creates", () => {
      const p = run([same("A", 4), same("B", 5), same("C", 6)], [rstored(1, "a.jpg", "trainee", "A"), rstored(2, "a.jpg", "trainee", "B")], rep);
      expect(ids(p)).toEqual([["mil-a1", "unchanged"], ["mil-a2", "unchanged"], ["mil-a3", "create"]]);
    });

    it("one row, two stored: the surplus stored item retires", () => {
      const p = run([same("A", 4)], [rstored(1, "a.jpg", "trainee", "A"), rstored(2, "a.jpg", "trainee", "B")], rep);
      expect(ids(p)).toEqual([["mil-a1", "unchanged"]]);
      expect(p.retirements.map((r) => r.id)).toEqual(["mil-a2"]);
    });

    it("pairs approved items ahead of retired ones: one row, ai-a5 retired and ai-a9 approved, takes ai-a9 and reactivates nothing", () => {
      const p = run([same("A", 4)], [rstored(5, "a.jpg", "trainee", "A", "retired"), rstored(9, "a.jpg", "trainee", "A")], rep);
      expect(p.issues).toEqual([]);
      expect(ids(p)).toEqual([["mil-a9", "unchanged"]]);
      expect(p.rows[0]?.reactivate).toBeUndefined();
      expect(p.retirements).toEqual([]);
      expect(p.requiresConfirm).toBe(false);
    });

    it("two rows into an empty module create two ids", () => {
      expect(ids(run([same("A", 4), same("B", 5)], [], rep))).toEqual([["mil-a1", "create"], ["mil-a2", "create"]]);
    });
  });

  describe("pinnedId", () => {
    const pins = ["mil-a1", "mil-a2", "mil-a3", "mil-a4"];
    const pm = { ...militaryMapping, pinnedIds: pins };
    const pin = (n: number, id: string, row = n + 3): ParsedRow => ({ ...sheetRow(n), row, pinnedId: id });

    it("an empty module: new rows ahead of the pinned rows get numbers above every pin; pinned rows keep theirs", () => {
      const p = run([sheetRow(9, "N1", "trainee", "n1.jpg"), pin(1, "mil-a3"), sheetRow(8, "N2", "trainee", "n2.jpg"), pin(2, "mil-a1")], [], pm);
      expect(p.issues).toEqual([]);
      expect(ids(p)).toEqual([["mil-a5", "create"], ["mil-a3", "create"], ["mil-a6", "create"], ["mil-a1", "create"]]);
    });

    it("pins also reserve their numbers when the mapping lists none (a pin in the file counts)", () => {
      const p = run([sheetRow(9, "N", "trainee", "n.jpg"), pin(1, "mil-a7")], [], plainMapping);
      expect(ids(p)).toEqual([["mil-a8", "create"], ["mil-a7", "create"]]);
    });

    it("a stored retired id still holds its number", () => {
      const p = run([sheetRow(9, "N", "trainee", "n.jpg")], [rstored(6, "old.jpg", "trainee", "A", "retired")], pm);
      expect(ids(p)).toEqual([["mil-a7", "create"]]);
    });

    it("an unmatched row with a pin updates the stored item of that id; the old file no longer matches and nothing else retires", () => {
      const renamed: ParsedRow = { ...sheetRow(1, "A1", "trainee", "renamed.jpg"), pinnedId: "mil-a1" };
      const p = run([renamed], [stored(1)], pm);
      expect(p.rows).toMatchObject([{ id: "mil-a1", action: "update", expectedVersion: 1 }]);
      expect(p.rows[0]?.diff).toEqual([{ field: "sourceFile", from: "f1.jpg", to: "renamed.jpg" }]);
      expect(p.retirements).toEqual([]);
    });

    it("a retired pinned item is updated with reactivate", () => {
      const p = run([pin(1, "mil-a1")], [stored(1, "A1", 3, "trainee", "retired")], pm);
      expect(p.rows[0]).toMatchObject({ id: "mil-a1", action: "update", reactivate: true, expectedVersion: 3 });
      expect(p.requiresConfirm).toBe(true);
    });

    it("a pin whose stored item another row already matched by key is a row error, in both row orders", () => {
      // mil-a1 holds f1.jpg; row f1 matches it by key, row f2 is pinned to mil-a1.
      const matcher = sheetRow(1);
      const pinned: ParsedRow = { ...sheetRow(2), pinnedId: "mil-a1" };
      for (const order of [[matcher, pinned], [pinned, matcher]]) {
        const p = run(order, [stored(1)], pm);
        expect(p.rows.map((r) => [r.id, r.action])).toEqual([["mil-a1", "unchanged"]]);
        expect(p.issues).toEqual([expect.objectContaining({ level: "error", message: expect.stringContaining("already belongs to another row") })]);
      }
    });

    it("two rows with one pin: the later row is an error", () => {
      const p = run([pin(1, "mil-a2"), pin(2, "mil-a2")], [], pm);
      expect(ids(p)).toEqual([["mil-a2", "create"]]);
      expect(p.issues).toEqual([expect.objectContaining({ row: 5, level: "error", message: expect.stringContaining("already pinned by row 4") })]);
    });

    it("a pin that fails idNumber is a row error", () => {
      const p = run([pin(1, "ai-a1")], [], pm);
      expect(p.rows).toEqual([]);
      expect(p.issues).toEqual([expect.objectContaining({ level: "error", message: expect.stringContaining("not a valid id") })]);
    });

    it("a key match whose id differs from the pin is a row error", () => {
      const p = run([pin(1, "mil-a4")], [stored(1)], pm);
      expect(p.rows).toEqual([]);
      expect(p.issues).toEqual([expect.objectContaining({ id: "mil-a1", level: "error", message: expect.stringContaining("pinned to mil-a4") })]);
    });

    it("a key match with the same pin is fine, and a re-run of pinned rows is all unchanged", () => {
      const p = run([pin(1, "mil-a1"), pin(3, "mil-a3")], [stored(1), stored(3)], pm);
      expect(p.issues).toEqual([]);
      expect(ids(p)).toEqual([["mil-a1", "unchanged"], ["mil-a3", "unchanged"]]);
      expect(p.requiresConfirm).toBe(false);
    });

    it("the Military mapping reserves mil-a1..a33 (mil-a7 included): a sheet with no pinned row numbers from mil-a34", () => {
      const p = run([sheetRow(1, "N", "trainee", "n.jpg")], [], militaryMapping);
      expect(ids(p)).toEqual([["mil-a34", "create"]]);
    });

    it("an admin export ignores pins", () => {
      const p = admin([{ ...row(1), pinnedId: "mil-a9" }], [stored(1)]);
      expect(p.issues).toEqual([]);
      expect(p.rows.map((r) => r.action)).toEqual(["unchanged"]);
    });

    it("refuses a keyIsId mapping with a pinned row", () => {
      expect(() => run([pin(1, "mil-a1")], [], { ...militaryMapping, keyIsId: true })).toThrow(/keyIsId/);
    });
  });

  describe("answer-change warning", () => {
    it("a key match that changes the answer warns (and is still an update); an unchanged answer does not", () => {
      const p = sheet([sheetRow(1, "New"), sheetRow(2)], [stored(1), stored(2)]);
      expect(p.issues).toEqual([expect.objectContaining({ row: 4, id: "mil-a1", level: "warning", message: expect.stringContaining("Card key stays") })]);
      expect(p.rows[0]?.action).toBe("update");
    });

    it("a pin match that changes the answer warns too", () => {
      const p = sheet([{ ...sheetRow(9, "New", "trainee", "other.jpg"), pinnedId: "mil-a1" }], [stored(1)]);
      expect(p.issues).toEqual([expect.objectContaining({ id: "mil-a1", level: "warning" })]);
    });
  });
});
