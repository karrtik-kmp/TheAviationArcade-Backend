import type { TestCell } from "./fixtures.js";

/** Synthetic matching rows (no client text). Ids must keep the sheets' shape, so only the pair text carries FIXTURE. */

export const LEVELS = ["Trainee", "First Officer", "Captain", "Check Airman", "Chief Pilot"] as const;
export const ATC_PREFIX = ["TR", "FO", "CA", "CK", "CP"] as const;
export const CSM_PREFIX = ["TRN", "FO", "CAP", "CHK", "CHP"] as const;

/** Three distinct upper-case letters for n >= 0 (n < 17576). */
export function fixtureIata(n: number): string {
  const a = (i: number) => String.fromCharCode(65 + i);
  return a(Math.floor(n / 676) % 26) + a(Math.floor(n / 26) % 26) + a(n % 26);
}

/** One ATC client row for rank index `r` (0..4), serial `k` (1-based). Pairs are `[code, label]`. */
export function atcClientRow(r: number, k: number, over: Partial<{ id: string; level: string; rank: string; pairs: [string, string][] }> = {}): TestCell[] {
  const pairs = over.pairs ?? Array.from({ length: 5 }, (_, i): [string, string] => [fixtureIata(k * 5 + i), `FIXTURE Airport ${k}-${i + 1}`]);
  return [
    over.id ?? `ATM-${ATC_PREFIX[r]}-${String(k).padStart(4, "0")}`,
    over.level ?? (LEVELS[r] as string),
    over.rank ?? String(r + 1),
    null,
    null,
    ...pairs.flat(),
  ];
}

/** One Call Sign client row. Pairs are `[callsign, airline]`. */
export function callSignClientRow(r: number, k: number, over: Partial<{ id: string; level: string; rank: string; pairs: [string, string][] }> = {}): TestCell[] {
  const pairs = over.pairs ?? Array.from({ length: 5 }, (_, i): [string, string] => [`FIXTURE CS ${k}-${i + 1}`, `FIXTURE Airline ${k}-${i + 1}`]);
  return [over.level ?? (LEVELS[r] as string), over.rank ?? String(r + 1), over.id ?? `CSM-${CSM_PREFIX[r]}-${String(k).padStart(4, "0")}`, ...pairs.flat()];
}
