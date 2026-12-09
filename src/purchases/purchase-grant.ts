import { and, eq, sql } from "drizzle-orm";
import { databaseClock } from "../database/clock.js";
import type { Database, Tx } from "../database/database.module.js";
import type { BalanceChange, LockedPlayer } from "../balance/player-balance.js";
import {
  adminAudit,
  passGrants,
  players,
  storeAckQueue,
  storeClaims,
  storeNotifications,
  storeRefunds,
  storeSweepState,
  storeSubscriptions,
  storeTransactions,
} from "../db/schema.js";
import type { StoreSubscriptionRow, StoreTransactionRow } from "../db/schema.js";
import type { StoreClaimKind, StoreName, StoreNotificationOutcome, StoreProductKind, StoreRefundKind, StoreRefundSource, StoreSubscriptionStatus } from "../db/enums.js";
import type { StoreProduct } from "../store/catalog.js";
import type { VerifiedTransaction } from "./store-verifier.js";

/**
 * The ONLY writer of store_transactions, store_subscriptions, store_claims, store_refunds, store_notifications and store_ack_queue
 * (test/balance-guard.test.ts; the acknowledge sweeper's own claim and delete of queue rows live in src/store/store-ack-queue.ts). Every function takes the open
 * transaction of `PlayerBalance.update`, so the player row is already locked: order under the lock is transactions, then
 * subscriptions, then the firstClassUntil recompute. No network, no clock (`now` is the database instant of the call).
 */

export type ClaimResult =
  | { kind: "new"; row: StoreTransactionRow }
  | { kind: "replay"; row: StoreTransactionRow }
  | { kind: "other" }
  /** A new row was inserted but the reference was granted before (to a player since deleted): the caller rolls the row back. */
  | { kind: "remembered" };

/**
 * Record the transaction under UNIQUE (store, transaction_ref). A reference another player already holds writes nothing
 * (`other`); the same player's earlier row is a replay. The snapshot (granted hints / Miles / until) comes from the catalog row as read
 * under the lock, so a later catalog edit never changes it.
 */
export async function claimTransaction(
  tx: Tx,
  input: { playerId: string; product: StoreProduct; transaction: VerifiedTransaction; now: Date },
): Promise<ClaimResult> {
  const { playerId, product, transaction, now } = input;
  const isPass = product.kind === "first_class_pass";
  let grantedHints: number | null = null;
  let grantedMiles: number | null = null;
  switch (product.kind) {
    case "hint_pack":
      if (product.hints === null) throw new Error(`Hint pack ${product.productId} has no hint count.`);
      grantedHints = product.hints;
      break;
    case "miles_pack":
      if (product.miles === null) throw new Error(`Miles pack ${product.productId} has no Miles amount.`);
      grantedMiles = product.miles;
      break;
    case "first_class_pass":
      break;
    default: {
      const unhandled: never = product.kind;
      throw new Error(`No grant snapshot for kind ${String(unhandled)}`);
    }
  }
  const [inserted] = await tx
    .insert(storeTransactions)
    .values({
      store: transaction.store,
      transactionRef: transaction.transactionRef,
      playerId,
      productId: product.productId,
      kind: product.kind,
      environment: transaction.environment,
      orderId: transaction.orderId,
      originalRef: isPass ? transaction.originalRef : null,
      purchasedAt: transaction.purchasedAt,
      grantedHints,
      grantedMiles,
      grantedUntil: isPass ? transaction.expiresAt : null,
      createdAt: now,
    })
    .onConflictDoNothing({ target: [storeTransactions.store, storeTransactions.transactionRef] })
    .returning();
  if (inserted) {
    // Account deletion removes the purchase rows but never this tombstone: a reference seen before can never be granted again.
    const claimed = await rememberClaim(tx, transaction.store, "transaction", transaction.transactionRef, now);
    return claimed ? { kind: "new", row: inserted } : { kind: "remembered" };
  }

  const [existing] = await tx
    .select()
    .from(storeTransactions)
    .where(and(eq(storeTransactions.store, transaction.store), eq(storeTransactions.transactionRef, transaction.transactionRef)));
  // The conflicting row was committed (that is what DO NOTHING waits for); it can only vanish if its player was just erased.
  if (!existing) throw new Error("Store transaction vanished after a conflict.");
  return existing.playerId === playerId ? { kind: "replay", row: existing } : { kind: "other" };
}

/** Insert the tombstone; false when it already exists (an earlier owner was deleted). */
async function rememberClaim(tx: Tx, store: StoreName, kind: StoreClaimKind, ref: string, now: Date): Promise<boolean> {
  const rows = await tx
    .insert(storeClaims)
    .values({ store, kind, ref, createdAt: now })
    .onConflictDoNothing({ target: [storeClaims.store, storeClaims.kind, storeClaims.ref] })
    .returning({ ref: storeClaims.ref });
  return rows.length === 1;
}

/**
 * Upsert the Pass subscription chain: a renewal raises `expires_at` (never lowers it) and sets the status back to `active`. The
 * owner is set once: a chain held by another player updates nothing, and a NEW chain whose reference was granted before (to a
 * player since deleted) is refused; both answer false and the caller rolls the transaction row back. A renewal of the caller's own
 * chain never touches store_claims.
 */
export async function claimSubscription(
  tx: Tx,
  input: { playerId: string; product: StoreProduct; transaction: VerifiedTransaction; expiresAt: Date; now: Date },
): Promise<boolean> {
  const { playerId, product, transaction, expiresAt, now } = input;
  if (!transaction.originalRef) throw new Error("A Pass transaction needs an original reference.");
  const rows = await tx
    .insert(storeSubscriptions)
    .values({
      store: transaction.store,
      originalRef: transaction.originalRef,
      playerId,
      productId: product.productId,
      status: "active",
      expiresAt,
      periodExpiresAt: expiresAt,
      stateAsOf: now,
      lastEventAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [storeSubscriptions.store, storeSubscriptions.originalRef],
      set: {
        expiresAt: sql`GREATEST(${storeSubscriptions.expiresAt}, excluded.expires_at)`,
        // A revoked chain (refund) is left only by a claim that reaches past the expiry it had (store-lifecycle plan, gate amendments).
        // A claim of an older period than the row's changes no status (the period key, as in applySubscriptionState).
        status: sql`CASE WHEN ${storeSubscriptions.status} = 'revoked' AND excluded.expires_at <= ${storeSubscriptions.expiresAt} THEN 'revoked' WHEN excluded.period_expires_at < ${storeSubscriptions.periodExpiresAt} THEN ${storeSubscriptions.status} ELSE 'active' END`,
        periodExpiresAt: sql`GREATEST(${storeSubscriptions.periodExpiresAt}, excluded.period_expires_at)`,
        stateAsOf: sql`GREATEST(${storeSubscriptions.stateAsOf}, excluded.state_as_of)`,
        lastEventAt: sql`GREATEST(${storeSubscriptions.lastEventAt}, excluded.last_event_at)`,
        updatedAt: now,
      },
      setWhere: sql`${storeSubscriptions.playerId} = excluded.player_id`,
    })
    .returning({ playerId: storeSubscriptions.playerId, created: sql<boolean>`(xmax = 0)` });
  const [row] = rows;
  if (!row) return false;
  if (!row.created) return true;
  return rememberClaim(tx, transaction.store, "subscription", transaction.originalRef, now);
}

/**
 * The player's First Class expiry: the greater of the latest `expires_at` over their `active` and `grace` subscriptions and the latest
 * staff grant `ends_at` (docs/plans/staff-grants.md B7). GREATEST skips a null side, so either may be absent; both absent is null.
 */
export async function recomputeFirstClassUntil(tx: Tx, playerId: string): Promise<Date | null> {
  const [row] = await tx
    .select({
      until: sql`GREATEST(
        (SELECT max(${storeSubscriptions.expiresAt}) FROM ${storeSubscriptions}
          WHERE ${storeSubscriptions.playerId} = ${playerId} AND ${storeSubscriptions.status} IN ('active', 'grace')),
        (SELECT max(${passGrants.endsAt}) FROM ${passGrants} WHERE ${passGrants.playerId} = ${playerId}))`.mapWith(storeSubscriptions.expiresAt),
    })
    .from(players)
    .where(eq(players.id, playerId));
  return (row?.until as Date | null | undefined) ?? null;
}

/** What a store event may do to a Pass chain (docs/plans/store-lifecycle.md, gate amendments). `expiresAt` is what to store; `periodExpiresAt` is the period's own expiry (a grace end is later). */
export type SubscriptionEvent =
  | { kind: "state"; status: Exclude<StoreSubscriptionStatus, "revoked">; expiresAt: Date; periodExpiresAt: Date }
  | { kind: "revoke"; periodExpiresAt: Date | null }
  | { kind: "reversed"; expiresAt: Date };

/**
 * Apply one store event to the player's chain row (the player row is locked by the caller). Content ordering, no clock. The stale key is
 * the PERIOD expiry (`period_expires_at`; `expires_at` is the entitlement end and equals the grace end during grace): an event whose period
 * ends before the row's is stale; at an equal period an event taken before the row's `state_as_of` is stale too (equal re-applies), so a late
 * old renewal cannot overwrite newer grace state while a grace then EXPIRED of the same period applies. A revoke is judged by the period key
 * alone (a refund is final; a catch-up refund legitimately predates later state) and a null period always applies. A `revoked` chain stays
 * revoked unless an event reaches past its period, or `reversed` arrives. `expires_at` never moves backwards.
 * Returns `stale` for an out-of-order event and `ignored` for a row we do not hold or an event with nothing to change.
 */
export async function applySubscriptionState(
  tx: Tx,
  input: { playerId: string; store: StoreName; originalRef: string; event: SubscriptionEvent; eventAt: Date; now: Date },
): Promise<"applied" | "stale" | "ignored"> {
  const { playerId, store, originalRef, event, eventAt, now } = input;
  const [row] = await tx
    .select()
    .from(storeSubscriptions)
    .where(and(eq(storeSubscriptions.store, store), eq(storeSubscriptions.originalRef, originalRef), eq(storeSubscriptions.playerId, playerId)));
  if (!row) return "ignored";
  const next = nextChainState(row, event, eventAt);
  if (next === "stale" || next === "ignored") return next;
  const later = (a: Date, b: Date) => (a.getTime() > b.getTime() ? a : b);
  await tx
    .update(storeSubscriptions)
    .set({
      status: next.status,
      expiresAt: later(next.expiresAt, row.expiresAt),
      periodExpiresAt: later(next.periodExpiresAt, row.periodExpiresAt),
      stateAsOf: later(eventAt, row.stateAsOf),
      lastEventAt: later(eventAt, row.lastEventAt),
      updatedAt: now,
    })
    .where(and(eq(storeSubscriptions.store, store), eq(storeSubscriptions.originalRef, originalRef)));
  return "applied";
}

function nextChainState(
  row: StoreSubscriptionRow,
  event: SubscriptionEvent,
  eventAt: Date,
): { status: StoreSubscriptionStatus; expiresAt: Date; periodExpiresAt: Date } | "stale" | "ignored" {
  const held = row.periodExpiresAt.getTime();
  switch (event.kind) {
    case "revoke":
      if (row.status === "revoked") return "ignored";
      return event.periodExpiresAt !== null && event.periodExpiresAt.getTime() < held ? "stale" : { status: "revoked", expiresAt: row.expiresAt, periodExpiresAt: row.periodExpiresAt };
    case "reversed":
      return row.status === "revoked" ? { status: "active", expiresAt: event.expiresAt, periodExpiresAt: event.expiresAt } : "ignored";
    case "state": {
      const period = event.periodExpiresAt.getTime();
      const next = { status: event.status, expiresAt: event.expiresAt, periodExpiresAt: event.periodExpiresAt };
      if (row.status === "revoked") return period > held ? next : "stale";
      return period < held || (period === held && eventAt.getTime() < row.stateAsOf.getTime()) ? "stale" : next;
    }
  }
}

export type RefundRecorded = { kind: "replay" } | { kind: "refunded"; granted: number; clawed: number; change?: BalanceChange };

/**
 * Record a refunded consumable and decide its clawback (MP-3 / R5): the player gives back at most the Miles (or hints) still held, read from
 * the locked row, never below 0. UNIQUE (store, transaction_ref) makes a replay write nothing. The posting is returned as a `change` for the
 * caller's PlayerBalance step (this file never writes a ledger); a zero clawback returns none, so `players.version` does not move. The
 * audit row (target = the player, no reference or token) is written here, in the same transaction.
 */
export async function recordRefund(
  locked: Pick<LockedPlayer, "tx" | "player" | "now">,
  input: { transaction: StoreTransactionRow; source: StoreRefundSource; refundedAt: Date },
): Promise<RefundRecorded> {
  const { tx, player, now } = locked;
  const { transaction, source, refundedAt } = input;
  const kind = transaction.kind as StoreProductKind;
  if (kind !== "hint_pack" && kind !== "miles_pack") throw new Error(`A ${kind} transaction is not a consumable refund.`);
  const granted = kind === "miles_pack" ? transaction.grantedMiles : transaction.grantedHints;
  if (granted === null) throw new Error("A consumable transaction has no granted amount.");
  const held = kind === "miles_pack" ? player.miles : player.hints;
  const clawed = Math.min(granted, Math.max(0, held));
  const inserted = await tx
    .insert(storeRefunds)
    .values({
      store: transaction.store,
      transactionRef: transaction.transactionRef,
      playerId: player.id,
      productId: transaction.productId,
      kind: kind satisfies StoreRefundKind,
      granted,
      clawed,
      source,
      refundedAt,
      createdAt: now,
    })
    .onConflictDoNothing({ target: [storeRefunds.store, storeRefunds.transactionRef] })
    .returning({ id: storeRefunds.id });
  if (inserted.length === 0) return { kind: "replay" };
  await tx.insert(adminAudit).values({
    actor: `store:${source}`,
    action: "store_refund",
    target: player.id,
    detail: { store: transaction.store, productKind: kind, granted, clawed, shortfall: granted - clawed },
    createdAt: now,
  });
  const ref = `${transaction.store}:${transaction.transactionRef}`;
  const change: BalanceChange | undefined =
    clawed === 0
      ? undefined
      : { postings: [kind === "miles_pack" ? { account: "miles", kind: "store_refund", ref, delta: -clawed } : { account: "hints", kind: "store_refund", ref, delta: -clawed }] };
  return { kind: "refunded", granted, clawed, change };
}

/**
 * Insert the notification id (Apple notificationUUID, Google messageId). False = already applied: a replay that must change nothing.
 * `eventAt` is the store's event time (defaults to `now`). The outcome starts as `applied`; the handler corrects it in the same transaction with `setNotificationOutcome`.
 */
export async function recordNotificationId(
  tx: Tx,
  input: { store: StoreName; notificationId: string; type: string; subtype: string | null; eventAt?: Date; outcome?: StoreNotificationOutcome; now: Date },
): Promise<boolean> {
  const rows = await tx
    .insert(storeNotifications)
    .values({ store: input.store, notificationId: input.notificationId, type: input.type, subtype: input.subtype, eventAt: input.eventAt ?? input.now, outcome: input.outcome ?? "applied", receivedAt: input.now })
    .onConflictDoNothing({ target: [storeNotifications.store, storeNotifications.notificationId] })
    .returning({ id: storeNotifications.id });
  return rows.length === 1;
}

/** Correct the outcome of an id recorded earlier in the same transaction. */
export async function setNotificationOutcome(tx: Tx, input: { store: StoreName; notificationId: string; outcome: StoreNotificationOutcome }): Promise<void> {
  await tx
    .update(storeNotifications)
    .set({ outcome: input.outcome })
    .where(and(eq(storeNotifications.store, input.store), eq(storeNotifications.notificationId, input.notificationId)));
}

/** First retry of a queued acknowledge, after the inline attempt had its chance. */
export const ACKNOWLEDGE_FIRST_RETRY_MS = 2 * 60_000;

/** Queue a Google purchase for the durable acknowledge sweeper; an existing row (a replay) is left alone. */
export async function enqueueAcknowledge(
  tx: Tx,
  input: { purchaseToken: string; productId: string; kind: StoreProductKind; subscription: boolean; now: Date },
): Promise<void> {
  await tx
    .insert(storeAckQueue)
    .values({
      store: "google",
      purchaseToken: input.purchaseToken,
      productId: input.productId,
      kind: input.kind,
      subscription: input.subscription,
      createdAt: input.now,
      nextAttemptAt: new Date(input.now.getTime() + ACKNOWLEDGE_FIRST_RETRY_MS),
    })
    .onConflictDoNothing({ target: [storeAckQueue.store, storeAckQueue.purchaseToken] });
}

/** The inline acknowledge succeeded: drop the queue row (the sweeper's own deletes are in src/store/store-ack-queue.ts). */
export async function dequeueAcknowledge(db: Pick<Tx, "delete">, purchaseToken: string): Promise<void> {
  await db.delete(storeAckQueue).where(and(eq(storeAckQueue.store, "google"), eq(storeAckQueue.purchaseToken, purchaseToken)));
}

// ---- Hourly store jobs (store_sweep_state): lease and last success by database time ------------------------------------------------

/** A job's lease length; a crashed run is retried after it. */
export const SWEEP_LEASE_MS = 15 * 60_000;
/** After a failed run the job waits this long before the next try (the lease is simply left to run out). */
export const SWEEP_FAILURE_BACKOFF_MS = 10 * 60_000;

export type SweepClaim = { startedAt: Date; lastSuccessAt: Date | null };

/**
 * Take the lease of `job` if nobody holds it and its last success is at least `everyMs` old (several instances therefore do not repeat the
 * hour's job). One statement, database clock. Null = not due or held by another instance.
 */
export async function claimSweep(db: Database | Tx, job: string, everyMs: number, leaseMs: number = SWEEP_LEASE_MS): Promise<SweepClaim | null> {
  const result = await db.execute(sql`
    INSERT INTO store_sweep_state (job, lease_until) VALUES (${job}, ${databaseClock()} + ${leaseMs}::double precision * interval '1 millisecond')
    ON CONFLICT (job) DO UPDATE SET lease_until = ${databaseClock()} + ${leaseMs}::double precision * interval '1 millisecond'
      WHERE (store_sweep_state.lease_until IS NULL OR store_sweep_state.lease_until <= ${databaseClock()})
        AND (store_sweep_state.last_success_at IS NULL OR store_sweep_state.last_success_at <= ${databaseClock()} - ${everyMs}::double precision * interval '1 millisecond')
    RETURNING ${databaseClock()} AS started_at, last_success_at`);
  const row = result.rows[0] as { started_at: Date | string; last_success_at: Date | string | null } | undefined;
  return row ? { startedAt: new Date(row.started_at), lastSuccessAt: row.last_success_at ? new Date(row.last_success_at) : null } : null;
}

/**
 * Finish a claimed run. Success records the run's START as the last success (so the next window overlaps what happened during the run)
 * and frees the lease; failure keeps `last_success_at` and holds the lease for the backoff.
 */
export async function finishSweep(db: Database | Tx, job: string, outcome: { success: true; startedAt: Date } | { success: false }): Promise<void> {
  if (outcome.success) {
    await db.update(storeSweepState).set({ lastSuccessAt: outcome.startedAt, leaseUntil: null }).where(eq(storeSweepState.job, job));
    return;
  }
  await db
    .update(storeSweepState)
    .set({ leaseUntil: sql`${databaseClock()} + ${SWEEP_FAILURE_BACKOFF_MS}::double precision * interval '1 millisecond'` })
    .where(eq(storeSweepState.job, job));
}

/** Retention of the notification ids (the store's own redelivery window is far shorter). Returns the number deleted. */
export async function pruneNotificationIds(db: Database | Tx, olderThanDays: number): Promise<number> {
  const result = await db.execute(sql`DELETE FROM store_notifications WHERE received_at < ${databaseClock()} - ${olderThanDays}::double precision * interval '1 day'`);
  return result.rowCount ?? 0;
}
