import { randomBytes, randomUUID } from "node:crypto";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { sql as dsql } from "drizzle-orm";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { APP_CONFIG, loadConfig } from "../src/config/config.module.js";
import type { AppConfig } from "../src/config/config.module.js";
import { DatabaseService } from "../src/database/database.module.js";
import { LeaderboardService, certifiedRankSql } from "../src/leaderboards/leaderboard.service.js";
import { RANKS, RANK_THRESHOLDS, certifiedRankFor } from "../src/rules/ranks.js";
import { seedRole } from "./roles-helpers.js";
import { emulatorToken } from "./tokens.js";

// docs/plans/leaderboards.md (T58): Status Points boards from the rebuilt snapshot.

const PREFIX = "firebase:demo-airplane-games:";
// Only this suite uses Status Points this high, so its players are the top of every board it reads.
const TOP = 2_000_000_000;

let sql: pg.Pool;
let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let boards: LeaderboardService;
const demoUid = `demo-${randomUUID()}`;

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await sql.query("DELETE FROM players WHERE status_points >= $1", [TOP]);
  const config: AppConfig = { ...loadConfig(process.env), rateLimitStore: "memory", demoPrincipal: PREFIX + demoUid };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(APP_CONFIG).useValue(config).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();
  boards = app.get(LeaderboardService);
});

afterAll(async () => {
  await sql.query("DELETE FROM players WHERE status_points >= $1", [TOP]);
  await app.close();
  await sql.end();
});

const fresh = () => `L${randomBytes(6).toString("hex").toUpperCase()}`;

/** A player row straight in the database; `callsign: null` for one without. */
async function seed(statusPoints: number, callsign: string | null = fresh(), uid = `uid-${randomUUID()}`) {
  await sql.query(
    `INSERT INTO players (id, status_points, callsign, callsign_claimed_at, created_at, updated_at)
     VALUES ($1, $2, $3::text, CASE WHEN $3::text IS NULL THEN NULL ELSE now() END, now(), now())`,
    [PREFIX + uid, statusPoints, callsign],
  );
  return { uid, principal: PREFIX + uid, callsign, auth: { Authorization: `Bearer ${emulatorToken(uid)}` } };
}

const board = (query = "") => request(server).get(`/v1/public/leaderboards/status-points${query}`);
const mine = (auth: Record<string, string>) => request(server).get("/v1/me/leaderboard").set(auth);

describe("rank in SQL", () => {
  it("equals certifiedRankFor at every threshold, one below and one above", async () => {
    const db = app.get(DatabaseService).db;
    for (const rank of RANKS) {
      for (const sp of [RANK_THRESHOLDS[rank] - 1, RANK_THRESHOLDS[rank], RANK_THRESHOLDS[rank] + 1].filter((v) => v >= 0)) {
        const result = await db.execute<{ rank: string }>(dsql`SELECT ${certifiedRankSql(dsql`${sp}::int`)} AS rank`);
        expect(result.rows[0]?.rank, String(sp)).toBe(certifiedRankFor(sp));
      }
    }
  });
});

describe("GET /v1/public/leaderboards/status-points", () => {
  it("lists Callsign holders by Status Points with shared positions, and leaves out no-Callsign, demo and blocked players", async () => {
    const [b, a] = [`LA${randomBytes(4).toString("hex").toUpperCase()}`, `LB${randomBytes(4).toString("hex").toUpperCase()}`].sort().reverse();
    await seed(TOP + 500, null);
    await seed(TOP + 400, fresh(), demoUid);
    const blocked = await seed(TOP + 300);
    await seedRole(sql, blocked.principal, "photographer", "blocked");
    const tiedB = await seed(TOP + 100, b!);
    const tiedA = await seed(TOP + 100, a!);
    const third = await seed(TOP + 50);
    expect(await boards.rebuild()).toBeGreaterThanOrEqual(3);

    const res = await board("?limit=3");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=60, stale-while-revalidate=300");
    expect(res.headers.etag).toMatch(/^"[0-9a-f]{64}"$/);
    expect(res.body.rank).toBeNull();
    expect(typeof res.body.refreshedAt).toBe("string");
    expect(res.body.entries).toEqual([
      { position: 1, callsign: tiedA.callsign, statusPoints: TOP + 100, rank: "chief-pilot" },
      { position: 1, callsign: tiedB.callsign, statusPoints: TOP + 100, rank: "chief-pilot" },
      { position: 3, callsign: third.callsign, statusPoints: TOP + 50, rank: "chief-pilot" },
    ]);
    expect((await board("?limit=3").set("If-None-Match", res.headers.etag as string)).status).toBe(304);
    // Nothing but the Callsign identifies a player.
    expect(JSON.stringify(res.body)).not.toContain(PREFIX);
  });

  it("pages with a cursor without duplicates, also across a rebuild, and narrows to one rank", async () => {
    const seeded = [];
    for (let i = 0; i < 5; i++) seeded.push(await seed(TOP + 10 - i));
    await boards.rebuild();
    const all = (await board("?limit=100")).body.entries.filter((e: { statusPoints: number }) => e.statusPoints >= TOP && e.statusPoints <= TOP + 10);
    expect(all.map((e: { callsign: string }) => e.callsign).slice(0, 5)).toEqual(seeded.map((s) => s.callsign));

    // Walk the top of the board two at a time until past the seeded rows.
    const first = await board("?limit=2");
    await boards.rebuild();
    const second = await board(`?limit=2&cursor=${first.body.nextCursor as string}`);
    const seen = [...first.body.entries, ...second.body.entries].map((e: { callsign: string }) => e.callsign);
    expect(new Set(seen).size).toBe(seen.length);

    const chief = await board("?rank=chief-pilot&limit=1");
    expect(chief.body.rank).toBe("chief-pilot");
    expect(chief.body.entries[0]).toMatchObject({ position: 1, rank: "chief-pilot" });
    const trainee = await board("?rank=trainee&limit=100");
    expect(trainee.body.entries.every((e: { rank: string; statusPoints: number }) => e.rank === "trainee" && e.statusPoints < RANK_THRESHOLDS["first-officer"])).toBe(true);
  });

  it("pages one row at a time through a tie, in Callsign order, without gaps or repeats", async () => {
    const tied = [];
    for (let i = 0; i < 3; i++) tied.push(await seed(TOP + 5000));
    const expected = tied.map((t) => t.callsign as string).sort();
    await boards.rebuild();
    const seen: string[] = [];
    let cursor = "";
    for (let i = 0; i < 3; i++) {
      const page = await board(`?limit=1${cursor}`);
      expect(page.body.entries).toHaveLength(1);
      expect(page.body.entries[0]).toMatchObject({ position: 1, statusPoints: TOP + 5000 });
      seen.push(page.body.entries[0].callsign);
      cursor = `&cursor=${page.body.nextCursor as string}`;
    }
    expect(seen).toEqual(expected);
    await sql.query("DELETE FROM players WHERE id = ANY($1::text[])", [tied.map((t) => t.principal)]);
  });

  it("shows a changed Callsign at once and drops a deleted player at once", async () => {
    const top = await seed(TOP + 1000);
    await boards.rebuild();
    expect((await board("?limit=1")).body.entries[0].callsign).toBe(top.callsign);
    const renamed = fresh();
    await sql.query("UPDATE players SET callsign = $2 WHERE id = $1", [top.principal, renamed]);
    expect((await board("?limit=1")).body.entries[0].callsign).toBe(renamed);
    await sql.query("DELETE FROM players WHERE id = $1", [top.principal]);
    expect((await board("?limit=1")).body.entries[0]?.callsign).not.toBe(renamed);
  });

  it("refuses an unknown rank, a bad limit, a foreign cursor and an unknown parameter with 400", async () => {
    for (const query of ["?rank=pilot", "?limit=0", "?limit=101", "?limit=x", "?cursor=abc", "?page=2", "?rank=captain&rank=trainee"]) {
      const res = await board(query);
      expect(res.status, query).toBe(400);
      expect(res.body.error.code, query).toBe("invalid_request");
    }
  });

  it("needs no token and ignores one", async () => {
    expect((await board().set("Authorization", "Bearer nonsense")).status).toBe(200);
  });
});

describe("GET /v1/me/leaderboard", () => {
  it("gives the caller's global and rank position", async () => {
    const officer = await seed(RANK_THRESHOLDS["first-officer"]);
    const trainee = await seed(RANK_THRESHOLDS["first-officer"] - 1);
    await boards.rebuild();
    const res = await mine(officer.auth);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.entry).toMatchObject({ callsign: officer.callsign, statusPoints: RANK_THRESHOLDS["first-officer"], rank: "first-officer" });
    const low = (await mine(trainee.auth)).body.entry;
    expect(low).toMatchObject({ rank: "trainee" });
    expect(low.position).toBeGreaterThan(res.body.entry.position);
    expect(res.body.entry.rankPosition).toBeLessThanOrEqual(res.body.entry.position);
  });

  it("is null for a player not listed (no Callsign, demo, blocked, no player row), and 401 without a token", async () => {
    const none = await seed(10, null);
    const demo = { Authorization: `Bearer ${emulatorToken(demoUid)}` };
    const blocked = await seed(10);
    await seedRole(sql, blocked.principal, "photographer", "blocked");
    await boards.rebuild();
    for (const auth of [none.auth, demo, blocked.auth, { Authorization: `Bearer ${emulatorToken(`uid-${randomUUID()}`)}` }]) {
      const res = await mine(auth);
      expect(res.status).toBe(200);
      expect(res.body.entry).toBeNull();
      expect(typeof res.body.refreshedAt).toBe("string");
    }
    expect((await request(server).get("/v1/me/leaderboard")).status).toBe(401);
  });
});

describe("rebuild", () => {
  it("two at once do not collide: one may skip, none fails", async () => {
    const results = await Promise.all([boards.rebuild(), boards.rebuild()]);
    expect(results.some((r) => typeof r === "number")).toBe(true);
  });
});
