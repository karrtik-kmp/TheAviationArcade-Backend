import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../src/db/schema.js";
import { transitionComment } from "../src/forum/forum-comment-state.js";
import { ForumErasure } from "../src/forum/forum-erasure.js";
import { recordForumAction } from "../src/forum/forum-actions.js";
import type { Database } from "../src/database/database.module.js";

// Migration 0047 (docs/plans/community-forum.md, S1): over a database seeded at 0046, in a throwaway `_test` database that is dropped afterwards.
// The forum tables with their CHECKs, unique indexes, cascades, the seeded categories, the append-only action log and the audit CHECK.

const DB = "airplane_games_mig0047_test";
let admin: pg.Client;
let dir: string;
let pool: pg.Pool;
let db: Database;

beforeAll(async () => {
  const base = new URL(process.env.DATABASE_URL ?? "");
  const target = new URL(base.toString());
  target.pathname = `/${DB}`;
  admin = new pg.Client({ connectionString: new URL("/postgres", base).toString() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${DB}"`);
  dir = mkdtempSync(join(tmpdir(), "mig0047-"));
  cpSync("drizzle", dir, { recursive: true });
  pool = new pg.Pool({ connectionString: target.toString() });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.tag.slice(0, 4) <= "0046") }));
  await migrate(drizzle({ client: pool }), { migrationsFolder: dir });
  // A player and an audit row that exist before 0047 must survive it.
  await pool.query(`INSERT INTO players (id, created_at, updated_at) VALUES ('firebase:demo-airplane-games:before', now(), now())`);
  await pool.query(`INSERT INTO admin_audit (actor, action, target, detail, created_at) VALUES ('a', 'pass_grant', 't', '{}', now())`);
  writeFileSync(journalPath, JSON.stringify(journal));
  await migrate(drizzle({ client: pool }), { migrationsFolder: dir });
  db = drizzle({ client: pool, schema }) as unknown as Database;
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await admin.end();
  rmSync(dir, { recursive: true, force: true });
});

/** The violated constraint's name, `null` when accepted, else the raw message. */
async function attempt(text: string, params: unknown[] = []): Promise<string | null> {
  try {
    await pool.query(text, params);
    return null;
  } catch (e) {
    return (e as { constraint?: string }).constraint ?? String(e);
  }
}

const P = (name: string) => `firebase:demo-airplane-games:${name}`;
let seq = 0;
async function player(name: string): Promise<string> {
  await pool.query("INSERT INTO players (id, created_at, updated_at) VALUES ($1, now(), now()) ON CONFLICT DO NOTHING", [P(name)]);
  return P(name);
}
async function topic(): Promise<number> {
  seq += 1;
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO forum_topics (category_id, slug, title, body, created_by) VALUES ((SELECT id FROM forum_categories WHERE slug = 'announcements'), $1, 'A topic', 'Body', 'admin') RETURNING id`,
    [`topic-${seq}`],
  );
  return rows[0]!.id;
}
async function comment(topicId: number, author: string, state: "pending" | "visible" | "removed" | "deleted" = "visible"): Promise<number> {
  const visible = state === "visible" || state === "removed";
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO forum_comments (topic_id, author_id, body, state, visible_at, visible_seq, removed_by, removed_at, removal_reason, deleted_at)
     VALUES ($1, $2, $3, $4, ${visible ? "now()" : "NULL"}, ${visible ? "nextval('forum_visible_seq')" : "NULL"},
             ${state === "removed" ? "'admin', now(), 'Off topic.'" : "NULL, NULL, NULL"}, ${state === "deleted" ? "now()" : "NULL"}) RETURNING id`,
    [topicId, author, state === "deleted" ? "" : "Hello", state],
  );
  return rows[0]!.id;
}
const count = async (sql: string, params: unknown[] = []) => Number((await pool.query<{ n: string }>(sql, params)).rows[0]!.n);

describe("migration 0047", () => {
  it("seeds exactly the four client categories, in order, with no descriptions", async () => {
    const { rows } = await pool.query<{ slug: string; name: string; position: number }>("SELECT slug, name, position FROM forum_categories ORDER BY position");
    expect(rows).toEqual([
      { slug: "aircraft-identification", name: "Aircraft Identification", position: 1 },
      { slug: "aviation-photography", name: "Aviation Photography", position: 2 },
      { slug: "game-feedback-help", name: "Game Feedback & Help", position: 3 },
      { slug: "announcements", name: "Announcements", position: 4 },
    ]);
  });

  it("keeps the rows that existed at 0046, and admin_audit takes forum_action but still refuses an unknown action", async () => {
    expect(await count("SELECT count(*) AS n FROM players WHERE id = $1", [P("before")])).toBe(1);
    expect(await count("SELECT count(*) AS n FROM admin_audit WHERE action = 'pass_grant'")).toBe(1);
    expect(await attempt(`INSERT INTO admin_audit (actor, action, target, detail, created_at) VALUES ('a', 'forum_action', 't', '{}', now())`)).toBeNull();
    expect(await attempt(`INSERT INTO admin_audit (actor, action, target, detail, created_at) VALUES ('a', 'forum_nonsense', 't', '{}', now())`)).toBe("admin_audit_action_check");
  });

  it("topics: slug, title and body limits; locked_at and locked_by go together; slug unique per category", async () => {
    const ins = (slug: string, title: string, body: string, lockedAt: string | null = null, lockedBy: string | null = null) =>
      attempt(
        `INSERT INTO forum_topics (category_id, slug, title, body, created_by, locked_at, locked_by) VALUES ((SELECT id FROM forum_categories WHERE slug = 'announcements'), $1, $2, $3, 'admin', $4, $5)`,
        [slug, title, body, lockedAt, lockedBy],
      );
    expect(await ins("valid-slug", "Title", "Body")).toBeNull();
    expect(await ins("valid-slug", "Title", "Body")).toBe("forum_topics_category_slug");
    expect(await ins("Bad_Slug", "Title", "Body")).toBe("forum_topics_slug_check");
    expect(await ins("ab", "Title", "Body")).toBe("forum_topics_slug_check");
    expect(await ins("short-title", "ab", "Body")).toBe("forum_topics_title_check");
    expect(await ins("long-title", "t".repeat(121), "Body")).toBe("forum_topics_title_check");
    expect(await ins("empty-body", "Title", "")).toBe("forum_topics_body_check");
    expect(await ins("big-body", "Title", "b".repeat(20_001))).toBe("forum_topics_body_check");
    expect(await ins("lock-half", "Title", "Body", new Date().toISOString(), null)).toBe("forum_topics_locked_check");
    expect(await ins("lock-full", "Title", "Body", new Date().toISOString(), "admin")).toBeNull();
  });

  it("comments: state, body and the per-state columns are enforced; one pending comment per member", async () => {
    const t = await topic();
    const a = await player("c-author");
    expect(await attempt(`INSERT INTO forum_comments (topic_id, author_id, body, state) VALUES ($1, $2, 'x', 'bogus')`, [t, a])).toBe("forum_comments_state_check");
    expect(await attempt(`INSERT INTO forum_comments (topic_id, author_id, body, state) VALUES ($1, $2, $3, 'pending')`, [t, a, "x".repeat(2001)])).toBe("forum_comments_body_check");
    // visible needs visible_at; visible_at and visible_seq go together
    expect(await attempt(`INSERT INTO forum_comments (topic_id, author_id, body, state) VALUES ($1, $2, 'x', 'visible')`, [t, a])).toBe("forum_comments_visible_check");
    expect(await attempt(`INSERT INTO forum_comments (topic_id, author_id, body, state, visible_at) VALUES ($1, $2, 'x', 'visible', now())`, [t, a])).toBe("forum_comments_visible_seq_check");
    // a deleted comment has an empty body and deleted_at; others do not
    expect(await attempt(`INSERT INTO forum_comments (topic_id, author_id, body, state, deleted_at) VALUES ($1, $2, 'x', 'deleted', now())`, [t, a])).toBe("forum_comments_deleted_body_check");
    expect(await attempt(`INSERT INTO forum_comments (topic_id, author_id, body, state) VALUES ($1, $2, '', 'deleted')`, [t, a])).toBe("forum_comments_deleted_at_check");
    // removed needs by, at and reason together; a non-removed comment has none
    expect(await attempt(`INSERT INTO forum_comments (topic_id, author_id, body, state) VALUES ($1, $2, 'x', 'removed')`, [t, a])).toBe("forum_comments_removed_check");
    expect(await attempt(`INSERT INTO forum_comments (topic_id, author_id, body, state, removed_by, removed_at, removal_reason) VALUES ($1, $2, 'x', 'pending', 'admin', now(), 'r')`, [t, a])).toBe("forum_comments_removed_check");
    expect(await attempt(`INSERT INTO forum_comments (topic_id, author_id, body, state, approved_by) VALUES ($1, $2, 'x', 'pending', 'admin')`, [t, a])).toBe("forum_comments_approved_check");
    // a 2,000-code-point body is fine (counted in characters, not bytes)
    const long = String.fromCodePoint(0x1f600).repeat(2000);
    expect(await attempt(`INSERT INTO forum_comments (topic_id, author_id, body, state) VALUES ($1, $2, $3, 'pending')`, [t, a, long])).toBeNull();
    expect(await attempt(`INSERT INTO forum_comments (topic_id, author_id, body, state) VALUES ($1, $2, 'second', 'pending')`, [t, a])).toBe("forum_comments_one_pending");
    // another member, or a visible comment of the same member, is fine
    expect(await attempt(`INSERT INTO forum_comments (topic_id, author_id, body, state) VALUES ($1, $2, 'x', 'pending')`, [t, await player("c-other")])).toBeNull();
    await comment(t, a, "visible");
  });

  it("likes: one per member and comment; reports: one per member and comment, bad reason refused, decided columns go together", async () => {
    const t = await topic();
    const author = await player("l-author");
    const reporter = await player("l-reporter");
    const c = await comment(t, author);
    expect(await attempt("INSERT INTO forum_likes (comment_id, member_id) VALUES ($1, $2)", [c, reporter])).toBeNull();
    expect(await attempt("INSERT INTO forum_likes (comment_id, member_id) VALUES ($1, $2)", [c, reporter])).toBe("forum_likes_pk");
    expect(await attempt("INSERT INTO forum_reports (comment_id, reporter_id, reason) VALUES ($1, $2, 'spam')", [c, reporter])).toBeNull();
    expect(await attempt("INSERT INTO forum_reports (comment_id, reporter_id, reason) VALUES ($1, $2, 'abuse')", [c, reporter])).toBe("forum_reports_comment_reporter");
    expect(await attempt("INSERT INTO forum_reports (comment_id, reporter_id, reason) VALUES ($1, $2, 'rude')", [c, author])).toBe("forum_reports_reason_check");
    expect(await attempt("INSERT INTO forum_reports (comment_id, reporter_id, reason, note) VALUES ($1, $2, 'other', $3)", [c, author, "n".repeat(501)])).toBe("forum_reports_note_check");
    expect(await attempt("INSERT INTO forum_reports (comment_id, reporter_id, reason, status) VALUES ($1, $2, 'other', 'dismissed')", [c, author])).toBe("forum_reports_decided_check");
    expect(
      await attempt("INSERT INTO forum_reports (comment_id, reporter_id, reason, status, decided_by, decided_at, decision_reason) VALUES ($1, $2, 'other', 'dismissed', 'admin', now(), 'Fine.')", [c, author]),
    ).toBeNull();
  });

  it("sanctions: a ban has no end, a suspension needs a later end, a lift needs all three, one unlifted ban per member; no foreign key", async () => {
    const m = P("never-a-player");
    const ins = (kind: string, endsAt: string | null, extra = "") =>
      attempt(`INSERT INTO forum_sanctions (member_id, kind, reason, starts_at, ends_at, issued_by${extra ? ", lifted_at, lifted_by, lift_reason" : ""}) VALUES ($1, $2, 'Reason.', '2026-12-01T00:00:00Z', $3, 'admin'${extra})`, [m, kind, endsAt]);
    expect(await ins("suspension", "2026-12-20T00:00:00Z")).toBeNull();
    expect(await ins("suspension", null)).toBe("forum_sanctions_ends_check");
    expect(await ins("suspension", "2026-11-30T00:00:00Z")).toBe("forum_sanctions_ends_check");
    expect(await ins("ban", "2026-12-20T00:00:00Z")).toBe("forum_sanctions_ends_check");
    expect(await ins("exile", "2026-12-20T00:00:00Z")).toBe("forum_sanctions_kind_check");
    expect(await ins("ban", null)).toBeNull();
    expect(await ins("ban", null)).toBe("forum_sanctions_one_ban");
    expect(await ins("ban", null, ", now(), 'admin', 'Lifted.'")).toBeNull(); // a lifted ban does not count
    expect(await ins("ban", null, ", now(), 'admin', NULL")).toBe("forum_sanctions_lifted_check");
  });

  it("appeals: exactly one target, one appeal per target, a blank body only once erased; a sanction appeal has no player foreign key", async () => {
    const author = await player("a-author");
    const t = await topic();
    const c = await comment(t, author, "removed");
    const { rows } = await pool.query<{ id: number }>(`INSERT INTO forum_sanctions (member_id, kind, reason, issued_by) VALUES ($1, 'ban', 'Reason.', 'admin') RETURNING id`, [P("a-banned")]);
    const s = rows[0]!.id;
    expect(await attempt("INSERT INTO forum_appeals (member_id, body) VALUES ($1, 'x')", [author])).toBe("forum_appeals_target_check");
    expect(await attempt("INSERT INTO forum_appeals (member_id, body, sanction_id, comment_id) VALUES ($1, 'x', $2, $3)", [author, s, c])).toBe("forum_appeals_target_check");
    expect(await attempt("INSERT INTO forum_appeals (member_id, body, comment_id) VALUES ($1, '', $2)", [author, c])).toBe("forum_appeals_body_check");
    expect(await attempt("INSERT INTO forum_appeals (member_id, body, comment_id) VALUES ($1, $2, $3)", [author, "b".repeat(1001), c])).toBe("forum_appeals_body_check");
    expect(await attempt("INSERT INTO forum_appeals (member_id, body, comment_id) VALUES ($1, 'x', $2)", [author, c])).toBeNull();
    expect(await attempt("INSERT INTO forum_appeals (member_id, body, comment_id) VALUES ($1, 'y', $2)", [author, c])).toBe("forum_appeals_comment");
    expect(await attempt("INSERT INTO forum_appeals (member_id, body, sanction_id) VALUES ($1, 'x', $2)", [P("a-banned"), s])).toBeNull();
    expect(await attempt("INSERT INTO forum_appeals (member_id, body, sanction_id) VALUES ($1, 'y', $2)", [P("a-banned"), s])).toBe("forum_appeals_sanction");
  });

  it("the action log: reasons required, only allowed detail keys, and UPDATE, DELETE and TRUNCATE are refused", async () => {
    const ins = (kind: string, reason: string | null, detail: object = {}) => attempt(`INSERT INTO forum_moderation_actions (actor, kind, reason, detail) VALUES ('admin', $1, $2, $3)`, [kind, reason, JSON.stringify(detail)]);
    expect(await ins("topic_create", null, { topicId: 1 })).toBeNull();
    expect(await ins("comment_approve", null, { commentId: 1 })).toBeNull();
    expect(await ins("comment_remove", null)).toBe("forum_moderation_actions_reason_check");
    expect(await ins("comment_remove", "   ")).toBe("forum_moderation_actions_reason_check");
    expect(await ins("sanction_ban", "Abuse.", { sanctionId: 1, reasonLength: 6 })).toBeNull();
    expect(await ins("comment_remove", "Abuse.", { body: "the comment text" })).toBe("forum_moderation_actions_detail_check");
    expect(await ins("nonsense", "Abuse.")).toBe("forum_moderation_actions_kind_check");
    expect(await ins("comment_remove", "r".repeat(501))).toBe("forum_moderation_actions_reason_length_check");
    expect(await attempt("UPDATE forum_moderation_actions SET reason = 'edited'")).toMatch(/append-only/);
    expect(await attempt("DELETE FROM forum_moderation_actions")).toMatch(/append-only/);
    expect(await attempt("TRUNCATE forum_moderation_actions")).toMatch(/append-only/);
    // The log holds no foreign keys, so nothing cascades into it.
    const { rows } = await pool.query("SELECT 1 FROM pg_constraint WHERE conrelid = 'forum_moderation_actions'::regclass AND contype = 'f'");
    expect(rows).toEqual([]);
  });

  it("recordForumAction writes the action row and the admin_audit row together (staff), or the action row only (system)", async () => {
    await expect(
      db.transaction(async (tx) => {
        await recordForumAction(tx, { actor: P("staff"), kind: "comment_remove", reason: "Off topic.", memberId: P("m"), commentId: 5, detail: { commentId: 5 } });
        await recordForumAction(tx, { actor: "system:forum", kind: "report_dismiss", reason: "comment deleted by its author", commentId: 5, detail: { commentId: 5, count: 2 } });
        await recordForumAction(tx, { actor: P("staff"), kind: "topic_hide", topicId: 1 });
      }),
    ).rejects.toThrow(/needs a reason/);
    // The last call threw inside the transaction, so nothing of the three committed.
    expect(await count("SELECT count(*) AS n FROM forum_moderation_actions WHERE actor = 'system:forum'")).toBe(0);
    await db.transaction(async (tx) => {
      await recordForumAction(tx, { actor: P("staff"), kind: "comment_remove", reason: "Off topic.", memberId: P("m"), commentId: 5 });
      await recordForumAction(tx, { actor: "system:forum", kind: "report_dismiss", reason: "comment deleted by its author", commentId: 5 });
    });
    expect(await count("SELECT count(*) AS n FROM admin_audit WHERE action = 'forum_action' AND actor = $1 AND detail ->> 'kind' = 'comment_remove' AND detail ->> 'reasonLength' = '10'", [P("staff")])).toBe(1);
    expect(await count("SELECT count(*) AS n FROM admin_audit WHERE actor = 'system:forum'")).toBe(0);
    expect(await count("SELECT count(*) AS n FROM forum_moderation_actions WHERE actor = 'system:forum'")).toBe(1);
  });

  it("transitionComment locks the row and lets exactly one of two parallel moves win", async () => {
    const t = await topic();
    const c = await comment(t, await player("t-author"), "visible");
    const remove = () =>
      db.transaction((tx) =>
        transitionComment(tx, c, ["visible"], async (_row, inner) => {
          await inner.update(schema.forumComments).set({ state: "removed", removedBy: "admin", removedAt: new Date(), removalReason: "Off topic." }).where(eq(schema.forumComments.id, c));
          return { to: "removed", value: null };
        }),
      );
    const outcomes = await Promise.all([remove(), remove()]);
    expect(outcomes.map((o) => o.kind).sort()).toEqual(["conflict", "done"]);
    const conflict = outcomes.find((o) => o.kind === "conflict");
    expect(conflict).toEqual({ kind: "conflict", state: "removed" });
    expect((await db.transaction((tx) => transitionComment(tx, 999_999_999, ["visible"], async () => ({ to: "removed" as const, value: null })))).kind).toBe("missing");
    await expect(
      db.transaction((tx) => transitionComment(tx, c, ["removed"], async () => ({ to: "deleted" as const, value: null }))),
    ).rejects.toThrow(/Illegal forum comment transition/);
  });

  it("erasing a player cascades their comments and likes, blanks the reporter, and keeps sanctions, sanction appeals (blanked by the hook), actions and audit rows", async () => {
    const t = await topic();
    const victim = await player("erase-victim");
    const other = await player("erase-other");
    const own = await comment(t, victim);
    const theirs = await comment(t, other);
    await pool.query("INSERT INTO forum_likes (comment_id, member_id) VALUES ($1, $2), ($3, $2)", [theirs, victim, own]);
    await pool.query("INSERT INTO forum_reports (comment_id, reporter_id, reason) VALUES ($1, $2, 'spam')", [theirs, victim]);
    await pool.query("INSERT INTO forum_reports (comment_id, reporter_id, reason) VALUES ($1, $2, 'spam')", [own, other]);
    const { rows } = await pool.query<{ id: number }>(`INSERT INTO forum_sanctions (member_id, kind, reason, issued_by) VALUES ($1, 'ban', 'Abuse.', 'admin') RETURNING id`, [victim]);
    await pool.query("INSERT INTO forum_appeals (member_id, body, sanction_id) VALUES ($1, 'Please lift it, it was a mistake.', $2)", [victim, rows[0]!.id]);
    const removed = await comment(t, victim, "removed");
    await pool.query("INSERT INTO forum_appeals (member_id, body, comment_id) VALUES ($1, 'Mine was fine.', $2)", [victim, removed]);
    await pool.query(`INSERT INTO forum_moderation_actions (actor, kind, reason, member_id, detail) VALUES ('admin', 'sanction_ban', 'Abuse.', $1, '{}')`, [victim]);

    const erasure = new ForumErasure({ db } as never);
    expect(await erasure.blankAppeals(victim)).toBe(1);
    expect(await erasure.blankAppeals(victim)).toBe(0); // idempotent: the stamp is not touched again
    const { rows: appeal } = await pool.query<{ body: string; erased_at: Date | null }>("SELECT body, erased_at FROM forum_appeals WHERE sanction_id = $1", [rows[0]!.id]);
    expect(appeal[0]!.body).toBe("");
    expect(appeal[0]!.erased_at).not.toBeNull();

    await pool.query("DELETE FROM players WHERE id = $1", [victim]);
    expect(await count("SELECT count(*) AS n FROM forum_comments WHERE author_id = $1", [victim])).toBe(0);
    expect(await count("SELECT count(*) AS n FROM forum_likes WHERE member_id = $1", [victim])).toBe(0);
    expect(await count("SELECT count(*) AS n FROM forum_appeals WHERE comment_id = $1", [removed])).toBe(0); // an appeal of a removal dies with the comment
    expect(await count("SELECT count(*) AS n FROM forum_reports WHERE reporter_id IS NULL AND comment_id = $1", [theirs])).toBe(1);
    expect(await count("SELECT count(*) AS n FROM forum_reports WHERE comment_id = $1", [own])).toBe(0); // reports of their comment go with it
    expect(await count("SELECT count(*) AS n FROM forum_sanctions WHERE member_id = $1", [victim])).toBe(1);
    expect(await count("SELECT count(*) AS n FROM forum_appeals WHERE member_id = $1 AND body = '' AND erased_at IS NOT NULL", [victim])).toBe(1);
    expect(await count("SELECT count(*) AS n FROM forum_moderation_actions WHERE member_id = $1", [victim])).toBe(1);
  });

  it("the identity sequences are far from the JSON safe-integer limit", async () => {
    const { rows } = await pool.query<{ max_value: string }>(`SELECT max_value::text FROM pg_sequences WHERE sequencename = 'forum_comments_id_seq'`);
    // The sequences can reach 2^63; ids are JSON integers, safe below 2^53. A test cannot spend 2^53 ids, so it pins that they start low.
    expect(Number((await pool.query<{ last: string | null }>("SELECT last_value::text AS last FROM pg_sequences WHERE sequencename = 'forum_comments_id_seq'")).rows[0]!.last ?? 0)).toBeLessThan(2 ** 40);
    expect(rows).toHaveLength(1);
  });
});
