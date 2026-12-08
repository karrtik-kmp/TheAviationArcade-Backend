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
import { clearRoles, demoPrincipal, seedAdmins, seedRole } from "./roles-helpers.js";
import { emulatorSessionCookie, emulatorToken } from "./tokens.js";

// T14 (docs/plans/player-search.md): GET /v1/admin/players?q= . Players are inserted directly so Callsigns are under the test's
// control. The e2e database is shared, so every Callsign carries a per-run tag and every query uses it.

const SEARCH = "/v1/admin/players";
const staff = { Authorization: `Bearer ${emulatorToken("staff")}` };
const TAG = `Q${Array.from({ length: 5 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join("")}`; // 6 letters
const PILOT = `${TAG}PILOT`;
const HIGH = `${TAG}HIGH`;
const OTHER = `Z${TAG}`;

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
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let demoApp: NestExpressApplication;
let sql: pg.Pool;
const created: string[] = [];
const extraRoles: string[] = [];

async function insertPlayer(uid: string, callsign: string | null, anonymous = false): Promise<string> {
  const principal = demoPrincipal(uid);
  await sql.query(
    `INSERT INTO players (id, created_at, updated_at, callsign, callsign_claimed_at, anonymous_since)
     VALUES ($1, now(), now(), $2, CASE WHEN $2::text IS NULL THEN NULL ELSE now() END, CASE WHEN $3::boolean THEN now() END)`,
    [principal, callsign, anonymous],
  );
  created.push(principal);
  return principal;
}

const search = (params: Record<string, string>, headers: Record<string, string> = staff) =>
  request(server).get(`${SEARCH}?${new URLSearchParams(params).toString()}`).set(headers);
const callsigns = (res: request.Response) => (res.body.players as { callsign: string }[]).map((p) => p.callsign);

let pilotPrincipal: string;
let guestNoCallsign: string;

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await seedAdmins(sql, "staff");
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(FIREBASE_ACCOUNTS).useValue(new FakeAccounts()).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();

  pilotPrincipal = await insertPlayer(`ps-pilot-${randomUUID()}`, PILOT);
  await insertPlayer(`ps-high-${randomUUID()}`, HIGH, true); // a guest that holds a Callsign
  await insertPlayer(`ps-bare-${randomUUID()}`, TAG);
  await insertPlayer(`ps-other-${randomUUID()}`, OTHER);
  guestNoCallsign = await insertPlayer(`ps-guest-${randomUUID()}`, null, true);
});

afterAll(async () => {
  await sql.query("DELETE FROM players WHERE id = ANY($1::text[])", [created]);
  await clearRoles(sql, ...extraRoles);
  await demoApp?.close();
  await app.close();
  await sql.end();
});

describe("access", () => {
  it("401 without a token; 403 for a player and a photographer; 200 for staff by Bearer token and by session cookie", async () => {
    const photographer = `ps-photo-${randomUUID()}`;
    extraRoles.push(demoPrincipal(photographer));
    await seedRole(sql, demoPrincipal(photographer), "photographer");
    expect((await request(server).get(`${SEARCH}?q=${TAG}`)).status).toBe(401);
    expect((await search({ q: TAG }, { Authorization: `Bearer ${emulatorToken("ps-nobody")}` })).status).toBe(403);
    expect((await search({ q: TAG }, { Authorization: `Bearer ${emulatorToken(photographer)}` })).status).toBe(403);
    expect((await search({ q: TAG })).status).toBe(200);
    const cookie = { Authorization: `Bearer ${emulatorSessionCookie("staff", "demo-airplane-games", "password", { lifetimeSeconds: 3600 })}` };
    expect((await search({ q: TAG }, cookie)).status).toBe(200);
  });

  it("the demo account is 403 even with an active admin row", async () => {
    const uid = `ps-demo-${randomUUID()}`;
    const demo = demoPrincipal(uid);
    extraRoles.push(demo);
    await seedRole(sql, demo, "admin");
    const config = { ...loadConfig(process.env), demoPrincipal: demo };
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(APP_CONFIG).useValue(config).compile();
    demoApp = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
    configureApp(demoApp);
    await demoApp.listen(0, "127.0.0.1");
    const h = { Authorization: `Bearer ${emulatorToken(uid)}` };
    expect((await request(demoApp.getHttpServer()).get(`${SEARCH}?q=${TAG}`).set(h)).status).toBe(403);
    expect((await request(demoApp.getHttpServer()).get(`${SEARCH}/${encodeURIComponent(pilotPrincipal)}/awards`).set(h)).status).toBe(403);
  });
});

describe("prefix search", () => {
  it("returns the matching rows in Callsign order, case-insensitively, and none outside the prefix", async () => {
    const res = await search({ q: TAG.toLowerCase() });
    expect(res.status).toBe(200);
    expect(callsigns(res)).toEqual([TAG, HIGH, PILOT]);
    expect(res.body.nextCursor).toBeNull();
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("a longer prefix narrows to one row", async () => {
    const res = await search({ q: `${TAG}P` });
    expect(callsigns(res)).toEqual([PILOT]);
  });

  it("each row has exactly four keys and no email appears anywhere in the response", async () => {
    const res = await search({ q: TAG });
    for (const row of res.body.players) expect(Object.keys(row).sort()).toEqual(["anonymous", "callsign", "createdAt", "principal"]);
    expect(Object.keys(res.body).sort()).toEqual(["nextCursor", "players"]);
    expect(res.text).not.toContain("@");
  });

  it("a guest that holds a Callsign appears with anonymous: true", async () => {
    const row = (await search({ q: HIGH })).body.players[0];
    expect(row).toMatchObject({ callsign: HIGH, anonymous: true });
    expect((await search({ q: PILOT })).body.players[0].anonymous).toBe(false);
  });

  it("pages with limit=2: no duplicates, no gaps, and a cursor under another q is 400", async () => {
    const first = await search({ q: TAG, limit: "2" });
    expect(callsigns(first)).toEqual([TAG, HIGH]);
    expect(typeof first.body.nextCursor).toBe("string");
    const second = await search({ q: TAG, limit: "2", cursor: first.body.nextCursor });
    expect(callsigns(second)).toEqual([PILOT]);
    expect(second.body.nextCursor).toBeNull();
    // The same q in another case shares cursors; another q does not.
    expect((await search({ q: TAG.toLowerCase(), limit: "2", cursor: first.body.nextCursor })).status).toBe(200);
    const other = await search({ q: `${TAG}P`, cursor: first.body.nextCursor });
    expect(other.status).toBe(400);
    expect(other.body.error.code).toBe("invalid_request");
  });

  it("a deleted player is gone and the freed Callsign belongs to its new owner", async () => {
    const callsign = `${TAG}DEL`;
    const old = await insertPlayer(`ps-del-${randomUUID()}`, callsign);
    await sql.query("DELETE FROM players WHERE id = $1", [old]);
    expect((await search({ q: old })).body.players).toEqual([]);
    const fresh = await insertPlayer(`ps-new-${randomUUID()}`, callsign);
    const res = await search({ q: callsign });
    expect(res.body.players.map((p: { principal: string }) => p.principal)).toEqual([fresh]);
  });
});

describe("exact principal", () => {
  it("finds a guest that has no Callsign, with nextCursor null", async () => {
    const res = await search({ q: guestNoCallsign });
    expect(res.status).toBe(200);
    expect(res.body.players).toEqual([{ principal: guestNoCallsign, callsign: null, anonymous: true, createdAt: expect.any(String) }]);
    expect(res.body.nextCursor).toBeNull();
  });

  it("an unknown principal of our project is 200 with an empty list; another project's is 400", async () => {
    const unknown = await search({ q: demoPrincipal(`ps-nobody-${randomUUID()}`) });
    expect(unknown.status).toBe(200);
    expect(unknown.body).toEqual({ players: [], nextCursor: null });
    expect((await search({ q: "firebase:another-project:uid-1" })).status).toBe(400);
  });

  it("a principal whose uid holds a colon, a slash or a control character is 400", async () => {
    for (const uid of ["a:b", "a/b", "a\u0001b"]) expect((await search({ q: demoPrincipal(uid) })).status, JSON.stringify(uid)).toBe(400);
  });

  it("the demo account is found by its principal like any other player", async () => {
    const demo = await insertPlayer(`ps-demofind-${randomUUID()}`, null);
    expect((await search({ q: demo })).body.players).toHaveLength(1);
  });
});

describe("bad requests", () => {
  it.each([
    ["an email", { q: "a@b.co" }],
    ["a bare uid", { q: "some-firebase-uid" }],
    ["a prefix under 3 characters", { q: "AC" }],
    ["a wildcard", { q: "ACE%" }],
    ["limit 0", { q: "ace", limit: "0" }],
    ["limit 101", { q: "ace", limit: "101" }],
    ["an unknown key", { q: "ace", email: "x" }],
    ["a malformed cursor", { q: "ace", cursor: "not-a-cursor" }],
  ])("%s is 400 invalid_request", async (_name, params) => {
    const res = await search(params);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("invalid_request");
  });

  it("no q, an empty q and a repeated q are 400", async () => {
    expect((await request(server).get(SEARCH).set(staff)).status).toBe(400);
    expect((await request(server).get(`${SEARCH}?q=`).set(staff)).status).toBe(400);
    expect((await request(server).get(`${SEARCH}?q=abc&q=abd`).set(staff)).status).toBe(400);
  });

  it("writes nothing: no audit row appears", async () => {
    const count = async () => (await sql.query("SELECT count(*)::int AS n FROM admin_audit")).rows[0].n as number;
    const before = await count();
    await search({ q: TAG });
    expect(await count()).toBe(before);
  });
});
