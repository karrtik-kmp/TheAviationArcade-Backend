import { describe, expect, it } from "vitest";
import { checkMatchingPayload, rankOfMatchingId, rowToMatchingBoard, trimMatchingPayload } from "../src/content/matching-boards.js";

const pairs = (n = 5) => Array.from({ length: n }, (_, i) => ({ left: `FIXTURE Left ${i}`, right: `FIXTURE Right ${i}` }));
const atcPairs = () => Array.from({ length: 5 }, (_, i) => ({ left: `FIXTURE City ${i}`, right: ["AAA", "BBB", "CCC", "DDD", "EEE"][i] as string }));

describe("matching boards: the payload rules", () => {
  it("accepts a 5-pair round for both modules", () => {
    expect(checkMatchingPayload("call-sign-match", { pairs: pairs() })).toEqual([]);
    expect(checkMatchingPayload("atc-match", { pairs: atcPairs() })).toEqual([]);
  });

  it("ASSUMPTION: 5 pairs because the master holds only 5-pair rounds; the 12-02 ruling is unmet", () => {
    for (const n of [4, 6, 10, 15]) expect(checkMatchingPayload("call-sign-match", { pairs: pairs(n) }).join(" "), String(n)).toContain("exactly 5 pairs");
  });

  it("refuses a non-object, a missing list and unknown keys", () => {
    expect(checkMatchingPayload("atc-match", null)).not.toEqual([]);
    expect(checkMatchingPayload("atc-match", {})).toContain("pairs must be a list.");
    expect(checkMatchingPayload("call-sign-match", { pairs: pairs(), extra: 1 }).join(" ")).toContain("unknown key 'extra'");
    expect(checkMatchingPayload("call-sign-match", { pairs: [{ left: "a", right: "b", id: "x" }, ...pairs(4)] }).join(" ")).toContain("unknown key 'id'");
  });

  it("refuses a blank, non-text, untrimmed or over-long side", () => {
    const withLeft = (left: unknown) => ({ pairs: [{ left, right: "FIXTURE R" }, ...pairs(4)] });
    expect(checkMatchingPayload("call-sign-match", withLeft("")).join(" ")).toContain("blank");
    expect(checkMatchingPayload("call-sign-match", withLeft(7)).join(" ")).toContain("must be text");
    expect(checkMatchingPayload("call-sign-match", withLeft(" padded ")).join(" ")).toContain("trimmed");
    expect(checkMatchingPayload("call-sign-match", withLeft("x".repeat(80)))).toEqual([]);
    expect(checkMatchingPayload("call-sign-match", withLeft("x".repeat(81))).join(" ")).toContain("80 characters");
  });

  it("refuses a repeated left or right, compared case-insensitively", () => {
    const base = pairs();
    const dupLeft = [{ left: "FIXTURE LEFT 1", right: "FIXTURE R9" }, ...base.slice(1)];
    expect(checkMatchingPayload("call-sign-match", { pairs: dupLeft }).join(" ")).toContain("left");
    const dupRight = [{ left: "FIXTURE L9", right: "fixture right 1" }, ...base.slice(1)];
    expect(checkMatchingPayload("call-sign-match", { pairs: dupRight }).join(" ")).toContain("right");
  });

  it("ATC right must be three upper-case letters; Call Sign right is free text", () => {
    for (const bad of ["AB", "ABCD", "abc", "A1C", "ÀBC"]) {
      const data = { pairs: [{ left: "FIXTURE City", right: bad }, ...atcPairs().slice(1)] };
      expect(checkMatchingPayload("atc-match", data).join(" "), bad).toContain("IATA");
    }
    expect(checkMatchingPayload("call-sign-match", { pairs: [{ left: "FIXTURE CS", right: "abc" }, ...pairs(4)] })).toEqual([]);
  });

  it("keeps text exactly after trim, accents included", () => {
    const data = trimMatchingPayload({ pairs: [{ left: "  São Paulo ", right: " GRU" }, ...atcPairs().slice(1)] }) as { pairs: { left: string; right: string }[] };
    expect(data.pairs[0]).toEqual({ left: "São Paulo", right: "GRU" });
    expect(checkMatchingPayload("atc-match", data)).toEqual([]);
  });
});

describe("matching boards: ids and board pairs", () => {
  it("the id prefix names the rank, per module", () => {
    expect(rankOfMatchingId("atc-match", "ATM-CK-0001")).toBe("check-airman");
    expect(rankOfMatchingId("call-sign-match", "CSM-CHP-0750")).toBe("chief-pilot");
    expect(rankOfMatchingId("atc-match", "CSM-TRN-0001")).toBeUndefined();
    expect(rankOfMatchingId("call-sign-match", "FIXTURE-TRN-0001")).toBeUndefined();
  });

  it("ASSUMPTION: a pair id is the IATA code (ATC) or the callsign (Call Sign), orientation as stored", () => {
    expect(rowToMatchingBoard("atc-match", { data: { pairs: atcPairs() } })?.[0]).toEqual({ id: "AAA", left: "FIXTURE City 0", right: "AAA" });
    expect(rowToMatchingBoard("call-sign-match", { data: { pairs: pairs() } })?.[1]).toEqual({ id: "FIXTURE Left 1", left: "FIXTURE Left 1", right: "FIXTURE Right 1" });
  });

  it("returns nothing for a row that no longer validates", () => {
    expect(rowToMatchingBoard("atc-match", { data: { pairs: pairs() } })).toBeUndefined();
    expect(rowToMatchingBoard("call-sign-match", { data: null })).toBeUndefined();
  });
});
