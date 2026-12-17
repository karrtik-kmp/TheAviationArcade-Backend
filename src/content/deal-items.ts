import { MAX_WRONG_ANSWERS, MIN_WRONG_ANSWERS, type DealItem } from "../rules/dealer.js";
import { isRank } from "../rules/ranks.js";

const fold = (text: string): string => text.trim().toLowerCase();

/** The stored columns the dealer needs. */
export type DealRow = { id: string; rank: string; data: unknown };

/**
 * Map a stored content row to a dealable item, or undefined when the row cannot be dealt at all (an unknown
 * rank, or a payload that is not `{ answer, wrong[3..5], sourceFile }` of strings, with 3 to 5 non-empty, distinct wrong
 * answers none equal to the answer; a stored row can only be like that if it was edited outside the importer). Payload: `answer`,
 * `wrong[3..5]`, and `sourceFile` as the photo identity. A blank `sourceFile` still maps (to a blank `photoKey`),
 * and `dealablePool` inside `tripCoverage` then leaves it out: the row is simply not dealable.
 */
export function rowToDealItem(row: DealRow): DealItem | undefined {
  if (!isRank(row.rank)) return undefined;
  const data = row.data;
  if (!data || typeof data !== "object") return undefined;
  const { answer, wrong, sourceFile } = data as Record<string, unknown>;
  if (typeof answer !== "string" || typeof sourceFile !== "string") return undefined;
  if (!Array.isArray(wrong) || wrong.length < MIN_WRONG_ANSWERS || wrong.length > MAX_WRONG_ANSWERS) return undefined;
  if (!wrong.every((w) => typeof w === "string" && w !== "")) return undefined;
  const labels = wrong as string[];
  // Distinct and never the answer, folded like the importers (trim, case-insensitive): the player must not see two equal choices.
  const folded = labels.map(fold);
  if (new Set(folded).size !== folded.length || folded.includes(fold(answer))) return undefined;
  return { id: row.id, rank: row.rank, photoKey: sourceFile.trim().normalize("NFC"), answer, wrong: [...labels] };
}
