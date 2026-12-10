import { Injectable } from "@nestjs/common";
import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, lt, max, min, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { reasonOf } from "../admin/grants/grant-schemas.js";
import { ApiError } from "../common/errors.js";
import { databaseClock, databaseNow } from "../database/clock.js";
import { rootCause } from "../database/database-errors.js";
import { DatabaseService, ExpectedRollback } from "../database/database.module.js";
import type { Database, Tx } from "../database/database.module.js";
import {
  forumAppeals,
  forumCategories,
  forumComments,
  forumLikes,
  forumModerationActions,
  forumReports,
  forumSanctions,
  forumTopics,
  players,
} from "../db/schema.js";
import { recordForumAction } from "./forum-actions.js";
import { transitionComment } from "./forum-comment-state.js";
import type { ForumCommentRow } from "./forum-comment-state.js";
import { FORUM_PAGE_DEFAULT, decodeCursor, encodeCursor, idCursor, topicCursor } from "./forum-cursor.js";
import type {
  ActionsQuery,
  AdminThreadQuery,
  AdminTopicsQuery,
  AppealsQuery,
  CategoryCreateBody,
  CategoryEditBody,
  DecideBody,
  QueueQuery,
  ReasonBody,
  ReportsQuery,
  SuspendBody,
  TopicCreateBody,
  TopicEditBody,
} from "./forum-schemas.js";
import { isActive, sanctionView, standingOf } from "./forum-standing.js";
import { FORUM_TEXT_MAX, forumText } from "./forum-text.js";

type Q = Database | Tx;
type TopicRow = typeof forumTopics.$inferSelect;
type SanctionRow = typeof forumSanctions.$inferSelect;
type AppealRow = typeof forumAppeals.$inferSelect;

const iso = (d: Date | null): string | null => d?.toISOString() ?? null;
const limitOf = (n: number | undefined) => n ?? FORUM_PAGE_DEFAULT;
const notFound = () => new ApiError(404, "not_found", "No such forum item.");
const conflict = (reason: string) => new ApiError(409, "forum_state_conflict", `The item is not in a state this action starts from (${reason}). Nothing was changed.`, {}, { extra: { reason } });
const versionConflict = () => new ApiError(409, "version_conflict", "The item was changed since you loaded it, or the slug is taken. Reload and try again. Nothing was changed.");
const noFields = () => new ApiError(400, "invalid_request", "Send at least one field to change. Nothing was changed.");

/** One page: `rows` was fetched with `limit + 1`. */
function pageOf<T>(rows: T[], limit: number, key: (row: T) => object): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return { items, nextCursor: rows.length > limit && last ? encodeCursor(key(last)) : null };
}

/** Title 3-120 (a CHECK): a short one is the closest closed rule, `empty`. */
function topicTitle(raw: string): string {
  const title = forumText(raw, FORUM_TEXT_MAX.topicTitle, { multiline: false });
  if ([...title].length < 3) throw new ApiError(422, "forum_text_invalid", "The title needs at least 3 characters. Nothing was changed.", {}, { extra: { rule: "empty", max: FORUM_TEXT_MAX.topicTitle } });
  return title;
}

const TOGGLES = {
  topic_lock: { ok: (t: TopicRow) => t.lockedAt === null, set: (actor: string) => ({ lockedAt: databaseClock(), lockedBy: actor }) },
  topic_unlock: { ok: (t: TopicRow) => t.lockedAt !== null, set: () => ({ lockedAt: null, lockedBy: null }) },
  topic_hide: { ok: (t: TopicRow) => t.status === "published", set: () => ({ status: "hidden" as const }) },
  topic_unhide: { ok: (t: TopicRow) => t.status === "hidden", set: () => ({ status: "published" as const }) },
} as const;

/** Staff forum routes (docs/plans/community-forum.md sections 3.8 and 3.9). Every write: one transaction, one action row, one audit row. */
@Injectable()
export class ForumAdminService {
  constructor(private readonly database: DatabaseService) {}

  private get db(): Database {
    return this.database.db;
  }

  /** A transaction in which an `ApiError` rolls back but keeps the healthy connection (as a refused spend does). */
  private async write<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    let refusal: ApiError | undefined;
    try {
      return await this.database.withTransaction(async (tx) => {
        try {
          return await fn(tx);
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
          refusal = error;
          throw new ExpectedRollback();
        }
      });
    } catch (error) {
      if (refusal && error instanceof ExpectedRollback) throw refusal;
      throw error;
    }
  }

  /** G7: every sanction write takes this first. */
  private async sanctionLock(tx: Tx, member: string): Promise<void> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`forum_sanction:${member}`}::text))`);
  }

  // ---------------------------------------------------------------- shared views

  private async callsigns(q: Q, ids: string[]): Promise<Map<string, string | null>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const rows = await q.select({ id: players.id, callsign: players.callsign }).from(players).where(inArray(players.id, unique));
    return new Map(rows.map((r) => [r.id, r.callsign]));
  }

  private async commentViews(q: Q, rows: ForumCommentRow[]) {
    if (rows.length === 0) return [];
    const names = await this.callsigns(q, rows.map((r) => r.authorId));
    const likes = await q
      .select({ id: forumLikes.commentId, n: count() })
      .from(forumLikes)
      .where(inArray(forumLikes.commentId, rows.map((r) => r.id)))
      .groupBy(forumLikes.commentId);
    const likeOf = new Map(likes.map((l) => [l.id, l.n]));
    return rows.map((c) => ({
      id: c.id,
      topicId: c.topicId,
      state: c.state,
      body: c.body,
      author: { principal: c.authorId, callsign: names.get(c.authorId) ?? null },
      createdAt: c.createdAt.toISOString(),
      visibleAt: iso(c.visibleAt),
      approvedBy: c.approvedBy,
      approvedAt: iso(c.approvedAt),
      removedBy: c.removedBy,
      removedAt: iso(c.removedAt),
      removalReason: c.removalReason,
      deletedAt: iso(c.deletedAt),
      likeCount: likeOf.get(c.id) ?? 0,
    }));
  }

  private async oneComment(q: Q, id: number) {
    const [row] = await q.select().from(forumComments).where(eq(forumComments.id, id));
    if (!row) throw notFound();
    return (await this.commentViews(q, [row]))[0]!;
  }

  private async topicViews(q: Q, rows: { t: TopicRow; categorySlug: string }[]) {
    if (rows.length === 0) return [];
    const counts = await q
      .select({ id: forumComments.topicId, n: count() })
      .from(forumComments)
      .where(and(inArray(forumComments.topicId, rows.map((r) => r.t.id)), eq(forumComments.state, "visible")))
      .groupBy(forumComments.topicId);
    const countOf = new Map(counts.map((c) => [c.id, c.n]));
    return rows.map(({ t, categorySlug }) => ({
      id: t.id,
      categoryId: t.categoryId,
      categorySlug,
      slug: t.slug,
      title: t.title,
      body: t.body,
      status: t.status,
      locked: t.lockedAt !== null,
      lockedAt: iso(t.lockedAt),
      lockedBy: t.lockedBy,
      commentCount: countOf.get(t.id) ?? 0,
      lastActivityAt: t.lastActivityAt.toISOString(),
      createdBy: t.createdBy,
      createdAt: t.createdAt.toISOString(),
      updatedAt: t.updatedAt.toISOString(),
    }));
  }

  private async oneTopic(q: Q, id: number) {
    const rows = await q.select({ t: forumTopics, categorySlug: forumCategories.slug }).from(forumTopics).innerJoin(forumCategories, eq(forumCategories.id, forumTopics.categoryId)).where(eq(forumTopics.id, id));
    if (rows.length === 0) throw notFound();
    return (await this.topicViews(q, rows))[0]!;
  }

  private async topicRefs(q: Q, ids: number[]) {
    const unique = [...new Set(ids)];
    const rows = unique.length
      ? await q
          .select({ t: forumTopics, categorySlug: forumCategories.slug, categoryName: forumCategories.name })
          .from(forumTopics)
          .innerJoin(forumCategories, eq(forumCategories.id, forumTopics.categoryId))
          .where(inArray(forumTopics.id, unique))
      : [];
    return new Map(
      rows.map((r) => [
        r.t.id,
        {
          id: r.t.id,
          slug: r.t.slug,
          title: r.t.title,
          status: r.t.status,
          locked: r.t.lockedAt !== null,
          category: { id: r.t.categoryId, slug: r.categorySlug, name: r.categoryName },
        },
      ]),
    );
  }

  private sanctionViewOf(s: SanctionRow, now: Date) {
    return {
      id: s.id,
      memberId: s.memberId,
      kind: s.kind,
      reason: s.reason,
      startsAt: s.startsAt.toISOString(),
      endsAt: iso(s.endsAt),
      status: s.liftedAt !== null ? ("lifted" as const) : isActive(s, now) ? ("active" as const) : ("expired" as const),
      issuedBy: s.issuedBy,
      liftedAt: iso(s.liftedAt),
      liftedBy: s.liftedBy,
      liftReason: s.liftReason,
    };
  }

  private async appealViews(q: Q, rows: AppealRow[]) {
    if (rows.length === 0) return [];
    const now = await databaseNow(q);
    const names = await this.callsigns(q, rows.map((r) => r.memberId));
    const sanctionIds = rows.flatMap((r) => (r.sanctionId === null ? [] : [r.sanctionId]));
    const commentIds = rows.flatMap((r) => (r.commentId === null ? [] : [r.commentId]));
    const sanctions = sanctionIds.length ? await q.select().from(forumSanctions).where(inArray(forumSanctions.id, sanctionIds)) : [];
    const comments = commentIds.length ? await this.commentViews(q, await q.select().from(forumComments).where(inArray(forumComments.id, commentIds))) : [];
    const sanctionOf = new Map(sanctions.map((s) => [s.id, this.sanctionViewOf(s, now)]));
    const commentOf = new Map(comments.map((c) => [c.id, c]));
    return rows.map((a) => ({
      id: a.id,
      member: { principal: a.memberId, callsign: names.get(a.memberId) ?? null },
      target: a.sanctionId !== null ? ("sanction" as const) : ("removal" as const),
      sanction: a.sanctionId !== null ? (sanctionOf.get(a.sanctionId) ?? null) : null,
      comment: a.commentId !== null ? (commentOf.get(a.commentId) ?? null) : null,
      body: a.body,
      erasedAt: iso(a.erasedAt),
      status: a.status,
      createdAt: a.createdAt.toISOString(),
      decidedBy: a.decidedBy,
      decidedAt: iso(a.decidedAt),
      decisionReason: a.decisionReason,
    }));
  }

  private async oneAppeal(q: Q, id: number) {
    const [row] = await q.select().from(forumAppeals).where(eq(forumAppeals.id, id));
    if (!row) throw notFound();
    return (await this.appealViews(q, [row]))[0]!;
  }

  // ---------------------------------------------------------------- categories and topics

  private async categoryViews(q: Q, rows: (typeof forumCategories.$inferSelect)[]) {
    const stats = rows.length
      ? await q
          .select({ id: forumTopics.categoryId, n: count(), last: max(forumTopics.lastActivityAt) })
          .from(forumTopics)
          .where(and(inArray(forumTopics.categoryId, rows.map((r) => r.id)), eq(forumTopics.status, "published")))
          .groupBy(forumTopics.categoryId)
      : [];
    const statOf = new Map(stats.map((s) => [s.id, s]));
    return rows.map((c) => ({
      id: c.id,
      slug: c.slug,
      name: c.name,
      position: c.position,
      topicCount: statOf.get(c.id)?.n ?? 0,
      lastActivityAt: iso(statOf.get(c.id)?.last ?? null),
      createdAt: c.createdAt.toISOString(),
      updatedAt: c.updatedAt.toISOString(),
    }));
  }

  async categories() {
    const rows = await this.db.select().from(forumCategories).orderBy(asc(forumCategories.position), asc(forumCategories.id));
    return { categories: await this.categoryViews(this.db, rows) };
  }

  async createCategory(actor: string, body: CategoryCreateBody) {
    const name = forumText(body.name, FORUM_TEXT_MAX.categoryName, { multiline: false });
    try {
      return await this.write(async (tx) => {
        const [agg] = await tx.select({ top: max(forumCategories.position) }).from(forumCategories);
        const [row] = await tx
          .insert(forumCategories)
          .values({ slug: body.slug, name, position: body.position ?? (agg?.top ?? 0) + 1, createdAt: databaseClock(), updatedAt: databaseClock() })
          .returning();
        await recordForumAction(tx, { actor, kind: "category_create", detail: { categoryId: row!.id } });
        return (await this.categoryViews(tx, [row!]))[0]!;
      });
    } catch (error) {
      if ((rootCause(error) as { code?: unknown } | null)?.code === "23505") throw versionConflict();
      throw error;
    }
  }

  async editCategory(actor: string, id: number, body: CategoryEditBody) {
    if (body.name === undefined && body.position === undefined) throw noFields();
    const name = body.name === undefined ? undefined : forumText(body.name, FORUM_TEXT_MAX.categoryName, { multiline: false });
    return this.write(async (tx) => {
      const [row] = await tx.select().from(forumCategories).where(eq(forumCategories.id, id)).for("update");
      if (!row) throw notFound();
      if (row.updatedAt.getTime() !== new Date(body.updatedAt).getTime()) throw versionConflict();
      const [updated] = await tx
        .update(forumCategories)
        .set({ ...(name === undefined ? {} : { name }), ...(body.position === undefined ? {} : { position: body.position }), updatedAt: databaseClock() })
        .where(eq(forumCategories.id, id))
        .returning();
      await recordForumAction(tx, { actor, kind: "category_edit", detail: { categoryId: id, fields: [...(name === undefined ? [] : ["name"]), ...(body.position === undefined ? [] : ["position"])] } });
      return (await this.categoryViews(tx, [updated!]))[0]!;
    });
  }

  async topics(query: AdminTopicsQuery) {
    const limit = limitOf(query.limit);
    const after = query.cursor ? decodeCursor(query.cursor, idCursor) : undefined;
    const rows = await this.db
      .select({ t: forumTopics, categorySlug: forumCategories.slug })
      .from(forumTopics)
      .innerJoin(forumCategories, eq(forumCategories.id, forumTopics.categoryId))
      .where(
        and(
          after ? lt(forumTopics.id, after.i) : undefined,
          query.categoryId ? eq(forumTopics.categoryId, query.categoryId) : undefined,
          query.status ? eq(forumTopics.status, query.status) : undefined,
          query.locked === undefined ? undefined : query.locked ? isNotNull(forumTopics.lockedAt) : isNull(forumTopics.lockedAt),
        ),
      )
      .orderBy(desc(forumTopics.id))
      .limit(limit + 1);
    const { items, nextCursor } = pageOf(rows, limit, (r) => ({ i: r.t.id }));
    return { topics: await this.topicViews(this.db, items), nextCursor };
  }

  async createTopic(actor: string, body: TopicCreateBody) {
    const title = topicTitle(body.title);
    const text = forumText(body.body, FORUM_TEXT_MAX.topicBody);
    try {
      return await this.write(async (tx) => {
        const [category] = await tx.select({ id: forumCategories.id }).from(forumCategories).where(eq(forumCategories.id, body.categoryId));
        if (!category) throw notFound();
        const [row] = await tx
          .insert(forumTopics)
          .values({ categoryId: body.categoryId, slug: body.slug, title, body: text, createdBy: actor, lastActivityAt: databaseClock(), createdAt: databaseClock(), updatedAt: databaseClock() })
          .returning({ id: forumTopics.id });
        await recordForumAction(tx, { actor, kind: "topic_create", topicId: row!.id, detail: { topicId: row!.id, categoryId: body.categoryId } });
        return this.oneTopic(tx, row!.id);
      });
    } catch (error) {
      if ((rootCause(error) as { code?: unknown } | null)?.code === "23505") throw versionConflict();
      throw error;
    }
  }

  async editTopic(actor: string, id: number, body: TopicEditBody) {
    if (body.title === undefined && body.body === undefined) throw noFields();
    const title = body.title === undefined ? undefined : topicTitle(body.title);
    const text = body.body === undefined ? undefined : forumText(body.body, FORUM_TEXT_MAX.topicBody);
    return this.write(async (tx) => {
      const [row] = await tx.select().from(forumTopics).where(eq(forumTopics.id, id)).for("update");
      if (!row) throw notFound();
      if (row.updatedAt.getTime() !== new Date(body.updatedAt).getTime()) throw versionConflict();
      await tx
        .update(forumTopics)
        .set({ ...(title === undefined ? {} : { title }), ...(text === undefined ? {} : { body: text }), updatedAt: databaseClock() })
        .where(eq(forumTopics.id, id));
      await recordForumAction(tx, { actor, kind: "topic_edit", topicId: id, detail: { topicId: id, fields: [...(title === undefined ? [] : ["title"]), ...(text === undefined ? [] : ["body"])] } });
      return this.oneTopic(tx, id);
    });
  }

  /** Lock, unlock, hide, unhide: the topic row is taken `FOR UPDATE` (a racing post holds it `FOR SHARE`); `updated_at` is not bumped (G10). */
  async toggle(actor: string, id: number, kind: keyof typeof TOGGLES, body: ReasonBody) {
    const reason = reasonOf(body.reason);
    return this.write(async (tx) => {
      const [topic] = await tx.select().from(forumTopics).where(eq(forumTopics.id, id)).for("update");
      if (!topic) throw notFound();
      const toggle = TOGGLES[kind];
      if (!toggle.ok(topic)) throw conflict("not_active");
      await tx.update(forumTopics).set(toggle.set(actor)).where(eq(forumTopics.id, id));
      await recordForumAction(tx, { actor, kind, reason, topicId: id, detail: { topicId: id, previousStatus: topic.status } });
      return this.oneTopic(tx, id);
    });
  }

  async topicComments(id: number, query: AdminThreadQuery) {
    const [topic] = await this.db.select({ id: forumTopics.id }).from(forumTopics).where(eq(forumTopics.id, id));
    if (!topic) throw notFound();
    const limit = limitOf(query.limit);
    const after = query.cursor ? decodeCursor(query.cursor, idCursor) : undefined;
    const rows = await this.db
      .select()
      .from(forumComments)
      .where(and(eq(forumComments.topicId, id), query.state ? eq(forumComments.state, query.state) : undefined, after ? gt(forumComments.id, after.i) : undefined))
      .orderBy(asc(forumComments.id))
      .limit(limit + 1);
    const { items, nextCursor } = pageOf(rows, limit, (r) => ({ i: r.id }));
    return { items: await this.commentViews(this.db, items), nextCursor };
  }

  async summary() {
    const [pending] = await this.db.select({ n: count() }).from(forumComments).where(eq(forumComments.state, "pending"));
    const [reports] = await this.db.select({ n: sql<number>`count(DISTINCT ${forumReports.commentId})::int` }).from(forumReports).where(eq(forumReports.status, "open"));
    const [appeals] = await this.db.select({ n: count() }).from(forumAppeals).where(eq(forumAppeals.status, "open"));
    return { pendingComments: pending?.n ?? 0, openReports: reports?.n ?? 0, openAppeals: appeals?.n ?? 0 };
  }

  // ---------------------------------------------------------------- comments

  async queue(query: QueueQuery) {
    const limit = limitOf(query.limit);
    const after = query.cursor ? decodeCursor(query.cursor, idCursor) : undefined;
    const rows = await this.db
      .select({ c: forumComments })
      .from(forumComments)
      .innerJoin(forumTopics, eq(forumTopics.id, forumComments.topicId))
      .where(
        and(
          eq(forumComments.state, "pending"),
          after ? gt(forumComments.id, after.i) : undefined,
          query.topicId ? eq(forumComments.topicId, query.topicId) : undefined,
          query.categoryId ? eq(forumTopics.categoryId, query.categoryId) : undefined,
        ),
      )
      .orderBy(asc(forumComments.id))
      .limit(limit + 1);
    const { items, nextCursor } = pageOf(rows, limit, (r) => ({ i: r.c.id }));
    const comments = items.map((r) => r.c);
    const authors = [...new Set(comments.map((c) => c.authorId))];
    const names = await this.callsigns(this.db, authors);
    const refs = await this.topicRefs(this.db, comments.map((c) => c.topicId));
    const now = await databaseNow(this.db);
    const history = authors.length
      ? await this.db
          .select({
            id: forumComments.authorId,
            approved: sql<number>`count(*) FILTER (WHERE ${forumComments.approvedAt} IS NOT NULL)::int`,
            removed: sql<number>`count(*) FILTER (WHERE ${forumComments.state} = 'removed')::int`,
          })
          .from(forumComments)
          .where(inArray(forumComments.authorId, authors))
          .groupBy(forumComments.authorId)
      : [];
    const sanctions = authors.length ? await this.db.select().from(forumSanctions).where(and(inArray(forumSanctions.memberId, authors), isNull(forumSanctions.liftedAt))) : [];
    const historyOf = new Map(history.map((h) => [h.id, h]));
    return {
      items: comments.map((c) => {
        const standing = standingOf(sanctions.filter((s) => s.memberId === c.authorId), now);
        return {
          id: c.id,
          topic: refs.get(c.topicId)!,
          author: { principal: c.authorId, callsign: names.get(c.authorId) ?? null },
          body: c.body,
          createdAt: c.createdAt.toISOString(),
          memberHistory: {
            approvedComments: historyOf.get(c.authorId)?.approved ?? 0,
            removedComments: historyOf.get(c.authorId)?.removed ?? 0,
            activeSanction: standing.state === "ok" ? null : sanctionView(standing.sanction),
          },
        };
      }),
      nextCursor,
    };
  }

  /** `pending -> visible`, or (restore) `removed -> visible`: the thread position and last activity are given the first time it is shown. */
  private async show(tx: Tx, row: ForumCommentRow, extra: { approvedBy?: string; approvedAt?: SQL }) {
    const firstTime = row.visibleAt === null;
    await tx
      .update(forumComments)
      .set({
        state: "visible",
        ...(firstTime ? { visibleAt: databaseClock(), visibleSeq: sql`nextval('forum_visible_seq')` } : {}),
        removedBy: null,
        removedAt: null,
        removalReason: null,
        ...extra,
      })
      .where(eq(forumComments.id, row.id));
    if (firstTime) await tx.update(forumTopics).set({ lastActivityAt: databaseClock() }).where(eq(forumTopics.id, row.topicId));
  }

  /** Lock order is topic, then comment (as `post` does): `show` writes the topic, and a same-author post holding the topic waits on this comment's pending index. */
  private async lockTopicOf(tx: Tx, commentId: number) {
    await tx.execute(sql`SELECT 1 FROM forum_topics WHERE id = (SELECT topic_id FROM forum_comments WHERE id = ${commentId}) FOR NO KEY UPDATE`);
  }

  async approve(actor: string, id: number) {
    return this.write(async (tx) => {
      await this.lockTopicOf(tx, id);
      const out = await transitionComment(tx, id, ["pending"], async (row) => {
        await this.show(tx, row, { approvedBy: actor, approvedAt: databaseClock() });
        return { to: "visible", value: undefined };
      });
      if (out.kind === "missing") throw notFound();
      if (out.kind === "conflict") throw conflict("not_pending");
      await recordForumAction(tx, { actor, kind: "comment_approve", memberId: out.before.authorId, commentId: id, topicId: out.before.topicId, detail: { commentId: id, topicId: out.before.topicId } });
      return this.oneComment(tx, id);
    });
  }

  async remove(actor: string, id: number, body: ReasonBody) {
    const reason = reasonOf(body.reason);
    return this.write(async (tx) => {
      const out = await transitionComment(tx, id, ["pending", "visible"], async () => {
        const now = databaseClock();
        await tx.update(forumComments).set({ state: "removed", removedBy: actor, removedAt: now, removalReason: reason }).where(eq(forumComments.id, id));
        const actioned = await tx
          .update(forumReports)
          .set({ status: "actioned", decidedBy: actor, decidedAt: now, decisionReason: reason })
          .where(and(eq(forumReports.commentId, id), eq(forumReports.status, "open")))
          .returning({ id: forumReports.id });
        return { to: "removed", value: actioned.map((r) => r.id) };
      });
      if (out.kind === "missing") throw notFound();
      if (out.kind === "conflict") throw conflict("not_visible");
      await recordForumAction(tx, {
        actor,
        kind: "comment_remove",
        reason,
        memberId: out.before.authorId,
        commentId: id,
        topicId: out.before.topicId,
        detail: { commentId: id, topicId: out.before.topicId, previousState: out.before.state, reportIds: out.value, count: out.value.length },
      });
      return this.oneComment(tx, id);
    });
  }

  /** A restored rejected comment stays untrusted: `approved_at` is never written here (G10). */
  private async restoreIn(tx: Tx, id: number) {
    await this.lockTopicOf(tx, id);
    return transitionComment(tx, id, ["removed"], async (row) => {
      await this.show(tx, row, {});
      return { to: "visible", value: undefined };
    });
  }

  async restore(actor: string, id: number, body: ReasonBody) {
    const reason = reasonOf(body.reason);
    return this.write(async (tx) => {
      const out = await this.restoreIn(tx, id);
      if (out.kind === "missing") throw notFound();
      if (out.kind === "conflict") throw conflict("not_removed");
      await recordForumAction(tx, { actor, kind: "comment_restore", reason, memberId: out.before.authorId, commentId: id, topicId: out.before.topicId, detail: { commentId: id, topicId: out.before.topicId, previousState: "removed" } });
      return this.oneComment(tx, id);
    });
  }

  // ---------------------------------------------------------------- reports

  /** Report groups: one row per comment among the reports `where` selects, ordered by first report then comment id. */
  private async groupRows(q: Q, where: SQL | undefined, limit: number, after?: { a: string; i: number }) {
    return q
      .select({
        commentId: forumReports.commentId,
        n: count(),
        first: min(forumReports.createdAt),
        firstText: sql<string>`min(${forumReports.createdAt})::text`,
      })
      .from(forumReports)
      .innerJoin(forumComments, eq(forumComments.id, forumReports.commentId))
      .innerJoin(forumTopics, eq(forumTopics.id, forumComments.topicId))
      .where(where)
      .groupBy(forumReports.commentId)
      .having(after ? sql`(min(${forumReports.createdAt}), ${forumReports.commentId}) > (${after.a}::timestamptz, ${after.i})` : undefined)
      .orderBy(sql`min(${forumReports.createdAt})`, asc(forumReports.commentId))
      .limit(limit);
  }

  private async groupViews(q: Q, status: "open" | "dismissed" | "actioned", reason: ReportsQuery["reason"], rows: { commentId: number; n: number; first: Date | null }[]) {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.commentId);
    const comments = await q.select().from(forumComments).where(inArray(forumComments.id, ids));
    const names = await this.callsigns(q, comments.map((c) => c.authorId));
    const refs = await this.topicRefs(q, comments.map((c) => c.topicId));
    const reasons = await q
      .select({ id: forumReports.commentId, reason: forumReports.reason, n: count() })
      .from(forumReports)
      .where(and(inArray(forumReports.commentId, ids), eq(forumReports.status, status), reason ? eq(forumReports.reason, reason) : undefined))
      .groupBy(forumReports.commentId, forumReports.reason)
      .orderBy(asc(forumReports.reason));
    const commentOf = new Map(comments.map((c) => [c.id, c]));
    return rows.map((r) => {
      const c = commentOf.get(r.commentId)!;
      return {
        status,
        comment: {
          id: c.id,
          state: c.state,
          body: c.body,
          author: { principal: c.authorId, callsign: names.get(c.authorId) ?? null },
          topic: refs.get(c.topicId)!,
        },
        reportCount: r.n,
        reasons: reasons.filter((x) => x.id === r.commentId).map((x) => ({ reason: x.reason, count: x.n })),
        firstReportedAt: (r.first as Date).toISOString(),
      };
    });
  }

  async reports(query: ReportsQuery) {
    const status = query.status ?? "open";
    const limit = limitOf(query.limit);
    const after = query.cursor ? decodeCursor(query.cursor, topicCursor) : undefined;
    const rows = await this.groupRows(
      this.db,
      and(
        eq(forumReports.status, status),
        query.reason ? eq(forumReports.reason, query.reason) : undefined,
        query.topicId ? eq(forumComments.topicId, query.topicId) : undefined,
        query.categoryId ? eq(forumTopics.categoryId, query.categoryId) : undefined,
      ),
      limit + 1,
      after,
    );
    const { items, nextCursor } = pageOf(rows, limit, (r) => ({ a: r.firstText, i: r.commentId }));
    return { items: await this.groupViews(this.db, status, query.reason, items), nextCursor };
  }

  async commentReports(id: number) {
    const [comment] = await this.db.select({ id: forumComments.id }).from(forumComments).where(eq(forumComments.id, id));
    if (!comment) throw notFound();
    const rows = await this.db.select().from(forumReports).where(eq(forumReports.commentId, id)).orderBy(desc(forumReports.id));
    const names = await this.callsigns(this.db, rows.flatMap((r) => (r.reporterId === null ? [] : [r.reporterId])));
    return {
      items: rows.map((r) => ({
        id: r.id,
        reason: r.reason,
        note: r.note,
        status: r.status,
        reporter: r.reporterId === null ? null : { principal: r.reporterId, callsign: names.get(r.reporterId) ?? null },
        createdAt: r.createdAt.toISOString(),
        decidedBy: r.decidedBy,
        decidedAt: iso(r.decidedAt),
        decisionReason: r.decisionReason,
      })),
    };
  }

  /** One action row for the whole dismissal (`detail.reportIds`, `detail.count`). */
  async dismissReports(actor: string, id: number, body: ReasonBody) {
    const reason = reasonOf(body.reason);
    return this.write(async (tx) => {
      const [comment] = await tx.select().from(forumComments).where(eq(forumComments.id, id)).for("update");
      if (!comment) throw notFound();
      const dismissed = await tx
        .update(forumReports)
        .set({ status: "dismissed", decidedBy: actor, decidedAt: databaseClock(), decisionReason: reason })
        .where(and(eq(forumReports.commentId, id), eq(forumReports.status, "open")))
        .returning({ id: forumReports.id });
      if (dismissed.length === 0) throw conflict("already_decided");
      await recordForumAction(tx, {
        actor,
        kind: "report_dismiss",
        reason,
        memberId: comment.authorId,
        commentId: id,
        topicId: comment.topicId,
        detail: { commentId: id, reportIds: dismissed.map((r) => r.id), count: dismissed.length },
      });
      const rows = await this.groupRows(tx, and(eq(forumReports.commentId, id), eq(forumReports.status, "dismissed")), 1);
      return (await this.groupViews(tx, "dismissed", undefined, rows))[0]!;
    });
  }

  // ---------------------------------------------------------------- members and sanctions

  async member(principal: string) {
    const now = await databaseNow(this.db);
    const names = await this.callsigns(this.db, [principal]);
    const sanctions = await this.db.select().from(forumSanctions).where(eq(forumSanctions.memberId, principal)).orderBy(desc(forumSanctions.id));
    const comments = await this.db.select().from(forumComments).where(eq(forumComments.authorId, principal)).orderBy(desc(forumComments.createdAt), desc(forumComments.id)).limit(20);
    const appeals = await this.db.select().from(forumAppeals).where(eq(forumAppeals.memberId, principal)).orderBy(desc(forumAppeals.id));
    const standing = standingOf(sanctions, now);
    return {
      principal,
      callsign: names.get(principal) ?? null,
      standing: {
        status: standing.state === "ok" ? ("ok" as const) : standing.state,
        sanction: standing.state === "ok" ? null : this.sanctionViewOf(standing.sanction as SanctionRow, now),
      },
      sanctions: sanctions.map((s) => this.sanctionViewOf(s, now)),
      recentComments: await this.commentViews(this.db, comments),
      appeals: await this.appealViews(this.db, appeals),
    };
  }

  async suspend(actor: string, principal: string, body: SuspendBody) {
    if (body.endsAt === undefined) throw new ApiError(422, "end_date_required", "endsAt is required. Nothing was changed.");
    const endsAt = new Date(body.endsAt);
    const reason = reasonOf(body.reason);
    return this.write(async (tx) => {
      await this.sanctionLock(tx, principal);
      const now = await databaseNow(tx);
      if (endsAt <= now) throw new ApiError(422, "end_date_not_future", "endsAt must be in the future. Nothing was changed.");
      const running = await tx
        .select({ id: forumSanctions.id })
        .from(forumSanctions)
        .where(and(eq(forumSanctions.memberId, principal), eq(forumSanctions.kind, "suspension"), isNull(forumSanctions.liftedAt), gt(forumSanctions.endsAt, now)))
        .limit(1);
      if (running.length > 0) throw conflict("sanction_exists");
      const [row] = await tx.insert(forumSanctions).values({ memberId: principal, kind: "suspension", reason, startsAt: now, endsAt, issuedBy: actor }).returning();
      await recordForumAction(tx, { actor, kind: "sanction_suspend", reason, memberId: principal, sanctionId: row!.id, detail: { sanctionId: row!.id, endsAt: endsAt.toISOString() } });
      return this.sanctionViewOf(row!, now);
    });
  }

  async ban(actor: string, principal: string, body: ReasonBody) {
    const reason = reasonOf(body.reason);
    return this.write(async (tx) => {
      await this.sanctionLock(tx, principal);
      const now = await databaseNow(tx);
      const running = await tx
        .select({ id: forumSanctions.id })
        .from(forumSanctions)
        .where(and(eq(forumSanctions.memberId, principal), eq(forumSanctions.kind, "ban"), isNull(forumSanctions.liftedAt)))
        .limit(1);
      if (running.length > 0) throw conflict("sanction_exists");
      const [row] = await tx.insert(forumSanctions).values({ memberId: principal, kind: "ban", reason, startsAt: now, issuedBy: actor }).returning();
      await recordForumAction(tx, { actor, kind: "sanction_ban", reason, memberId: principal, sanctionId: row!.id, detail: { sanctionId: row!.id } });
      return this.sanctionViewOf(row!, now);
    });
  }

  async lift(actor: string, id: number, body: ReasonBody) {
    const reason = reasonOf(body.reason);
    return this.write(async (tx) => {
      const [probe] = await tx.select({ memberId: forumSanctions.memberId }).from(forumSanctions).where(eq(forumSanctions.id, id));
      if (!probe) throw notFound();
      await this.sanctionLock(tx, probe.memberId);
      const now = await databaseNow(tx);
      const [row] = await tx.select().from(forumSanctions).where(eq(forumSanctions.id, id)).for("update");
      if (!row) throw notFound();
      if (row.liftedAt !== null || !isActive(row, now)) throw conflict("not_active");
      const [lifted] = await tx.update(forumSanctions).set({ liftedAt: now, liftedBy: actor, liftReason: reason }).where(eq(forumSanctions.id, id)).returning();
      await recordForumAction(tx, { actor, kind: "sanction_lift", reason, memberId: row.memberId, sanctionId: id, detail: { sanctionId: id } });
      return this.sanctionViewOf(lifted!, now);
    });
  }

  // ---------------------------------------------------------------- appeals and the log

  async appeals(query: AppealsQuery) {
    const limit = limitOf(query.limit);
    const after = query.cursor ? decodeCursor(query.cursor, idCursor) : undefined;
    const rows = await this.db
      .select()
      .from(forumAppeals)
      .where(and(eq(forumAppeals.status, query.status ?? "open"), after ? gt(forumAppeals.id, after.i) : undefined))
      .orderBy(asc(forumAppeals.id))
      .limit(limit + 1);
    const { items, nextCursor } = pageOf(rows, limit, (r) => ({ i: r.id }));
    return { items: await this.appealViews(this.db, items), nextCursor };
  }

  /** Accept on a sanction lifts it; on a removal it restores the comment; a target that stopped qualifying is a recorded no-op. */
  async decide(actor: string, id: number, body: DecideBody) {
    const reason = reasonOf(body.reason);
    return this.write(async (tx) => {
      const [probe] = await tx.select().from(forumAppeals).where(eq(forumAppeals.id, id));
      if (!probe) throw notFound();
      if (probe.sanctionId !== null) await this.sanctionLock(tx, probe.memberId);
      const [appeal] = await tx.select().from(forumAppeals).where(eq(forumAppeals.id, id)).for("update");
      if (!appeal) throw notFound();
      if (appeal.status !== "open") throw conflict("already_decided");
      let noop = true;
      if (body.decision === "accept") {
        if (appeal.sanctionId !== null) {
          const now = await databaseNow(tx);
          const [sanction] = await tx.select().from(forumSanctions).where(eq(forumSanctions.id, appeal.sanctionId)).for("update");
          if (sanction && sanction.liftedAt === null && isActive(sanction, now)) {
            await tx.update(forumSanctions).set({ liftedAt: now, liftedBy: actor, liftReason: reason }).where(eq(forumSanctions.id, sanction.id));
            noop = false;
          }
        } else if (appeal.commentId !== null) {
          noop = (await this.restoreIn(tx, appeal.commentId)).kind !== "done";
        }
      }
      await tx
        .update(forumAppeals)
        .set({ status: body.decision === "accept" ? "accepted" : "rejected", decidedBy: actor, decidedAt: databaseClock(), decisionReason: reason })
        .where(eq(forumAppeals.id, id));
      await recordForumAction(tx, {
        actor,
        kind: body.decision === "accept" ? "appeal_accept" : "appeal_reject",
        reason,
        memberId: appeal.memberId,
        appealId: id,
        ...(appeal.sanctionId !== null ? { sanctionId: appeal.sanctionId } : {}),
        ...(appeal.commentId !== null ? { commentId: appeal.commentId } : {}),
        detail: { appealId: id, decision: body.decision, noop },
      });
      return this.oneAppeal(tx, id);
    });
  }

  async actions(query: ActionsQuery) {
    const limit = limitOf(query.limit);
    const after = query.cursor ? decodeCursor(query.cursor, idCursor) : undefined;
    const rows = await this.db
      .select()
      .from(forumModerationActions)
      .where(
        and(
          after ? lt(forumModerationActions.id, after.i) : undefined,
          query.member ? eq(forumModerationActions.memberId, query.member) : undefined,
          query.kind ? eq(forumModerationActions.kind, query.kind) : undefined,
          query.actor ? eq(forumModerationActions.actor, query.actor) : undefined,
          query.commentId ? eq(forumModerationActions.commentId, query.commentId) : undefined,
        ),
      )
      .orderBy(desc(forumModerationActions.id))
      .limit(limit + 1);
    const { items, nextCursor } = pageOf(rows, limit, (r) => ({ i: r.id }));
    return { items: items.map((a) => ({ ...a, createdAt: a.createdAt.toISOString() })), nextCursor };
  }
}
