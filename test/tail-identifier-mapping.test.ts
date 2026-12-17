import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { planImport } from "../src/content/import-plan.js";
import type { ExistingItem } from "../src/content/import-plan.js";
import { TAIL_EXPORT_HEADER, tailIdentifierMapping } from "../src/content/modules/tail-identifier.js";
import { readFirstSheet } from "../src/content/xlsx.js";
import { xlsx } from "./fixtures.js";
import type { TestCell } from "./fixtures.js";

const REAL_FILE = new URL(
  "../../docs/Airplane Games/2026-12-17/Airplane Games Game Files - Tail Identifier/Tail Identifier - Master Questions.xlsx",
  import.meta.url,
);

const HEADER: TestCell[] = [null, "Rank", "Correct Answer", "Incorrect Answer 1", "Incorrect Answer 2", "Incorrect Answer 3", "File Name", "Image Status", "Original File Name", "Source", "Photographer", "Instagram Link", "Page URL"];

/** The client layout: three title rows, header on sheet row 5, data from column B. */
function row(n: number, over: Partial<Record<string, TestCell>> = {}): TestCell[] {
  const v = { rank: "Captain", answer: `Airline ${n}`, w1: `W${n}a`, w2: `W${n}b`, w3: `W${n}c`, file: `TI_${n}.jpg`, photographer: `Photographer ${n}`, ...over };
  return [null, v.rank, v.answer, v.w1, v.w2, v.w3, v.file, "Copied", null, "TI 1", v.photographer, null, null];
}
const sheet = (rows: TestCell[][]) => xlsx([[null], [null, "Tail Identifier"], [null, "Questions"], [null], HEADER, ...rows]);
const parseRows = async (rows: TestCell[][]) => tailIdentifierMapping.parse(await readFirstSheet(await sheet(rows)));

describe("Tail Identifier mapping", () => {
  it("reads the client layout (header on row 5, from column B) into the payload", async () => {
    const { kind, rows, issues } = await parseRows([row(1, { rank: "First Officer" }), row(2)]);
    expect(kind).toBe("client_sheet");
    expect(issues).toEqual([]);
    expect(rows[0]).toMatchObject({
      row: 6,
      id: undefined,
      naturalKey: "ti_1.jpg",
      rank: "first-officer",
      data: { answer: "Airline 1", wrong: ["W1a", "W1b", "W1c"], sourceFile: "TI_1.jpg", photographer: "Photographer 1" },
    });
    expect(rows.map((r) => r.row)).toEqual([6, 7]);
  });

  it("leaves out rows without a photo, with fewer than 3 wrong answers or a repeated answer, each with a warning", async () => {
    const { rows, issues } = await parseRows([
      row(1),
      row(2, { file: null }),
      row(3, { w3: null }),
      row(4, { w2: "w4a" }), // repeat of w1 ignoring case
      row(5, { w1: "Airline 5" }), // repeats the correct answer
      row(6, { w2: null, w3: null }),
      row(7),
    ]);
    expect(rows.map((r) => r.row)).toEqual([6, 12]);
    expect(issues.map((i) => [i.row, i.level])).toEqual([[7, "warning"], [8, "warning"], [9, "warning"], [10, "warning"], [11, "warning"]]);
    expect(issues[0]?.message).toMatch(/no photo file/);
    expect(issues[1]?.message).toMatch(/only 2 incorrect/);
    expect(issues[2]?.message).toMatch(/repeated/);
    expect(issues[4]?.message).toMatch(/only 1 incorrect/);
    // ids are numbered over kept rows only
    const planned = planImport(rows, new Map(), { kind: "client_sheet", mapping: tailIdentifierMapping });
    expect(planned.rows.map((r) => r.id)).toEqual(["ti-a1", "ti-a2"]);
  });

  it("a blank wrong answer in the middle is dropped, so the row has 2 and is left out", async () => {
    const { rows, issues } = await parseRows([row(1, { w1: "A", w2: null, w3: "C" })]);
    expect(rows).toHaveLength(0);
    expect(issues[0]?.message).toMatch(/only 2 incorrect/);
  });

  it("warns when the photographer is missing but keeps the row", async () => {
    const { rows, issues } = await parseRows([row(1, { photographer: null })]);
    expect(rows).toHaveLength(1);
    expect(issues).toEqual([{ row: 6, level: "warning", message: "Photographer is missing." }]);
  });

  it("an unknown rank is a row error", async () => {
    const { rows, issues } = await parseRows([row(1, { rank: "Admiral" })]);
    expect(rows).toHaveLength(0);
    expect(issues[0]).toMatchObject({ row: 6, level: "error" });
  });

  it("folds the natural key like matchPhoto, and parity holds: parse(row).naturalKey === mapping.naturalKey(data, rank)", async () => {
    const { rows } = await parseRows([row(1, { file: "  TI_Ünï.JPG " }), row(2)]);
    expect(rows[0]?.naturalKey).toBe("ti_ünï.jpg");
    for (const r of rows) expect(tailIdentifierMapping.naturalKey(r.data, r.rank)).toBe(r.naturalKey);
  });

  it("a repeated File Name is a planner row error", async () => {
    const { rows } = await parseRows([row(1), row(2, { file: "ti_1.JPG" })]);
    const planned = planImport(rows, new Map(), { kind: "client_sheet", mapping: tailIdentifierMapping });
    expect(planned.issues.some((i) => i.level !== "warning")).toBe(true);
  });

  it("rejects an old (Level / Wrong Answer) layout with a header error", async () => {
    await expect(readFirstSheet(await xlsx([["Level", "Correct Answer", "Wrong Answer 1", "Wrong Answer 2", "Wrong Answer 3", "file", "Photographer"]])).then((r) => tailIdentifierMapping.parse(r))).rejects.toThrow(/header row/);
  });

  it("export header and a round trip read back as an unchanged admin export", async () => {
    const { rows } = await parseRows([row(1), row(2, { rank: "Chief Pilot" })]);
    const first = planImport(rows, new Map(), { kind: "client_sheet", mapping: tailIdentifierMapping });
    const stored = new Map<string, ExistingItem>(first.rows.map((r) => [r.id, { id: r.id, rank: r.rank, status: "approved", version: 1, data: r.data }]));
    const out = tailIdentifierMapping.exportRows([...stored.values()]);
    expect(out[0]).toEqual([...TAIL_EXPORT_HEADER]);
    expect(out[2]).toEqual(["ti-a2", 1, "Chief Pilot", "Airline 2", "W2a", "W2b", "W2c", "TI_2.jpg", "Photographer 2", "approved"]);
    const back = tailIdentifierMapping.parse(await readFirstSheet(await xlsx(out as TestCell[][])));
    expect(back.kind).toBe("admin_export");
    const again = planImport(back.rows, stored, { kind: "admin_export", mapping: tailIdentifierMapping });
    expect(again.counts).toEqual({ created: 0, updated: 0, unchanged: 2, retired: 0 });
  });

  it("formatId and idNumber agree", () => {
    expect(tailIdentifierMapping.formatId(12)).toBe("ti-a12");
    expect(tailIdentifierMapping.idNumber("ti-a12")).toBe(12);
    expect(tailIdentifierMapping.idNumber("mil-a12")).toBeUndefined();
  });

  // Skipped (not failed) on a machine without ../docs, e.g. CI.
  it.skipIf(!existsSync(REAL_FILE))("the real 12-17 sheet keeps 401 rows as ti-a1..ti-a401 and re-imports unchanged", async () => {
    const { kind, rows, issues } = await tailIdentifierMapping.parse(await readFirstSheet(readFileSync(REAL_FILE)));
    expect(kind).toBe("client_sheet");
    expect(rows).toHaveLength(401);
    const planned = planImport(rows, new Map(), { kind, mapping: tailIdentifierMapping });
    expect(planned.issues.filter((i) => i.level !== "warning")).toEqual([]);
    expect(planned.rows.map((r) => r.id)).toEqual(Array.from({ length: 401 }, (_, i) => `ti-a${i + 1}`));
    expect(issues.filter((i) => /no photo file/.test(i.message))).toHaveLength(14);
    const stored = new Map<string, ExistingItem>(planned.rows.map((r) => [r.id, { id: r.id, rank: r.rank, status: "approved", version: 1, data: r.data }]));
    expect(planImport(rows, stored, { kind, mapping: tailIdentifierMapping }).counts).toEqual({ created: 0, updated: 0, unchanged: 401, retired: 0 });
    for (const r of rows) expect(tailIdentifierMapping.naturalKey(r.data, r.rank)).toBe(r.naturalKey);
  });
});
