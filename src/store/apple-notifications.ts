import { createHash } from "node:crypto";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { VerificationException, VerificationStatus } from "@apple/app-store-server-library";
import type {
  JWSRenewalInfoDecodedPayload,
  JWSTransactionDecodedPayload,
  NotificationHistoryResponse,
  ResponseBodyV2DecodedPayload,
} from "@apple/app-store-server-library";
import type { AppleStoreConfig } from "../config/config.module.js";
import { databaseNow } from "../database/clock.js";
import { DatabaseService } from "../database/database.module.js";
import { createSignedDataVerifier, defaultRootCertificates } from "../purchases/apple-store-verifier.js";
import type { AppleEnvironmentName, AppleHistoryClient } from "../purchases/apple-store-verifier.js";
import { recordNotificationId } from "../purchases/purchase-grant.js";
import { StoreLifecycleService } from "./lifecycle/store-lifecycle.service.js";
import type { LifecycleEvent } from "./lifecycle/store-lifecycle.service.js";

/**
 * Apple App Store Server Notifications V2 (docs/plans/store-lifecycle.md, T33). A notification only moves state we already hold
 * (it never grants): it is decoded and signature-checked here, mapped to a normalized LifecycleEvent and applied by
 * StoreLifecycleService with its `notificationUUID` as the idempotency key.
 */

export type DecodedAppleNotification = {
  notificationId: string;
  type: string;
  subtype: string | null;
  environment: AppleEnvironmentName;
  signedDate: Date | null;
  transaction: { transactionId: string; originalTransactionId: string | null; expiresDate: Date | null; appAccountToken: string | null } | null;
  gracePeriodExpiresDate: Date | null;
};

/** `invalid`: the signature, chain or environment is bad (Apple never retries a 400). `unavailable`: ours (OCSP, network, app id setting): 503. */
export type AppleDecodeResult = { kind: "ok"; notification: DecodedAppleNotification } | { kind: "invalid" } | { kind: "unavailable" };

export interface AppleNotificationDecoder {
  decode(signedPayload: string): Promise<AppleDecodeResult>;
}
export const APPLE_NOTIFICATION_DECODER = Symbol("APPLE_NOTIFICATION_DECODER");
export const APPLE_HISTORY_CLIENTS = Symbol("APPLE_HISTORY_CLIENTS");

const ENVIRONMENTS: readonly AppleEnvironmentName[] = ["production", "sandbox"];

/** The library verifier methods the decoder uses (`SignedDataVerifier` satisfies it). */
export interface AppleNotificationVerifier {
  verifyAndDecodeNotification(signedPayload: string): Promise<ResponseBodyV2DecodedPayload>;
  verifyAndDecodeTransaction(signedTransactionInfo: string): Promise<JWSTransactionDecodedPayload>;
  verifyAndDecodeRenewalInfo(signedRenewalInfo: string): Promise<JWSRenewalInfoDecodedPayload>;
}

const OURS = new Set([VerificationStatus.RETRYABLE_VERIFICATION_FAILURE, VerificationStatus.INVALID_APP_IDENTIFIER]);
const date = (ms: number | undefined): Date | null => (typeof ms === "number" ? new Date(ms) : null);

export class SignedDataAppleNotificationDecoder implements AppleNotificationDecoder {
  private readonly logger = new Logger("AppleNotifications");

  constructor(private readonly verifiers: Record<AppleEnvironmentName, AppleNotificationVerifier>) {}

  static fromConfig(config: AppleStoreConfig, options: { rootCertificates?: Buffer[]; enableOnlineChecks?: boolean } = {}): SignedDataAppleNotificationDecoder {
    const roots = options.rootCertificates ?? defaultRootCertificates();
    if (roots.length === 0) throw new Error("No Apple root certificates found (certs/apple)");
    const online = options.enableOnlineChecks ?? true;
    return new SignedDataAppleNotificationDecoder({
      production: createSignedDataVerifier("production", config, roots, online),
      sandbox: createSignedDataVerifier("sandbox", config, roots, online),
    });
  }

  /**
   * Production first, then sandbox. The library checks the app identifiers before the environment, and a sandbox payload carries no
   * appAppleId, so INVALID_APP_IDENTIFIER from the production verifier also tries the sandbox one; a production payload that then
   * fails the sandbox environment check is a wrong APPLE_APP_APPLE_ID of ours.
   */
  async decode(signedPayload: string): Promise<AppleDecodeResult> {
    let productionStatus: VerificationStatus | undefined;
    for (const environment of ENVIRONMENTS) {
      try {
        const verifier = this.verifiers[environment];
        const payload = await verifier.verifyAndDecodeNotification(signedPayload);
        return { kind: "ok", notification: await this.nested(environment, verifier, payload) };
      } catch (error) {
        const status = error instanceof VerificationException ? error.status : undefined;
        if (environment === "production" && (status === VerificationStatus.INVALID_ENVIRONMENT || status === VerificationStatus.INVALID_APP_IDENTIFIER)) {
          productionStatus = status;
          continue;
        }
        // A plain Error (base64/JSON parse of a JWS-shaped payload) is a bad payload; network and OCSP failures arrive as RETRYABLE.
        const ours = status !== undefined && (OURS.has(status) || (productionStatus === VerificationStatus.INVALID_APP_IDENTIFIER && status === VerificationStatus.INVALID_ENVIRONMENT));
        if (ours) this.logger.error(`apple.notification decode failed reason=${status === undefined ? "unexpected" : VerificationStatus[status]} (check APPLE_BUNDLE_ID, APPLE_APP_APPLE_ID, the root certificates in certs/apple and OCSP access)`);
        return { kind: ours ? "unavailable" : "invalid" };
      }
    }
    return { kind: "invalid" };
  }

  private async nested(environment: AppleEnvironmentName, verifier: AppleNotificationVerifier, payload: ResponseBodyV2DecodedPayload): Promise<DecodedAppleNotification> {
    if (typeof payload.notificationType !== "string" || typeof payload.notificationUUID !== "string" || payload.notificationUUID === "") {
      throw new VerificationException(VerificationStatus.VERIFICATION_FAILURE);
    }
    const signedTransaction = payload.data?.signedTransactionInfo;
    const signedRenewal = payload.data?.signedRenewalInfo;
    const transaction = signedTransaction ? await verifier.verifyAndDecodeTransaction(signedTransaction) : null;
    const renewal = signedRenewal ? await verifier.verifyAndDecodeRenewalInfo(signedRenewal) : null;
    return {
      notificationId: payload.notificationUUID,
      type: payload.notificationType,
      subtype: typeof payload.subtype === "string" ? payload.subtype : null,
      environment,
      signedDate: date(payload.signedDate),
      transaction:
        transaction && typeof transaction.transactionId === "string"
          ? {
              transactionId: transaction.transactionId,
              originalTransactionId: transaction.originalTransactionId ?? null,
              expiresDate: date(transaction.expiresDate),
              appAccountToken: transaction.appAccountToken ?? null,
            }
          : null,
      gracePeriodExpiresDate: date(renewal?.gracePeriodExpiresDate),
    };
  }
}

export type AppleHandled = { status: 200 | 400 | 503; outcome: string };

/** A JWS is three non-empty base64url segments; anything else is refused before any verification work. */
const JWS_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
/** Global cap on concurrent decodes (each may call OCSP): beyond it the store retries. */
const MAX_CONCURRENT_DECODES = 8;

const ACTIVE_TYPES = new Set(["SUBSCRIBED", "DID_RENEW", "OFFER_REDEEMED", "RENEWAL_EXTENDED", "RENEWAL_EXTENSION"]);

const hashed = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 12);

/** The one entry for a signed payload, from the route and from the catch-up. Logs hashes only, never the payload, ids or tokens. */
@Injectable()
export class AppleNotificationService {
  private readonly logger = new Logger("AppleNotifications");
  private decoding = 0;

  constructor(
    @Inject(APPLE_NOTIFICATION_DECODER) private readonly decoder: AppleNotificationDecoder,
    private readonly lifecycle: StoreLifecycleService,
    private readonly database: DatabaseService,
  ) {}

  async handle(signedPayload: string): Promise<AppleHandled> {
    const started = performance.now();
    if (!JWS_SHAPE.test(signedPayload)) return this.done({ status: 400, outcome: "malformed" }, started);
    if (this.decoding >= MAX_CONCURRENT_DECODES) return this.done({ status: 503, outcome: "busy" }, started);
    this.decoding++;
    let decoded: AppleDecodeResult;
    try {
      decoded = await this.decoder.decode(signedPayload);
    } finally {
      this.decoding--;
    }
    if (decoded.kind === "invalid") return this.done({ status: 400, outcome: "invalid" }, started);
    if (decoded.kind === "unavailable") return this.done({ status: 503, outcome: "unavailable" }, started);
    const { notification } = decoded;
    const record = { notificationId: notification.notificationId, type: notification.type, subtype: notification.subtype };
    const event = this.toEvent(notification);
    let outcome: string;
    if (!event) {
      await this.database.withTransaction(async (tx) => {
        await recordNotificationId(tx, { store: "apple", ...record, eventAt: notification.signedDate ?? new Date(), outcome: "ignored", now: await databaseNow(tx) });
      });
      outcome = "ignored_type";
    } else {
      outcome = await this.lifecycle.apply(event, record);
    }
    return this.done({ status: outcome === "retry" ? 503 : 200, outcome }, started, notification);
  }

  /** Library enum names, docs/plans/store-lifecycle.md mapping. null = nothing to apply (recorded and acknowledged). */
  private toEvent(n: DecodedAppleNotification): LifecycleEvent | null {
    const tx = n.transaction;
    if (!tx) return null;
    const common = { store: "apple" as const, environment: n.environment, accountToken: tx.appAccountToken, eventAt: n.signedDate ?? new Date() };
    const originalRef = tx.originalTransactionId;
    if (n.type === "REFUND" || n.type === "REVOKE") {
      return { kind: "refund", ...common, transactionRef: tx.transactionId, originalRef, periodExpiresAt: tx.expiresDate ?? undefined, source: "apple_notification" };
    }
    if (originalRef === null) return null;
    if (n.type === "REFUND_REVERSED") return tx.expiresDate ? { kind: "refund_reversed", ...common, originalRef, expiresAt: tx.expiresDate } : null;
    const period = tx.expiresDate;
    if (!period) return null;
    const state = (status: "active" | "grace" | "billing_retry" | "expired", expiresAt: Date): LifecycleEvent => ({
      kind: "subscription_state",
      ...common,
      originalRef,
      status,
      expiresAt,
      periodExpiresAt: period,
    });
    if (ACTIVE_TYPES.has(n.type)) return state("active", period);
    if (n.type === "DID_FAIL_TO_RENEW") {
      if (n.subtype !== "GRACE_PERIOD") return state("billing_retry", period);
      return n.gracePeriodExpiresDate ? state("grace", n.gracePeriodExpiresDate) : null;
    }
    if (n.type === "GRACE_PERIOD_EXPIRED") return state("billing_retry", period);
    if (n.type === "EXPIRED") return state("expired", period);
    return null;
  }

  private done(result: AppleHandled, started: number, notification?: DecodedAppleNotification): AppleHandled {
    this.logger.log(
      JSON.stringify({
        store: "apple",
        type: notification?.type ?? null,
        subtype: notification?.subtype ?? null,
        outcome: result.outcome,
        notificationIdHash: notification ? hashed(notification.notificationId) : null,
        durationMs: Math.round(performance.now() - started),
      }),
    );
    return result;
  }
}

const HISTORY_WINDOW_MS = 7 * 86_400_000;
const MAX_PAGES = 100;
const CATCH_UP_TIMEOUT_MS = 5 * 60_000;
export type AppleCatchUpSummary = { pages: number; processed: number; failed: number; environmentsFailed: number };

/**
 * Hourly replay of notifications Apple could not deliver (`onlyFailures`), per configured environment. Each signed payload goes through
 * the same handler, so the notification id keeps it idempotent. Sandbox sends once, so this is its only recovery.
 */
@Injectable()
export class AppleCatchUp {
  private readonly logger = new Logger("AppleCatchUp");

  constructor(
    private readonly handler: AppleNotificationService,
    @Inject(APPLE_HISTORY_CLIENTS) private readonly clients: Partial<Record<AppleEnvironmentName, AppleHistoryClient>>,
    private readonly database: DatabaseService,
  ) {}

  async run(since: Date, signal?: AbortSignal): Promise<AppleCatchUpSummary> {
    const bounded = signal ? AbortSignal.any([signal, AbortSignal.timeout(CATCH_UP_TIMEOUT_MS)]) : AbortSignal.timeout(CATCH_UP_TIMEOUT_MS);
    const end = await databaseNow(this.database.db);
    const start = new Date(Math.max(since.getTime(), end.getTime() - HISTORY_WINDOW_MS));
    const summary: AppleCatchUpSummary = { pages: 0, processed: 0, failed: 0, environmentsFailed: 0 };
    for (const environment of ENVIRONMENTS) {
      const client = this.clients[environment];
      if (!client) continue;
      try {
        let token: string | null = null;
        do {
          const page: NotificationHistoryResponse = await client.getNotificationHistory(token, { startDate: start.getTime(), endDate: end.getTime(), onlyFailures: true }, bounded);
          summary.pages++;
          for (const item of page.notificationHistory ?? []) {
            if (bounded.aborted) throw new Error("catch-up aborted");
            if (!item.signedPayload) continue;
            const result = await this.handler.handle(item.signedPayload);
            if (result.status === 200) summary.processed++;
            else summary.failed++;
          }
          token = page.hasMore ? (page.paginationToken ?? null) : null;
        } while (token !== null && summary.pages < MAX_PAGES);
      } catch (error) {
        summary.environmentsFailed++;
        this.logger.error(`apple.catchup environment=${environment} failed error=${error instanceof Error ? error.name : "unknown"}`);
      }
    }
    return summary;
  }
}
