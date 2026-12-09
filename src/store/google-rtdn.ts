import { createHash } from "node:crypto";
import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { and, eq } from "drizzle-orm";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { JWTVerifyGetKey } from "jose";
import { z } from "zod";
import { AuthUnavailableError, failClosedKeys } from "../auth/firebase.js";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";
import { databaseNow } from "../database/clock.js";
import { DatabaseService } from "../database/database.module.js";
import type { StoreRefundSource, StoreSubscriptionStatus } from "../db/enums.js";
import { storeNotifications, storeSubscriptions, storeTransactions } from "../db/schema.js";
import { recordNotificationId } from "../purchases/purchase-grant.js";
import type { GoogleRead, GoogleSubscriptionRead, GoogleVoidedPurchase } from "../purchases/google-store-verifier.js";
import { StoreLifecycleService, UNKNOWN_REFUND_RETRY_WINDOW_MS } from "./lifecycle/store-lifecycle.service.js";
import type { LifecycleEvent, LifecycleResult } from "./lifecycle/store-lifecycle.service.js";

/**
 * Google Play real-time developer notifications (docs/plans/store-lifecycle.md T34, research note 2026-12-08). Pub/Sub pushes a signal;
 * the signal is never trusted: a subscription event is re-read from Play before the transaction, a voided purchase is confirmed against
 * Play before any write, and amounts and players come only from our rows. Logs carry 12-hex hashes, never a token or the payload.
 */

const GOOGLE_CERTS = new URL("https://www.googleapis.com/oauth2/v3/certs");
const PLAY_CALL_TIMEOUT_MS = 10_000;
/** Hourly sweep: 30 queries per 30 s, so a page every 2 s stays far below. */
export const VOIDED_PAGE_PAUSE_MS = 2_000;
const VOIDED_MAX_WINDOW_MS = 30 * 86_400_000;
const MAX_SWEEP_PAGES = 50;
/** Below the worker's 15-minute lease (SWEEP_LEASE_MS), so the lease never lapses under a running sweep. */
const SWEEP_BUDGET_MS = 10 * 60_000;

/** What the receiver needs from Play (GoogleStoreVerifier implements it); a fake in tests. */
export interface GooglePlayReader {
  readSubscription(token: string, signal: AbortSignal): Promise<GoogleRead<GoogleSubscriptionRead>>;
  readOneTimePurchase(token: string, productId: string, signal: AbortSignal): Promise<GoogleRead<{ voided: boolean }>>;
  listVoidedPurchases(
    input: { startTime: Date; endTime: Date; pageToken?: string },
    signal: AbortSignal,
  ): Promise<GoogleRead<{ entries: GoogleVoidedPurchase[]; nextPageToken: string | null }>>;
}

export const GOOGLE_PLAY_READER = Symbol("GOOGLE_PLAY_READER");
/** Test seam: replaces the remote Google certificate set. */
export const GOOGLE_PUSH_KEYS = Symbol("GOOGLE_PUSH_KEYS");
export const GOOGLE_SWEEP_OPTIONS = Symbol("GOOGLE_SWEEP_OPTIONS");

const hash12 = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 12);

// ---- Push authentication -------------------------------------------------------------------------------------------------------------

export type PushAuthResult = "ok" | "unauthorized" | "unavailable";

/** The Pub/Sub push's OIDC token: RS256, Google's issuer, our audience, the configured service account, verified email. Checked before the body is read. */
export class GooglePushAuth {
  private readonly keys: JWTVerifyGetKey;

  constructor(
    private readonly settings: { audience: string; serviceAccount: string },
    keys?: JWTVerifyGetKey,
  ) {
    // A failure to fetch Google's certificates is ours (503, Pub/Sub retries), never a 401.
    this.keys = failClosedKeys(keys ?? createRemoteJWKSet(GOOGLE_CERTS, { timeoutDuration: 5_000 }));
  }

  async check(header: string | undefined): Promise<PushAuthResult> {
    const match = /^Bearer ([A-Za-z0-9._-]{1,8192})$/.exec(header ?? "");
    if (!match?.[1]) return "unauthorized";
    try {
      const { payload } = await jwtVerify(match[1], this.keys, {
        algorithms: ["RS256"],
        issuer: ["https://accounts.google.com", "accounts.google.com"],
        audience: this.settings.audience,
        clockTolerance: 30,
        requiredClaims: ["exp", "iat", "email"],
      });
      return payload.email === this.settings.serviceAccount && payload.email_verified === true ? "ok" : "unauthorized";
    } catch (error) {
      return error instanceof AuthUnavailableError ? "unavailable" : "unauthorized";
    }
  }
}

// ---- Body and notification shapes ----------------------------------------------------------------------------------------------------

/** A Play purchase token as the API paths take it (checked before it reaches a URL). */
const purchaseTokenSchema = z.string().regex(/^[A-Za-z0-9._-]{1,1024}$/);

/**
 * Pub/Sub push envelope, bounded but lenient (Pub/Sub may add fields): checked only after the OIDC token, and a body that fails it is
 * acknowledged and logged, never answered 4xx (a retry cannot fix it and Pub/Sub would redeliver for days).
 */
export const pushBodySchema = z.object({
  message: z.object({
    data: z.string().min(1).max(16_384),
    messageId: z.string().min(1).max(100),
    publishTime: z.string().max(64).optional(),
    attributes: z.record(z.string(), z.string()).optional(),
  }),
  subscription: z.string().max(512).optional(),
});

/** The decoded DeveloperNotification. Not strict: Google adds fields. */
const developerNotificationSchema = z.object({
  packageName: z.string(),
  eventTimeMillis: z.union([z.string(), z.number()]).optional(),
  subscriptionNotification: z.object({ notificationType: z.number().int(), purchaseToken: purchaseTokenSchema }).optional(),
  voidedPurchaseNotification: z
    .object({ purchaseToken: purchaseTokenSchema, orderId: z.string().max(256).optional(), productType: z.number().int(), refundType: z.number().int().optional() })
    .optional(),
  oneTimeProductNotification: z.unknown().optional(),
  testNotification: z.unknown().optional(),
});

export type RtdnResult = { status: 200 | 401 | 503; outcome: string };

/** Play's subscription state to our chain status; anything else (pending, unknown) changes nothing. */
const STATE_STATUS: Readonly<Record<string, Exclude<StoreSubscriptionStatus, "revoked">>> = {
  SUBSCRIPTION_STATE_ACTIVE: "active",
  SUBSCRIPTION_STATE_CANCELED: "active", // cancelled but paid until the expiry
  SUBSCRIPTION_STATE_IN_GRACE_PERIOD: "grace",
  SUBSCRIPTION_STATE_ON_HOLD: "on_hold",
  SUBSCRIPTION_STATE_PAUSED: "on_hold",
  SUBSCRIPTION_STATE_EXPIRED: "expired",
};

export function subscriptionStatus(state: string | null): Exclude<StoreSubscriptionStatus, "revoked"> | undefined {
  return state === null ? undefined : STATE_STATUS[state];
}

// ---- Voided purchases (shared by the push and the hourly sweep) -------------------------------------------------------------------

type Built =
  | { kind: "event"; event: LifecycleEvent }
  /** No row of ours: the lifecycle decides (retry while young, else drop). */
  | { kind: "unknown"; event: LifecycleEvent }
  | { kind: "unavailable" }
  /** Play shows the purchase as not voided (it may lag the push). */
  | { kind: "unconfirmed" }
  /** Play no longer knows the token: nothing to confirm; the voided sweep decides. */
  | { kind: "gone" };

/**
 * The refund event of a voided purchase, from our own rows. One-time: our consumable row by purchase token. Subscription: our chain by
 * token; the voided order must be the chain's latest successful order, else an earlier period was refunded and the current one is paid
 * (the event then carries a period that ends before the row's expiry, so the lifecycle ignores it). `confirm`: ask Play first (the push);
 * the voided list is Play itself, so the sweep skips it for one-time purchases.
 */
async function buildVoidedRefund(
  deps: { database: DatabaseService; play: GooglePlayReader },
  input: { token: string; orderId: string | null; productType: number | null; eventAt: Date; source: StoreRefundSource; confirm: boolean },
): Promise<Built> {
  const { database, play } = deps;
  const { token, orderId, eventAt, source } = input;
  const signal = AbortSignal.timeout(PLAY_CALL_TIMEOUT_MS);
  const [consumable] = await database.db
    .select({ productId: storeTransactions.productId, kind: storeTransactions.kind })
    .from(storeTransactions)
    .where(and(eq(storeTransactions.store, "google"), eq(storeTransactions.transactionRef, token)));
  if (consumable && consumable.kind !== "first_class_pass") {
    const event: LifecycleEvent = { kind: "refund", store: "google", transactionRef: token, originalRef: null, eventAt, source };
    if (!input.confirm) return { kind: "event", event };
    const read = await play.readOneTimePurchase(token, consumable.productId, signal);
    if (read.kind === "unavailable") return { kind: "unavailable" };
    if (read.kind === "gone") return { kind: "gone" };
    return read.value.voided ? { kind: "event", event } : { kind: "unconfirmed" };
  }
  const [chain] = await database.db
    .select({ originalRef: storeSubscriptions.originalRef })
    .from(storeSubscriptions)
    .where(and(eq(storeSubscriptions.store, "google"), eq(storeSubscriptions.originalRef, token)));
  if (!chain) {
    if (input.productType === null) return { kind: "gone" };
    const event: LifecycleEvent = { kind: "refund", store: "google", transactionRef: input.productType === 1 ? (orderId ?? token) : token, originalRef: input.productType === 1 ? token : null, eventAt, source };
    return { kind: "unknown", event };
  }
  const read = await play.readSubscription(token, signal);
  if (read.kind === "unavailable") return { kind: "unavailable" };
  if (read.kind === "gone") return { kind: "gone" };
  const { state, expiresAt, latestOrderId } = read.value;
  const latest = orderId !== null && orderId === latestOrderId;
  // An earlier order's refund is ignored by the lifecycle whatever the state, so only the latest order needs Play to show the end.
  if (input.confirm && latest && state !== "SUBSCRIPTION_STATE_EXPIRED") return { kind: "unconfirmed" };
  const event: LifecycleEvent = {
    kind: "refund",
    store: "google",
    transactionRef: orderId ?? token,
    originalRef: token,
    // The void is authoritative for the latest order (Play may shorten expiryTime on refund): no period check. An earlier order's refund
    // leaves the paid current period alone: a period that ends before the row's expiry is ignored.
    periodExpiresAt: latest ? null : new Date(0),
    eventAt,
    source,
  };
  return { kind: "event", event };
}

// ---- The receiver --------------------------------------------------------------------------------------------------------------------

@Injectable()
export class GoogleRtdnService {
  private readonly logger = new Logger("GoogleRtdn");
  private readonly auth: GooglePushAuth | undefined;

  constructor(
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, "google" | "storeNotifications">,
    private readonly lifecycle: StoreLifecycleService,
    private readonly database: DatabaseService,
    @Inject(GOOGLE_PLAY_READER) private readonly play: GooglePlayReader,
    @Optional() @Inject(GOOGLE_PUSH_KEYS) keys?: JWTVerifyGetKey,
  ) {
    const pubsub = config.google?.pubsub;
    this.auth = pubsub ? new GooglePushAuth(pubsub, keys) : undefined;
  }

  /** The push route's whole logic. 200 acknowledges (also for a message that changes nothing); 401 and 503 make Pub/Sub retry. */
  async handle(authorization: string | undefined, body: unknown): Promise<RtdnResult> {
    if (!this.auth || this.config.storeNotifications === "off") return { status: 503, outcome: "disabled" };
    const auth = await this.auth.check(authorization);
    if (auth !== "ok") return auth === "unavailable" ? { status: 503, outcome: "keys_unavailable" } : { status: 401, outcome: "unauthorized" };
    const started = Date.now();
    const push = pushBodySchema.safeParse(body);
    if (!push.success) {
      this.logger.warn("google.rtdn outcome=malformed_body");
      return { status: 200, outcome: "malformed_body" };
    }
    const { messageId, data } = push.data.message;
    const log = { type: "none", subtype: null as string | null };
    const result = await this.process(messageId, data, log);
    this.logger.log(
      `google.rtdn type=${log.type} subtype=${log.subtype ?? "none"} outcome=${result.outcome} notificationId=${hash12(messageId)} durationMs=${Date.now() - started}`,
    );
    return result;
  }

  private async process(messageId: string, data: string, log: { type: string; subtype: string | null }): Promise<RtdnResult> {
    const [seen] = await this.database.db
      .select({ id: storeNotifications.id })
      .from(storeNotifications)
      .where(and(eq(storeNotifications.store, "google"), eq(storeNotifications.notificationId, messageId)));
    if (seen) return { status: 200, outcome: "duplicate" };

    let notification: z.infer<typeof developerNotificationSchema>;
    try {
      notification = developerNotificationSchema.parse(JSON.parse(Buffer.from(data, "base64").toString("utf8")));
    } catch {
      // Authenticated but unreadable: a retry can never fix it, so it is acknowledged and logged.
      return { status: 200, outcome: "malformed" };
    }
    if (notification.packageName !== this.config.google?.packageName) return { status: 200, outcome: "wrong_package" };
    const eventMillis = Number(notification.eventTimeMillis);
    const eventAt = Number.isFinite(eventMillis) && eventMillis > 0 ? new Date(eventMillis) : await databaseNow(this.database.db);

    if (notification.testNotification !== undefined) {
      log.type = "test";
      return { status: 200, outcome: "test" };
    }
    if (notification.subscriptionNotification) {
      const { notificationType, purchaseToken } = notification.subscriptionNotification;
      log.type = "subscription";
      log.subtype = String(notificationType);
      return this.subscription(purchaseToken, eventAt, { notificationId: messageId, type: log.type, subtype: log.subtype });
    }
    if (notification.voidedPurchaseNotification) {
      const { purchaseToken, orderId, productType } = notification.voidedPurchaseNotification;
      log.type = "voided";
      log.subtype = String(productType);
      if (productType !== 1 && productType !== 2) return { status: 200, outcome: "ignored_product_type" };
      return this.voided({ token: purchaseToken, orderId: orderId ?? null, productType, eventAt }, { notificationId: messageId, type: log.type, subtype: log.subtype });
    }
    // One-time product notifications (the grant is the app's job; the sweeper acknowledges), pending refund reviews and unknown kinds.
    log.type = notification.oneTimeProductNotification !== undefined ? "one_time" : "other";
    return { status: 200, outcome: "ignored" };
  }

  /** Every subscription notification type (known or not) is only a signal to re-read; the state decides. */
  private async subscription(token: string, eventAt: Date, record: { notificationId: string; type: string; subtype: string }): Promise<RtdnResult> {
    // The database instant before the Play call: what Play said is as of then, so it orders against other events by that time.
    const readAt = await databaseNow(this.database.db);
    const read = await this.play.readSubscription(token, AbortSignal.timeout(PLAY_CALL_TIMEOUT_MS));
    if (read.kind === "unavailable") return { status: 503, outcome: "read_failed" };
    if (read.kind === "gone") {
      await this.recordIgnored(record, readAt);
      return { status: 200, outcome: "token_gone" };
    }
    const status = subscriptionStatus(read.value.state);
    if (!status || !read.value.expiresAt) return { status: 200, outcome: "ignored_state" };
    const result = await this.lifecycle.apply(
      { kind: "subscription_state", store: "google", originalRef: token, status, expiresAt: read.value.expiresAt, eventAt: readAt, receivedEventAt: eventAt },
      record,
    );
    return this.answer(result);
  }

  private async voided(
    input: { token: string; orderId: string | null; productType: 1 | 2; eventAt: Date },
    record: { notificationId: string; type: string; subtype: string },
  ): Promise<RtdnResult> {
    const built = await buildVoidedRefund({ database: this.database, play: this.play }, { ...input, source: "google_rtdn", confirm: true });
    if (built.kind === "unavailable") return { status: 503, outcome: "read_failed" };
    if (built.kind === "gone") {
      this.logger.warn("google.rtdn voided purchase unreadable at Play (gone); left to the voided sweep");
      return { status: 200, outcome: "read_gone" };
    }
    if (built.kind === "unconfirmed") {
      // Play may lag the push: ask again while the event is young; after that the hourly voided sweep is the authority.
      const now = await databaseNow(this.database.db);
      return now.getTime() - input.eventAt.getTime() < UNKNOWN_REFUND_RETRY_WINDOW_MS ? { status: 503, outcome: "unconfirmed_retry" } : { status: 200, outcome: "unconfirmed" };
    }
    return this.answer(await this.lifecycle.apply(built.event, record));
  }

  /** The message is understood and needs nothing: remember its id so a redelivery is skipped. */
  private async recordIgnored(record: { notificationId: string; type: string; subtype: string }, eventAt: Date): Promise<void> {
    await this.database.withTransaction(async (tx) => {
      await recordNotificationId(tx, { store: "google", ...record, eventAt, outcome: "ignored", now: await databaseNow(tx) });
    });
  }

  private answer(result: LifecycleResult): RtdnResult {
    return result === "retry" ? { status: 503, outcome: "unknown_reference_retry" } : { status: 200, outcome: result };
  }
}

// ---- Hourly voided-purchases backstop -------------------------------------------------------------------------------------------------

export type VoidedSweepOptions = { pauseMs: number; sleep: (ms: number) => Promise<void> };
export type VoidedSweepSummary = { seen: number; applied: number; ignored: number; skipped: number; complete: boolean };

/**
 * `purchases.voidedpurchases.list` over a window (at most 30 days, `type=1`), each entry fed through the same refund path as the push and
 * idempotent through `store_refunds` and the chain status, so overlapping windows and replays change nothing. `complete: false` = a page or
 * a re-read failed: the caller must not record the window as done. Entries for references we do not hold are skipped (the grant may come
 * later; the next window sees them again).
 */
@Injectable()
export class GoogleVoidedSweep {
  private readonly logger = new Logger("GoogleVoidedSweep");
  private readonly options: VoidedSweepOptions;

  constructor(
    private readonly lifecycle: StoreLifecycleService,
    private readonly database: DatabaseService,
    @Inject(GOOGLE_PLAY_READER) private readonly play: GooglePlayReader,
    @Optional() @Inject(GOOGLE_SWEEP_OPTIONS) options?: Partial<VoidedSweepOptions>,
  ) {
    this.options = { pauseMs: VOIDED_PAGE_PAUSE_MS, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), ...options };
  }

  /** `signal` stops the run between pages and entries (`complete: false`); a run is also capped at MAX_SWEEP_PAGES pages and SWEEP_BUDGET_MS, inside the 15-minute lease. */
  async run(window: { startTime: Date; endTime: Date }, abort?: AbortSignal): Promise<VoidedSweepSummary> {
    const signal = AbortSignal.any([AbortSignal.timeout(SWEEP_BUDGET_MS), ...(abort ? [abort] : [])]);
    const startTime = new Date(Math.max(window.startTime.getTime(), window.endTime.getTime() - VOIDED_MAX_WINDOW_MS));
    const summary: VoidedSweepSummary = { seen: 0, applied: 0, ignored: 0, skipped: 0, complete: true };
    let pageToken: string | undefined;
    let pages = 0;
    do {
      if (signal.aborted || pages >= MAX_SWEEP_PAGES) {
        summary.complete = false;
        break;
      }
      pages += 1;
      const page = await this.play.listVoidedPurchases({ startTime, endTime: window.endTime, ...(pageToken ? { pageToken } : {}) }, AbortSignal.timeout(PLAY_CALL_TIMEOUT_MS));
      if (page.kind !== "ok") {
        summary.complete = false;
        break;
      }
      for (const entry of page.value.entries) {
        if (signal.aborted) {
          summary.complete = false;
          break;
        }
        summary.seen += 1;
        const built = await buildVoidedRefund({ database: this.database, play: this.play }, {
          token: entry.purchaseToken,
          orderId: entry.orderId,
          productType: null,
          eventAt: entry.voidedAt,
          source: "google_voided",
          confirm: false,
        });
        if (built.kind === "unavailable") summary.complete = false;
        if (built.kind !== "event") {
          summary.skipped += 1;
          continue;
        }
        const result = await this.lifecycle.apply(built.event);
        if (result === "applied") summary.applied += 1;
        else summary.ignored += 1;
      }
      pageToken = page.value.nextPageToken ?? undefined;
      if (pageToken) await this.options.sleep(this.options.pauseMs);
    } while (pageToken);
    this.logger.log(`google.voided.sweep seen=${summary.seen} applied=${summary.applied} ignored=${summary.ignored} skipped=${summary.skipped} complete=${summary.complete}`);
    return summary;
  }
}
