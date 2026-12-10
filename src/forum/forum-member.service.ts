import { Inject, Injectable } from "@nestjs/common";
import { and, desc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { isDemoPrincipal } from "../accounts/account-principal.js";
import { ApiError } from "../common/errors.js";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";
import { databaseClock, databaseNow } from "../database/clock.js";
import { rootCause } from "../database/database-errors.js";
import { DatabaseService } from "../database/database.module.js";
import type { Database, Tx } from "../database/database.module.js";
import { accountRoles, forumAppeals, forumCategories, forumComments, forumLikes, forumReports, forumSanctions, forumTopics, players } from "../db/schema.js";
import { SYSTEM_ACTOR, recordForumAction } from "./forum-actions.js";
import { transitionComment } from "./forum-comment-state.js";
import { ForumLimit } from "./forum-limit.js";
import type { AppealBody, CommentBody, ReportBody } from "./forum-schemas.js";
import { isActive, sanctionView, standingOf } from "./forum-standing.js";
import type { Standing } from "./forum-standing.js";
import { FORUM_TEXT_MAX, checkForumText, forumText } from "./forum-text.js";

/** What the member routes know about the caller, all from the verified token (never from the client). */
export type ForumCaller = { principal: string; emailVerified: boolean; email: string | undefined };

type BlockedBy = "closed" | "demo" | "email_not_verified" | "callsign_required" | "suspended" | "banned";
const AUTHOR_DELETE_REASON = "comment deleted by its author";
const RECENT_MS = 10 * 60_000;
const NEWEST = 200;

const conflict = (reason: string, message: string) => new ApiError(409, "forum_state_conflict", `${message} Nothing was changed.`, {}, { extra: { reason } });
const notFound = () => new ApiError(404, "not_found", "Not found.");
const code = (error: unknown): { code?: string; constraint?: string } => (rootCause(error) as { code?: string; constraint?: string } | null) ?? {};
/** The player was erased mid-flight (a foreign key to players failed): 403 account_required; any other foreign key means the target is gone: 404. */
const fkError = (error: unknown): ApiError | undefined => {
  const c = code(error);
  if (c.code !== "23503") return undefined;
  return c.constraint?.includes("players") ? new ApiError(403, "account_required", "This account no longer exists. Nothing was changed.") : notFound();
};

type CommentView = { id: number; state: "visible" | "pending"; body: string; callsign: string; publishedAt: string | null; likeCount: number };
const commentView = (c: { id: number; state: string; body: string; visibleAt: Date | null }, callsign: string, likeCount: number): CommentView => ({
  id: c.id,
  state: c.state === "pending" ? "pending" : "visible",
  body: c.body,
  callsign,
  publishedAt: c.visibleAt?.toISOString() ?? null,
  likeCount,
});
const appealView = (a: typeof forumAppeals.$inferSelect) => ({
  id: a.id,
  target: a.sanctionId !== null ? ("sanction" as const) : ("removal" as const),
  targetId: (a.sanctionId ?? a.commentId) as number,
  status: a.status,
  createdAt: a.createdAt.toISOString(),
  decidedAt: a.decidedAt?.toISOString() ?? null,
  decisionReason: a.decisionReason,
});

/** Member forum writes and the member's own reads (docs/plans/community-forum.md sections 3.4, 3.5, 3.7, B-2, B-8). */
@Injectable()
export class ForumMemberService {
  constructor(
    private readonly database: DatabaseService,
    private readonly limit: ForumLimit,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, "forum" | "demoPrincipal">,
  ) {}

  // ---- gate -------------------------------------------------------------------------------------------------------------------------

  /** U-3: an active `admin` row with a verified email (never the demo account) is not stopped by the closed switch. */
  private async isAdmin(caller: ForumCaller): Promise<boolean> {
    if (isDemoPrincipal(this.config, caller.principal) || !caller.emailVerified || !caller.email) return false;
    const [row] = await this.database.db
      .select({ role: accountRoles.role })
      .from(accountRoles)
      .where(and(eq(accountRoles.principal, caller.principal), eq(accountRoles.role, "admin"), eq(accountRoles.state, "active")))
      .limit(1);
    return row !== undefined;
  }

  private async activeStanding(db: Database | Tx, principal: string): Promise<Standing> {
    const now = await databaseNow(db);
    const rows = await db
      .select({ id: forumSanctions.id, kind: forumSanctions.kind, reason: forumSanctions.reason, startsAt: forumSanctions.startsAt, endsAt: forumSanctions.endsAt, liftedAt: forumSanctions.liftedAt })
      .from(forumSanctions)
      .where(and(eq(forumSanctions.memberId, principal), isNull(forumSanctions.liftedAt)));
    return standingOf(rows, now);
  }

  /** The first thing that stops this caller, in the documented gate order, plus the facts the reads reuse. */
  private async access(caller: ForumCaller) {
    const closed = !this.config.forum.participationOpen && !(await this.isAdmin(caller));
    const [player] = await this.database.db.select({ callsign: players.callsign }).from(players).where(eq(players.id, caller.principal));
    const callsign = player?.callsign ?? null;
    const standing = await this.activeStanding(this.database.db, caller.principal);
    const blockedBy: BlockedBy | null = closed
      ? "closed"
      : isDemoPrincipal(this.config, caller.principal)
        ? "demo"
        : !caller.emailVerified
          ? "email_not_verified"
          : callsign === null
            ? "callsign_required"
            : standing.state === "banned"
              ? "banned"
              : standing.state === "suspended"
                ? "suspended"
                : null;
    return { blockedBy, callsign, standing };
  }

  private sanctionRefusal(standing: Exclude<Standing, { state: "ok" }>): ApiError {
    const banned = standing.state === "banned";
    return new ApiError(403, banned ? "forum_banned" : "forum_suspended", banned ? "You are banned from the forum." : "You are suspended from the forum.", {}, { extra: { sanction: sanctionView(standing.sanction) } });
  }

  private refusal(a: Awaited<ReturnType<ForumMemberService["access"]>>): ApiError | undefined {
    switch (a.blockedBy) {
      case null:
        return undefined;
      case "closed":
        return new ApiError(403, "forum_closed", "The forum is not open for posting yet.");
      case "demo":
        return new ApiError(403, "forbidden", "The shared demo account cannot use the forum. Nothing was changed.");
      case "email_not_verified":
        return new ApiError(403, "email_not_verified", "Verify your email address first, then refresh your sign-in.");
      case "callsign_required":
        return new ApiError(403, "callsign_required", "Claim a Callsign first.");
      default:
        return this.sanctionRefusal(a.standing as Exclude<Standing, { state: "ok" }>);
    }
  }

  /** The write gate (comment, like, report). Returns the caller's Callsign. */
  private async gate(caller: ForumCaller): Promise<string> {
    const a = await this.access(caller);
    const refused = this.refusal(a);
    if (refused) throw refused;
    return a.callsign as string;
  }

  private async trusted(db: Database | Tx, principal: string): Promise<boolean> {
    const [row] = await db.select({ id: forumComments.id }).from(forumComments).where(and(eq(forumComments.authorId, principal), isNotNull(forumComments.approvedAt))).limit(1);
    return row !== undefined;
  }

  private async likeCounts(ids: readonly number[]): Promise<Map<number, number>> {
    if (ids.length === 0) return new Map();
    const rows = await this.database.db
      .select({ id: forumLikes.commentId, n: sql<number>`count(*)::int` })
      .from(forumLikes)
      .where(inArray(forumLikes.commentId, [...ids]))
      .groupBy(forumLikes.commentId);
    return new Map(rows.map((r) => [r.id, r.n]));
  }

  // ---- reads ------------------------------------------------------------------------------------------------------------------------

  async standing(caller: ForumCaller) {
    const a = await this.access(caller);
    const db = this.database.db;
    const sanction = a.standing.state === "ok" ? undefined : a.standing.sanction;
    const [trusted, pendingRow, removedRows, appealRows] = await Promise.all([
      this.trusted(db, caller.principal),
      db.select().from(forumComments).where(and(eq(forumComments.authorId, caller.principal), eq(forumComments.state, "pending"))).limit(1),
      db
        .select({ id: forumComments.id, topicId: forumComments.topicId, topicSlug: forumTopics.slug, categorySlug: forumCategories.slug, removedAt: forumComments.removedAt, reason: forumComments.removalReason })
        .from(forumComments)
        .innerJoin(forumTopics, eq(forumTopics.id, forumComments.topicId))
        .innerJoin(forumCategories, eq(forumCategories.id, forumTopics.categoryId))
        .where(and(eq(forumComments.authorId, caller.principal), eq(forumComments.state, "removed")))
        .orderBy(desc(forumComments.removedAt), desc(forumComments.id))
        .limit(20),
      db.select().from(forumAppeals).where(eq(forumAppeals.memberId, caller.principal)).orderBy(desc(forumAppeals.id)).limit(20),
    ]);
    // Appeals of this member's removed comments or active sanction may be older than the newest 20: look them up by target.
    const wanted = [...(removedRows.length > 0 ? [inArray(forumAppeals.commentId, removedRows.map((r) => r.id))] : []), ...(sanction ? [eq(forumAppeals.sanctionId, sanction.id)] : [])];
    const targets = wanted.length === 0 ? [] : await db.select().from(forumAppeals).where(and(eq(forumAppeals.memberId, caller.principal), or(...wanted)));
    const byComment = new Map(targets.filter((t) => t.commentId !== null).map((t) => [t.commentId as number, appealView(t)]));
    const sanctionAppeal = targets.find((t) => sanction && t.sanctionId === sanction.id);
    const pending = pendingRow[0];
    return {
      participationOpen: this.config.forum.participationOpen,
      emailVerified: caller.emailVerified,
      callsign: a.callsign,
      canParticipate: a.blockedBy === null,
      blockedBy: a.blockedBy,
      commentsNeedApproval: !trusted,
      sanction: sanction ? { ...sanctionView(sanction), appeal: sanctionAppeal ? appealView(sanctionAppeal) : null } : null,
      pendingComment: pending ? commentView(pending, a.callsign ?? "", 0) : null,
      removedComments: removedRows.map((r) => ({
        id: r.id,
        topicId: r.topicId,
        topicSlug: r.topicSlug,
        categorySlug: r.categorySlug,
        removedAt: (r.removedAt as Date).toISOString(),
        reason: r.reason as string,
        appeal: byComment.get(r.id) ?? null,
      })),
      appeals: appealRows.map(appealView),
    };
  }

  async viewer(caller: ForumCaller, topicId: number, commentIds: number[] | undefined) {
    const db = this.database.db;
    const [topic] = await db.select({ id: forumTopics.id }).from(forumTopics).where(and(eq(forumTopics.id, topicId), eq(forumTopics.status, "published")));
    if (!topic) throw notFound();
    const a = await this.access(caller);
    const me = caller.principal;
    const callsign = a.callsign ?? "";
    const now = await databaseNow(db);
    const [trusted, pendingRow, recentRows] = await Promise.all([
      this.trusted(db, me),
      db.select().from(forumComments).where(and(eq(forumComments.authorId, me), eq(forumComments.state, "pending"), eq(forumComments.topicId, topicId))).limit(1),
      db
        .select()
        .from(forumComments)
        .where(and(eq(forumComments.authorId, me), eq(forumComments.state, "visible"), eq(forumComments.topicId, topicId), gt(forumComments.visibleAt, new Date(now.getTime() - RECENT_MS))))
        .orderBy(forumComments.visibleSeq),
    ]);
    let ids = commentIds;
    let truncated = false;
    if (!ids) {
      const newest = await db
        .select({ id: forumComments.id })
        .from(forumComments)
        .where(and(eq(forumComments.topicId, topicId), eq(forumComments.state, "visible")))
        .orderBy(desc(forumComments.visibleSeq))
        .limit(NEWEST + 1);
      truncated = newest.length > NEWEST;
      ids = newest.slice(0, NEWEST).map((r) => r.id);
    }
    const [mine, liked, counts] = await Promise.all([
      ids.length === 0
        ? []
        : db.select({ id: forumComments.id }).from(forumComments).where(and(inArray(forumComments.id, ids), eq(forumComments.topicId, topicId), eq(forumComments.authorId, me), eq(forumComments.state, "visible"))),
      ids.length === 0
        ? []
        : db
            .select({ id: forumLikes.commentId })
            .from(forumLikes)
            .innerJoin(forumComments, eq(forumComments.id, forumLikes.commentId))
            .where(and(inArray(forumLikes.commentId, ids), eq(forumLikes.memberId, me), eq(forumComments.topicId, topicId), eq(forumComments.state, "visible"))),
      this.likeCounts(recentRows.map((r) => r.id)),
    ]);
    const pending = pendingRow[0];
    return {
      topicId,
      participationOpen: this.config.forum.participationOpen,
      canParticipate: a.blockedBy === null,
      blockedBy: a.blockedBy,
      commentsNeedApproval: !trusted,
      pending: pending ? commentView(pending, callsign, 0) : null,
      recent: recentRows.map((r) => commentView(r, callsign, counts.get(r.id) ?? 0)),
      mine: mine.map((r) => r.id).sort((x, y) => x - y),
      liked: liked.map((r) => r.id).sort((x, y) => x - y),
      truncated,
    };
  }

  // ---- comments ---------------------------------------------------------------------------------------------------------------------

  /** Section 3.5: gate, shape/text, topic, rate limit (before the transaction), then one transaction. */
  async post(caller: ForumCaller, topicId: number, input: CommentBody) {
    const callsign = await this.gate(caller);
    const text = forumText(input.body, FORUM_TEXT_MAX.comment);
    const [topic] = await this.database.db.select({ id: forumTopics.id }).from(forumTopics).where(and(eq(forumTopics.id, topicId), eq(forumTopics.status, "published")));
    if (!topic) throw notFound();
    await this.limit.countComment(caller.principal);
    let outcome: ApiError | CommentView;
    try {
      outcome = await this.database.withTransaction(async (tx): Promise<ApiError | CommentView> => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtext('forum_sanction:' || ${caller.principal}::text))`);
        const standing = await this.activeStanding(tx, caller.principal);
        if (standing.state !== "ok") return this.sanctionRefusal(standing);
        // NO KEY UPDATE, not SHARE: the topic's last_activity_at is bumped below, and two SHARE holders upgrading would deadlock. An admin lock
        // (an UPDATE of the topic) still conflicts, so no comment lands after a lock commits.
        const [locked] = await tx.select({ status: forumTopics.status, lockedAt: forumTopics.lockedAt }).from(forumTopics).where(eq(forumTopics.id, topicId)).for("no key update");
        if (!locked || locked.status !== "published") return notFound();
        if (locked.lockedAt !== null) return new ApiError(409, "topic_locked", "This topic is locked. Nothing was changed.");
        const visible = await this.trusted(tx, caller.principal);
        const [row] = await tx
          .insert(forumComments)
          .values({
            topicId,
            authorId: caller.principal,
            body: text,
            state: visible ? "visible" : "pending",
            createdAt: databaseClock(),
            ...(visible ? { visibleAt: databaseClock(), visibleSeq: sql`nextval('forum_visible_seq')` } : {}),
          })
          .returning();
        if (!row) throw new Error("forum_comments insert returned no row");
        if (visible) await tx.update(forumTopics).set({ lastActivityAt: databaseClock() }).where(eq(forumTopics.id, topicId));
        return commentView(row, callsign, 0);
      });
    } catch (error) {
      if (code(error).code === "23505" && code(error).constraint === "forum_comments_one_pending") {
        throw new ApiError(409, "comment_pending", "You already have a comment waiting for approval. Nothing was changed.");
      }
      throw fkError(error) ?? error;
    }
    if (outcome instanceof ApiError) throw outcome;
    return { comment: outcome };
  }

  /** The author deletes a pending or visible comment; the comment's open reports are dismissed by the system (G5). Idempotent. */
  async deleteOwn(principal: string, commentId: number): Promise<void> {
    const [own] = await this.database.db.select({ authorId: forumComments.authorId }).from(forumComments).where(eq(forumComments.id, commentId));
    if (!own || own.authorId !== principal) throw notFound();
    const outcome = await this.database.withTransaction(async (tx) => {
      const result = await transitionComment(tx, commentId, ["pending", "visible"], async (row) => {
        await tx.update(forumComments).set({ state: "deleted", body: "", deletedAt: databaseClock() }).where(eq(forumComments.id, row.id));
        const dismissed = await tx
          .update(forumReports)
          .set({ status: "dismissed", decidedBy: SYSTEM_ACTOR, decidedAt: databaseClock(), decisionReason: AUTHOR_DELETE_REASON })
          .where(and(eq(forumReports.commentId, row.id), eq(forumReports.status, "open")))
          .returning({ id: forumReports.id });
        if (dismissed.length > 0) {
          await recordForumAction(tx, {
            actor: SYSTEM_ACTOR,
            kind: "report_dismiss",
            reason: AUTHOR_DELETE_REASON,
            memberId: row.authorId,
            commentId: row.id,
            topicId: row.topicId,
            detail: { count: dismissed.length, reportIds: dismissed.map((d) => d.id) },
          });
        }
        return { to: "deleted" as const, value: undefined };
      });
      return result;
    });
    if (outcome.kind === "missing") throw notFound();
    if (outcome.kind === "conflict" && outcome.state === "removed") {
      throw conflict("removed_cannot_delete", "A comment an admin removed cannot be deleted by its author.");
    }
    // "deleted" already: the 204 no-op.
  }

  // ---- likes ------------------------------------------------------------------------------------------------------------------------

  private async likeState(commentId: number, principal: string): Promise<{ liked: boolean; likeCount: number }> {
    const [row] = await this.database.db
      .select({
        state: forumComments.state,
        likeCount: sql<number>`(SELECT count(*)::int FROM forum_likes WHERE comment_id = ${forumComments.id})`,
        liked: sql<boolean>`EXISTS (SELECT 1 FROM forum_likes WHERE comment_id = ${forumComments.id} AND member_id = ${principal})`,
      })
      .from(forumComments)
      .innerJoin(forumTopics, eq(forumTopics.id, forumComments.topicId))
      .where(and(eq(forumComments.id, commentId), eq(forumTopics.status, "published")));
    if (!row || row.state !== "visible") throw notFound();
    return { liked: row.liked, likeCount: row.likeCount };
  }

  async like(caller: ForumCaller, commentId: number) {
    await this.gate(caller);
    await this.limit.countLike(caller.principal);
    try {
      // G2: one statement; a comment that is not visible (or in a hidden topic) inserts nothing and the read below answers 404.
      await this.database.db.execute(
        sql`INSERT INTO forum_likes (comment_id, member_id, created_at) SELECT c.id, ${caller.principal}::text, ${databaseClock()} FROM forum_comments c JOIN forum_topics t ON t.id = c.topic_id WHERE c.id = ${commentId} AND c.state = 'visible' AND t.status = 'published' ON CONFLICT DO NOTHING`,
      );
    } catch (error) {
      throw fkError(error) ?? error;
    }
    return this.likeState(commentId, caller.principal);
  }

  async unlike(caller: ForumCaller, commentId: number) {
    await this.gate(caller);
    await this.limit.countLike(caller.principal);
    await this.likeState(commentId, caller.principal); // 404 when not visible
    await this.database.db.delete(forumLikes).where(and(eq(forumLikes.commentId, commentId), eq(forumLikes.memberId, caller.principal)));
    return this.likeState(commentId, caller.principal);
  }

  // ---- reports and appeals ----------------------------------------------------------------------------------------------------------

  /** `created` is true for the first report (201), false for a repeat (200). */
  async report(caller: ForumCaller, commentId: number, input: ReportBody) {
    await this.gate(caller);
    let note: string | null = null;
    if (input.note !== undefined) {
      const checked = checkForumText(input.note, FORUM_TEXT_MAX.reportNote);
      if (checked.ok) note = checked.text;
      else if (checked.rule !== "empty") forumText(input.note, FORUM_TEXT_MAX.reportNote); // throws 422
    }
    await this.limit.countReport(caller.principal);
    const receipt = (r: typeof forumReports.$inferSelect) => ({ id: r.id, commentId: r.commentId, reason: r.reason, note: r.note, createdAt: r.createdAt.toISOString() });
    // One transaction, FOR SHARE on the comment: an author delete (FOR UPDATE) cannot land between the check and the insert.
    const outcome = await this.database
      .withTransaction(async (tx): Promise<ApiError | { created: boolean; report: ReturnType<typeof receipt> }> => {
        const [target] = await tx
          .select({ state: forumComments.state, authorId: forumComments.authorId, topicStatus: forumTopics.status })
          .from(forumComments)
          .innerJoin(forumTopics, eq(forumTopics.id, forumComments.topicId))
          .where(eq(forumComments.id, commentId))
          .for("share", { of: forumComments });
        if (!target || target.state !== "visible" || target.topicStatus !== "published") return notFound();
        if (target.authorId === caller.principal) return conflict("own_comment", "You cannot report your own comment.");
        const inserted = await tx
          .insert(forumReports)
          .values({ commentId, reporterId: caller.principal, reason: input.reason, note, createdAt: databaseClock() })
          .onConflictDoNothing()
          .returning();
        if (inserted[0]) return { created: true, report: receipt(inserted[0]) };
        const [existing] = await tx.select().from(forumReports).where(and(eq(forumReports.commentId, commentId), eq(forumReports.reporterId, caller.principal)));
        if (!existing) return notFound();
        return { created: false, report: receipt(existing) };
      })
      .catch((error: unknown) => {
        throw fkError(error) ?? error;
      });
    if (outcome instanceof ApiError) throw outcome;
    return outcome;
  }

  async appeal(principal: string, input: AppealBody) {
    const text = forumText(input.body, FORUM_TEXT_MAX.appeal);
    const bySanction = "sanctionId" in input;
    const outcome = await this.database
      .withTransaction(async (tx): Promise<ApiError | typeof forumAppeals.$inferSelect> => {
        const [player] = await tx.select({ id: players.id }).from(players).where(eq(players.id, principal));
        if (!player) return new ApiError(403, "account_required", "This account has no player profile. Nothing was changed.");
        if (bySanction) {
          const [s] = await tx.select().from(forumSanctions).where(eq(forumSanctions.id, input.sanctionId));
          if (!s || s.memberId !== principal) return notFound();
          const [prior] = await tx.select({ id: forumAppeals.id }).from(forumAppeals).where(eq(forumAppeals.sanctionId, s.id));
          if (prior) return conflict("already_appealed", "This sanction was already appealed.");
          if (!isActive(s, await databaseNow(tx))) return conflict("not_active", "This sanction is no longer active.");
        } else {
          // FOR SHARE: a restore (FOR UPDATE) cannot slip in between this check and the insert.
          const [c] = await tx.select({ authorId: forumComments.authorId, state: forumComments.state }).from(forumComments).where(eq(forumComments.id, input.commentId)).for("share");
          if (!c || c.authorId !== principal) return notFound();
          const [prior] = await tx.select({ id: forumAppeals.id }).from(forumAppeals).where(eq(forumAppeals.commentId, input.commentId));
          if (prior) return conflict("already_appealed", "This removal was already appealed.");
          if (c.state !== "removed") return conflict("not_appealable", "Only a comment an admin removed can be appealed.");
        }
        const [row] = await tx
          .insert(forumAppeals)
          .values({ memberId: principal, body: text, createdAt: databaseClock(), ...(bySanction ? { sanctionId: input.sanctionId } : { commentId: input.commentId }) })
          .returning();
        if (!row) throw new Error("forum_appeals insert returned no row");
        return row;
      })
      .catch((error: unknown) => {
        if (code(error).code === "23505") throw conflict("already_appealed", "This was already appealed.");
        throw error;
      });
    if (outcome instanceof ApiError) throw outcome;
    return appealView(outcome);
  }
}
