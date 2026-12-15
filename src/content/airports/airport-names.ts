import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

/**
 * The pinned OurAirports names (T56, Q-U10; docs/plans/runway-importer-airport-names.md; README.md beside this file). Loaded once at
 * module load from `ourairports-iata.json` (nest-cli.json copies it into `dist`). A missing or malformed file stops the boot with a
 * clear message: never an empty map.
 */
export type AirportName = { readonly name: string; readonly municipality: string | null; readonly country: string | null; readonly ident: string };
export type AirportPin = {
  readonly sourceSnapshot: string;
  readonly sourceUrl: string;
  readonly licenseUrl: string;
  readonly sha256: string;
  readonly retrievedOn: string;
  readonly count: number;
  readonly airports: Readonly<Record<string, AirportName>>;
};

const FILE = new URL("./ourairports-iata.json", import.meta.url);

export function parseAirportPin(text: string): AirportPin {
  const fail = (why: string): never => {
    throw new Error(`Airport names file ${fileURLToPath(FILE)} is unusable: ${why}`);
  };
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch (error) {
    return fail(`not valid JSON (${(error as Error).message})`);
  }
  for (const key of ["sourceSnapshot", "sourceUrl", "licenseUrl", "sha256", "retrievedOn"]) if (typeof raw[key] !== "string" || raw[key] === "") fail(`"${key}" is missing`);
  const airports = raw.airports as Record<string, Record<string, unknown>> | undefined;
  if (typeof airports !== "object" || airports === null || Array.isArray(airports)) return fail('"airports" is missing');
  const codes = Object.keys(airports);
  if (codes.length === 0 || raw.count !== codes.length) fail(`"count" ${String(raw.count)} does not match the ${codes.length} airports`);
  for (const code of codes) {
    const a = airports[code] as Record<string, unknown>;
    const ok = typeof a?.name === "string" && (a.municipality === null || typeof a.municipality === "string") && (a.country === null || typeof a.country === "string") && typeof a.ident === "string";
    if (!ok) fail(`the entry for ${code} is malformed`);
    Object.freeze(a);
  }
  Object.freeze(airports);
  return Object.freeze(raw) as unknown as AirportPin;
}

function load(): AirportPin {
  let text: string;
  try {
    text = readFileSync(FILE, "utf8");
  } catch (error) {
    throw new Error(`Airport names file ${fileURLToPath(FILE)} cannot be read (${(error as Error).message}); it must ship with the build (nest-cli.json assets).`);
  }
  return parseAirportPin(text);
}

export const AIRPORT_PIN: AirportPin = load();
