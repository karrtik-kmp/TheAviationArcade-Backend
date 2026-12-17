import { Inject, Injectable } from "@nestjs/common";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Database } from "../../database/database.module.js";
import { isDemoPrincipal } from "../../accounts/account-principal.js";
import { APP_CONFIG } from "../../config/config.module.js";
import type { AppConfig } from "../../config/config.module.js";
import { databaseNow } from "../../database/clock.js";
import { DatabaseService } from "../../database/database.module.js";
import { adminAudit, mediaErasures, mediaItems, mediaSubmissions } from "../../db/schema.js";
import { mediaIdOf } from "./media-view.js";

/** True when the principal owns any held item (a `media_erasures` row): its account was deleted. */
export async function ownsHeldMedia(db: Pick<Database, "select">, principal: string): Promise<boolean> {
  const [row] = await db
    .select({ id: mediaErasures.mediaId })
    .from(mediaErasures)
    .innerJoin(mediaItems, eq(mediaItems.id, mediaErasures.mediaId))
    .where(eq(mediaItems.owner, principal))
    .limit(1);
  return row !== undefined;
}

/**
 * Account erasure hook for photos (docs/plans/account-deletion-photographer-data.md, Step 1). In one transaction, under the same
 * per-principal lock `MediaService.create` takes: blank the private submission fields of every item the principal owns, take pending
 * drafts and unverified items out of the review queue (unverified becomes withdrawn), and HOLD each item with a `media_erasures` row.
 * Published items stay published with their credit. Idempotent: a repeat changes nothing and writes no audit row. The unpublished data
 * itself is deleted later by the retention sweep; this step never touches storage.
 */
@Injectable()
export class MediaErasure {
  constructor(
    private readonly database: DatabaseService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async onAccountDeleted(principal: string): Promise<void> {
    if (isDemoPrincipal(this.config, principal)) return; // the shared demo account's media is not a person's
    await this.database.withTransaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`media-cap:${principal}`}, 0))`);
      const items = await tx.select().from(mediaItems).where(eq(mediaItems.owner, principal)).orderBy(asc(mediaItems.id)).for("update");
      if (items.length === 0) return;
      const now = await databaseNow(tx);
      const touched: string[] = [];
      let published = 0;
      let hidden = 0;
      for (const item of items) {
        const blanked = await tx
          .update(mediaSubmissions)
          .set({ fullName: null, instagramHandle: null, publicName: null, publicLink: null, instagramDisplayConsent: false, updatedAt: now, updatedBy: principal })
          .where(
            and(
              eq(mediaSubmissions.mediaId, item.id),
              sql`(${mediaSubmissions.fullName} IS NOT NULL OR ${mediaSubmissions.instagramHandle} IS NOT NULL OR ${mediaSubmissions.publicName} IS NOT NULL
                OR ${mediaSubmissions.publicLink} IS NOT NULL OR ${mediaSubmissions.instagramDisplayConsent})`,
            ),
          )
          .returning({ id: mediaSubmissions.mediaId });
        const hasReview = item.reviewDecision !== null;
        const patch =
          item.state === "published"
            ? item.draftVersion !== item.publishedVersion || hasReview
              ? { draftVersion: item.publishedVersion ?? item.draftVersion, reviewDecision: null, reviewReason: null, reviewVersion: null, reviewDecidedBy: null, reviewDecidedAt: null }
              : null
            : item.state === "unverified"
              ? { state: "withdrawn" as const, reviewDecision: null, reviewReason: null, reviewVersion: null, reviewDecidedBy: null, reviewDecidedAt: null }
              : hasReview
                ? { reviewDecision: null, reviewReason: null, reviewVersion: null, reviewDecidedBy: null, reviewDecidedAt: null }
                : null;
        if (patch) {
          await tx
            .update(mediaItems)
            .set({ ...patch, revision: sql`${mediaItems.revision} + 1`, updatedAt: now, updatedBy: principal })
            .where(and(eq(mediaItems.id, item.id), eq(mediaItems.revision, item.revision)));
        }
        const held = await tx.insert(mediaErasures).values({ mediaId: item.id, requestedAt: now }).onConflictDoNothing().returning({ id: mediaErasures.mediaId });
        if (blanked.length === 0 && !patch && held.length === 0) continue;
        touched.push(mediaIdOf(item.id));
        if (item.state === "published") published += 1;
        else hidden += 1;
      }
      if (touched.length === 0) return;
      await tx.insert(adminAudit).values({
        actor: principal,
        action: "account_media_erasure",
        target: principal,
        detail: { phase: "requested", items: touched, published, hidden },
        createdAt: now,
      });
    });
  }
}
