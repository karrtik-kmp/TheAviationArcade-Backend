import { describe, expect, it } from "vitest";
import { ApiError } from "../src/common/errors.js";
import { checkForumText, forumText } from "../src/forum/forum-text.js";

// Code points are written as numbers: raw invisible characters in a test file would be unreviewable.
const cp = (...points: number[]) => String.fromCodePoint(...points);
const rule = (raw: string, max = 100, options?: { multiline?: boolean }) => {
  const result = checkForumText(raw, max, options);
  return result.ok ? "ok" : result.rule;
};

describe("forum text rules (G4)", () => {
  it("normalises to NFC, newlines to \\n, tabs to a space, trims, and squeezes 3+ newlines to 2", () => {
    const decomposed = "e" + cp(0x301);
    expect(checkForumText(decomposed, 5)).toEqual({ ok: true, text: "\u00e9".normalize("NFC") });
    expect(checkForumText("  a\r\nb\rc\td\n\n\n\n e  ", 100)).toEqual({ ok: true, text: "a\nb\nc d\n\n e" });
  });

  it("counts code points after NFC: a decomposed accent is one, an emoji is one", () => {
    expect(rule("e" + cp(0x301).repeat(1) + "e" + cp(0x301), 2)).toBe("ok");
    expect(rule(cp(0x1f600).repeat(3), 3)).toBe("ok");
    expect(rule(cp(0x1f600).repeat(4), 3)).toBe("too_long");
    expect(rule("abc", 3)).toBe("ok");
    expect(rule("abcd", 3)).toBe("too_long");
  });

  it("refuses a lone surrogate as invalid_unicode, before anything else", () => {
    expect(rule("a" + cp(0xd800) + "b")).toBe("invalid_unicode");
    expect(rule(cp(0xdc00))).toBe("invalid_unicode");
    expect(rule(cp(0x1f600))).toBe("ok");
  });

  it("refuses NUL, C0 and C1 controls except newline", () => {
    for (const point of [0x00, 0x01, 0x08, 0x0b, 0x0c, 0x1b, 0x1f, 0x7f, 0x80, 0x85, 0x9f]) expect(rule("a" + cp(point) + "b"), `U+${point.toString(16)}`).toBe("bad_characters");
    expect(rule("a\nb")).toBe("ok");
  });

  it("refuses the spoofing, invisible and noncharacter sets, even at the edges where trim would hide them", () => {
    const refused = [
      0xad, 0x61c, 0x180e, 0x200b, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0x2066, 0x2067, 0x2068, 0x2069,
      0xfeff, 0xfff9, 0xfffa, 0xfffb, 0xe0000, 0xe0001, 0xe007f, 0xfdd0, 0xfdef, 0xfffe, 0xffff, 0x1fffe, 0x1ffff, 0x10fffe, 0x10ffff,
    ];
    for (const point of refused) {
      expect(rule("a" + cp(point) + "b"), `middle U+${point.toString(16)}`).toBe("bad_characters");
      expect(rule(cp(point) + "ab"), `edge U+${point.toString(16)}`).toBe("bad_characters");
    }
  });

  it("allows ZWNJ, ZWJ and VS16, and an emoji ZWJ sequence round-trips byte for byte", () => {
    const family = cp(0x1f469, 0x200d, 0x1f469, 0x200d, 0x1f467, 0x200d, 0x1f466);
    const heart = cp(0x2764, 0xfe0f);
    expect(checkForumText(`${family} ${heart}`, 100)).toEqual({ ok: true, text: `${family} ${heart}` });
    const persian = cp(0x645, 0x6cc, 0x200c, 0x62e, 0x648, 0x627, 0x647, 0x645);
    expect(checkForumText(persian, 100)).toEqual({ ok: true, text: persian });
  });

  it("invisible-only text is empty", () => {
    expect(rule("")).toBe("empty");
    expect(rule("   \n\t ")).toBe("empty");
    expect(rule(cp(0x200c, 0x200d, 0xfe0f, 0x2800, 0x3164, 0x115f))).toBe("empty");
    expect(rule(" " + cp(0x2800) + " a")).toBe("ok");
  });

  it("stores HTML and entities byte for byte (no stripping, decoding or escaping)", () => {
    const html = "<script>alert(1)</script> &amp; <b>x</b> https://example.com/a?b=1&c=2";
    expect(checkForumText(html, 200)).toEqual({ ok: true, text: html });
  });

  it("a single-line field refuses a newline", () => {
    expect(rule("two\nlines", 100, { multiline: false })).toBe("bad_characters");
    expect(rule("one line", 100, { multiline: false })).toBe("ok");
  });

  it("forumText throws 422 forum_text_invalid with extra.rule and extra.max", () => {
    try {
      forumText("abcd", 3);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      const e = error as ApiError;
      expect([e.status, e.code, e.extra]).toEqual([422, "forum_text_invalid", { extra: { rule: "too_long", max: 3 } }]);
    }
    expect(forumText("  ok  ", 3)).toBe("ok");
  });
});
