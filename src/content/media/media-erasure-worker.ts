import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import type { OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { and, asc, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import { APP_CONFIG } from "../../config/config.module.js";
import type { AppConfig } from "../../config/config.module.js";
import { databaseClock, databaseNow } from "../../database/clock.js";
import { rootCause } from "../../database/database-errors.js";
import { DatabaseService } from "../../database/database.module.js";
import type { Tx } from "../../database/database.module.js";
import { adminAudit, mediaBlobDeletions, mediaErasures, mediaItems, mediaSubmissions, mediaUploadKeys, mediaVersions } from "../../db/schema.js";
import { DrainState } from "../../platform/drain-state.js";
import { claimSweep, finishSweep } from "../../purchases/purchase-grant.js";
import { BLOB_STORE, StorageRequestError } from "../../storage/blob-store.js";
import type { BlobStore } from "../../storage/blob-store.js";
import { mediaIdOf } from "./media-view.js";
import { EXTENSION } from "./media.service.js";

export const MEDIA_ERASURE_WORKER_OPTIONS = Symbol("MEDIA_ERASURE_WORKER_OPTIONS");

export type MediaErasureWorkerOptions = {
  /** Run the timer loop. Off under APP_ENV=test unless a test says otherwise; tests call `runOnce()` themselves. */
  autoStart: boolean;
  intervalMs: number;
  firstDelayMs: number;
  jitterMs: number;
  /** The least time between two successful runs (the lease's `everyMs`). */
  minGapMs: number;
};

export const JOB = "media_erasure";
export const ITEMS_PER_BATCH = 50;
const MAX_BATCHES = 20;
export const BLOBS_PER_RUN = 100;
export const BLOB_PARK_AFTER_ATTEMPTS = 10;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_CAP_MS = 24 * 3_600_000;
const PARK_MS = 30 * 24 * 3_600_000;
const LEASE_MS = 60 * 60_000;
const DEADLINE_MS = 45 * 60_000;
const ACTOR ="system:media_erasure";
const BLOB_KEY = /^content\/photos\/([0-9a-f]{64})\.(?:jpg|png)$/;

export type MediaErasureRun = { items: number; versions: number; blobsDeleted: number; blobsFailed: number };

/**
 * The retention sweep of a deleted photographer's unpublished photo data (docs/plans/account-deletion-photographer-data.md, steps 2 and 3).
 * Hourly, its own timer (lifecycle copied from ContactWorker), one run at a time across instances through the `store_sweep_state` lease.
 * Per item one transaction deletes the unpublished versions (a never-published item that something links keeps its current draft until staff
 * unlink it) and queues their blob keys; the blobs are then deleted after the commit, never while another row still needs the bytes.
 */
@Injectable()
export class MediaErasureWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger("MediaErasureWorker");
  private readonly options: MediaErasureWorkerOptions;
  private timer: NodeJS.Timeout | undefined;
  private inflight: Promise<unknown> | undefined;
  private stopped = false;

  constructor(
    private readonly database: DatabaseService,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, "appEnv" | "mediaErasureRetentionDays">,
    @Inject(BLOB_STORE) private readonly blobs: BlobStore,
    private readonly drain: DrainState,
    @Optional() @Inject(MEDIA_ERASURE_WORKER_OPTIONS) options?: MediaErasureWorkerOptions,
  ) {
    this.options = options ?? { autoStart: config.appEnv !== "test", intervalMs: 3_600_000, firstDelayMs: 60_000, jitterMs: 60_000, minGapMs: 55 * 60_000 };
  }

  onModuleInit(): void {
    if (!this.options.autoStart) return;
    if (this.config.mediaErasureRetentionDays === undefined) this.logger.log("media erasure: MEDIA_ERASURE_RETENTION_DAYS not set; held submissions are kept");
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
        this.inflight = (this.drain.draining ? Promise.resolve() : this.runOnce())
          .catch((error: unknown) => {
            const root = rootCause(error);
            this.logger.warn(`media erasure worker failed: ${root instanceof Error ? root.name : "unknown error"}`);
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

  /** One run under the lease. Public so tests drive it. Null = the lease is held elsewhere or the last run was too recent. */
  async runOnce(): Promise<MediaErasureRun | null> {
    const db = this.database.db;
    const claim = await claimSweep(db, JOB, this.options.minGapMs, LEASE_MS);
    if (!claim) return null;
    try {
      const run: MediaErasureRun = { items: 0, versions: 0, blobsDeleted: 0, blobsFailed: 0 };
      const deadline = Date.now() + DEADLINE_MS; // stop starting work well inside the lease
      await this.sweepItems(run, deadline);
      await this.deleteBlobs(run, deadline);
      await finishSweep(db, JOB, { success: true, startedAt: claim.startedAt });
      return run;
    } catch (error) {
      await finishSweep(db, JOB, { success: false }).catch(() => undefined);
      throw error;
    }
  }

  // ---- step 2: the items --------------------------------------------------------------------------------------------------------------

  private async sweepItems(run: MediaErasureRun, deadline: number): Promise<void> {
    const days = this.config.mediaErasureRetentionDays;
    if (days === undefined) return; // hold: nothing is erased
    const db = this.database.db;
    const erasedItems: string[] = [];
    const erasedVersions: string[] = [];
    let cursor = 0;
    for (let batch = 0; batch < MAX_BATCHES; batch++) {
      if (this.stopped || this.drain.draining || Date.now() > deadline) break;
      const due = await db
        .select({ id: mediaErasures.mediaId })
        .from(mediaErasures)
        .where(and(isNull(mediaErasures.erasedAt), gt(mediaErasures.mediaId, cursor), sql`${mediaErasures.requestedAt} + ${days}::double precision * interval '1 day' <= ${databaseClock()}`))
        .orderBy(asc(mediaErasures.mediaId))
        .limit(ITEMS_PER_BATCH);
      for (const { id } of due) {
        cursor = id;
        try {
          const done = await this.database.withTransaction((tx) => this.eraseItem(tx, id));
          if (done.versions.length > 0 || done.itemDeleted) erasedItems.push(mediaIdOf(id));
          erasedVersions.push(...done.versions.map((v) => `${mediaIdOf(id)}/v${v}`));
        } catch (error) {
          const root = rootCause(error);
          this.logger.warn(`media erasure of ${mediaIdOf(id)} failed: ${root instanceof Error ? root.name : "unknown error"}`); // ids only, no PII
        }
      }
      if (due.length < ITEMS_PER_BATCH) break;
    }
    run.items = erasedItems.length;
    run.versions = erasedVersions.length;
    if (erasedItems.length > 0) {
      // shortcut: the per-run audit row is written after the item commits, so a crash in between loses that run's row (erased_at and the
      // queue rows remain). Upgrade to per-item audit rows inside the item transaction if a complete audit is ever required.
      await db.insert(adminAudit).values({
        actor: ACTOR,
        action: "account_media_erasure",
        target: "media_erasure",
        detail: { phase: "erased", items: erasedItems, versions: erasedVersions },
        createdAt: await databaseNow(db),
      });
    }
  }

  private async eraseItem(tx: Tx, id: number): Promise<{ versions: number[]; itemDeleted: boolean }> {
    const none = { versions: [], itemDeleted: false };
    const now = await databaseNow(tx);
    const [item] = await tx.select().from(mediaItems).where(eq(mediaItems.id, id)).for("update");
    const [held] = await tx.select().from(mediaErasures).where(eq(mediaErasures.mediaId, id)).for("update");
    if (!held || held.erasedAt !== null) return none; // another run finished it
    if (!item) {
      await tx.update(mediaErasures).set({ erasedAt: now }).where(eq(mediaErasures.mediaId, id));
      return none;
    }
    const versions = await tx.select({ version: mediaVersions.version, sha256: mediaVersions.sha256, contentType: mediaVersions.contentType, publishedAt: mediaVersions.publishedAt }).from(mediaVersions).where(eq(mediaVersions.mediaId, id));
    const hasPublished = versions.some((v) => v.publishedAt !== null);
    // A never-published item that something links keeps its current draft (and blob) until staff unlink it; erased_at then stays null.
    const linked = !hasPublished && (await this.isLinked(tx, id));
    const doomed = versions.filter((v) => v.publishedAt === null && !(linked && v.version === item.draftVersion));
    const remaining = versions.filter((v) => !doomed.includes(v));
    const doomedNumbers = doomed.map((v) => v.version);

    if (doomed.length > 0) {
      await tx.delete(mediaUploadKeys).where(and(eq(mediaUploadKeys.mediaId, id), inArray(mediaUploadKeys.version, doomedNumbers)));
      await tx.delete(mediaVersions).where(and(eq(mediaVersions.mediaId, id), inArray(mediaVersions.version, doomedNumbers)));
      await tx
        .insert(mediaBlobDeletions)
        .values(doomed.map((v) => ({ key: `content/photos/${v.sha256}.${EXTENSION[v.contentType]}`, dueAt: now })))
        .onConflictDoNothing();
    }

    if (remaining.length === 0) {
      await tx.delete(mediaSubmissions).where(eq(mediaSubmissions.mediaId, id));
      await tx.delete(mediaItems).where(eq(mediaItems.id, id));
    } else if (doomed.length > 0) {
      await tx
        .update(mediaItems)
        .set({
          draftVersion: Math.max(...remaining.map((v) => v.version)),
          reviewDecision: null,
          reviewReason: null,
          reviewVersion: null,
          reviewDecidedBy: null,
          reviewDecidedAt: null,
          revision: sql`${mediaItems.revision} + 1`,
          updatedAt: now,
          updatedBy: ACTOR,
        })
        .where(eq(mediaItems.id, id));
    }
    if (!linked) await tx.update(mediaErasures).set({ erasedAt: now }).where(eq(mediaErasures.mediaId, id));
    return { versions: doomedNumbers, itemDeleted: remaining.length === 0 };
  }

  /** Every table that points at the item (schema.ts: content_items, editorial_items, marketplace_products, media_imports, content_release_items). */
  private async isLinked(tx: Tx, id: number): Promise<boolean> {
    const result = await tx.execute(sql`
      SELECT (EXISTS (SELECT 1 FROM content_items WHERE media_id = ${id})
        OR EXISTS (SELECT 1 FROM editorial_items WHERE media_id = ${id})
        OR EXISTS (SELECT 1 FROM marketplace_products WHERE image_media_id = ${id})
        OR EXISTS (SELECT 1 FROM media_imports WHERE media_id = ${id})
        OR EXISTS (SELECT 1 FROM content_release_items WHERE media_id = ${id})) AS linked`);
    return (result.rows[0] as { linked: boolean }).linked;
  }

  // ---- step 3: the blobs --------------------------------------------------------------------------------------------------------------

  private async deleteBlobs(run: MediaErasureRun, deadline: number): Promise<void> {
    const db = this.database.db;
    const due = await db
      .select()
      .from(mediaBlobDeletions)
      .where(lte(mediaBlobDeletions.dueAt, databaseClock()))
      .orderBy(asc(mediaBlobDeletions.dueAt))
      .limit(BLOBS_PER_RUN);
    for (const row of due) {
      if (this.stopped || this.drain.draining || Date.now() > deadline) break;
      const sha =BLOB_KEY.exec(row.key)?.[1];
      if (sha !== undefined) {
        const shared = await db.execute(sql`SELECT (EXISTS (SELECT 1 FROM media_versions WHERE sha256 = ${sha}) OR EXISTS (SELECT 1 FROM media_imports WHERE sha256 = ${sha})) AS shared`);
        if ((shared.rows[0] as { shared: boolean }).shared) {
          await db.delete(mediaBlobDeletions).where(eq(mediaBlobDeletions.key, row.key)); // the bytes are still needed
          continue;
        }
      }
      // shortcut: there is no lock between an upload's put and its row insert. If the same bytes are uploaded within the milliseconds of this
      // delete, the new row points at a deleted blob; re-uploading the same bytes repairs it (same key, idempotent put). Upgrade to a
      // tombstone and a lock if this is ever seen.
      try {
        await this.blobs.delete(row.key);
        await db.delete(mediaBlobDeletions).where(eq(mediaBlobDeletions.key, row.key));
        run.blobsDeleted++;
      } catch (error) {
        run.blobsFailed++;
        await this.backOff(row.key, row.attempts + 1, error);
      }
    }
  }

  /** Never drops the row: exponential backoff, and after BLOB_PARK_AFTER_ATTEMPTS the next try is 30 days out, with an ERROR in the log. */
  private async backOff(key: string, attempts: number, error: unknown): Promise<void> {
    const root = rootCause(error);
    const lastError = (root instanceof StorageRequestError ? `${root.name} ${root.status}` : root instanceof Error ? root.name : "unknown error").slice(0, 500);
    const parked = attempts >= BLOB_PARK_AFTER_ATTEMPTS;
    const delayMs = parked ? PARK_MS : Math.min(BACKOFF_BASE_MS * 2 ** (attempts - 1), BACKOFF_CAP_MS);
    if (!parked) this.logger.warn(`media blob deletion failed (${lastError}, attempt ${attempts})`); // no key, no URL
    if (parked) this.logger.error(`media blob deletion keeps failing (attempts=${attempts}, ${lastError}); parked for 30 days`);
    await this.database.db
      .update(mediaBlobDeletions)
      .set({ attempts, lastError, dueAt: sql`${databaseClock()} + ${delayMs}::double precision * interval '1 millisecond'` })
      .where(eq(mediaBlobDeletions.key, key));
  }
}
