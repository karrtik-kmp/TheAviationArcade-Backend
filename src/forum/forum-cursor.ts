import { z } from "zod";
import { ApiError } from "../common/errors.js";

/**
 * Opaque keyset cursors (docs/plans/community-forum.md G8): base64url JSON, decoded strictly before any SQL. The guarantee is no duplicates
 * and no skips for rows untouched while paging, not a snapshot. Time keys are the database's own text form (`col::text`, microsecond
 * exact) and are compared as `$a::timestamptz`.
 */
export const FORUM_PAGE_DEFAULT = 20;
export const FORUM_PAGE_MAX = 50;

const TIMESTAMP_TEXT = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/;
const id = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

/** Comments order by `visible_seq`. */
export const commentCursor = z.strictObject({ s: id });
/** Topics order by `(last_activity_at DESC, id DESC)`. */
export const topicCursor = z.strictObject({ a: z.string().regex(TIMESTAMP_TEXT), i: id });
/** Admin queues and lists order by id. */
export const idCursor = z.strictObject({ i: id });

export function encodeCursor(value: object): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

const bad = () => new ApiError(400, "invalid_request", "Unknown or malformed cursor. Start again without one.");

/** The decoded cursor, or 400 `invalid_request`. A cursor that does not re-encode to itself (extra keys, repeats, reordering) is refused. */
export function decodeCursor<T extends z.ZodType>(raw: string, shape: T): z.infer<T> {
  if (raw.length === 0 || raw.length > 512 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw bad();
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw bad();
  }
  const parsed = shape.safeParse(json);
  if (!parsed.success || encodeCursor(parsed.data as object) !== raw) throw bad();
  return parsed.data;
}

/** `?limit=`: default 20, 1-50. */
export const pageLimit = z
  .string()
  .regex(/^\d{1,3}$/)
  .transform(Number)
  .pipe(z.int().min(1).max(FORUM_PAGE_MAX))
  .optional();
