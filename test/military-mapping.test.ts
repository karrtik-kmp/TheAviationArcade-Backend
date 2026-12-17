import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { planImport } from "../src/content/import-plan.js";
import type { ExistingItem } from "../src/content/import-plan.js";
import { MILITARY_EXPORT_HEADER, militaryMapping } from "../src/content/modules/military.js";
import { pinnedMilitaryId } from "../src/content/modules/military-pins.js";
import { readFirstSheet } from "../src/content/xlsx.js";
import { CLIENT_HEADER, REAL_MILITARY_PINS, clientRow, clientSheet, xlsx } from "./fixtures.js";
import type { TestCell } from "./fixtures.js";

const CLIENT_FILE = new URL("../../docs/Military Airplane Identifier v1.xlsx", import.meta.url);

async function parseBytes(bytes: Buffer) {
  return militaryMapping.parse(await readFirstSheet(bytes));
}

const withHeader = (rows: TestCell[][]) => xlsx([CLIENT_HEADER, ...rows]);

describe("Military mapping: the client's sheet", () => {
  // Skipped (not failed) on a machine without ../docs, e.g. CI.
  it.skipIf(!existsSync(CLIENT_FILE))("parses the real client file: 31 items, rows 35-36 skipped", async () => {
    const { kind, rows, issues } = await parseBytes(readFileSync(CLIENT_FILE));
    expect(kind).toBe("client_sheet"); // no Id column
    expect(rows).toHaveLength(31);
    expect(rows.every((r) => r.id === undefined)).toBe(true); // ids are the planner's job
    expect(rows.map((r) => r.row)).toEqual(Array.from({ length: 31 }, (_, i) => i + 4));
    // Into an empty module the pinned names keep their 11-24 ids (the 10-26 B-1B row carries the file the 11-24 C-17 uses, so it
    // takes mil-a5); every other row takes the next free number.
    const first = planImport(rows, new Map(), { kind, mapping: militaryMapping });
    expect(first.issues).toEqual([]); // the real sheet has 31 unique, non-blank file names (rule of 2026-10-28)
    expect(new Set(first.rows.map((r) => r.id)).size).toBe(31);
    expect(first.rows.find((r) => r.id === "mil-a5")?.data).toMatchObject({ answer: "Rockwell B-1B Lancer", sourceFile: "MA_B1b_102326_1.jpg" });
    // The two Level-only rows (35, 36) are skipped with a warning and do not consume an id.
    expect(issues.filter((i) => i.message.startsWith("Placeholder")).map((i) => i.row)).toEqual([35, 36]);
    // Re-importing what that import stored is all unchanged: no updates, no retirements.
    const stored = new Map<string, ExistingItem>(
      first.rows.map((r) => [r.id, { id: r.id, rank: r.rank, status: "approved", version: 1, data: r.data }]),
    );
    const again = planImport(rows, stored, { kind, mapping: militaryMapping });
    expect(again.counts).toEqual({ created: 0, updated: 0, unchanged: 31, retired: 0 });
    expect(again.requiresConfirm).toBe(false);
    // Nothing blocks the import.
    expect(issues.filter((i) => i.level !== "warning")).toEqual([]);
    // Photographers are trimmed; the typos are kept as written and reported.
    expect(rows.every((r) => r.data.photographer === String(r.data.photographer).trim())).toBe(true);
    expect(rows[30]?.data).toMatchObject({ sourceFile: "MA_Hawker_102426_1.jpog" });
    expect(rows[2]?.data).toMatchObject({ sourceFile: "MA_f22_10_23_26_1" });
    const warned = issues.filter((i) => i.message.includes("no .jpg/.jpeg/.png extension")).map((i) => i.row);
    expect(warned).toContain(6); // mil-a3, the f22 file
    expect(warned).toContain(34); // mil-a31, the .jpog Hawker
    expect(issues.filter((i) => i.message === "Photographer is missing.").length).toBeGreaterThan(0);
    // Ranks: first rows are Trainee, First Officer, Trainee, Captain.
    expect(rows.slice(0, 4).map((r) => r.rank)).toEqual(["trainee", "first-officer", "trainee", "captain"]);
    expect(rows[9]?.rank).toBe("check-airman"); // sheet row 13, Beriev A-50
    expect(rows[6]?.rank).toBe("chief-pilot"); // sheet row 10, Rockwell B-1B
  });

  it("builds ids, ranks and payload from a client-shaped file", async () => {
    const { kind, rows, issues } = await parseBytes(await clientSheet(31));
    expect(kind).toBe("client_sheet");
    expect(rows).toHaveLength(31);
    expect(rows[0]).toMatchObject({
      row: 4,
      id: undefined,
      naturalKey: clientRow(1)[5],
      version: undefined,
      rank: "trainee",
      data: { answer: "Aircraft 1", wrong: ["Wrong 1a", "Wrong 1b", "Wrong 1c"], sourceFile: clientRow(1)[5], photographer: "Photographer 1" },
    });
    expect(rows.slice(0, 5).map((r) => r.rank)).toEqual(["trainee", "first-officer", "captain", "check-airman", "chief-pilot"]);
    expect(issues.filter((i) => i.message.startsWith("Placeholder")).map((i) => i.row)).toEqual([35, 36]);
  });

  it("Level-only placeholder rows are skipped with a warning and use up no number", async () => {
    const bytes = await withHeader([clientRow(1), ["Trainee", null, null, null, null, null, null], clientRow(2)]);
    const { kind, rows, issues } = await parseBytes(bytes);
    const planned = planImport(rows, new Map(), { kind, mapping: militaryMapping });
    expect(planned.rows.map((r) => r.id)).toEqual(["mil-a1", "mil-a2"]); // no pinned row: the sequence starts at 1
    expect(issues).toEqual([{ row: 3, level: "warning", message: "Placeholder row (no answers) skipped." }]);
  });

  it("a client-sheet row with content but a blank file is Left out: a warning, no error, not in rows", async () => {
    const blank = [...clientRow(2)];
    blank[5] = null;
    const { rows, issues } = await parseBytes(await withHeader([clientRow(1), blank, clientRow(3)]));
    expect(rows.map((r) => r.row)).toEqual([2, 4]);
    // (row 4 also warns about its extension-less pinned file name)
    expect(issues.filter((i) => i.message.startsWith("Left out"))).toEqual([
      { row: 3, level: "warning", message: "Left out: no photo file. Row 3 (`Aircraft 2`). Answers: Aircraft 2 / Wrong 2a / Wrong 2b / Wrong 2c" },
    ]);
  });

  it("a left-out row is checked before the rank: an unknown Level on it is not an error", async () => {
    const { issues } = await parseBytes(await withHeader([["Admiral", "A", "B", "C", "D", null, "P"]]));
    expect(issues.map((i) => i.level)).toEqual(["warning"]);
  });

  it("an admin export (Id column) with a blank file is still an error, not left out", async () => {
    const blank = [...clientRow(2)];
    blank[5] = null;
    const { kind, rows, issues } = await parseBytes(await xlsx([["Id", "Version", ...CLIENT_HEADER], ["mil-a1", null, ...blank]]));
    expect(kind).toBe("admin_export");
    const planned = planImport(rows, new Map(), { kind, mapping: militaryMapping });
    expect(issues.filter((i) => i.level === "warning").map((i) => i.message)).toEqual(["File name is empty."]);
    expect(planned.issues).toEqual([expect.objectContaining({ level: "error", message: expect.stringContaining("File name is empty") })]);
  });

  const SHEET_11_24 = new URL("../../docs/Airplane Games/Airplane Games/Military Airplane Identifier v1.xlsx", import.meta.url);
  it.skipIf(!existsSync(SHEET_11_24))("the real 11-24 sheet: 32 rows, each pinned to its Unity number (row - 3); the B-1B row 10 is left out and mil-a7 stays unused", async () => {
    const { kind, rows, issues } = await parseBytes(readFileSync(SHEET_11_24));
    expect(issues.filter((i) => i.message.startsWith("Left out")).map((i) => i.row)).toEqual([10]);
    expect(rows).toHaveLength(32);
    expect(rows.every((r) => r.pinnedId === `mil-a${r.row - 3}`)).toBe(true);
    expect(issues.filter((i) => i.level === "error")).toEqual([]);
    const planned = planImport(rows, new Map(), { kind, mapping: militaryMapping });
    expect(planned.issues).toEqual([]);
    expect(planned.rows.map((r) => r.id)).toEqual(rows.map((r) => `mil-a${r.row - 3}`));
    expect(planned.rows.map((r) => r.id)).not.toContain("mil-a7");
  });

  it("the pinned table: 32 ids, mil-a7 absent", () => {
    const ids = Object.values(REAL_MILITARY_PINS);
    expect(ids).toHaveLength(32);
    expect(new Set(ids).size).toBe(32);
    expect(ids).not.toContain("mil-a7");
    expect(pinnedMilitaryId("  MA_B1B_102326_1.JPG ")).toBe("mil-a5"); // folded like matchPhoto
    expect(pinnedMilitaryId("MA_new.jpg")).toBeUndefined();
  });

  it("a client-sheet row with an error is reported by sheet row (no id: ids are assigned only when the whole file is valid)", async () => {
    const bad = [...clientRow(2)];
    bad[0] = "Admiral";
    const { rows, issues } = await parseBytes(await withHeader([clientRow(1), bad, clientRow(3)]));
    expect(rows.map((r) => r.row)).toEqual([2, 4]);
    expect(issues.find((i) => i.level === "error")).toEqual(expect.objectContaining({ row: 3 }));
    expect(issues.find((i) => i.level === "error")).not.toHaveProperty("id");
  });

  it("finds the header within the first 10 rows, whatever the column order and case", async () => {
    const bytes = await xlsx([
      ["Military sheet"],
      ["PHOTOGRAPHER", "file", "wrong answer 3", " Wrong Answer 2 ", "Wrong Answer 1", "Correct Answer", "level"],
      ["P. Pilot", "x.png", "C", "B", "A", "Right", "Check  Airman"],
    ]);
    const { rows, issues } = await parseBytes(bytes);
    expect(issues).toEqual([]);
    expect(rows[0]).toMatchObject({
      id: undefined,
      rank: "check-airman",
      data: { answer: "Right", wrong: ["A", "B", "C"], sourceFile: "x.png", photographer: "P. Pilot" },
    });
  });

  it("rejects a file with no header row", async () => {
    await expect(parseBytes(await xlsx([["Level", "Answer"], ["Trainee", "x"]]))).rejects.toThrow("header row");
  });

  it("reports an unknown Level as an error; a repeated or missing wrong answer leaves the client-sheet row out with a warning", async () => {
    const { rows, issues } = await parseBytes(
      await withHeader([
        ["Admiral", "A", "B", "C", "D", "a.jpg", "P"],
        ["Trainee", "A", "B", "c", "C", "a.jpg", "P"],
        ["Trainee", "A", null, "C", "D", "a.jpg", "P"],
        ["Trainee", "A", "B", "C", "D", "a.jpg", "P"],
      ]),
    );
    expect(rows.map((r) => r.row)).toEqual([5]);
    const errors = issues.filter((i) => i.level === "error");
    expect(errors.map((e) => e.row)).toEqual([2]);
    expect(errors[0]?.message).toContain("Rank");
    expect(issues.filter((i) => i.level === "warning").map((i) => [i.row, i.message.slice(0, 38)])).toEqual([
      [3, "Left out: an answer is repeated in the"],
      [4, "Left out: only 2 incorrect answer(s). "],
    ]);
  });

  it("stores values as written except surrounding whitespace; a missing Photographer is a warning", async () => {
    const { rows, issues } = await parseBytes(
      await withHeader([["Trainee", "  Keep  inner  spaces ", "B", "C", "D", " MA_x.jpog ", "\n Name With Newline"], ["Trainee", "A2", "B2", "C2", "D2", "b.JPG", null]]),
    );
    expect(rows[0]?.data).toEqual({ answer: "Keep  inner  spaces", wrong: ["B", "C", "D"], sourceFile: "MA_x.jpog", photographer: "Name With Newline" });
    expect(rows[1]?.data).toMatchObject({ photographer: "" });
    expect(issues.map((i) => [i.row, i.level, i.message])).toEqual([
      [2, "warning", "File name has no .jpg/.jpeg/.png extension."],
      [3, "warning", "Photographer is missing."],
    ]);
  });

  it("ASSUMPTION: when an Id column is present every data row needs a valid Id; Version is optional per row", async () => {
    const header = ["Id", "Version", ...CLIENT_HEADER];
    const bytes = await xlsx([
      header,
      ["mil-a7", 3, ...clientRow(7)],
      ["mil-a8", null, ...clientRow(8)],
      [null, null, ...clientRow(9)],
      ["plane-1", null, ...clientRow(10)],
      ["mil-a11", "x", ...clientRow(11)],
    ]);
    const { kind, rows, issues } = await parseBytes(bytes);
    expect(kind).toBe("admin_export");
    expect(rows.map((r) => [r.id, r.version])).toEqual([["mil-a7", 3], ["mil-a8", undefined]]);
    expect(issues.filter((i) => i.level === "error").map((i) => i.row)).toEqual([4, 5, 6]);
  });
});

describe("Military mapping: export", () => {
  it("writes the header, ids, versions, five Incorrect Answer columns and the Status", () => {
    const out = militaryMapping.exportRows([
      { id: "mil-a1", rank: "check-airman", status: "retired", version: 2, data: { answer: "A", wrong: ["B", "C", "D"], sourceFile: "a.jpg", photographer: "P" } },
      { id: "mil-a2", rank: "trainee", status: "approved", version: 1, data: { answer: "A2", wrong: ["B", "C", "D", "E", "F"], sourceFile: "b.jpg", photographer: "P" } },
    ]);
    expect(out[0]).toEqual([...MILITARY_EXPORT_HEADER]);
    expect(out[0]).toEqual(["Id", "Version", "Rank", "Correct Answer", "Incorrect Answer 1", "Incorrect Answer 2", "Incorrect Answer 3", "Incorrect Answer 4", "Incorrect Answer 5", "File Name", "Photographer", "Status"]);
    expect(out[1]).toEqual(["mil-a1", 2, "Check Airman", "A", "B", "C", "D", "", "", "a.jpg", "P", "retired"]);
    expect(out[2]).toEqual(["mil-a2", 1, "Trainee", "A2", "B", "C", "D", "E", "F", "b.jpg", "P", "approved"]);
  });

  it("export -> re-import: 3, 4 and 5 wrong answers all come back unchanged, and the old export shape still parses", async () => {
    const items = [3, 4, 5].map((n, i) => ({
      id: `mil-a${i + 1}`,
      rank: "captain" as const,
      status: "approved" as const,
      version: 1,
      data: { answer: `A${n}`, wrong: Array.from({ length: n }, (_, k) => `W${n}${k}`), sourceFile: `f${n}.jpg`, photographer: "P" },
    }));
    const { kind, rows } = await parseBytes(await xlsx(militaryMapping.exportRows(items)));
    expect(kind).toBe("admin_export");
    const stored = new Map<string, ExistingItem>(items.map((r) => [r.id, r]));
    const again = planImport(rows, stored, { kind, mapping: militaryMapping });
    expect(again.counts).toEqual({ created: 0, updated: 0, unchanged: 3, retired: 0 });
    // An export from before 12-17 (Level, Wrong Answer 1-3, file) still imports.
    const old = await parseBytes(await xlsx([["Id", "Version", ...CLIENT_HEADER, "Status"], ["mil-a1", 1, ...clientRow(1), "approved"]]));
    expect(old.rows[0]?.data).toMatchObject({ wrong: ["Wrong 1a", "Wrong 1b", "Wrong 1c"] });
  });
});

describe("Military mapping: the 12-17 layout", () => {
  const HEADER = [null, "Rank", "Correct Answer", "Incorrect Answer 1", "Incorrect Answer 2", "Incorrect Answer 3", "Incorrect Answer 4", "Incorrect Answer 5", "File Name", "Image Status", "Original File Name", "Source", "Photographer"];
  const sheet = (...rows: TestCell[][]) => xlsx([[], [null, "Military Airplane Identifier"], [null, "Questions"], [], HEADER, ...rows]);
  const row = (rank: string, answer: string, wrong: (string | null)[], file: string | null, original: string | null = null, photographer: string | null = "P"): TestCell[] => [
    null, rank, answer, ...[0, 1, 2, 3, 4].map((i) => wrong[i] ?? null), file, "Copied", original, "MAI 1", photographer,
  ];

  it("reads header row 5 from column B: 3 to 5 wrong answers, blanks dropped, pinned by Original File Name", async () => {
    const { kind, rows, issues } = await parseBytes(
      await sheet(
        row("Captain", "A", ["B", "C", "D"], "MAI_NEW_001.jpg", "MA_Typhoon_102326_1.jpg"),
        row("Trainee", "A2", ["B", null, "D", "E", "F"], "MAI_NEW_002.jpg", "unknown.jpg"),
        row("Trainee", "A3", ["B", "C", "D"], "MA_f22_10_23_26_1", null), // the old name in File Name pins too
      ),
    );
    expect(kind).toBe("client_sheet");
    expect(issues).toEqual([{ row: 8, level: "warning", message: "File name has no .jpg/.jpeg/.png extension." }]);
    expect(rows.map((r) => [r.row, r.pinnedId])).toEqual([[6, "mil-a4"], [7, undefined], [8, "mil-a3"]]);
    expect(rows[1]?.data).toMatchObject({ wrong: ["B", "D", "E", "F"], sourceFile: "MAI_NEW_002.jpg" });
    expect(rows[0]?.naturalKey).toBe("MAI_NEW_001.jpg");
  });

  it("leaves out, with a warning, a row with fewer than 3 wrong answers, a repeat, or no photo; a missing photographer only warns", async () => {
    const { rows, issues } = await parseBytes(
      await sheet(
        row("Trainee", "A", ["B", "C"], "a.jpg"),
        row("Trainee", "A", ["B", "b", "D"], "b.jpg"),
        row("Trainee", "A", ["B", "A", "D"], "b2.jpg"),
        row("Trainee", "A", ["B", "C", "D"], null),
        row("Trainee", "A", ["B", "C", "D"], "c.jpg", null, null),
      ),
    );
    expect(rows.map((r) => r.row)).toEqual([10]);
    expect(issues.filter((i) => i.level === "warning").map((i) => [i.row, i.message.slice(0, 29)])).toEqual([
      [6, "Left out: only 2 incorrect an"],
      [7, "Left out: an answer is repeat"],
      [8, "Left out: an answer is repeat"],
      [9, "Left out: no photo file. Row "],
      [10, "Photographer is missing."],
      [5, "No row's Original File Name i"],
    ]);
    expect(issues.filter((i) => i.level === "error")).toEqual([]);
  });

  it("warns when the 12-17 sheet has no Original File Name column: no row can keep its pinned id", async () => {
    const noOriginal = (r: TestCell[]) => r.filter((_, i) => i !== 10);
    const { rows, issues } = await parseBytes(
      await xlsx([[], [null, "Military"], [null, "Questions"], [], noOriginal(HEADER), noOriginal(row("Trainee", "A", ["B", "C", "D"], "a.jpg"))]),
    );
    expect(rows).toHaveLength(1);
    expect(issues.map((i) => [i.row, i.level, i.message.slice(0, 40)])).toEqual([[5, "warning", 'No "Original File Name" column: no row c']]);
  });

  it("validatePayload takes 3 to 5 wrong answers and nothing else", () => {
    const data = (wrong: string[]) => ({ answer: "A", wrong, sourceFile: "a.jpg", photographer: "P" });
    for (const n of [3, 4, 5]) expect(militaryMapping.validatePayload(data(Array.from({ length: n }, (_, i) => `W${i}`))).problems, String(n)).toEqual([]);
    for (const n of [2, 6]) expect(militaryMapping.validatePayload(data(Array.from({ length: n }, (_, i) => `W${i}`))).problems, String(n)).not.toEqual([]);
    expect(militaryMapping.validatePayload(data(["W", "w ", "X"])).problems).toEqual(["The correct and wrong answers must all be different."]);
  });

  it("the parsed natural key equals the mapping's key for the stored payload", async () => {
    const { rows } = await parseBytes(await sheet(row("Captain", "A", ["B", "C", "D"], " MAI_NEW_001.jpg ")));
    expect(militaryMapping.naturalKey(rows[0]?.data, rows[0]?.rank ?? "trainee")).toBe(rows[0]?.naturalKey);
  });
});

describe("Military mapping: natural key and ids", () => {
  it("the natural key is the trimmed file name, and ids are mil-a<N>", () => {
    expect(militaryMapping.naturalKey({ sourceFile: " MA_x.jpg " }, "trainee")).toBe("MA_x.jpg");
    expect(militaryMapping.naturalKey(null, "trainee")).toBe("");
    expect(militaryMapping.formatId(12)).toBe("mil-a12");
    expect(militaryMapping.idNumber("mil-a12")).toBe(12);
    expect(militaryMapping.idNumber("plane-1")).toBeUndefined();
  });

  it("formatId refuses numbers an id cannot express", () => {
    expect(militaryMapping.formatId(999999)).toBe("mil-a999999");
    for (const n of [0, -1, 1_000_000, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
      expect(militaryMapping.formatId(n), String(n)).toBeUndefined();
    }
  });

  it("file names are matched in Unicode NFC form", async () => {
    const decomposed = "Café.jpg";
    const { rows } = await parseBytes(await xlsx([CLIENT_HEADER, [...clientRow(1).slice(0, 5), decomposed, "P"]]));
    expect(rows[0]?.naturalKey).toBe("Café.jpg");
    expect(militaryMapping.naturalKey({ sourceFile: decomposed }, "trainee")).toBe("Café.jpg");
  });

  it("answers that differ only by inner whitespace or case are duplicates", async () => {
    const row = ["Trainee", "F-16  Falcon", "f-16 falcon", "B", "C", "x.jpg", "P"];
    expect((await parseBytes(await xlsx([CLIENT_HEADER, row]))).issues[0]?.message).toContain("repeated");
    const exported = await parseBytes(await xlsx([["Id", ...CLIENT_HEADER], ["mil-a1", ...row]]));
    expect(exported.issues.find((i) => i.level === "error")?.message).toContain("different");
  });

  it("ignores a Status column on import (informational in the export)", async () => {
    const bytes = await xlsx([
      ["Id", "Version", ...CLIENT_HEADER, "Status"],
      ["mil-a1", 1, ...clientRow(1), "retired"],
    ]);
    const { rows, issues } = await parseBytes(bytes);
    expect(issues).toEqual([]);
    expect(rows[0]).toMatchObject({ id: "mil-a1", version: 1 });
    expect(rows[0]?.data).not.toHaveProperty("status");
  });
});

// ---- Josh's 12-17 snapshot: the real sheet through the pinned ids (client file, read only through the repo xlsx reader) ----

const SHEET_12_17 = new URL(
  "../../docs/Airplane Games/2026-12-17/Airplane Games Game Files - Military Airplane Identifier/Military Airplane Identifier - Master Questions.xlsx",
  import.meta.url,
);
const SHEET_11_24_REAL = new URL("../../docs/Airplane Games/Airplane Games/Military Airplane Identifier v1.xlsx", import.meta.url);

describe.skipIf(!existsSync(SHEET_12_17))("Military mapping: the real 12-17 sheet and the pinned ids", () => {
  const opts = { kind: "client_sheet" as const, mapping: militaryMapping };
  const stored = (items: { id: string; rank: ExistingItem["rank"]; data: Record<string, unknown> }[]) =>
    new Map<string, ExistingItem>(items.map((r) => [r.id, { id: r.id, rank: r.rank, status: "approved", version: 1, data: r.data }]));
  const answerOf = (data: unknown) => (data as { answer: string }).answer;

  it("into an empty module: 194 kept rows, the 32 pinned ids by pin, mil-a34+ in sheet order for the rest, and a re-run is all unchanged", async () => {
    const { rows, issues } = await parseBytes(readFileSync(SHEET_12_17));
    expect(issues.filter((i) => i.level === "error")).toEqual([]);
    expect(rows).toHaveLength(194);
    const first = planImport(rows, new Map(), opts);
    expect(first.issues.filter((i) => i.level === "error")).toEqual([]);
    const pinned = rows.filter((r) => r.pinnedId !== undefined);
    expect(pinned).toHaveLength(32);
    expect(new Set(pinned.map((r) => r.pinnedId))).toEqual(new Set(Object.values(REAL_MILITARY_PINS)));
    const idByRow = new Map(first.rows.map((r) => [r.row, r.id]));
    for (const r of pinned) expect(idByRow.get(r.row), `row ${r.row}`).toBe(r.pinnedId);
    const fresh = rows.filter((r) => r.pinnedId === undefined).map((r) => idByRow.get(r.row));
    expect(fresh).toEqual(Array.from({ length: 162 }, (_, i) => `mil-a${i + 34}`));
    expect(first.rows.map((r) => r.id)).not.toContain("mil-a7");
    // mil-a5 is the C-17 (its 11-24 file name, MA_B1b_102326_1.jpg, is the row's Original File Name).
    expect(first.rows.find((r) => r.id === "mil-a5")?.data).toMatchObject({ answer: "Boeing C-17 Globemaster III" });

    const again = planImport(rows, stored(first.rows.map((r) => ({ id: r.id, rank: r.rank, data: r.data }))), opts);
    expect(again.counts).toEqual({ created: 0, updated: 0, unchanged: 194, retired: 0 });
    expect(again.requiresConfirm).toBe(false);
  });

  it.skipIf(!existsSync(SHEET_11_24_REAL))("from the 11-24 content (32 items) the 12-17 import updates each in place: no retirement, no answer moves to another id", async () => {
    const old = await parseBytes(readFileSync(SHEET_11_24_REAL));
    const start = stored(old.rows.map((r) => ({ id: `mil-a${r.row - 3}`, rank: r.rank, data: r.data })));
    const next = await parseBytes(readFileSync(SHEET_12_17));
    const planned = planImport(next.rows, start, opts);
    expect(planned.issues.filter((i) => i.level === "error")).toEqual([]);
    expect(planned.retirements).toEqual([]);
    expect(planned.counts).toMatchObject({ created: 162, retired: 0 });
    for (const [id, item] of start) {
      const row = planned.rows.find((r) => r.id === id);
      expect(row, id).toMatchObject({ action: expect.stringMatching(/update|unchanged/) });
      expect(answerOf(row?.data), id).toBe(answerOf(item.data));
    }
    expect(planned.rows.find((r) => r.id === "mil-a5")?.data).toMatchObject({ answer: "Boeing C-17 Globemaster III" });
  });

  it.skipIf(!existsSync(SHEET_11_24_REAL) || !existsSync(CLIENT_FILE))(
    "from the 10-26 content on dev (mil-a1..a31): mil-a5 = C-17, mil-a32 and a33 created by pin, exactly one retirement (mil-a7), no answer moves",
    async () => {
      const old = await parseBytes(readFileSync(CLIENT_FILE));
      const start = stored(old.rows.map((r) => ({ id: `mil-a${r.row - 3}`, rank: r.rank, data: r.data })));
      expect(start.size).toBe(31);
      const next = await parseBytes(readFileSync(SHEET_12_17));
      const planned = planImport(next.rows, start, opts);
      expect(planned.issues.filter((i) => i.level === "error")).toEqual([]);
      expect(planned.retirements.map((r) => r.id)).toEqual(["mil-a7"]);
      expect(planned.requiresConfirm).toBe(true);
      const created = planned.rows.filter((r) => r.action === "create").map((r) => r.id);
      expect(created).toContain("mil-a32");
      expect(created).toContain("mil-a33");
      expect(created).toHaveLength(164); // 162 new rows + mil-a32 and mil-a33
      for (const [id, item] of start) {
        if (id === "mil-a7") continue;
        expect(answerOf(planned.rows.find((r) => r.id === id)?.data), id).toBe(answerOf(item.data));
      }
      expect(planned.rows.find((r) => r.id === "mil-a5")).toMatchObject({ action: "update", data: { answer: "Boeing C-17 Globemaster III" } });
    },
  );
});
