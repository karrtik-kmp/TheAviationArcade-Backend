import { createHash } from "node:crypto";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { and, eq, min, sql } from "drizzle-orm";
import { databaseClock } from "../database/clock.js";
import { DatabaseService } from "../database/database.module.js";
import { storeAckQueue } from "../db/schema.js";
import { STORE_VERIFIER } from "../purchases/store-verifier.js";
import type { AcknowledgeResult, AcknowledgeTokenInput } from "../purchases/store-verifier.js";

/**
 * The durable acknowledge sweeper's own claim and delete of `store_ack_queue` rows (docs/plans/store-lifecycle.md; the grant inserts, the
 * inline acknowledge deletes in src/purchases/purchase-grant.ts). Google refunds a purchase that is not acknowledged within 3 days, so a row
 * is retried with backoff 1, 2, 5, 15 min (then every 15 min) and logs at error level once it is older than 48 h. The Play call is made
 * outside any transaction; the claim itself reschedules the row, so two workers never take the same row and a crash only delays it.
 * The purchase token is never logged (12-hex hash only).
 */

/** Minutes until the next attempt after the 1st, 2nd, 3rd, 4th and later claim. */
export const ACK_BACKOFF_MINUTES = [1, 2, 5, 15] as const;
export const ACK_ERROR_AFTER_MS = 48 * 3_600_000;
export const ACK_BATCH = 20;
const ACK_CALL_TIMEOUT_MS = 10_000;

/** A verifier's `acknowledgeToken`, with the extra answer `gone` (Play no longer knows the purchase) when it can give it. */
export type AckClient = { acknowledgeToken(input: AcknowledgeTokenInput, signal: AbortSignal): Promise<AcknowledgeResult | { kind: "gone" }> };

export type AckSummary = { claimed: number; acked: number; failed: number; dropped: number; queueDepth: number; oldestAgeMs: number | null };

type Claimed = { purchase_token: string; product_id: string; subscription: boolean; created_at: Date | string; attempts: number; now: Date | string };

@Injectable()
export class StoreAckQueue {
  private readonly logger = new Logger("StoreAckQueue");

  constructor(
    private readonly database: DatabaseService,
    @Inject(STORE_VERIFIER) private readonly client: AckClient,
  ) {}

  /** One pass: claim due rows, acknowledge each, delete on success. Public so the worker tick and tests drive it. */
  async sweep(limit: number = ACK_BATCH): Promise<AckSummary> {
    const claimed = await this.claim(limit);
    const summary: AckSummary = { claimed: claimed.length, acked: 0, failed: 0, dropped: 0, queueDepth: 0, oldestAgeMs: null };
    for (const row of claimed) {
      const hash = createHash("sha256").update(row.purchase_token).digest("hex").slice(0, 12);
      const outcome = await this.client.acknowledgeToken({ productId: row.product_id, token: row.purchase_token, subscription: row.subscription }, AbortSignal.timeout(ACK_CALL_TIMEOUT_MS));
      if (outcome.kind === "ok" || outcome.kind === "gone") {
        await this.database.db.delete(storeAckQueue).where(and(eq(storeAckQueue.store, "google"), eq(storeAckQueue.purchaseToken, row.purchase_token)));
        if (outcome.kind === "ok") summary.acked += 1;
        else {
          summary.dropped += 1;
          this.logger.warn(`store.ack dropped: Play no longer knows the purchase token=${hash}`);
        }
        continue;
      }
      summary.failed += 1;
      const ageMs = new Date(row.now).getTime() - new Date(row.created_at).getTime();
      if (ageMs > ACK_ERROR_AFTER_MS) {
        this.logger.error(`store.ack still unacknowledged after ${Math.floor(ageMs / 3_600_000)} h (attempt ${row.attempts}); Google refunds at 3 days token=${hash}`);
      }
    }
    const [stats] = await this.database.db
      .select({ depth: sql<number>`count(*)::int`, oldest: min(storeAckQueue.createdAt), now: sql<Date>`${databaseClock()}` })
      .from(storeAckQueue);
    summary.queueDepth = stats?.depth ?? 0;
    summary.oldestAgeMs = stats?.oldest ? new Date(stats.now).getTime() - new Date(stats.oldest).getTime() : null;
    if (summary.claimed > 0 || summary.queueDepth > 0) {
      this.logger.log(
        `store.ack sweep claimed=${summary.claimed} acked=${summary.acked} failed=${summary.failed} dropped=${summary.dropped} depth=${summary.queueDepth} oldestAgeMin=${summary.oldestAgeMs === null ? 0 : Math.floor(summary.oldestAgeMs / 60_000)}`,
      );
    }
    return summary;
  }

  /** One statement: due rows (SKIP LOCKED) get `attempts + 1` and a pushed `next_attempt_at`; what it returns is this worker's alone. */
  private async claim(limit: number): Promise<Claimed[]> {
    const result = await this.database.db.execute(sql`
      UPDATE store_ack_queue SET attempts = attempts + 1,
        next_attempt_at = ${databaseClock()} + (ARRAY[${sql.raw(ACK_BACKOFF_MINUTES.join(","))}])[LEAST(attempts + 1, ${ACK_BACKOFF_MINUTES.length})] * interval '1 minute'
      WHERE (store, purchase_token) IN (
        SELECT store, purchase_token FROM store_ack_queue
        WHERE next_attempt_at <= ${databaseClock()}
        ORDER BY next_attempt_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      RETURNING purchase_token, product_id, subscription, created_at, attempts, ${databaseClock()} AS now`);
    return result.rows as Claimed[];
  }
}
