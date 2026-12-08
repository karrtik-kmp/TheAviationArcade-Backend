import { Inject, Injectable } from "@nestjs/common";
import { and, asc, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";
import { DatabaseService, ExpectedRollback } from "../database/database.module.js";
import type { Tx } from "../database/database.module.js";
import { databaseNow } from "../database/clock.js";
import { rootCause } from "../database/database-errors.js";
import { hintLedger, milesLedger, players, ugsLinkEvents, ugsLinks } from "../db/schema.js";
import type { PlayerRow } from "../db/schema.js";
import type { Rank } from "../rules/ranks.js";
import type { HintKind, MilesKind } from "./ledger-kinds.js";
import { cancelMirrorDeletion, dropMirror, enqueueMirror, queueMirrorDeletion } from "./mirror-outbox.js";

/** One ledger entry. `delta` is signed and relative; a zero delta writes nothing (the table CHECKs delta <> 0). */
export type Posting =
  | { account: "miles"; delta: number; kind: MilesKind; ref: string }
  | { account: "hints"; delta: number; kind: HintKind; ref: string };

/** A progress event: balance and counters. Presence of a `change` bumps the version, even if it is all zeros. */
export type BalanceChange = {
  postings?: Posting[];
  /** Status Points to credit, >= 0. Status Points have no ledger (rounds.sp_awarded is the record). */
  statusPoints?: number;
  /** Absolute value. */
  perfectStreak?: number;
  /** Absolute value: the recompute after a Pass purchase or a staff Pass grant (greater of subscription end and grant end). */
  firstClassUntil?: Date | null;
};

/** Visible profile state. A value that differs from the stored one is a progress event too (D-1). */
export type ProfileChange = {
  /** Stored Active Rank: null means "follow Certified". */
  activeRank?: Rank | null;
};

export interface LockedPlayer {
  /** The row as locked, before this call's changes. */
  readonly player: PlayerRow;
  /** The open transaction, for the caller's own rows (rounds, links, later trips). Lock them after the player. */
  readonly tx: Tx;
  /**
   * THE instant of this call: the database clock (clock_timestamp()), read once inside the transaction right after the
   * player lock. Every time judgement and stored timestamp of the call uses it; no process clock is involved (A3).
   */
  readonly now: Date;
  /** The delta of a ledger entry already posted under (kind, ref), or null. For idempotent replays. */
  posted(account: "miles", kind: MilesKind, ref: string): Promise<number | null>;
  posted(account: "hints", kind: HintKind, ref: string): Promise<number | null>;
}

export type Step<T> = {
  value: T;
  change?: BalanceChange;
  profile?: ProfileChange;
  /** Queue a mirror write at the current version without changing anything. */
  republish?: true;
  /**
   * The "write at Trip end" trigger (set by completing a Flight Segment, slice T3): the queued copy write
   * is due now even inside UGS_MIRROR_MIN_INTERVAL_SEC (C3). Applies only when the step enqueues (a `change`, a
   * changed `profile`, or `republish`); a step that does none of those queues nothing and this is ignored.
   */
  mirrorNow?: true;
  /**
   * This step changes what `GET /v1/me/logbook` returns (a banked Round, a completed segment), so `players.logbook_version`
   * rises by one in the same UPDATE as everything else (user ruling 2026-10-29, T5). It is independent of the version bump:
   * a completion that pays no hint and resets no streak carries this and no `change`, so `players.version` stays put (U2).
   * Set it only on the path that WROTE: a replay, a refusal and an abandon change nothing the Logbook shows and must not.
   */
  logbook?: true;
};

export type UpdateResult<T> =
  | { kind: "ok"; value: T; player: PlayerRow }
  | { kind: "no_player" }
  | { kind: "insufficient"; account: "miles" | "hints" };

export type OpenResult = { player: PlayerRow; created: boolean };

/** Outcome of recording a proven UGS link. `held`: another player holds the UGS id (nothing was written). */
export type LinkResult =
  | { kind: "linked"; created: boolean; linkedAt: Date }
  | { kind: "no_player" }
  | { kind: "held"; holder: string };

/** Thrown after `fn` returns, so the caller's writes roll back too; the pooled connection is kept. */
class InsufficientBalance extends ExpectedRollback {
  constructor(readonly account: "miles" | "hints") {
    super(`Insufficient ${account}.`);
  }
}

/** The Callsign's unique index (migration 0033). */
const CALLSIGN_UNIQUE = "players_callsign_unique";

/**
 * Pure: a database error that means "another player holds this Callsign": a unique violation on players_callsign_unique, or a
 * deadlock (40P01; two players swapping values, where one must lose). Any other error, other unique constraints included, is not.
 */
export function isCallsignConflict(error: unknown): boolean {
  const root = rootCause(error) as { code?: unknown; constraint?: unknown } | null;
  return (root?.code === "23505" && root.constraint === CALLSIGN_UNIQUE) || root?.code === "40P01";
}

class CallsignTaken extends ExpectedRollback {}

/** setCallsign() outcome (invariant 14). */
export type CallsignWrite =
  | { kind: "no_player" }
  | { kind: "taken" }
  | { kind: "unchanged"; callsign: string; claimedAt: Date }
  | { kind: "too_soon"; changeableAt: Date }
  | { kind: "set"; callsign: string; claimedAt: Date };

/**
 * Every write to a player's balance goes through `update`. Invariants, all held inside this module:
 *
 * 1. The player row is locked FOR UPDATE first, always, so the caller locks its own rows (a Round) after it and the
 *    lock order stays player -> Round. `open()` (INSERT ... ON CONFLICT DO NOTHING) is the one exception, because it
 *    creates the row; `erase()` and `linkUgs()` lock first like `update` (linkUgs locks two players in id order when
 *    it moves a stale link). Nothing outside src/balance locks a player row, writes a ledger, or touches the mirror
 *    queue (test/balance-guard.test.ts). enqueueMirror and the ugs_mirror_deletions writes are private to this module.
 * 2. At most one UPDATE players per call. Ledger postings and Status Points are relative increments (defence in
 *    depth if the lock were ever lost); the Perfect Streak and firstClassUntil are absolute writes under the same lock.
 * 3. players.version += 1 when the step carries a `change` (even an all-zero one: a completed Round is a progress
 *    event whether or not it pays), or a `profile` whose value differs from the stored one (D-1: every change visible
 *    in stored progress bumps the version; the game orders copies by (version, evaluatedAt), the user ruling of
 *    2026-11-02, where evaluatedAt is the database clock of a time-derived view). A step with neither changes nothing.
 * 4. One ledger row per nonzero posting. Zero deltas are skipped. UNIQUE (player, kind, ref) violations propagate.
 * 5. Any applied change, or `republish`, calls enqueueMirror(tx, id, newVersion, now) in the same transaction.
 * 6. A posting that would take a balance below 0 rolls back the whole transaction, including the caller's own
 *    writes through `tx`, and comes back as { kind: "insufficient" }.
 * 7. After commit, players.miles = SUM(miles_ledger.delta) and players.hints = SUM(hint_ledger.delta).
 * 8. No network calls inside `fn` (or inside linkUgs: the UGS proof happens before it is called).
 * 9. open() creates the player at version 1: the starter postings, their ledger rows and the mirror enqueue are
 *    written by the one creating caller only; everyone else gets the existing row, unchanged.
 * 10. erase() deletes the player (Rounds, ledgers, link and queued mirror cascade) and, if it was linked, records the
 *    UGS player for deletion first. Idempotent; a missing player is `false`.
 * 11. UGS link versions (D-1): a first link enqueues at the CURRENT version and does not bump it (there was no earlier
 *    copy to disagree with). Re-linking to a DIFFERENT UGS player bumps players.version and enqueues. Re-linking the
 *    same UGS player changes nothing (UgsLinkService answers that before any admin call; a race that lands here only
 *    republishes at the current version). A stale-holder move bumps the caller's version; the old holder gets no
 *    bump, it just loses the link and its queued mirror.
 * 12. `players.logbook_version` (T5) is a second, independent counter: it rises by one, in the same single UPDATE, when the
 *    step carries `logbook` (in a lone UPDATE when it carries nothing else), and never otherwise. It is the Logbook ETag's
 *    freshness; `version` keeps its D-1/U2 meaning. Nothing outside this module writes it (the guard forbids any direct
 *    write to `players`).
 * 13. Guests (docs/plans/guest-callsign.md G2): open() stamps `anonymous_since` (database clock) on a NEW row only, when asked;
 *    clearGuest() sets it back to NULL in one conditional UPDATE. Neither bumps `version` or `logbook_version`, touches
 *    `updated_at` or enqueues a mirror: it is not progress, and the UGS copy does not carry it.
 * 14. Callsigns (plan C1): setCallsign() locks the player row first, like `update`, and writes only `callsign`,
 *    `callsign_claimed_at` and `callsign_changed_at` (database clock), in one UPDATE: no version or logbook bump, no mirror (a
 *    Callsign is a profile field, never in Progress or the UGS copy). A value another player holds is `taken`: found by a read
 *    first, and a race (unique violation) or swap deadlock is rolled back as an ExpectedRollback and also answered `taken`.
 *
 * DB errors propagate unchanged (lock_timeout 55P03 is a 503 via database-errors.ts). One adapter (Postgres) on
 * purpose: callers share the transaction for their own tables, so this is a deep module, not a seam.
 */
@Injectable()
export class PlayerBalance {
  /** C3: least seconds between two Cloud Save copy writes for one player (0 when UGS is off or the delay is disabled). */
  private readonly minIntervalSec: number;

  constructor(
    private readonly database: DatabaseService,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    this.minIntervalSec = config.ugs?.mirrorMinIntervalSec ?? 0;
  }

  private enqueue(tx: Tx, principal: string, version: number, now: Date, dueNow = false): Promise<void> {
    return enqueueMirror(tx, principal, version, now, { minIntervalSec: this.minIntervalSec, dueNow });
  }

  async update<T>(
    principal: string,
    fn: (locked: LockedPlayer) => Promise<Step<T>>,
  ): Promise<UpdateResult<T>> {
    try {
      return await this.database.withTransaction(async (tx): Promise<UpdateResult<T>> => {
        const [player] = await tx.select().from(players).where(eq(players.id, principal)).for("update");
        if (!player) return { kind: "no_player" };
        // After the lock, before any judgement: the one instant of this call (src/database/clock.ts).
        const now = await databaseNow(tx);

        const locked: LockedPlayer = {
          player,
          tx,
          now,
          posted: async (account: "miles" | "hints", kind: string, ref: string) => {
            const table = account === "miles" ? milesLedger : hintLedger;
            const [row] = await tx
              .select({ delta: table.delta })
              .from(table)
              .where(and(eq(table.playerId, principal), eq(table.kind, kind), eq(table.ref, ref)));
            return row?.delta ?? null;
          },
        };
        const step = await fn(locked);

        const profileChanged = step.profile?.activeRank !== undefined && step.profile.activeRank !== player.activeRank;
        if (!step.change && !profileChanged) {
          let current = player;
          if (step.logbook) {
            // Logbook-only write: the one UPDATE of this call. Neither `version` nor `updated_at` moves (they describe stored
            // Progress, and the UGS copy has not changed), so nothing is enqueued for it.
            const [bumped] = await tx
              .update(players)
              .set({ logbookVersion: sql`${players.logbookVersion} + 1` })
              .where(eq(players.id, principal))
              .returning();
            if (!bumped) throw new Error("Locked player row was not updated.");
            current = bumped;
          }
          if (step.republish) await this.enqueue(tx, principal, player.version, now, step.mirrorNow === true);
          return { kind: "ok", value: step.value, player: current };
        }

        const change = step.change ?? {};
        const statusPoints = change.statusPoints ?? 0;
        if (!Number.isInteger(statusPoints) || statusPoints < 0) throw new Error("Status Points credit must be >= 0.");
        const postings = (change.postings ?? []).filter((posting) => {
          if (!Number.isInteger(posting.delta)) throw new Error("Ledger delta must be an integer.");
          return posting.delta !== 0;
        });
        const sum = (account: "miles" | "hints") =>
          postings.filter((posting) => posting.account === account).reduce((total, posting) => total + posting.delta, 0);
        const miles = sum("miles");
        const hints = sum("hints");
        // Checked before any ledger insert, so a refusal is never masked by a ledger UNIQUE violation.
        if (player.miles + miles < 0) throw new InsufficientBalance("miles");
        if (player.hints + hints < 0) throw new InsufficientBalance("hints");
        for (const posting of postings) {
          const table = posting.account === "miles" ? milesLedger : hintLedger;
          await tx
            .insert(table)
            .values({ playerId: principal, delta: posting.delta, kind: posting.kind, ref: posting.ref, createdAt: now });
        }

        const [updated] = await tx
          .update(players)
          .set({
            statusPoints: sql`${players.statusPoints} + ${statusPoints}`,
            miles: sql`${players.miles} + ${miles}`,
            hints: sql`${players.hints} + ${hints}`,
            ...(change.perfectStreak !== undefined ? { perfectStreak: change.perfectStreak } : {}),
            ...(change.firstClassUntil !== undefined ? { firstClassUntil: change.firstClassUntil } : {}),
            ...(profileChanged ? { activeRank: step.profile?.activeRank ?? null } : {}),
            version: sql`${players.version} + 1`,
            ...(step.logbook ? { logbookVersion: sql`${players.logbookVersion} + 1` } : {}),
            updatedAt: now,
          })
          .where(eq(players.id, principal))
          .returning();
        // The row is locked, so it cannot vanish between the SELECT and the UPDATE.
        if (!updated) throw new Error("Locked player row was not updated.");
        await this.enqueue(tx, principal, updated.version, now, step.mirrorNow === true);
        return { kind: "ok", value: step.value, player: updated };
      });
    } catch (error) {
      if (error instanceof InsufficientBalance) return { kind: "insufficient", account: error.account };
      throw error;
    }
  }

  /**
   * Create the player on first sign-in. Idempotent and race-safe: ON CONFLICT DO NOTHING means exactly one concurrent
   * caller sees created = true, writes the starter postings and enqueues; an existing player is returned unchanged.
   * The one write that does not lock first, because there is no row to lock yet. `anonymous` stamps `anonymous_since` on a NEW
   * row only (a Firebase Anonymous guest, docs/plans/guest-callsign.md G2); an existing row is never touched here.
   */
  async open(principal: string, starter: BalanceChange, options: { anonymous?: boolean } = {}): Promise<OpenResult> {
    const postings = (starter.postings ?? []).filter((posting) => {
      if (!Number.isInteger(posting.delta)) throw new Error("Ledger delta must be an integer.");
      return posting.delta !== 0;
    });
    const sum = (account: "miles" | "hints") =>
      postings.filter((posting) => posting.account === account).reduce((total, posting) => total + posting.delta, 0);
    const miles = sum("miles");
    const hints = sum("hints");
    if (miles < 0 || hints < 0) throw new Error("A starting balance cannot be negative.");
    return this.database.withTransaction(async (tx) => {
      const now = await databaseNow(tx);
      const inserted = await tx
        .insert(players)
        .values({ id: principal, miles, hints, createdAt: now, updatedAt: now, anonymousSince: options.anonymous === true ? now : null })
        .onConflictDoNothing()
        .returning({ id: players.id, version: players.version });
      const created = inserted.length === 1;
      if (inserted[0]) {
        for (const posting of postings) {
          const table = posting.account === "miles" ? milesLedger : hintLedger;
          await tx
            .insert(table)
            .values({ playerId: principal, delta: posting.delta, kind: posting.kind, ref: posting.ref, createdAt: now });
        }
        // A brand-new player has no UGS link yet (a deleted account's link went with it), so this is a no-op today;
        // it keeps every progress-creating write on the same rule.
        await this.enqueue(tx, principal, inserted[0].version, now);
      }
      const [player] = await tx.select().from(players).where(eq(players.id, principal));
      if (!player) throw new Error("Player row missing after insert.");
      return { player, created };
    });
  }

  /** Invariant 13: the guest linked (same uid), so the row is no longer a guest's. True when a stamp was cleared. */
  async clearGuest(principal: string): Promise<boolean> {
    const cleared = await this.database.db
      .update(players)
      .set({ anonymousSince: null })
      .where(and(eq(players.id, principal), isNotNull(players.anonymousSince)))
      .returning({ id: players.id });
    return cleared.length === 1;
  }

  /**
   * Invariant 14: claim or change the player's Callsign (already normalized and validated by the caller). Claiming the value the
   * player holds is `unchanged` (nothing written). A first claim is free; changing an existing value is free once (while
   * `callsign_changed_at` is NULL) and afterwards needs `cooldownMs` since the last change, else `too_soon` with the instant it
   * becomes allowed. `taken` when another player holds the value (see isCallsignConflict).
   */
  async setCallsign(principal: string, callsign: string, cooldownMs: number): Promise<CallsignWrite> {
    return this.database.withTransaction(async (tx): Promise<CallsignWrite> => {
      const [player] = await tx.select().from(players).where(eq(players.id, principal)).for("update");
      if (!player) return { kind: "no_player" };
      if (player.callsign === callsign && player.callsignClaimedAt) {
        return { kind: "unchanged", callsign, claimedAt: player.callsignClaimedAt };
      }
      const now = await databaseNow(tx);
      const change = player.callsign !== null;
      if (change && player.callsignChangedAt) {
        const changeableAt = new Date(player.callsignChangedAt.getTime() + cooldownMs);
        if (now < changeableAt) return { kind: "too_soon", changeableAt };
      }
      // The common refusal, answered without an error (a plain read; the unique index still decides a race below).
      const [holder] = await tx.select({ id: players.id }).from(players).where(and(eq(players.callsign, callsign), ne(players.id, principal)));
      if (holder) return { kind: "taken" };
      try {
        await tx
          .update(players)
          .set({ callsign, callsignClaimedAt: now, callsignChangedAt: change ? now : player.callsignChangedAt })
          .where(eq(players.id, principal));
      } catch (error) {
        // A racing claim committed the value first, or two players swapped values and this one lost the deadlock: an expected
        // refusal, so the transaction rolls back and the pooled connection is kept (ExpectedRollback), not destroyed.
        if (isCallsignConflict(error)) throw new CallsignTaken();
        throw error;
      }
      return { kind: "set", callsign, claimedAt: now };
    }).catch((error: unknown) => {
      if (error instanceof CallsignTaken) return { kind: "taken" } as const;
      throw error;
    });
  }

  /**
   * Erase this backend data for the principal. Locks the player row first, like every progress write, so an
   * in-flight Round result either commits before the delete or finds no player afterwards (404). The UGS copy cannot
   * be deleted inside this lock (no network), so the UGS id is recorded and the mirror worker deletes the item later.
   * Idempotent. Returns whether a player existed.
   */
  async erase(principal: string): Promise<boolean> {
    return this.database.withTransaction(async (tx) => {
      const [player] = await tx.select({ id: players.id }).from(players).where(eq(players.id, principal)).for("update");
      if (!player) return false;
      const now = await databaseNow(tx);
      const [link] = await tx.select().from(ugsLinks).where(eq(ugsLinks.playerId, principal));
      if (link) await queueMirrorDeletion(tx, link.ugsPlayerId, now);
      await tx.delete(players).where(eq(players.id, principal));
      return true;
    });
  }

  /**
   * Record a link that the caller has already PROVEN against UGS (the network proof stays outside; nothing here
   * calls out). `moveFrom` is a stale holder whose link moves to the caller. See invariant 11 for version rules.
   * `held` is returned before anything is written when another player holds the UGS id and is not `moveFrom`.
   * A UNIQUE violation (a racing link of the same UGS id) propagates as a DB error.
   */
  async linkUgs(principal: string, ugsPlayerId: string, moveFrom?: string): Promise<LinkResult> {
    return this.database.withTransaction(async (tx): Promise<LinkResult> => {
      // Both players are locked in id order so two opposite moves cannot deadlock.
      const ids = moveFrom ? [principal, moveFrom] : [principal];
      const locked = await tx.select().from(players).where(inArray(players.id, ids)).orderBy(asc(players.id)).for("update");
      const player = locked.find((row) => row.id === principal);
      if (!player) return { kind: "no_player" };
      const now = await databaseNow(tx);

      const [taken] = await tx
        .select({ playerId: ugsLinks.playerId })
        .from(ugsLinks)
        .where(and(eq(ugsLinks.ugsPlayerId, ugsPlayerId), ne(ugsLinks.playerId, principal)));
      if (taken && taken.playerId !== moveFrom) return { kind: "held", holder: taken.playerId };
      if (taken) {
        // The stale holder loses the link and its queued mirror, with no version bump. No deletion is queued: the UGS
        // player is the caller's now, and the caller's next write replaces the item.
        await tx.delete(ugsLinks).where(eq(ugsLinks.playerId, taken.playerId));
        await dropMirror(tx, taken.playerId);
        await tx.insert(ugsLinkEvents).values({ playerId: taken.playerId, kind: "moved_away", ugsPlayerId, createdAt: now });
      }

      const [existing] = await tx.select().from(ugsLinks).where(eq(ugsLinks.playerId, principal));
      if (existing && existing.ugsPlayerId === ugsPlayerId) {
        // Already this UGS player (a race): nothing changes, but the copy is republished at the current version.
        await this.enqueue(tx, principal, player.version, now);
        return { kind: "linked", created: false, linkedAt: existing.linkedAt };
      }
      if (existing) {
        // Replaced: the old UGS player copy is stale and no longer ours to keep.
        await queueMirrorDeletion(tx, existing.ugsPlayerId, now);
        await tx.update(ugsLinks).set({ ugsPlayerId, linkedAt: now }).where(eq(ugsLinks.playerId, principal));
        await tx
          .insert(ugsLinkEvents)
          .values({ playerId: principal, kind: "replaced", ugsPlayerId, previousUgsPlayerId: existing.ugsPlayerId, createdAt: now });
      } else {
        await tx.insert(ugsLinks).values({ playerId: principal, ugsPlayerId, linkedAt: now });
        await tx.insert(ugsLinkEvents).values({ playerId: principal, kind: "linked", ugsPlayerId, createdAt: now });
      }
      await cancelMirrorDeletion(tx, ugsPlayerId);

      // D-1: the copy target changed for a re-link to a different UGS player and for a stale-holder move, so those
      // bump the version. A first link has no earlier copy to disagree with: enqueue at the current version, no bump.
      let version = player.version;
      if (existing || taken) {
        const [updated] = await tx
          .update(players)
          .set({ version: sql`${players.version} + 1`, updatedAt: now })
          .where(eq(players.id, principal))
          .returning({ version: players.version });
        if (!updated) throw new Error("Locked player row was not updated.");
        version = updated.version;
      }
      await this.enqueue(tx, principal, version, now);
      return { kind: "linked", created: !existing, linkedAt: now };
    });
  }
}
