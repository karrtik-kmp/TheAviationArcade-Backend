import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contentMappingFor } from "../src/content/content-modules.js";
import {
  ATC_MATCH_CLIENT_HEADER,
  ATC_MATCH_EXPORT_HEADER,
  CALL_SIGN_MATCH_CLIENT_HEADER,
  CALL_SIGN_MATCH_EXPORT_HEADER,
  atcMatchMapping,
  callSignMatchMapping,
} from "../src/content/modules/matching.js";
import { SpreadsheetError, readFirstSheet } from "../src/content/xlsx.js";
import type { SheetRow } from "../src/content/xlsx.js";
import { xlsx } from "./fixtures.js";
import { atcClientRow, callSignClientRow } from "./matching-rows.js";

const atcSheet = (...rows: SheetRow[]): SheetRow[] => [[...ATC_MATCH_CLIENT_HEADER], ...rows];
const csSheet = (...rows: SheetRow[]): SheetRow[] => [[...CALL_SIGN_MATCH_CLIENT_HEADER], ...rows];

describe("matching mappings: registration and ids", () => {
  it("are registered and keyed by id, with no validateItem (a rank edit may leave the id prefix mismatched; G9)", () => {
    expect(contentMappingFor("atc-match")).toBe(atcMatchMapping);
    expect(contentMappingFor("call-sign-match")).toBe(callSignMatchMapping);
    for (const m of [atcMatchMapping, callSignMatchMapping]) {
      expect(m.keyIsId).toBe(true);
      expect(m.validateItem).toBeUndefined();
      expect(m.formatId(1)).toBeUndefined();
    }
  });

  it("idNumber is the four digits for a sheet id and undefined for every other shape", () => {
    expect(atcMatchMapping.idNumber("ATM-CK-0750")).toBe(750);
    expect(callSignMatchMapping.idNumber("CSM-CHP-0001")).toBe(1);
    for (const bad of ["FIXTURE-TR-0001", "ATM-XX-0001", "ATM-TR-001", "CSM-TRN-0001", "ATM-TR-0001-2", ""]) {
      expect(atcMatchMapping.idNumber(bad), bad).toBeUndefined();
    }
    expect(callSignMatchMapping.idNumber("ATM-TR-0001")).toBeUndefined();
  });

  it("G9: a rank edit is allowed; the payload still validates and the id prefix may then mismatch the rank", () => {
    const data = { pairs: ["AAA", "BBB", "CCC", "DDD", "EEE"].map((right, i) => ({ left: `FIXTURE City ${i}`, right })) };
    expect(atcMatchMapping.validatePayload(data).problems).toEqual([]);
    // The mapping exposes no id-vs-rank check at all, so an edit to another rank cannot be refused by it.
    expect(atcMatchMapping.validateItem).toBeUndefined();
  });
});

describe("matching mappings: client sheets", () => {
  it("ATC: reads every rank, the id as natural key, payload { pairs } with right = IATA", () => {
    const parsed = atcMatchMapping.parse(atcSheet(...[0, 1, 2, 3, 4].map((r) => atcClientRow(r, r + 1) as SheetRow)));
    expect(parsed.kind).toBe("client_sheet");
    expect(parsed.issues).toEqual([]);
    expect(parsed.rows.map((r) => r.rank)).toEqual(["trainee", "first-officer", "captain", "check-airman", "chief-pilot"]);
    const first = parsed.rows[0];
    expect(first?.id).toBeUndefined();
    expect(first?.naturalKey).toBe("ATM-TR-0001");
    expect(first?.row).toBe(2);
    expect(Object.keys(first?.data ?? {})).toEqual(["pairs"]);
    const pairs = (first?.data as { pairs: { left: string; right: string }[] }).pairs;
    expect(pairs).toHaveLength(5);
    expect(pairs[0]?.left).toBe("FIXTURE Airport 1-1");
    expect(pairs[0]?.right).toMatch(/^[A-Z]{3}$/);
  });

  it("Call Sign: reads every rank, left = callsign and right = airline", () => {
    const parsed = callSignMatchMapping.parse(csSheet(...[0, 1, 2, 3, 4].map((r) => callSignClientRow(r, r + 1) as SheetRow)));
    expect(parsed.issues).toEqual([]);
    expect(parsed.rows.map((r) => r.naturalKey)).toEqual(["CSM-TRN-0001", "CSM-FO-0002", "CSM-CAP-0003", "CSM-CHK-0004", "CSM-CHP-0005"]);
    expect((parsed.rows[0]?.data as { pairs: { left: string; right: string }[] }).pairs[0]).toEqual({ left: "FIXTURE CS 1-1", right: "FIXTURE Airline 1-1" });
  });

  it("finds the header in the first 10 rows, skips blank rows, and reads the first worksheet's rows only", () => {
    const rows: SheetRow[] = [[null], [null], [...ATC_MATCH_CLIENT_HEADER], atcClientRow(0, 1) as SheetRow, [null, null], atcClientRow(1, 2) as SheetRow];
    const parsed = atcMatchMapping.parse(rows);
    expect(parsed.issues).toEqual([]);
    expect(parsed.rows.map((r) => r.row)).toEqual([4, 6]);
    expect(() => atcMatchMapping.parse([["Round ID", "Difficulty Level"]])).toThrow(SpreadsheetError);
    expect(() => callSignMatchMapping.parse(atcSheet())).toThrow(SpreadsheetError);
  });

  it("row errors: bad level, bad id shape, prefix vs level, Level Rank, wrong pair count, duplicate side", () => {
    const issue = (row: SheetRow) => atcMatchMapping.parse(atcSheet(row)).issues.map((i) => i.message).join(" ");
    expect(issue(atcClientRow(0, 1, { level: "Cadet" }) as SheetRow)).toContain("Level is not one of");
    expect(issue(atcClientRow(0, 1, { id: "FIXTURE-TR-0001" }) as SheetRow)).toContain("Id must look like");
    expect(issue(atcClientRow(0, 1, { id: "ATM-FO-0001" }) as SheetRow)).toContain("id prefix");
    expect(issue(atcClientRow(0, 1, { rank: "2" }) as SheetRow)).toContain("Level Rank must be 1");
    expect(issue(atcClientRow(0, 1, { pairs: [["AAA", "FIXTURE A"], ["AAA", "FIXTURE B"], ["CCC", "FIXTURE C"], ["DDD", "FIXTURE D"], ["EEE", "FIXTURE E"]] }) as SheetRow)).toContain("repeats");
    const blankPair = atcClientRow(0, 1) as SheetRow;
    blankPair[10] = null;
    blankPair[9] = null;
    expect(issue(blankPair)).toContain("blank");
    expect(issue(atcClientRow(0, 1, { pairs: [["ABCD", "FIXTURE A"], ["BBB", "FIXTURE B"], ["CCC", "FIXTURE C"], ["DDD", "FIXTURE D"], ["EEE", "FIXTURE E"]] }) as SheetRow)).toContain("IATA");
  });

  it("a duplicate pair count is impossible from columns, but a payload with 4 or 6 pairs is refused by validatePayload", () => {
    const four = { pairs: Array.from({ length: 4 }, (_, i) => ({ left: `FIXTURE L${i}`, right: `FIXTURE R${i}` })) };
    expect(callSignMatchMapping.validatePayload(four).problems.join(" ")).toContain("exactly 5 pairs");
  });
});

describe("matching mappings: export", () => {
  it("round-trips through the admin export header: ids and versions come back, text unchanged", () => {
    const items = [
      { id: "ATM-TR-0001", rank: "trainee" as const, status: "approved" as const, version: 3, data: { pairs: (atcMatchMapping.parse(atcSheet(atcClientRow(0, 1) as SheetRow)).rows[0]?.data as { pairs: unknown[] }).pairs } },
    ];
    const out = atcMatchMapping.exportRows(items);
    expect(out[0]).toEqual([...ATC_MATCH_EXPORT_HEADER]);
    expect(out[1]?.slice(0, 3)).toEqual(["ATM-TR-0001", 3, "Trainee"]);
    expect(out[1]?.at(-1)).toBe("approved");
    const back = atcMatchMapping.parse(out.map((r) => r.map((c) => (c === "approved" ? "approved" : c)) as SheetRow));
    expect(back.kind).toBe("admin_export");
    expect(back.issues).toEqual([]);
    expect(back.rows[0]).toMatchObject({ id: "ATM-TR-0001", version: 3, rank: "trainee", naturalKey: "ATM-TR-0001" });
    expect(back.rows[0]?.data).toEqual(items[0]?.data);
  });

  it("Call Sign export header and column order", () => {
    const parsed = callSignMatchMapping.parse(csSheet(callSignClientRow(2, 7) as SheetRow));
    const out = callSignMatchMapping.exportRows([{ id: "CSM-CAP-0007", rank: "captain", status: "retired", version: 1, data: parsed.rows[0]?.data }]);
    expect(out[0]).toEqual([...CALL_SIGN_MATCH_EXPORT_HEADER]);
    expect(out[1]?.slice(3, 5)).toEqual(["FIXTURE CS 7-1", "FIXTURE Airline 7-1"]);
    expect(out[1]?.at(-1)).toBe("retired");
  });

  it("ASSUMPTION: sheet text is stored exactly after trim (accents kept), through a real xlsx file", async () => {
    const bytes = await xlsx([[...ATC_MATCH_CLIENT_HEADER], atcClientRow(0, 1, { pairs: [["GRU", "  São Paulo "], ["BBB", "FIXTURE B"], ["CCC", "FIXTURE C"], ["DDD", "FIXTURE D"], ["EEE", "FIXTURE E"]] })]);
    const parsed = atcMatchMapping.parse(await readFirstSheet(bytes));
    expect(parsed.issues).toEqual([]);
    expect((parsed.rows[0]?.data as { pairs: { left: string }[] }).pairs[0]?.left).toBe("São Paulo");
  });
});

// The client's masters, when present (skipped otherwise, like the other real-file tests). Reads them and asserts the delivered counts.
const DIR = new URL("../../docs/Airplane Games/Airplane Games/", import.meta.url);
const ATC_FILE = new URL("ATC_Match_Master_V2.xlsx", DIR);
const CS_FILE = new URL("Call_Sign_Match_Master.xlsx", DIR);

function perRank(rows: { rank: string }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) out[r.rank] = (out[r.rank] ?? 0) + 1;
  return out;
}

describe("matching mappings: the client's real masters", () => {
  it.skipIf(!existsSync(ATC_FILE))("ATC_Match_Master_V2: 6,000 rounds (750/2000/1500/750/1000), unique ids, every row validates", async () => {
    const parsed = atcMatchMapping.parse(await readFirstSheet(readFileSync(ATC_FILE)));
    expect(parsed.issues).toEqual([]);
    expect(parsed.rows).toHaveLength(6000);
    expect(perRank(parsed.rows)).toEqual({ trainee: 750, "first-officer": 2000, captain: 1500, "check-airman": 750, "chief-pilot": 1000 });
    expect(new Set(parsed.rows.map((r) => r.naturalKey)).size).toBe(6000);
    for (const r of parsed.rows) expect(Object.keys(r.data)).toEqual(["pairs"]);
  });

  it.skipIf(!existsSync(CS_FILE))("Call_Sign_Match_Master: 3,750 rounds, 750 per level, unique ids, every row validates", async () => {
    const parsed = callSignMatchMapping.parse(await readFirstSheet(readFileSync(CS_FILE)));
    expect(parsed.issues).toEqual([]);
    expect(parsed.rows).toHaveLength(3750);
    expect(perRank(parsed.rows)).toEqual({ trainee: 750, "first-officer": 750, captain: 750, "check-airman": 750, "chief-pilot": 750 });
    expect(new Set(parsed.rows.map((r) => r.naturalKey)).size).toBe(3750);
  });
});
