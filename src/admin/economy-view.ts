import { AD_REWARD_HINTS_PER_DAY, AD_REWARD_HINTS_PER_EVENT, AD_REWARDS_PER_24H } from "../rules/ad-rewards.js";
import { MAX_FLIGHTS_AT_OWN_RANK, MAX_FLIGHTS_PER_AIRPORT } from "../rules/catalog.js";
import { MILES_HINT_PACK, HINTS_PER_ROUND, STARTER_HINTS } from "../rules/hints.js";
import { RANKS, RANK_THRESHOLDS, type Rank } from "../rules/ranks.js";
import {
  FIRST_CLASS_MULTIPLIER,
  PERFECT_COMPLETION,
  PERFECT_TRIP_BONUS_MILES,
  PERFECT_TRIP_BONUS_STATUS_POINTS,
  PLEASURE_CRUISE_CAP,
  SPEED_BONUS,
  STANDARD_COMPLETION,
  STREAK_MILES_CAP,
  STREAK_MILES_PER_ROUND,
} from "../rules/scoring.js";
import { DAYS_PER_HINT, FLIGHTS_PER_TRIP, MEMBER_HINTS_PER_DAY, TRIPS_PER_HINT, TRIPS_PER_HINT_MEMBER } from "../rules/trips.js";

/** The read-only economy settings shown on the Admin (OI-09). Built only from the rule constants, never from copied literals. */
export type EconomySettings = {
  readonly format: "economy.v1";
  readonly scoring: {
    readonly perfectCompletionStatusPoints: number;
    readonly standardCompletionStatusPoints: number;
    readonly speedBonusStatusPoints: number;
    readonly streakMilesPerPerfectRound: number;
    readonly streakMilesCap: number;
    readonly firstClassMultiplier: number;
    readonly pleasureCruiseCapPerRound: number;
    readonly perfectTripBonusStatusPoints: number;
    readonly perfectTripBonusMiles: number;
  };
  readonly ranks: readonly { readonly rank: Rank; readonly minStatusPoints: number }[];
  readonly hints: {
    readonly starterHints: number;
    readonly hintsPerRound: number;
    readonly milesHintPackHints: number;
    readonly milesHintPackPriceMiles: number;
  };
  readonly trips: {
    readonly flightsPerTrip: number;
    readonly tripsPerEarnedHint: number;
    readonly tripsPerEarnedHintWithPass: number;
    readonly daysPerEarnedHint: number;
    readonly memberHintsPerDay: number;
  };
  readonly adRewards: {
    readonly hintsPerEvent: number;
    readonly hintsPerDay: number;
    readonly maxPer24Hours: number;
  };
  readonly dealing: {
    readonly maxFlightsAtOwnRank: number;
    readonly maxFlightsPerAirport: number;
  };
};

export function economyView(): EconomySettings {
  return {
    format: "economy.v1",
    scoring: {
      perfectCompletionStatusPoints: PERFECT_COMPLETION,
      standardCompletionStatusPoints: STANDARD_COMPLETION,
      speedBonusStatusPoints: SPEED_BONUS,
      streakMilesPerPerfectRound: STREAK_MILES_PER_ROUND,
      streakMilesCap: STREAK_MILES_CAP,
      firstClassMultiplier: FIRST_CLASS_MULTIPLIER,
      pleasureCruiseCapPerRound: PLEASURE_CRUISE_CAP,
      perfectTripBonusStatusPoints: PERFECT_TRIP_BONUS_STATUS_POINTS,
      perfectTripBonusMiles: PERFECT_TRIP_BONUS_MILES,
    },
    ranks: RANKS.map((rank) => ({ rank, minStatusPoints: RANK_THRESHOLDS[rank] })),
    hints: {
      starterHints: STARTER_HINTS,
      hintsPerRound: HINTS_PER_ROUND,
      milesHintPackHints: MILES_HINT_PACK.hints,
      milesHintPackPriceMiles: MILES_HINT_PACK.priceMiles,
    },
    trips: {
      flightsPerTrip: FLIGHTS_PER_TRIP,
      tripsPerEarnedHint: TRIPS_PER_HINT,
      tripsPerEarnedHintWithPass: TRIPS_PER_HINT_MEMBER,
      daysPerEarnedHint: DAYS_PER_HINT,
      memberHintsPerDay: MEMBER_HINTS_PER_DAY,
    },
    adRewards: { hintsPerEvent: AD_REWARD_HINTS_PER_EVENT, hintsPerDay: AD_REWARD_HINTS_PER_DAY, maxPer24Hours: AD_REWARDS_PER_24H },
    dealing: { maxFlightsAtOwnRank: MAX_FLIGHTS_AT_OWN_RANK, maxFlightsPerAirport: MAX_FLIGHTS_PER_AIRPORT },
  };
}
