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
import { fakeReference } from "../src/purchases/fake-store-verifier.js";
import { MIN_ROUND_MS } from "../src/rounds/rounds.service.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { clearRoles, demoPrincipal, seedAdmins, seedRole } from "./roles-helpers.js";
import { DEMO_PASS_MONTHLY, DEMO_PASS_YEARLY, seedDemoProducts } from "./store-helpers.js";
import { emulatorSessionCookie, emulatorToken, guestToken, linkedToken } from "./tokens.js";
import { factsFor, issueRound } from "./trip-helpers.js";

// docs/plans/staff-grants.md S3 + amendments B2-B7, B9, B10: POST /v1/admin/players/{principal}/grants/pass against the real app and database.

const STAFF = "staff";
const staff = { Authorization: `Bearer ${emulatorToken(STAFF)}` };
const photographerUid = `pg-photo-${randomUUID()}`;
const urlFor = (principal: string) => `/v1/admin/players/${encodeURIComponent(principal)}/grants/pass`;
const REASON = "Goodwill Pass after the store outage ticket 4712";
const DAY_MS = 86_400_000;
const DAY = 86_400;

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
  await seedDemoProducts(sql);
  const config = {
    ...loadConfig(process.env),
    storeVerifier: "fake" as const,
    rateLimitStore: "memory" as const,
    rateLimitAuthPerMin: 100_000,
    rateLimitPublicPerMin: 100_000,
    anonymousPlayers: true,
    guestCreatePerIpPerHour: 100_000,
  };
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

type Player = Awaited<ReturnType<typeof newPlayer>>;

/** A fresh player, linked to UGS so a mirror outbox row is written for every progress change. */
async function newPlayer(options: { guest?: boolean } = {}) {
  const uid = `pg-${randomUUID()}`;
  const auth = { Authorization: `Bearer ${options.guest ? guestToken(uid) : emulatorToken(uid)}` };
  const principal = demoPrincipal(uid);
  expect((await request(server).put("/v1/me").set(auth)).status).toBe(201);
  created.push(principal);
  await sql.query("INSERT INTO ugs_links (player_id, ugs_player_id, linked_at) VALUES ($1, $2, now())", [principal, `ugs-${uid}`]);
  return { uid, auth, principal };
}

const inDays = (days: number) => new Date(Date.now() + days * DAY_MS).toISOString();
const grant = (principal: string, body: unknown, headers: Record<string, string> = staff) => request(server).post(urlFor(principal)).set(headers).send(body as object);
const row = async (principal: string) => (await sql.query("SELECT * FROM players WHERE id = $1", [principal])).rows[0];
const count = async (query: string, params: unknown[]) => (await sql.query(query, params)).rows[0].n as number;
const grantRows = (principal: string) => count("SELECT count(*)::int AS n FROM pass_grants WHERE player_id = $1", [principal]);
const auditRows = (principal: string) => count("SELECT count(*)::int AS n FROM admin_audit WHERE action = 'pass_grant' AND target = $1", [principal]);
const until = async (principal: string) => (await row(principal)).first_class_until as Date | null;

async function entitlements(player: Player) {
  const res = await request(server).get("/v1/me/entitlements").set(player.auth);
  expect(res.status).toBe(200);
  return res.body as { commerceToken: string; firstClassPass: boolean; firstClassUntil: string | null; productId: string | null };
}

/** A paid Pass through the fake store; returns the response. */
async function buyPass(player: Player, productId: string, days: number) {
  const { commerceToken } = await entitlements(player);
  const start = Math.floor(Date.now() / 1000);
  const ref = fakeReference({ productId, token: commerceToken, purchasedAtSec: start, expiresAtSec: start + days * DAY });
  const res = await request(server).post("/v1/purchases").set(player.auth).send({ store: "apple", productId, transactionId: ref });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res;
}

async function bankRound(player: Player) {
  const issued = await issueRound(server, player.auth);
  expect(issued.status, JSON.stringify(issued.body)).toBe(201);
  await sql.query("UPDATE rounds SET issued_at = issued_at - ($1::int * interval '1 millisecond') WHERE player_id = $2 AND status = 'open'", [MIN_ROUND_MS * 2, player.principal]);
  const res = await request(server)
    .post(`/v1/rounds/${issued.body.round.roundId}/result`)
    .set(player.auth)
    .send({ finished: true, errorCount: 0, usedHint: false, timeRemainingFraction: 0.9, ...factsFor("atc-match") });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

describe("access and shape", () => {
  it("401 without a token; 403 for a player and for a photographer; nothing written", async () => {
    const target = await newPlayer();
    const body = { endsAt: inDays(5), reason: REASON };
    expect((await request(server).post(urlFor(target.principal)).send(body)).status).toBe(401);
    expect((await grant(target.principal, body, target.auth)).status).toBe(403);
    const photo = await grant(target.principal, body, { Authorization: `Bearer ${emulatorToken(photographerUid)}` });
    expect(photo.status).toBe(403);
    expect(photo.body.error.code).toBe("forbidden");
    expect(await grantRows(target.principal)).toBe(0);
    expect((await row(target.principal)).version).toBe(1);
  });

  it("400 for an unknown key, a wrong type, a date without an offset and a bad principal; 422 for missing endsAt, a missing or long reason and a past endsAt", async () => {
    const target = await newPlayer();
    for (const bad of [
      { endsAt: inDays(5), reason: REASON, extra: 1 },
      { endsAt: 5, reason: REASON },
      { endsAt: "2999-01-01", reason: REASON },
      { endsAt: "2999-01-01T00:00:00", reason: REASON },
      { endsAt: inDays(5), reason: 7 },
    ]) {
      const res = await grant(target.principal, bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error.code).toBe("invalid_request");
    }
    expect((await grant("not-a-principal", { endsAt: inDays(5), reason: REASON })).status).toBe(400);
    for (const [bad, code] of [
      [{ reason: REASON }, "end_date_required"],
      [{ endsAt: inDays(5) }, "reason_required"],
      [{ endsAt: inDays(5), reason: "  " }, "reason_required"],
      [{ endsAt: inDays(5), reason: "x".repeat(501) }, "reason_invalid"],
      [{ endsAt: inDays(-1), reason: REASON }, "end_date_not_future"],
      [{ endsAt: new Date(Date.now() - 1000).toISOString(), reason: REASON }, "end_date_not_future"],
    ] as const) {
      const res = await grant(target.principal, bad);
      expect(res.status, JSON.stringify(bad).slice(0, 70)).toBe(422);
      expect(res.body.error.code).toBe(code);
    }
    expect(await grantRows(target.principal)).toBe(0);
    expect((await row(target.principal)).version).toBe(1);
  });

  it("an unknown player is 404 (even with a past endsAt) and 422 with a bad reason", async () => {
    const stranger = demoPrincipal(`pg-missing-${randomUUID()}`);
    expect((await grant(stranger, { endsAt: inDays(5), reason: REASON })).body.error.code).toBe("player_not_found");
    const past = await grant(stranger, { endsAt: inDays(-5), reason: REASON });
    expect(past.status).toBe(404);
    const blank = await grant(stranger, { endsAt: inDays(5), reason: "" });
    expect(blank.status).toBe(422);
    expect(blank.body.error.code).toBe("reason_required");
  });

  it("works with a Firebase session cookie (24 h cap applies)", async () => {
    const target = await newPlayer();
    const res = await grant(target.principal, { endsAt: inDays(5), reason: REASON }, { Authorization: `Bearer ${emulatorSessionCookie(STAFF, "demo-airplane-games", "password", { lifetimeSeconds: 3600 })}` });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const long = await grant(target.principal, { endsAt: inDays(9), reason: REASON }, { Authorization: `Bearer ${emulatorSessionCookie(STAFF)}` });
    expect([401, 403]).toContain(long.status);
    expect(await grantRows(target.principal)).toBe(1);
  });
});

describe("the grant", () => {
  it("on a player with no Pass: entitlements show it, one grant row, one audit row without the reason, +1 version, no Miles, hints or SP, a mirror row at the new version", async () => {
    const target = await newPlayer();
    const before = await row(target.principal);
    const ledgers = async () => [
      await count("SELECT count(*)::int AS n FROM miles_ledger WHERE player_id = $1", [target.principal]),
      await count("SELECT count(*)::int AS n FROM hint_ledger WHERE player_id = $1", [target.principal]),
    ];
    const ledgersBefore = await ledgers();
    const endsAt = inDays(30);

    const res = await grant(target.principal, { endsAt, reason: `  ${REASON}  ` });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      grantId: expect.any(Number),
      principal: target.principal,
      firstClassUntil: endsAt,
      previousUntil: null,
      version: before.version + 1,
      createdAt: expect.stringMatching(/Z$/),
    });

    const after = await row(target.principal);
    expect(after.version).toBe(before.version + 1);
    expect(after.logbook_version).toBe(before.logbook_version);
    expect(after.miles).toBe(before.miles);
    expect(after.hints).toBe(before.hints);
    expect(after.status_points).toBe(before.status_points);
    expect(await ledgers()).toEqual(ledgersBefore);

    const ent = await entitlements(target);
    expect(ent).toMatchObject({ firstClassPass: true, firstClassUntil: endsAt, productId: null });

    const grants = (await sql.query("SELECT * FROM pass_grants WHERE player_id = $1", [target.principal])).rows;
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ id: String(res.body.grantId), previous_until: null, reason: REASON, actor: demoPrincipal(STAFF) });
    expect(grants[0].ends_at.toISOString()).toBe(endsAt);

    const audit = (await sql.query("SELECT * FROM admin_audit WHERE action = 'pass_grant' AND target = $1", [target.principal])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].actor).toBe(demoPrincipal(STAFF));
    expect(audit[0].detail).toEqual({ grantId: res.body.grantId, endsAt, previousUntil: null, firstClassUntil: endsAt, reasonLength: REASON.length });
    expect(JSON.stringify(audit[0].detail)).not.toContain("Goodwill");

    expect((await sql.query("SELECT version FROM ugs_mirror_outbox WHERE player_id = $1", [target.principal])).rows[0].version).toBe(after.version);
  });

  it("an endsAt at or before the paid end is 409 pass_not_extended and the paid window is never cut; one beyond extends it; a replay is 409", async () => {
    const target = await newPlayer();
    await buyPass(target, DEMO_PASS_MONTHLY, 30);
    const paid = (await until(target.principal)) as Date;
    expect(paid).toBeInstanceOf(Date);
    const before = await row(target.principal);

    for (const endsAt of [new Date(paid.getTime() - DAY_MS).toISOString(), paid.toISOString()]) {
      const res = await grant(target.principal, { endsAt, reason: REASON });
      expect(res.status, endsAt).toBe(409);
      expect(res.body.error.code).toBe("pass_not_extended");
    }
    expect(await grantRows(target.principal)).toBe(0);
    expect(await auditRows(target.principal)).toBe(0);
    expect(await row(target.principal)).toEqual(before);

    const longer = new Date(paid.getTime() + 20 * DAY_MS).toISOString();
    const ok = await grant(target.principal, { endsAt: longer, reason: REASON });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ firstClassUntil: longer, previousUntil: paid.toISOString(), version: before.version + 1 });
    expect((await entitlements(target)).firstClassUntil).toBe(longer);

    const replay = await grant(target.principal, { endsAt: longer, reason: REASON });
    expect(replay.status).toBe(409);
    expect(await grantRows(target.principal)).toBe(1);
  });

  it("a guest is 409 grant_target_guest, nothing written; after the link the same player gets 200", async () => {
    const guest = await newPlayer({ guest: true });
    expect((await row(guest.principal)).anonymous_since).not.toBeNull();
    const refused = await grant(guest.principal, { endsAt: inDays(5), reason: REASON });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("grant_target_guest");
    expect(await grantRows(guest.principal)).toBe(0);
    expect((await row(guest.principal)).version).toBe(1);
    expect((await request(server).put("/v1/me").set({ Authorization: `Bearer ${linkedToken(guest.uid)}` })).status).toBe(200);
    expect((await grant(guest.principal, { endsAt: inDays(5), reason: REASON })).status).toBe(200);
  });

  it("DELETE /v1/me removes the grant rows with the player; the audit rows stay", async () => {
    const target = await newPlayer();
    expect((await grant(target.principal, { endsAt: inDays(5), reason: REASON })).status).toBe(200);
    expect(await grantRows(target.principal)).toBe(1);
    expect((await request(server).delete("/v1/me").set(target.auth)).status).toBe(204);
    expect(await grantRows(target.principal)).toBe(0);
    expect(await auditRows(target.principal)).toBe(1);
  });
});

describe("recompute with purchases (B7)", () => {
  it("a later, shorter store purchase keeps the grant; a longer paid purchase takes over", async () => {
    const target = await newPlayer();
    const long = inDays(120);
    expect((await grant(target.principal, { endsAt: long, reason: REASON })).status).toBe(200);
    await buyPass(target, DEMO_PASS_MONTHLY, 30);
    expect((await until(target.principal))?.toISOString()).toBe(long);

    const other = await newPlayer();
    const short = inDays(10);
    expect((await grant(other.principal, { endsAt: short, reason: REASON })).status).toBe(200);
    await buyPass(other, DEMO_PASS_YEARLY, 365);
    const paid = (await until(other.principal)) as Date;
    expect(paid.getTime()).toBeGreaterThan(Date.parse(short));
    expect(paid.getTime()).toBeGreaterThan(Date.now() + 300 * DAY_MS);
  });

  it("an older, past grant does not reopen a window or move first_class_until", async () => {
    const target = await newPlayer();
    await sql.query(
      "INSERT INTO pass_grants (player_id, ends_at, previous_until, reason, actor, created_at) VALUES ($1, now() - interval '5 days', NULL, 'old', 'test', now() - interval '10 days')",
      [target.principal],
    );
    expect(await until(target.principal)).toBeNull();
    expect(await entitlements(target)).toMatchObject({ firstClassPass: false, firstClassUntil: null, productId: null });
    // A paid Pass later ends where the paid Pass ends, never at the old grant.
    await buyPass(target, DEMO_PASS_MONTHLY, 30);
    const paid = (await until(target.principal)) as Date;
    expect(paid.getTime()).toBeGreaterThan(Date.now() + 25 * DAY_MS);
    expect((await entitlements(target)).productId).toBe(DEMO_PASS_MONTHLY);
  });

  it("when the paid subscription is refunded or expires while a grant is active, the Pass stays and productId is null", async () => {
    for (const lapse of ["revoked", "expired"]) {
      const target = await newPlayer();
      await buyPass(target, DEMO_PASS_MONTHLY, 30);
      const paid = (await until(target.principal)) as Date;
      const endsAt = new Date(paid.getTime() + 20 * DAY_MS).toISOString();
      expect((await grant(target.principal, { endsAt, reason: REASON })).status).toBe(200);
      await sql.query("UPDATE store_subscriptions SET status = $2, expires_at = LEAST(expires_at, now() - interval '1 day') WHERE player_id = $1", [target.principal, lapse]);
      expect(await entitlements(target), lapse).toMatchObject({ firstClassPass: true, firstClassUntil: endsAt, productId: null });
      // The next write that recomputes keeps the grant, even with no live subscription left.
      const later = new Date(Date.parse(endsAt) + 5 * DAY_MS).toISOString();
      const again = await grant(target.principal, { endsAt: later, reason: REASON });
      expect(again.body, lapse).toMatchObject({ firstClassUntil: later, previousUntil: endsAt });
    }
  });
});

describe("domain", () => {
  it("a Round banked under a granted Pass reports firstClassPass and the +50% award", async () => {
    const granted = await newPlayer();
    const control = await newPlayer();
    expect((await grant(granted.principal, { endsAt: inDays(5), reason: REASON })).status).toBe(200);
    const withPass = await bankRound(granted);
    const without = await bankRound(control);
    expect(withPass.award.firstClassPass).toBe(true);
    expect(without.award.firstClassPass).toBe(false);
    expect(withPass.award.statusPoints).toBe(Math.round(without.award.statusPoints * 1.5));
    expect(withPass.award.miles).toBe(Math.round(without.award.miles * 1.5));
  });
});

describe("races", () => {
  it("two Pass grants race: each is 200 or 409, the final first_class_until is the later end, the version rose once per 200", async () => {
    const target = await newPlayer();
    const before = await row(target.principal);
    const [short, long] = [inDays(30), inDays(60)];
    const replies = await Promise.all([short, long].map((endsAt) => grant(target.principal, { endsAt, reason: REASON })));
    for (const reply of replies) {
      expect([200, 409], JSON.stringify(reply.body)).toContain(reply.status);
      if (reply.status === 409) expect(reply.body.error.code).toBe("pass_not_extended");
    }
    const wins = replies.filter((r) => r.status === 200).length;
    expect(replies[1]?.status).toBe(200);
    expect((await until(target.principal))?.toISOString()).toBe(long);
    expect(await grantRows(target.principal)).toBe(wins);
    expect(await auditRows(target.principal)).toBe(wins);
    expect((await row(target.principal)).version).toBe(before.version + wins);
  });
});
