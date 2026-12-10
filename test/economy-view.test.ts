import { describe, expect, it } from "vitest";
import { economyView } from "../src/admin/economy-view.js";
import { AD_REWARD_HINTS_PER_DAY, AD_REWARD_HINTS_PER_EVENT, AD_REWARDS_PER_24H } from "../src/rules/ad-rewards.js";
import { MAX_FLIGHTS_AT_OWN_RANK, MAX_FLIGHTS_PER_AIRPORT } from "../src/rules/catalog.js";
import { HINTS_PER_ROUND, MILES_HINT_PACK, STARTER_HINTS } from "../src/rules/hints.js";
import { RANKS, RANK_THRESHOLDS } from "../src/rules/ranks.js";
import * as scoring from "../src/rules/scoring.js";
import { DAYS_PER_HINT, FLIGHTS_PER_TRIP, MEMBER_HINTS_PER_DAY, TRIPS_PER_HINT, TRIPS_PER_HINT_MEMBER } from "../src/rules/trips.js";

describe("economyView", () => {
  it("is identity-equal to the rule constants", () => {
    const view = economyView();
    expect(view.format).toBe("economy.v1");
    expect(view.scoring).toEqual({
      perfectCompletionStatusPoints: scoring.PERFECT_COMPLETION,
      standardCompletionStatusPoints: scoring.STANDARD_COMPLETION,
      speedBonusStatusPoints: scoring.SPEED_BONUS,
      streakMilesPerPerfectRound: scoring.STREAK_MILES_PER_ROUND,
      streakMilesCap: scoring.STREAK_MILES_CAP,
      firstClassMultiplier: scoring.FIRST_CLASS_MULTIPLIER,
      pleasureCruiseCapPerRound: scoring.PLEASURE_CRUISE_CAP,
      perfectTripBonusStatusPoints: scoring.PERFECT_TRIP_BONUS_STATUS_POINTS,
      perfectTripBonusMiles: scoring.PERFECT_TRIP_BONUS_MILES,
    });
    expect(view.ranks.map((r) => r.rank)).toEqual([...RANKS]);
    for (const { rank, minStatusPoints } of view.ranks) expect(minStatusPoints).toBe(RANK_THRESHOLDS[rank]);
    expect(view.hints).toEqual({ starterHints: STARTER_HINTS, hintsPerRound: HINTS_PER_ROUND, milesHintPackHints: MILES_HINT_PACK.hints, milesHintPackPriceMiles: MILES_HINT_PACK.priceMiles });
    expect(view.trips).toEqual({
      flightsPerTrip: FLIGHTS_PER_TRIP,
      tripsPerEarnedHint: TRIPS_PER_HINT,
      tripsPerEarnedHintWithPass: TRIPS_PER_HINT_MEMBER,
      daysPerEarnedHint: DAYS_PER_HINT,
      memberHintsPerDay: MEMBER_HINTS_PER_DAY,
    });
    expect([view.trips.tripsPerEarnedHintWithPass, view.trips.memberHintsPerDay]).toEqual([2, 1]);
    expect(view.adRewards).toEqual({ hintsPerEvent: AD_REWARD_HINTS_PER_EVENT, hintsPerDay: AD_REWARD_HINTS_PER_DAY, maxPer24Hours: AD_REWARDS_PER_24H });
    expect([view.adRewards.hintsPerEvent, view.adRewards.hintsPerDay, view.adRewards.maxPer24Hours]).toEqual([1, 2, 4]);
    expect(view.dealing).toEqual({ maxFlightsAtOwnRank: MAX_FLIGHTS_AT_OWN_RANK, maxFlightsPerAirport: MAX_FLIGHTS_PER_AIRPORT });
  });
});
