import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { RELEASE_MODULES, isReleaseModule } from "../src/content/releases/release-modules.js";
import { releaseCoverage } from "../src/content/releases/release-rules.js";
import type { ReleaseItemRow } from "../src/content/releases/release-rules.js";
import { DEAL_POLICY, tripCoverage } from "../src/rules/dealer.js";
import { isDeliverableDealRule } from "../src/trips/release-deck.js";
import { rowToDealItem } from "../src/content/deal-items.js";
import { RANKS } from "../src/rules/ranks.js";

// docs/plans/server-dealt-identifier.md S1 (G1, G2): the module table holds Military only and Military behaves exactly as before.
const MIL = "aircraft-identifier-military";

describe("RELEASE_MODULES (S1 pins)", () => {
  it("holds Military only, with the same deal rule it always had", () => {
    expect(Object.keys(RELEASE_MODULES)).toEqual([MIL]);
    expect(RELEASE_MODULES[MIL].dealRule).toBe("capped-distinct-answer");
    expect(DEAL_POLICY[MIL]).toBe("capped-distinct-answer");
    expect(isDeliverableDealRule(RELEASE_MODULES[MIL].dealRule)).toBe(true);
  });

  it("isReleaseModule accepts Military and nothing else (including inherited object keys)", () => {
    expect(isReleaseModule(MIL)).toBe(true);
    for (const other of ["identifier", "airport-spotter", "", "toString", "__proto__", "constructor"]) expect(isReleaseModule(other), other).toBe(false);
  });

  it("Military coverage is still the dealer's own coverage of the dealable rows", () => {
    const rows: ReleaseItemRow[] = Array.from({ length: 12 }, (_, i) => ({
      id: `mil-a${i + 1}`,
      rank: RANKS[i % 5] as string,
      status: "approved",
      version: 1,
      data: { answer: `Aircraft ${i + 1}`, wrong: [`W${i}a`, `W${i}b`, `W${i}c`], sourceFile: `f${i + 1}.jpg`, photographer: "P" },
      cardKey: null,
      prepStage: "approved",
      prepVersion: 1,
      mediaId: i + 1,
    }));
    const pool = rows.flatMap((r) => rowToDealItem(r) ?? []);
    expect(pool).toHaveLength(12);
    expect(releaseCoverage(MIL, rows).perRank).toEqual(tripCoverage(MIL, pool));
  });
});

describe("RELEASE_MODULE (the old constant) is gone (source scan)", () => {
  const SRC = join(import.meta.dirname, "..", "src");
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry);
      return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
    });
  const OLD = /\bRELEASE_MODULE\b/; // the word boundary keeps RELEASE_MODULES (the table) out

  it("the pattern matches the old constant and not the table", () => {
    expect(OLD.test("import { RELEASE_MODULE } from")).toBe(true);
    expect(OLD.test("RELEASE_MODULES[module]")).toBe(false);
  });

  it("appears nowhere in src/** (the table is RELEASE_MODULES)", () => {
    const offenders = files(SRC)
      .filter((f) => OLD.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f).split(sep).join("/"));
    expect(offenders).toEqual([]);
  });
});
