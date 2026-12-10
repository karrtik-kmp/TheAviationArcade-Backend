import { describe, expect, it } from "vitest";
import {
  AD_CLOCK_AHEAD_MINUTES,
  AD_OFFSET_TOLERANCE_MINUTES,
  AD_REWARD_HINTS_PER_DAY,
  AD_REWARD_HINTS_PER_EVENT,
  AD_REWARDS_PER_24H,
  adEventTime,
  adLocalDate,
  adRewardOutcome,
  adRewardsRemaining,
  levelPlaySignature,
  levelPlaySignatureMatches,
  parseClaimedOffset,
  parseLevelPlayTimestamp,
  resolveAdOffset,
} from "../src/rules/ad-rewards.js";

// T32 S1a (docs/plans/rewarded-ad-hint.md): the pure rules. The golden vectors were computed once, independently of the helper, with
// Python's hashlib over the literal concatenation; a bug in levelPlaySignature cannot hide behind a test that calls it twice.

const KEY = "golden-test-key-0123456789";
const FIELDS = { timestamp: "202612091030", eventId: "evt_abc123", appUserId: "0123456789abcdef0123456789abcdef", rewards: "1" };
// md5("202612091030" + "evt_abc123" + "0123456789abcdef0123456789abcdef" + "1" + "golden-test-key-0123456789")
const GOLDEN = "da92dc4b316d5b48d4c2ec54e7a4c154";
// The same with appUserId = "01234567-89ab-cdef-0123-456789abcdef" (hyphenated: a different string, a different signature).
const GOLDEN_HYPHENATED = "0cca6db1d9a080e728a7f33cdabda2ed";

describe("levelPlaySignature", () => {
  it("matches the independent md5 golden vector (field order, no separator)", () => {
    expect(levelPlaySignature(FIELDS, KEY)).toBe(GOLDEN);
  });

  it("swapping two fields changes it", () => {
    expect(levelPlaySignature({ ...FIELDS, eventId: FIELDS.appUserId, appUserId: FIELDS.eventId }, KEY)).not.toBe(GOLDEN);
  });

  it("hashes rewards as the raw string: '1' and '01' differ", () => {
    expect(levelPlaySignature({ ...FIELDS, rewards: "01" }, KEY)).not.toBe(GOLDEN);
  });

  it("the hyphenated and unhyphenated appUserId forms each verify only against their own string", () => {
    const hyphenated = { ...FIELDS, appUserId: "01234567-89ab-cdef-0123-456789abcdef" };
    expect(levelPlaySignature(hyphenated, KEY)).toBe(GOLDEN_HYPHENATED);
    expect(levelPlaySignatureMatches(hyphenated, KEY, GOLDEN_HYPHENATED)).toBe(true);
    expect(levelPlaySignatureMatches(hyphenated, KEY, GOLDEN)).toBe(false);
    expect(levelPlaySignatureMatches(FIELDS, KEY, GOLDEN)).toBe(true);
    expect(levelPlaySignatureMatches(FIELDS, KEY, GOLDEN_HYPHENATED)).toBe(false);
  });
});

describe("levelPlaySignatureMatches", () => {
  it("accepts the signature in either case and refuses a wrong key", () => {
    expect(levelPlaySignatureMatches(FIELDS, KEY, GOLDEN.toUpperCase())).toBe(true);
    expect(levelPlaySignatureMatches(FIELDS, "another-key-0123456789", GOLDEN)).toBe(false);
  });

  it("refuses a wrong-length or non-hex signature without throwing", () => {
    for (const bad of ["", "abc", GOLDEN.slice(1), `${GOLDEN}0`, "z".repeat(32), `${GOLDEN.slice(0, 31)}g`, " ".repeat(32)]) {
      expect(levelPlaySignatureMatches(FIELDS, KEY, bad), bad).toBe(false);
    }
  });

  it("an altered field refuses", () => {
    expect(levelPlaySignatureMatches({ ...FIELDS, rewards: "2" }, KEY, GOLDEN)).toBe(false);
    expect(levelPlaySignatureMatches({ ...FIELDS, eventId: "evt_abc124" }, KEY, GOLDEN)).toBe(false);
  });
});

describe("parseLevelPlayTimestamp", () => {
  it("ASSUMPTION: the callback timestamp is UTC", () => {
    expect(parseLevelPlayTimestamp("202612092359")?.toISOString()).toBe("2026-12-09T23:59:00.000Z");
  });

  it("refuses an invalid month, day, hour, minute or length", () => {
    for (const bad of ["202613011200", "202602301200", "202612012400", "202612011260", "20261201120", "2026120112000", "2026-12-01 12", "abcdefghijkl", ""]) {
      expect(parseLevelPlayTimestamp(bad), bad).toBeNull();
    }
    expect(parseLevelPlayTimestamp("202402291200")?.toISOString()).toBe("2024-02-29T12:00:00.000Z"); // a real leap day
    expect(parseLevelPlayTimestamp("202502291200")).toBeNull();
  });
});

describe("adEventTime", () => {
  const now = new Date("2026-12-09T10:00:00.000Z");
  it("keeps an earlier or slightly later time and replaces one more than 15 minutes ahead with the database clock", () => {
    expect(AD_CLOCK_AHEAD_MINUTES).toBe(15);
    const earlier = new Date("2026-12-02T10:00:00.000Z");
    expect(adEventTime(earlier, now)).toEqual({ at: earlier, clockAhead: false });
    const edge = new Date(now.getTime() + 15 * 60_000);
    expect(adEventTime(edge, now)).toEqual({ at: edge, clockAhead: false });
    expect(adEventTime(new Date(edge.getTime() + 1), now)).toEqual({ at: now, clockAhead: true });
  });
});

describe("parseClaimedOffset and resolveAdOffset", () => {
  it("parses only a plain integer inside -720..840", () => {
    expect(parseClaimedOffset("330")).toBe(330);
    expect(parseClaimedOffset("-720")).toBe(-720);
    expect(parseClaimedOffset("840")).toBe(840);
    for (const bad of [undefined, "", "900", "-721", "841", "abc", "1.5", "+5", " 5", "5 ", "0x10", "00000"]) expect(parseClaimedOffset(bad), String(bad)).toBeUndefined();
  });

  it("ASSUMPTION: 15 minutes is the offset tolerance", () => {
    expect(AD_OFFSET_TOLERANCE_MINUTES).toBe(15);
    expect(resolveAdOffset(-285, -300)).toBe(-285); // 15 apart: the claim stands
    expect(resolveAdOffset(-284, -300)).toBe(-300); // 16 apart: the last Trip offset wins
    expect(resolveAdOffset(-315, -300)).toBe(-315);
    expect(resolveAdOffset(-316, -300)).toBe(-300);
  });

  it("claim 840 against a Trip at -300 uses the Trip offset; no claim uses the Trip; neither is UTC; a claim alone stands", () => {
    expect(resolveAdOffset(840, -300)).toBe(-300);
    expect(resolveAdOffset(undefined, -300)).toBe(-300);
    expect(resolveAdOffset(330, null)).toBe(330);
    expect(resolveAdOffset(undefined, null)).toBe(0);
  });
});

describe("adLocalDate", () => {
  it("follows the offset around midnight (-720, 0, +330, +840)", () => {
    const at = (iso: string) => new Date(iso);
    // 2026-12-09T23:45Z at each offset.
    expect(adLocalDate(at("2026-12-09T23:45:00Z"), -720)).toBe("2026-12-09");
    expect(adLocalDate(at("2026-12-09T23:45:00Z"), 0)).toBe("2026-12-09");
    expect(adLocalDate(at("2026-12-09T23:45:00Z"), 330)).toBe("2026-12-10");
    expect(adLocalDate(at("2026-12-09T23:45:00Z"), 840)).toBe("2026-12-10");
    // 2026-12-10T00:15Z.
    expect(adLocalDate(at("2026-12-10T00:15:00Z"), -720)).toBe("2026-12-09");
    expect(adLocalDate(at("2026-12-10T00:15:00Z"), 0)).toBe("2026-12-10");
    expect(adLocalDate(at("2026-12-10T11:59:00Z"), -720)).toBe("2026-12-09");
    expect(adLocalDate(at("2026-12-10T12:00:00Z"), -720)).toBe("2026-12-10");
  });
});

describe("the cap", () => {
  it("MG-ADS-07: +1 per event, 2 per day, 4 in any 24 hours", () => {
    expect([AD_REWARD_HINTS_PER_EVENT, AD_REWARD_HINTS_PER_DAY, AD_REWARDS_PER_24H]).toEqual([1, 2, 4]);
  });

  it("remaining is the smaller allowance and never negative", () => {
    expect(adRewardsRemaining(0, 0)).toBe(2);
    expect(adRewardsRemaining(1, 1)).toBe(1);
    expect(adRewardsRemaining(2, 2)).toBe(0);
    expect(adRewardsRemaining(0, 4)).toBe(0); // the 24 hour backstop bites although today is empty
    expect(adRewardsRemaining(0, 3)).toBe(1);
    expect(adRewardsRemaining(5, 9)).toBe(0);
  });

  it("grants while any allowance remains, else caps", () => {
    expect(adRewardOutcome(0, 0)).toBe("granted");
    expect(adRewardOutcome(1, 3)).toBe("granted");
    expect(adRewardOutcome(2, 2)).toBe("capped");
    expect(adRewardOutcome(1, 4)).toBe("capped");
  });
});
