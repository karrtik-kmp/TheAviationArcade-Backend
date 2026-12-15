import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AIRPORT_PIN, parseAirportPin } from "../src/content/airports/airport-names.js";

// T56 / Q-U10: the pinned OurAirports file and the generator's pure part. The script is plain ESM JS, so it is loaded dynamically (no types).
const script = (await import(new URL("../scripts/pin-ourairports.mjs", import.meta.url).href)) as {
  parseCsv: (text: string) => string[][];
  selectAirports: (text: string) => Record<string, { name: string; municipality: string | null; country: string | null; ident: string }>;
  buildPinText: (bytes: Buffer, retrievedOn: string) => string;
  SOURCE_SNAPSHOT: string;
};

const HEADER = "id,ident,type,name,latitude_deg,longitude_deg,municipality,iso_country,scheduled_service,iata_code";
const row = (ident: string, type: string, name: string, municipality: string, country: string, scheduled: string, iata: string) =>
  [ident, type, name, "1", "2", municipality, country, scheduled, iata].map((v) => (/[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v)).join(",");
const csv = (...rows: string[]) => `${HEADER}\n${rows.map((r, i) => `${i + 1},${r}`).join("\n")}\n`;

describe("pin-ourairports: CSV parser", () => {
  it("handles quoted commas, escaped quotes, embedded newlines and CRLF", () => {
    expect(script.parseCsv('a,"b,c","d ""q"""\r\n"x\ny",,z\n')).toEqual([["a", "b,c", 'd "q"'], ["x\ny", "", "z"]]);
  });
  it("refuses a CSV that ends inside a quote", () => {
    expect(() => script.parseCsv('a,"b')).toThrow(/quoted/);
  });
});

describe("pin-ourairports: selection (Unity's rule)", () => {
  it("prefers the larger type, then scheduled service, then the first row; ignores other types and blank codes", () => {
    const out = script.selectAirports(
      csv(
        row("S1", "small_airport", "Small first", "A", "US", "yes", "AAA"),
        row("L1", "large_airport", "Large wins", "B", "US", "no", "AAA"),
        row("M1", "medium_airport", "Medium no service", "C", "US", "no", "BBB"),
        row("M2", "medium_airport", "Medium service", "D", "US", "yes", "BBB"),
        row("M3", "medium_airport", "Medium service later", "E", "US", "yes", "BBB"),
        row("H1", "heliport", "Heli", "F", "US", "yes", "CCC"),
        row("S2", "small_airport", "No code", "G", "US", "yes", ""),
        row("T1", "small_airport", "First of two", "H", "US", "no", "DDD"),
        row("T2", "small_airport", "Second of two", "I", "US", "no", "DDD"),
      ),
    );
    expect(Object.keys(out)).toEqual(["AAA", "BBB", "DDD"]);
    expect(out.AAA?.name).toBe("Large wins");
    expect(out.BBB?.name).toBe("Medium service");
    expect(out.DDD?.name).toBe("First of two");
  });
  it("keeps quoted commas in names and turns blank municipality or country into null; output is sorted by code", () => {
    const out = script.selectAirports(csv(row("Z1", "small_airport", "Port, \"Quoted\" Field", "", "", "no", "ZZZ"), row("A1", "small_airport", "Ünï", "Köln", "DE", "no", "AAA")));
    expect(Object.keys(out)).toEqual(["AAA", "ZZZ"]);
    expect(out.ZZZ).toEqual({ name: 'Port, "Quoted" Field', municipality: null, country: null, ident: "Z1" });
    expect(out.AAA?.name).toBe("Ünï");
  });
  it("refuses a CSV with a missing column and a file that is not the pinned bytes", () => {
    expect(() => script.selectAirports("id,ident\n1,x\n")).toThrow(/no "type" column/);
    expect(() => script.buildPinText(Buffer.from(csv(row("A1", "small_airport", "X", "Y", "US", "no", "AAA"))), "2026-12-15")).toThrow(/Refused: sha256/);
  });
});

describe("the committed pin", () => {
  it("has the header fields of the one approved download", () => {
    expect(AIRPORT_PIN.sourceSnapshot).toBe("b529623d2a0b09a9be78d37fc7a7a5e1e16e3451"); // the commit Unity pins (OURAIRPORTS_SNAPSHOT)
    expect(AIRPORT_PIN.sourceSnapshot).toBe(script.SOURCE_SNAPSHOT);
    expect(AIRPORT_PIN.sourceUrl).toBe(`https://raw.githubusercontent.com/davidmegginson/ourairports-data/${AIRPORT_PIN.sourceSnapshot}/airports.csv`);
    expect(AIRPORT_PIN.licenseUrl).toBe(`https://github.com/davidmegginson/ourairports-data/blob/${AIRPORT_PIN.sourceSnapshot}/LICENSE`);
    expect(AIRPORT_PIN.sha256).toBe("0499dbd88de2fc735ac5c09f59796ccc3af544e17ffda807f793c0c6fe6c3d75");
    expect(AIRPORT_PIN.retrievedOn).toBe("2026-12-15");
    expect(AIRPORT_PIN.count).toBe(Object.keys(AIRPORT_PIN.airports).length);
    expect(AIRPORT_PIN.count).toBeGreaterThan(5000);
  });
  it("knows a few codes and is frozen", () => {
    expect(AIRPORT_PIN.airports.LAX).toMatchObject({ name: "Los Angeles International Airport", municipality: "Los Angeles", country: "US", ident: "KLAX" });
    expect(AIRPORT_PIN.airports.ABE?.country).toBe("US");
    expect(Object.isFrozen(AIRPORT_PIN.airports)).toBe(true);
    expect(Object.isFrozen(AIRPORT_PIN.airports.LAX)).toBe(true);
  });
  it("is in sorted order", () => {
    const text = readFileSync(new URL("../src/content/airports/ourairports-iata.json", import.meta.url), "utf8");
    const codes = Object.keys(JSON.parse(text).airports);
    expect(codes).toEqual([...codes].sort());
  });
  it("a missing or malformed file fails with a clear message, never an empty map", () => {
    expect(() => parseAirportPin("not json")).toThrow(/unusable: not valid JSON/);
    expect(() => parseAirportPin("{}")).toThrow(/"sourceSnapshot" is missing/);
    const ok = { sourceSnapshot: "a", sourceUrl: "b", licenseUrl: "c", sha256: "d", retrievedOn: "e" };
    expect(() => parseAirportPin(JSON.stringify({ ...ok, count: 0, airports: {} }))).toThrow(/does not match/);
    expect(() => parseAirportPin(JSON.stringify({ ...ok, count: 1, airports: { AAA: { name: 1 } } }))).toThrow(/entry for AAA is malformed/);
  });
});
