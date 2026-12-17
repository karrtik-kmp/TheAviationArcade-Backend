import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ImportIssue } from "../src/content/content-module.js";
import { planImport } from "../src/content/import-plan.js";
import type { ExistingItem } from "../src/content/import-plan.js";
import { contentMappingFor } from "../src/content/content-modules.js";
import { IDENTIFIER_EXPORT_HEADER, IDENTIFIER_ID, aircraftIdentifierMapping } from "../src/content/modules/aircraft-identifier.js";
import { SpreadsheetError, readFirstSheet } from "../src/content/xlsx.js";
import { xlsx } from "./fixtures.js";
import type { TestCell } from "./fixtures.js";

// Josh's 2026-12-17 snapshot (client file: read only through the repo's reader; the test skips when it is absent).
const SNAPSHOT =
  "H:/Work/TheAviationArcade/docs/Airplane Games/2026-12-17/Airplane Games Game Files - Airplane Identifier/Airplane Identifier - Master Questions.xlsx";

const HEADER: TestCell[] = [
  null,
  "Rank",
  "Correct Answer",
  "Incorrect Answer 1",
  "Incorrect Answer 2",
  "Incorrect Answer 3",
  "Incorrect Answer 4",
  "Incorrect Answer 5",
  "Category",
  "File Name",
  "Image Status",
  "Original File Name",
  "Source",
  "Photographer",
  "Instagram Link",
  "Page URL",
  "Aircraft Family",
  "Body Type",
  "Engine Count",
];
/** The client's layout: header on sheet row 5, from column B. */
const withHeader = (rows: TestCell[][]) => xlsx([[null], [null, "Airplane Identifier"], [null, "Questions"], [null], HEADER, ...rows]);
const parseBytes = async (bytes: Buffer) => aircraftIdentifierMapping.parse(await readFirstSheet(bytes));
const q = (
  file: string,
  rank = "Trainee",
  answer = "Boeing 737",
  wrong: string[] = ["Airbus A320", "Airbus A321", "Boeing 757"],
  extra: { category?: string | null; family?: string | null; body?: string | null; engines?: TestCell } = {},
): TestCell[] => [
  null,
  rank,
  answer,
  ...Array.from({ length: 5 }, (_, i) => wrong[i] ?? null),
  extra.category ?? null,
  file,
  "Copied",
  null,
  null,
  null,
  null,
  null,
  extra.family ?? null,
  extra.body ?? null,
  extra.engines ?? null,
];

const warnings = (issues: ImportIssue[], prefix: string) => issues.filter((i) => i.level === "warning" && i.message.startsWith(prefix));
const stored = (rows: { id: string; rank: ExistingItem["rank"]; data: Record<string, unknown> }[]) =>
  new Map<string, ExistingItem>(rows.map((r) => [r.id, { ...r, status: "approved", version: 1 }]));
const plan = (parsed: Awaited<ReturnType<typeof parseBytes>>, existing = new Map<string, ExistingItem>()) =>
  planImport(parsed.rows, existing, { kind: parsed.kind, mapping: aircraftIdentifierMapping });

describe.skipIf(!existsSync(SNAPSHOT))("Identifier mapping: Josh's 12-17 snapshot", () => {
  it("keeps 923 rows (the 4-wrong rows 589 and 591 are kept), leaves out 373, 380, 453 and numbers a fresh module ai-a1..", async () => {
    const parsed = await parseBytes(readFileSync(SNAPSHOT));
    expect(parsed.kind).toBe("client_sheet");
    expect(parsed.issues.filter((i) => i.level !== "warning")).toEqual([]);
    expect(warnings(parsed.issues, "Left out:").map((i) => i.row)).toEqual([373, 380, 453]);
    expect(parsed.rows).toHaveLength(923);
    expect(parsed.rows.every((r) => r.data["wrong"] instanceof Array && (r.data["wrong"] as string[]).length >= 3)).toBe(true);
    const lens = new Set(parsed.rows.map((r) => (r.data["wrong"] as string[]).length));
    expect([...lens].sort()).toEqual([3, 4, 5]);
    expect(parsed.rows.find((r) => r.row === 589)?.data["wrong"]).toHaveLength(4);

    const first = plan(parsed);
    expect(first.issues.filter((i) => i.level !== "warning")).toEqual([]);
    expect(first.rows.map((r) => r.id)).toEqual(Array.from({ length: 923 }, (_, i) => `ai-a${i + 1}`));
    const again = plan(parsed, stored(first.rows));
    expect(again.counts).toEqual({ created: 0, updated: 0, unchanged: 923, retired: 0 });
  });

  it("keeps rows with a null engine count or blank category as null and \"\"", async () => {
    const { rows } = await parseBytes(readFileSync(SNAPSHOT));
    expect(rows.every((r) => r.data["engineCount"] === null || Number.isInteger(r.data["engineCount"]))).toBe(true);
    expect(rows.some((r) => r.data["category"] === "")).toBe(true);
    expect(rows.find((r) => r.row === 6)?.data).toMatchObject({ family: "Boeing 787", bodyType: "Widebody", engineCount: 2, category: "" });
  });
});

describe("Identifier mapping: header and shape", () => {
  it("is registered as module identifier, repeatedKeys, not keyIsId", () => {
    expect(contentMappingFor("identifier")).toBe(aircraftIdentifierMapping);
    expect(aircraftIdentifierMapping.module).toBe("identifier");
    expect(aircraftIdentifierMapping.repeatedKeys).toBe(true);
    expect(aircraftIdentifierMapping.keyIsId).toBeUndefined();
  });

  it("reads the 12-17 header on row 5 from column B; the id is the planner's, the row keeps its sheet row", async () => {
    const parsed = await parseBytes(await withHeader([q("a.jpg", "Captain", "Boeing 737", ["Airbus A320", "Airbus A321", "Boeing 757"], { category: "Jets", family: "Boeing 737", body: "Narrowbody", engines: 2 })]));
    expect(parsed.kind).toBe("client_sheet");
    expect(parsed.issues).toEqual([]);
    expect(parsed.rows).toEqual([
      {
        row: 6,
        id: undefined,
        naturalKey: "a.jpg\u0000captain",
        version: undefined,
        rank: "captain",
        data: { answer: "Boeing 737", wrong: ["Airbus A320", "Airbus A321", "Boeing 757"], sourceFile: "a.jpg", family: "Boeing 737", bodyType: "Narrowbody", engineCount: 2, category: "Jets" },
      },
    ]);
  });

  it("accepts the old header names (Level, Wrong Answer N, file) as aliases; legacy rows get family \"\", bodyType \"\", engineCount null", async () => {
    const bytes = await xlsx([
      [null],
      ["Level", "Correct Answer", "Wrong Answer 1", "Wrong Answer 2", "Wrong Answer 3", "file", "folder"],
      ["Trainee", "Boeing 737", "Airbus A320", "Airbus A321", "Boeing 757", "ai-a1.jpg", null],
    ]);
    const { rows, issues } = await parseBytes(bytes);
    expect(issues).toEqual([]);
    expect(rows[0]?.data).toEqual({ answer: "Boeing 737", wrong: ["Airbus A320", "Airbus A321", "Boeing 757"], sourceFile: "ai-a1.jpg", family: "", bodyType: "", engineCount: null, category: "" });
  });

  it("a sheet without the header row is a SpreadsheetError", async () => {
    await expect(parseBytes(await xlsx([["Rank", "Correct Answer"], ["Trainee", "x"]]))).rejects.toBeInstanceOf(SpreadsheetError);
  });

  it("rows with neither answer nor file are skipped (a Rank alone gets a placeholder warning, a blank row none)", async () => {
    const blank: TestCell[] = [null];
    const { rows, issues } = await parseBytes(await withHeader([[null, "Trainee"], blank, q("a.jpg")]));
    expect(rows).toHaveLength(1);
    expect(issues.map((i) => [i.row, i.level])).toEqual([[6, "warning"]]);
    expect(issues[0]?.message).toContain("Placeholder row");
  });

  it("the id pattern", () => {
    for (const ok of ["ai-a1", "ai-a31", "ai-a921"]) expect(IDENTIFIER_ID.test(ok), ok).toBe(true);
    for (const bad of ["ai-a0", "ai-a01", "ai-a11-2", "ai-a1.jpg", "mil-a1", "AI-A1", "ai-a1234567"]) expect(IDENTIFIER_ID.test(bad), bad).toBe(false);
    expect(aircraftIdentifierMapping.formatId(12)).toBe("ai-a12");
    expect(aircraftIdentifierMapping.idNumber("ai-a11")).toBe(11);
    expect(aircraftIdentifierMapping.idNumber("ai-a11-2")).toBeUndefined();
    expect(aircraftIdentifierMapping.idNumber("mil-a1")).toBeUndefined();
  });
});

describe("Identifier mapping: wrong answers, engine count, category", () => {
  it("keeps 3, 4 and 5 wrong answers in order and drops blanks between them", async () => {
    const { rows, issues } = await parseBytes(
      await withHeader([
        q("a.jpg", "Trainee", "A", ["b", "c", "d"]),
        q("b.jpg", "Trainee", "A", ["b", "c", "d", "e"]),
        q("c.jpg", "Trainee", "A", ["b", "c", "d", "e", "f"]),
        [null, "Trainee", "A", "b", null, "c", null, "d", null, "d.jpg"],
      ]),
    );
    expect(issues).toEqual([]);
    expect(rows.map((r) => r.data["wrong"])).toEqual([["b", "c", "d"], ["b", "c", "d", "e"], ["b", "c", "d", "e", "f"], ["b", "c", "d"]]);
  });

  it("engineCount reads a number, numeric text and blank; a non-number is a row error", async () => {
    const { rows, issues } = await parseBytes(
      await withHeader([
        q("a.jpg", "Trainee", "A", ["b", "c", "d"], { engines: 4 }),
        q("b.jpg", "Trainee", "A", ["b", "c", "d"], { engines: " 2 " }),
        q("c.jpg", "Trainee", "A", ["b", "c", "d"], { engines: null }),
        q("d.jpg", "Trainee", "A", ["b", "c", "d"], { engines: "twin" }),
        q("e.jpg", "Trainee", "A", ["b", "c", "d"], { engines: 2.5 }),
      ]),
    );
    expect(rows.map((r) => r.data["engineCount"])).toEqual([4, 2, null]);
    expect(issues.filter((i) => i.level === "error").map((i) => [i.row, i.message])).toEqual([
      [9, "Engine Count must be a whole number or blank."],
      [10, "Engine Count must be a whole number or blank."],
    ]);
  });

  it("a blank category is \"\"", async () => {
    const { rows } = await parseBytes(await withHeader([q("a.jpg"), q("b.jpg", "Trainee", "A", ["b", "c", "d"], { category: "Regional" })]));
    expect(rows.map((r) => r.data["category"])).toEqual(["", "Regional"]);
  });
});

describe("Identifier mapping: rows left out", () => {
  it.each([
    ["an empty correct answer", q("a.jpg", "Trainee", "", ["b", "c", "d"]), "an answer cell is empty"],
    ["two wrong answers only", q("a.jpg", "Trainee", "A", ["b", "c"]), "only 2 wrong answers"],
    ["the correct answer repeated, other case", q("a.jpg", "Trainee", "A", ["b", "a", "d"]), "is also listed as a wrong answer"],
    ["a wrong answer repeated, other case", q("a.jpg", "Trainee", "A", ["b", "c", "B", "d"]), "two wrong answers are the same"],
    ["no photo file", q("", "Trainee", "A", ["b", "c", "d"]), "no photo file"],
  ])("%s is left out with a warning and takes no id", async (_name, bad, reason) => {
    const parsed = await parseBytes(await withHeader([bad, q("a.jpg", "Captain")]));
    expect(parsed.rows.map((r) => [r.row, r.rank])).toEqual([[7, "captain"]]);
    const left = warnings(parsed.issues, "Left out:");
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ row: 6 });
    expect(left[0]?.message).toContain(reason);
    expect(parsed.issues.filter((i) => i.level === "error")).toEqual([]);
    expect(plan(parsed).rows.map((r) => r.id)).toEqual(["ai-a1"]); // the left-out row used no number
  });

  it("the Boing fix runs before the check: a label that becomes a duplicate is left out", async () => {
    const { rows, issues } = await parseBytes(await withHeader([q("a.jpg", "Trainee", "Boing 737", ["Airbus A320", "Boeing 737", "Boeing 757"])]));
    expect(rows).toEqual([]);
    expect(warnings(issues, "Left out:")).toHaveLength(1);
    expect(warnings(issues, "Corrected on import:")).toHaveLength(1);
  });

  it("a slash typed for the dot before jpg is fixed; Boing becomes Boeing as a whole word", async () => {
    const { rows, issues } = await parseBytes(await withHeader([q("a/jpg", "Trainee", "Boing 737", ["Boinger 1", "Airbus A320", "Boeing 757"])]));
    expect(rows[0]?.data).toMatchObject({ sourceFile: "a.jpg", answer: "Boeing 737", wrong: ["Boinger 1", "Airbus A320", "Boeing 757"] });
    expect(warnings(issues, "Corrected on import:")).toHaveLength(2);
  });

  it("labels differing only in inner spacing count as equal in the leave-out check, as in validatePayload (never a late error)", async () => {
    const { rows, issues } = await parseBytes(await withHeader([q("a.jpg", "Trainee", "A", ["b  c", "b c", "d"])]));
    expect(rows).toEqual([]);
    expect(warnings(issues, "Left out:")).toHaveLength(1);
  });

  it("the Rank is checked for a kept row: missing or unknown is an error", async () => {
    const { rows, issues } = await parseBytes(await withHeader([q("a.jpg", ""), q("b.jpg", "Admiral")]));
    expect(rows).toEqual([]);
    expect(issues.map((i) => i.message)).toEqual(["Rank is missing.", expect.stringContaining("Rank is not one of")]);
  });
});

describe("Identifier mapping: natural key and ids", () => {
  it("parse(row).naturalKey equals mapping.naturalKey(row.data, row.rank), folded on case, NFC and spacing", async () => {
    const parsed = await parseBytes(await withHeader([q(" A.JPG ", "Captain"), q("é.jpg", "Trainee"), q("e\u0301.jpg", "Trainee", "X", ["b", "c", "d"])]));
    for (const row of parsed.rows) expect(row.naturalKey).toBe(aircraftIdentifierMapping.naturalKey(row.data, row.rank));
    expect(parsed.rows.map((r) => r.naturalKey)).toEqual(["a.jpg\u0000captain", "é.jpg\u0000trainee", "é.jpg\u0000trainee"]);
  });

  it("the same photo at the same rank twice is allowed and pairs in sheet order; a second rank is another key", async () => {
    const parsed = await parseBytes(
      await withHeader([q("a.jpg", "Trainee", "X", ["b", "c", "d"]), q("a.jpg", "Trainee", "Y", ["b", "c", "d"]), q("a.jpg", "Captain", "Z", ["b", "c", "d"])]),
    );
    const first = plan(parsed);
    expect(first.issues).toEqual([]);
    expect(first.rows.map((r) => [r.id, r.action])).toEqual([["ai-a1", "create"], ["ai-a2", "create"], ["ai-a3", "create"]]);
    expect(plan(parsed, stored(first.rows)).counts).toEqual({ created: 0, updated: 0, unchanged: 3, retired: 0 });
  });

  it("a changed rank is a new key: the old id retires and a new one is created", async () => {
    const before = plan(await parseBytes(await withHeader([q("a.jpg", "Trainee")])));
    const after = plan(await parseBytes(await withHeader([q("a.jpg", "Captain")])), stored(before.rows));
    expect(after.rows.map((r) => [r.id, r.action])).toEqual([["ai-a2", "create"]]);
    expect(after.retirements.map((r) => r.id)).toEqual(["ai-a1"]);
  });
});

describe("Identifier mapping: payload and export", () => {
  it("validatePayload: strict keys, 3 to 5 wrong answers, distinct after trim, collapse and lower-case, legacy shape tolerated", () => {
    const check = (data: unknown) => aircraftIdentifierMapping.validatePayload(data);
    const full = { answer: " A ", wrong: ["b", "c", "d"], sourceFile: " x.jpg ", family: "F", bodyType: "B", engineCount: 2, category: "" };
    expect(check(full)).toEqual({ data: { ...full, answer: "A", sourceFile: "x.jpg" }, problems: [] });
    expect(check({ answer: "A", wrong: ["b", "c", "d", "e", "f"], sourceFile: "x" }).problems).toEqual([]);
    expect(check({ answer: "A", wrong: ["b", "c", "d"], sourceFile: "x" }).data).toMatchObject({ family: "", bodyType: "", engineCount: null, category: "" });
    expect(check({ answer: "A", wrong: ["b", "c", "d"], sourceFile: "x", photographer: "p" }).problems).toEqual(["Unknown field(s): photographer."]);
    expect(check({ answer: "A", wrong: ["a", "c", "d"], sourceFile: "x" }).problems).toEqual(["The correct and wrong answers must all be different."]);
    expect(check({ answer: "A", wrong: ["b", "c"], sourceFile: "x" }).problems).toContain("wrong must be 3 to 5 answers.");
    expect(check({ answer: "A", wrong: ["b", "c", "d", "e", "f", "g"], sourceFile: "x" }).problems).toContain("wrong must be 3 to 5 answers.");
    expect(check({ answer: "A", wrong: ["b", "c", "d"], sourceFile: "x", engineCount: "2" }).problems).toEqual(["Engine Count must be a whole number or blank."]);
    expect(check([]).problems).toHaveLength(1);
  });

  it("exports the fixed columns, tolerates an old stored shape, and the export re-imports as an admin export that is all unchanged", async () => {
    const items = [
      { id: "ai-a1", rank: "chief-pilot" as const, status: "approved" as const, version: 3, data: { answer: "A", wrong: ["b", "c", "d", "e", "f"], sourceFile: "x.jpg", family: "Fam", bodyType: "Wide", engineCount: 4, category: "Cat" } },
      { id: "ai-a2", rank: "trainee" as const, status: "approved" as const, version: 1, data: { answer: "A", wrong: ["b", "c", "d"], sourceFile: "y.jpg", family: "", bodyType: "", engineCount: null, category: "" } },
      { id: "ai-a3", rank: "captain" as const, status: "retired" as const, version: 2, data: { answer: "A", wrong: ["b", "c", "d", "e"], sourceFile: "z.jpg" } }, // legacy shape plus a 4th
    ];
    const out = aircraftIdentifierMapping.exportRows(items);
    expect(out[0]).toEqual([...IDENTIFIER_EXPORT_HEADER]);
    expect(out[1]).toEqual(["ai-a1", 3, "Chief Pilot", "A", "b", "c", "d", "e", "f", "x.jpg", "Fam", "Wide", 4, "Cat", "approved"]);
    expect(out[2]).toEqual(["ai-a2", 1, "Trainee", "A", "b", "c", "d", "", "", "y.jpg", "", "", "", "", "approved"]);
    expect(out[3]).toEqual(["ai-a3", 2, "Captain", "A", "b", "c", "d", "e", "", "z.jpg", "", "", "", "", "retired"]);

    const parsed = await parseBytes(await xlsx(out.slice(0, 3)));
    expect(parsed.kind).toBe("admin_export");
    expect(parsed.issues).toEqual([]);
    const existing = stored(items.slice(0, 2).map((i) => ({ id: i.id, rank: i.rank, data: i.data })));
    for (const [id, item] of existing) existing.set(id, { ...item, version: id === "ai-a1" ? 3 : 1 });
    const again = plan(parsed, existing);
    expect(again.issues).toEqual([]);
    expect(again.counts).toEqual({ created: 0, updated: 0, unchanged: 2, retired: 0 });
  });
});
