import { describe, expect, it } from "vitest";
import {
  activeRankFor,
  certifiedRankFor,
  isPleasureCruise,
  nextRankFor,
  RANK_THRESHOLDS,
} from "../src/rules/ranks.js";
import { HINTS_PER_ROUND, MILES_HINT_PACK, STARTER_HINTS } from "../src/rules/hints.js";
import { bankRound } from "../src/rules/banking.js";
import type { BankInput, BankState } from "../src/rules/banking.js";
import { hasFirstClassPass } from "../src/rules/first-class.js";
import {
  nextPerfectStreak,
  PERFECT_TRIP_BONUS_MILES,
  PERFECT_TRIP_BONUS_STATUS_POINTS,
  scoreRound,
} from "../src/rules/scoring.js";
import type { RoundInput } from "../src/rules/scoring.js";
import { perfectTripBonus } from "../src/rules/trips.js";
import type { FlightFact } from "../src/rules/trips.js";

// Test names mirror the Unity ScoreCalculatorTests so a spec ruling breaks the same-named test in both.
function round(overrides: Partial<RoundInput> = {}): RoundInput {
  return {
    finished: true,
    errorCount: 0,
    usedHint: false,
    timeRemainingFraction: 0.2,
    perfectStreak: 0,
    firstClassPass: false,
    pleasureCruise: false,
    ...overrides,
  };
}

describe("scoreRound", () => {
  it("perfect completion with no speed bonus awards 50/50", () => {
    expect(scoreRound(round())).toMatchObject({ completion: "perfect", statusPoints: 50, miles: 50 });
  });

  it("errors downgrade the award to standard completion", () => {
    expect(scoreRound(round({ errorCount: 3 }))).toMatchObject({
      completion: "standard",
      statusPoints: 30,
      miles: 30,
    });
  });

  it("using a hint forfeits perfect completion even with zero errors", () => {
    expect(scoreRound(round({ usedHint: true })).completion).toBe("standard");
  });

  it("ASSUMPTION: speed bonus is additive with the completion award", () => {
    expect(scoreRound(round({ timeRemainingFraction: 0.6 }))).toMatchObject({
      speedBonus: true,
      statusPoints: 70,
      miles: 70,
    });
  });

  it("speed bonus needs strictly more than half the clock", () => {
    expect(scoreRound(round({ timeRemainingFraction: 0.5 })).speedBonus).toBe(false);
  });

  it("streak awards miles only, never status points", () => {
    expect(scoreRound(round({ perfectStreak: 2 }))).toMatchObject({
      streakMiles: 10,
      statusPoints: 50,
      miles: 60,
    });
  });

  it("streak miles cap at 25", () => {
    expect(scoreRound(round({ perfectStreak: 40 })).streakMiles).toBe(25);
  });

  it("first class pass applies a 50 percent multiplier", () => {
    expect(scoreRound(round({ firstClassPass: true }))).toMatchObject({ statusPoints: 75, miles: 75 });
  });

  it("Pleasure cruise caps the base payout at 10 and the streak is added after", () => {
    expect(
      scoreRound(round({ pleasureCruise: true, timeRemainingFraction: 0.9, perfectStreak: 5 })),
    ).toMatchObject({
      statusPoints: 10,
      miles: 35,
    });
  });

  it("Pleasure cruise cap is applied before the first class multiplier", () => {
    expect(scoreRound(round({ pleasureCruise: true, firstClassPass: true }))).toMatchObject({
      statusPoints: 15,
      miles: 15,
    });
  });

  it("ten perfect games with speed bonus match the spec's worked example", () => {
    let statusPoints = 0;
    for (let i = 0; i < 10; i++) {
      statusPoints += scoreRound(round({ timeRemainingFraction: 0.9 })).statusPoints;
    }
    expect(statusPoints).toBe(700);
  });

  it("ASSUMPTION: an unfinished round pays nothing and breaks the perfect streak", () => {
    const award = scoreRound(round({ finished: false, perfectStreak: 4, timeRemainingFraction: 0.9 }));
    expect(award).toMatchObject({ completion: "unfinished", statusPoints: 0, miles: 0, streakMiles: 0 });
    expect(nextPerfectStreak(4, award.completion)).toBe(0);
  });

  it("only a perfect completion extends the streak", () => {
    expect(nextPerfectStreak(2, "perfect")).toBe(3);
    expect(nextPerfectStreak(2, "standard")).toBe(0);
  });
});

describe("scoreRound edge cases", () => {
  it("The streak bonus is added after the first class multiplier", () => {
    // 30 x1.5 = 45 SP and Miles, then + 5 streak = 50.
    expect(scoreRound(round({ errorCount: 1, perfectStreak: 1, firstClassPass: true }))).toMatchObject({
      completion: "standard",
      statusPoints: 45,
      miles: 50,
    });
  });

  it("The streak bonus is added after the pleasure cruise cap", () => {
    expect(scoreRound(round({ perfectStreak: 3, pleasureCruise: true }))).toMatchObject({
      streakMiles: 15,
      statusPoints: 10,
      miles: 25,
    });
  });

  it("The first class multiplier does not apply to the streak bonus", () => {
    expect(scoreRound(round({ perfectStreak: 2, firstClassPass: true }))).toMatchObject({
      streakMiles: 10,
      statusPoints: 75,
      miles: 85,
    });
  });

  it("Cap then first class then streak in one round", () => {
    expect(scoreRound(round({ perfectStreak: 5, pleasureCruise: true, firstClassPass: true }))).toMatchObject({
      streakMiles: 25,
      statusPoints: 15,
      miles: 40,
    });
  });

  it("The base payout is unchanged without a pass or a streak", () => {
    expect(scoreRound(round({ timeRemainingFraction: 0.9 }))).toMatchObject({ statusPoints: 70, miles: 70 });
    expect(scoreRound(round({ errorCount: 1 }))).toMatchObject({ statusPoints: 30, miles: 30 });
  });

  it("Pleasure cruise without a streak pays 10 and 10", () => {
    expect(scoreRound(round({ pleasureCruise: true }))).toMatchObject({ statusPoints: 10, miles: 10 });
  });
});

describe("perfectTripBonus", () => {
  const flight = (over: Partial<FlightFact> = {}): FlightFact => ({
    correct: true,
    perfect: true,
    hintUsed: false,
    ...over,
  });
  const trip = (n = 10, over: Partial<FlightFact> = {}) => Array.from({ length: n }, () => flight(over));

  it("A perfect trip pays 1000 status points and 1000 miles", () => {
    expect(PERFECT_TRIP_BONUS_STATUS_POINTS).toBe(1000);
    expect(PERFECT_TRIP_BONUS_MILES).toBe(1000);
    expect(perfectTripBonus(trip(), false)).toEqual({ statusPoints: 1000, miles: 1000 });
  });

  it("A perfect trip bonus gets the first class multiplier", () => {
    expect(perfectTripBonus(trip(), true)).toEqual({ statusPoints: 1500, miles: 1500 });
  });

  it("A hint breaks the perfect trip bonus", () => {
    const flights = [...trip(9), flight({ perfect: false, hintUsed: true })];
    expect(perfectTripBonus(flights, false)).toBeNull();
  });

  it("An error breaks the perfect trip bonus", () => {
    const flights = [...trip(9), flight({ perfect: false })];
    expect(perfectTripBonus(flights, true)).toBeNull();
  });

  it("An unfinished flight breaks the perfect trip bonus", () => {
    const flights = [...trip(9), flight({ correct: false, perfect: false })];
    expect(perfectTripBonus(flights, false)).toBeNull();
  });

  it("The perfect trip bonus ignores pleasure cruise", () => {
    // The function has no Pleasure Cruise input: the 10-point Round cap never reaches the Trip bonus.
    expect(perfectTripBonus(trip(), false)).toEqual({ statusPoints: 1000, miles: 1000 });
  });

  it("The perfect trip bonus does not need the speed bonus", () => {
    // FlightFact carries no timing; perfect Rounds scored with no speed bonus still earn it.
    expect(scoreRound(round()).speedBonus).toBe(false);
    expect(perfectTripBonus(trip(), false)).not.toBeNull();
  });

  it("needs exactly ten flights", () => {
    expect(perfectTripBonus(trip(9), false)).toBeNull();
    expect(perfectTripBonus(trip(11), false)).toBeNull();
    expect(perfectTripBonus([], false)).toBeNull();
  });
});

describe("ranks", () => {
  it("certified rank follows the status point thresholds", () => {
    expect(certifiedRankFor(0)).toBe("trainee");
    expect(certifiedRankFor(9_999)).toBe("trainee");
    expect(certifiedRankFor(10_000)).toBe("first-officer");
    expect(certifiedRankFor(50_000)).toBe("captain");
    expect(certifiedRankFor(100_000)).toBe("check-airman");
  });

  it("chief pilot is certified at 400,000 SP", () => {
    expect(RANK_THRESHOLDS["chief-pilot"]).toBe(400_000);
    expect(certifiedRankFor(399_999)).toBe("check-airman");
    expect(certifiedRankFor(400_000)).toBe("chief-pilot");
  });

  it("next rank reports the following threshold, and none at the top", () => {
    expect(nextRankFor(12_000)).toEqual({ rank: "captain", statusPoints: 50_000 });
    expect(nextRankFor(250_000)).toEqual({ rank: "chief-pilot", statusPoints: 400_000 });
    expect(nextRankFor(450_000)).toBeNull();
  });

  it("active rank defaults to certified when none is stored", () => {
    expect(activeRankFor(60_000, null)).toBe("captain");
  });

  it("a stored active rank above certified is clamped to certified", () => {
    expect(activeRankFor(0, "chief-pilot")).toBe("trainee");
    expect(activeRankFor(60_000, "not-a-rank")).toBe("captain");
  });
});

describe("hints", () => {
  it("a new player starts with five hints (Unity HintBank.StarterHints)", () => {
    expect(STARTER_HINTS).toBe(5);
  });

  it("a Round allows one hint (Unity TripProfiles.Hints)", () => {
    expect(HINTS_PER_ROUND).toBe(1);
  });

  it("the Miles hint pack is 10 hints for 5,000 Miles (client ruling CF-53, Unity MilesHintPack)", () => {
    expect(MILES_HINT_PACK).toEqual({ hints: 10, priceMiles: 5000 });
  });
});

describe("isPleasureCruise", () => {
  it("is Active Rank below Certified Rank (Unity PilotProgression.IsPleasureCruise)", () => {
    expect(isPleasureCruise("captain", "first-officer")).toBe(true);
    expect(isPleasureCruise("captain", "captain")).toBe(false);
    expect(isPleasureCruise("trainee", "trainee")).toBe(false);
  });
});

describe("hasFirstClassPass", () => {
  const now = new Date("2026-10-29T12:00:00Z");
  it("ASSUMPTION: applies strictly before it expires; a pass expiring exactly at now does not apply", () => {
    expect(hasFirstClassPass(new Date(now.getTime() + 1), now)).toBe(true);
    expect(hasFirstClassPass(new Date(now.getTime()), now)).toBe(false);
    expect(hasFirstClassPass(new Date(now.getTime() - 1), now)).toBe(false);
    expect(hasFirstClassPass(null, now)).toBe(false);
  });
});

describe("bankRound", () => {
  const now = new Date("2026-10-29T12:00:00Z");
  const state = (o: Partial<BankState> = {}): BankState => ({ statusPoints: 0, perfectStreak: 0, firstClassUntil: null, ...o });
  const input = (o: Partial<BankInput> = {}): BankInput => ({
    finished: true,
    errorCount: 0,
    usedHint: false,
    timeRemainingFraction: 0.2,
    pleasureCruise: false,
    hintPaid: false,
    ...o,
  });

  it("a perfect Round extends the streak and pays the scored award", () => {
    const r = bankRound(state({ perfectStreak: 2 }), input(), now);
    expect(r.award).toMatchObject({ completion: "perfect", statusPoints: 50, miles: 60, streakMiles: 10 });
    expect(r.streak).toBe(3);
    expect(r.promotion).toBeNull();
  });

  it("ASSUMPTION: a paid hint cannot be hidden: hintPaid true with usedHint false gives Standard and resets the streak", () => {
    const r = bankRound(state({ perfectStreak: 4 }), input({ usedHint: false, hintPaid: true }), now);
    expect(r.usedHint).toBe(true);
    expect(r.award.completion).toBe("standard");
    expect(r.award.statusPoints).toBe(30);
    expect(r.streak).toBe(0);
  });

  it("a claimed but unpaid hint lowers the award only", () => {
    const r = bankRound(state(), input({ usedHint: true, hintPaid: false }), now);
    expect(r.usedHint).toBe(true);
    expect(r.award.completion).toBe("standard");
    expect(r.balanceDelta).toEqual({ statusPoints: 30, miles: 30 });
  });

  it("no hint paid or claimed reports usedHint false", () => {
    expect(bankRound(state(), input(), now).usedHint).toBe(false);
  });

  it("errors give Standard and reset the streak", () => {
    const r = bankRound(state({ perfectStreak: 3 }), input({ errorCount: 1 }), now);
    expect(r.award.completion).toBe("standard");
    expect(r.streak).toBe(0);
  });

  it("unfinished pays 0 and resets the streak", () => {
    const r = bankRound(state({ perfectStreak: 3 }), input({ finished: false }), now);
    expect(r.award).toMatchObject({ completion: "unfinished", statusPoints: 0, miles: 0, streakMiles: 0 });
    expect(r.balanceDelta).toEqual({ statusPoints: 0, miles: 0 });
    expect(r.streak).toBe(0);
    expect(r.promotion).toBeNull();
  });

  it("pleasureCruise passes through to the cap and the award", () => {
    const r = bankRound(state(), input({ pleasureCruise: true, timeRemainingFraction: 0.9 }), now);
    expect(r.award).toMatchObject({ pleasureCruise: true, statusPoints: 10, miles: 10 });
    expect(bankRound(state(), input(), now).award.pleasureCruise).toBe(false);
  });

  it("an active First Class Pass multiplies the award (after the Pleasure Cruise cap) and is reported", () => {
    const until = new Date(now.getTime() + 1000);
    const r = bankRound(state({ firstClassUntil: until }), input(), now);
    expect(r.award).toMatchObject({ firstClassPass: true, statusPoints: 75, miles: 75 });
    const capped = bankRound(state({ firstClassUntil: until }), input({ pleasureCruise: true }), now);
    expect(capped.award).toMatchObject({ firstClassPass: true, statusPoints: 15, miles: 15 });
  });

  it("ASSUMPTION: a pass expiring exactly at now does not apply", () => {
    const r = bankRound(state({ firstClassUntil: new Date(now.getTime()) }), input(), now);
    expect(r.award.firstClassPass).toBe(false);
    expect(r.award.statusPoints).toBe(50);
  });

  it("promotion at exactly 10,000 SP: 9,970 + 30 and 9,990 + 10 promote trainee -> first-officer; 9,969 + 30 and 9,980 + 10 do not", () => {
    // Standard completion with the speed bonus pays 30 + 20 = 50; use a Pleasure Cruise cap for exact amounts.
    const up = bankRound(state({ statusPoints: 9_990 }), input({ pleasureCruise: true }), now);
    expect(up.balanceDelta.statusPoints).toBe(10);
    expect(up.promotion).toEqual({ from: "trainee", to: "first-officer" });
    const short = bankRound(state({ statusPoints: 9_980 }), input({ pleasureCruise: true, errorCount: 1 }), now);
    expect(short.balanceDelta.statusPoints).toBe(10);
    expect(short.promotion).toBeNull();
    const exact = bankRound(state({ statusPoints: 9_970 }), input({ errorCount: 1 }), now);
    expect(exact.balanceDelta.statusPoints).toBe(30);
    expect(exact.promotion).toEqual({ from: "trainee", to: "first-officer" });
    expect(bankRound(state({ statusPoints: 9_969 }), input({ errorCount: 1 }), now).promotion).toBeNull();
  });

  it("promotion spans the rank it lands in, not just one step", () => {
    const r = bankRound(state({ statusPoints: 49_980 }), input(), now);
    expect(r.promotion).toEqual({ from: "first-officer", to: "captain" });
  });

  it("balanceDelta equals the award's SP and Miles", () => {
    const r = bankRound(state({ perfectStreak: 5, firstClassUntil: new Date(now.getTime() + 1) }), input({ timeRemainingFraction: 0.9 }), now);
    expect(r.balanceDelta).toEqual({ statusPoints: r.award.statusPoints, miles: r.award.miles });
  });
});
