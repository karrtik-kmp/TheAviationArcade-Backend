import { randomUUID } from "node:crypto";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FIREBASE_ACCOUNTS } from "../src/accounts/firebase-accounts.js";
import type { FirebaseAccounts } from "../src/accounts/firebase-accounts.js";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { APP_CONFIG, loadConfig } from "../src/config/config.module.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { clearRoles, demoPrincipal, seedAdmins } from "./roles-helpers.js";
import { emulatorToken } from "./tokens.js";

// docs/plans/community-forum.md S4: /v1/admin/forum/* against the real app and database. Fixtures are written by SQL (the member routes are S3's).

const RUN = randomUUID().slice(0, 6);
const STAFF = `fa-staff-${RUN}`;
const UNVERIFIED = `fa-unverified-${RUN}`;
const MEMBER_UID = `fa-member-${RUN}`;
const staffPrincipal = demoPrincipal(STAFF);
const staff = { Authorization: `Bearer ${emulatorToken(STAFF)}` };
const REASON = "Breaks the posting guidelines, see the pinned topic";

class FakeAccounts implements FirebaseAccounts {
  async ensureEmailVerified(): Promise<{ kind: "not_configured" }> {
    return { kind: "not_configured" };
  }
  async lookupSessionState() {
    return { kind: "found", disabled: false, validSince: undefined } as const;
  }
}

let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let sql: pg.Pool;
const created: string[] = [];
let seq = 0;

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await seedAdmins(sql, STAFF, UNVERIFIED);
  const config = { ...loadConfig(process.env), rateLimitStore: "memory" as const, rateLimitAuthPerMin: 100_000, rateLimitPublicPerMin: 100_000 };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue(config)
    .overrideProvider(FIREBASE_ACCOUNTS)
    .useValue(new FakeAccounts())
    .compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();
});

afterAll(async () => {
  await sql.query("DELETE FROM forum_appeals WHERE member_id = ANY($1::text[])", [created]);
  await sql.query("DELETE FROM forum_sanctions WHERE member_id = ANY($1::text[])", [created]);
  await sql.query("DELETE FROM players WHERE id = ANY($1::text[])", [created]);
  await sql.query("DELETE FROM forum_topics WHERE slug LIKE $1", [`fa-${RUN}-%`]);
  await sql.query("DELETE FROM forum_categories WHERE slug LIKE $1", [`fa-${RUN}-%`]);
  await frozenDelete(sql, "forum_moderation_actions", "actor = $1 OR member_id = ANY($2::text[])", [staffPrincipal, created]);
  await frozenDelete(sql, "admin_audit", "actor = $1 AND action = 'forum_action'", [staffPrincipal]);
  await clearRoles(sql, staffPrincipal, demoPrincipal(UNVERIFIED));
  await app.close();
  await sql.end();
});

// ---- fixtures and helpers

const get = (path: string, query: Record<string, unknown> = {}) => request(server).get(`/v1/admin/forum${path}`).query(query as object).set(staff);
const post = (path: string, body: unknown = {}) => request(server).post(`/v1/admin/forum${path}`).set(staff).send(body as object);
const patch = (path: string, body: unknown) => request(server).patch(`/v1/admin/forum${path}`).set(staff).send(body as object);
const num = async (query: string, params: unknown[] = []) => (await sql.query(query, params)).rows[0].n as number;
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const slug = () => `fa-${RUN}-${++seq}`;

async function member(withCallsign = false): Promise<string> {
  const principal = demoPrincipal(`${MEMBER_UID}-${++seq}`);
  await sql.query("INSERT INTO players (id, created_at, updated_at) VALUES ($1, now(), now())", [principal]);
  if (withCallsign) await sql.query("UPDATE players SET callsign = $2, callsign_claimed_at = now() WHERE id = $1", [principal, `FA${randomUUID().slice(0, 8).toUpperCase().replace(/-/g, "0")}`]);
  created.push(principal);
  return principal;
}

async function topic(options: { hidden?: boolean; locked?: boolean } = {}): Promise<number> {
  const { rows } = await sql.query(
    `INSERT INTO forum_topics (category_id, slug, title, body, status, locked_at, locked_by, created_by)
     VALUES ((SELECT id FROM forum_categories WHERE slug = 'announcements'), $1, 'A topic', 'Body', $2, $3, $4, 'fa-test') RETURNING id::int AS id`,
    [slug(), options.hidden ? "hidden" : "published", options.locked ? new Date() : null, options.locked ? "fa-test" : null],
  );
  return rows[0].id;
}

type CommentState = "pending" | "visible" | "removed" | "deleted";
async function comment(topicId: number, author: string, state: CommentState = "visible", options: { approved?: boolean; shown?: boolean } = {}): Promise<number> {
  const shown = options.shown ?? (state === "visible" || state === "removed");
  const { rows } = await sql.query(
    `INSERT INTO forum_comments (topic_id, author_id, body, state, visible_at, visible_seq, approved_by, approved_at, removed_by, removed_at, removal_reason, deleted_at)
     VALUES ($1, $2, $3, $4, CASE WHEN $5::boolean THEN now() END, CASE WHEN $5::boolean THEN nextval('forum_visible_seq') END,
       CASE WHEN $6::boolean THEN 'fa-test' END, CASE WHEN $6::boolean THEN now() END,
       CASE WHEN $4 = 'removed' THEN 'fa-test' END, CASE WHEN $4 = 'removed' THEN now() END, CASE WHEN $4 = 'removed' THEN 'seeded removal' END,
       CASE WHEN $4 = 'deleted' THEN now() END) RETURNING id::int AS id`,
    [topicId, author, state === "deleted" ? "" : "Plain text about a Cessna", state, shown, options.approved ?? false],
  );
  return rows[0].id;
}

async function report(commentId: number, reason = "spam"): Promise<number> {
  const reporter = await member();
  const { rows } = await sql.query("INSERT INTO forum_reports (comment_id, reporter_id, reason) VALUES ($1, $2, $3) RETURNING id::int AS id", [commentId, reporter, reason]);
  return rows[0].id;
}

const row = async (table: string, id: number) => (await sql.query(`SELECT * FROM ${table} WHERE id = $1`, [id])).rows[0];
const commentRow = (id: number) => row("forum_comments", id);

/** Runs `fn` and checks it wrote exactly one action row and one `forum_action` audit row of the staff actor, linked by `actionId`. */
async function audited<T>(fn: () => Promise<T>, kind: string): Promise<{ result: T; action: Record<string, any> }> {
  const actions = () => num("SELECT count(*)::int AS n FROM forum_moderation_actions WHERE actor = $1", [staffPrincipal]);
  const audits = () => num("SELECT count(*)::int AS n FROM admin_audit WHERE actor = $1 AND action = 'forum_action'", [staffPrincipal]);
  const [a0, b0] = [await actions(), await audits()];
  const result = await fn();
  expect(await actions()).toBe(a0 + 1);
  expect(await audits()).toBe(b0 + 1);
  const { rows } = await sql.query("SELECT * FROM forum_moderation_actions WHERE actor = $1 ORDER BY id DESC LIMIT 1", [staffPrincipal]);
  const action = rows[0];
  expect(action.kind).toBe(kind);
  const audit = (await sql.query("SELECT detail FROM admin_audit WHERE actor = $1 AND action = 'forum_action' ORDER BY id DESC LIMIT 1", [staffPrincipal])).rows[0];
  expect(Number(audit.detail.actionId)).toBe(Number(action.id));
  return { result, action };
}

/** A refusal wrote nothing. */
async function writesNothing<T>(fn: () => Promise<T>): Promise<T> {
  const total = () => num("SELECT (SELECT count(*) FROM forum_moderation_actions WHERE actor = $1)::int + (SELECT count(*) FROM admin_audit WHERE actor = $1 AND action = 'forum_action')::int AS n", [staffPrincipal]);
  const before = await total();
  const res = await fn();
  expect(await total()).toBe(before);
  return res;
}

// ---- tests

describe("access", () => {
  it("401 without a token, 403 for a player, 403 for an admin whose email is not verified", async () => {
    expect((await request(server).get("/v1/admin/forum/summary")).status).toBe(401);
    expect((await request(server).get("/v1/admin/forum/summary").set({ Authorization: `Bearer ${emulatorToken(`fa-player-${RUN}`)}` })).status).toBe(403);
    const unverified = { Authorization: `Bearer ${emulatorToken(UNVERIFIED, "demo-airplane-games", "password", { emailVerified: false })}` };
    expect((await request(server).get("/v1/admin/forum/summary").set(unverified)).status).toBe(403);
    expect((await request(server).post(`/v1/admin/forum/topics/1/lock`).set(unverified).send({ reason: REASON })).status).toBe(403);
    expect((await get("/summary")).status).toBe(200);
  });
});

describe("categories and topics", () => {
  it("creates, edits behind the updatedAt fence, and answers a duplicate slug with 409 version_conflict", async () => {
    const s = slug();
    const { result: created1 } = await audited(() => post("/categories", { slug: s, name: "Test Hangar" }), "category_create");
    expect(created1.status, JSON.stringify(created1.body)).toBe(201);
    expect(created1.body).toMatchObject({ slug: s, name: "Test Hangar", topicCount: 0, lastActivityAt: null });
    expect((await writesNothing(() => post("/categories", { slug: s, name: "Again" }))).status).toBe(409);
    const dup = await post("/categories", { slug: s, name: "Again" });
    expect(dup.body.error.code).toBe("version_conflict");

    const id = created1.body.id as number;
    const { result: edited } = await audited(() => patch(`/categories/${id}`, { updatedAt: created1.body.updatedAt, name: "Renamed", position: 99 }), "category_edit");
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body).toMatchObject({ name: "Renamed", position: 99 });
    const stale = await writesNothing(() => patch(`/categories/${id}`, { updatedAt: created1.body.updatedAt, name: "Stale" }));
    expect(stale.status).toBe(409);
    expect((await patch(`/categories/${id}`, { updatedAt: edited.body.updatedAt })).status).toBe(400);
    expect((await patch(`/categories/999999999`, { updatedAt: edited.body.updatedAt, name: "x" })).status).toBe(404);
    const list = await get("/categories");
    expect(list.status).toBe(200);
    expect(list.body.categories.some((c: { id: number }) => c.id === id)).toBe(true);
    // the migration's four client categories are there, in order, before ours
    expect(list.body.categories.slice(0, 4).map((c: { slug: string }) => c.slug)).toEqual(["aircraft-identification", "aviation-photography", "game-feedback-help", "announcements"]);
  });

  it("creates and edits a topic, pages a filtered list that includes hidden topics, and reads a thread in every state", async () => {
    const category = (await post("/categories", { slug: slug(), name: "Topic Hangar" })).body;
    const made: { id: number; updatedAt: string }[] = [];
    for (let i = 0; i < 3; i++) {
      const { result } = await audited(() => post("/topics", { categoryId: category.id, slug: slug(), title: `Topic number ${i}`, body: "Admin text" }), "topic_create");
      expect(result.status, JSON.stringify(result.body)).toBe(201);
      expect(result.body).toMatchObject({ status: "published", locked: false, commentCount: 0, categoryId: category.id });
      made.push(result.body);
    }
    expect((await post("/topics", { categoryId: 999_999_999, slug: slug(), title: "Nowhere", body: "x" })).status).toBe(404);
    expect((await post("/topics", { categoryId: category.id, slug: slug(), title: "ab", body: "x" })).body.error.code).toBe("forum_text_invalid");
    expect((await post("/topics", { categoryId: category.id, slug: slug(), title: "Fine title", body: "​" })).status).toBe(422);

    const [first, second, third] = made as [(typeof made)[0], (typeof made)[0], (typeof made)[0]];
    const { result: edited } = await audited(() => patch(`/topics/${first.id}`, { updatedAt: first.updatedAt, title: "A better title" }), "topic_edit");
    expect(edited.status).toBe(200);
    expect(edited.body.title).toBe("A better title");
    expect((await writesNothing(() => patch(`/topics/${first.id}`, { updatedAt: first.updatedAt, title: "Stale title" }))).status).toBe(409);

    await post(`/topics/${second.id}/hide`, { reason: REASON });
    await post(`/topics/${third.id}/lock`, { reason: REASON });
    const all = await get("/topics", { categoryId: category.id });
    expect(all.body.topics.map((t: { id: number }) => t.id)).toEqual([third.id, second.id, first.id]);
    expect((await get("/topics", { categoryId: category.id, status: "hidden" })).body.topics.map((t: { id: number }) => t.id)).toEqual([second.id]);
    expect((await get("/topics", { categoryId: category.id, locked: "true" })).body.topics.map((t: { id: number }) => t.id)).toEqual([third.id]);
    const page1 = await get("/topics", { categoryId: category.id, limit: 2 });
    expect(page1.body.topics).toHaveLength(2);
    const page2 = await get("/topics", { categoryId: category.id, limit: 2, cursor: page1.body.nextCursor });
    expect([...page1.body.topics, ...page2.body.topics].map((t: { id: number }) => t.id)).toEqual([third.id, second.id, first.id]);
    expect(page2.body.nextCursor).toBeNull();
    expect((await get("/topics", { cursor: "garbage" })).status).toBe(400);
    expect((await get("/topics", { nope: 1 })).status).toBe(400);

    const author = await member(true);
    await comment(first.id, author, "visible");
    await comment(first.id, author, "pending");
    const gone = await comment(first.id, author, "deleted");
    const thread = await get(`/topics/${first.id}/comments`);
    expect(thread.status).toBe(200);
    expect(thread.body.items.map((c: { state: string }) => c.state)).toEqual(["visible", "pending", "deleted"]);
    expect(thread.body.items[0].author.principal).toBe(author);
    expect(thread.body.items[0].author.callsign).toMatch(/^FA/);
    expect(thread.body.items.find((c: { id: number }) => c.id === gone).body).toBe("");
    expect((await get(`/topics/${first.id}/comments`, { state: "pending" })).body.items).toHaveLength(1);
    expect((await get(`/topics/999999999/comments`)).status).toBe(404);
    expect((await get("/topics", { categoryId: category.id })).body.topics.find((t: { id: number }) => t.id === first.id).commentCount).toBe(1);
  });

  it("lock, unlock, hide and unhide return the full topic, never bump updatedAt, need a reason and refuse a repeat with not_active", async () => {
    const category = (await post("/categories", { slug: slug(), name: "State Hangar" })).body;
    const made = (await post("/topics", { categoryId: category.id, slug: slug(), title: "State topic", body: "Admin text" })).body;
    const base = { id: made.id as number, updatedAt: made.updatedAt as string };

    const noReason = await writesNothing(() => post(`/topics/${base.id}/lock`, {}));
    expect(noReason.status).toBe(422);
    expect(noReason.body.error.code).toBe("reason_required");

    const steps: [string, string, Record<string, unknown>][] = [
      ["lock", "topic_lock", { locked: true, status: "published" }],
      ["unlock", "topic_unlock", { locked: false, status: "published" }],
      ["hide", "topic_hide", { locked: false, status: "hidden" }],
      ["unhide", "topic_unhide", { locked: false, status: "published" }],
    ];
    for (const [route, kind, expected] of steps) {
      const { result, action } = await audited(() => post(`/topics/${base.id}/${route}`, { reason: REASON }), kind);
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(result.body).toMatchObject({ id: base.id, ...expected });
      expect(result.body.updatedAt).toBe(base.updatedAt);
      expect(action.reason).toBe(REASON);
      // a repeat is a conflict and writes nothing
      const repeat = await writesNothing(() => post(`/topics/${base.id}/${route}`, { reason: REASON }));
      expect(repeat.status).toBe(409);
      expect(repeat.body.error.code).toBe("forum_state_conflict");
      expect(repeat.body.extra.reason).toBe("not_active");
    }
    expect((await post(`/topics/999999999/lock`, { reason: REASON })).status).toBe(404);
    // an edit with the original fence still works: lock and hide never moved it
    expect((await patch(`/topics/${base.id}`, { updatedAt: base.updatedAt, body: "Edited" })).status).toBe(200);
  });
});

describe("the approval queue", () => {
  it("shows pending comments with the topic status and locked flag, and approving works on a locked, hidden topic", async () => {
    const t = await topic({ hidden: true, locked: true });
    const author = await member(true);
    await comment(t, author, "visible", { approved: true });
    const pending = await comment(t, author, "pending");
    await comment(t, author, "removed");
    const queue = await get("/queue/comments", { topicId: t });
    expect(queue.status, JSON.stringify(queue.body)).toBe(200);
    expect(queue.body.items).toHaveLength(1);
    expect(queue.body.items[0]).toMatchObject({
      id: pending,
      topic: { id: t, status: "hidden", locked: true, category: { slug: "announcements" } },
      author: { principal: author },
      memberHistory: { approvedComments: 1, removedComments: 1, activeSanction: null },
    });
    expect((await get("/queue/comments", { topicId: t, categoryId: 999_999_999 })).body.items).toHaveLength(0);
    expect((await get("/summary")).body.pendingComments).toBeGreaterThanOrEqual(1);

    const before = await sql.query("SELECT last_activity_at, updated_at FROM forum_topics WHERE id = $1", [t]);
    const { result, action } = await audited(() => post(`/comments/${pending}/approve`), "comment_approve");
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body).toMatchObject({ id: pending, state: "visible", approvedBy: staffPrincipal });
    expect(result.body.approvedAt).not.toBeNull();
    expect(action.reason).toBeNull();
    const after = await commentRow(pending);
    expect(after.visible_seq).not.toBeNull();
    expect(after.visible_at).not.toBeNull();
    const topicAfter = await sql.query("SELECT last_activity_at, updated_at FROM forum_topics WHERE id = $1", [t]);
    expect(topicAfter.rows[0].last_activity_at.getTime()).toBeGreaterThan(before.rows[0].last_activity_at.getTime());
    expect(topicAfter.rows[0].updated_at.getTime()).toBe(before.rows[0].updated_at.getTime());

    // approving again, an unknown id, and a non-pending comment
    const again = await writesNothing(() => post(`/comments/${pending}/approve`));
    expect(again.status).toBe(409);
    expect((await post(`/comments/${pending}/approve`)).body.extra.reason).toBe("not_pending");
    expect((await post(`/comments/999999999/approve`)).status).toBe(404);
  });

  it("approve against an author delete: the comment ends deleted, and approved_at is set only when the approval won", async () => {
    const t = await topic();
    for (let i = 0; i < 4; i++) {
      const author = await member();
      const c = await comment(t, author, "pending");
      const [approve, del] = await Promise.all([post(`/comments/${c}/approve`), authorDelete(c)]);
      expect([200, 409]).toContain(approve.status);
      const final = await commentRow(c);
      expect(final.state).toBe("deleted");
      expect(final.body).toBe("");
      expect(final.approved_at !== null).toBe(approve.status === 200);
      if (approve.status === 409) expect(approve.body.extra.reason).toBe("not_pending");
      expect(del).toBe(true);
    }
  });

  it("remove against an author delete has exactly one winner", async () => {
    const t = await topic();
    const outcomes = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const c = await comment(t, await member(), "visible");
      const [removal, del] = await Promise.all([post(`/comments/${c}/remove`, { reason: REASON }), authorDelete(c)]);
      const final = (await commentRow(c)).state;
      if (removal.status === 200) {
        expect(del).toBe(false);
        expect(final).toBe("removed");
      } else {
        expect(removal.status).toBe(409);
        expect(removal.body.extra.reason).toBe("not_visible");
        expect(del).toBe(true);
        expect(final).toBe("deleted");
      }
      outcomes.add(final);
    }
    expect(outcomes.size).toBeGreaterThan(0);
  });
});

/** The author's own delete (S3's route is not needed here): the same row lock, then pending or visible -> deleted. False when it lost. */
async function authorDelete(id: number): Promise<boolean> {
  const client = await sql.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT state FROM forum_comments WHERE id = $1 FOR UPDATE", [id]);
    const ok = rows[0]?.state === "pending" || rows[0]?.state === "visible";
    if (ok) await client.query("UPDATE forum_comments SET state = 'deleted', body = '', deleted_at = now() WHERE id = $1", [id]);
    await client.query("COMMIT");
    return ok;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

describe("remove and restore", () => {
  it("remove needs a reason, actions every open report, and the member sees the reason on the comment", async () => {
    const t = await topic();
    const author = await member();
    const c = await comment(t, author, "visible");
    const r1 = await report(c, "spam");
    const r2 = await report(c, "abuse");
    const dismissedBefore = await report(c, "other");
    await sql.query("UPDATE forum_reports SET status = 'dismissed', decided_by = 'old', decided_at = now(), decision_reason = 'earlier' WHERE id = $1", [dismissedBefore]);

    expect((await writesNothing(() => post(`/comments/${c}/remove`, { reason: "  " }))).status).toBe(422);
    expect((await commentRow(c)).state).toBe("visible");

    const { result, action } = await audited(() => post(`/comments/${c}/remove`, { reason: REASON }), "comment_remove");
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body).toMatchObject({ id: c, state: "removed", removedBy: staffPrincipal, removalReason: REASON });
    expect(action.member_id).toBe(author);
    expect(action.detail).toMatchObject({ commentId: c, count: 2, previousState: "visible" });
    for (const id of [r1, r2]) {
      expect(await row("forum_reports", id)).toMatchObject({ status: "actioned", decided_by: staffPrincipal, decision_reason: REASON });
    }
    expect((await row("forum_reports", dismissedBefore)).status).toBe("dismissed");
    // removing a removed comment, or a deleted one, is a conflict
    expect((await post(`/comments/${c}/remove`, { reason: REASON })).body.extra.reason).toBe("not_visible");
    expect((await post(`/comments/${await comment(t, author, "deleted")}/remove`, { reason: REASON })).status).toBe(409);
  });

  it("restore brings a removed comment back; a rejected comment is shown now but its author stays untrusted", async () => {
    const t = await topic();
    const author = await member();
    const shown = await comment(t, author, "removed");
    const before = await commentRow(shown);
    const { result } = await audited(() => post(`/comments/${shown}/restore`, { reason: "Removed in error, sorry" }), "comment_restore");
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body).toMatchObject({ state: "visible", removedBy: null, removedAt: null, removalReason: null });
    expect((await commentRow(shown)).visible_seq).toBe(before.visible_seq);
    expect((await post(`/comments/${shown}/restore`, { reason: "again" })).body.extra.reason).toBe("not_removed");

    // a pending comment rejected, then restored: gets its thread position now, but approved_at stays NULL
    const pending = await comment(t, author, "pending");
    expect((await post(`/comments/${pending}/remove`, { reason: REASON })).status).toBe(200);
    const rejected = await commentRow(pending);
    expect(rejected.visible_seq).toBeNull();
    expect((await post(`/comments/${pending}/restore`, { reason: "Rejected in error" })).status).toBe(200);
    const restored = await commentRow(pending);
    expect(restored).toMatchObject({ state: "visible", approved_at: null, approved_by: null });
    expect(restored.visible_seq).not.toBeNull();
    expect(await num("SELECT count(*)::int AS n FROM forum_comments WHERE author_id = $1 AND approved_at IS NOT NULL", [author])).toBe(0);
    expect((await post(`/comments/${pending}/restore`)).status).toBe(422);
  });
});

describe("reports", () => {
  it("groups the queue by comment with filters and paging, lists reporters per comment, and dismisses a whole comment at once", async () => {
    const t = await topic();
    const author = await member(true);
    const cs = [await comment(t, author), await comment(t, author), await comment(t, author)];
    await report(cs[0]!, "spam");
    await report(cs[0]!, "spam");
    await report(cs[0]!, "abuse");
    await report(cs[1]!, "off_topic");
    await report(cs[2]!, "other");
    const queue = await get("/reports", { topicId: t });
    expect(queue.status, JSON.stringify(queue.body)).toBe(200);
    expect(queue.body.items.map((g: { comment: { id: number } }) => g.comment.id)).toEqual(cs);
    expect(queue.body.items[0]).toMatchObject({
      status: "open",
      reportCount: 3,
      reasons: [
        { reason: "abuse", count: 1 },
        { reason: "spam", count: 2 },
      ],
      comment: { id: cs[0], state: "visible", author: { principal: author }, topic: { id: t, status: "published", locked: false } },
    });
    expect(queue.body.items[0].firstReportedAt).toMatch(/Z$/);
    expect((await get("/reports", { topicId: t, reason: "off_topic" })).body.items.map((g: { comment: { id: number } }) => g.comment.id)).toEqual([cs[1]]);

    const p1 = await get("/reports", { topicId: t, limit: 2 });
    expect(p1.body.items).toHaveLength(2);
    expect(p1.body.nextCursor).not.toBeNull();
    const p2 = await get("/reports", { topicId: t, limit: 2, cursor: p1.body.nextCursor });
    expect([...p1.body.items, ...p2.body.items].map((g: { comment: { id: number } }) => g.comment.id)).toEqual(cs);
    expect(p2.body.nextCursor).toBeNull();
    expect((await get("/reports", { cursor: "bad" })).status).toBe(400);

    const per = await get(`/comments/${cs[0]}/reports`);
    expect(per.status).toBe(200);
    expect(per.body.items).toHaveLength(3);
    expect(per.body.items[0].reporter.principal).toMatch(/^firebase:/);
    expect((await get(`/comments/999999999/reports`)).status).toBe(404);

    const openBefore = (await get("/summary")).body.openReports as number;
    expect((await writesNothing(() => post(`/comments/${cs[0]}/reports/dismiss`, {}))).status).toBe(422);
    const { result, action } = await audited(() => post(`/comments/${cs[0]}/reports/dismiss`, { reason: "Not against the guidelines" }), "report_dismiss");
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body).toMatchObject({ status: "dismissed", reportCount: 3 });
    expect(action.detail).toMatchObject({ commentId: cs[0], count: 3 });
    expect(await num("SELECT count(*)::int AS n FROM forum_reports WHERE comment_id = $1 AND status = 'dismissed' AND decided_by = $2", [cs[0], staffPrincipal])).toBe(3);
    expect((await get("/summary")).body.openReports).toBe(openBefore - 1);
    expect((await post(`/comments/${cs[0]}/reports/dismiss`, { reason: "again" })).body.extra.reason).toBe("already_decided");
    expect((await get("/reports", { topicId: t, status: "dismissed" })).body.items.map((g: { comment: { id: number } }) => g.comment.id)).toEqual([cs[0]]);
    expect((await post(`/comments/999999999/reports/dismiss`, { reason: "x" })).status).toBe(404);
  });
});

describe("members and sanctions", () => {
  const memberUrl = (principal: string, tail = "") => `/members/${encodeURIComponent(principal)}${tail}`;

  it("answers an empty 200 record for an unknown principal", async () => {
    const res = await get(memberUrl(demoPrincipal(`fa-nobody-${RUN}`)));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ principal: demoPrincipal(`fa-nobody-${RUN}`), callsign: null, standing: { status: "ok", sanction: null }, sanctions: [], recentComments: [], appeals: [] });
    expect((await get("/members/not-a-principal")).status).toBe(400);
  });

  it("suspends, refuses an overlap, bans over it, refuses a second ban and lifts, each with one action and one audit row", async () => {
    const m = await member(true);
    await comment(await topic(), m);
    expect((await writesNothing(() => post(memberUrl(m, "/suspend"), { reason: REASON }))).status).toBe(422);
    expect((await post(memberUrl(m, "/suspend"), { reason: REASON })).body.error.code).toBe("end_date_required");
    expect((await post(memberUrl(m, "/suspend"), { endsAt: new Date(Date.now() - 1000).toISOString(), reason: REASON })).body.error.code).toBe("end_date_not_future");
    expect((await post(memberUrl(m, "/suspend"), { endsAt: inDays(3) })).body.error.code).toBe("reason_required");
    expect((await post(memberUrl(m, "/suspend"), { endsAt: "2999-01-01", reason: REASON })).status).toBe(400);

    const { result: suspended, action } = await audited(() => post(memberUrl(m, "/suspend"), { endsAt: inDays(3), reason: REASON }), "sanction_suspend");
    expect(suspended.status, JSON.stringify(suspended.body)).toBe(201);
    expect(suspended.body).toMatchObject({ memberId: m, kind: "suspension", status: "active", reason: REASON, issuedBy: staffPrincipal, liftedAt: null });
    expect(action.member_id).toBe(m);
    expect(action.sanction_id).toBe(String(suspended.body.id));
    const overlap = await writesNothing(() => post(memberUrl(m, "/suspend"), { endsAt: inDays(9), reason: REASON }));
    expect(overlap.status).toBe(409);
    expect((await post(memberUrl(m, "/suspend"), { endsAt: inDays(9), reason: REASON })).body.extra.reason).toBe("sanction_exists");

    const { result: banned } = await audited(() => post(memberUrl(m, "/ban"), { reason: REASON }), "sanction_ban");
    expect(banned.status, JSON.stringify(banned.body)).toBe(201);
    expect(banned.body).toMatchObject({ kind: "ban", endsAt: null, status: "active" });
    expect((await post(memberUrl(m, "/ban"), { reason: REASON })).body.extra.reason).toBe("sanction_exists");
    expect((await writesNothing(() => post(memberUrl(m, "/ban"), {}))).status).toBe(422);

    const record = await get(memberUrl(m));
    expect(record.body).toMatchObject({ principal: m, standing: { status: "banned", sanction: { id: banned.body.id } } });
    expect(record.body.callsign).toMatch(/^FA/);
    expect(record.body.sanctions.map((s: { id: number }) => s.id)).toEqual([banned.body.id, suspended.body.id]);
    expect(record.body.recentComments).toHaveLength(1);

    const { result: lifted } = await audited(() => post(`/sanctions/${banned.body.id}/lift`, { reason: "Appeal heard" }), "sanction_lift");
    expect(lifted.status, JSON.stringify(lifted.body)).toBe(200);
    expect(lifted.body).toMatchObject({ status: "lifted", liftedBy: staffPrincipal, liftReason: "Appeal heard" });
    expect((await get(memberUrl(m))).body.standing).toMatchObject({ status: "suspended", sanction: { id: suspended.body.id } });
    expect((await post(`/sanctions/${banned.body.id}/lift`, { reason: "again" })).body.extra.reason).toBe("not_active");
    expect((await post(`/sanctions/999999999/lift`, { reason: "x" })).status).toBe(404);
    expect((await writesNothing(() => post(`/sanctions/${suspended.body.id}/lift`, {}))).status).toBe(422);
    // an expired suspension cannot be lifted
    await sql.query("UPDATE forum_sanctions SET starts_at = now() - interval '2 days', ends_at = now() - interval '1 day' WHERE id = $1", [suspended.body.id]);
    expect((await post(`/sanctions/${suspended.body.id}/lift`, { reason: "late" })).body.extra.reason).toBe("not_active");
    expect((await get(memberUrl(m))).body.sanctions.find((s: { id: number }) => s.id === suspended.body.id).status).toBe("expired");
  });

  it("two parallel suspends of one member: exactly one wins, the other is a 409", async () => {
    const m = await member();
    const results = await Promise.all([1, 2].map((n) => post(memberUrl(m, "/suspend"), { endsAt: inDays(n + 1), reason: REASON })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await num("SELECT count(*)::int AS n FROM forum_sanctions WHERE member_id = $1", [m])).toBe(1);
    expect(await num("SELECT count(*)::int AS n FROM forum_moderation_actions WHERE member_id = $1", [m])).toBe(1);
    // and two parallel bans likewise
    const m2 = await member();
    const bans = await Promise.all([1, 2].map(() => post(memberUrl(m2, "/ban"), { reason: REASON })));
    expect(bans.map((r) => r.status).sort()).toEqual([201, 409]);
  });
});

describe("appeals", () => {
  async function appealOfSanction(m: string, sanctionId: number): Promise<number> {
    const { rows } = await sql.query("INSERT INTO forum_appeals (member_id, sanction_id, body) VALUES ($1, $2, 'Please reconsider') RETURNING id::int AS id", [m, sanctionId]);
    return rows[0].id;
  }

  it("lists open appeals with their targets and accepting a sanction appeal lifts the sanction", async () => {
    const m = await member(true);
    const ban = (await post(`/members/${encodeURIComponent(m)}/ban`, { reason: REASON })).body;
    const appeal = await appealOfSanction(m, ban.id);
    const list = await get("/appeals");
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const mine = list.body.items.find((a: { id: number }) => a.id === appeal);
    expect(mine).toMatchObject({ target: "sanction", status: "open", body: "Please reconsider", member: { principal: m }, sanction: { id: ban.id, status: "active" }, comment: null });
    expect((await get("/summary")).body.openAppeals).toBeGreaterThanOrEqual(1);
    expect((await get("/appeals", { status: "nope" })).status).toBe(400);

    expect((await writesNothing(() => post(`/appeals/${appeal}/decide`, { decision: "accept" }))).status).toBe(422);
    expect((await post(`/appeals/${appeal}/decide`, { decision: "maybe", reason: REASON })).status).toBe(400);
    const { result, action } = await audited(() => post(`/appeals/${appeal}/decide`, { decision: "accept", reason: "Heard and lifted" }), "appeal_accept");
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body).toMatchObject({ status: "accepted", decidedBy: staffPrincipal, decisionReason: "Heard and lifted", sanction: { status: "lifted", liftedBy: staffPrincipal, liftReason: "Heard and lifted" } });
    expect(action.detail).toMatchObject({ decision: "accept", noop: false });
    expect(await row("forum_sanctions", ban.id)).toMatchObject({ lifted_by: staffPrincipal, lift_reason: "Heard and lifted" });
    expect((await post(`/appeals/${appeal}/decide`, { decision: "reject", reason: "again" })).body.extra.reason).toBe("already_decided");
    expect((await get("/appeals", { status: "accepted" })).body.items.some((a: { id: number }) => a.id === appeal)).toBe(true);
    expect((await post(`/appeals/999999999/decide`, { decision: "accept", reason: "x" })).status).toBe(404);
  });

  it("accepting a removal appeal restores the comment; rejecting changes nothing else; an expired target is a recorded no-op", async () => {
    const t = await topic();
    const m = await member();
    const c = await comment(t, m, "removed");
    const { rows } = await sql.query("INSERT INTO forum_appeals (member_id, comment_id, body) VALUES ($1, $2, 'It was on topic') RETURNING id::int AS id", [m, c]);
    const appeal = rows[0].id as number;
    const open = (await get("/appeals")).body.items.find((a: { id: number }) => a.id === appeal);
    expect(open).toMatchObject({ target: "removal", comment: { id: c, state: "removed", removalReason: "seeded removal" }, sanction: null });
    const { result } = await audited(() => post(`/appeals/${appeal}/decide`, { decision: "accept", reason: "You were right" }), "appeal_accept");
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.comment).toMatchObject({ state: "visible", removalReason: null });
    expect((await commentRow(c)).state).toBe("visible");
    expect(await num("SELECT count(*)::int AS n FROM forum_comments WHERE author_id = $1 AND approved_at IS NOT NULL", [m])).toBe(0);

    const m2 = await member();
    const c2 = await comment(t, m2, "removed");
    const a2 = (await sql.query("INSERT INTO forum_appeals (member_id, comment_id, body) VALUES ($1, $2, 'Unfair') RETURNING id::int AS id", [m2, c2])).rows[0].id as number;
    const { result: rejected, action } = await audited(() => post(`/appeals/${a2}/decide`, { decision: "reject", reason: "Stands" }), "appeal_reject");
    expect(rejected.body).toMatchObject({ status: "rejected", decisionReason: "Stands" });
    expect(action.detail).toMatchObject({ decision: "reject", noop: true });
    expect((await commentRow(c2)).state).toBe("removed");

    const m3 = await member();
    const ban = (await post(`/members/${encodeURIComponent(m3)}/ban`, { reason: REASON })).body;
    const a3 = await appealOfSanction(m3, ban.id);
    expect((await post(`/sanctions/${ban.id}/lift`, { reason: "Already lifted" })).status).toBe(200);
    const { action: noop } = await audited(() => post(`/appeals/${a3}/decide`, { decision: "accept", reason: "Already done" }), "appeal_accept");
    expect(noop.detail).toMatchObject({ noop: true });
  });
});

describe("the action log", () => {
  it("lists newest first with filters and paging", async () => {
    const m = await member();
    const t = await topic();
    const c = await comment(t, m);
    await post(`/members/${encodeURIComponent(m)}/ban`, { reason: REASON });
    await post(`/comments/${c}/remove`, { reason: REASON });
    const all = await get("/actions", { actor: staffPrincipal, limit: 50 });
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    const ids = all.body.items.map((a: { id: number }) => a.id);
    expect(ids).toEqual([...ids].sort((a: number, b: number) => b - a));
    expect(all.body.items.every((a: { actor: string }) => a.actor === staffPrincipal)).toBe(true);
    const byMember = await get("/actions", { member: m });
    expect(byMember.body.items.map((a: { kind: string }) => a.kind)).toEqual(["comment_remove", "sanction_ban"]);
    expect(byMember.body.items[0]).toMatchObject({ reason: REASON, commentId: c, memberId: m });
    expect((await get("/actions", { member: m, kind: "sanction_ban" })).body.items).toHaveLength(1);
    expect((await get("/actions", { commentId: c })).body.items).toHaveLength(1);
    const p1 = await get("/actions", { member: m, limit: 1 });
    expect(p1.body.items).toHaveLength(1);
    const p2 = await get("/actions", { member: m, limit: 1, cursor: p1.body.nextCursor });
    expect(p2.body.items[0].kind).toBe("sanction_ban");
    expect(p2.body.nextCursor).toBeNull();
    expect((await get("/actions", { kind: "nope" })).status).toBe(400);
  });
});
