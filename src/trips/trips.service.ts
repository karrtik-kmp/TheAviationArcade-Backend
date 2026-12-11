import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { and, eq } from "drizzle-orm";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";
import type { GridWireBoard } from "../content/grid-boards.js";
import { PlayerBalance } from "../balance/player-balance.js";
import { DatabaseService } from "../database/database.module.js";
import type { BalanceChange, Step } from "../balance/player-balance.js";
import { trips } from "../db/schema.js";
import type { PlayerRow } from "../db/schema.js";
import type { HintGrant } from "../rounds/rounds.service.js";
import type { ModuleId } from "../rules/modules.js";
import { activeRankFor, certifiedRankFor, isPleasureCruise } from "../rules/ranks.js";
import { FLIGHTS_PER_TRIP, MEMBER_HINTS_PER_DAY, localDateMatches } from "../rules/trips.js";
import {
  abandonOpenRounds,
  abandonTrip,
  goneReason,
  isExpired,
  isFull,
  lockOpenTrip,
  lockTrip,
  newExpiry,
  streakReset,
  tripView,
  withLiveStreak,
} from "./trip-store.js";
import type { LivePlayer, TripView } from "./trip-store.js";
import { isReleaseModule } from "../content/releases/release-modules.js";
import { readActiveRelease } from "./active-release.js";
import type { ActiveRelease } from "./active-release.js";
import { dealCodeSearchDeck, dealReleaseTripDeck, dealsDeck, readCodeSearchBoards, readTripFlights } from "./trip-deck.js";
import type { WireFlight } from "./trip-deck.js";
import { dealAirportDeck, dealsAirport } from "./airport-deck.js";
import { dealMatchingDeck, dealsMatching, readMatchingBoards } from "./matching-deck.js";
import type { MatchingWireBoard } from "./matching-deck.js";
import { completeFullTrip, completionChange, storedCompletion } from "./trip-completion.js";
import { memberDayHint, withPostings } from "./member-day-hint.js";
import type { CompletionLists } from "./trip-completion.js";

export type OpenTripInput = {
  module: ModuleId;
  localDate: string;
  utcOffsetMinutes: number;
  contentVersion: string;
};

/** How a Trip was dealt (`trip.mode`, `trip.release` of the open response). A dealt Code Search Trip has no release. */
export type TripDealing = { mode: "client" | "dealt"; release: { version: number; contentVersion: string } | null };

export type OpenTripOutcome =
  | ({ kind: "opened" | "replayed"; trip: TripView; player: LivePlayer; hintGrants: HintGrant[]; codeSearchBoards?: GridWireBoard[]; matchingBoards?: MatchingWireBoard[]; flights?: WireFlight[] } & TripDealing)
  | { kind: "no_player" }
  /** Military delivery is on, a release is active and the client sent another contentVersion (409; nothing was written). */
  | { kind: "content_version_mismatch"; activeContentVersion: string }
  | { kind: "local_date_mismatch" }
  /** The Idempotency-Key was used before with a different request (U14: a key names one intent). */
  | { kind: "idempotency_key_reused" };

export type DailyHintOutcome =
  | { kind: "ok"; hintGrants: HintGrant[]; player: LivePlayer }
  | { kind: "no_player" }
  | { kind: "local_date_mismatch" };

export type AbandonTripOutcome =
  | { kind: "abandoned"; trip: TripView; replayed: boolean; player: LivePlayer }
  | { kind: "not_found" }
  | { kind: "full" }
  | { kind: "closed" };

export type CompleteTripOutcome =
  | { kind: "completed"; completion: CompletionLists; replayed: boolean; player: LivePlayer }
  | { kind: "not_found" }
  /** Fewer than ten banked Rounds (409 trip_incomplete). */
  | { kind: "incomplete" }
  /** Open with fewer than ten banked Rounds and past its expiry (410 trip_expired); it is marked abandoned. */
  | { kind: "expired" }
  /** Abandoned (or superseded): 410 trip_closed. */
  | { kind: "closed" };

/** A dealt Trip's stored contentVersion always equals its release's `r<version>-<hash>` (the open check forced it). */
function releaseVersionOf(contentVersion: string): number {
  const match = /^r([1-9][0-9]{0,8})-/.exec(contentVersion);
  if (!match) throw new Error("dealt Trip without a release contentVersion");
  return Number(match[1]);
}

/**
 * Flight Segment lifecycle (Unity "Trip"): open, abandon and complete. Rounds join a segment in RoundsService. Every
 * write goes through PlayerBalance.update, which takes the player row lock first; the segment row is locked next and
 * the Round after it (player -> trip -> Round -> counters / Cards / awards).
 */
@Injectable()
export class TripsService {
  constructor(
    private readonly balance: PlayerBalance,
    private readonly database: DatabaseService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Every Progress this service returns reads the Perfect Streak through withLiveStreak (U13, lazy expiry), replays included. */
  private live(player: PlayerRow): Promise<LivePlayer> {
    return withLiveStreak(this.database.db, player);
  }

  /**
   * Open a segment at the player's Active Rank (Pleasure Cruise snapshotted with it). The player's open segment is
   * abandoned with its open Round and the Perfect Streak starts at 0 (D-3; the stored streak is reset only when it is
   * not already 0, so an opening that changes nothing visible does not bump the version).
   *
   * Idempotency-Key (U14): the key is stored on the segment, UNIQUE per player. A repeat whose module, localDate,
   * utcOffsetMinutes and contentVersion all match the stored opening (user ruling 2026-11-02) answers with that segment as
   * it stands now and changes nothing; any difference is `idempotency_key_reused`. Either is decided before the date
   * freshness check (a retry after a dropped response must not abandon what it just opened, even when its `localDate`
   * has since aged out of the tolerance).
   *
   * A full open segment (ten banked Rounds) is COMPLETED first, in the same transaction (design 2 rule 4, U4): its Cards,
   * counters, awards and Trip hint are recorded exactly as `POST /v1/trips/{id}/complete` would, and that endpoint then
   * answers the stored lists as a replay. The opening response does not carry them. A segment with fewer than ten Rounds
   * is abandoned as before.
   */
  async openTrip(principal: string, idempotencyKey: string, input: OpenTripInput): Promise<OpenTripOutcome> {
    type Dealt = TripDealing & { hintGrants: HintGrant[]; codeSearchBoards?: GridWireBoard[]; matchingBoards?: MatchingWireBoard[]; flights?: WireFlight[] };
    type Inner =
      | ({ kind: "opened"; trip: TripView } & Dealt)
      | ({ kind: "replayed"; trip: TripView } & Dealt)
      | { kind: "content_version_mismatch"; activeContentVersion: string }
      | { kind: "local_date_mismatch" }
      | { kind: "idempotency_key_reused" };
    const result = await this.balance.update<Inner>(principal, async ({ player, now, tx }): Promise<Step<Inner>> => {
      // One clock for the whole call: the database's (locked.now, read after the player lock), also for the local-date window.
      const [existing] = await tx
        .select()
        .from(trips)
        .where(and(eq(trips.playerId, principal), eq(trips.idempotencyKey, idempotencyKey)))
        .for("update");
      if (existing) {
        // Compare the immutable intent before date freshness: unchanged retries still replay after midnight.
        // flightCount is fixed by the boundary schema; the remaining request fields are stored on the Trip.
        if (
          existing.module !== input.module ||
          existing.localDate !== input.localDate ||
          existing.utcOffsetMinutes !== input.utcOffsetMinutes ||
          existing.contentVersion !== input.contentVersion
        ) return { value: { kind: "idempotency_key_reused" } };
        // A replay answers the stored deck (if the Trip was dealt one), never a fresh draw.
        const boards = await readCodeSearchBoards(tx, existing.id);
        // Matching decks replay from storage whatever the switch says now (G7).
        const matching = await readMatchingBoards(tx, existing.id);
        // Fresh links for the stored Flights (the deck stores no URLs). The release version is the one in the echoed contentVersion (`r<n>-<hash>`).
        // Any stored choice.v1 deck replays (Military and Airport Spotter), whatever the switches say now (G6).
        const flights = await readTripFlights(tx, existing.id, this.config.cdn, now);
        return {
          value: {
            kind: "replayed",
            trip: await tripView(tx, existing, player.perfectStreak, now),
            // What this open paid, read back from its own row (a replay pays nothing).
            hintGrants: existing.memberDayGrant ? [{ kind: "member_day_grant", hints: MEMBER_HINTS_PER_DAY, ref: existing.localDate }] : [],
            ...(boards ? { codeSearchBoards: boards } : {}),
            ...(matching ? { matchingBoards: matching } : {}),
            ...(flights ? { flights } : {}),
            mode: boards || matching || flights ? "dealt" : "client",
            // Only Military has a release; an Airport Trip's contentVersion is the client's own string (G6).
            release: isReleaseModule(existing.module) && flights ? { version: releaseVersionOf(existing.contentVersion), contentVersion: existing.contentVersion } : null,
          },
        };
      }

      if (!localDateMatches(input.localDate, now, input.utcOffsetMinutes)) return { value: { kind: "local_date_mismatch" } };

      // Release delivery (Military, dev switch): the ONE active release read here is also the one dealt from below (F5). It is checked
      // before the previous Trip is abandoned, so a refusal writes nothing.
      let release: ActiveRelease | null = null;
      const since = this.config.releaseDeliverySince;
      if (isReleaseModule(input.module) && since !== undefined && (this.config.dealFromReleases as readonly string[]).includes(input.module)) {
        release = await readActiveRelease(tx, input.module, since);
        if (release && input.contentVersion !== release.contentVersion) {
          return { value: { kind: "content_version_mismatch", activeContentVersion: release.contentVersion } };
        }
      }

      const open = await lockOpenTrip(tx, principal);
      let change: BalanceChange | undefined = streakReset(player).change;
      let completed = false;
      // The perfect-Trip bonus can cross a rank threshold: the next Trip's ranks use the Status Points after it (G3).
      let statusPoints = player.statusPoints;
      if (open && isFull(open)) {
        const done = await completeFullTrip(tx, principal, player, open, now);
        change = completionChange(player, done);
        statusPoints += done.bonusStatusPoints;
        completed = true;
      } else if (open) {
        await abandonTrip(tx, principal, open, now);
      }
      // A stray open Round of a pre-segment dev row would break the one-open-Round index.
      await abandonOpenRounds(tx, principal, now);
      // The First Class Pass day hint (G1): the same function as POST /v1/me/daily-hint, merged into this one balance change (G4).
      const day = await memberDayHint(tx, player, input.localDate, now);
      change = withPostings(change, day.postings);

      const rank = activeRankFor(statusPoints, player.activeRank);
      const tripId = randomUUID();
      const [row] = await tx
        .insert(trips)
        .values({
          id: tripId,
          playerId: principal,
          idempotencyKey,
          module: input.module,
          rank,
          pleasureCruise: isPleasureCruise(certifiedRankFor(statusPoints), rank),
          status: "open",
          flightCount: FLIGHTS_PER_TRIP,
          roundsBanked: 0,
          localDate: input.localDate,
          utcOffsetMinutes: input.utcOffsetMinutes,
          contentVersion: input.contentVersion,
          memberDayGrant: day.grants.length > 0,
          openedAt: now,
          expiresAt: newExpiry(now),
        })
        .returning();
      if (!row) throw new Error("Flight Segment was not stored.");
      // Dev-only dealing from content items (DEAL_FROM_ITEMS); only Code Search, only a real new open. No deck = client mode.
      let boards: GridWireBoard[] | undefined;
      if (dealsDeck(input.module, this.config.dealFromItems) && (await dealCodeSearchDeck(tx, tripId, rank, now))) {
        boards = await readCodeSearchBoards(tx, tripId);
      }
      // The same for ATC Match and Call Sign Match (matching.v1; fewer than ten valid rounds at the rank = client mode).
      let matching: MatchingWireBoard[] | undefined;
      if (dealsMatching(input.module, this.config.dealFromItems) && (await dealMatchingDeck(tx, input.module, tripId, rank, now))) {
        matching = await readMatchingBoards(tx, tripId);
      }
      let flights: WireFlight[] | undefined;
      if (release) {
        await dealReleaseTripDeck(tx, tripId, rank, release, now);
        flights = await readTripFlights(tx, tripId, this.config.cdn, now);
      } else if (
        dealsAirport(input.module, this.config.dealFromItems) &&
        (await dealAirportDeck(tx, tripId, rank, now, { demoPrincipal: this.config.demoPrincipal, waiver: this.config.devDemoWaiver }))
      ) {
        // Airport Spotter from items (dev switch): ten stored Flights, no release; nothing dealable at the rank = client mode.
        flights = await readTripFlights(tx, tripId, this.config.cdn, now);
      }
      return {
        value: {
          kind: "opened",
          trip: await tripView(tx, row, 0, now),
          hintGrants: day.grants,
          ...(boards ? { codeSearchBoards: boards } : {}),
          ...(matching ? { matchingBoards: matching } : {}),
          ...(flights ? { flights } : {}),
          mode: boards || matching || flights ? "dealt" : "client",
          release: release ? { version: release.version, contentVersion: release.contentVersion } : null,
        },
        ...(change ? { change } : {}),
        // The "write at Trip end" trigger: the completed segment's copy is due now (C3).
        ...(completed ? { republish: true as const, mirrorNow: true as const, logbook: true as const } : {}),
      };
    });
    if (result.kind === "no_player") return { kind: "no_player" };
    // Neither an open (which may post a trip_grant hint through the implicit completion) nor a Trip hint can be refused for funds: only additions post.
    if (result.kind === "insufficient") throw new Error("Opening a Flight Segment was refused for funds.");
    const value = result.value;
    if (value.kind === "opened" || value.kind === "replayed") {
      const { kind, trip, hintGrants, codeSearchBoards, matchingBoards, flights, mode, release } = value;
      return {
        kind,
        trip,
        hintGrants,
        player: await this.live(result.player),
        mode,
        release,
        ...(codeSearchBoards ? { codeSearchBoards } : {}),
        ...(matchingBoards ? { matchingBoards } : {}),
        ...(flights ? { flights } : {}),
      };
    }
    return value;
  }

  /**
   * `POST /v1/me/daily-hint` (T31 G1): pays the First Class Pass day hint on any day the app opens, with no Trip. The same
   * `localDate` window as the Trip open (U12), the same grant function, the same ledger row. Nothing due (no Pass, already paid,
   * a date not later than the last one paid) is an empty list and changes nothing: no version bump, no mirror write.
   */
  async claimDailyHint(principal: string, localDate: string, utcOffsetMinutes: number): Promise<DailyHintOutcome> {
    type Inner = { kind: "ok"; hintGrants: HintGrant[] } | { kind: "local_date_mismatch" };
    const result = await this.balance.update<Inner>(principal, async ({ player, now, tx }): Promise<Step<Inner>> => {
      if (!localDateMatches(localDate, now, utcOffsetMinutes)) return { value: { kind: "local_date_mismatch" } };
      const day = await memberDayHint(tx, player, localDate, now);
      const change = withPostings(undefined, day.postings);
      return { value: { kind: "ok", hintGrants: day.grants }, ...(change ? { change } : {}) };
    });
    if (result.kind === "no_player") return { kind: "no_player" };
    // Only an addition posts, so the step can never be refused for funds.
    if (result.kind === "insufficient") throw new Error("The daily hint was refused for funds.");
    if (result.value.kind === "local_date_mismatch") return result.value;
    return { kind: "ok", hintGrants: result.value.hintGrants, player: await this.live(result.player) };
  }

  /**
   * Abandon the player's own segment. banked < 10: abandoned (its open Round too, Perfect Streak back to 0), or a
   * replay when it is already abandoned or expired. All ten banked: `full` (complete it instead). Completed: `closed`.
   * A segment of another player, or one that does not exist, is `not_found`.
   */
  async abandonTrip(principal: string, tripId: string): Promise<AbandonTripOutcome> {
    type Inner = Exclude<AbandonTripOutcome, { kind: "abandoned" }> | { kind: "abandoned"; trip: TripView; replayed: boolean };
    const result = await this.balance.update<Inner>(principal, async ({ player, now, tx }) => {
      // One clock for the whole call: the database's (locked.now, read after the player lock).
      const trip = await lockTrip(tx, principal, tripId);
      if (!trip) return { value: { kind: "not_found" } };
      if (trip.status === "completed") return { value: { kind: "closed" } };
      if (trip.status === "abandoned") {
        return { value: { kind: "abandoned", replayed: true, trip: await tripView(tx, trip, 0, now) } };
      }
      if (isFull(trip)) return { value: { kind: "full" } };

      const replayed = isExpired(trip, now);
      await abandonTrip(tx, principal, trip, now);
      const [closed] = await tx.select().from(trips).where(eq(trips.id, trip.id));
      if (!closed) throw new Error("Flight Segment vanished under its lock.");
      return { value: { kind: "abandoned", replayed, trip: await tripView(tx, closed, 0, now) }, ...streakReset(player) };
    });
    if (result.kind === "no_player") return { kind: "not_found" };
    if (result.kind === "insufficient") throw new Error("Abandoning a Flight Segment was refused for funds.");
    const value = result.value;
    if (value.kind === "abandoned") return { ...value, player: await this.live(result.player) };
    return value;
  }

  /**
   * Complete the player's own segment (slice T3). All ten Rounds banked: in this one transaction the outcome, the
   * counters (Go Around, Red-Eye ...), the Clipper Cards, all 28 Field Awards and the Trip hint (+1 on every 4th
   * completed segment, every 2nd with a First Class Pass, `trip_grant`, ref = tripId) are written, the Perfect Streak returns to 0, and the UGS copy is
   * republished at once (`mirrorNow`, the "write at Trip end" trigger). The player lock serialises concurrent calls:
   * exactly one completes, the rest find it completed and replay.
   *
   * Idempotent: a completed segment answers the stored lists (same awards, Cards and hint, read back from the tables) with
   * `replayed: true` and writes nothing. A full segment completes even after `expiresAt`. Fewer than ten banked Rounds:
   * `incomplete`, except that an open segment past its expiry is `expired` (and is marked abandoned, releasing the streak,
   * as every route does). An abandoned segment is `closed`. ASSUMPTION: expiry wins over incomplete.
   */
  async completeTrip(principal: string, tripId: string): Promise<CompleteTripOutcome> {
    type Inner =
      | Exclude<CompleteTripOutcome, { kind: "completed" } | { kind: "closed" } | { kind: "expired" }>
      | { kind: "expired" }
      | { kind: "closed" }
      | { kind: "completed"; completion: CompletionLists; replayed: boolean };
    const result = await this.balance.update<Inner>(principal, async (locked): Promise<Step<Inner>> => {
      // One clock for the whole call: the database's (locked.now, read after the player lock).
      const { player, tx, now } = locked;
      const trip = await lockTrip(tx, principal, tripId);
      if (!trip) return { value: { kind: "not_found" } };
      if (trip.status === "completed") {
        return { value: { kind: "completed", replayed: true, completion: await storedCompletion(locked, principal, trip) } };
      }
      if (trip.status === "abandoned") {
        return { value: { kind: goneReason(trip, now) === "expired" ? "expired" : "closed" } };
      }
      if (!isFull(trip)) {
        if (isExpired(trip, now)) {
          await abandonTrip(tx, principal, trip, now);
          return { value: { kind: "expired" }, ...streakReset(player) };
        }
        return { value: { kind: "incomplete" } };
      }
      const done = await completeFullTrip(tx, principal, player, trip, now);
      const change = completionChange(player, done);
      return {
        value: { kind: "completed", replayed: false, completion: done.completion },
        ...(change ? { change } : {}),
        republish: true,
        mirrorNow: true,
        // The segment, counters, Cards and awards the Logbook shows all changed (T5). Replays return above without this.
        logbook: true,
      };
    });
    if (result.kind === "no_player") return { kind: "not_found" };
    // A Trip hint only adds hints, so the step can never be refused for funds.
    if (result.kind === "insufficient") throw new Error("Completing a Flight Segment was refused for funds.");
    const value = result.value;
    if (value.kind === "completed") return { ...value, player: await this.live(result.player) };
    return value;
  }
}
