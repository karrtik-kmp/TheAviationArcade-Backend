import type { ModuleId } from "../rules/modules.js";

/**
 * Client rows held out of play because their photo is known to be wrong (docs/plans/client-answers-2026-11-25.md Wave A). The list only
 * NAMES a client row and a client file; it adds or changes no answer, rank, threshold or text. The dev demo seed retires a held item
 * and never links it. A hold matches on module + id + the item's CURRENT `sourceFile`, so it releases itself when a new client sheet
 * points the row at another file, and it never catches another row that later uses the same file.
 */
export type ContentHold = { module: ModuleId; id: string; sourceFile: string; reason: string };

export const CONTENT_HOLDS: readonly ContentHold[] = [
  {
    module: "aircraft-identifier-military",
    id: "mil-a7",
    sourceFile: "MA_B1b_102326_1.jpg",
    reason: "the photo shows a C-17, not a B-1B Lancer (client brief 2026-11-25 §2.1-1); held until the client sends a B-1B photo (Q10)",
  },
];

/** Trimmed, NFC, case-insensitive: how `matchPhoto` compares a sheet's file name with a file. */
const fold = (value: string): string => value.normalize("NFC").trim().toLowerCase();

/** The hold that covers this item (its payload's `sourceFile` is read), or undefined. */
export function heldItem(module: string, id: string, data: unknown): ContentHold | undefined {
  const file = (data as { sourceFile?: unknown } | null | undefined)?.sourceFile;
  if (typeof file !== "string") return undefined;
  return CONTENT_HOLDS.find((h) => h.module === module && h.id === id && fold(h.sourceFile) === fold(file));
}
