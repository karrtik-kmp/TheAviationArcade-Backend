import { Injectable, Logger } from "@nestjs/common";
import { and, eq, or } from "drizzle-orm";
import { PlayerBalance } from "../../balance/player-balance.js";
import type { BalanceChange } from "../../balance/player-balance.js";
import { databaseNow } from "../../database/clock.js";
import { DatabaseService } from "../../database/database.module.js";
import type { StoreEnvironment, StoreName, StoreNotificationOutcome, StoreRefundSource, StoreSubscriptionStatus } from "../../db/enums.js";
import { storeAccounts, storeClaims, storeSubscriptions, storeTransactions } from "../../db/schema.js";
import type { StoreTransactionRow } from "../../db/schema.js";
import { applySubscriptionState, recomputeFirstClassUntil, recordNotificationId, recordRefund, setNotificationOutcome } from "../../purchases/purchase-grant.js";
import { normalizeAccountToken } from "../../purchases/store-verifier.js";

/**
 * A store event, already normalized by the receiver (Apple notification, Google RTDN re-read, the catch-up sweeps): never raw store JSON.
 * `accountToken` and `environment` are checked against our own rows when given. `periodExpiresAt` is the period's own expiry (a grace
 * end is later than it) and defaults to `expiresAt`.
 */
export type LifecycleEvent =
  | {
      kind: "subscription_state";
      store: StoreName;
      originalRef: string;
      status: Exclude<StoreSubscriptionStatus, "revoked">;
      expiresAt: Date;
      periodExpiresAt?: Date;
      eventAt: Date;
      /** When the store says the event happened, if `eventAt` is something else (Google: our read time). Only the unknown-reference age uses it. */
      receivedEventAt?: Date;
      environment?: StoreEnvironment;
      accountToken?: string | null;
    }
  | {
      kind: "refund";
      store: StoreName;
      transactionRef: string;
      originalRef: string | null;
      /** Pass only: the refunded period's expiry; defaults to the transaction row's. `null` = no period check (the refund is authoritative). */
      periodExpiresAt?: Date | null;
      eventAt: Date;
      receivedEventAt?: Date;
      source: StoreRefundSource;
      environment?: StoreEnvironment;
      accountToken?: string | null;
    }
  | {
      kind: "refund_reversed";
      store: StoreName;
      originalRef: string;
      expiresAt: Date;
      eventAt: Date;
      environment?: StoreEnvironment;
      accountToken?: string | null;
    };

/** The notification record written as the first statement of the effects' transaction. */
export type NotificationRecord = { notificationId: string; type: string; subtype: string | null };

/** `retry`: an event for a reference we have not seen yet and the event is young; the receiver answers 503 and records nothing. */
export type LifecycleResult = "applied" | "ignored" | "retry";

/** An event for a reference we do not know is retried by the store for this long, then dropped (the hourly catch-up can replay it). */
export const UNKNOWN_REFUND_RETRY_WINDOW_MS = 60 * 60_000;

/** `transaction` is our row of the refunded/reversed reference (any kind); `chainRef` the Pass chain it belongs to, if any. */
type Owner = { playerId: string; transaction: StoreTransactionRow | null; chainRef: string | null; environment: StoreEnvironment | null };

/**
 * The one place a store event is applied to a player. One `PlayerBalance.update` on the owner (player row locked first); the notification
 * id, when given, is the first write inside it, so a crash leaves no id without its effects and a replay changes nothing. A notification
 * never grants: an unknown reference is only recorded or retried (the app's own POST /v1/purchases creates rows).
 */
@Injectable()
export class StoreLifecycleService {
  private readonly logger = new Logger("StoreLifecycle");

  constructor(
    private readonly balance: PlayerBalance,
    private readonly database: DatabaseService,
  ) {}

  async apply(event: LifecycleEvent, notification?: NotificationRecord): Promise<LifecycleResult> {
    const owner = await this.findOwner(event);
    if (!owner) return this.unknownReference(event, notification);
    const result = await this.balance.update(owner.playerId, async (locked): Promise<{ value: LifecycleResult; change?: BalanceChange }> => {
      const { tx, player, now } = locked;
      if (notification && !(await recordNotificationId(tx, { store: event.store, ...notification, eventAt: event.eventAt, now }))) return { value: "ignored" };
      // The id was recorded as `applied`; every other end corrects it in this same transaction.
      const end = async (outcome: StoreNotificationOutcome, change?: BalanceChange): Promise<{ value: LifecycleResult; change?: BalanceChange }> => {
        if (notification && outcome !== "applied") await setNotificationOutcome(tx, { store: event.store, notificationId: notification.notificationId, outcome });
        return { value: outcome === "applied" ? "applied" : "ignored", change };
      };
      if (event.environment && owner.environment && event.environment !== owner.environment) {
        this.logger.warn(`${event.store} ${event.kind} ignored: environment differs from the owner row`);
        return end("ignored");
      }
      if (event.accountToken) {
        const [account] = await tx.select().from(storeAccounts).where(eq(storeAccounts.playerId, player.id));
        if (!account || normalizeAccountToken(account.commerceToken) !== normalizeAccountToken(event.accountToken)) {
          this.logger.warn(`${event.store} ${event.kind} ignored: account token does not match the owner`);
          return end("ignored");
        }
      }

      const consumable = owner.transaction && owner.transaction.kind !== "first_class_pass" ? owner.transaction : null;
      if (event.kind === "refund" && consumable) {
        const refund = await recordRefund(locked, { transaction: consumable, source: event.source, refundedAt: event.eventAt });
        return refund.kind === "replay" ? end("ignored") : end("applied", refund.change);
      }
      if (consumable || !owner.chainRef) {
        // A reversed consumable refund is not re-credited (open ruling 2).
        this.logger.warn(`${event.store} ${event.kind} has nothing to change on a ${consumable ? "consumable" : "chainless"} reference`);
        return end("ignored");
      }
      const chain = { playerId: player.id, store: event.store, originalRef: owner.chainRef, eventAt: event.eventAt, now };
      const changed =
        event.kind === "subscription_state"
          ? await applySubscriptionState(tx, { ...chain, event: { kind: "state", status: event.status, expiresAt: event.expiresAt, periodExpiresAt: event.periodExpiresAt ?? event.expiresAt } })
          : event.kind === "refund"
            ? await applySubscriptionState(tx, { ...chain, event: { kind: "revoke", periodExpiresAt: event.periodExpiresAt === undefined ? (owner.transaction?.grantedUntil ?? null) : event.periodExpiresAt } })
            : await applySubscriptionState(tx, { ...chain, event: { kind: "reversed", expiresAt: event.expiresAt } });
      if (changed !== "applied") return end(changed);
      const until = await recomputeFirstClassUntil(tx, player.id);
      const same = (until?.getTime() ?? null) === (player.firstClassUntil?.getTime() ?? null);
      return end("applied", same ? undefined : { firstClassUntil: until });
    });
    if (result.kind !== "ok") return "ignored"; // the account was deleted after the owner lookup: nothing left to change
    return result.value;
  }

  /** The owner of the reference by our own rows: the transaction (a Pass one names its chain), else the Pass chain itself. */
  private async findOwner(event: LifecycleEvent): Promise<Owner | null> {
    const db = this.database.db;
    const transactionRef = event.kind === "refund" ? event.transactionRef : event.kind === "refund_reversed" ? event.originalRef : null;
    if (transactionRef !== null) {
      const [transaction] = await db
        .select()
        .from(storeTransactions)
        .where(and(eq(storeTransactions.store, event.store), eq(storeTransactions.transactionRef, transactionRef)));
      if (transaction) {
        const chainRef = transaction.kind === "first_class_pass" ? transaction.originalRef : null;
        return { playerId: transaction.playerId, transaction, chainRef, environment: transaction.environment };
      }
    }
    if (event.originalRef === null) return null;
    const [chain] = await db
      .select()
      .from(storeSubscriptions)
      .where(and(eq(storeSubscriptions.store, event.store), eq(storeSubscriptions.originalRef, event.originalRef)));
    if (!chain) return null;
    const [sample] = await db
      .select({ environment: storeTransactions.environment })
      .from(storeTransactions)
      .where(and(eq(storeTransactions.store, event.store), eq(storeTransactions.originalRef, event.originalRef)))
      .limit(1);
    return { playerId: chain.playerId, transaction: null, chainRef: event.originalRef, environment: sample?.environment ?? null };
  }

  /**
   * No row of ours. For any event: a reference with no tombstone (deleted account) is not recorded while the event is under an hour old:
   * `retry`, so the store sends it again (the app's own POST may not have landed yet); after that it is recorded `unknown_ref` and dropped.
   * A tombstoned reference (account deleted) is recorded `tombstoned` and dropped at once. A notification never grants.
   */
  private async unknownReference(event: LifecycleEvent, notification?: NotificationRecord): Promise<LifecycleResult> {
    const claims = [];
    const transactionRef = event.kind === "refund" ? event.transactionRef : event.kind === "refund_reversed" ? event.originalRef : null;
    if (transactionRef !== null) claims.push(and(eq(storeClaims.kind, "transaction"), eq(storeClaims.ref, transactionRef)));
    if (event.originalRef) claims.push(and(eq(storeClaims.kind, "subscription"), eq(storeClaims.ref, event.originalRef)));
    const [tombstone] = claims.length
      ? await this.database.db
          .select({ ref: storeClaims.ref })
          .from(storeClaims)
          .where(and(eq(storeClaims.store, event.store), or(...claims)))
      : [];
    if (!tombstone) {
      const now = await databaseNow(this.database.db);
      const age = event.kind === "refund_reversed" ? event.eventAt : (event.receivedEventAt ?? event.eventAt);
      if (now.getTime() - age.getTime() < UNKNOWN_REFUND_RETRY_WINDOW_MS) return "retry";
    }
    this.logger.warn(`${event.store} ${event.kind} for a reference we do not hold: dropped`);
    if (notification) {
      const outcome = tombstone ? "tombstoned" : "unknown_ref";
      await this.database.withTransaction(async (tx) => {
        await recordNotificationId(tx, { store: event.store, ...notification, eventAt: event.eventAt, outcome, now: await databaseNow(tx) });
      });
    }
    return "ignored";
  }
}
