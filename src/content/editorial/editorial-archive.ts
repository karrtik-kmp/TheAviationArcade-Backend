import { and, eq, lt, lte, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { z } from "zod";
import { editorialItems, mediaItems, mediaSubmissions, mediaVersions } from "../../db/schema.js";
import { aircraftSearchSql } from "./editorial-search-sql.js";
import { EDITORIAL_ID_PATTERN, validDate } from "./editorial-rules.js";

/**
 * The shared pieces of the three public Plane of the Day reads (docs/plans/plane-of-the-day-gallery.md A13): the filter, the
 * Instagram consent expression, the search conditions, the keyset cursor and the strict query schema. One copy, so the existing
 * read, the archive and by-id cannot drift. `kind` and `status` are SQL literals (A7) so the partial-index predicates match.
 */

export const ARCHIVE_DEFAULT_LIMIT = 24;
export const ARCHIVE_MAX_LIMIT = 48;

/** `@handle` only while the photographer's display consent holds, else "" (NFR-07). The one expression for every read. */
export const instagramSql = sql<string>`(CASE WHEN ${mediaSubmissions.instagramDisplayConsent} AND ${mediaSubmissions.instagramHandle} IS NOT NULL THEN '@' || ${mediaSubmissions.instagramHandle} ELSE '' END)`;

/** Escape LIKE metacharacters: the backslash first, then `%` and `_`, so none is a wildcard. */
export function escapeLike(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

export type ArchiveSearch = { aircraft?: string; airport?: string; photographer?: string };

/**
 * The one public filter: kind potd; status scheduled or published; media published with a non-blank licence credit; not
 * demo-owned. `day` bounds `date_key`: strictly before (`before`, the archive) or on or before (`onOrBefore`, the others).
 * Needs editorial_items, media_items, media_versions (published version) and media_submissions (LEFT) in the FROM.
 */
export function publicFilter(args: { demo: string | undefined; day: string; bound: "before" | "onOrBefore"; search?: ArchiveSearch }): SQL {
  const search = args.search ?? {};
  const conditions: (SQL | undefined)[] = [
    sql`${editorialItems.kind} = 'plane-of-the-day'`,
    sql`${editorialItems.status} IN ('scheduled', 'published')`,
    args.bound === "before" ? lt(editorialItems.dateKey, args.day) : lte(editorialItems.dateKey, args.day),
    eq(mediaItems.state, "published"),
    args.demo === undefined ? undefined : sql`${mediaItems.owner} <> ${args.demo}`,
    sql`${mediaVersions.creditName} ~ '[^[:space:]]'`,
    search.aircraft === undefined ? undefined : sql`${aircraftSearchSql} ILIKE ${`%${escapeLike(search.aircraft)}%`}`,
    search.photographer === undefined ? undefined : sql`${mediaSubmissions.publicName} ILIKE ${`%${escapeLike(search.photographer)}%`}`,
    search.airport === undefined ? undefined : eq(mediaSubmissions.airport, search.airport),
  ];
  const all = and(...conditions);
  if (!all) throw new Error("unreachable: the filter has fixed conditions");
  return all;
}

// ---- cursor ----

export const CURSOR_MAX = 100;
export type Cursor = { d: string; i: number };

export function encodeCursor(dateKey: string, id: number): string {
  return Buffer.from(JSON.stringify({ d: dateKey, i: id })).toString("base64url");
}

/** The cursor, or undefined for anything that is not exactly what `encodeCursor` makes. Validates before any SQL (A9). */
export function decodeCursor(text: string): Cursor | undefined {
  if (text.length === 0 || text.length > CURSOR_MAX || !/^[A-Za-z0-9_-]+$/.test(text)) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== "d" || keys[1] !== "i") return undefined;
  const { d, i } = value as { d: unknown; i: unknown };
  if (typeof d !== "string" || !validDate(d)) return undefined;
  if (typeof i !== "number" || !Number.isSafeInteger(i) || i < 1 || String(i).length > 15) return undefined;
  return { d, i };
}

/** `(date_key, id) < cursor`, for the `date_key desc, id desc` order. */
export const afterCursor = (cursor: Cursor): SQL => sql`(${editorialItems.dateKey}, ${editorialItems.id}) < (${cursor.d}::date, ${cursor.i})`;

// ---- query schema ----

const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
const codePoints = (text: string): number => [...text].length;

/** 3-80 code points after trimming, no control characters, at least 3 letters or digits (a trigram index needs 3). */
const searchText = z
  .string()
  .transform((s) => s.trim())
  .refine((s) => codePoints(s) >= 3 && codePoints(s) <= 80 && !CONTROL.test(s) && (s.match(/[\p{L}\p{N}]/gu) ?? []).length >= 3);

export const archiveQuery = z.strictObject({
  timeZone: z.string().max(200).optional(),
  limit: z.string().regex(/^[1-9][0-9]?$/).transform(Number).refine((n) => n <= ARCHIVE_MAX_LIMIT).optional(),
  cursor: z.string().max(CURSOR_MAX).optional(),
  aircraft: searchText.optional(),
  photographer: searchText.optional(),
  airport: z
    .string()
    .transform((s) => s.trim().toUpperCase())
    .refine((s) => /^[A-Z]{3,4}$/.test(s))
    .optional(),
});
export type ArchiveQuery = z.infer<typeof archiveQuery>;
export const ARCHIVE_QUERY_MESSAGE =
  "Expected optional timeZone, limit (1-48), cursor, aircraft and photographer (3-80 characters), airport (3-4 letters) and nothing else, each once.";

export const byIdQuery = z.strictObject({ timeZone: z.string().max(200).optional() });
export type ByIdQuery = z.infer<typeof byIdQuery>;
export const byIdParam = z.string().regex(EDITORIAL_ID_PATTERN);
