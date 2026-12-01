import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import type { OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { inArray, sql } from "drizzle-orm";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";
import { databaseNow } from "../database/clock.js";
import { rootCause } from "../database/database-errors.js";
import { DatabaseService } from "../database/database.module.js";
import { adminRefreshFamilies } from "../db/schema.js";
import { DrainState } from "../platform/drain-state.js";

export const ADMIN_REFRESH_WORKER_OPTIONS = Symbol("ADMIN_REFRESH_WORKER_OPTIONS");

export type AdminRefreshWorkerOptions = {
  /** Run the timer loop. Off under APP_ENV=test unless a test says otherwise; tests call `run()` themselves. */
  autoStart: boolean;
  intervalMs: number;
  /** Delay before the first run, plus up to `jitterMs` more (and the same jitter on every later interval). */
  firstDelayMs: number;
  jitterMs: number;
};

export const BATCH_SIZE = 1000;
export const MAX_BATCHES_PER_RUN = 20;
const STATEMENT_TIMEOUT = "20s";
const KEEP_AFTER_IDLE_OR_REVOKE = "7 days";

/**
 * Hourly cleanup (docs/plans/admin-session-refresh.md R8), after the MirrorWorker pattern (setTimeout, unref, delayed and jittered first
 * run, onModuleDestroy stops the timer and awaits the running pass, skipped while draining). Database clock. Deletes, in batches of 1,000
 * families taken with FOR UPDATE SKIP LOCKED (tokens go with them by cascade), at most 20 batches per run:
 *  - families past `absolute_expires_at`;
 *  - families whose `current` token has been idle-expired for more than 7 days;
 *  - revoked families whose `revoked_at` is more than 7 days old.
 * One log line per run with the count; nothing about any family.
 */
@Injectable()
export class AdminRefreshCleanup implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger("AdminRefreshCleanup");
  private readonly options: AdminRefreshWorkerOptions;
  private timer: NodeJS.Timeout | undefined;
  private inflight: Promise<unknown> | undefined;
  private stopped = false;

  constructor(
    private readonly database: DatabaseService,
    @Inject(APP_CONFIG) config: Pick<AppConfig, "appEnv">,
    private readonly drain: DrainState,
    @Optional() @Inject(ADMIN_REFRESH_WORKER_OPTIONS) options?: AdminRefreshWorkerOptions,
  ) {
    this.options = options ?? { autoStart: config.appEnv !== "test", intervalMs: 3_600_000, firstDelayMs: 120_000, jitterMs: 60_000 };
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
        this.inflight = (this.drain.draining ? Promise.resolve(0) : this.run())
          .catch((error: unknown) => {
            const root = rootCause(error);
            this.logger.warn(`cleanup failed: ${root instanceof Error ? root.message : "unknown error"}`);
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

  /** One pass. Public so tests drive it. Returns the number of families deleted. */
  async run(): Promise<number> {
    let deleted = 0;
    for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch++) {
      const count = await this.database.withTransaction(async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`));
        const now = await databaseNow(tx);
        const picked = await tx.execute(sql`
          SELECT f.family_id AS id FROM admin_refresh_families f
          WHERE f.absolute_expires_at <= ${now}
             OR (f.state = 'revoked' AND f.revoked_at < ${now}::timestamptz - interval '${sql.raw(KEEP_AFTER_IDLE_OR_REVOKE)}')
             OR EXISTS (
               SELECT 1 FROM admin_refresh_tokens t
               WHERE t.family_id = f.family_id AND t.state = 'current' AND t.idle_expires_at < ${now}::timestamptz - interval '${sql.raw(KEEP_AFTER_IDLE_OR_REVOKE)}'
             )
          ORDER BY f.family_id
          LIMIT ${BATCH_SIZE}
          FOR UPDATE OF f SKIP LOCKED`);
        const ids = (picked.rows as { id: string }[]).map((row) => row.id);
        if (ids.length === 0) return 0;
        await tx.delete(adminRefreshFamilies).where(inArray(adminRefreshFamilies.familyId, ids));
        return ids.length;
      });
      deleted += count;
      if (count < BATCH_SIZE) break;
    }
    this.logger.log(`cleanup deleted=${deleted}`);
    return deleted;
  }
}
