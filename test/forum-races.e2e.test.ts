import { randomBytes, randomUUID } from "node:crypto";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { eq, sql as dsql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { APP_CONFIG, loadConfig } from "../src/config/config.module.js";
import type { AppConfig } from "../src/config/config.module.js";
import { databaseClock } from "../src/database/clock.js";
import type { Database } from "../src/database/database.module.js";
import * as schema from "../src/db/schema.js";
import { forumComments } from "../src/db/schema.js";
import { transitionComment } from "../src/forum/forum-comment-state.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { clearRoles, demoPrincipal, seedAdmins } from "./roles-helpers.js";
import { emulatorToken } from "./tokens.js";

// T43 S3 (docs/plans/community-forum.md G2, G6): member writes racing author deletes, bans and account erasure. Never a 500; the invariants hold.

const players: string[] = [];
const topics: number[] = [];
let sql: pg.Pool;
let db: Database;
let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 20 });
  db = drizzle({ client: sql, schema }) as unknown as Database;
  const config: AppConfig = {
    ...loadConfig(process.env),
    rateLimitStore: "memory",
    rateLimitAuthPerMin: 100_000,
    rateLimitPublicPerMin: 100_000,
    forum: { participationOpen: true, commentsPerHour: 100_000, commentsPerDay: 100_000, reportsPerHour: 100_000, likesPerHour: 100_000 },
  };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(APP_CONFIG).useValue(config).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();
});

afterAll(async () => {
  await frozenDelete(sql, "forum_moderation_actions", "member_id = ANY($1::text[])", [players]);
  await sql.query("DELETE FROM players WHERE id = ANY($1::text[])", [players]);
  await sql.query("DELETE FROM forum_sanctions WHERE member_id = ANY($1::text[])", [players]);
  await sql.query("DELETE FROM forum_comments WHERE topic_id = ANY($1::bigint[])", [topics]);
  await sql.query("DELETE FROM forum_topics WHERE id = ANY($1::bigint[])", [topics]);
  await frozenDelete(sql, "admin_audit", "actor = ANY($1::text[]) AND action = 'forum_action'", [players]);
  await clearRoles(sql, ...players);
  await app.close();
  await sql.end();
});

type Member = { principal: string; auth: { Authorization: string } };
async function newMember(): Promise<Member> {
  const uid = `fr-${randomUUID()}`;
  const principal = demoPrincipal(uid);
  players.push(principal);
  await sql.query("INSERT INTO players (id, callsign, callsign_claimed_at, created_at, updated_at) VALUES ($1, $2, now(), now(), now())", [principal, `R${randomBytes(6).toString("hex").toUpperCase()}`]);
  return { principal, auth: { Authorization: `Bearer ${emulatorToken(uid)}` } };
}
async function newTopic(): Promise<number> {
  const { rows } = await sql.query(
    `INSERT INTO forum_topics (category_id, slug, title, body, created_by) VALUES ((SELECT id FROM forum_categories WHERE slug = 'announcements'), $1, 'Race topic', 'Body', 'test') RETURNING id`,
    [`fr-${randomUUID().slice(0, 12)}`],
  );
  topics.push(Number(rows[0].id));
  return Number(rows[0].id);
}
const post = (m: Member, topic: number, body = "A racing comment") => request(server).post(`/v1/me/forum/topics/${topic}/comments`).set(m.auth).send({ body });
async function trusted(m: Member, topic: number): Promise<void> {
  await sql.query(
    "INSERT INTO forum_comments (topic_id, author_id, body, state, approved_by, approved_at, created_at, visible_at, visible_seq) VALUES ($1, $2, 'approved', 'visible', 'test', now(), now(), now(), nextval('forum_visible_seq'))",
    [topic, m.principal],
  );
}
const noServerError = (statuses: number[]) => expect(statuses.filter((s) => s >= 500)).toEqual([]);

describe("G2: one transition helper, one winner", () => {
  it("author delete vs admin remove: exactly one wins and the loser is a conflict", async () => {
    const topic = await newTopic();
    for (let round = 0; round < 8; round += 1) {
      const author = await newMember();
      const { rows } = await sql.query(
        "INSERT INTO forum_comments (topic_id, author_id, body, state, created_at, visible_at, visible_seq) VALUES ($1, $2, 'body', 'visible', now(), now(), nextval('forum_visible_seq')) RETURNING id",
        [topic, author.principal],
      );
      const id = Number(rows[0].id);
      const overlap = (tx: Parameters<Parameters<Database["transaction"]>[0]>[0]) => tx.execute(dsql`SELECT pg_sleep(0.05)`);
      const [deleted, removed] = await Promise.all([
        db.transaction((tx) =>
          transitionComment(tx, id, ["pending", "visible"], async (row, t) => {
            await overlap(t);
            await t.update(forumComments).set({ state: "deleted", body: "", deletedAt: databaseClock() }).where(eq(forumComments.id, row.id));
            return { to: "deleted" as const, value: null };
          }),
        ),
        db.transaction((tx) =>
          transitionComment(tx, id, ["pending", "visible"], async (row, t) => {
            await overlap(t);
            await t.update(forumComments).set({ state: "removed", removedBy: "test", removedAt: databaseClock(), removalReason: "off topic" }).where(eq(forumComments.id, row.id));
            return { to: "removed" as const, value: null };
          }),
        ),
      ]);
      expect([deleted.kind, removed.kind].sort()).toEqual(["conflict", "done"]);
      const final = (await sql.query("SELECT state FROM forum_comments WHERE id = $1", [id])).rows[0].state;
      expect(final).toBe(deleted.kind === "done" ? "deleted" : "removed");
      expect(deleted.kind === "conflict" ? deleted.state : (removed as { state: string }).state).toBe(final);
    }
  });

  it("parallel author deletes over HTTP: all 204, one transition", async () => {
    const topic = await newTopic();
    const author = await newMember();
    await trusted(author, topic);
    const created = await post(author, topic);
    expect(created.status).toBe(201);
    const id = created.body.comment.id as number;
    const results = await Promise.all([1, 2, 3, 4].map(() => request(server).delete(`/v1/me/forum/comments/${id}`).set(author.auth)));
    expect(results.map((r) => r.status)).toEqual([204, 204, 204, 204]);
    expect((await sql.query("SELECT state FROM forum_comments WHERE id = $1", [id])).rows[0].state).toBe("deleted");
  });
});

describe("G6: posting against bans and erasure", () => {
  it("ban vs post: never a 500; no comment is created after the ban's start; the next post is forum_banned", async () => {
    for (let round = 0; round < 6; round += 1) {
      const topic = await newTopic();
      const member = await newMember();
      await trusted(member, topic);
      const ban = (async () => {
        await new Promise((r) => setTimeout(r, round * 4));
        const client = await sql.connect();
        try {
          await client.query("BEGIN");
          // The way every sanction write does it (G7): the exclusive sanction lock first, then the row.
          await client.query("SELECT pg_advisory_xact_lock(hashtext('forum_sanction:' || $1::text))", [member.principal]);
          await client.query(
            "INSERT INTO forum_sanctions (member_id, kind, reason, starts_at, issued_by) VALUES ($1, 'ban', 'Racing the ban', clock_timestamp(), 'test')",
            [member.principal],
          );
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      })();
      const posts = await Promise.all([ban, ...[1, 2, 3, 4, 5].map(() => post(member, topic))]);
      const statuses = posts.slice(1).map((r) => (r as request.Response).status);
      noServerError(statuses);
      for (const s of statuses) expect([201, 403]).toContain(s);
      const [sanction] = (await sql.query("SELECT starts_at FROM forum_sanctions WHERE member_id = $1", [member.principal])).rows;
      const late = await sql.query("SELECT count(*)::int AS n FROM forum_comments WHERE author_id = $1 AND created_at > $2 AND body <> 'approved'", [member.principal, sanction.starts_at]);
      expect(late.rows[0].n).toBe(0);
      const after = await post(member, topic);
      expect(after.status).toBe(403);
      expect(after.body.error.code).toBe("forum_banned");
    }
  });

  it("post vs account erasure (DELETE /v1/me): never a 500, and nothing of the member is left", async () => {
    const outcomes = new Set<string>();
    for (let round = 0; round < 8; round += 1) {
      const topic = await newTopic();
      const member = await newMember();
      await trusted(member, topic);
      const erase = (async () => {
        await new Promise((r) => setTimeout(r, round * 3));
        return request(server).delete("/v1/me").set(member.auth);
      })();
      const results = await Promise.all([erase, ...[1, 2, 3].map(() => post(member, topic))]);
      noServerError(results.map((r) => r.status));
      expect(results[0]?.status).toBe(204);
      for (const r of results.slice(1)) {
        expect([201, 403]).toContain(r.status);
        outcomes.add(`${r.status}:${r.body?.error?.code ?? "ok"}`);
        if (r.status === 403) expect(["account_required", "callsign_required"]).toContain(r.body.error.code);
      }
      expect((await sql.query("SELECT count(*)::int AS n FROM forum_comments WHERE author_id = $1", [member.principal])).rows[0].n).toBe(0);
    }
    // Not asserted which interleavings happened, only that every one was handled.
    expect(outcomes.size).toBeGreaterThan(0);
  });
});

describe("the one-pending rule and topic serialisation", () => {
  it("two parallel first posts: one 201 pending, one 409 comment_pending, one pending row", async () => {
    for (const sameTopic of [false, true]) {
      const member = await newMember();
      const a = await newTopic();
      const b = sameTopic ? a : await newTopic();
      const results = await Promise.all([post(member, a, "first one"), post(member, b, "first two")]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(results.find((r) => r.status === 409)?.body.error.code).toBe("comment_pending");
      expect((await sql.query("SELECT count(*)::int AS n FROM forum_comments WHERE author_id = $1 AND state = 'pending'", [member.principal])).rows[0].n).toBe(1);
    }
  });

  it("many trusted members posting to one topic at once: all 201, distinct visible_seq, no deadlock", async () => {
    const topic = await newTopic();
    const members = await Promise.all(Array.from({ length: 8 }, () => newMember()));
    for (const m of members) await trusted(m, topic);
    const results = await Promise.all(members.flatMap((m) => [post(m, topic, "one"), post(m, topic, "two")]));
    expect(results.map((r) => r.status)).toEqual(Array(16).fill(201));
    const seqs = (await sql.query("SELECT visible_seq FROM forum_comments WHERE topic_id = $1", [topic])).rows.map((r) => r.visible_seq);
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it("a lock committing while posts are in flight: every post either landed before it or got 409 topic_locked", async () => {
    const topic = await newTopic();
    const members = await Promise.all(Array.from({ length: 4 }, () => newMember()));
    for (const m of members) await trusted(m, topic);
    const lock = (async () => {
      await new Promise((r) => setTimeout(r, 15));
      await sql.query("UPDATE forum_topics SET locked_at = clock_timestamp(), locked_by = 'test' WHERE id = $1", [topic]);
    })();
    const results = await Promise.all([lock, ...members.flatMap((m) => [post(m, topic), post(m, topic), post(m, topic)])]);
    const responses = results.slice(1) as request.Response[];
    noServerError(responses.map((r) => r.status));
    for (const r of responses) expect([201, 409]).toContain(r.status);
    const { rows } = await sql.query("SELECT count(*)::int AS n FROM forum_comments c JOIN forum_topics t ON t.id = c.topic_id WHERE c.topic_id = $1 AND c.created_at > t.locked_at", [topic]);
    expect(rows[0].n).toBe(0);
  });

  it("admin approve vs a same-author post on the same topic: never a 500 (lock order is topic, then comment)", async () => {
    const topic = await newTopic();
    const adminUid = `fr-admin-${randomUUID()}`;
    players.push(demoPrincipal(adminUid));
    await seedAdmins(sql, adminUid);
    const staff = { Authorization: `Bearer ${emulatorToken(adminUid)}` };
    for (let round = 0; round < 12; round += 1) {
      const author = await newMember();
      const { rows } = await sql.query("INSERT INTO forum_comments (topic_id, author_id, body, state, created_at) VALUES ($1, $2, 'waiting', 'pending', now()) RETURNING id", [topic, author.principal]);
      const id = Number(rows[0].id);
      const [approved, posted] = await Promise.all([request(server).post(`/v1/admin/forum/comments/${id}/approve`).set(staff).send({}), post(author, topic, "a second comment")]);
      noServerError([approved.status, posted.status]);
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);
      if (posted.status === 409) expect(posted.body.error.code).toBe("comment_pending");
      else expect(posted.status).toBe(201);
      expect((await sql.query("SELECT count(*)::int AS n FROM forum_comments WHERE author_id = $1 AND state = 'pending'", [author.principal])).rows[0].n).toBeLessThanOrEqual(1);
    }
  });
});
