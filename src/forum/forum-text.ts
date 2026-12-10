import { ApiError } from "../common/errors.js";

/** Plain-text rules of the forum (docs/plans/community-forum.md section 3.6, G4). Counted in code points after NFC. */
export const FORUM_TEXT_MAX = {
  comment: 2000,
  appeal: 1000,
  reportNote: 500,
  topicTitle: 120,
  topicBody: 20_000,
  categoryName: 80,
} as const;

export type ForumTextRule = "empty" | "too_long" | "bad_characters" | "invalid_unicode";
export type ForumTextResult = { ok: true; text: string } | { ok: false; rule: ForumTextRule };

// Refused: C0/C1 controls except \n (tab and CR are normalised away before this runs), soft hyphen, Arabic letter mark, Mongolian vowel separator, zero-width
// space, bidi marks and overrides, word joiner and invisible operators, bidi isolates, BOM, line and paragraph separators, interlinear
// annotation, the tag block, and every noncharacter. Allowed on purpose: ZWNJ U+200C (Persian), ZWJ U+200D (emoji sequences), VS16 U+FE0F.
// The classes are built from numeric code point ranges: raw invisible characters in source are unreviewable.
type Range = readonly [number, number];
const BACKSLASH = String.fromCharCode(92);
const escape = (cp: number) => `${BACKSLASH}u{${cp.toString(16)}}`;
const classOf = (ranges: readonly Range[]) => ranges.map(([lo, hi]) => (lo === hi ? escape(lo) : `${escape(lo)}-${escape(hi)}`)).join("");
const BAD = new RegExp(
  `[${classOf([
    [0x00, 0x09], [0x0b, 0x1f], [0x7f, 0x9f], [0xad, 0xad], [0x61c, 0x61c], [0x180e, 0x180e], [0x200b, 0x200b], [0x200e, 0x200f], [0x2028, 0x2029],
    [0x202a, 0x202e], [0x2060, 0x2064], [0x2066, 0x2069], [0xfeff, 0xfeff], [0xfff9, 0xfffb], [0xe0000, 0xe007f],
  ])}]|${BACKSLASH}p{Noncharacter_Code_Point}`,
  "u",
);
// Whitespace plus the invisible fillers (ZWNJ, ZWJ, VS16, braille blank, Hangul fillers): text made only of these is empty.
const INVISIBLE_ONLY = new RegExp(
  `^[${BACKSLASH}s${classOf([[0x200c, 0x200d], [0xfe0f, 0xfe0f], [0x2800, 0x2800], [0x3164, 0x3164], [0x115f, 0x115f]])}]*$`,
  "u",
);

/**
 * Order (G4): well-formed UTF-16, NFC, newline and tab normalisation, refused characters, trim, empty, code-point count.
 * `multiline: false` (titles, names) refuses `\n` as a bad character. The text is otherwise stored verbatim: no HTML handling at all.
 */
export function checkForumText(raw: string, max: number, options: { multiline?: boolean } = {}): ForumTextResult {
  const multiline = options.multiline ?? true;
  // A lone surrogate (Postgres would answer 500). In u-mode only an unpaired surrogate matches Cs.
  if (/\p{Cs}/u.test(raw)) return { ok: false, rule: "invalid_unicode" };
  // CR and CRLF become \n and a tab becomes one space first; every other control character is then refused. Refused characters are
  // checked before the trim, because trim() would swallow a BOM or a line separator at the edges.
  const unit = raw.normalize("NFC").replace(/\r\n?/g, "\n").replace(/\t/g, " ");
  if (BAD.test(unit) || (!multiline && unit.includes("\n"))) return { ok: false, rule: "bad_characters" };
  const text = unit.trim().replace(/\n{3,}/g, "\n\n");
  if (INVISIBLE_ONLY.test(text)) return { ok: false, rule: "empty" };
  if ([...text].length > max) return { ok: false, rule: "too_long" };
  return { ok: true, text };
}

/** The cleaned text, or 422 `forum_text_invalid` with `extra.rule` and `extra.max`. Nothing is written by the caller on a refusal. */
export function forumText(raw: string, max: number, options: { multiline?: boolean } = {}): string {
  const result = checkForumText(raw, max, options);
  if (result.ok) return result.text;
  throw new ApiError(422, "forum_text_invalid", `The text breaks the "${result.rule}" rule (at most ${max} characters). Nothing was changed.`, {}, { extra: { rule: result.rule, max } });
}
