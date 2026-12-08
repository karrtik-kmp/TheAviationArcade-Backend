import { randomUUID } from "node:crypto";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { FIREBASE_ACCOUNTS } from "../src/accounts/firebase-accounts.js";
import type { FirebaseAccounts, SessionStateResult } from "../src/accounts/firebase-accounts.js";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { APP_CONFIG, loadConfig } from "../src/config/config.module.js";
import { insertDocument } from "../src/content/documents/document-store.js";
import { buildFieldAwardsBody } from "../src/content/documents/documents.js";
import { DatabaseService } from "../src/database/database.module.js";
import { MIN_ROUND_MS } from "../src/rounds/rounds.service.js";
import { demoPrincipal, seedAdmins, seedRole } from "./roles-helpers.js";
import { emulatorSessionCookie, emulatorToken } from "./tokens.js";
import { factsFor, newKey, openBody } from "./trip-helpers.js";

// T14 (docs/plans/player-search.md): GET /v1/admin/players/{principal}/awards. The staff read must be the player's own Logbook
// sections, built by the same code (logbook-load.ts), so every comparison is against GET /v1/me/logbook for the same player.

const staff = { Authorization: `Bearer ${emulatorToken("staff")}` };

// Session cookies are checked for revocation against Firebase; a fake that never revokes stands in (as in session-cap.e2e.test.ts).
class FakeAccounts implements FirebaseAccounts {
  async ensureEmailVerified(): Promise<{ kind: "not_configured" }> {
    return { kind: "not_configured" };
  }
  async lookupSessionState(): Promise<SessionStateResult> {
    return { kind: "found", disabled: false, validSince: undefined };
  }
}

let app: NestExpressApplication;
let demoApp: NestExpressApplication | undefined;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let sql: pg.Pool;
const created: string[] = [];

const awardsUrl = (principal: string) => `/v1/admin/players/${encodeURIComponent(principal)}/awards`;
const staffAwards = (principal: string) => request(server).get(awardsUrl(principal)).set(staff);

async function removeTestVersions() {
  const client = await sql.connect();
  try {
    await client.query("BEGIN");
    await client.query("ALTER TABLE content_documents DISABLE TRIGGER content_documents_immutable");
    await client.query("DELETE FROM content_documents WHERE version > 1");
    await client.query("ALTER TABLE content_documents ENABLE TRIGGER content_documents_immutable");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await removeTestVersions();
  await seedAdmins(sql, "staff");
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(FIREBASE_ACCOUNTS).useValue(new FakeAccounts()).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();
});

afterEach(() => removeTestVersions());

afterAll(async () => {
  await removeTestVersions();
  await sql.query("DELETE FROM players WHERE id = ANY($1::text[])", [created]);
  await demoApp?.close();
  await app.close();
  await sql.end();
});

type Player = Awaited<ReturnType<typeof newPlayer>>;

async function newPlayer() {
  const uid = `pa-${randomUUID()}`;
  const auth = { Authorization: `Bearer ${emulatorToken(uid)}` };
  expect((await request(server).put("/v1/me").set(auth)).status).toBe(201);
  const principal = demoPrincipal(uid);
  created.push(principal);
  return { uid, auth, principal };
}

/** One finished Trip: ten correct atc-match Rounds, completed. */
async function completedTrip(p: Player) {
  const opened = await request(server).post("/v1/trips").set(p.auth).set("Idempotency-Key", newKey()).send(openBody("atc-match"));
  expect(opened.status, JSON.stringify(opened.body)).toBe(201);
  const tripId = opened.body.trip.tripId as string;
  for (let i = 0; i < 10; i += 1) {
    const issued = await request(server).post("/v1/rounds").set(p.auth).send({ tripId });
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    const roundId = issued.body.round.roundId as string;
    await sql.query("UPDATE rounds SET issued_at = issued_at - ($1::int * interval '1 millisecond') WHERE id = $2", [MIN_ROUND_MS * 2, roundId]);
    const res = await request(server)
      .post(`/v1/rounds/${roundId}/result`)
      .set(p.auth)
      .send({ finished: true, errorCount: 0, usedHint: false, timeRemainingFraction: 0.9, ...factsFor("atc-match") });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }
  expect((await request(server).post(`/v1/trips/${tripId}/complete`).set(p.auth)).status).toBe(200);
}

const myLogbook = async (p: Player) => (await request(server).get("/v1/me/logbook").set(p.auth)).body.logbook;
const snapshot = async (principal: string) =>
  (
    await sql.query(
      `SELECT version, logbook_version, updated_at, xmin::text AS xmin,
              (SELECT count(*)::int FROM player_field_awards WHERE player_id = $1) AS awards,
              (SELECT count(*)::int FROM player_clipper_cards WHERE player_id = $1) AS cards,
              (SELECT count(*)::int FROM admin_audit) AS audit
         FROM players WHERE id = $1`,
      [principal],
    )
  ).rows[0];

describe("access and validation", () => {
  it("401 without a token, 403 for a player, 400 for a bad principal or any query, 404 for an unknown player", async () => {
    const p = await newPlayer();
    expect((await request(server).get(awardsUrl(p.principal))).status).toBe(401);
    expect((await request(server).get(awardsUrl(p.principal)).set(p.auth)).status).toBe(403);
    expect((await request(server).get("/v1/admin/players/not-a-principal/awards").set(staff)).status).toBe(400);
    expect((await request(server).get(awardsUrl("firebase:another-project:uid-1")).set(staff)).status).toBe(400);
    expect((await request(server).get(`${awardsUrl(p.principal)}?x=1`).set(staff)).status).toBe(400);
    const unknown = await staffAwards(demoPrincipal(`pa-none-${randomUUID()}`));
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe("player_not_found");
  });

  it("a deleted player is 404", async () => {
    const p = await newPlayer();
    await sql.query("DELETE FROM players WHERE id = $1", [p.principal]);
    expect((await staffAwards(p.principal)).status).toBe(404);
  });

  it("a session cookie of at most 24 h is 200 for staff", async () => {
    const p = await newPlayer();
    const cookie = { Authorization: `Bearer ${emulatorSessionCookie("staff", "demo-airplane-games", "password", { lifetimeSeconds: 3600 })}` };
    expect((await request(server).get(awardsUrl(p.principal)).set(cookie)).status).toBe(200);
  });

  it("the demo account is 403 even with an active admin row", async () => {
    const p = await newPlayer();
    const uid = `pa-demo-${randomUUID()}`;
    const demo = demoPrincipal(uid);
    await seedRole(sql, demo, "admin");
    try {
      const config = { ...loadConfig(process.env), demoPrincipal: demo };
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(APP_CONFIG).useValue(config).compile();
      demoApp = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
      configureApp(demoApp);
      await demoApp.listen(0, "127.0.0.1");
      const res = await request(demoApp.getHttpServer()).get(awardsUrl(p.principal)).set({ Authorization: `Bearer ${emulatorToken(uid)}` });
      expect(res.status).toBe(403);
    } finally {
      await sql.query("DELETE FROM account_roles WHERE principal = $1", [demo]);
    }
  });

  it("a photographer is 403", async () => {
    const uid = `pa-photo-${randomUUID()}`;
    await seedRole(sql, demoPrincipal(uid), "photographer");
    const res = await request(server).get(awardsUrl(demoPrincipal(uid))).set({ Authorization: `Bearer ${emulatorToken(uid)}` });
    expect(res.status).toBe(403);
    await sql.query("DELETE FROM account_roles WHERE principal = $1", [demoPrincipal(uid)]);
  });
});

describe("the awards read", () => {
  it("an empty player returns no Cards and 28 unearned awards, under no-store", async () => {
    const p = await newPlayer();
    const res = await staffAwards(p.principal);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(Object.keys(res.body).sort()).toEqual(["anonymous", "callsign", "clipperCards", "fieldAwards", "logbookVersion", "principal"]);
    expect(res.body).toMatchObject({ principal: p.principal, callsign: null, anonymous: false, logbookVersion: 1, clipperCards: [] });
    expect(res.body.fieldAwards).toMatchObject({ earned: 0, total: 28 });
    expect(res.body.fieldAwards.awards).toHaveLength(28);
    for (const a of res.body.fieldAwards.awards) expect(a).toMatchObject({ earned: false, earnedAt: null });
  });

  it("a guest works, and so does a player without a Callsign", async () => {
    const g = await newPlayer();
    await sql.query("UPDATE players SET anonymous_since = now() WHERE id = $1", [g.principal]); // a guest is an ordinary row with this set
    const res = await staffAwards(g.principal);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ anonymous: true, callsign: null });
  });

  it("carries the Callsign", async () => {
    const p = await newPlayer();
    await sql.query("UPDATE players SET callsign = $2, callsign_claimed_at = now() WHERE id = $1", [p.principal, `PA${Math.random().toString(36).slice(2, 8).toUpperCase()}`]);
    expect((await staffAwards(p.principal)).body.callsign).toMatch(/^PA[A-Z0-9]{6}$/);
  });

  it("matches the player's own Logbook (Cards and awards), including a raised target", async () => {
    const p = await newPlayer();
    await completedTrip(p);
    const mine = await myLogbook(p);
    const admin = await staffAwards(p.principal);
    expect(admin.status).toBe(200);
    expect(admin.body.clipperCards).toEqual(mine.clipperCards);
    expect(admin.body.fieldAwards).toEqual(mine.fieldAwards);
    expect(admin.body.logbookVersion).toBe(mine.version);
    expect(admin.body.fieldAwards.earned).toBeGreaterThan(0);

    // A catalog bump (First Solo raised from 1 to 5) moves both views together; earned stays true.
    const v2 = buildFieldAwardsBody(2) as { awards: { id: string; target: number }[] };
    v2.awards.find((a) => a.id === "first-flight")!.target = 5;
    await insertDocument(app.get(DatabaseService).db, { name: "field-awards", version: 2, body: v2, createdBy: "test" });
    const mine2 = await myLogbook(p);
    const admin2 = await staffAwards(p.principal);
    expect(admin2.body.fieldAwards.catalogVersion).toBe(2);
    expect(admin2.body.fieldAwards).toEqual(mine2.fieldAwards);
    expect(admin2.body.fieldAwards.awards.find((a: { id: string }) => a.id === "first-flight")).toMatchObject({ target: 5, earned: true });
  });

  it("writes nothing and is idempotent", async () => {
    const p = await newPlayer();
    await completedTrip(p);
    const before = await snapshot(p.principal);
    const first = await staffAwards(p.principal);
    const second = await staffAwards(p.principal);
    expect(second.text).toBe(first.text);
    expect(await snapshot(p.principal)).toEqual(before);
  });
});
