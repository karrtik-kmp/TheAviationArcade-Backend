import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { planImport } from "../src/content/import-plan.js";
import type { ExistingItem } from "../src/content/import-plan.js";
import { contentMappingFor } from "../src/content/content-modules.js";
import type { ParsedSheet } from "../src/content/content-module.js";
import { RUNWAY_EXPORT_HEADER, runwayIdentifierMapping } from "../src/content/modules/runway-identifier.js";
import { readFirstSheet } from "../src/content/xlsx.js";
import type { SheetRow } from "../src/content/xlsx.js";
import { xlsx } from "./fixtures.js";
import type { TestCell } from "./fixtures.js";

const FIXTURE = new URL("./fixtures/runway-identifier-2026-11-04.xlsx", import.meta.url);

/** A client row: A name, B code, C state, D size, E file, F-H wrong codes, I-K wrong names, L level. */
function row(code: string, file: string, level = "Captain", wrong: string[] = ["JFK", "LAX", "ORD"], extra: Partial<Record<number, string>> = {}): TestCell[] {
  const cells: TestCell[] = [`${code} Airport`, code, "Texas", "Major (Large Hub)", file, ...wrong, ...wrong.map((w) => `${w} Airport`), level];
  for (const [i, v] of Object.entries(extra)) cells[Number(i)] = v ?? "";
  return cells;
}
const parse = (rows: TestCell[][]) => runwayIdentifierMapping.parse(rows as SheetRow[]);
const errors = (s: ParsedSheet) => s.issues.filter((i) => i.level === "error");
const warnings = (s: ParsedSheet) => s.issues.filter((i) => i.level === "warning");

describe("Runway Identifier mapping: layout", () => {
  it("is registered, and reads the client layout by position with no header row", () => {
    expect(contentMappingFor("runway-identifier")).toBe(runwayIdentifierMapping);
    const sheet = parse([row("ABE", "RI_ABE_1"), row("DFW", "RI_DFW_1", "First Officer", ["AUS", "IAH", "SAT"])]);
    expect(sheet.kind).toBe("client_sheet");
    expect(sheet.issues).toEqual([]);
    expect(sheet.rows.map((r) => [r.row, r.naturalKey, r.rank])).toEqual([[1, "ABE", "captain"], [2, "DFW", "first-officer"]]);
    expect(sheet.rows[0]?.data).toEqual({
      answer: "ABE",
      wrong: ["JFK", "LAX", "ORD"],
      sourceFile: "RI_ABE_1",
      names: { ABE: "ABE Airport", JFK: "JFK Airport", LAX: "LAX Airport", ORD: "ORD Airport" },
      state: "Texas",
      size: "Major (Large Hub)",
    });
  });

  it("a first row that is a header is skipped with a warning", () => {
    const header: TestCell[] = ["Airport", "Code", "State", "Size", "File", "W1", "W2", "W3", "N1", "N2", "N3", "Level"];
    const sheet = parse([header, row("ABE", "RI_ABE_1")]);
    expect(sheet.rows.map((r) => r.row)).toEqual([2]);
    expect(sheet.issues).toEqual([{ row: 1, level: "warning", message: expect.stringContaining("header") }]);
  });

  it("a first data row with a bad code is a row error, not a header, even if a cell mentions a level", () => {
    const first = row("AB1", "RI_AB1_1");
    first[2] = "Level Ground";
    const sheet = parse([first, row("ABE", "RI_ABE_1")]);
    expect(errors(sheet).map((i) => i.row)).toEqual([1]);
    expect(sheet.issues.some((i) => i.message.includes("header"))).toBe(false);
  });

  it("a file name with a control character or over 200 characters is a row error", () => {
    expect(errors(parse([row("ABE", "RI_ABE\u0001_1")]))).toHaveLength(1);
    expect(errors(parse([row("ABE", "R".repeat(201))]))).toHaveLength(1);
  });

  it("a sheet with no row of 12 cells is a file error; a shorter row is padded and fails as a row error", () => {
    expect(() => parse([["a", "b", "c"]])).toThrow(/12 columns/);
    const sheet = parse([row("ABE", "RI_ABE_1"), ["Short", "DFW", "TX", "Large", "RI_DFW_1"]]);
    expect(sheet.rows.map((r) => r.row)).toEqual([1]);
    expect(errors(sheet).map((i) => i.row)).toEqual([2]);
  });

  it("round trips through the admin export, and an export never collapses two rows of one code", () => {
    const client = parse([row("ABE", "RI_ABE_1"), row("DFW", "RI_DFW_1", "Check Airman", ["AUS", "IAH", "SAT"])]);
    const stored = client.rows.map((r, i) => ({ id: `rwy-a${i + 1}`, rank: r.rank, status: "approved" as const, version: 3, data: r.data }));
    const exported = runwayIdentifierMapping.exportRows(stored);
    expect(exported[0]).toEqual([...RUNWAY_EXPORT_HEADER]);
    const again = parse(exported as TestCell[][]);
    expect(again.kind).toBe("admin_export");
    expect(again.issues).toEqual([]);
    expect(again.rows.map((r) => [r.id, r.version, r.rank, r.naturalKey, r.data])).toEqual(client.rows.map((r, i) => [`rwy-a${i + 1}`, 3, r.rank, r.naturalKey, r.data]));

    const twice = [exported[0], exported[1], [...(exported[1] as TestCell[])]] as TestCell[][];
    (twice[2] as TestCell[])[0] = "rwy-a2";
    for (const r of twice.slice(1)) r[1] = ""; // no Version: both are new ids
    const plan = planImport(parse(twice).rows, new Map(), { kind: "admin_export", mapping: runwayIdentifierMapping });
    expect(plan.issues.some((i) => i.level === "error" && i.message.includes('Airport code "ABE"'))).toBe(true);
  });
});

describe("Runway Identifier mapping: duplicates, photo-less rows, levels", () => {
  it("an exact duplicate collapses into the first with a warning on the later row", () => {
    const sheet = parse([row("ABE", "RI_ABE_1"), row("DFW", "RI_DFW_1"), row("ABE", "RI_ABE_1")]);
    expect(sheet.rows.map((r) => r.row)).toEqual([1, 2]);
    expect(sheet.issues).toEqual([{ row: 3, level: "warning", message: expect.stringContaining("Same as row 1, collapsed") }]);
  });

  it("differing duplicates are errors on every row, also when one row has no photo", () => {
    const sheet = parse([row("ABE", "RI_ABE_1"), row("ABE", "RI_ABE_2"), row("DFW", "RI_DFW_1"), row("DFW", "")]);
    expect(sheet.rows.map((r) => r.row)).toEqual([]);
    expect(errors(sheet).map((i) => i.row)).toEqual([1, 2, 3, 4]);
    expect(errors(sheet)[0]?.message).toContain("rows 1, 2 with different content");
  });

  it("an exact photo-less pair collapses, then the survivor is skipped", () => {
    const sheet = parse([row("ABE", ""), row("ABE", "")]);
    expect(sheet.rows).toEqual([]);
    expect(sheet.issues.map((i) => [i.row, i.level])).toEqual([[1, "warning"], [2, "warning"]]);
  });

  it("a blank file name is skipped with a warning, not stored", () => {
    const sheet = parse([row("ABE", ""), row("DFW", "RI_DFW_1")]);
    expect(sheet.rows.map((r) => r.row)).toEqual([2]);
    expect(sheet.issues).toEqual([{ row: 1, level: "warning", message: expect.stringContaining("No photo file name") }]);
  });

  it("ASSUMPTION: a file name made only of X (any case) is the sheets' placeholder, not a photo name", () => {
    const sheet = parse([row("ABE", "XXXXX"), row("DFW", "xx"), row("AUS", "RI_AUS_X1")]);
    expect(sheet.rows.map((r) => r.naturalKey)).toEqual(["AUS"]);
    expect(warnings(sheet).map((i) => i.row)).toEqual([1, 2]);
  });

  it("two different airports with one photo name are errors on both rows", () => {
    const sheet = parse([row("ABE", "RI_SAME"), row("DFW", "RI_SAME"), row("AUS", "RI_AUS_1")]);
    expect(sheet.rows.map((r) => r.row)).toEqual([3]);
    expect(errors(sheet).map((i) => i.row)).toEqual([1, 2]);
  });

  it('"Check Pilot" is Check Airman with a warning; another unknown level is an error', () => {
    const sheet = parse([row("ABE", "RI_ABE_1", "Check Pilot"), row("DFW", "RI_DFW_1", "Ace")]);
    expect(sheet.rows.map((r) => r.rank)).toEqual(["check-airman"]);
    expect(warnings(sheet)).toEqual([{ row: 1, level: "warning", message: expect.stringContaining("Check Pilot") }]);
    expect(errors(sheet).map((i) => i.row)).toEqual([2]);
  });
});

describe("Runway Identifier mapping: payload errors", () => {
  const bad = (cells: TestCell[]) => errors(parse([row("ZZZ", "RI_ZZZ_1"), cells]));
  it("a bad code, a repeated option, a missing name, markup in a name are row errors", () => {
    expect(bad(row("AB1", "RI_1"))).toHaveLength(1);
    expect(bad(row("ABE", "RI_1", "Captain", ["ABE", "LAX", "ORD"]))[0]?.message).toContain("must all be different");
    expect(bad(row("ABE", "RI_1", "Captain", undefined, { 8: "" }))[0]?.message).toContain("is missing");
    expect(bad(row("ABE", "RI_1", "Captain", undefined, { 0: "<b>Abe</b>" }))[0]?.message).toContain("markup");
    expect(bad(row("ABE", "RI_1", "Captain", undefined, { 0: "A".repeat(201) }))[0]?.message).toContain("longer than 200");
    expect(bad(row("ABE", "RI_1", "Captain", undefined, { 2: "S".repeat(41) }))[0]?.message).toContain("State is longer than 40");
  });

  it("the shared validator rejects names whose keys are not exactly the four codes, and unknown fields", () => {
    const ok = { answer: "ABE", wrong: ["JFK", "LAX", "ORD"], sourceFile: "f", names: { ABE: "a", JFK: "j", LAX: "l", ORD: "o" }, state: "TX", size: "L" };
    expect(runwayIdentifierMapping.validatePayload(ok).problems).toEqual([]);
    expect(runwayIdentifierMapping.validatePayload({ ...ok, names: { ABE: "a", JFK: "j", LAX: "l", XXX: "x" } }).problems.join()).toContain("exactly the four codes");
    expect(runwayIdentifierMapping.validatePayload({ ...ok, names: { ABE: "a", JFK: "j", LAX: "l" } }).problems.join()).toContain("exactly the four codes");
    expect(runwayIdentifierMapping.validatePayload({ ...ok, extra: 1 }).problems.join()).toContain("Unknown field");
    expect(runwayIdentifierMapping.validatePayload({ ...ok, sourceFile: " " }).problems.join()).toContain("File name is missing");
    expect(runwayIdentifierMapping.validatePayload({ ...ok, answer: "abe" }).data["answer"]).toBe("ABE");
  });

  it("ids are rwy-a<N>", () => {
    expect(runwayIdentifierMapping.formatId(12)).toBe("rwy-a12");
    expect(runwayIdentifierMapping.idNumber("rwy-a12")).toBe(12);
    expect(runwayIdentifierMapping.idNumber("apt-a12")).toBeUndefined();
  });
});

describe("Runway Identifier mapping: the client's real 2026-11-04 sheet", () => {
  it("parses 120 rows, 0 errors, and the measured warnings", async () => {
    const sheet = runwayIdentifierMapping.parse(await readFirstSheet(readFileSync(FIXTURE)));
    expect(sheet.kind).toBe("client_sheet");
    expect(sheet.rows).toHaveLength(120);
    expect(errors(sheet)).toEqual([]);
    const checkPilot = sheet.issues.filter((i) => i.message.includes("Check Pilot"));
    const skipped = sheet.issues.filter((i) => i.message.includes("No photo file name"));
    expect(checkPilot).toHaveLength(CHECK_PILOT);
    const kept = new Set(sheet.rows.map((r) => r.row));
    expect(checkPilot.every((i) => kept.has(i.row))).toBe(true); // the warning sits on kept rows only
    expect(skipped).toHaveLength(SKIPPED);
    expect(sheet.issues).toHaveLength(CHECK_PILOT + SKIPPED);
    const plan = planImport(sheet.rows, new Map(), { kind: sheet.kind, mapping: runwayIdentifierMapping });
    expect(plan.issues).toEqual([]);
    expect(plan.rows.map((r) => r.id)).toEqual(Array.from({ length: 120 }, (_, i) => `rwy-a${i + 1}`));
    const stored = new Map<string, ExistingItem>(plan.rows.map((r) => [r.id, { id: r.id, rank: r.rank, status: "approved", version: 1, data: r.data }]));
    const again = planImport(sheet.rows, stored, { kind: sheet.kind, mapping: runwayIdentifierMapping });
    expect(again.counts).toEqual({ created: 0, updated: 0, unchanged: 120, retired: 0 });
  });
});

const CHECK_PILOT = 26;
const SKIPPED = 301;
