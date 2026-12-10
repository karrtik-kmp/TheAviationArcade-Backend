import { Inject, Injectable } from "@nestjs/common";
import { and, asc, count, eq, gte, inArray, max, sql } from "drizzle-orm";
import { ApiError } from "../common/errors.js";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";
import { DatabaseService } from "../database/database.module.js";
import { forumCategories, forumComments, forumLikes, forumTopics, players } from "../db/schema.js";
import { FORUM_PAGE_DEFAULT, commentCursor, decodeCursor, encodeCursor, topicCursor } from "./forum-cursor.js";
import type { CommentsQuery, PageQuery } from "./forum-schemas.js";

/** A 404 on a public forum read keeps a short shared-cache lifetime (G13); the global filter applies these headers over the `/v1` no-store. */
const notFound = (what: string) => new ApiError(404, "not_found", `No such ${what}.`, { "Cache-Control": "public, max-age=30" });

/**
 * Public forum reads (docs/plans/community-forum.md sections 3.11 and 3.13). Anonymous and identical for every visitor: hidden topics are 404,
 * and only visible comments and placeholders of removed-after-shown comments appear. Authors are the live Callsign only. Counts are computed per
 * page (G3), never stored.
 */
@Injectable()
export class ForumReadService {
  constructor(
    private readonly database: DatabaseService,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, "forum">,
  ) {}

  private get db() {
    return this.database.db;
  }

  async categories() {
    const rows = await this.db
      .select({
        id: forumCategories.id,
        slug: forumCategories.slug,
        name: forumCategories.name,
        position: forumCategories.position,
        topicCount: sql<number>`count(${forumTopics.id})::int`,
        lastActivityAt: max(forumTopics.lastActivityAt).mapWith(forumTopics.lastActivityAt),
      })
      .from(forumCategories)
      .leftJoin(forumTopics, and(eq(forumTopics.categoryId, forumCategories.id), eq(forumTopics.status, "published")))
      .groupBy(forumCategories.id)
      .orderBy(asc(forumCategories.position), asc(forumCategories.id));
    return {
      participationOpen: this.config.forum.participationOpen,
      categories: rows.map((r) => ({ ...r, lastActivityAt: r.lastActivityAt ? new Date(r.lastActivityAt).toISOString() : null })),
    };
  }

  private async categoryId(slug: string): Promise<number> {
    const [row] = await this.db.select({ id: forumCategories.id }).from(forumCategories).where(eq(forumCategories.slug, slug));
    if (!row) throw notFound("category");
    return row.id;
  }

  /** The published topic of a category, or 404 (a hidden topic is indistinguishable from an unknown one). */
  private async publishedTopic(c: string, t: string) {
    const [row] = await this.db
      .select({ topic: forumTopics, categorySlug: forumCategories.slug })
      .from(forumTopics)
      .innerJoin(forumCategories, eq(forumCategories.id, forumTopics.categoryId))
      .where(and(eq(forumCategories.slug, c), eq(forumTopics.slug, t), eq(forumTopics.status, "published")));
    if (!row) throw notFound("topic");
    return row;
  }

  /** Visible comments per topic id (placeholders are not counted). */
  private async commentCounts(topicIds: number[]): Promise<Map<number, number>> {
    if (topicIds.length === 0) return new Map();
    const rows = await this.db
      .select({ topicId: forumComments.topicId, n: count() })
      .from(forumComments)
      .where(and(inArray(forumComments.topicId, topicIds), eq(forumComments.state, "visible")))
      .groupBy(forumComments.topicId);
    return new Map(rows.map((r) => [r.topicId, Number(r.n)]));
  }

  async topics(c: string, query: PageQuery) {
    const categoryId = await this.categoryId(c);
    const limit = query.limit ?? FORUM_PAGE_DEFAULT;
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, topicCursor);
    const rows = await this.db
      .select({
        id: forumTopics.id,
        slug: forumTopics.slug,
        title: forumTopics.title,
        lockedAt: forumTopics.lockedAt,
        lastActivityAt: forumTopics.lastActivityAt,
        createdAt: forumTopics.createdAt,
        key: sql<string>`${forumTopics.lastActivityAt}::text`,
      })
      .from(forumTopics)
      .where(
        and(
          eq(forumTopics.categoryId, categoryId),
          eq(forumTopics.status, "published"),
          after ? sql`(${forumTopics.lastActivityAt}, ${forumTopics.id}) < (${after.a}::timestamptz, ${after.i})` : undefined,
        ),
      )
      .orderBy(sql`${forumTopics.lastActivityAt} DESC`, sql`${forumTopics.id} DESC`)
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const counts = await this.commentCounts(page.map((r) => r.id));
    return {
      topics: page.map((r) => ({
        id: r.id,
        slug: r.slug,
        categorySlug: c,
        title: r.title,
        locked: r.lockedAt !== null,
        commentCount: counts.get(r.id) ?? 0,
        lastActivityAt: r.lastActivityAt.toISOString(),
        createdAt: r.createdAt.toISOString(),
      })),
      nextCursor: rows.length > limit && last ? encodeCursor({ a: last.key, i: last.id }) : null,
    };
  }

  async topic(c: string, t: string) {
    const { topic, categorySlug } = await this.publishedTopic(c, t);
    const counts = await this.commentCounts([topic.id]);
    return {
      id: topic.id,
      slug: topic.slug,
      categorySlug,
      title: topic.title,
      body: topic.body,
      locked: topic.lockedAt !== null,
      commentCount: counts.get(topic.id) ?? 0,
      lastActivityAt: topic.lastActivityAt.toISOString(),
      createdAt: topic.createdAt.toISOString(),
      participationOpen: this.config.forum.participationOpen,
    };
  }

  async comments(c: string, t: string, query: CommentsQuery) {
    if (query.around !== undefined && query.cursor !== undefined) throw new ApiError(400, "invalid_request", "?around= and ?cursor= cannot be combined.");
    const { topic } = await this.publishedTopic(c, t);
    const limit = query.limit ?? FORUM_PAGE_DEFAULT;
    // The public thread: first shown (has a visible_seq) and still visible or removed-after-shown.
    const inThread = and(eq(forumComments.topicId, topic.id), sql`${forumComments.visibleSeq} IS NOT NULL`, inArray(forumComments.state, ["visible", "removed"]));
    // A cursor is the `visible_seq` the page starts at (inclusive), so the first row of any page, including the page before an `around`, is addressable.
    let from = query.cursor === undefined ? 1 : decodeCursor(query.cursor, commentCursor).s;
    let prevCursor: string | null = null;
    if (query.around !== undefined) {
      const [target] = await this.db.select({ seq: forumComments.visibleSeq }).from(forumComments).where(and(inThread, eq(forumComments.id, query.around)));
      if (!target || target.seq === null) throw notFound("comment");
      const [counted] = await this.db.select({ n: count() }).from(forumComments).where(and(inThread, sql`${forumComments.visibleSeq} < ${target.seq}`));
      const start = Math.floor(Number(counted?.n ?? 0) / limit) * limit;
      const [first] = await this.db.select({ seq: forumComments.visibleSeq }).from(forumComments).where(inThread).orderBy(asc(forumComments.visibleSeq)).offset(start).limit(1);
      from = first?.seq ?? 1;
      if (start > 0) {
        const [prev] = await this.db.select({ seq: forumComments.visibleSeq }).from(forumComments).where(inThread).orderBy(asc(forumComments.visibleSeq)).offset(start - limit).limit(1);
        if (prev?.seq) prevCursor = encodeCursor({ s: prev.seq });
      }
    }
    const rows = await this.db
      .select({
        id: forumComments.id,
        state: forumComments.state,
        body: forumComments.body,
        callsign: players.callsign,
        visibleAt: forumComments.visibleAt,
        seq: forumComments.visibleSeq,
      })
      .from(forumComments)
      .innerJoin(players, eq(players.id, forumComments.authorId))
      .where(and(inThread, gte(forumComments.visibleSeq, from)))
      .orderBy(asc(forumComments.visibleSeq))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const visibleIds = page.filter((r) => r.state === "visible").map((r) => r.id);
    const likes = new Map<number, number>();
    if (visibleIds.length > 0) {
      const counted = await this.db.select({ id: forumLikes.commentId, n: count() }).from(forumLikes).where(inArray(forumLikes.commentId, visibleIds)).groupBy(forumLikes.commentId);
      for (const r of counted) likes.set(r.id, Number(r.n));
    }
    const next = rows[limit];
    return {
      comments: page.map((r) =>
        r.state === "visible"
          ? { id: r.id, state: "visible" as const, body: r.body, callsign: r.callsign ?? "", publishedAt: r.visibleAt?.toISOString() ?? null, likeCount: likes.get(r.id) ?? 0 }
          : { id: r.id, state: "removed" as const, publishedAt: r.visibleAt?.toISOString() ?? null },
      ),
      nextCursor: next?.seq ? encodeCursor({ s: next.seq }) : null,
      prevCursor,
    };
  }
}
