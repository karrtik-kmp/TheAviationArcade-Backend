import type { ModuleId } from "../rules/modules.js";

/**
 * Client rows held out of play until the client answers (docs/plans/client-answers-2026-11-25.md Wave A; the 12-17 snapshot plan U-3).
 * The list only NAMES a client row and a client file; it adds or changes no answer, rank, threshold or text. The dev demo seed retires a
 * held item and never links it. A hold matches on module + the item's CURRENT `sourceFile` (+ its id when the hold names one), so it
 * releases itself when a new client sheet points the row at another file, and it never catches another row that later uses the same
 * file. `id` is optional for a module whose ids are assigned at import (Airport Spotter): a file name may serve several questions now, so a hold may also name the correct `answer`, and then either match holds the item.
 * Only the dev demo seed reads holds: an admin import and dealing ignore them, so staff retire a held item by hand (snapshot plan, hosted-dev runbook).
 */
export type ContentHold = { module: ModuleId; id?: string; sourceFile: string; answer?: string; reason: string };

export const CONTENT_HOLDS: readonly ContentHold[] = [
  {
    module: "airport-spotter",
    sourceFile: "API_TXL_UNDATED_kkVavLm1Nvk.jpg",
    answer: "TXL",
    reason: "sheet row 267 answers TXL (Berlin Tegel, closed); held until the client confirms the row (snapshot plan U-3)",
  },
];

/** Trimmed, NFC, case-insensitive: how `matchPhoto` compares a sheet's file name with a file. */
const fold = (value: string): string => value.normalize("NFC").trim().toLowerCase();

/** The hold that covers this item (its payload's `sourceFile` is read), or undefined. */
export function heldItem(module: string, id: string, data: unknown): ContentHold | undefined {
  const { sourceFile: file, answer } = (data ?? {}) as { sourceFile?: unknown; answer?: unknown };
  return CONTENT_HOLDS.find(
    (h) =>
      h.module === module &&
      (h.id === undefined || h.id === id) &&
      ((typeof file === "string" && fold(h.sourceFile) === fold(file)) || (h.answer !== undefined && typeof answer === "string" && fold(h.answer) === fold(answer))),
  );
}
