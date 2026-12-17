import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { planImport } from "../src/content/import-plan.js";
import type { ExistingItem } from "../src/content/import-plan.js";
import { contentMappingFor } from "../src/content/content-modules.js";
import type { ParsedSheet } from "../src/content/content-module.js";
import { RUNWAY_EXPORT_HEADER, runwayIdentifierMapping } from "../src/content/modules/runway-identifier.js";
import { readFirstSheet } from "../src/content/xlsx.js";
import type { SheetRow } from "../src/content/xlsx.js";
import type { TestCell } from "./fixtures.js";

const REAL = "H:/Work/TheAviationArcade/docs/Airplane Games/2026-12-17/Runway Identifier v1/Runway_Identifier_Satellite_Master.xlsx";

const HEADER: TestCell[] = [
  "Rank", "Correct Answer Airport Code", "Correct Answer Airport Name",
  "Wrong Answer #1 Airport Code", "Wrong Answer #1 Airport Name", "Wrong Answer #2 Airport Code", "Wrong Answer #2 Airport Name",
  "Wrong Answer #3 Airport Code", "Wrong Answer #3 Airport Name", "Wrong Answer #4 Airport Code", "Wrong Answer #4 Airport Name", "File Name",
];
/** A client row in the 12-17 layout (codes and names interleaved). `extra` overrides a cell by column index. */
function row(code: string, file: string, level = "Captain", wrong: string[] = ["JFK", "LAX", "ORD", "SFO"], extra: Partial<Record<number, string>> = {}): TestCell[] {
  const cells: TestCell[] = [level, code, `${code} Airport`, ...wrong.flatMap((w) => [w, `${w} Airport`]), file];
  for (const [i, v] of Object.entries(extra)) cells[Number(i)] = v ?? "";
  return cells;
}
const parse = (rows: TestCell[][]) => runwayIdentifierMapping.parse([HEADER, ...rows] as SheetRow[]);
const errors = (s: ParsedSheet) => s.issues.filter((i) => i.level === "error");
const warnings = (s: ParsedSheet) => s.issues.filter((i) => i.level === "warning");

describe("Runway Identifier mapping: layout", () => {
  it("is registered, and reads the 12-17 layout by header name", () => {
    expect(contentMappingFor("runway-identifier")).toBe(runwayIdentifierMapping);
    const sheet = parse([row("ABE", "RI_ABE_1"), row("DFW", "RI_DFW_1", "First Officer", ["AUS", "IAH", "SAT", "HOU"])]);
    expect(sheet.kind).toBe("client_sheet");
    expect(sheet.issues).toEqual([]);
    expect(sheet.rows.map((r) => [r.row, r.naturalKey, r.rank])).toEqual([[2, "ABE", "captain"], [3, "DFW", "first-officer"]]);
    expect(sheet.rows[0]?.data).toEqual({
      answer: "ABE",
      wrong: ["JFK", "LAX", "ORD", "SFO"],
      sourceFile: "RI_ABE_1",
      names: { ABE: "ABE Airport", JFK: "JFK Airport", LAX: "LAX Airport", ORD: "ORD Airport", SFO: "SFO Airport" },
    });
    expect(Object.keys((sheet.rows[0]?.data as { names: object }).names)).toEqual(["ABE", "JFK", "LAX", "ORD", "SFO"]); // [answer, ...wrong]
  });

  it("ASSUMPTION: code and name are drawn as a pair once Runway is dealt (each wrong code keeps its own name)", () => {
    const sheet = parse([row("ABE", "RI_ABE_1", "Captain", ["JFK", "LAX", "ORD", "SFO"], { 4: "Los Angeles Intl" })]);
    expect((sheet.rows[0]?.data as { names: Record<string, string> }).names["JFK"]).toBe("Los Angeles Intl");
  });

  it("a sheet without the header columns is a file error naming the missing columns", () => {
    expect(() => runwayIdentifierMapping.parse([["a", "b", "c"], ["x"]] as SheetRow[])).toThrow(/missing column/);
    expect(() => runwayIdentifierMapping.parse([HEADER.slice(0, 11), row("ABE", "f").slice(0, 11)] as SheetRow[])).toThrow(/File Name/);
  });

  it("a file name with a control character or over 200 characters is a row error", () => {
    expect(errors(parse([row("ABE", "RI_ABE\u0001_1")]))).toHaveLength(1);
    expect(errors(parse([row("ABE", "R".repeat(201))]))).toHaveLength(1);
  });

  it("a short row is padded: with no file name it is skipped as photo-less, and a short row with a file but no wrong answers is a row error", () => {
    const sheet = parse([row("ABE", "RI_ABE_1"), ["Captain", "DFW", "Dallas", "AUS"]]);
    expect(sheet.rows.map((r) => r.row)).toEqual([2]);
    expect(warnings(sheet).map((i) => i.row)).toEqual([3]);
    const shortWithFile = row("DFW", "RI_DFW_1").map((c, i) => (i >= 3 && i < 11 ? "" : c));
    expect(errors(parse([shortWithFile])).map((i) => i.row)).toEqual([2]);
  });

  it("round trips through the admin export, and an export never collapses two rows of one code", () => {
    const client = parse([row("ABE", "RI_ABE_1"), row("DFW", "RI_DFW_1", "Check Airman", ["AUS", "IAH", "SAT", "HOU"])]);
    const stored = client.rows.map((r, i) => ({ id: `rwy-a${i + 1}`, rank: r.rank, status: "approved" as const, version: 3, data: r.data }));
    const exported = runwayIdentifierMapping.exportRows(stored);
    expect(exported[0]).toEqual([...RUNWAY_EXPORT_HEADER]);
    const again = runwayIdentifierMapping.parse(exported as SheetRow[]);
    expect(again.kind).toBe("admin_export");
    expect(again.issues).toEqual([]);
    expect(again.rows.map((r) => [r.id, r.version, r.rank, r.naturalKey, r.data])).toEqual(client.rows.map((r, i) => [`rwy-a${i + 1}`, 3, r.rank, r.naturalKey, r.data]));

    const twice = [exported[0], exported[1], [...(exported[1] as TestCell[])]] as TestCell[][];
    (twice[2] as TestCell[])[0] = "rwy-a2";
    for (const r of twice.slice(1)) r[1] = ""; // no Version: both are new ids
    const plan = planImport(runwayIdentifierMapping.parse(twice as SheetRow[]).rows, new Map(), { kind: "admin_export", mapping: runwayIdentifierMapping });
    expect(plan.issues.some((i) => i.level === "error" && i.message.includes('Airport code "ABE"'))).toBe(true);
  });

  it("exports an item stored in the old shape (wrong[3], state, size) with a blank fourth wrong answer", () => {
    const data = { answer: "ABE", wrong: ["JFK", "LAX", "ORD"], sourceFile: "f", names: { ABE: "a", JFK: "j", LAX: "l", ORD: "o" }, state: "TX", size: "Large" };
    const out = runwayIdentifierMapping.exportRows([{ id: "rwy-a1", rank: "captain", status: "approved", version: 1, data }]);
    expect(out[1]).toEqual(["rwy-a1", 1, "a", "ABE", "f", "JFK", "LAX", "ORD", "", "j", "l", "o", "", "Captain", "approved"]);
  });
});

describe("Runway Identifier mapping: duplicates, photo-less rows, levels", () => {
  it("an exact duplicate collapses into the first with a warning on the later row", () => {
    const sheet = parse([row("ABE", "RI_ABE_1"), row("DFW", "RI_DFW_1"), row("ABE", "RI_ABE_1")]);
    expect(sheet.rows.map((r) => r.row)).toEqual([2, 3]);
    expect(sheet.issues).toEqual([{ row: 4, level: "warning", message: expect.stringContaining("Same as row 2, collapsed") }]);
  });

  it("differing duplicates are errors on every row, also when one row has no photo", () => {
    const sheet = parse([row("ABE", "RI_ABE_1"), row("ABE", "RI_ABE_2"), row("DFW", "RI_DFW_1"), row("DFW", "")]);
    expect(sheet.rows.map((r) => r.row)).toEqual([]);
    expect(errors(sheet).map((i) => i.row)).toEqual([2, 3, 4, 5]);
    expect(errors(sheet)[0]?.message).toContain("rows 2, 3 with different content");
  });

  it("an exact photo-less pair collapses, then the survivor is skipped", () => {
    const sheet = parse([row("ABE", ""), row("ABE", "")]);
    expect(sheet.rows).toEqual([]);
    expect(sheet.issues.map((i) => [i.row, i.level])).toEqual([[2, "warning"], [3, "warning"]]);
  });

  it("a blank file name is skipped with a warning, not stored", () => {
    const sheet = parse([row("ABE", ""), row("DFW", "RI_DFW_1")]);
    expect(sheet.rows.map((r) => r.row)).toEqual([3]);
    expect(sheet.issues).toEqual([{ row: 2, level: "warning", message: expect.stringContaining("No photo file name") }]);
  });

  it("ASSUMPTION: a file name made only of X (any case) is the sheets' placeholder, not a photo name", () => {
    const sheet = parse([row("ABE", "XXXXX"), row("DFW", "xx"), row("AUS", "RI_AUS_X1")]);
    expect(sheet.rows.map((r) => r.naturalKey)).toEqual(["AUS"]);
    expect(warnings(sheet).map((i) => i.row)).toEqual([2, 3]);
  });

  it("two different airports with one photo name are errors on both rows", () => {
    const sheet = parse([row("ABE", "RI_SAME"), row("DFW", "RI_SAME"), row("AUS", "RI_AUS_1")]);
    expect(sheet.rows.map((r) => r.row)).toEqual([4]);
    expect(errors(sheet).map((i) => i.row)).toEqual([2, 3]);
  });

  it('"Check Pilot" is Check Airman with a warning; another unknown level is an error', () => {
    const sheet = parse([row("ABE", "RI_ABE_1", "Check Pilot"), row("DFW", "RI_DFW_1", "Ace")]);
    expect(sheet.rows.map((r) => r.rank)).toEqual(["check-airman"]);
    expect(warnings(sheet)).toEqual([{ row: 2, level: "warning", message: expect.stringContaining("Check Pilot") }]);
    expect(errors(sheet).map((i) => i.row)).toEqual([3]);
  });
});

describe("Runway Identifier mapping: payload errors", () => {
  const bad = (cells: TestCell[]) => errors(parse([row("ZZZ", "RI_ZZZ_1"), cells]));
  it("a bad code, a repeated option, a missing name, markup in a name are row errors", () => {
    expect(bad(row("AB1", "RI_1"))).toHaveLength(1);
    expect(bad(row("ABE", "RI_1", "Captain", ["ABE", "LAX", "ORD", "SFO"]))[0]?.message).toContain("must all be different");
    expect(bad(row("ABE", "RI_1", "Captain", undefined, { 6: "" }))[0]?.message).toContain("is missing");
    expect(bad(row("ABE", "RI_1", "Captain", undefined, { 2: "<b>Abe</b>" }))[0]?.message).toContain("markup");
    expect(bad(row("ABE", "RI_1", "Captain", undefined, { 2: "A".repeat(201) }))[0]?.message).toContain("longer than 200");
  });

  it("the shared validator rejects names whose keys are not exactly the four codes, and unknown fields", () => {
    const ok = { answer: "ABE", wrong: ["JFK", "LAX", "ORD", "SFO"], sourceFile: "f", names: { ABE: "a", JFK: "j", LAX: "l", ORD: "o", SFO: "s" } };
    expect(runwayIdentifierMapping.validatePayload(ok).problems).toEqual([]);
    expect(runwayIdentifierMapping.validatePayload({ ...ok, names: { ABE: "a", JFK: "j", LAX: "l", ORD: "o", XXX: "x" } }).problems.join()).toContain("exactly the five codes");
    expect(runwayIdentifierMapping.validatePayload({ ...ok, names: { ABE: "a", JFK: "j", LAX: "l", ORD: "o" } }).problems.join()).toContain("exactly the five codes");
    expect(runwayIdentifierMapping.validatePayload({ ...ok, wrong: ["JFK", "LAX", "ORD"] }).problems.join()).toContain("exactly four");
    expect(runwayIdentifierMapping.validatePayload({ ...ok, state: "TX" }).problems.join()).toContain("Unknown field");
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

describe.skipIf(!existsSync(REAL))("Runway Identifier mapping: Josh's real 2026-12-17 sheet", () => {
  it("keeps 500 rows, 100 per rank, 21 Canadian answers, no errors", async () => {
    const sheet = runwayIdentifierMapping.parse(await readFirstSheet(readFileSync(REAL)));
    expect(sheet.kind).toBe("client_sheet");
    expect(errors(sheet)).toEqual([]);
    expect(sheet.rows).toHaveLength(500);
    for (const rank of ["trainee", "first-officer", "captain", "check-airman", "chief-pilot"]) expect(sheet.rows.filter((r) => r.rank === rank)).toHaveLength(100);
    expect(sheet.rows.filter((r) => /^Y/.test(r.naturalKey))).toHaveLength(21);
    expect(sheet.rows.every((r) => (r.data as { wrong: string[] }).wrong.length === 4)).toBe(true);
    const plan = planImport(sheet.rows, new Map(), { kind: sheet.kind, mapping: runwayIdentifierMapping });
    expect(plan.issues).toEqual([]);
    expect(plan.rows).toHaveLength(500);
    const stored = new Map<string, ExistingItem>(plan.rows.map((r) => [r.id, { id: r.id, rank: r.rank, status: "approved", version: 1, data: r.data }]));
    expect(planImport(sheet.rows, stored, { kind: sheet.kind, mapping: runwayIdentifierMapping }).counts).toEqual({ created: 0, updated: 0, unchanged: 500, retired: 0 });
  });
});
