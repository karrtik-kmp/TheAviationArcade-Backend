import { randomUUID } from "node:crypto";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { and, eq, isNull } from "drizzle-orm";
import { PlayerBalance } from "../balance/player-balance.js";
import { DatabaseService } from "../database/database.module.js";
import type { Tx } from "../database/database.module.js";
import type { Posting } from "../balance/player-balance.js";
import { contentItems, playerCounters, rounds, trips } from "../db/schema.js";
import type { RoundRow } from "../db/schema.js";
import { militaryCardKey } from "../rules/clipper-cards.js";
import { checkFlightFacts } from "../rules/flight-facts.js";
import type { ModuleId } from "../rules/modules.js";
import { HINTS_PER_ROUND } from "../rules/hints.js";
import { bankRound } from "../rules/banking.js";
import type { Rank } from "../rules/ranks.js";
import type { Completion, RoundAward } from "../rules/scoring.js";
import { EMPTY_COUNTERS, localDateTimeOf, recordPlayedDay } from "../rules/trips.js";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";
import { dealtFlightRefusal, deriveChoiceFacts } from "./dealt-identity.js";
import { deriveMatchFacts } from "./dealt-matches.js";
import { MATCHING_MODULES } from "../content/matching-boards.js";
import { readMatchingBoards } from "../trips/matching-deck.js";
import { toCounters } from "../trips/counters-store.js";
import { readDealtFlight } from "../trips/trip-deck.js";
import {
  abandonOpenRounds,
  abandonTrip,
  goneReason,
  isExpired,
  isFull,
  lockTrip,
  newExpiry,
  streakReset,
  withLiveStreak,
} from "../trips/trip-store.js";
import type { LivePlayer } from "../trips/trip-store.js";
import { isReleaseModule } from "../content/releases/release-modules.js";

export const ROUND_TTL_SECONDS = 30 * 60;

/**
 * PROVISIONAL. A result arriving sooner than this after the Round was issued is refused as
 * impossibly fast. Per-module and per-rank timer lengths are not specified yet (only ATC Match and
 * Call Sign Match have one), so this is a single floor to stop instant-submit farming. Needs Josh.
 */
export const MIN_ROUND_MS = 3000;

export type IssuedRound = {
  roundId: string;
  module: ModuleId;
  rank: Rank;
  pleasureCruise: boolean;
  expiresAt: string;
  tripId: string;
  /** 1-10: the Round's place in its Flight Segment (Unity "Flight n of the Trip"). */
  flightNumber: number;
};

/** The Flight facts of a result (design 3.2). `aircraftKey` and the module rules are checked in checkFlightFacts. */
export type RoundResultInput = {
  finished: boolean;
  errorCount: number;
  usedHint: boolean;
  timeRemainingFraction: number;
  aircraftKey: string | null;
  answerMs: number;
  attempts: number;
  /** Option ids tapped on a dealt Military Flight, in order; the derived finished/errorCount/attempts replace the three above. */
  picks?: readonly string[];
  /** Links made on a dealt matching Flight, in order, by pair id; the derived facts must equal the four claimed ones. */
  matches?: readonly { left: string; right: string; hint?: true }[];
};

export type HintGrant = { kind: "trip_grant" | "day_streak_grant" | "member_day_grant"; hints: number; ref: string };

export type RoundTripState = { tripId: string; roundsBanked: number; perfectStreak: number };

export type CompletedRound = {
  award: RoundAward & { firstClassPass: boolean; pleasureCruise: boolean };
  player: LivePlayer;
  promotion: { from: Rank; to: Rank } | null;
  replayed: boolean;
  hintGrants: HintGrant[];
  /** Where the Flight Segment stands after this Round (on a replay: where it stands now). null: a pre-segment dev row. */
  trip: RoundTripState | null;
};

export type IssueRoundOutcome =
  | { kind: "issued"; round: IssuedRound }
  | { kind: "no_player" }
  | { kind: "trip_not_found" }
  | { kind: "trip_full" }
  | { kind: "trip_expired" }
  | { kind: "trip_closed" };

export type CompleteRoundOutcome =
  | { kind: "completed"; result: CompletedRound }
  | { kind: "not_found" }
  | { kind: "expired" }
  | { kind: "closed" }
  | { kind: "trip_expired" }
  | { kind: "too_fast" }
  /** The Flight facts break a module rule (400 invalid_request); nothing was banked. */
  | { kind: "invalid_facts"; reason: string };

export type SpendHintOutcome =
  | { kind: "spent"; player: LivePlayer; replayed: boolean }
  | { kind: "not_found" }
  | { kind: "expired" }
  | { kind: "closed" }
  | { kind: "no_hints" };

function storedAward(round: RoundRow): CompletedRound["award"] {
  return {
    completion: (round.completion as Completion | null) ?? "unfinished",
    speedBonus: round.speedBonus === true,
    streakMiles: round.streakMiles ?? 0,
    statusPoints: round.spAwarded ?? 0,
    miles: round.milesAwarded ?? 0,
    firstClassPass: round.firstClassPass === true,
    pleasureCruise: round.pleasureCruise,
  };
}

/**
 * Round lifecycle inside a Flight Segment. Every write goes through PlayerBalance.update, which first takes the player's
 * row lock (SELECT ... FOR UPDATE), so all writes for one player are serialised and a result can never build on a stale
 * streak or balance. The segment row is locked next and the Round after it: lock order is always player, trip, Round.
 * Nothing is ever retried or overwritten.
 */
@Injectable()
export class RoundsService {
  private readonly logger = new Logger("Rounds");

  constructor(
    private readonly balance: PlayerBalance,
    private readonly database: DatabaseService,
    // The live config object (read per request), so DEALT_PICKS_REQUIRED is the process's setting.
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, "dealtPicksRequired">,
  ) {}

  /**
   * Issue a Round in an open Flight Segment (module, rank and Pleasure Cruise come from the segment's snapshot). The
   * Round is the segment's next flight number (banked + 1); issuing while the segment's current Round is still open
   * abandons that Round and the new one keeps the same number (U5; a spent hint is not refunded). The player's other
   * open Rounds are abandoned in the same transaction, so only one Round can be in flight. A full segment refuses
   * (`trip_full`: complete it). The segment's 30 minute expiry restarts here (U4).
   */
  async issueRound(principal: string, tripId: string): Promise<IssueRoundOutcome> {
    const result = await this.balance.update<IssueRoundOutcome>(principal, async ({ player, now, tx }) => {
      // Issuing moves the segment's expires_at WITHOUT bumping `version`, so the expiry judgement and the new deadline
      // must come from the same database clock that stamps evaluatedAt (2026-11-02 ruling): otherwise a process clock that
      // lags could extend a segment that a database-clocked read already saw expired (streak read 0, then 3, at one version).
      // `now` is taken after the player lock; the Round's own timestamps use it too, so Round and segment deadlines agree.
      const trip = await lockTrip(tx, principal, tripId);
      if (!trip) return { value: { kind: "trip_not_found" } };
      if (trip.status !== "open") {
        return { value: { kind: goneReason(trip, now) === "expired" ? "trip_expired" : "trip_closed" } };
      }
      if (isFull(trip)) return { value: { kind: "trip_full" } };
      if (isExpired(trip, now)) {
        // Marked now so the Perfect Streak (the segment's) is released; the answer is the same for every later call.
        await abandonTrip(tx, principal, trip, now);
        return { value: { kind: "trip_expired" }, ...streakReset(player) };
      }

      const roundId = randomUUID();
      const flightNumber = trip.roundsBanked + 1;
      const expiresAt = new Date(now.getTime() + ROUND_TTL_SECONDS * 1000);
      await abandonOpenRounds(tx, principal, now);
      await tx.insert(rounds).values({
        id: roundId,
        playerId: principal,
        module: trip.module,
        rank: trip.rank,
        pleasureCruise: trip.pleasureCruise,
        tripId: trip.id,
        flightNumber,
        issuedAt: now,
        expiresAt,
      });
      await tx.update(trips).set({ expiresAt: newExpiry(now) }).where(eq(trips.id, trip.id));
      // Lock only: issuing a Round changes nothing the player sees.
      return {
        value: {
          kind: "issued",
          round: {
            roundId,
            module: trip.module as ModuleId,
            rank: trip.rank as Rank,
            pleasureCruise: trip.pleasureCruise,
            expiresAt: expiresAt.toISOString(),
            tripId: trip.id,
            flightNumber,
          },
        },
      };
    });
    if (result.kind === "no_player") return { kind: "no_player" };
    if (result.kind === "insufficient") throw new Error("Issuing a Round was refused for funds.");
    return result.value;
  }

  /**
   * Score and bank a Round. A Round belonging to another player is reported as not found. Resubmitting
   * a completed Round returns the stored award without paying again, so a client retry after a dropped
   * response is safe. A completed Round is a progress event: it bumps the version and queues the UGS copy
   * even when it pays nothing.
   *
   * The award is computed from the segment's own Perfect Streak (D-3: the stored streak is reset whenever a segment
   * opens or closes). The Round's local day (server time + the segment's offset) feeds the day streak, and every 7th
   * consecutive day posts one `day_streak_grant` hint in the same transaction. The Flight facts are checked against the
   * module rules before anything is written; a failing fact banks nothing.
   */
  async completeRound(
    principal: string,
    roundId: string,
    input: RoundResultInput,
  ): Promise<CompleteRoundOutcome> {
    type Inner =
      | Exclude<CompleteRoundOutcome, { kind: "completed" }>
      | { kind: "completed"; result: Omit<CompletedRound, "player"> };
    const result = await this.balance.update<Inner>(principal, async ({ player, now, tx }) => {
      // One clock for the whole call: the database's (locked.now, read after the player lock).
      // Lock order player -> trip -> Round: find the segment first, lock it, then lock the Round.
      const [peek] = await tx
        .select({ tripId: rounds.tripId })
        .from(rounds)
        .where(and(eq(rounds.id, roundId), eq(rounds.playerId, principal)));
      if (!peek) return { value: { kind: "not_found" } };
      const trip = peek.tripId ? await lockTrip(tx, principal, peek.tripId) : null;
      const [round] = await tx
        .select()
        .from(rounds)
        .where(and(eq(rounds.id, roundId), eq(rounds.playerId, principal)))
        .for("update");
      if (!round) return { value: { kind: "not_found" } };

      if (round.status === "completed") {
        return {
          value: {
            kind: "completed",
            result: {
              award: storedAward(round),
              promotion:
                round.promotedFrom && round.promotedTo
                  ? { from: round.promotedFrom as Rank, to: round.promotedTo as Rank }
                  : null,
              replayed: true,
              hintGrants:
                round.dayStreakGrant && round.localDate
                  ? [{ kind: "day_streak_grant", hints: 1, ref: round.localDate }]
                  : [],
              trip: trip
                ? {
                    tripId: trip.id,
                    roundsBanked: trip.roundsBanked,
                    perfectStreak: trip.status === "open" && !isExpired(trip, now) ? player.perfectStreak : 0,
                  }
                : null,
            },
          },
        };
      }
      // A Round without a segment predates Flight Segments (local dev data) and can no longer be banked.
      if (!trip || round.flightNumber === null) return { value: { kind: "closed" } };
      // The Round's own clock decides first and stays decided: a retry says round_expired whatever happened to the segment
      // since (marked abandoned, replaced by a newer segment, the Round itself abandoned by that).
      if (now.getTime() > round.expiresAt.getTime()) {
        // The segment's clock restarted when this Round was issued, so it ran out too. Release the streak.
        if (isExpired(trip, now)) {
          await abandonTrip(tx, principal, trip, now);
          return { value: { kind: "expired" }, ...streakReset(player) };
        }
        return { value: { kind: "expired" } };
      }
      // Defensive (the Round's and the segment's clocks share the same start, so this is not a normal outcome): the segment
      // ran out although this Round did not.
      if (isExpired(trip, now)) {
        await abandonTrip(tx, principal, trip, now);
        return { value: { kind: "trip_expired" }, ...streakReset(player) };
      }
      // Superseded Round, or its segment was closed: a segment that expired keeps saying trip_expired, not closed.
      if (round.status === "abandoned" || trip.status !== "open") {
        return { value: { kind: goneReason(trip, now) === "expired" ? "trip_expired" : "closed" } };
      }
      // Refused without closing the Round, so the client can retry after a moment.
      if (now.getTime() < round.issuedAt.getTime() + MIN_ROUND_MS) return { value: { kind: "too_fast" } };
      // Defence in depth: a Round banks only into the slot it was issued for.
      if (round.flightNumber !== trip.roundsBanked + 1) return { value: { kind: "closed" } };

      // A server-dealt Military Flight (choice.v1 deck, WB-6/F9): the identity is the stored deck's, never the client's. The deck is read
      // for Military only; no deck = client mode and everything below is as before.
      const dealt = isReleaseModule(round.module) ? await readDealtFlight(tx, trip.id, round.flightNumber) : undefined;
      // The facts that score. On a dealt Round with `picks` they are derived from the taps and win over the client's (G2); a
      // disagreement is only logged. Without picks they are the client's (v1), unless DEALT_PICKS_REQUIRED.
      let facts = { finished: input.finished, errorCount: input.errorCount, attempts: input.attempts, aircraftKey: input.aircraftKey };
      if (input.picks !== undefined && !dealt) {
        return { value: { kind: "invalid_facts", reason: "picks only apply to a dealt Military Round." } };
      }
      if (dealt && input.picks === undefined && this.config.dealtPicksRequired) {
        return { value: { kind: "invalid_facts", reason: "picks are required for a dealt Military Round." } };
      }
      if (dealt && input.picks !== undefined) {
        const derived = deriveChoiceFacts(input.picks, dealt, input.usedHint || round.hintUsed);
        if (!derived.ok) return { value: { kind: "invalid_facts", reason: derived.reason } };
        const d = derived.facts;
        if (d.finished !== facts.finished || d.errorCount !== facts.errorCount || d.attempts !== facts.attempts) {
          this.logger.warn(
            `picks disagree with the client's facts on round ${roundId}: finished ${facts.finished}/${d.finished}, errorCount ${facts.errorCount}/${d.errorCount}, attempts ${facts.attempts}/${d.attempts} (client/derived)`,
          );
        }
        facts = { ...facts, ...d };
      }
      // A dealt ATC Match / Call Sign Match Flight (matching.v1 deck, docs/plans/matches-fact.md): the facts derive from the links in `matches`
      // and must equal the client's. Gated on the module, not on the dealing switch, so an open Trip with a deck stays checked.
      let usedHint = input.usedHint;
      const boards = (MATCHING_MODULES as readonly string[]).includes(round.module) ? await readMatchingBoards(tx, trip.id) : undefined;
      if (boards) {
        const board = boards[round.flightNumber - 1];
        if (!board) throw new Error(`Stored matching deck of Trip ${trip.id} has no board for Flight ${round.flightNumber}.`);
        if (input.matches === undefined) {
          return { value: { kind: "invalid_facts", reason: "matches are required for a dealt matching Round." } };
        }
        const derived = deriveMatchFacts(input.matches, board, round.hintUsed);
        if (!derived.ok) return { value: { kind: "invalid_facts", reason: derived.reason } };
        const d = derived.facts;
        // The Round banks as hinted when a hint element is sent or a hint was spent (one spent after completion reveals nothing).
        const expectedHint = d.usedHint || round.hintUsed;
        // The client's usedHint must equal the hint element, except that true is also accepted for a spent hint. A false with a spent hint
        // and no element is accepted: the hint route has no idempotency key, so a lost response leaves the client unaware it was spent.
        const claimedHint = input.usedHint && round.hintUsed && !d.usedHint ? false : input.usedHint;
        const claimed = { finished: input.finished, errorCount: input.errorCount, attempts: input.attempts, usedHint: claimedHint };
        const expected = d;
        for (const field of ["finished", "errorCount", "attempts", "usedHint"] as const) {
          if (claimed[field] !== expected[field]) {
            this.logger.warn(`matches disagree with the client's ${field} on round ${roundId}: ${claimed[field]}/${expected[field]} (client/derived)`);
            return { value: { kind: "invalid_facts", reason: `${field} does not match the matches list (client ${claimed[field]}, derived ${expected[field]}).` } };
          }
        }
        facts = { ...facts, finished: d.finished, errorCount: d.errorCount, attempts: d.attempts };
        usedHint = expectedHint;
      } else if (input.matches !== undefined) {
        return { value: { kind: "invalid_facts", reason: "matches only apply to a dealt matching Round." } };
      }
      const refusal = dealt ? dealtFlightRefusal(facts, dealt) : null;
      if (refusal !== null) return { value: { kind: "invalid_facts", reason: refusal } };
      const checked = checkFlightFacts(
        {
          module: round.module as ModuleId,
          finished: facts.finished,
          errorCount: facts.errorCount,
          attempts: facts.attempts,
          answerMs: input.answerMs,
          aircraftKey: dealt ? dealt.itemId : input.aircraftKey,
        },
        now.getTime() - round.issuedAt.getTime(),
      );
      if (!checked.ok) return { value: { kind: "invalid_facts", reason: checked.reason } };
      let cardKey = checked.commercialKey;
      if (dealt) {
        // The release item's frozen Card key (null = no Card, no fallback); nothing is written to content_items.
        cardKey = dealt.cardKey;
      } else if (checked.militaryItemId !== null) {
        cardKey = await militaryKeyOf(tx, checked.militaryItemId);
        if (cardKey === null) return { value: { kind: "invalid_facts", reason: "aircraftKey is not a known Military question." } };
      }

      const banked = bankRound(
        { statusPoints: player.statusPoints, perfectStreak: player.perfectStreak, firstClassUntil: player.firstClassUntil },
        {
          finished: facts.finished,
          errorCount: facts.errorCount,
          usedHint,
          timeRemainingFraction: input.timeRemainingFraction,
          pleasureCruise: round.pleasureCruise,
          hintPaid: round.hintUsed,
        },
        now,
      );
      const { award, promotion } = banked;

      // The local day and the day streak (design 3.3). The phone clock never enters: server time + the segment's offset.
      const localDay = localDateTimeOf(now, trip.utcOffsetMinutes).date;
      const [countersRow] = await tx.select().from(playerCounters).where(eq(playerCounters.playerId, principal));
      const played = recordPlayedDay(countersRow ? toCounters(countersRow) : EMPTY_COUNTERS, localDay);
      const dayFields = {
        lastPlayedDate: played.counters.lastPlayedDate,
        flightsOnLastPlayedDate: played.counters.flightsOnLastPlayedDate,
        dayStreak: played.counters.dayStreak,
        bestDayStreak: played.counters.bestDayStreak,
        updatedAt: now,
      };
      await tx
        .insert(playerCounters)
        .values({ playerId: principal, ...dayFields })
        .onConflictDoUpdate({ target: playerCounters.playerId, set: dayFields });

      await tx
        .update(rounds)
        .set({
          status: "completed",
          completionId: randomUUID(),
          completedAt: now,
          finished: facts.finished,
          errorCount: facts.errorCount,
          usedHint: banked.usedHint,
          timeRemaining: input.timeRemainingFraction,
          completion: award.completion,
          speedBonus: award.speedBonus,
          streakMiles: award.streakMiles,
          firstClassPass: award.firstClassPass,
          spAwarded: award.statusPoints,
          milesAwarded: award.miles,
          promotedFrom: promotion?.from ?? null,
          promotedTo: promotion?.to ?? null,
          aircraftKey: dealt ? dealt.itemId : input.aircraftKey,
          cardKey,
          answerMs: input.answerMs,
          attempts: facts.attempts,
          localDate: localDay,
          dayStreakGrant: played.hintGrant === 1,
        })
        .where(eq(rounds.id, roundId));
      await tx
        .update(trips)
        .set({ roundsBanked: trip.roundsBanked + 1, expiresAt: newExpiry(now) })
        .where(eq(trips.id, trip.id));

      const postings: Posting[] = [{ account: "miles", delta: banked.balanceDelta.miles, kind: "round_award", ref: roundId }];
      const hintGrants: HintGrant[] = [];
      if (played.hintGrant === 1) {
        postings.push({ account: "hints", delta: 1, kind: "day_streak_grant", ref: localDay });
        hintGrants.push({ kind: "day_streak_grant", hints: 1, ref: localDay });
      }

      return {
        value: {
          kind: "completed",
          result: {
            award,
            promotion,
            replayed: false,
            hintGrants,
            trip: { tripId: trip.id, roundsBanked: trip.roundsBanked + 1, perfectStreak: banked.streak },
          },
        },
        // A banked Round moves the Logbook's daily log (flightsOnLastPlayedDate / the day streak), whatever it pays (T5).
        // The replay branch above and every refusal return before this point and carry no `logbook`.
        logbook: true,
        // One ledger entry per Round (the unique key makes a double pay impossible); a zero award writes none.
        change: {
          postings,
          statusPoints: banked.balanceDelta.statusPoints,
          perfectStreak: banked.streak,
        },
      };
    });
    // A Round result for a deleted player is a missing Round (asserted contract: 404 round_not_found).
    if (result.kind !== "ok") return { kind: "not_found" };
    const value = result.value;
    if (value.kind === "completed") {
      return {
        kind: "completed",
        result: { ...value.result, player: await withLiveStreak(this.database.db, result.player) },
      };
    }
    return value;
  }

  /**
   * Spend the Round's one hint (HINTS_PER_ROUND). Idempotent: a Round that already has its hint answers
   * with replayed = true and debits nothing, whatever state the Round has moved on to. Otherwise only the
   * player's own open, unexpired Round qualifies. A debit the balance cannot cover rolls back the Round's
   * hintUsed mark with it.
   */
  async spendHint(principal: string, roundId: string): Promise<SpendHintOutcome> {
    type Inner = Exclude<SpendHintOutcome, { kind: "spent" }> | { kind: "spent"; replayed: boolean };
    const result = await this.balance.update<Inner>(principal, async ({ now, tx }) => {
      // One clock for the whole call: the database's (locked.now, read after the player lock).
      // Lock order player -> trip -> Round.
      const [peek] = await tx
        .select({ tripId: rounds.tripId })
        .from(rounds)
        .where(and(eq(rounds.id, roundId), eq(rounds.playerId, principal)));
      if (!peek) return { value: { kind: "not_found" } };
      const trip = peek.tripId ? await lockTrip(tx, principal, peek.tripId) : null;
      const [round] = await tx
        .select()
        .from(rounds)
        .where(and(eq(rounds.id, roundId), eq(rounds.playerId, principal)))
        .for("update");
      if (!round) return { value: { kind: "not_found" } };

      if (round.hintUsed) return { value: { kind: "spent", replayed: true } };
      if (round.status !== "open") return { value: { kind: "closed" } };
      if (now.getTime() > round.expiresAt.getTime()) return { value: { kind: "expired" } };
      // A hint is spent inside a live segment only.
      if (trip && trip.status !== "open") return { value: { kind: "closed" } };
      if (trip && isExpired(trip, now)) return { value: { kind: "expired" } };

      await tx.update(rounds).set({ hintUsed: true }).where(eq(rounds.id, roundId));
      return {
        value: { kind: "spent", replayed: false },
        change: { postings: [{ account: "hints", delta: -HINTS_PER_ROUND, kind: "round_spend", ref: roundId }] },
      };
    });
    if (result.kind === "no_player") return { kind: "not_found" };
    if (result.kind === "insufficient") return { kind: "no_hints" };
    const value = result.value;
    if (value.kind === "spent") {
      return { kind: "spent", player: await withLiveStreak(this.database.db, result.player), replayed: value.replayed };
    }
    return value;
  }
}

/**
 * The Clipper Card key of a Military question (design 3.5): the key FROZEN on the content item. An item imported before
 * the key existed gets it now, from its answer text as stored at this moment, and keeps it from then on (staff text
 * edits never move it). null: no such item (approved or retired both count, A6) or an item without an answer.
 */
async function militaryKeyOf(tx: Tx, itemId: string): Promise<string | null> {
  const where = and(eq(contentItems.module, "aircraft-identifier-military"), eq(contentItems.id, itemId));
  const [item] = await tx.select({ cardKey: contentItems.cardKey, data: contentItems.data }).from(contentItems).where(where);
  if (!item) return null;
  if (item.cardKey) return item.cardKey;
  const answer = (item.data as { answer?: unknown } | null)?.answer;
  const key = typeof answer === "string" ? militaryCardKey(answer) : "";
  if (key === "") return null;
  const [frozen] = await tx
    .update(contentItems)
    .set({ cardKey: key })
    .where(and(where, isNull(contentItems.cardKey)))
    .returning({ cardKey: contentItems.cardKey });
  if (frozen?.cardKey) return frozen.cardKey;
  // Frozen by someone else between our read and write: theirs wins.
  const [again] = await tx.select({ cardKey: contentItems.cardKey }).from(contentItems).where(where);
  return again?.cardKey ?? key;
}
