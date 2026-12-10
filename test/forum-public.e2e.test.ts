import { randomBytes } from "node:crypto";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { APP_CONFIG, loadConfig } from "../src/config/config.module.js";

// docs/plans/community-forum.md S2: the four anonymous forum reads. Rows are seeded by SQL (the write routes belong to other slices).

const run = randomBytes(4).toString("hex");
const CAT = `ft-${run}`;
const PUBLIC = `/v1/public/forum/categories/${CAT}/topics`;
const SAME_MS = "2026-01-01 10:00:00.123456+00";

let sql: pg.Pool;
let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let categoryId: number;
const ids: Record<string, number> = {};
const players = [`ftp1-${run}`, `ftp2-${run}`];
const callsigns = [`FA${run.toUpperCase()}`, `FB${run.toUpperCase()}`];

const q = async <T = Record<string, any>>(text: string, params: unknown[] = []) => (await sql.query(text, params)).rows as T[];

async function topic(slug: string, activity: string, status = "published"): Promise<number> {
  const [row] = await q<{ id: string }>(
    `INSERT INTO forum_topics (category_id, slug, title, body, status, last_activity_at, created_by) VALUES ($1, $2, $3, 'Admin text', $4, $5, 'firebase:demo-airplane-games:t') RETURNING id`,
    [categoryId, slug, `Title ${slug}`, status, activity],
  );
  return Number(row!.id);
}

/** A comment that becomes visible now (state visible) or was removed after being shown (removed), or never shown (pending, deleted, removed-unseen). */
async function comment(topicId: number, author: number, state: "visible" | "removed" | "pending" | "deleted" | "removed-unseen", body = "hello"): Promise<number> {
  const shown = state === "visible" || state === "removed";
  const removed = state === "removed" || state === "removed-unseen";
  const [row] = await q<{ id: string }>(
    `INSERT INTO forum_comments (topic_id, author_id, body, state, visible_at, visible_seq, removed_by, removed_at, removal_reason, deleted_at)
     VALUES ($1, $2, $3, $4, CASE WHEN $5::boolean THEN now() END, CASE WHEN $5::boolean THEN nextval('forum_visible_seq') END,
             CASE WHEN $6::boolean THEN 'staff' END, CASE WHEN $6::boolean THEN now() END, CASE WHEN $6::boolean THEN 'rule' END, CASE WHEN $4 = 'deleted' THEN now() END)
     RETURNING id`,
    [topicId, players[author], state === "deleted" ? "" : body, state === "removed-unseen" ? "removed" : state, shown, removed],
  );
  return Number(row!.id);
}

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue({ ...loadConfig(process.env), forum: { ...loadConfig(process.env).forum, participationOpen: true } })
    .compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();

  for (const [i, id] of players.entries()) await q("INSERT INTO players (id, callsign, callsign_claimed_at, created_at, updated_at) VALUES ($1, $2, now(), now(), now())", [id, callsigns[i]]);
  [{ id: categoryId }] = (await q<{ id: number }>("INSERT INTO forum_categories (slug, name, position) VALUES ($1, 'Test category', 900) RETURNING id", [CAT])).map((r) => ({ id: Number(r.id) })) as [{ id: number }];
  // Five published topics sharing one instant, one hidden.
  for (const n of [1, 2, 3, 4, 5]) ids[`t${n}`] = await topic(`same-ms-${n}`, SAME_MS);
  ids.hidden = await topic("hidden-one", SAME_MS, "hidden");
  ids.thread = await topic("the-thread", "2026-01-02 10:00:00+00");
  await comment(ids.hidden!, 0, "visible", "inside hidden");
  // The thread: v1, v2 (removed after shown), then pending, deleted, removed-unseen (all absent), then v3..v6.
  ids.c1 = await comment(ids.thread!, 0, "visible", "<script>alert(1)</script> first");
  ids.c2 = await comment(ids.thread!, 1, "removed", "secret removed text");
  await comment(ids.thread!, 0, "pending", "pending text");
  await comment(ids.thread!, 1, "deleted");
  await comment(ids.thread!, 1, "removed-unseen", "never shown text");
  for (const n of [3, 4, 5, 6]) ids[`c${n}`] = await comment(ids.thread!, n % 2, "visible", `comment ${n}`);
  await q("INSERT INTO forum_likes (comment_id, member_id) VALUES ($1, $2), ($1, $3)", [ids.c1, players[0], players[1]]);
});

afterAll(async () => {
  await q("DELETE FROM players WHERE id = ANY($1)", [players]); // cascades the comments and likes
  await q("DELETE FROM forum_topics WHERE category_id = $1", [categoryId]);
  await q("DELETE FROM forum_categories WHERE id = $1", [categoryId]);
  await app.close();
  await sql.end();
});

const get = (path: string, headers: Record<string, string> = {}) => request(server).get(path).set(headers);
const THREAD = `${PUBLIC}/the-thread/comments`;

describe("categories", () => {
  it("lists categories with the published topic count, the last activity and the switch, cacheable", async () => {
    const res = await get("/v1/public/forum/categories");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=60, stale-while-revalidate=300");
    expect(res.body.participationOpen).toBe(true);
    const mine = res.body.categories.find((c: any) => c.slug === CAT);
    expect(mine).toEqual({ id: categoryId, slug: CAT, name: "Test category", position: 900, topicCount: 6, lastActivityAt: "2026-01-02T10:00:00.000Z" });
    expect(res.body.categories.map((c: any) => c.slug)).toEqual(expect.arrayContaining(["aircraft-identification", "announcements"]));
    expect((await get("/v1/public/forum/categories?x=1")).status).toBe(400);
  });

  it("round-trips a 304 repeating the validator and Cache-Control", async () => {
    const first = await get("/v1/public/forum/categories");
    const again = await get("/v1/public/forum/categories", { "If-None-Match": first.headers.etag! });
    expect(again.status).toBe(304);
    expect(again.headers.etag).toBe(first.headers.etag);
    expect(again.headers["cache-control"]).toBe("public, max-age=60, stale-while-revalidate=300");
    expect(again.text).toBe("");
  });
});

describe("topics", () => {
  it("pages rows that share one microsecond with no duplicates and no skips", async () => {
    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await get(`${PUBLIC}?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      expect(res.status).toBe(200);
      seen.push(...res.body.topics.map((t: any) => t.id));
      cursor = res.body.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    // The newest activity first, then the shared-instant rows by id descending; the hidden topic never appears.
    expect(seen).toEqual([ids.thread, ids.t5, ids.t4, ids.t3, ids.t2, ids.t1]);
    expect(pages).toBe(3);
  });

  it("carries computed visible-comment counts and the locked flag", async () => {
    const res = await get(PUBLIC);
    const thread = res.body.topics.find((t: any) => t.id === ids.thread);
    expect(thread).toMatchObject({ slug: "the-thread", categorySlug: CAT, commentCount: 5, locked: false, lastActivityAt: "2026-01-02T10:00:00.000Z" });
    expect(res.body.topics.find((t: any) => t.id === ids.t1).commentCount).toBe(0);
    expect(res.body.nextCursor).toBeNull();
  });

  it("refuses a bad cursor and an unknown category", async () => {
    expect((await get(`${PUBLIC}?cursor=abc`)).status).toBe(400);
    expect((await get(`${PUBLIC}?limit=0`)).status).toBe(400);
    const missing = await get("/v1/public/forum/categories/no-such-category/topics");
    expect(missing.status).toBe(404);
    expect(missing.headers["cache-control"]).toBe("public, max-age=30");
  });
});

describe("one topic", () => {
  it("returns the admin text and the live switch", async () => {
    const res = await get(`${PUBLIC}/the-thread`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: ids.thread, body: "Admin text", commentCount: 5, participationOpen: true, categorySlug: CAT });
  });

  it("answers a hidden topic exactly like an unknown one: 404 with a short Cache-Control, also for its comments", async () => {
    const hidden = await get(`${PUBLIC}/hidden-one`);
    const unknown = await get(`${PUBLIC}/not-a-topic`);
    expect(hidden.status).toBe(404);
    expect(hidden.headers["cache-control"]).toBe("public, max-age=30");
    expect({ ...hidden.body, error: { ...hidden.body.error, requestId: "" } }).toEqual({ ...unknown.body, error: { ...unknown.body.error, requestId: "" } });
    expect((await get(`${PUBLIC}/hidden-one/comments`)).status).toBe(404);
  });

  it("round-trips a 304", async () => {
    const first = await get(`${PUBLIC}/the-thread`);
    const again = await get(`${PUBLIC}/the-thread`, { "If-None-Match": first.headers.etag! });
    expect(again.status).toBe(304);
    expect(again.headers["cache-control"]).toBe("public, max-age=60, stale-while-revalidate=300");
  });
});

describe("comments", () => {
  it("is ordered by visible_seq; pending, deleted and never-shown comments are absent; a removed comment shows as a placeholder", async () => {
    const res = await get(THREAD);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=30, stale-while-revalidate=60");
    expect(res.body.comments.map((c: any) => c.id)).toEqual([ids.c1, ids.c2, ids.c3, ids.c4, ids.c5, ids.c6]);
    expect(res.body.comments[1]).toEqual({ id: ids.c2, state: "removed", publishedAt: expect.any(String) });
    const text = JSON.stringify(res.body);
    for (const leak of ["pending text", "never shown text", "secret removed text", "firebase:", "@sites.test", "players"]) expect(text).not.toContain(leak);
    expect(res.body.nextCursor).toBeNull();
    expect(res.body.prevCursor).toBeNull();
  });

  it("returns the Callsign, the like count and the body verbatim, never a principal", async () => {
    const res = await get(THREAD);
    expect(res.body.comments[0]).toEqual({ id: ids.c1, state: "visible", body: "<script>alert(1)</script> first", callsign: callsigns[0], publishedAt: expect.any(String), likeCount: 2 });
    expect(res.body.comments[2].likeCount).toBe(0);
  });

  it("pages by cursor with no duplicates or skips", async () => {
    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const res = await get(`${THREAD}?limit=4${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...res.body.comments.map((c: any) => c.id));
      cursor = res.body.nextCursor;
    } while (cursor);
    expect(seen).toEqual([ids.c1, ids.c2, ids.c3, ids.c4, ids.c5, ids.c6]);
  });

  it("?around= returns the page holding the comment, with a prevCursor that leads back", async () => {
    const res = await get(`${THREAD}?limit=2&around=${ids.c4}`);
    expect(res.status).toBe(200);
    expect(res.body.comments.map((c: any) => c.id)).toEqual([ids.c3, ids.c4]);
    expect(res.body.nextCursor).toEqual(expect.any(String));
    const prev = await get(`${THREAD}?limit=2&cursor=${res.body.prevCursor}`);
    expect(prev.body.comments.map((c: any) => c.id)).toEqual([ids.c1, ids.c2]);
    const next = await get(`${THREAD}?limit=2&cursor=${res.body.nextCursor}`);
    expect(next.body.comments.map((c: any) => c.id)).toEqual([ids.c5, ids.c6]);
    // A placeholder resolves too, and on the first page there is no prevCursor.
    const placeholder = await get(`${THREAD}?limit=2&around=${ids.c2}`);
    expect(placeholder.body.comments.map((c: any) => c.id)).toEqual([ids.c1, ids.c2]);
    expect(placeholder.body.prevCursor).toBeNull();
  });

  it("?around= of a comment that is not in the public thread is 404; with a cursor it is 400", async () => {
    const [pending] = await q<{ id: string }>("SELECT id FROM forum_comments WHERE topic_id = $1 AND state = 'pending'", [ids.thread]);
    expect((await get(`${THREAD}?around=${pending!.id}`)).status).toBe(404);
    expect((await get(`${THREAD}?around=999999999`)).status).toBe(404);
    const [other] = await q<{ id: string }>("SELECT id FROM forum_comments WHERE topic_id = $1", [ids.hidden]);
    expect((await get(`${THREAD}?around=${other!.id}`)).status).toBe(404);
    expect((await get(`${THREAD}?around=${ids.c1}&cursor=${Buffer.from('{"s":1}').toString("base64url")}`)).status).toBe(400);
  });

  it("round-trips a 304 and changes the validator when a comment is removed", async () => {
    const first = await get(THREAD);
    const again = await get(THREAD, { "If-None-Match": first.headers.etag! });
    expect(again.status).toBe(304);
    expect(again.headers["cache-control"]).toBe("public, max-age=30, stale-while-revalidate=60");
    await q("UPDATE forum_comments SET state = 'removed', removed_by = 'staff', removed_at = now(), removal_reason = 'rule' WHERE id = $1", [ids.c6]);
    const changed = await get(THREAD, { "If-None-Match": first.headers.etag! });
    expect(changed.status).toBe(200);
    expect(changed.body.comments.at(-1)).toMatchObject({ id: ids.c6, state: "removed" });
  });
});
