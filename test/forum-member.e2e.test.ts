import { randomBytes, randomUUID } from "node:crypto";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { APP_CONFIG, loadConfig } from "../src/config/config.module.js";
import type { AppConfig } from "../src/config/config.module.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { clearRoles, demoPrincipal, seedRole } from "./roles-helpers.js";
import { emulatorToken, guestToken } from "./tokens.js";

// T43 S3 (docs/plans/community-forum.md, API 0.53.0): the member routes of /v1/me/forum against the real app and database.
// The first-comment approval is done by direct SQL (the staff routes are another slice).

const LIMITS = { commentsPerHour: 100_000, commentsPerDay: 100_000, reportsPerHour: 100_000, likesPerHour: 100_000 };
const DEMO_UID = `fm-demo-${randomUUID()}`;
const apps: NestExpressApplication[] = [];
const players: string[] = [];
const topics: number[] = [];
let sql: pg.Pool;
let open: NestExpressApplication;
let closed: NestExpressApplication;
let limited: NestExpressApplication;

async function build(forum: Partial<AppConfig["forum"]>): Promise<NestExpressApplication> {
  const config: AppConfig = {
    ...loadConfig(process.env),
    rateLimitStore: "memory",
    rateLimitAuthPerMin: 100_000,
    rateLimitPublicPerMin: 100_000,
    anonymousPlayers: true,
    guestCreatePerIpPerHour: 100_000,
    demoPrincipal: demoPrincipal(DEMO_UID),
    forum: { participationOpen: true, ...LIMITS, ...forum },
  };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(APP_CONFIG).useValue(config).compile();
  const built = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(built);
  await built.listen(0, "127.0.0.1");
  apps.push(built);
  return built;
}

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  open = await build({});
  closed = await build({ participationOpen: false });
  limited = await build({ commentsPerHour: 2, reportsPerHour: 1, likesPerHour: 2 });
});

afterAll(async () => {
  await frozenDelete(sql, "forum_moderation_actions", "member_id = ANY($1::text[]) OR comment_id IN (SELECT id FROM forum_comments WHERE topic_id = ANY($2::bigint[]))", [players, topics]);
  await sql.query("DELETE FROM players WHERE id = ANY($1::text[])", [players]);
  await sql.query("DELETE FROM forum_appeals WHERE member_id = ANY($1::text[])", [players]);
  await sql.query("DELETE FROM forum_sanctions WHERE member_id = ANY($1::text[])", [players]);
  await sql.query("DELETE FROM forum_comments WHERE topic_id = ANY($1::bigint[])", [topics]);
  await sql.query("DELETE FROM forum_topics WHERE id = ANY($1::bigint[])", [topics]);
  await clearRoles(sql, ...players);
  for (const built of apps) await built.close();
  await sql.end();
});

type Srv = ReturnType<NestExpressApplication["getHttpServer"]>;
type Member = { uid: string; principal: string; auth: { Authorization: string }; callsign: string };
const srv = (app: NestExpressApplication): Srv => app.getHttpServer();

async function newMember(options: { verified?: boolean; callsign?: boolean; player?: boolean; admin?: boolean } = {}): Promise<Member> {
  const uid = `fm-${randomUUID()}`;
  const principal = demoPrincipal(uid);
  const callsign = `T${randomBytes(6).toString("hex").toUpperCase()}`;
  const auth = { Authorization: `Bearer ${emulatorToken(uid, "demo-airplane-games", "password", { emailVerified: options.verified ?? true })}` };
  players.push(principal);
  if (options.player !== false) {
    await sql.query("INSERT INTO players (id, created_at, updated_at) VALUES ($1, now(), now())", [principal]);
    if (options.callsign !== false) await sql.query("UPDATE players SET callsign = $2, callsign_claimed_at = now() WHERE id = $1", [principal, callsign]);
  }
  if (options.admin) await seedRole(sql, principal, "admin");
  return { uid, principal, auth, callsign };
}

let seq = 0;
async function newTopic(options: { locked?: boolean; hidden?: boolean } = {}): Promise<number> {
  seq += 1;
  const { rows } = await sql.query(
    `INSERT INTO forum_topics (category_id, slug, title, body, created_by, status, locked_at, locked_by)
     VALUES ((SELECT id FROM forum_categories WHERE slug = 'announcements'), $1, 'A member topic', 'Body', 'test', $2, $3, $4) RETURNING id`,
    [`fm-${randomUUID().slice(0, 8)}-${seq}`, options.hidden ? "hidden" : "published", options.locked ? new Date() : null, options.locked ? "test" : null],
  );
  topics.push(Number(rows[0].id));
  return Number(rows[0].id);
}

/** What the staff approval does to a pending comment (S4 has the real route). */
async function approve(commentId: number): Promise<void> {
  await sql.query(
    "UPDATE forum_comments SET state = 'visible', approved_by = 'test', approved_at = now(), visible_at = now(), visible_seq = nextval('forum_visible_seq') WHERE id = $1 AND state = 'pending'",
    [commentId],
  );
}
async function remove(commentId: number, reason = "Off topic for this forum"): Promise<void> {
  await sql.query("UPDATE forum_comments SET state = 'removed', removed_by = 'test', removed_at = now(), removal_reason = $2 WHERE id = $1", [commentId, reason]);
}
async function sanction(member: Member, kind: "suspension" | "ban", options: { endsInMs?: number; lifted?: boolean } = {}): Promise<number> {
  const { rows } = await sql.query(
    `INSERT INTO forum_sanctions (member_id, kind, reason, starts_at, ends_at, issued_by, lifted_at, lifted_by, lift_reason)
     VALUES ($1, $2, 'Repeated spam in threads', now() - interval '1 hour', $3, 'test', $4, $5, $6) RETURNING id`,
    [member.principal, kind, kind === "ban" ? null : new Date(Date.now() + (options.endsInMs ?? 3_600_000)), options.lifted ? new Date() : null, options.lifted ? "test" : null, options.lifted ? "lifted" : null],
  );
  return Number(rows[0].id);
}

const post = (member: Member, topicId: number, body: unknown, app = open) => request(srv(app)).post(`/v1/me/forum/topics/${topicId}/comments`).set(member.auth).send(body as object);
const code = (res: request.Response) => res.body?.error?.code as string | undefined;
const rowOf = async (id: number) => (await sql.query("SELECT * FROM forum_comments WHERE id = $1", [id])).rows[0];

/** A member whose first comment was approved: later posts publish at once. */
async function trustedMember(topicId: number): Promise<Member> {
  const member = await newMember();
  const first = await post(member, topicId, { body: "First comment, waiting for an admin." });
  expect(first.status, JSON.stringify(first.body)).toBe(201);
  await approve(first.body.comment.id);
  return member;
}

describe("auth and gate order", () => {
  it("401 without a token and 403 account_required for a guest, on reads and writes", async () => {
    const topic = await newTopic();
    expect((await request(srv(open)).get("/v1/me/forum/standing")).status).toBe(401);
    expect((await request(srv(open)).post(`/v1/me/forum/topics/${topic}/comments`).send({ body: "hello there" })).status).toBe(401);
    const guest = { Authorization: `Bearer ${guestToken(`fm-guest-${randomUUID()}`)}` };
    for (const res of [
      await request(srv(open)).get("/v1/me/forum/standing").set(guest),
      await request(srv(open)).post(`/v1/me/forum/topics/${topic}/comments`).set(guest).send({ body: "hello there" }),
    ]) {
      expect(res.status).toBe(403);
      expect(code(res)).toBe("account_required");
    }
  });

  it("forum_closed comes first, even for an unverified member; delete-own and appeals still work while closed", async () => {
    const topic = await newTopic();
    const unverified = await newMember({ verified: false });
    const res = await post(unverified, topic, { body: "closed" }, closed);
    expect(res.status).toBe(403);
    expect(code(res)).toBe("forum_closed");
    expect((await request(srv(closed)).put("/v1/me/forum/comments/1/like").set(unverified.auth)).body.error.code).toBe("forum_closed");
    expect((await request(srv(closed)).post("/v1/me/forum/comments/1/reports").set(unverified.auth).send({ reason: "spam" })).body.error.code).toBe("forum_closed");
    const standing = await request(srv(closed)).get("/v1/me/forum/standing").set(unverified.auth);
    expect(standing.body).toMatchObject({ participationOpen: false, canParticipate: false, blockedBy: "closed" });
    const del = await request(srv(closed)).delete("/v1/me/forum/comments/999999999").set(unverified.auth);
    expect(del.status).toBe(404); // not gated: it reaches the lookup
    const appeal = await request(srv(closed)).post("/v1/me/forum/appeals").set(unverified.auth).send({ sanctionId: 999999999, body: "please" });
    expect(appeal.status).toBe(404);
  });

  it("U-3: an admin posts and likes while closed; an admin without a verified email does not", async () => {
    const topic = await newTopic();
    const admin = await newMember({ admin: true });
    const res = await post(admin, topic, { body: "Staff rehearsal comment" }, closed);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    await approve(res.body.comment.id);
    const like = await request(srv(closed)).put(`/v1/me/forum/comments/${res.body.comment.id}/like`).set(admin.auth);
    expect(like.status).toBe(200);
    expect(like.body).toEqual({ liked: true, likeCount: 1 });
    expect((await request(srv(closed)).get("/v1/me/forum/standing").set(admin.auth)).body).toMatchObject({ participationOpen: false, canParticipate: true, blockedBy: null });
    // A demo-style member holding no admin row is a member: closed.
    const member = await newMember();
    expect(code(await post(member, topic, { body: "no" }, closed))).toBe("forum_closed");
    const unverifiedAdmin = await newMember({ admin: true, verified: false });
    expect(code(await post(unverifiedAdmin, topic, { body: "no" }, closed))).toBe("forum_closed");
  });

  it("the demo account is 403 forbidden; unverified is email_not_verified; no Callsign or no player is callsign_required", async () => {
    const topic = await newTopic();
    const demoAuth = { Authorization: `Bearer ${emulatorToken(DEMO_UID)}` };
    players.push(demoPrincipal(DEMO_UID));
    const demo = await request(srv(open)).post(`/v1/me/forum/topics/${topic}/comments`).set(demoAuth).send({ body: "hello" });
    expect(demo.status).toBe(403);
    expect(code(demo)).toBe("forbidden");
    expect((await request(srv(open)).get("/v1/me/forum/standing").set(demoAuth)).body.blockedBy).toBe("demo");
    expect(code(await post(await newMember({ verified: false }), topic, { body: "hello" }))).toBe("email_not_verified");
    expect(code(await post(await newMember({ callsign: false }), topic, { body: "hello" }))).toBe("callsign_required");
    const ghost = await newMember({ player: false });
    const res = await post(ghost, topic, { body: "hello" });
    expect(code(res)).toBe("callsign_required");
    expect((await request(srv(open)).get("/v1/me/forum/standing").set(ghost.auth)).body).toMatchObject({ callsign: null, blockedBy: "callsign_required", emailVerified: true });
  });

  it("a suspension and a ban refuse with extra.sanction (startsAt); expired and lifted ones do not", async () => {
    const topic = await newTopic();
    const suspended = await newMember();
    const sid = await sanction(suspended, "suspension");
    const res = await post(suspended, topic, { body: "hello" });
    expect(res.status).toBe(403);
    expect(code(res)).toBe("forum_suspended");
    expect(res.body.extra.sanction).toMatchObject({ id: sid, kind: "suspension", reason: "Repeated spam in threads" });
    expect(typeof res.body.extra.sanction.startsAt).toBe("string");
    expect(res.body.extra.sanction.endsAt).not.toBeNull();
    const banned = await newMember();
    await sanction(banned, "suspension");
    const bid = await sanction(banned, "ban");
    const ban = await post(banned, topic, { body: "hello" });
    expect(code(ban)).toBe("forum_banned");
    expect(ban.body.extra.sanction).toMatchObject({ id: bid, kind: "ban", endsAt: null });
    expect((await request(srv(open)).put("/v1/me/forum/comments/1/like").set(banned.auth)).body.error.code).toBe("forum_banned");
    const standing = await request(srv(open)).get("/v1/me/forum/standing").set(banned.auth);
    expect(standing.body).toMatchObject({ blockedBy: "banned", canParticipate: false, sanction: { id: bid, kind: "ban", appeal: null } });
    const expired = await newMember();
    await sanction(expired, "suspension", { endsInMs: -1000 });
    await sanction(expired, "ban", { lifted: true });
    expect((await post(expired, topic, { body: "hello" })).status).toBe(201);
  });
});

describe("posting", () => {
  it("the first comment is pending, a second is 409 comment_pending, approval makes the next one visible at once", async () => {
    const topic = await newTopic();
    const other = await newTopic();
    const member = await newMember();
    expect((await request(srv(open)).get("/v1/me/forum/standing").set(member.auth)).body).toMatchObject({ commentsNeedApproval: true, pendingComment: null, blockedBy: null, canParticipate: true });
    const first = await post(member, topic, { body: "  My first comment\r\n\r\n\r\n\r\nafter blanks  " });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.comment).toMatchObject({ state: "pending", callsign: member.callsign, publishedAt: null, likeCount: 0, body: "My first comment\n\nafter blanks" });
    const row = await rowOf(first.body.comment.id);
    expect(row).toMatchObject({ state: "pending", visible_at: null, visible_seq: null, approved_at: null });
    const second = await post(member, other, { body: "Another one" });
    expect(second.status).toBe(409);
    expect(code(second)).toBe("comment_pending");
    const viewer = await request(srv(open)).get(`/v1/me/forum/topics/${topic}/viewer`).set(member.auth);
    expect(viewer.body.pending).toMatchObject({ id: first.body.comment.id, state: "pending" });
    expect((await request(srv(open)).get(`/v1/me/forum/topics/${other}/viewer`).set(member.auth)).body.pending).toBeNull();
    expect((await request(srv(open)).get("/v1/me/forum/standing").set(member.auth)).body.pendingComment).toMatchObject({ id: first.body.comment.id, state: "pending" });

    await approve(first.body.comment.id);
    const before = (await sql.query("SELECT last_activity_at FROM forum_topics WHERE id = $1", [other])).rows[0].last_activity_at as Date;
    const next = await post(member, other, { body: "Now trusted" });
    expect(next.status).toBe(201);
    expect(next.body.comment).toMatchObject({ state: "visible", callsign: member.callsign });
    expect(typeof next.body.comment.publishedAt).toBe("string");
    const visible = await rowOf(next.body.comment.id);
    expect(visible.visible_seq).not.toBeNull();
    expect(visible.approved_at).toBeNull();
    const after = (await sql.query("SELECT last_activity_at FROM forum_topics WHERE id = $1", [other])).rows[0].last_activity_at as Date;
    expect(after.getTime()).toBeGreaterThan(before.getTime());
    expect((await request(srv(open)).get("/v1/me/forum/standing").set(member.auth)).body).toMatchObject({ commentsNeedApproval: false, pendingComment: null });
  });

  it("a removed first comment leaves the member untrusted", async () => {
    const topic = await newTopic();
    const member = await newMember();
    const first = await post(member, topic, { body: "Not good" });
    await remove(first.body.comment.id);
    const next = await post(member, topic, { body: "Trying again" });
    expect(next.status).toBe(201);
    expect(next.body.comment.state).toBe("pending");
  });

  it("404 for an unknown or hidden topic, 409 topic_locked for a locked one (and nothing is stored)", async () => {
    const member = await trustedMember(await newTopic());
    expect(code(await post(member, 987_654_321, { body: "hello" }))).toBe("not_found");
    expect(code(await post(member, await newTopic({ hidden: true }), { body: "hello" }))).toBe("not_found");
    const lockedTopic = await newTopic({ locked: true });
    const res = await post(member, lockedTopic, { body: "hello" });
    expect(res.status).toBe(409);
    expect(code(res)).toBe("topic_locked");
    expect((await sql.query("SELECT count(*)::int AS n FROM forum_comments WHERE topic_id = $1", [lockedTopic])).rows[0].n).toBe(0);
  });

  it("400 for a bad shape; 422 forum_text_invalid carries extra.rule and extra.max", async () => {
    const topic = await newTopic();
    const member = await newMember();
    for (const bad of [{}, { body: 5 }, { body: "hello", extra: 1 }]) expect((await post(member, topic, bad)).status, JSON.stringify(bad)).toBe(400);
    const cases: [string, string][] = [
      ["", "empty"],
      ["   \n  ", "empty"],
      ["‌‍⠀", "empty"],
      ["x".repeat(2001), "too_long"],
      ["hello ‮ evil", "bad_characters"],
      ["zero​width", "bad_characters"],
      ["nul\u0000byte", "bad_characters"],
    ];
    for (const [body, rule] of cases) {
      const res = await post(member, topic, { body });
      expect(res.status, rule).toBe(422);
      expect(code(res)).toBe("forum_text_invalid");
      expect(res.body.extra).toEqual({ rule, max: 2000 });
    }
    const lone = await request(srv(open)).post(`/v1/me/forum/topics/${topic}/comments`).set(member.auth).set("Content-Type", "application/json").send('{"body":"lone \\ud800 surrogate"}');
    expect(lone.status).toBe(422);
    expect(lone.body.extra).toEqual({ rule: "invalid_unicode", max: 2000 });
    expect((await sql.query("SELECT count(*)::int AS n FROM forum_comments WHERE author_id = $1", [member.principal])).rows[0].n).toBe(0);
  });

  it("accepts a ZWJ emoji sequence byte for byte, Persian with ZWNJ, raw HTML as plain text, and counts code points after NFC", async () => {
    const topic = await newTopic();
    const family = "\u{1F468}‍\u{1F469}‍\u{1F467} and ❤️";
    const persian = "می‌خواهم";
    const html = "<script>alert(1)</script> & <b>x</b>";
    const member = await newMember();
    const one = await post(member, topic, { body: family });
    expect(one.status, JSON.stringify(one.body)).toBe(201);
    expect(one.body.comment.body).toBe(family);
    expect((await rowOf(one.body.comment.id)).body).toBe(family);
    await approve(one.body.comment.id);
    expect((await post(member, topic, { body: persian })).body.comment.body).toBe(persian);
    expect((await post(member, topic, { body: html })).body.comment.body).toBe(html);
    // 2000 code points (astral ones count once) fit; a decomposed accent is NFC'd first.
    expect((await post(member, topic, { body: "\u{1F600}".repeat(2000) })).status).toBe(201);
    expect((await post(member, topic, { body: "é".repeat(2000) })).body.comment.body).toBe("é".repeat(2000));
  });

  it("429 carries extra.bucket, extra.retryAfterSeconds and Retry-After; 422 and gate refusals burn no unit", async () => {
    const topic = await newTopic();
    const member = await newMember();
    for (let i = 0; i < 5; i += 1) expect((await post(member, topic, { body: "" }, limited)).status).toBe(422);
    const lockedTopic = await newTopic({ locked: true });
    expect((await post(member, lockedTopic, { body: "one unit" }, limited)).status).toBe(409); // burns one
    expect((await post(member, lockedTopic, { body: "two units" }, limited)).status).toBe(409); // burns the second
    const res = await post(member, lockedTopic, { body: "three" }, limited);
    expect(res.status).toBe(429);
    expect(code(res)).toBe("rate_limited");
    expect(res.body.extra.bucket).toBe("hour");
    expect(res.body.extra.retryAfterSeconds).toBeGreaterThan(0);
    expect(Number(res.headers["retry-after"])).toBe(res.body.extra.retryAfterSeconds);
    // Likes and reports have their own buckets.
    const author = await trustedMember(topic);
    const own = await post(author, topic, { body: "Likeable" });
    const liker = await newMember();
    const like = (app = limited) => request(srv(app)).put(`/v1/me/forum/comments/${own.body.comment.id}/like`).set(liker.auth);
    expect((await like()).status).toBe(200);
    expect((await like()).status).toBe(200);
    const blocked = await like();
    expect(blocked.status).toBe(429);
    expect(blocked.body.extra.bucket).toBe("hour");
    const rep = (reason: string) => request(srv(limited)).post(`/v1/me/forum/comments/${own.body.comment.id}/reports`).set(liker.auth).send({ reason });
    expect((await rep("spam")).status).toBe(201);
    expect((await rep("abuse")).status).toBe(429);
  });
});

describe("delete own comment", () => {
  it("deletes pending and visible comments, is idempotent, 404 for someone else's, 409 for a removed one; a banned member can still delete", async () => {
    const topic = await newTopic();
    const member = await newMember();
    const first = await post(member, topic, { body: "Pending one" });
    const del = (m: Member, id: number) => request(srv(open)).delete(`/v1/me/forum/comments/${id}`).set(m.auth);
    expect((await del(await newMember(), first.body.comment.id)).status).toBe(404);
    expect((await del(member, first.body.comment.id)).status).toBe(204);
    expect(await rowOf(first.body.comment.id)).toMatchObject({ state: "deleted", body: "" });
    expect((await del(member, first.body.comment.id)).status).toBe(204);
    expect((await del(member, 987_654_321)).status).toBe(404);
    // The pending slot is free again.
    const again = await post(member, topic, { body: "Pending two" });
    expect(again.status).toBe(201);
    await approve(again.body.comment.id);
    const visible = await post(member, topic, { body: "Visible one" });
    await sanction(member, "ban");
    expect((await del(member, visible.body.comment.id)).status).toBe(204);
    await remove(again.body.comment.id);
    const refused = await del(member, again.body.comment.id);
    expect(refused.status).toBe(409);
    expect(code(refused)).toBe("forum_state_conflict");
    expect(refused.body.extra.reason).toBe("removed_cannot_delete");
    expect((await rowOf(again.body.comment.id)).state).toBe("removed");
  });

  it("G5: dismisses the open reports of the comment with a system action row", async () => {
    const topic = await newTopic();
    const author = await trustedMember(topic);
    const comment = (await post(author, topic, { body: "Reported soon" })).body.comment.id as number;
    for (const reason of ["spam", "abuse"]) {
      const reporter = await newMember();
      expect((await request(srv(open)).post(`/v1/me/forum/comments/${comment}/reports`).set(reporter.auth).send({ reason })).status).toBe(201);
    }
    expect((await request(srv(open)).delete(`/v1/me/forum/comments/${comment}`).set(author.auth)).status).toBe(204);
    const reports = (await sql.query("SELECT status, decided_by, decision_reason FROM forum_reports WHERE comment_id = $1", [comment])).rows;
    expect(reports).toHaveLength(2);
    for (const r of reports) expect(r).toEqual({ status: "dismissed", decided_by: "system:forum", decision_reason: "comment deleted by its author" });
    const actions = (await sql.query("SELECT actor, kind, reason, member_id, detail FROM forum_moderation_actions WHERE comment_id = $1", [comment])).rows;
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ actor: "system:forum", kind: "report_dismiss", member_id: author.principal });
    expect(actions[0].detail.count).toBe(2);
    expect((await sql.query("SELECT count(*)::int AS n FROM admin_audit WHERE target LIKE $1", [`forum:report_dismiss:${comment}`])).rows[0].n).toBe(0);
  });
});

describe("likes", () => {
  it("is idempotent in both directions and always returns the authoritative count", async () => {
    const topic = await newTopic();
    const author = await trustedMember(topic);
    const comment = (await post(author, topic, { body: "Likeable comment" })).body.comment.id as number;
    const a = await newMember();
    const b = await newMember();
    const put = (m: Member) => request(srv(open)).put(`/v1/me/forum/comments/${comment}/like`).set(m.auth);
    const del = (m: Member) => request(srv(open)).delete(`/v1/me/forum/comments/${comment}/like`).set(m.auth);
    expect((await put(a)).body).toEqual({ liked: true, likeCount: 1 });
    expect((await put(a)).body).toEqual({ liked: true, likeCount: 1 });
    expect((await put(b)).body).toEqual({ liked: true, likeCount: 2 });
    expect((await put(author)).body).toEqual({ liked: true, likeCount: 3 }); // own comments may be liked
    expect((await del(a)).body).toEqual({ liked: false, likeCount: 2 });
    expect((await del(a)).body).toEqual({ liked: false, likeCount: 2 });
    expect((await put(b)).status).toBe(200);
    // The same count from parallel PUTs by one member is still one like.
    await Promise.all([put(a), put(a), put(a)]);
    expect((await sql.query("SELECT count(*)::int AS n FROM forum_likes WHERE comment_id = $1 AND member_id = $2", [comment, a.principal])).rows[0].n).toBe(1);
  });

  it("404 for a pending, removed, deleted or unknown comment; works on a locked topic", async () => {
    const topic = await newTopic();
    const author = await newMember();
    const pending = (await post(author, topic, { body: "Pending" })).body.comment.id as number;
    const liker = await newMember();
    const put = (id: number) => request(srv(open)).put(`/v1/me/forum/comments/${id}/like`).set(liker.auth);
    expect((await put(pending)).status).toBe(404);
    expect((await request(srv(open)).delete(`/v1/me/forum/comments/${pending}/like`).set(liker.auth)).status).toBe(404);
    await approve(pending);
    expect((await put(pending)).status).toBe(200);
    await sql.query("UPDATE forum_topics SET locked_at = now(), locked_by = 'test' WHERE id = $1", [topic]);
    expect((await put(pending)).status).toBe(200);
    await remove(pending);
    expect((await put(pending)).status).toBe(404);
    expect((await put(987_654_321)).status).toBe(404);
  });
});

describe("reports", () => {
  it("201 for the first, 200 with the same report for a repeat; 409 own_comment; 404 when not visible; 400 and 422 on bad input", async () => {
    const topic = await newTopic();
    const author = await trustedMember(topic);
    const comment = (await post(author, topic, { body: "Reportable" })).body.comment.id as number;
    const reporter = await newMember();
    const send = (id: number, body: unknown, m = reporter) => request(srv(open)).post(`/v1/me/forum/comments/${id}/reports`).set(m.auth).send(body as object);
    const first = await send(comment, { reason: "spam", note: "  looks like an advert  " });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body).toMatchObject({ commentId: comment, reason: "spam", note: "looks like an advert" });
    expect(typeof first.body.createdAt).toBe("string");
    const repeat = await send(comment, { reason: "abuse" });
    expect(repeat.status).toBe(200);
    expect(repeat.body).toEqual(first.body);
    expect((await sql.query("SELECT count(*)::int AS n FROM forum_reports WHERE comment_id = $1", [comment])).rows[0].n).toBe(1);
    const own = await send(comment, { reason: "spam" }, author);
    expect(own.status).toBe(409);
    expect(own.body.extra.reason).toBe("own_comment");
    const pending = (await post(await newMember(), topic, { body: "Pending" })).body.comment.id as number;
    expect((await send(pending, { reason: "spam" })).status).toBe(404);
    expect((await send(987_654_321, { reason: "spam" })).status).toBe(404);
    expect((await send(comment, { reason: "rude" })).status).toBe(400);
    expect((await send(comment, {})).status).toBe(400);
    const long = await send(comment, { reason: "other", note: "x".repeat(501) }, await newMember());
    expect(long.status).toBe(422);
    expect(long.body.extra).toEqual({ rule: "too_long", max: 500 });
    const noNote = await send(comment, { reason: "other", note: "  " }, await newMember());
    expect(noNote.status).toBe(201);
    expect(noNote.body.note).toBeNull();
  });
});

describe("hidden topics and missing players", () => {
  it("like, unlike and report of a comment in a hidden topic are 404 and write nothing", async () => {
    const topic = await newTopic();
    const author = await trustedMember(topic);
    const comment = (await post(author, topic, { body: "Soon hidden" })).body.comment.id as number;
    const other = await newMember();
    await sql.query("UPDATE forum_topics SET status = 'hidden' WHERE id = $1", [topic]);
    const url = `/v1/me/forum/comments/${comment}`;
    expect((await request(srv(open)).put(`${url}/like`).set(other.auth)).status).toBe(404);
    expect((await request(srv(open)).delete(`${url}/like`).set(other.auth)).status).toBe(404);
    expect((await request(srv(open)).post(`${url}/reports`).set(other.auth).send({ reason: "spam" })).status).toBe(404);
    expect((await sql.query("SELECT count(*)::int AS n FROM forum_likes WHERE comment_id = $1", [comment])).rows[0].n).toBe(0);
    expect((await sql.query("SELECT count(*)::int AS n FROM forum_reports WHERE comment_id = $1", [comment])).rows[0].n).toBe(0);
  });

  it("a principal with no player row cannot store an appeal (403 account_required)", async () => {
    const ghost = await newMember({ player: false });
    const sid = await sanction(ghost, "suspension");
    const res = await request(srv(open)).post("/v1/me/forum/appeals").set(ghost.auth).send({ sanctionId: sid, body: "Please look again." });
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(code(res)).toBe("account_required");
    expect((await sql.query("SELECT count(*)::int AS n FROM forum_appeals WHERE member_id = $1", [ghost.principal])).rows[0].n).toBe(0);
  });
});

describe("appeals and standing", () => {
  it("appeals a sanction once; the standing shows the appeal; not_active, already_appealed and 404 codes", async () => {
    const member = await newMember();
    const sid = await sanction(member, "suspension");
    const send = (body: unknown, m = member) => request(srv(open)).post("/v1/me/forum/appeals").set(m.auth).send(body as object);
    const created = await send({ sanctionId: sid, body: "I think this was a mistake." });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ target: "sanction", targetId: sid, status: "open", decidedAt: null, decisionReason: null });
    const again = await send({ sanctionId: sid, body: "Please look again." });
    expect(again.status).toBe(409);
    expect(again.body.extra.reason).toBe("already_appealed");
    const standing = await request(srv(open)).get("/v1/me/forum/standing").set(member.auth);
    expect(standing.body.sanction).toMatchObject({ id: sid, kind: "suspension", appeal: { id: created.body.id, status: "open" } });
    expect(standing.body.appeals).toHaveLength(1);
    expect((await send({ sanctionId: sid, body: "x" }, await newMember())).status).toBe(404);
    const old = await sanction(member, "suspension", { endsInMs: -5000 });
    const stale = await send({ sanctionId: old, body: "It ended already." });
    expect(stale.status).toBe(409);
    expect(stale.body.extra.reason).toBe("not_active");
    const lifted = await sanction(member, "suspension", { lifted: true });
    expect((await send({ sanctionId: lifted, body: "Lifted." })).body.extra.reason).toBe("not_active");
    expect((await send({ sanctionId: 987_654_321, body: "none" })).status).toBe(404);
    expect((await send({ sanctionId: sid, commentId: 1, body: "both" })).status).toBe(400);
    expect((await send({ body: "neither" })).status).toBe(400);
    const empty = await send({ sanctionId: sid, body: "" });
    expect(empty.status).toBe(422);
    expect(empty.body.extra).toEqual({ rule: "empty", max: 1000 });
  });

  it("appeals a removal; not_appealable while the comment is not removed; standing lists removed comments with their appeal", async () => {
    const topic = await newTopic();
    const member = await trustedMember(topic);
    const kept = (await post(member, topic, { body: "Still here" })).body.comment.id as number;
    const gone = (await post(member, topic, { body: "Will be removed" })).body.comment.id as number;
    const send = (body: unknown, m = member) => request(srv(open)).post("/v1/me/forum/appeals").set(m.auth).send(body as object);
    const early = await send({ commentId: kept, body: "Not removed" });
    expect(early.status).toBe(409);
    expect(early.body.extra.reason).toBe("not_appealable");
    await remove(gone, "Not relevant to this topic");
    expect((await send({ commentId: gone, body: "x" }, await newMember())).status).toBe(404);
    const created = await send({ commentId: gone, body: "It was on topic." });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ target: "removal", targetId: gone, status: "open" });
    expect((await send({ commentId: gone, body: "twice" })).body.extra.reason).toBe("already_appealed");
    const standing = (await request(srv(open)).get("/v1/me/forum/standing").set(member.auth)).body;
    expect(standing.removedComments).toHaveLength(1);
    expect(standing.removedComments[0]).toMatchObject({ id: gone, topicId: topic, reason: "Not relevant to this topic", appeal: { id: created.body.id, target: "removal" } });
    expect(typeof standing.removedComments[0].removedAt).toBe("string");
    expect(typeof standing.removedComments[0].topicSlug).toBe("string");
    expect(standing.removedComments[0].categorySlug).toBe("announcements");
  });
});

describe("viewer read", () => {
  it("returns live participation, recent, mine and liked for the requested ids, and the truncated flag", async () => {
    const topic = await newTopic();
    const author = await trustedMember(topic);
    const mine = (await post(author, topic, { body: "Mine, recent" })).body.comment.id as number;
    const otherAuthor = await trustedMember(topic);
    const theirs = (await post(otherAuthor, topic, { body: "Theirs" })).body.comment.id as number;
    await request(srv(open)).put(`/v1/me/forum/comments/${theirs}/like`).set(author.auth);
    const get = (query: string, m = author, app = open) => request(srv(app)).get(`/v1/me/forum/topics/${topic}/viewer${query}`).set(m.auth);
    const res = await get(`?commentIds=${mine},${theirs},999999`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ topicId: topic, participationOpen: true, canParticipate: true, blockedBy: null, commentsNeedApproval: false, pending: null, truncated: false });
    expect(res.body.mine).toEqual([mine]);
    expect(res.body.liked).toEqual([theirs]);
    expect(res.body.recent.map((c: { id: number }) => c.id)).toEqual([expect.any(Number), mine]);
    expect(res.body.recent.at(-1)).toMatchObject({ id: mine, state: "visible", callsign: author.callsign, likeCount: 0 });
    const all = await get("");
    expect(all.body.mine).toEqual(expect.arrayContaining([mine]));
    expect(all.body.liked).toEqual([theirs]);
    expect(all.body.truncated).toBe(false);
    // An old comment is not in `recent`.
    await sql.query("UPDATE forum_comments SET visible_at = now() - interval '11 minutes' WHERE id = $1", [mine]);
    expect((await get(`?commentIds=${mine}`)).body.recent.map((c: { id: number }) => c.id)).not.toContain(mine);
    expect((await get("?commentIds=abc")).status).toBe(400);
    expect((await get("?commentIds=1&x=2")).status).toBe(400);
    expect((await get("", author, closed)).body).toMatchObject({ participationOpen: false, canParticipate: false, blockedBy: "closed" });
    expect((await request(srv(open)).get("/v1/me/forum/topics/987654321/viewer").set(author.auth)).status).toBe(404);
    expect((await request(srv(open)).get(`/v1/me/forum/topics/${await newTopic({ hidden: true })}/viewer`).set(author.auth)).status).toBe(404);
  });

  it("truncated is true without commentIds when more than the newest 200 exist", async () => {
    const topic = await newTopic();
    const member = await trustedMember(topic);
    await sql.query(
      `INSERT INTO forum_comments (topic_id, author_id, body, state, created_at, visible_at, visible_seq)
       SELECT $1, $2, 'filler', 'visible', now(), now(), nextval('forum_visible_seq') FROM generate_series(1, 201)`,
      [topic, member.principal],
    );
    const res = await request(srv(open)).get(`/v1/me/forum/topics/${topic}/viewer`).set(member.auth);
    expect(res.body.truncated).toBe(true);
    expect(res.body.mine).toHaveLength(200);
    expect((await request(srv(open)).get(`/v1/me/forum/topics/${topic}/viewer?commentIds=${res.body.mine[0]}`).set(member.auth)).body.truncated).toBe(false);
  });
});
