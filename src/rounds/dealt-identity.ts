/**
 * Facts of a result for a server-dealt Military Flight (docs/plans/server-dealt-trips.md WB-6, F9, F11). The identity is the stored deck's:
 * `aircraftKey` is optional and, when present, must be the dealt `itemId`. Pure; `checkFlightFacts` is not touched.
 */

/** ASSUMPTION (F11): the most wrong taps and taps in all on a four-option choice Flight (3 wrong plus the right one). Unity to confirm. */
export const MAX_CHOICE_ERRORS = 3;
export const MAX_CHOICE_ATTEMPTS = 4;

export type ChoiceFacts = { finished: boolean; errorCount: number; attempts: number };

/**
 * The Flight facts derived from the option ids a player tapped, in order (docs/plans/dealt-picks.md G1, from Unity IdentifierRound).
 * A Flight ends at the right tap (always last) or when no wrong option is left; a hint removes one wrong option. So with W distinct
 * wrong taps: unhinted W <= 2 with the right id, <= 3 without; hinted W <= 1 with it, <= 2 without. A Miss and a timeout bank honestly.
 */
export function deriveChoiceFacts(
  picks: readonly string[],
  flight: { options: readonly { id: string }[]; correctIndex: number },
  hinted: boolean,
): { ok: true; facts: ChoiceFacts } | { ok: false; reason: string } {
  const correctId = flight.options[flight.correctIndex]?.id;
  const known = new Set(flight.options.map((o) => o.id));
  if (picks.some((id) => !known.has(id))) return { ok: false, reason: "picks name an option this Flight does not have." };
  if (new Set(picks).size !== picks.length) return { ok: false, reason: "picks repeat an option." };
  const finished = picks.length > 0 && picks[picks.length - 1] === correctId;
  if (picks.slice(0, -1).includes(correctId as string)) return { ok: false, reason: "picks continue after the right option." };
  const errorCount = picks.length - (finished ? 1 : 0);
  const limit = (hinted ? 2 : 3) - (finished ? 1 : 0);
  if (errorCount > limit) return { ok: false, reason: `picks hold more than ${limit} wrong options for this Flight${hinted ? " (a hint was used)" : ""}.` };
  return { ok: true, facts: { finished, errorCount, attempts: picks.length } };
}

/** The reason a dealt Flight's facts are refused, or null. */
export function dealtFlightRefusal(facts: { aircraftKey: string | null; errorCount: number; attempts: number }, dealt: { itemId: string }): string | null {
  if (facts.aircraftKey !== null && facts.aircraftKey !== dealt.itemId) return "aircraftKey is not the question dealt for this Flight.";
  if (facts.errorCount > MAX_CHOICE_ERRORS) return `errorCount is above ${MAX_CHOICE_ERRORS} for a four-option Flight.`;
  if (facts.attempts > MAX_CHOICE_ATTEMPTS) return `attempts is above ${MAX_CHOICE_ATTEMPTS} for a four-option Flight.`;
  return null;
}
