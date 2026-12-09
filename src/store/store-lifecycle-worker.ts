import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import type { OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";
import { rootCause } from "../database/database-errors.js";
import { DatabaseService } from "../database/database.module.js";
import { DrainState } from "../platform/drain-state.js";
import { claimSweep, finishSweep, pruneNotificationIds } from "../purchases/purchase-grant.js";
import { AppleCatchUp } from "./apple-notifications.js";
import { GoogleVoidedSweep } from "./google-rtdn.js";
import { StoreAckQueue } from "./store-ack-queue.js";
import type { AckSummary } from "./store-ack-queue.js";

export const STORE_LIFECYCLE_WORKER_OPTIONS = Symbol("STORE_LIFECYCLE_WORKER_OPTIONS");

export type StoreLifecycleWorkerOptions = {
  /** Run the timer loop. Off under APP_ENV=test unless a test says otherwise; tests call `run()` themselves. */
  autoStart: boolean;
  intervalMs: number;
  firstDelayMs: number;
  jitterMs: number;
  /** Minimum time between two successful runs of an hourly job (tests lower it). */
  hourlyEveryMs: number;
};

export const HOURLY_JOBS = { appleCatchUp: "apple_catchup", googleVoided: "google_voided", retention: "notification_retention" } as const;
const NOTIFICATION_RETENTION_DAYS = 90;
const GOOGLE_OVERLAP_MS = 3_600_000;
const GOOGLE_MAX_WINDOW_MS = 30 * 86_400_000;

export type JobOutcome = "skipped" | "not_due" | "ok" | "incomplete" | "failed";
export type TickSummary = { ack: AckSummary | null; jobs: Record<(typeof HOURLY_JOBS)[keyof typeof HOURLY_JOBS], JobOutcome> };

/**
 * One loop for the store lifecycle (docs/plans/store-lifecycle.md). Every tick (60 s) runs the acknowledge sweeper, always: Google refunds
 * an unacknowledged purchase after 3 days. Hourly, and only with STORE_NOTIFICATIONS=on and the store configured: the Apple history
 * catch-up, the Google voided-purchases sweep and the notification-id retention (90 days). Each hourly job runs in its own try/catch under a
 * lease row in `store_sweep_state` (claimed by database time, so several instances do not repeat it); its `last_success_at` advances only
 * when the whole window completed. Lifecycle copied from ContactWorker: single-flight, jittered timer, in-flight tick awaited on destroy.
 * Logs carry counts and times, never tokens or payloads.
 */
@Injectable()
export class StoreLifecycleWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger("StoreLifecycleWorker");
  private readonly options: StoreLifecycleWorkerOptions;
  private timer: NodeJS.Timeout | undefined;
  private inflight: Promise<TickSummary> | undefined;
  private stopped = false;
  private readonly abort = new AbortController();

  constructor(
    private readonly database: DatabaseService,
    private readonly queue: StoreAckQueue,
    private readonly appleCatchUp: AppleCatchUp,
    private readonly googleSweep: GoogleVoidedSweep,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, "appEnv" | "apple" | "google" | "storeNotifications">,
    private readonly drain: DrainState,
    @Optional() @Inject(STORE_LIFECYCLE_WORKER_OPTIONS) options?: StoreLifecycleWorkerOptions,
  ) {
    this.options = options ?? { autoStart: config.appEnv !== "test", intervalMs: 60_000, firstDelayMs: 30_000, jitterMs: 10_000, hourlyEveryMs: 3_600_000 };
  }

  onModuleInit(): void {
    if (!this.options.autoStart) return;
    this.schedule(this.options.firstDelayMs);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    this.abort.abort();
    if (this.timer) clearTimeout(this.timer);
    await this.inflight?.catch(() => undefined);
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(
      () => {
        (this.drain.draining ? Promise.resolve(undefined) : this.run())
          .catch((error: unknown) => {
            const root = rootCause(error);
            this.logger.warn(`store lifecycle worker failed: ${root instanceof Error ? root.name : "unknown error"}`);
          })
          .finally(() => this.schedule(this.options.intervalMs));
      },
      delayMs + Math.floor(Math.random() * this.options.jitterMs),
    );
    this.timer.unref();
  }

  /** One tick. Single-flight: a call while a tick runs gets that tick's result. Public so tests drive it. */
  run(): Promise<TickSummary> {
    if (this.inflight) return this.inflight;
    const tick = this.tick().finally(() => {
      this.inflight = undefined;
    });
    this.inflight = tick;
    return tick;
  }

  private async tick(): Promise<TickSummary> {
    const summary: TickSummary = { ack: null, jobs: { apple_catchup: "skipped", google_voided: "skipped", notification_retention: "skipped" } };
    try {
      summary.ack = await this.queue.sweep();
    } catch (error) {
      this.logger.warn(`store.ack sweep failed: ${errorName(error)}`);
    }
    if (this.config.storeNotifications !== "on") return summary;

    const apple = this.config.apple !== undefined;
    const google = this.config.google !== undefined;
    if (apple) {
      summary.jobs.apple_catchup = await this.hourly(HOURLY_JOBS.appleCatchUp, async (lastSuccessAt, startedAt) => {
        const result = await this.appleCatchUp.run(lastSuccessAt ?? new Date(startedAt.getTime() - 7 * 86_400_000), this.abort.signal);
        this.logger.log(`apple.catchup pages=${result.pages} processed=${result.processed} failed=${result.failed} environmentsFailed=${result.environmentsFailed}`);
        return result.failed === 0 && result.environmentsFailed === 0;
      });
    }
    if (google) {
      summary.jobs.google_voided = await this.hourly(HOURLY_JOBS.googleVoided, async (lastSuccessAt, startedAt) => {
        const start = lastSuccessAt ? lastSuccessAt.getTime() - GOOGLE_OVERLAP_MS : startedAt.getTime() - GOOGLE_MAX_WINDOW_MS;
        const result = await this.googleSweep.run({ startTime: new Date(start), endTime: startedAt }, this.abort.signal);
        return result.complete;
      });
    }
    summary.jobs.notification_retention = await this.hourly(HOURLY_JOBS.retention, async () => {
      const deleted = await pruneNotificationIds(this.database.db, NOTIFICATION_RETENTION_DAYS);
      this.logger.log(`store.notifications retention deleted=${deleted}`);
      return true;
    });
    return summary;
  }

  /** Claim the job's lease, run it, record the outcome. A job that throws or reports an incomplete window keeps its last success. */
  private async hourly(job: string, body: (lastSuccessAt: Date | null, startedAt: Date) => Promise<boolean>): Promise<JobOutcome> {
    if (this.stopped || this.drain.draining) return "skipped";
    let claim;
    try {
      claim = await claimSweep(this.database.db, job, this.options.hourlyEveryMs);
    } catch (error) {
      this.logger.warn(`store job ${job} lease failed: ${errorName(error)}`);
      return "failed";
    }
    if (!claim) return "not_due";
    let complete = false;
    let threw = false;
    try {
      complete = await body(claim.lastSuccessAt, claim.startedAt);
    } catch (error) {
      threw = true;
      this.logger.error(`store job ${job} failed: ${errorName(error)}`);
    }
    try {
      await finishSweep(this.database.db, job, complete ? { success: true, startedAt: claim.startedAt } : { success: false });
    } catch (error) {
      this.logger.warn(`store job ${job} could not record its outcome: ${errorName(error)}`);
      return "failed";
    }
    this.logger.log(`store job ${job} ${complete ? "ok" : "incomplete"} lastSuccess=${(complete ? claim.startedAt : claim.lastSuccessAt)?.toISOString() ?? "never"}`);
    return complete ? "ok" : threw ? "failed" : "incomplete";
  }
}

const errorName = (error: unknown): string => {
  const root = rootCause(error);
  return root instanceof Error ? root.name : "unknown error";
};
