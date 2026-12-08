import { randomUUID } from "node:crypto";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FIREBASE_ACCOUNTS } from "../src/accounts/firebase-accounts.js";
import type { FirebaseAccounts, SessionStateResult } from "../src/accounts/firebase-accounts.js";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { APP_CONFIG, loadConfig } from "../src/config/config.module.js";
import type { AppConfig } from "../src/config/config.module.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { demoPrincipal, seedRole } from "./roles-helpers.js";
import { emulatorSessionCookie, emulatorToken } from "./tokens.js";

// docs/plans/admin-session-refresh.md Part 1 (P1-P6): the 24 h authority cap on session cookies. A cookie that lives at most 24 h
// carries admin authority on the Admin routes; a longer one (the website's 5-day cookie) does not. Revocation is a fake
// FirebaseAccounts behind the real SessionRevocation, as in session-cookie.e2e.test.ts. Every uid is fresh.
// A cookie with no lifetime cannot be built here (the verifier refuses exp <= iat); that fail-closed case is a unit test in roles.test.ts.

const DAY = 86_400;
const FIVE_DAYS = 432_000;
const MEDIA = "/v1/admin/media";
const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
function png(extra: number): Buffer {
  const ancillary = [...be32(extra), 0x74, 0x45, 0x58, 0x74, ...Array<number>(extra).fill(65), 0, 0, 0, 0];
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...be32(13), 0x49, 0x48, 0x44, 0x52, ...be32(64), ...be32(48), 8, 2, 0, 0, 0, 0, 0, 0, 0,
    ...ancillary,
    ...be32(0), 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
}
let counter = 0;
const freshPng = () => png(3000 + ++counter + Math.floor(Math.random() * 1e5) * 10);
const key = () => `cap-${randomUUID().slice(0, 8)}-${counter++}`;

class FakeAccounts implements FirebaseAccounts {
  readonly answers = new Map<string, SessionStateResult>();
  async ensureEmailVerified(): Promise<{ kind: "not_configured" }> {
    return { kind: "not_configured" };
  }
  async lookupSessionState(uid: string): Promise<SessionStateResult> {
    return this.answers.get(uid) ?? { kind: "found", disabled: false, validSince: undefined };
  }
}

let sql: pg.Pool;
let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
const principals: string[] = [];

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const config: AppConfig = { ...loadConfig(process.env), rateLimitStore: "memory", rateLimitAuthPerMin: 100_000, rateLimitPublicPerMin: 100_000 };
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
  const owned = "(SELECT id FROM media_items WHERE owner = ANY($1))";
  await sql.query(`DELETE FROM media_upload_keys WHERE media_id IN ${owned}`, [principals]);
  await sql.query(`DELETE FROM media_submissions WHERE media_id IN ${owned}`, [principals]);
  await frozenDelete(sql, "media_versions", `media_id IN ${owned}`, [principals]);
  await sql.query("DELETE FROM media_items WHERE owner = ANY($1)", [principals]);
  await frozenDelete(sql, "admin_audit", "actor = ANY($1)", [principals]);
  await sql.query("DELETE FROM account_roles WHERE principal = ANY($1)", [principals]);
  await sql.end();
  await app.close();
});

async function member(label: string, ...roles: Array<"admin" | "photographer">): Promise<string> {
  const uid = `cap-${label}-${randomUUID()}`;
  principals.push(demoPrincipal(uid));
  for (const role of roles) await seedRole(sql, demoPrincipal(uid), role);
  return uid;
}
const cookie = (uid: string, lifetimeSeconds: number) => ({
  Authorization: `Bearer ${emulatorSessionCookie(uid, "demo-airplane-games", "password", { lifetimeSeconds })}`,
});
const idToken = (uid: string) => ({ Authorization: `Bearer ${emulatorToken(uid)}` });

/** One call per Admin prefix; none writes anything that matters (a bad body or an unknown target is enough to pass the guards). */
const CALLS: Array<[string, (auth: Record<string, string>) => request.Test]> = [
  ["GET /v1/admin/audit", (a) => request(server).get("/v1/admin/audit").set(a)],
  ["GET /v1/admin/role-requests", (a) => request(server).get("/v1/admin/role-requests").set(a)],
  ["POST /v1/admin/accounts/:principal/roles/admin/grant", (a) => request(server).post("/v1/admin/accounts/not-a-principal/roles/admin/grant").set(a).send({})],
  ["GET /v1/admin/content/:module/items", (a) => request(server).get("/v1/admin/content/identifier/items").set(a)],
  ["GET /v1/admin/content/:module/releases", (a) => request(server).get("/v1/admin/content/identifier/releases").set(a)],
  ["GET /v1/admin/content/documents", (a) => request(server).get("/v1/admin/content/documents").set(a)],
  ["GET /v1/admin/editorial/:kind/items", (a) => request(server).get("/v1/admin/editorial/plane-of-the-day/items").set(a)],
  ["GET /v1/admin/store/products", (a) => request(server).get("/v1/admin/store/products").set(a)],
  ["GET /v1/admin/store/purchases", (a) => request(server).get("/v1/admin/store/purchases").set(a)],
  ["GET /v1/admin/players", (a) => request(server).get("/v1/admin/players?q=abc").set(a)],
  ["POST /v1/admin/media/:mediaId/publish", (a) => request(server).post(`${MEDIA}/med-1/publish`).set(a).send({})],
];

describe("an admin session cookie of at most 24 h works on every Admin prefix; a longer one does not", () => {
  it.each(CALLS)("%s: 1 h cookie passes the cap, 5-day cookie is 401, an ID token is unchanged", async (_name, call) => {
    const uid = await member("prefix", "admin");
    const short = await call(cookie(uid, 3600));
    expect([401, 403], `short cookie: ${short.status} ${JSON.stringify(short.body)}`).not.toContain(short.status);
    const long = await call(cookie(uid, FIVE_DAYS));
    expect(long.status).toBe(401);
    expect(long.body.error.code).toBe("unauthorized");
    expect(long.headers["www-authenticate"]).toBe("Bearer");
    const id = await call(idToken(uid));
    expect([401, 403]).not.toContain(id.status);
  });

  it("the plain list routes answer 200 for an admin with a 1 h cookie", async () => {
    const uid = await member("lists", "admin");
    for (const path of ["/v1/admin/audit", "/v1/admin/role-requests", "/v1/admin/store/products", "/v1/admin/content/identifier/items", MEDIA]) {
      const res = await request(server).get(path).set(cookie(uid, 3600));
      expect(res.status, path).toBe(200);
    }
  });

  it("exactly 86400 s keeps admin authority, 86401 s loses it", async () => {
    const uid = await member("boundary", "admin");
    expect((await request(server).get("/v1/admin/audit").set(cookie(uid, DAY))).status).toBe(200);
    const over = await request(server).get("/v1/admin/audit").set(cookie(uid, DAY + 1));
    expect(over.status).toBe(401);
    expect(over.headers["www-authenticate"]).toBe("Bearer");
  });

  it("a long cookie from a non-admin on an admin-only route is 403, not 401 (the cap is not what refused it)", async () => {
    const uid = await member("nobody");
    expect((await request(server).get("/v1/admin/audit").set(cookie(uid, FIVE_DAYS))).status).toBe(403);
  });

  it("GET /v1/me/roles keeps listing the active admin row under a 5-day cookie (it reads roles, it does not use them)", async () => {
    const uid = await member("listing", "admin");
    const res = await request(server).get("/v1/me/roles").set(cookie(uid, FIVE_DAYS));
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain("admin");
  });
});

describe("the media desk under a long cookie", () => {
  const upload = (auth: Record<string, string>) =>
    request(server).post(MEDIA).set(auth).set("Content-Type", "image/png").set("Idempotency-Key", key()).set("X-Rights-Statement", "v1_own").send(freshPng());

  it("an admin who is not a photographer is 403 on the desk with a 5-day cookie, and 200 with a 1 h cookie", async () => {
    const uid = await member("desk-admin", "admin");
    const long = await request(server).get(MEDIA).set(cookie(uid, FIVE_DAYS));
    expect(long.status).toBe(403);
    expect(long.body.error.code).toBe("forbidden");
    expect((await request(server).get(MEDIA).set(cookie(uid, 3600))).status).toBe(200);
  });

  it("an admin who is also a photographer sees only their own photos under a 5-day cookie, and cannot publish", async () => {
    const owner = await member("desk-owner", "photographer");
    const both = await member("desk-both", "admin", "photographer");
    const theirs = await upload(idToken(owner));
    expect(theirs.status, JSON.stringify(theirs.body)).toBe(201);
    const mine = await upload(cookie(both, FIVE_DAYS));
    expect(mine.status, JSON.stringify(mine.body)).toBe(201);

    const listed = await request(server).get(MEDIA).set(cookie(both, FIVE_DAYS));
    expect(listed.status).toBe(200);
    const ids = (listed.body.items as Array<{ id: string }>).map((item) => item.id);
    expect(ids).toContain(mine.body.id);
    expect(ids).not.toContain(theirs.body.id);
    // Admin scope is the contrast: the same account under a 1 h cookie sees the other photographer's photo; under a 5-day cookie it is a 404.
    expect((await request(server).get(`${MEDIA}/${theirs.body.id as string}`).set(cookie(both, 3600))).status).toBe(200);
    expect((await request(server).get(`${MEDIA}/${theirs.body.id as string}`).set(cookie(both, FIVE_DAYS))).status).toBe(404);

    const publish = await request(server).post(`${MEDIA}/${mine.body.id as string}/publish`).set(cookie(both, FIVE_DAYS)).send({});
    expect(publish.status).toBe(401);
  });
});

describe("the body readers take the cap too", () => {
  it("a 1 h admin cookie reaches the xlsx body read (a bad file is a 4xx that is not 401 or 403)", async () => {
    const uid = await member("xlsx-short", "admin");
    const res = await request(server)
      .post("/v1/admin/content/identifier/imports")
      .set(cookie(uid, 3600))
      .set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
      .send(Buffer.from("not a spreadsheet"));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect([401, 403]).not.toContain(res.status);
  });

  it("a 5-day cookie on the FAQ import and trip coverage readers is 401 even with a well-formed JSON body", async () => {
    const uid = await member("json-long", "admin");
    const faq = await request(server).post("/v1/admin/content/documents/faq/import").set(cookie(uid, FIVE_DAYS)).send({});
    const coverage = await request(server).post("/v1/admin/content/identifier/trip-coverage").set(cookie(uid, FIVE_DAYS)).send({});
    const community = await request(server).post("/v1/admin/content/documents/aviation-community/import").set(cookie(uid, FIVE_DAYS)).send({});
    expect([faq.status, coverage.status, community.status]).toEqual([401, 401, 401]);
  });
});
