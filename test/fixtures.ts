import writeXlsxFile from "write-excel-file/node";
import { MILITARY_PINNED_IDS } from "../src/content/modules/military-pins.js";

export type TestCell = string | number | null;

/**
 * Built files are memoised by content: the writer stamps the zip with the current time, so the same rows built a
 * second apart would hash differently and turn an intended replay ("upload the same sheet again") into a new import.
 */
const built = new Map<string, Promise<Buffer>>();

/** A one-sheet xlsx from plain rows. null and "" are blank cells. Equal rows give byte-identical files. */
export async function xlsx(rows: TestCell[][]): Promise<Buffer> {
  const key = JSON.stringify(rows);
  let bytes = built.get(key);
  if (!bytes) {
    const sheet = rows.map((row) => row.map((value) => (value === null || value === "" ? null : { value })));
    bytes = writeXlsxFile(sheet).toBuffer();
    built.set(key, bytes);
  }
  return Buffer.from(await bytes); // a copy, so no test can change another's buffer
}

export const CLIENT_HEADER = ["Level", "Correct Answer", "Wrong Answer 1", "Wrong Answer 2", "Wrong Answer 3", "file", "Photographer"];

const LEVEL_CYCLE = ["Trainee", "First Officer", "Captain", "Check Airman", "Chief Pilot"];

/**
 * Test-only: row n of these sheets keeps the id mil-a<n> (the Military mapping reserves mil-a1..a33 and pins by file name), so the
 * fixture's `MA_test_<n>.jpg` names (and their extension-less stems) are registered as pins. Fixtures only; never in src/.
 */
/** The shipped table, copied before the fixture pins are added. */
export const REAL_MILITARY_PINS: Readonly<Record<string, string>> = { ...MILITARY_PINNED_IDS };
(MILITARY_PINNED_IDS as Record<string, string>)["ma_missing.jpg"] = "mil-a4"; // demo-seed: row 4 names a photo nobody has
(MILITARY_PINNED_IDS as Record<string, string>)["ma_held_7_c17.jpg"] = "mil-a7"; // demo-seed holds: row 7 names the held file
for (let n = 1; n <= 60; n++) {
  for (const name of [`ma_test_${n}.jpg`, `ma_test_${n}`]) (MILITARY_PINNED_IDS as Record<string, string>)[name] = `mil-a${n}`;
}

/** A client-shaped data row n (1-based): distinct answers, a .jpg file name, a photographer. */
export function clientRow(n: number): TestCell[] {
  return [
    LEVEL_CYCLE[(n - 1) % LEVEL_CYCLE.length] ?? "Trainee",
    `Aircraft ${n}`,
    `Wrong ${n}a`,
    `Wrong ${n}b`,
    `Wrong ${n}c`,
    `MA_test_${n}.jpg`,
    `Photographer ${n}`,
  ];
}

/**
 * The client's layout: two blank rows, the header on sheet row 3, `count` data rows, then two placeholder
 * rows that carry only a Level (as in "Military Airplane Identifier v1.xlsx").
 */
export async function clientSheet(count = 31, edit?: (rows: TestCell[][]) => void): Promise<Buffer> {
  const rows: TestCell[][] = [
    [null, null, null, null, null, null, null],
    [null, null, null, null, null, null, null],
    CLIENT_HEADER,
    ...Array.from({ length: count }, (_, i) => clientRow(i + 1)),
    ["Trainee", null, null, null, null, null, null],
    ["Captain", null, null, null, null, null, null],
  ];
  edit?.(rows);
  return xlsx(rows);
}
