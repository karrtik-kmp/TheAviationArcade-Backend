/**
 * Facts of a result for a server-dealt Military Flight (docs/plans/server-dealt-trips.md WB-6, F9, F11). The identity is the stored deck's:
 * `aircraftKey` is optional and, when present, must be the dealt `itemId`. Pure; `checkFlightFacts` is not touched.
 */

/** ASSUMPTION (F11): the most wrong taps and taps in all on a four-option choice Flight (3 wrong plus the right one). Unity to confirm. */
export const MAX_CHOICE_ERRORS = 3;
export const MAX_CHOICE_ATTEMPTS = 4;

/** The reason a dealt Flight's facts are refused, or null. */
export function dealtFlightRefusal(facts: { aircraftKey: string | null; errorCount: number; attempts: number }, dealt: { itemId: string }): string | null {
  if (facts.aircraftKey !== null && facts.aircraftKey !== dealt.itemId) return "aircraftKey is not the question dealt for this Flight.";
  if (facts.errorCount > MAX_CHOICE_ERRORS) return `errorCount is above ${MAX_CHOICE_ERRORS} for a four-option Flight.`;
  if (facts.attempts > MAX_CHOICE_ATTEMPTS) return `attempts is above ${MAX_CHOICE_ATTEMPTS} for a four-option Flight.`;
  return null;
}
