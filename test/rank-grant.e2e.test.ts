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
import { MIN_ROUND_MS } from "../src/rounds/rounds.service.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { clearRoles, demoPrincipal, seedAdmins, seedRole } from "./roles-helpers.js";
import { emulatorSessionCookie, emulatorToken, guestToken, linkedToken } from "./tokens.js";
import { factsFor, issueRound } from "./trip-helpers.js";

// docs/plans/staff-grants.md S2 + amendments B2-B5, B8-B10: POST /v1/admin/players/{principal}/grants/rank against the real app and database.

const STAFF = "staff";
const staff = { Authorization: `Bearer ${emulatorToken(STAFF)}` };
const photographerUid = `rg-photo-${randomUUID()}`;
const urlFor = (principal: string) => `/v1/admin/players/${encodeURIComponent(principal)}/grants/rank`;
const REASON = "Compensation for the lost progress ticket 4711";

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

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await seedAdmins(sql, STAFF);
  await seedRole(sql, demoPrincipal(photographerUid), "photographer");
  const config = { ...loadConfig(process.env), rateLimitStore: "memory" as const, rateLimitAuthPerMin: 100_000, rateLimitPublicPerMin: 100_000, anonymousPlayers: true, guestCreatePerIpPerHour: 100_000 };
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
  await sql.query("DELETE FROM players WHERE id = ANY($1::text[])", [created]);
  await frozenDelete(sql, "admin_audit", "target = ANY($1::text[])", [created]);
  await clearRoles(sql, demoPrincipal(photographerUid));
  await app.close();
  await sql.end();
});

/** A fresh player, linked to UGS so a mirror outbox row is written for every progress change. */
async function newPlayer(options: { guest?: boolean } = {}) {
  const uid = `rg-${randomUUID()}`;
  const auth = { Authorization: `Bearer ${options.guest ? guestToken(uid) : emulatorToken(uid)}` };
  const principal = demoPrincipal(uid);
  const res = await request(server).put("/v1/me").set(auth);
  expect(res.status).toBe(201);
  created.push(principal);
  await sql.query("INSERT INTO ugs_links (player_id, ugs_player_id, linked_at) VALUES ($1, $2, now())", [principal, `ugs-${uid}`]);
  return { uid, auth, principal };
}

const grant = (principal: string, body: unknown, headers: Record<string, string> = staff) => request(server).post(urlFor(principal)).set(headers).send(body as object);
const row = async (principal: string) => (await sql.query("SELECT * FROM players WHERE id = $1", [principal])).rows[0];
const count = async (query: string, params: unknown[]) => (await sql.query(query, params)).rows[0].n as number;
const grantRows = (principal: string) => count("SELECT count(*)::int AS n FROM rank_grants WHERE player_id = $1", [principal]);
const auditRows = (principal: string) => count("SELECT count(*)::int AS n FROM admin_audit WHERE action = 'rank_grant' AND target = $1", [principal]);

async function bankRound(player: { auth: Record<string, string>; principal: string }) {
  const issued = await issueRound(server, player.auth);
  expect(issued.status, JSON.stringify(issued.body)).toBe(201);
  await sql.query("UPDATE rounds SET issued_at = issued_at - ($1::int * interval '1 millisecond') WHERE player_id = $2 AND status = 'open'", [MIN_ROUND_MS * 2, player.principal]);
  return request(server)
    .post(`/v1/rounds/${issued.body.round.roundId}/result`)
    .set(player.auth)
    .send({ finished: true, errorCount: 0, usedHint: false, timeRemainingFraction: 0.9, ...factsFor("atc-match") });
}

describe("access and shape", () => {
  it("401 without a token; 403 for a player and for a photographer; nothing written", async () => {
    const target = await newPlayer();
    const body = { rank: "captain", reason: REASON };
    expect((await request(server).post(urlFor(target.principal)).send(body)).status).toBe(401);
    expect((await grant(target.principal, body, target.auth)).status).toBe(403);
    const photo = await grant(target.principal, body, { Authorization: `Bearer ${emulatorToken(photographerUid)}` });
    expect(photo.status).toBe(403);
    expect(photo.body.error.code).toBe("forbidden");
    expect(await grantRows(target.principal)).toBe(0);
    expect((await row(target.principal)).version).toBe(1);
  });

  it("400 for an unknown key, a bad or ungrantable rank, a wrong type and a bad principal; 422 for a missing, blank or long reason", async () => {
    const target = await newPlayer();
    for (const bad of [
      { rank: "captain", reason: REASON, extra: 1 },
      { rank: "trainee", reason: REASON },
      { rank: "admiral", reason: REASON },
      { reason: REASON },
      { rank: 3, reason: REASON },
      { rank: "captain", reason: 7 },
    ]) {
      const res = await grant(target.principal, bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error.code).toBe("invalid_request");
    }
    expect((await grant("not-a-principal", { rank: "captain", reason: REASON })).status).toBe(400);
    for (const [bad, code] of [
      [{ rank: "captain" }, "reason_required"],
      [{ rank: "captain", reason: "   " }, "reason_required"],
      [{ rank: "captain", reason: "x".repeat(501) }, "reason_invalid"],
    ] as const) {
      const res = await grant(target.principal, bad);
      expect(res.status, JSON.stringify(bad).slice(0, 60)).toBe(422);
      expect(res.body.error.code).toBe(code);
    }
    expect(await grantRows(target.principal)).toBe(0);
    // The longest accepted reason (500) passes.
    expect((await grant(target.principal, { rank: "first-officer", reason: "x".repeat(500) })).status).toBe(200);
  });

  it("an unknown player is 404, and an unknown player with a bad reason is 422 (the body is judged first)", async () => {
    const stranger = demoPrincipal(`rg-missing-${randomUUID()}`);
    const missing = await grant(stranger, { rank: "captain", reason: REASON });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("player_not_found");
    const blank = await grant(stranger, { rank: "captain", reason: "" });
    expect(blank.status).toBe(422);
    expect(blank.body.error.code).toBe("reason_required");
  });

  it("works with a Firebase session cookie", async () => {
    const target = await newPlayer();
    const res = await grant(target.principal, { rank: "first-officer", reason: REASON }, { Authorization: `Bearer ${emulatorSessionCookie(STAFF, "demo-airplane-games", "password", { lifetimeSeconds: 3600 })}` });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.toRank).toBe("first-officer");
    // A cookie that lives longer than 24 h carries no admin authority (docs/plans/admin-session-refresh.md P3): refused, nothing written.
    const long = await grant(target.principal, { rank: "captain", reason: REASON }, { Authorization: `Bearer ${emulatorSessionCookie(STAFF)}` });
    expect([401, 403]).toContain(long.status);
    expect(await grantRows(target.principal)).toBe(1);
  });
});

describe("the grant", () => {
  it("Captain from 0 SP lands on exactly 50,000: one grant row, one audit row naming the actor and no reason text, +1 version, nothing else moved", async () => {
    const target = await newPlayer();
    const other = await newPlayer();
    const beforeOther = await row(other.principal);
    const before = await row(target.principal);
    const counters = JSON.stringify((await sql.query("SELECT * FROM player_counters WHERE player_id = $1", [target.principal])).rows);

    const res = await grant(target.principal, { rank: "captain", reason: `  ${REASON}  ` });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      grantId: expect.any(Number),
      principal: target.principal,
      fromRank: "trainee",
      toRank: "captain",
      statusPointsGranted: 50_000,
      statusPoints: 50_000,
      version: before.version + 1,
      createdAt: expect.stringMatching(/Z$/),
    });

    const after = await row(target.principal);
    expect(after.status_points).toBe(50_000);
    expect(after.version).toBe(before.version + 1);
    expect(after.logbook_version).toBe(before.logbook_version);
    expect(after.miles).toBe(before.miles);
    expect(after.hints).toBe(before.hints);
    expect(after.active_rank).toBe(before.active_rank);
    expect(JSON.stringify((await sql.query("SELECT * FROM player_counters WHERE player_id = $1", [target.principal])).rows)).toBe(counters);
    expect(await count("SELECT count(*)::int AS n FROM rounds WHERE player_id = $1", [target.principal])).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM player_field_awards WHERE player_id = $1", [target.principal])).toBe(0);
    expect(await row(other.principal)).toEqual(beforeOther);

    const grants = (await sql.query("SELECT * FROM rank_grants WHERE player_id = $1", [target.principal])).rows;
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ id: String(res.body.grantId), from_rank: "trainee", to_rank: "captain", sp_delta: "50000", reason: REASON, actor: demoPrincipal(STAFF) });

    const audit = (await sql.query("SELECT * FROM admin_audit WHERE action = 'rank_grant' AND target = $1", [target.principal])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].actor).toBe(demoPrincipal(STAFF));
    expect(audit[0].detail).toEqual({ grantId: res.body.grantId, fromRank: "trainee", toRank: "captain", spDelta: 50_000, reasonLength: REASON.length });
    expect(JSON.stringify(audit[0].detail)).not.toContain("Compensation");

    // The progress read derives the rank from the Status Points.
    const progress = await request(server).get("/v1/me/progress").set(target.auth);
    expect(progress.body.progress).toMatchObject({ certifiedRank: "captain", statusPoints: 50_000, version: after.version });

    // A mirror outbox row is queued at the new version.
    expect((await sql.query("SELECT version FROM ugs_mirror_outbox WHERE player_id = $1", [target.principal])).rows[0].version).toBe(after.version);
  });

  it("from a partial total the delta is the gap to the threshold (fromRank is the Certified Rank)", async () => {
    const target = await newPlayer();
    await sql.query("UPDATE players SET status_points = 12000 WHERE id = $1", [target.principal]);
    const res = await grant(target.principal, { rank: "check-airman", reason: REASON });
    expect(res.body).toMatchObject({ fromRank: "first-officer", toRank: "check-airman", statusPointsGranted: 88_000, statusPoints: 100_000 });
  });

  it("at or below the current rank is 409 rank_not_higher: no row, no version bump, no outbox change; a replay is 409", async () => {
    const target = await newPlayer();
    expect((await grant(target.principal, { rank: "captain", reason: REASON })).status).toBe(200);
    const before = await row(target.principal);
    const outbox = (await sql.query("SELECT * FROM ugs_mirror_outbox WHERE player_id = $1", [target.principal])).rows[0];
    for (const rank of ["captain", "first-officer"]) {
      const res = await grant(target.principal, { rank, reason: REASON });
      expect(res.status, rank).toBe(409);
      expect(res.body.error.code).toBe("rank_not_higher");
    }
    expect(await grantRows(target.principal)).toBe(1);
    expect(await auditRows(target.principal)).toBe(1);
    expect(await row(target.principal)).toEqual(before);
    expect((await sql.query("SELECT * FROM ugs_mirror_outbox WHERE player_id = $1", [target.principal])).rows[0]).toEqual(outbox);
  });

  it("a guest may get a rank grant; after the link the same player can too", async () => {
    const guest = await newPlayer({ guest: true });
    expect((await row(guest.principal)).anonymous_since).not.toBeNull();
    const res = await grant(guest.principal, { rank: "first-officer", reason: REASON });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.statusPoints).toBe(10_000);
    expect((await request(server).put("/v1/me").set({ Authorization: `Bearer ${linkedToken(guest.uid)}` })).status).toBe(200);
    expect((await grant(guest.principal, { rank: "captain", reason: REASON })).status).toBe(200);
  });

  it("DELETE /v1/me removes the grant rows with the player; the audit rows stay", async () => {
    const target = await newPlayer();
    expect((await grant(target.principal, { rank: "captain", reason: REASON })).status).toBe(200);
    expect(await grantRows(target.principal)).toBe(1);
    expect((await request(server).delete("/v1/me").set(target.auth)).status).toBe(204);
    expect(await grantRows(target.principal)).toBe(0);
    expect(await auditRows(target.principal)).toBe(1);
  });
});

describe("races", () => {
  it("two grants of the same rank give one 200 and one 409, one row and exactly +1 version", async () => {
    const target = await newPlayer();
    const before = await row(target.principal);
    const replies = await Promise.all([1, 2].map(() => grant(target.principal, { rank: "captain", reason: REASON })));
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(replies.find((r) => r.status === 409)?.body.error.code).toBe("rank_not_higher");
    expect(await grantRows(target.principal)).toBe(1);
    const after = await row(target.principal);
    expect(after.version).toBe(before.version + 1);
    expect(after.status_points).toBe(50_000);
  });

  it("a grant racing a Round bank: the final Status Points are the Round's plus the grant", async () => {
    const target = await newPlayer();
    const issued = await issueRound(server, target.auth);
    expect(issued.status).toBe(201);
    await sql.query("UPDATE rounds SET issued_at = issued_at - ($1::int * interval '1 millisecond') WHERE player_id = $2 AND status = 'open'", [MIN_ROUND_MS * 2, target.principal]);
    const [banked, granted] = await Promise.all([
      request(server)
        .post(`/v1/rounds/${issued.body.round.roundId}/result`)
        .set(target.auth)
        .send({ finished: true, errorCount: 0, usedHint: false, timeRemainingFraction: 0.9, ...factsFor("atc-match") }),
      // Chief Pilot from low Status Points is 200 in either order.
      grant(target.principal, { rank: "chief-pilot", reason: REASON }),
    ]);
    expect(banked.status, JSON.stringify(banked.body)).toBe(200);
    expect(granted.status, JSON.stringify(granted.body)).toBe(200);
    expect((await row(target.principal)).status_points).toBe(banked.body.award.statusPoints + granted.body.statusPointsGranted);
  });
});

describe("domain", () => {
  it("the next Round after a grant reports no false promotion", async () => {
    const target = await newPlayer();
    expect((await grant(target.principal, { rank: "first-officer", reason: REASON })).status).toBe(200);
    const res = await bankRound(target);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.promotion).toBeNull();
    expect(res.body.progress.certifiedRank).toBe("first-officer");
  });

  it("a Round that crosses the next threshold after a grant has promotedFrom equal to the granted rank", async () => {
    const target = await newPlayer();
    expect((await grant(target.principal, { rank: "captain", reason: REASON })).status).toBe(200);
    // Just under Check Airman, so any award crosses it.
    await sql.query("UPDATE players SET status_points = 99999 WHERE id = $1", [target.principal]);
    const res = await bankRound(target);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.promotion).toEqual({ from: "captain", to: "check-airman" });
    const stored = await sql.query("SELECT promoted_from, promoted_to FROM rounds WHERE player_id = $1", [target.principal]);
    expect(stored.rows[0]).toEqual({ promoted_from: "captain", promoted_to: "check-airman" });
  });
});
