import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { planImport } from "../src/content/import-plan.js";
import type { ExistingItem } from "../src/content/import-plan.js";
import { contentMappingFor } from "../src/content/content-modules.js";
import { SEED_COMMERCIAL_CARD_KEYS } from "../src/rules/aircraft-tags.js";
import { readFirstSheet } from "../src/content/xlsx.js";

// Josh's 2026-12-17 snapshot, read only through the repo's reader; each block skips when the file is absent.
const ROOT = "H:/Work/TheAviationArcade/docs/Airplane Games/2026-12-17";
const SHEETS = [
  { module: "identifier", kept: 923, file: `${ROOT}/Airplane Games Game Files - Airplane Identifier/Airplane Identifier - Master Questions.xlsx` },
  { module: "aircraft-identifier-military", kept: 194, file: `${ROOT}/Airplane Games Game Files - Military Airplane Identifier/Military Airplane Identifier - Master Questions.xlsx` },
  { module: "airport-spotter", kept: 352, file: `${ROOT}/Airplane Games Game Files - Airport Spotter/Airport Spotter - Master Questions.xlsx` },
  { module: "tail-identifier", kept: 401, file: `${ROOT}/Airplane Games Game Files - Tail Identifier/Tail Identifier - Master Questions.xlsx` },
  { module: "runway-identifier", kept: 500, file: `${ROOT}/Runway Identifier v1/Runway_Identifier_Satellite_Master.xlsx` },
] as const;

for (const { module, kept, file } of SHEETS) {
  describe.skipIf(!existsSync(file))(`the 12-17 snapshot: ${module}`, () => {
    const load = async () => {
      const mapping = contentMappingFor(module);
      if (!mapping) throw new Error(`no mapping for ${module}`);
      const rows = await readFirstSheet(readFileSync(file));
      return { mapping, rows, sheet: mapping.parse(rows) };
    };

    it(`keeps ${kept} rows, has no Id header (a client sheet is never read as an admin export) and plans a second run as all unchanged`, async () => {
      const { mapping, rows, sheet } = await load();
      for (const row of rows.slice(0, 10)) {
        expect(row.some((cell) => typeof cell === "string" && cell.trim().toLowerCase() === "id")).toBe(false);
      }
      expect(sheet.kind).toBe("client_sheet");
      expect(sheet.issues.filter((i) => i.level === "error")).toEqual([]);

      const first = planImport(sheet.rows, new Map(), { kind: sheet.kind, mapping });
      expect(first.issues.filter((i) => i.level === "error")).toEqual([]);
      expect(first.rows).toHaveLength(kept);
      expect(first.rows.every((r) => r.action === "create")).toBe(true);

      const stored = new Map<string, ExistingItem>(first.rows.map((r) => [r.id, { id: r.id, rank: r.rank, status: "approved", version: 1, data: r.data }]));
      const second = planImport(sheet.rows, stored, { kind: sheet.kind, mapping });
      expect(second.issues.filter((i) => i.level === "error")).toEqual([]);
      expect(second.rows.filter((r) => r.action !== "unchanged")).toEqual([]);
      expect(second.rows).toHaveLength(kept);
      expect(second.retirements).toEqual([]);
      expect(second.requiresConfirm).toBe(false);
    });
  });
}

describe.skipIf(!existsSync(SHEETS[0].file))("the 12-17 snapshot: Identifier families against the seeded Card keys (information only)", () => {
  it("prints the sheet's aircraft families next to SEED_COMMERCIAL_CARD_KEYS", async () => {
    const mapping = contentMappingFor("identifier");
    if (!mapping) throw new Error("no mapping");
    const sheet = mapping.parse(await readFirstSheet(readFileSync(SHEETS[0].file)));
    const families = [...new Set(sheet.rows.map((r) => String((r.data as { family?: unknown }).family ?? "")).filter((f) => f !== ""))].sort();
    // The seed keys are model names ("737"); the sheet's family carries the maker ("Boeing 737"): match on the family's tail.
    const seeded = (family: string) => [...SEED_COMMERCIAL_CARD_KEYS].some((key) => family === key || family.endsWith(` ${key}`));
    const report = families.map((f) => `${seeded(f) ? "seeded " : "MISSING"} ${f}`);
    console.info(`Identifier families: ${families.length} in the sheet, ${SEED_COMMERCIAL_CARD_KEYS.size} seeded Card keys\n${report.join("\n")}`);
    expect(families.length).toBeGreaterThan(0);
  });
});
