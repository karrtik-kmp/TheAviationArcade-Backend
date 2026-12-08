import { describe, expect, it } from "vitest";
import { ApiError } from "../src/common/errors.js";
import {
  decodeSearchCursor,
  encodeSearchCursor,
  parseSearchLimit,
  parseSearchTarget,
  playerSearchQuery,
  prefixDigest,
} from "../src/admin/players/player-search.js";

// T14 (docs/plans/player-search.md): the pure parts of the staff player search.

const PROJECT = "demo-airplane-games";
const refused = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).status).toBe(400);
    return true;
  }
  return false;
};

describe("q normalisation", () => {
  it("upper-cases and trims a Callsign prefix", () => {
    expect(parseSearchTarget("  ace ", PROJECT)).toEqual({ kind: "prefix", prefix: "ACE" });
  });
  it.each(["AC", "A".repeat(17), "AB_C", "AB C", "ÄCE", "a@b.co", "ßßß", "ACE%", "AC_"])("refuses %j", (q) => {
    expect(refused(() => parseSearchTarget(q, PROJECT))).toBe(true);
  });
  it("accepts 16 characters and 3 characters", () => {
    expect(parseSearchTarget("a".repeat(16), PROJECT)).toEqual({ kind: "prefix", prefix: "A".repeat(16) });
    expect(parseSearchTarget("abc", PROJECT)).toEqual({ kind: "prefix", prefix: "ABC" });
  });
});

describe("q as a principal", () => {
  it("selects the exact lookup for our project", () => {
    const principal = `firebase:${PROJECT}:uid-1`;
    expect(parseSearchTarget(principal, PROJECT)).toEqual({ kind: "principal", principal });
  });
  it("refuses another project's principal", () => {
    expect(refused(() => parseSearchTarget("firebase:other-project:uid-1", PROJECT))).toBe(true);
  });
  it.each(["", "a:b", "a/b", "a\u0000b", "a\nb", "x".repeat(129)])("refuses a uid of %j", (uid) => {
    expect(refused(() => parseSearchTarget(`firebase:${PROJECT}:${uid}`, PROJECT))).toBe(true);
  });
  it("ASSUMPTION: a bare Firebase uid is not accepted (Q2)", () => {
    expect(refused(() => parseSearchTarget("uid-with-dashes-1", PROJECT))).toBe(true);
  });
});

describe("the strict query", () => {
  it("accepts q alone and q with cursor and limit", () => {
    expect(playerSearchQuery.safeParse({ q: "ace" }).success).toBe(true);
    expect(playerSearchQuery.safeParse({ q: "ace", cursor: "abc_-", limit: "10" }).success).toBe(true);
  });
  it.each([
    ["an unknown key", { q: "ace", email: "a@b.co" }],
    ["a repeated key", { q: ["ace", "ace"] }],
    ["an empty q", { q: "" }],
    ["no q", {}],
    ["a bad limit", { q: "ace", limit: "1x" }],
    ["a long limit", { q: "ace", limit: "1000" }],
    ["a bad cursor", { q: "ace", cursor: "no spaces" }],
  ])("refuses %s", (_name, query) => {
    expect(playerSearchQuery.safeParse(query).success).toBe(false);
  });
  it("limit is 1 to 100, default 25", () => {
    expect(parseSearchLimit(undefined)).toBe(25);
    expect(parseSearchLimit("100")).toBe(100);
    for (const bad of ["0", "101", "000"]) expect(refused(() => parseSearchLimit(bad)), bad).toBe(true);
  });
});

describe("cursors", () => {
  const digest = prefixDigest("ACE");
  it("round-trips", () => {
    expect(decodeSearchCursor(encodeSearchCursor("ACEHIGH", digest), digest)).toBe("ACEHIGH");
  });
  it("is refused under a different q, accepted for the same normalised q", () => {
    const cursor = encodeSearchCursor("ACEHIGH", digest);
    expect(decodeSearchCursor(cursor, prefixDigest("ACEP"))).toBeUndefined();
    expect(parseSearchTarget("ace", PROJECT)).toEqual({ kind: "prefix", prefix: "ACE" });
  });
  it("is refused in a non-canonical spelling or with a bad shape", () => {
    const cursor = encodeSearchCursor("ACEHIGH", digest);
    expect(decodeSearchCursor(`${cursor}=`, digest)).toBeUndefined();
    expect(decodeSearchCursor(Buffer.from(`pl1.acehigh.${digest}`).toString("base64url"), digest)).toBeUndefined();
    expect(decodeSearchCursor(Buffer.from(`pl1.AB.${digest}`).toString("base64url"), digest)).toBeUndefined();
    expect(decodeSearchCursor("garbage", digest)).toBeUndefined();
  });
});
