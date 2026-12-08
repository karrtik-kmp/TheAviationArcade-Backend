import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import type { OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";
import { rootCause } from "../database/database-errors.js";
import { DatabaseService } from "../database/database.module.js";
import { DrainState } from "../platform/drain-state.js";
import { ContactService, MAX_ATTEMPTS } from "./contact.service.js";
import type { ClaimedRow } from "./contact.service.js";

export const CONTACT_WORKER_OPTIONS = Symbol("CONTACT_WORKER_OPTIONS");

export type ContactWorkerOptions = {
  /** Run the timer loop. Off under APP_ENV=test unless a test says otherwise; tests call `run()` and `retain()` themselves. */
  autoStart: boolean;
  intervalMs: number;
  firstDelayMs: number;
  jitterMs: number;
};

export const ROWS_PER_TICK = 10;
export const RETENTION_BATCH = 1000;
export const RETENTION_MAX_BATCHES = 20;
const RETENTION_EVERY_MS = 3_600_000;

/**
 * Retries unsent contact messages and deletes old ones (docs/plans/contact-form.md K4, K9). Lifecycle copied from AdminRefreshCleanup.
 * A tick claims one row at a time (at most 10) with a 5-minute lease taken by the claim itself, sends outside any transaction, and the
 * finishing write is guarded by the claimed attempt (ContactService.attempt). Nothing is claimed while SMTP is unset. Retention
 * (rows older than 12 months, any status) runs hourly in the same loop.
 */
@Injectable()
export class ContactWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger("ContactWorker");
  private readonly options: ContactWorkerOptions;
  private timer: NodeJS.Timeout | undefined;
  private inflight: Promise<unknown> | undefined;
  private stopped = false;
  private lastRetention = 0;

  constructor(
    private readonly database: DatabaseService,
    private readonly service: ContactService,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, "appEnv" | "smtp">,
    private readonly drain: DrainState,
    @Optional() @Inject(CONTACT_WORKER_OPTIONS) options?: ContactWorkerOptions,
  ) {
    this.options = options ?? { autoStart: config.appEnv !== "test", intervalMs: 60_000, firstDelayMs: 30_000, jitterMs: 10_000 };
  }

  onModuleInit(): void {
    if (!this.options.autoStart) return;
    this.schedule(this.options.firstDelayMs);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.inflight;
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(
      () => {
        this.inflight = (this.drain.draining ? Promise.resolve() : this.tick())
          .catch((error: unknown) => {
            const root = rootCause(error);
            this.logger.warn(`contact worker failed: ${root instanceof Error ? root.name : "unknown error"}`);
          })
          .finally(() => {
            this.inflight = undefined;
            this.schedule(this.options.intervalMs);
          });
      },
      delayMs + Math.floor(Math.random() * this.options.jitterMs),
    );
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    await this.run();
    if (!this.stopped && !this.drain.draining && Date.now() - this.lastRetention >= RETENTION_EVERY_MS) {
      this.lastRetention = Date.now();
      await this.retain();
    }
  }

  /** One pass of retries. Public so tests drive it. Returns the number of rows sent. */
  async run(): Promise<number> {
    if (this.config.smtp === undefined) return 0;
    let sent = 0;
    for (let i = 0; i < ROWS_PER_TICK; i++) {
      if (this.stopped || this.drain.draining) break;
      const row = await this.claim();
      if (!row) break;
      if ((await this.service.attempt(row)) === "sent") sent++;
    }
    return sent;
  }

  /** Take one due row: its attempt counter and lease are bumped in the same statement, so a second worker skips it. */
  private async claim(): Promise<ClaimedRow | undefined> {
    const result = await this.database.db.execute(sql`
      UPDATE contact_messages SET attempts = attempts + 1, next_attempt_at = now() + interval '5 minutes'
      WHERE id IN (
        SELECT id FROM contact_messages
        WHERE status <> 'sent' AND attempts < ${MAX_ATTEMPTS} AND next_attempt_at <= now()
        ORDER BY next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED)
        AND status <> 'sent' AND attempts < ${MAX_ATTEMPTS}
      RETURNING id, attempts, category, name, email, subject, message`);
    const row = result.rows[0] as (ClaimedRow & { id: number | string }) | undefined;
    return row ? { ...row, id: Number(row.id) } : undefined;
  }

  /** Delete rows older than 12 months, any status, in batches taken with SKIP LOCKED. Returns the count only. */
  async retain(): Promise<number> {
    let deleted = 0;
    for (let batch = 0; batch < RETENTION_MAX_BATCHES; batch++) {
      if (this.stopped || this.drain.draining) break;
      const result = await this.database.db.execute(sql`
        DELETE FROM contact_messages WHERE id IN (
          SELECT id FROM contact_messages WHERE created_at < now() - interval '12 months'
          ORDER BY created_at LIMIT ${RETENTION_BATCH} FOR UPDATE SKIP LOCKED)`);
      const count = result.rowCount ?? 0;
      deleted += count;
      if (count < RETENTION_BATCH) break;
    }
    this.logger.log(`contact retention deleted=${deleted}`);
    return deleted;
  }
}
