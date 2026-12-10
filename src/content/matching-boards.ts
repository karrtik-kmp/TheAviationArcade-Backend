import { RANKS } from "../rules/ranks.js";
import type { Rank } from "../rules/ranks.js";

/**
 * ATC Match and Call Sign Match rounds as stored (`content_items.data`) and as a board pair list. Pure: no Nest, no I/O.
 * One stored item = one finished 5-pair round, dealt as one board (docs/plans/server-dealt-matching.md 2.2, D-1, D-2).
 * Stored `{ pairs: [{ left, right }] }`: ATC left = airport label, right = IATA code; Call Sign left = callsign, right = airline.
 */

export type MatchingModule = "atc-match" | "call-sign-match";
export const MATCHING_MODULES: readonly MatchingModule[] = ["atc-match", "call-sign-match"];

export type StoredMatchingPair = { left: string; right: string };
export type StoredMatchingRound = { pairs: StoredMatchingPair[] };
/** A board pair as Unity reads it: `id` is the IATA code (ATC) or the callsign (Call Sign). */
export type MatchingBoardPair = { id: string; left: string; right: string };

export const MATCHING_PAIR_COUNT = 5;
export const MAX_PAIR_TEXT = 80;

const ID_PATTERN: Readonly<Record<MatchingModule, RegExp>> = {
  "atc-match": /^ATM-(TR|FO|CA|CK|CP)-\d{4}$/,
  "call-sign-match": /^CSM-(TRN|FO|CAP|CHK|CHP)-\d{4}$/,
};

const PREFIX_RANK: Readonly<Record<MatchingModule, Readonly<Record<string, Rank>>>> = {
  "atc-match": { TR: "trainee", FO: "first-officer", CA: "captain", CK: "check-airman", CP: "chief-pilot" },
  "call-sign-match": { TRN: "trainee", FO: "first-officer", CAP: "captain", CHK: "check-airman", CHP: "chief-pilot" },
};

const IATA = /^[A-Z]{3}$/;

export function matchingIdPattern(module: MatchingModule): RegExp {
  return ID_PATTERN[module];
}

/** The rank an id's prefix names, or undefined when the id is not of the module's shape. */
export function rankOfMatchingId(module: MatchingModule, id: string): Rank | undefined {
  const match = ID_PATTERN[module].exec(id);
  return match ? PREFIX_RANK[module][match[1] as string] : undefined;
}

/** The 1-based position of a rank on the ladder (the sheets' `Level Rank` column). */
export function rankPosition(rank: Rank): number {
  return RANKS.indexOf(rank) + 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The rank-free rules: exactly `{ pairs }` with 5 pairs of `{ left, right }`, each side a trimmed non-blank string of at most
 * 80 characters, lefts distinct and rights distinct (case-insensitive: Unity's constructor rule), ATC rights `^[A-Z]{3}$`.
 * Text is never changed. Empty when valid.
 */
export function checkMatchingPayload(module: MatchingModule, data: unknown): string[] {
  if (!isRecord(data)) return ["A round must be an object with pairs."];
  const problems: string[] = [];
  for (const key of Object.keys(data)) if (key !== "pairs") problems.push(`The round has an unknown key '${key}'.`);
  const { pairs } = data;
  if (!Array.isArray(pairs)) return [...problems, "pairs must be a list."];
  if (pairs.length !== MATCHING_PAIR_COUNT) problems.push(`A round needs exactly ${MATCHING_PAIR_COUNT} pairs; got ${pairs.length}.`);

  const lefts = new Set<string>();
  const rights = new Set<string>();
  pairs.forEach((raw: unknown, index) => {
    const where = `Pair ${index + 1}`;
    if (!isRecord(raw)) {
      problems.push(`${where} must be an object.`);
      return;
    }
    for (const key of Object.keys(raw)) if (key !== "left" && key !== "right") problems.push(`${where} has an unknown key '${key}'.`);
    for (const side of ["left", "right"] as const) {
      const value = raw[side];
      if (typeof value !== "string") problems.push(`${where} ${side} must be text.`);
      else if (value !== value.trim()) problems.push(`${where} ${side} must be stored trimmed.`);
      else if (value === "") problems.push(`${where} ${side} is blank.`);
      else if (value.length > MAX_PAIR_TEXT) problems.push(`${where} ${side} is longer than ${MAX_PAIR_TEXT} characters.`);
      else {
        const seen = side === "left" ? lefts : rights;
        const key = value.toLowerCase();
        if (seen.has(key)) problems.push(`${where} ${side} '${value}' repeats within the round.`);
        seen.add(key);
      }
    }
    if (module === "atc-match" && typeof raw.right === "string" && !IATA.test(raw.right)) {
      problems.push(`${where} right must be a three-letter upper-case IATA code.`);
    }
  });
  return problems;
}

/** Trims every pair side of a loosely-typed payload (the only normalisation); anything else is returned as given. */
export function trimMatchingPayload(data: unknown): unknown {
  if (!isRecord(data) || !Array.isArray(data.pairs)) return data;
  return {
    ...data,
    pairs: data.pairs.map((p: unknown) =>
      isRecord(p) ? { ...p, ...(typeof p.left === "string" ? { left: p.left.trim() } : {}), ...(typeof p.right === "string" ? { right: p.right.trim() } : {}) } : p,
    ),
  };
}

/**
 * The board pairs for a stored item row (pair id = IATA code for ATC, callsign for Call Sign), or undefined when the data no
 * longer validates (a misfit is never dealt). The id prefix is NOT checked here: it is an import-time rule and a rank edit
 * may leave it mismatched (plan G9).
 */
export function rowToMatchingBoard(module: MatchingModule, row: { data: unknown }): MatchingBoardPair[] | undefined {
  if (checkMatchingPayload(module, row.data).length > 0) return undefined;
  const { pairs } = row.data as StoredMatchingRound;
  return pairs.map((p) => ({ id: module === "atc-match" ? p.right : p.left, left: p.left, right: p.right }));
}
