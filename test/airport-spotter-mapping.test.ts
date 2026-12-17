import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { planImport } from "../src/content/import-plan.js";
import { contentMappingFor } from "../src/content/content-modules.js";
import { AIRPORT_SPOTTER_EXPORT_HEADER, airportSpotterMapping } from "../src/content/modules/airport-spotter.js";
import { readFirstSheet } from "../src/content/xlsx.js";
import type { SheetRow } from "../src/content/xlsx.js";
import { xlsx } from "./fixtures.js";
import type { TestCell } from "./fixtures.js";

const CLIENT_FILE = new URL("../../docs/Airplane Games/2026-12-17/Airplane Games Game Files - Airport Spotter/Airport Spotter - Master Questions.xlsx", import.meta.url);

const HEADER = ["Rank", "Correct Airport Code", "Correct Airport Name", "Incorrect Airport Code 1", "Incorrect Airport Name 1", "Incorrect Airport Code 2", "Incorrect Airport Name 2", "Incorrect Airport Code 3", "Incorrect Airport Name 3", "File Name", "Image Status"];
const OLD_HEADER = ["LEVEL", "Correct Airport", "Wrong Airport 1", "Wrong Airport 2", "Wrong Airport 3", "File name", "Image"];
/** One 12-17 row: names are filled in so a reader that mistook a name column for a code would fail. */
const row = (rank: string, answer: string, wrong: string[], file: string | null): TestCell[] => [
  rank, answer, `${answer} name`, wrong[0] ?? null, "n1", wrong[1] ?? null, "n2", wrong[2] ?? null, "n3", file, "Copied",
];
// Header on sheet row 5, from column B, as Josh's sheet is laid out.
const sheet = (rows: TestCell[][]) => xlsx([[null], [null, "Airport Spotter"], [null, "Questions"], [null], [null, ...HEADER], ...rows.map((r) => [null, ...r])]);
const parseBytes = async (bytes: Buffer) => airportSpotterMapping.parse(await readFirstSheet(bytes));
const parseRows = async (rows: TestCell[][]) => parseBytes(await sheet(rows));

describe("Airport Spotter mapping: the 12-17 layout", () => {
  it("reads Rank, the code columns and File Name; the name and provenance columns are ignored", async () => {
    const { kind, rows, issues } = await parseRows([row("Captain", "lax", ["DEN", " LAS", "PIT"], " API_LAX_1.jpg ")]);
    expect(kind).toBe("client_sheet");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ row: 6, rank: "captain", data: { answer: "LAX", wrong: ["DEN", "LAS", "PIT"], sourceFile: "API_LAX_1.jpg" } });
    expect(issues).toEqual([]);
  });

  it("accepts the old header names as aliases", async () => {
    const { rows } = await parseBytes(await xlsx([[null], [null], OLD_HEADER, ["Chief Pilot", "XXX", "AAA", "BBB", "CCC", "a.jpg", null]]));
    expect(rows[0]).toMatchObject({ rank: "chief-pilot", data: { answer: "XXX", wrong: ["AAA", "BBB", "CCC"], sourceFile: "a.jpg" } });
  });

  it("rejects a file without the header", async () => {
    await expect(parseBytes(await xlsx([["Level", "Answer"], ["Trainee", "x"]]))).rejects.toThrow("header row");
  });

  it("the natural key is the folded file + rank + answer, and parse agrees with mapping.naturalKey", async () => {
    const { rows } = await parseRows([row("Trainee", "ORD", ["DFW", "DEN", "IAH"], "API_ORD_001.JPG"), row("Captain", "ORD", ["DFW", "DEN", "IAH"], "API_ORD_001.jpg")]);
    expect(rows[0]?.naturalKey).toBe("api_ord_001.jpg\u0000trainee\u0000ORD");
    expect(rows[0]?.naturalKey).not.toBe(rows[1]?.naturalKey); // same photo, other rank: another question
    for (const r of rows) expect(airportSpotterMapping.naturalKey(r.data, r.rank)).toBe(r.naturalKey);
  });

  it("opts in to repeated keys: two rows with one file, rank and answer both import, in sheet order", async () => {
    const parsed = await parseRows([row("First Officer", "DFW", ["DTW", "DAL", "AUS"], "A.jpg"), row("First Officer", "DFW", ["PIT", "EWR", "JFK"], "A.jpg")]);
    expect(airportSpotterMapping.repeatedKeys).toBe(true);
    expect(parsed.rows.map((r) => r.row)).toEqual([6, 7]);
    const plan = planImport(parsed.rows, new Map(), { kind: "client_sheet", mapping: airportSpotterMapping });
    expect(plan.issues).toEqual([]);
    expect(plan.rows.map((r) => r.id)).toEqual(["apt-a1", "apt-a2"]);
  });

  it("leaves out, with a warning, a row without a photo and a row that repeats an airport code", async () => {
    const { rows, issues } = await parseRows([
      row("Check Airman", "DCA", ["LGA", "SAN", "JFK"], null),
      row("Trainee", "LAX", ["PHX", "LAX", "SFO"], "b.jpg"),
      row("Trainee", "LAX", ["PHX", "SAN", "SFO"], "c.jpg"),
    ]);
    expect(rows.map((r) => r.row)).toEqual([8]);
    expect(issues.map((i) => [i.row, i.level])).toEqual([[6, "warning"], [7, "warning"]]);
    expect(issues[0]?.message).toContain("no photo");
    expect(issues[1]?.message).toContain("twice");
  });

  it("imports a code missing from the OurAirports pin (TXL) with a warning", async () => {
    const { rows, issues } = await parseRows([row("Trainee", "TXL", ["BER", "HAM", "FRA"], "t.jpg")]);
    expect(rows).toHaveLength(1);
    expect(issues).toEqual([expect.objectContaining({ row: 6, level: "warning", message: expect.stringContaining("TXL") })]);
  });

  it("a bad Level or a malformed code is still an error; blank rows are skipped", async () => {
    const { rows, issues } = await parseRows([
      ["Trainee", null, null, null, null, null, null, null, null, null, null],
      ["Admiral", "AAA", "n", "BBB", "n", "CCC", "n", "DDD", "n", "a.jpg", null],
      ["Trainee", "AAAA", "n", "BBB", "n", "CCC", "n", "DDD", "n", "a.jpg", null],
    ]);
    expect(rows).toEqual([]);
    expect(issues.map((i) => [i.row, i.level])).toEqual([[6, "warning"], [7, "error"], [8, "error"]]);
  });

  it("an admin export (with an Id column) is read as written", async () => {
    const bytes = await xlsx([
      [...AIRPORT_SPOTTER_EXPORT_HEADER],
      ["apt-a1", 1, "Captain", "FRA", "MUN", "LHR", "ORY", "api_dca_10_22_26_3.JPG", "approved"],
    ]);
    const { kind, rows } = await parseBytes(bytes);
    expect(kind).toBe("admin_export");
    expect(rows[0]).toMatchObject({ id: "apt-a1", version: 1, rank: "captain", data: { answer: "FRA", wrong: ["MUN", "LHR", "ORY"], sourceFile: "api_dca_10_22_26_3.JPG" } });
  });
});

describe.skipIf(!existsSync(CLIENT_FILE))("Airport Spotter: Josh's real 12-17 sheet (client file, untrusted data)", () => {
  it("keeps 352 of 355 rows: 81 and 167 have no photo, 152 repeats LAX; 110 and 111 both stay", async () => {
    const { kind, rows, issues } = await parseBytes(readFileSync(CLIENT_FILE));
    expect(kind).toBe("client_sheet");
    expect(issues.filter((i) => i.level === "error")).toEqual([]);
    expect(issues.filter((i) => i.message.startsWith("Left out")).map((i) => i.row)).toEqual([81, 152, 167]);
    expect(issues.filter((i) => i.message.includes("pinned OurAirports")).map((i) => i.row)).toEqual([267]);
    expect(rows).toHaveLength(352);
    const kept = new Set(rows.map((r) => r.row));
    expect(kept.has(110) && kept.has(111)).toBe(true);
    const byRow = new Map(rows.map((r) => [r.row, r]));
    expect(byRow.get(110)?.naturalKey).toBe(byRow.get(111)?.naturalKey);
    for (const r of rows) expect(airportSpotterMapping.naturalKey(r.data, r.rank)).toBe(r.naturalKey);
    const plan = planImport(rows, new Map(), { kind, mapping: airportSpotterMapping });
    expect(plan.issues).toEqual([]);
    expect(plan.counts).toEqual({ created: 352, updated: 0, unchanged: 0, retired: 0 });
  });

  it("the old AIRPORT_SPOTTER_CORRECTIONS (deleted) are not needed: the sheet carries none of their defects", async () => {
    // The seven fixes were for Josh's 10-22 v1 sheet. Checked against the 12-17 sheet: the file-name defects (17, 24, 32: no
    // extension, upper-case extension) are fixed in File Name and survive only in Original File Name; the MUN and LAS-twice
    // defects (44, 21) are gone. Not carried, so client questions: row 9 (api_lax_10_22_26_6 named a DCA photo) and row 40
    // (api_dfw_10_22_26_1 given twice; now rows 110 and 111 share it, which the user has ruled is allowed).
    const sheetRows = await readFirstSheet(readFileSync(CLIENT_FILE));
    const data = sheetRows.slice(5);
    const codes = (r: SheetRow) => [r[2], r[4], r[6], r[8]];
    expect(data.some((r) => r[2] === "FRA" && codes(r).includes("MUN"))).toBe(false);
    expect(data.some((r) => new Set(codes(r)).size < 4 && r[10] !== null && r[2] !== "LAX")).toBe(false);
    expect(data.every((r) => r[10] === null || /\.jpe?g$/i.test(String(r[10])))).toBe(true);
    const original = new Set(data.map((r) => String(r[12] ?? "").toLowerCase()));
    expect(original.has("api_lax_10_22_26_6.jpg") || original.has("api_lax_10_22_26_6")).toBe(false);
  });
});

describe("Airport Spotter mapping: ids, export and registry", () => {
  it("is registered; ids are apt-a<N>", () => {
    expect(contentMappingFor("airport-spotter")).toBe(airportSpotterMapping);
    expect(airportSpotterMapping.formatId(7)).toBe("apt-a7");
    expect(airportSpotterMapping.formatId(10_000_000)).toBeUndefined();
    expect(airportSpotterMapping.idNumber("apt-a12")).toBe(12);
    expect(airportSpotterMapping.idNumber("mil-a12")).toBeUndefined();
    expect(airportSpotterMapping.idNumber("apt-a0")).toBeUndefined();
  });

  it("exports in the client's column wording plus Id, Version, Status, and re-parses to the same items", async () => {
    const parsed = await parseRows([row("Captain", "lax", [" DEN", "LAS", "PIT"], " api_lax_10_22_26_1.jpg ")]);
    expect(parsed.rows[0]?.data).toEqual({ answer: "LAX", wrong: ["DEN", "LAS", "PIT"], sourceFile: "api_lax_10_22_26_1.jpg" });
    const exported = airportSpotterMapping.exportRows([{ id: "apt-a1", rank: "captain", status: "approved", version: 3, data: parsed.rows[0]?.data }]);
    expect(exported).toEqual([
      ["Id", "Version", "LEVEL", "Correct Airport", "Wrong Airport 1", "Wrong Airport 2", "Wrong Airport 3", "File name", "Status"],
      ["apt-a1", 3, "Captain", "LAX", "DEN", "LAS", "PIT", "api_lax_10_22_26_1.jpg", "approved"],
    ]);
    const again = airportSpotterMapping.parse(exported as SheetRow[]);
    expect(again.kind).toBe("admin_export");
    expect(again.rows[0]).toMatchObject({ id: "apt-a1", version: 3, rank: "captain", data: parsed.rows[0]?.data });
  });
});

describe("airportSpotterMapping.validatePayload", () => {
  const good = { answer: "LAX", wrong: ["DEN", "LAS", "PIT"], sourceFile: "f.jpg" };

  it("trims and upper-cases codes", () => {
    const result = airportSpotterMapping.validatePayload({ answer: " lax ", wrong: ["den", " Las", "pit "], sourceFile: " f.jpg " });
    expect(result.problems).toEqual([]);
    expect(result.data).toEqual({ answer: "LAX", wrong: ["DEN", "LAS", "PIT"], sourceFile: "f.jpg" });
  });

  it("flags missing, malformed, duplicate and non-IATA codes", () => {
    expect(airportSpotterMapping.validatePayload({ ...good, answer: "  " }).problems).toContain("Correct Airport is missing.");
    expect(airportSpotterMapping.validatePayload({ ...good, wrong: ["DEN", "", "PIT"] }).problems).toContain("Wrong Airport 2 is missing.");
    expect(airportSpotterMapping.validatePayload({ ...good, wrong: ["DENV", "LAS", "PIT"] }).problems[0]).toContain("3-letter airport code");
    expect(airportSpotterMapping.validatePayload({ ...good, wrong: ["D3N", "LAS", "PIT"] }).problems[0]).toContain("3-letter airport code");
    expect(airportSpotterMapping.validatePayload({ ...good, wrong: ["LAX", "LAS", "PIT"] }).problems).toContain("The correct and wrong airports must all be different.");
    expect(airportSpotterMapping.validatePayload({ ...good, wrong: ["las", "LAS", "PIT"] }).problems).toContain("The correct and wrong airports must all be different.");
  });

  it("is strict about shape", () => {
    for (const bad of [null, "x", [], 5]) expect(airportSpotterMapping.validatePayload(bad).problems).toHaveLength(1);
    expect(airportSpotterMapping.validatePayload({ ...good, photographer: "x" }).problems[0]).toContain("Unknown field(s): photographer");
    expect(airportSpotterMapping.validatePayload({ ...good, answer: 5 }).problems).toContain("Correct Airport must be text.");
    expect(airportSpotterMapping.validatePayload({ ...good, wrong: ["a", "b"] }).problems).toContain("wrong must be exactly three airport codes.");
    const { sourceFile: _omit, ...noFile } = good;
    expect(airportSpotterMapping.validatePayload(noFile).problems).toEqual(["File name must be text."]);
  });
});
