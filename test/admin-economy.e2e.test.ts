import { randomUUID } from "node:crypto";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { frozenDelete } from "./frozen-cleanup.js";
import { economyView } from "../src/admin/economy-view.js";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { clearRoles, demoPrincipal, seedRole } from "./roles-helpers.js";
import { emulatorToken } from "./tokens.js";

// OI-09 / B3: GET /v1/admin/economy, admin only, read only, values from the rule constants.

const ECONOMY = "/v1/admin/economy";

let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let sql: pg.Pool;
const principals: string[] = [];

async function caller(role: "admin" | "photographer" | "player"): Promise<{ Authorization: string }> {
  const uid = `oi09-${role}-${randomUUID()}`;
  principals.push(demoPrincipal(uid));
  if (role !== "player") await seedRole(sql, demoPrincipal(uid), role);
  return { Authorization: `Bearer ${emulatorToken(uid)}` };
}

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();
});

afterAll(async () => {
  await clearRoles(sql, ...principals);
  await app.close();
  await sql.end();
});

describe("GET /v1/admin/economy", () => {
  it("no token is 401, a photographer and a player are 403, an admin is 200 with the constants", async () => {
    expect((await request(server).get(ECONOMY)).status).toBe(401);
    for (const role of ["photographer", "player"] as const) {
      const res = await request(server).get(ECONOMY).set(await caller(role));
      expect(res.status, role).toBe(403);
      expect(res.body.error.code).toBe("forbidden");
    }
    const admin = await request(server).get(ECONOMY).set(await caller("admin"));
    expect(admin.status).toBe(200);
    // 0.52.0 (T32): the constants plus the rewarded-ad callback's event counts by outcome (the last 24 hours; other suites may have left some).
    expect(admin.body).toEqual({ ...economyView(), adRewardEvents24h: { granted: expect.any(Number), capped: expect.any(Number), orphan: expect.any(Number) } });
    // Sentinels: a swapped key in the view would still equal economyView(), so pin a few spec numbers (points-progression).
    expect(admin.body.scoring.perfectCompletionStatusPoints).toBe(50);
    expect(admin.body.ranks).toHaveLength(5);
    expect(admin.body.ranks[4]).toEqual({ rank: "chief-pilot", minStatusPoints: 400_000 });
    expect(admin.headers["cache-control"]).toContain("no-store");
  });

  it("takes no query parameters", async () => {
    const res = await request(server).get(`${ECONOMY}?x=1`).set(await caller("admin"));
    expect(res.status).toBe(400);
  });
});

describe("GET /v1/admin/economy: rewarded-ad event counts", () => {
  it("counts the events of the last 24 hours by outcome, and not older ones", async () => {
    const admin = await caller("admin");
    const read = async () => (await request(server).get(ECONOMY).set(admin)).body.adRewardEvents24h as { granted: number; capped: number; orphan: number };
    const before = await read();
    const run = `econ${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    try {
      await sql.query(
        `INSERT INTO ad_reward_events (event_id, outcome, event_time, received_at) VALUES ($1, 'orphan', now(), now()), ($2, 'orphan', now(), now()), ($3, 'capped', now(), now()),
           ($4, 'orphan', now() - interval '3 days', now() - interval '3 days')`,
        [`${run}a`, `${run}b`, `${run}c`, `${run}d`],
      );
      const after = await read();
      expect(after.orphan).toBe(before.orphan + 2);
      expect(after.capped).toBe(before.capped + 1);
      expect(after.granted).toBe(before.granted);
    } finally {
      await frozenDelete(sql, "ad_reward_events", "event_id LIKE $1", [`${run}%`]);
    }
  });
});
