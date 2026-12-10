import { Injectable } from "@nestjs/common";
import { and, desc, eq, gt, gte, lt, sql } from "drizzle-orm";
import { PlayerBalance } from "../balance/player-balance.js";
import type { Step } from "../balance/player-balance.js";
import { databaseNow } from "../database/clock.js";
import { rootCause } from "../database/database-errors.js";
import { DatabaseService } from "../database/database.module.js";
import type { Database, Tx } from "../database/database.module.js";
import { AD_REWARD_OUTCOMES } from "../db/enums.js";
import type { AdRewardOutcome } from "../db/enums.js";
import { adRewardEvents, players, storeAccounts, trips } from "../db/schema.js";
import {
  AD_NETWORK,
  AD_REWARD_HINTS_PER_DAY,
  AD_REWARD_HINTS_PER_EVENT,
  adEventTime,
  adLocalDate,
  adRewardOutcome,
  adRewardsRemaining,
  resolveAdOffset,
} from "../rules/ad-rewards.js";
import { localDateMatches } from "../rules/trips.js";

const DAY_MS = 86_400_000;

export type ReceiveInput = {
  eventId: string;
  /** The commerce token, lower-cased without hyphens (normalizeAccountToken), 32 hex. */
  token: string;
  /** The callback's own time (UTC), already parsed. */
  timestamp: Date;
  /** `custom_utcOffsetMinutes`, parsed; undefined when absent or invalid. Unsigned and untrusted (U-B). */
  claimedOffset: number | undefined;
};

/** What the callback did. `duplicate` and `deferred` (a guest-stamped player: answer 503, retry later) wrote nothing; the other three each wrote exactly one event row. */
export type ReceiveResult = { outcome: AdRewardOutcome | "duplicate" | "deferred"; clockAhead: boolean };

export type AdRewardStatus =
  | { kind: "no_player" }
  | { kind: "local_date_mismatch" }
  | { kind: "ok"; localDate: string; limit: number; used: number; remaining: number };

const DUPLICATE: ReceiveResult = { outcome: "duplicate", clockAhead: false };

/**
 * The LevelPlay rewarded-ad grant (T32, docs/plans/rewarded-ad-hint.md). `receive` runs after the signature is verified. Flow under the
 * player lock (G5): an event already recorded is a no-op; derive the local day; count the day and the rolling 24 hours; insert the
 * event row ONCE with its final outcome; post +1 hint only when granted. A capped, duplicate or orphan event changes no balance, bumps
 * no version and enqueues no mirror write. Everything is local SQL (LevelPlay allows 400 ms).
 */
@Injectable()
export class AdRewardsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly balance: PlayerBalance,
  ) {}

  async receive(input: ReceiveInput): Promise<ReceiveResult> {
    try {
      return await this.run(input);
    } catch (error) {
      // A lost race on the unique key: answer :OK only if a committed row for the event now exists, else let the caller answer 503.
      if ((rootCause(error) as { code?: unknown } | null)?.code === "23505" && (await this.recorded(this.database.db, input.eventId))) return DUPLICATE;
      throw error;
    }
  }

  private async run(input: ReceiveInput): Promise<ReceiveResult> {
    const { db } = this.database;
    if (await this.recorded(db, input.eventId)) return DUPLICATE;
    const [account] = await db.select({ playerId: storeAccounts.playerId }).from(storeAccounts).where(eq(storeAccounts.commerceToken, input.token));
    if (!account) return this.orphan(db, input, await databaseNow(db));

    const result = await this.balance.update<ReceiveResult>(account.playerId, async ({ player, now, tx }): Promise<Step<ReceiveResult>> => {
      if (await this.recorded(tx, input.eventId)) return { value: DUPLICATE };
      const time = adEventTime(input.timestamp, now);
      // Still stamped as a guest (U-A): a guest earns nothing, but an account that linked before PUT /v1/me has a token too. Record nothing and
      // let LevelPlay retry; the stamp is cleared by PUT /v1/me (entitlements stays a read).
      if (player.anonymousSince !== null) return { value: { outcome: "deferred", clockAhead: false } };

      const [last] = await tx.select({ offset: trips.utcOffsetMinutes }).from(trips).where(eq(trips.playerId, player.id)).orderBy(desc(trips.openedAt)).limit(1);
      const localDate = adLocalDate(time.at, resolveAdOffset(input.claimedOffset, last?.offset ?? null));
      const used = await this.counts(tx, player.id, localDate, time.at);
      const outcome = adRewardOutcome(used.day, used.rolling);
      const inserted = await tx
        .insert(adRewardEvents)
        .values({ network: AD_NETWORK, eventId: input.eventId, playerId: player.id, localDate, outcome, eventTime: time.at })
        .onConflictDoNothing({ target: [adRewardEvents.network, adRewardEvents.eventId] })
        .returning({ id: adRewardEvents.id });
      // The unique key is only a backstop here (the lock serialises this player), but never post for a row that was not written.
      if (inserted.length === 0) return { value: DUPLICATE };
      const value: ReceiveResult = { outcome, clockAhead: time.clockAhead };
      if (outcome !== "granted") return { value };
      return { value, change: { postings: [{ account: "hints", delta: AD_REWARD_HINTS_PER_EVENT, kind: "ad_reward", ref: input.eventId }] } };
    });
    // Erased between the lookup and the lock: nothing to pay, remember the event.
    if (result.kind === "no_player") return this.orphan(db, input, await databaseNow(db));
    // Only an addition posts, so the step can never be refused for funds.
    if (result.kind === "insufficient") throw new Error("The ad reward was refused for funds.");
    return result.value;
  }

  private async recorded(db: Database | Tx, eventId: string): Promise<boolean> {
    const [row] = await db
      .select({ id: adRewardEvents.id })
      .from(adRewardEvents)
      .where(and(eq(adRewardEvents.network, AD_NETWORK), eq(adRewardEvents.eventId, eventId)));
    return row !== undefined;
  }

  /** An event for an unknown, erased or guest account: recorded once with no player and no day, so a retry never counts anywhere. */
  private async orphan(db: Database | Tx, input: ReceiveInput, now: Date): Promise<ReceiveResult> {
    const time = adEventTime(input.timestamp, now);
    const inserted = await db
      .insert(adRewardEvents)
      .values({ network: AD_NETWORK, eventId: input.eventId, playerId: null, localDate: null, outcome: "orphan", eventTime: time.at })
      .onConflictDoNothing({ target: [adRewardEvents.network, adRewardEvents.eventId] })
      .returning({ id: adRewardEvents.id });
    return inserted.length === 0 ? DUPLICATE : { outcome: "orphan", clockAhead: time.clockAhead };
  }

  /**
   * Granted rows on `localDate`, and granted rows within 24 hours either side of `at` (served by the two partial indexes). Both sides, so a
   * late or out-of-order retry can never make a fifth grant inside any one 24 hour window.
   */
  private async counts(db: Database | Tx, playerId: string, localDate: string, at: Date): Promise<{ day: number; rolling: number }> {
    const granted = and(eq(adRewardEvents.playerId, playerId), eq(adRewardEvents.outcome, "granted"));
    const [day] = await db.select({ n: sql<number>`count(*)::int` }).from(adRewardEvents).where(and(granted, eq(adRewardEvents.localDate, localDate)));
    const [rolling] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(adRewardEvents)
      .where(and(granted, gt(adRewardEvents.eventTime, new Date(at.getTime() - DAY_MS)), lt(adRewardEvents.eventTime, new Date(at.getTime() + DAY_MS))));
    return { day: day?.n ?? 0, rolling: rolling?.n ?? 0 };
  }

  /**
   * `GET /v1/me/ad-rewards`: how many rewarded videos still pay for the app's `localDate` (same U12 window as the Trip open). A read:
   * no lock, no version bump. `remaining` is the smaller of the day and the rolling 24 hour allowance; the callback is the judge.
   */
  async status(principal: string, localDate: string, utcOffsetMinutes: number): Promise<AdRewardStatus> {
    const { db } = this.database;
    const now = await databaseNow(db);
    const [exists] = await db.select({ id: players.id }).from(players).where(eq(players.id, principal));
    if (!exists) return { kind: "no_player" };
    if (!localDateMatches(localDate, now, utcOffsetMinutes)) return { kind: "local_date_mismatch" };
    const granted = and(eq(adRewardEvents.playerId, principal), eq(adRewardEvents.outcome, "granted"));
    const [day] = await db.select({ n: sql<number>`count(*)::int` }).from(adRewardEvents).where(and(granted, eq(adRewardEvents.localDate, localDate)));
    const [rolling] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(adRewardEvents)
      .where(and(granted, gte(adRewardEvents.eventTime, new Date(now.getTime() - DAY_MS))));
    const used = day?.n ?? 0;
    return { kind: "ok", localDate, limit: AD_REWARD_HINTS_PER_DAY, used, remaining: adRewardsRemaining(used, rolling?.n ?? 0) };
  }

  /** Event counts by outcome over the last 24 hours (database clock), for the admin economy view. */
  async countsLast24h(): Promise<Record<AdRewardOutcome, number>> {
    const { db } = this.database;
    const since = new Date((await databaseNow(db)).getTime() - DAY_MS);
    const rows = await db
      .select({ outcome: adRewardEvents.outcome, n: sql<number>`count(*)::int` })
      .from(adRewardEvents)
      .where(gte(adRewardEvents.receivedAt, since))
      .groupBy(adRewardEvents.outcome);
    const counts = Object.fromEntries(AD_REWARD_OUTCOMES.map((outcome) => [outcome, 0])) as Record<AdRewardOutcome, number>;
    for (const row of rows) counts[row.outcome] = row.n;
    return counts;
  }
}
