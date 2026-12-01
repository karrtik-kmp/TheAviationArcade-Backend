import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RoleStore } from "../src/accounts/role-store.js";
import { AdminRefreshCleanup } from "../src/admin-refresh/cleanup-worker.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { demoPrincipal, seedRole } from "./roles-helpers.js";
import { INTERNAL_KEY, buildApp, cleanFamilies, cookie, envelopeOf, hashOf, idToken, inDays, internal, newToken, newUid, registerFamily, rotate } from "./admin-refresh-helpers.js";
import type { Family, TestApp } from "./admin-refresh-helpers.js";

// docs/plans/admin-session-refresh.md Part 2 (R1 to R9) against the real Nest app and the test database. The internal routes are called
// over loopback with the internal key, as the Admin's server does.

const REGISTER = "/v1/me/admin-refresh-families";
const ROTATE = "/v1/internal/admin-refresh/rotate";
const ENVELOPE = "/v1/internal/admin-refresh/envelope";
const revokePath = (familyId: string) => `/v1/internal/admin-refresh/families/${familyId}/revoke`;

let sql: pg.Pool;
let main: TestApp;
let demoApp: TestApp;
const demoUid = newUid("ar-demo");
const principals: string[] = [];

const track = (uid: string): string => {
  const principal = demoPrincipal(uid);
  principals.push(principal);
  return principal;
};

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  main = await buildApp();
  demoApp = await buildApp({ demoPrincipal: demoPrincipal(demoUid) });
});

afterAll(async () => {
  await cleanFamilies(sql, principals);
  await sql.query("DELETE FROM account_roles WHERE principal = ANY($1::text[])", [principals]);
  await frozenDelete(sql, "admin_audit", "actor = ANY($1::text[]) OR target = ANY($1::text[])", [principals]);
  await sql.end();
  await main.app.close();
  await demoApp.app.close();
});

async function register(uid = newUid(), overrides: Parameters<typeof registerFamily>[1] = {}): Promise<Family> {
  track(uid);
  return registerFamily(main.server, { uid, ...overrides });
}

const familyRow = async (familyId: string) => (await sql.query("SELECT * FROM admin_refresh_families WHERE family_id = $1", [familyId])).rows[0];
const tokenRows = async (familyId: string) => (await sql.query("SELECT * FROM admin_refresh_tokens WHERE family_id = $1 ORDER BY created_at, state", [familyId])).rows;
const auditRows = async (principal: string) => (await sql.query("SELECT actor, action, detail FROM admin_audit WHERE target = $1 AND action = 'refresh_reuse'", [principal])).rows;
const seconds = (a: string | Date, b: string | Date) => Math.abs(new Date(a).getTime() - new Date(b).getTime()) / 1000;

describe("register: POST /v1/me/admin-refresh-families", () => {
  it("stores a family for a session cookie that lives exactly 24 hours, with the principal from the cookie", async () => {
    const uid = newUid();
    const principal = track(uid);
    const first = newToken();
    const familyId = randomUUID();
    const envelope = envelopeOf(300);
    const absoluteExpiresAt = inDays(10);
    const res = await request(main.server).post(REGISTER).set(cookie(uid, 86_400)).send({ familyId, tokenHash: first.hash, envelope, absoluteExpiresAt });
    expect(res.status).toBe(201);
    expect(res.body.familyId).toBe(familyId);
    expect(res.body.absoluteExpiresAt).toBe(absoluteExpiresAt);
    expect(seconds(res.body.idleExpiresAt, new Date(Date.now() + 2 * 86_400_000))).toBeLessThan(10);
    const row = await familyRow(familyId);
    expect(row.principal).toBe(principal);
    expect(row.state).toBe("active");
    expect(row.revoke_reason).toBeNull();
    expect(Buffer.from(envelope, "base64url").equals(row.envelope)).toBe(true);
    const tokens = await tokenRows(familyId);
    expect(tokens).toHaveLength(1);
    expect(tokens[0].state).toBe("current");
    expect(tokens[0].token_hash.toString("hex")).toBe(first.hash);
  });

  it("answers 401 to an ID token, a cookie over 24 hours, no bearer, and a cookie with the wrong shape of body is judged only after", async () => {
    const uid = newUid();
    track(uid);
    const body = { familyId: randomUUID(), tokenHash: newToken().hash, envelope: envelopeOf(), absoluteExpiresAt: inDays(3) };
    for (const auth of [idToken(uid), cookie(uid, 86_401), cookie(uid, 432_000)]) {
      const res = await request(main.server).post(REGISTER).set(auth).send(body);
      expect(res.status).toBe(401);
      expect(res.headers["www-authenticate"]).toBe("Bearer");
      expect(res.body.error.code).toBe("unauthorized");
    }
    expect((await request(main.server).post(REGISTER).send(body)).status).toBe(401);
    // A bad body with an ID token is still 401 (the credential is judged first).
    expect((await request(main.server).post(REGISTER).set(idToken(uid)).send({ nonsense: true })).status).toBe(401);
    expect(await familyRow(body.familyId)).toBeUndefined();
  });

  it("refuses a blocked account and the shared demo account with 403, writing nothing", async () => {
    const uid = newUid();
    const principal = track(uid);
    await seedRole(sql, principal, "photographer", "blocked");
    const body = { familyId: randomUUID(), tokenHash: newToken().hash, envelope: envelopeOf(), absoluteExpiresAt: inDays(3) };
    const blocked = await request(main.server).post(REGISTER).set(cookie(uid)).send(body);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe("forbidden");
    expect(await familyRow(body.familyId)).toBeUndefined();

    track(demoUid);
    const demo = await request(demoApp.server).post(REGISTER).set(cookie(demoUid)).send(body);
    expect(demo.status).toBe(403);
    expect(demo.body.error.code).toBe("forbidden");
    expect(await familyRow(body.familyId)).toBeUndefined();
    // The same account on the app without the demo setting is not refused for that reason.
    expect((await request(main.server).post(REGISTER).set(cookie(demoUid)).send(body)).status).toBe(201);
  });

  it("has strict bodies: every malformed field is 400 and nothing is stored", async () => {
    const uid = newUid();
    track(uid);
    const good = () => ({ familyId: randomUUID(), tokenHash: newToken().hash, envelope: envelopeOf(), absoluteExpiresAt: inDays(3) });
    const bad: [string, Record<string, unknown>][] = [
      ["extra field", { ...good(), principal: "firebase:demo-airplane-games:someone-else" }],
      ["uid in body", { ...good(), uid: "someone-else" }],
      ["missing field", (({ envelope: _e, ...rest }) => rest)(good())],
      ["bad uuid", { ...good(), familyId: "not-a-uuid" }],
      ["uppercase hex hash", { ...good(), tokenHash: newToken().hash.toUpperCase() }],
      ["short hash", { ...good(), tokenHash: "ab".repeat(31) }],
      ["padded envelope", { ...good(), envelope: "AAAA==" }],
      ["non-canonical envelope", { ...good(), envelope: "AB" }],
      ["standard base64 envelope", { ...good(), envelope: "a+b/" }],
      ["empty envelope", { ...good(), envelope: "" }],
      ["envelope of 4097 bytes", { ...good(), envelope: envelopeOf(4097) }],
      ["expiry without an offset", { ...good(), absoluteExpiresAt: "2099-01-01T00:00:00" }],
      ["expiry not a date", { ...good(), absoluteExpiresAt: "tomorrow" }],
      ["expiry in the past", { ...good(), absoluteExpiresAt: new Date(Date.now() - 60_000).toISOString() }],
      ["expiry past 14 days and 5 minutes", { ...good(), absoluteExpiresAt: new Date(Date.now() + 14 * 86_400_000 + 6 * 60_000).toISOString() }],
    ];
    for (const [label, body] of bad) {
      const res = await request(main.server).post(REGISTER).set(cookie(uid)).send(body);
      expect(res.status, label).toBe(400);
      expect(res.body.error.code, label).toBe("invalid_request");
      if (typeof body.familyId === "string" && /^[0-9a-f-]{36}$/.test(body.familyId)) expect(await familyRow(body.familyId), label).toBeUndefined();
    }
    // The edges are accepted: an envelope of exactly 4096 bytes, an expiry 14 days and 4 minutes out, an uppercase UUID (stored lower case).
    const upper = randomUUID().toUpperCase();
    const edge = await request(main.server)
      .post(REGISTER)
      .set(cookie(uid))
      .send({ familyId: upper, tokenHash: newToken().hash, envelope: envelopeOf(4096), absoluteExpiresAt: new Date(Date.now() + 14 * 86_400_000 + 4 * 60_000).toISOString() });
    expect(edge.status).toBe(201);
    expect(edge.body.familyId).toBe(upper.toLowerCase());
    expect((await familyRow(upper.toLowerCase())).family_id).toBe(upper.toLowerCase());
  });

  it("refuses a duplicate family id or token hash with 409 family_exists and keeps the first family intact", async () => {
    const family = await register();
    const dupFamily = await request(main.server)
      .post(REGISTER)
      .set(cookie(family.uid))
      .send({ familyId: family.familyId, tokenHash: newToken().hash, envelope: envelopeOf(), absoluteExpiresAt: inDays(3) });
    expect(dupFamily.status).toBe(409);
    expect(dupFamily.body.error.code).toBe("family_exists");
    const otherId = randomUUID();
    const dupHash = await request(main.server)
      .post(REGISTER)
      .set(cookie(family.uid))
      .send({ familyId: otherId, tokenHash: family.first.hash, envelope: envelopeOf(), absoluteExpiresAt: inDays(3) });
    expect(dupHash.status).toBe(409);
    expect(dupHash.body.error.code).toBe("family_exists");
    expect(await familyRow(otherId)).toBeUndefined();
    expect(await tokenRows(family.familyId)).toHaveLength(1);
  });

  it("sets idle to the earlier of now + 2 days and the absolute expiry", async () => {
    const soon = new Date(Date.now() + 3600_000).toISOString();
    const uid = newUid();
    track(uid);
    const res = await request(main.server)
      .post(REGISTER)
      .set(cookie(uid))
      .send({ familyId: randomUUID(), tokenHash: newToken().hash, envelope: envelopeOf(), absoluteExpiresAt: soon });
    expect(res.status).toBe(201);
    expect(res.body.idleExpiresAt).toBe(soon);
  });

  it("revokes the oldest active family as evicted when a principal passes 20, and touches nobody else's", async () => {
    const uid = newUid();
    const principal = track(uid);
    const other = await register();
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      const id = randomUUID();
      ids.push(id);
      await sql.query(
        `INSERT INTO admin_refresh_families (family_id, principal, envelope, state, absolute_expires_at, created_at, updated_at)
         VALUES ($1, $2, '\\x01', 'active', now() + interval '10 days', now() - interval '1 hour' + ($3 || ' minutes')::interval, now())`,
        [id, principal, String(i)],
      );
    }
    const res = await request(main.server)
      .post(REGISTER)
      .set(cookie(uid))
      .send({ familyId: randomUUID(), tokenHash: newToken().hash, envelope: envelopeOf(), absoluteExpiresAt: inDays(3) });
    expect(res.status).toBe(201);
    const states = (await sql.query("SELECT family_id, state, revoke_reason FROM admin_refresh_families WHERE principal = $1", [principal])).rows;
    expect(states).toHaveLength(21);
    const evicted = states.filter((row) => row.state === "revoked");
    expect(evicted.map((row) => row.family_id)).toEqual([ids[0]]);
    expect(evicted[0].revoke_reason).toBe("evicted");
    expect(states.filter((row) => row.state === "active")).toHaveLength(20);
    expect((await familyRow(other.familyId)).state).toBe("active");
  });

  it("does not count active families already past their absolute expiry toward the 20, so no live family is evicted for them", async () => {
    const uid = newUid();
    const principal = track(uid);
    const insert = (offset: string, absolute: string, minutes: number) =>
      sql.query(
        `INSERT INTO admin_refresh_families (family_id, principal, envelope, state, absolute_expires_at, created_at, updated_at)
         VALUES ($1, $2, '\\x01', 'active', ${absolute}, now() - interval '${offset}' + ($3 || ' minutes')::interval, now())`,
        [randomUUID(), principal, String(minutes)],
      );
    // 19 live families (the oldest), then 5 dead-but-active ones created later: counting the dead would push the total over the cap.
    for (let i = 0; i < 19; i++) await insert("3 hours", "now() + interval '10 days'", i);
    for (let i = 0; i < 5; i++) await insert("1 hour", "now() - interval '1 minute'", i);
    const res = await request(main.server)
      .post(REGISTER)
      .set(cookie(uid))
      .send({ familyId: randomUUID(), tokenHash: newToken().hash, envelope: envelopeOf(), absoluteExpiresAt: inDays(3) });
    expect(res.status).toBe(201);
    const rows = (await sql.query("SELECT state, revoke_reason FROM admin_refresh_families WHERE principal = $1", [principal])).rows;
    expect(rows).toHaveLength(25);
    expect(rows.filter((row) => row.revoke_reason === "evicted")).toHaveLength(0);
    expect(rows.filter((row) => row.state === "active")).toHaveLength(25);
  });
});

describe("rotate: POST /v1/internal/admin-refresh/rotate", () => {
  it("exchanges the current token for its successor and answers uid, family, envelope and both expiries", async () => {
    const family = await register(undefined, { envelope: envelopeOf(77) });
    const next = newToken();
    const res = await rotate(main.server, family.first.token, next.hash);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      uid: family.uid,
      familyId: family.familyId,
      envelope: family.envelope,
      idleExpiresAt: expect.any(String),
      absoluteExpiresAt: family.absoluteExpiresAt,
    });
    expect(seconds(res.body.idleExpiresAt, new Date(Date.now() + 2 * 86_400_000))).toBeLessThan(10);
    expect(res.headers["cache-control"]).toBe("no-store");
    const tokens = await tokenRows(family.familyId);
    expect(tokens).toHaveLength(2);
    const used = tokens.find((row) => row.state === "used");
    const current = tokens.find((row) => row.state === "current");
    expect(used.token_hash.toString("hex")).toBe(family.first.hash);
    expect(used.successor_hash.toString("hex")).toBe(next.hash);
    expect(used.used_at).toBeInstanceOf(Date);
    expect(current.token_hash.toString("hex")).toBe(next.hash);
    // The new token rotates in turn.
    const third = newToken();
    expect((await rotate(main.server, next.token, third.hash)).status).toBe(200);
  });

  it("answers parallel rotations with one successor hash identically and stores one successor row", async () => {
    const family = await register();
    const next = newToken();
    const results = await Promise.all(Array.from({ length: 6 }, () => rotate(main.server, family.first.token, next.hash)));
    expect(results.map((res) => res.status)).toEqual([200, 200, 200, 200, 200, 200]);
    for (const res of results) expect(res.body).toEqual(results[0]?.body);
    const tokens = await tokenRows(family.familyId);
    expect(tokens.map((row) => row.state).sort()).toEqual(["current", "used"]);
    expect((await familyRow(family.familyId)).state).toBe("active");
  });

  it("revokes the family on a repeat with a different successor hash, audits it, and the revocation survives the 401", async () => {
    const family = await register();
    expect((await rotate(main.server, family.first.token, newToken().hash)).status).toBe(200);
    const again = await rotate(main.server, family.first.token, newToken().hash);
    expect(again.status).toBe(401);
    expect(again.body.error.code).toBe("unauthorized");
    expect(again.body.reason).toBe("reused");
    const row = await familyRow(family.familyId);
    expect(row.state).toBe("revoked");
    expect(row.revoke_reason).toBe("reused");
    expect(row.revoked_at).toBeInstanceOf(Date);
    const audit = await auditRows(family.principal);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toEqual({ actor: "system:admin-refresh", action: "refresh_reuse", detail: { familyId: family.familyId } });
    // Every token of the family is now refused as revoked.
    const later = await rotate(main.server, family.first.token, newToken().hash);
    expect(later.status).toBe(401);
    expect(later.body.reason).toBe("revoked");
    expect(await auditRows(family.principal)).toHaveLength(1);
  });

  it("revokes the family on a repeat after the 60 second window, even with the same successor hash", async () => {
    const family = await register();
    const next = newToken();
    expect((await rotate(main.server, family.first.token, next.hash)).status).toBe(200);
    await sql.query("UPDATE admin_refresh_tokens SET used_at = now() - interval '61 seconds' WHERE family_id = $1 AND state = 'used'", [family.familyId]);
    const late = await rotate(main.server, family.first.token, next.hash);
    expect(late.status).toBe(401);
    expect(late.body.reason).toBe("reused");
    expect((await familyRow(family.familyId)).revoke_reason).toBe("reused");
    expect(await auditRows(family.principal)).toHaveLength(1);
  });

  it("still answers a repeat inside the window, up to 59 seconds after the first rotation", async () => {
    const family = await register();
    const next = newToken();
    const first = await rotate(main.server, family.first.token, next.hash);
    await sql.query("UPDATE admin_refresh_tokens SET used_at = now() - interval '59 seconds' WHERE family_id = $1 AND state = 'used'", [family.familyId]);
    const repeat = await rotate(main.server, family.first.token, next.hash);
    expect(repeat.status).toBe(200);
    expect(repeat.body).toEqual(first.body);
  });

  it("revokes the family on a repeat of an old token after its successor was rotated", async () => {
    const family = await register();
    const second = newToken();
    const third = newToken();
    expect((await rotate(main.server, family.first.token, second.hash)).status).toBe(200);
    expect((await rotate(main.server, second.token, third.hash)).status).toBe(200);
    const stale = await rotate(main.server, family.first.token, second.hash);
    expect(stale.status).toBe(401);
    expect(stale.body.reason).toBe("reused");
    expect((await familyRow(family.familyId)).revoke_reason).toBe("reused");
    // The newest token is refused too: the whole family ended.
    expect((await rotate(main.server, third.token, newToken().hash)).body.reason).toBe("revoked");
  });

  it("refuses a revoked family inside the window and leaves its reason alone", async () => {
    const family = await register();
    const next = newToken();
    expect((await rotate(main.server, family.first.token, next.hash)).status).toBe(200);
    expect((await request(main.server).post(revokePath(family.familyId)).set(internal())).status).toBe(204);
    const repeat = await rotate(main.server, family.first.token, next.hash);
    expect(repeat.status).toBe(401);
    expect(repeat.body.reason).toBe("revoked");
    const row = await familyRow(family.familyId);
    expect(row.revoke_reason).toBe("signed_out");
    expect(await auditRows(family.principal)).toHaveLength(0);
    expect((await rotate(main.server, next.token, newToken().hash)).body.reason).toBe("revoked");
  });

  it("refuses an idle-expired token without revoking, and an absolute-expired family", async () => {
    const idle = await register();
    await sql.query("UPDATE admin_refresh_tokens SET idle_expires_at = now() - interval '1 second' WHERE family_id = $1", [idle.familyId]);
    const idleRes = await rotate(main.server, idle.first.token, newToken().hash);
    expect(idleRes.status).toBe(401);
    expect(idleRes.body.reason).toBe("idle_expired");
    expect((await familyRow(idle.familyId)).state).toBe("active");
    expect(await tokenRows(idle.familyId)).toHaveLength(1);

    const absolute = await register();
    await sql.query(
      "UPDATE admin_refresh_families SET created_at = now() - interval '3 days', absolute_expires_at = now() - interval '1 second' WHERE family_id = $1",
      [absolute.familyId],
    );
    const absRes = await rotate(main.server, absolute.first.token, newToken().hash);
    expect(absRes.status).toBe(401);
    expect(absRes.body.reason).toBe("absolute_expired");
  });

  it("never sets idle past the absolute expiry", async () => {
    const soon = new Date(Date.now() + 30 * 60_000).toISOString();
    const family = await register(undefined, { absoluteExpiresAt: soon });
    const res = await rotate(main.server, family.first.token, newToken().hash);
    expect(res.status).toBe(200);
    expect(res.body.idleExpiresAt).toBe(soon);
    const [current] = (await tokenRows(family.familyId)).filter((row) => row.state === "current");
    expect(new Date(current.idle_expires_at).toISOString()).toBe(soon);
  });

  it("answers an unknown token with 401 unknown and revokes nothing", async () => {
    const family = await register();
    const res = await rotate(main.server, newToken().token, newToken().hash);
    expect(res.status).toBe(401);
    expect(res.body.reason).toBe("unknown");
    expect((await familyRow(family.familyId)).state).toBe("active");
  });

  it("answers a family of another Firebase project as unknown", async () => {
    const familyId = randomUUID();
    const token = newToken();
    const principal = `firebase:another-project:${newUid()}`;
    principals.push(principal);
    await sql.query(
      `INSERT INTO admin_refresh_families (family_id, principal, envelope, state, absolute_expires_at, created_at, updated_at)
       VALUES ($1, $2, '\\x01', 'active', now() + interval '3 days', now(), now())`,
      [familyId, principal],
    );
    await sql.query(
      "INSERT INTO admin_refresh_tokens (token_hash, family_id, state, idle_expires_at, created_at) VALUES ($1, $2, 'current', now() + interval '1 day', now())",
      [Buffer.from(token.hash, "hex"), familyId],
    );
    const res = await rotate(main.server, token.token, newToken().hash);
    expect(res.status).toBe(401);
    expect(res.body.reason).toBe("unknown");
  });

  it("treats a successor hash that already exists as reuse and ends the family", async () => {
    const victim = await register();
    const attacker = await register();
    const res = await rotate(main.server, attacker.first.token, victim.first.hash);
    expect(res.status).toBe(401);
    expect(res.body.reason).toBe("reused");
    expect((await familyRow(attacker.familyId)).revoke_reason).toBe("reused");
    expect((await familyRow(victim.familyId)).state).toBe("active");
  });

  it("is strict: a successor equal to the token's own hash, a malformed or non-canonical token, uppercase hex and extra fields are 400", async () => {
    const family = await register();
    const own = await rotate(main.server, family.first.token, hashOf(family.first.token));
    expect(own.status).toBe(400);
    expect(own.body.error.code).toBe("invalid_request");
    const hash = newToken().hash;
    // 43 characters whose last one has a non-zero spare bit: it decodes to the same 32 bytes as the all-A token, spelled differently.
    const nonCanonical = `${"A".repeat(42)}B`;
    for (const body of [
      { token: family.first.token.slice(0, 42), successorHash: hash },
      { token: `${family.first.token}A`, successorHash: hash },
      { token: `${family.first.token.slice(0, 42)}=`, successorHash: hash },
      { token: nonCanonical, successorHash: hash },
      { token: family.first.token, successorHash: hash.toUpperCase() },
      { token: family.first.token, successorHash: hash.slice(2) },
      { token: family.first.token, successorHash: hash, extra: 1 },
      { token: family.first.token },
    ]) {
      const res = await request(main.server).post(ROTATE).set(internal()).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await familyRow(family.familyId)).state).toBe("active");
    expect(await tokenRows(family.familyId)).toHaveLength(1);
  });
});

describe("update envelope: POST /v1/internal/admin-refresh/envelope", () => {
  it("replaces the envelope with the current token only, and rotate then answers the new one", async () => {
    const family = await register();
    const next = newToken();
    const replacement = envelopeOf(90);
    // The current token: accepted.
    expect((await request(main.server).post(ENVELOPE).set(internal()).send({ token: family.first.token, envelope: replacement })).status).toBe(204);
    expect(Buffer.from(replacement, "base64url").equals((await familyRow(family.familyId)).envelope)).toBe(true);
    const rotated = await rotate(main.server, family.first.token, next.hash);
    expect(rotated.body.envelope).toBe(replacement);
    // The used token: refused, nothing changes and nothing is revoked.
    const stale = await request(main.server).post(ENVELOPE).set(internal()).send({ token: family.first.token, envelope: envelopeOf(40) });
    expect(stale.status).toBe(401);
    expect(stale.body.reason).toBe("reused");
    expect(Buffer.from(replacement, "base64url").equals((await familyRow(family.familyId)).envelope)).toBe(true);
    expect((await familyRow(family.familyId)).state).toBe("active");
    // The successor is the current token now.
    expect((await request(main.server).post(ENVELOPE).set(internal()).send({ token: next.token, envelope: envelopeOf(41) })).status).toBe(204);
  });

  it("refuses an unknown token, a revoked family, an idle-expired token and an expired family, and bad bodies", async () => {
    const unknown = await request(main.server).post(ENVELOPE).set(internal()).send({ token: newToken().token, envelope: envelopeOf() });
    expect(unknown.status).toBe(401);
    expect(unknown.body.reason).toBe("unknown");

    const revoked = await register();
    await request(main.server).post(revokePath(revoked.familyId)).set(internal());
    const revokedRes = await request(main.server).post(ENVELOPE).set(internal()).send({ token: revoked.first.token, envelope: envelopeOf() });
    expect(revokedRes.status).toBe(401);
    expect(revokedRes.body.reason).toBe("revoked");

    const idle = await register();
    await sql.query("UPDATE admin_refresh_tokens SET idle_expires_at = now() - interval '1 second' WHERE family_id = $1", [idle.familyId]);
    expect((await request(main.server).post(ENVELOPE).set(internal()).send({ token: idle.first.token, envelope: envelopeOf() })).body.reason).toBe("idle_expired");

    const expired = await register();
    await sql.query("UPDATE admin_refresh_families SET created_at = now() - interval '2 days', absolute_expires_at = now() - interval '1 second' WHERE family_id = $1", [expired.familyId]);
    expect((await request(main.server).post(ENVELOPE).set(internal()).send({ token: expired.first.token, envelope: envelopeOf() })).body.reason).toBe("absolute_expired");

    const fine = await register();
    for (const body of [
      { token: fine.first.token, envelope: "" },
      { token: fine.first.token, envelope: envelopeOf(4097) },
      { token: fine.first.token, envelope: "AB" },
      { token: "short", envelope: envelopeOf() },
      { token: fine.first.token, envelope: envelopeOf(), extra: true },
    ]) {
      expect((await request(main.server).post(ENVELOPE).set(internal()).send(body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
  });
});

describe("revoke: POST /v1/internal/admin-refresh/families/:familyId/revoke", () => {
  it("signs a family out, idempotently, also for an unknown family", async () => {
    const family = await register();
    expect((await request(main.server).post(revokePath(family.familyId)).set(internal())).status).toBe(204);
    const row = await familyRow(family.familyId);
    expect(row.state).toBe("revoked");
    expect(row.revoke_reason).toBe("signed_out");
    expect((await request(main.server).post(revokePath(family.familyId)).set(internal())).status).toBe(204);
    expect((await familyRow(family.familyId)).revoked_at).toEqual(row.revoked_at);
    expect((await request(main.server).post(revokePath(randomUUID())).set(internal())).status).toBe(204);
    // A revoked family cannot be rotated.
    expect((await rotate(main.server, family.first.token, newToken().hash)).body.reason).toBe("revoked");
  });

  it("never overwrites a reuse revocation or an eviction", async () => {
    const family = await register();
    await rotate(main.server, family.first.token, newToken().hash);
    await rotate(main.server, family.first.token, newToken().hash); // reuse
    expect((await request(main.server).post(revokePath(family.familyId)).set(internal())).status).toBe(204);
    expect((await familyRow(family.familyId)).revoke_reason).toBe("reused");
  });

  it("rejects a malformed family id and a body", async () => {
    expect((await request(main.server).post(revokePath("not-a-uuid")).set(internal())).status).toBe(400);
    expect((await request(main.server).post(revokePath(randomUUID())).set(internal()).send({ reason: "x" })).status).toBe(400);
  });
});

describe("account changes end families (R7)", () => {
  async function admins() {
    const actorUid = newUid("ar-actor");
    const targetUid = newUid("ar-target");
    const actor = track(actorUid);
    const target = track(targetUid);
    await seedRole(sql, actor, "admin");
    await seedRole(sql, target, "admin");
    return { actor, target, targetUid };
  }

  it("revokes every active family of an admin whose admin role is revoked, as role_revoked, and no one else's", async () => {
    const { actor, target, targetUid } = await admins();
    const one = await register(targetUid);
    const two = await registerFamily(main.server, { uid: targetUid });
    const bystander = await register();
    const store = main.app.get(RoleStore);
    const outcome = await store.decide({ kind: "admin", principal: actor }, target, "admin", "revoke", 1, null);
    expect(outcome.ok).toBe(true);
    for (const id of [one.familyId, two.familyId]) {
      const row = await familyRow(id);
      expect(row.state).toBe("revoked");
      expect(row.revoke_reason).toBe("role_revoked");
    }
    expect((await familyRow(bystander.familyId)).state).toBe("active");
    expect((await rotate(main.server, one.first.token, newToken().hash)).body.reason).toBe("revoked");
  });

  it("does not touch families when a photographer role is revoked, or when a refused admin revoke changes nothing", async () => {
    const { actor, target, targetUid } = await admins();
    await seedRole(sql, target, "photographer");
    const family = await register(targetUid);
    const store = main.app.get(RoleStore);
    expect((await store.decide({ kind: "admin", principal: actor }, target, "photographer", "revoke", 1, null)).ok).toBe(true);
    expect((await familyRow(family.familyId)).state).toBe("active");
    // A stale revision is refused and writes nothing.
    expect((await store.decide({ kind: "admin", principal: actor }, target, "admin", "revoke", 99, null)).ok).toBe(false);
    expect((await familyRow(family.familyId)).state).toBe("active");
  });

  it("revokes the families of a blocked account as blocked, and unblocking does not bring them back", async () => {
    const actorUid = newUid("ar-actor");
    const actor = track(actorUid);
    await seedRole(sql, actor, "admin");
    const uid = newUid("ar-blocked");
    const principal = track(uid);
    await seedRole(sql, principal, "photographer");
    const family = await register(uid);
    const store = main.app.get(RoleStore);
    expect((await store.decide({ kind: "admin", principal: actor }, principal, "photographer", "revoke", 1, null)).ok).toBe(true);
    // revoke made the row `revoked` at revision 2; block it from there.
    const blocked = await store.setBlocked({ kind: "admin", principal: actor }, principal, "block", 2, null);
    expect(blocked.ok).toBe(true);
    const row = await familyRow(family.familyId);
    expect(row.state).toBe("revoked");
    expect(row.revoke_reason).toBe("blocked");
    expect((await store.setBlocked({ kind: "admin", principal: actor }, principal, "unblock", 3, null)).ok).toBe(true);
    expect((await familyRow(family.familyId)).state).toBe("revoked");
  });

  it("deletes every family (revoked ones too) when the account is deleted, with no player row", async () => {
    const uid = newUid("ar-del");
    const principal = track(uid);
    const other = await register();
    const active = await register(uid);
    const revoked = await registerFamily(main.server, { uid });
    await request(main.server).post(revokePath(revoked.familyId)).set(internal());
    expect((await sql.query("SELECT 1 FROM players WHERE id = $1", [principal])).rowCount).toBe(0);
    expect((await request(main.server).delete("/v1/me").set(idToken(uid))).status).toBe(204);
    expect(await familyRow(active.familyId)).toBeUndefined();
    expect(await familyRow(revoked.familyId)).toBeUndefined();
    expect(await tokenRows(active.familyId)).toHaveLength(0);
    expect((await familyRow(other.familyId)).state).toBe("active");
    // Idempotent.
    expect((await request(main.server).delete("/v1/me").set(idToken(uid))).status).toBe(204);
  });

  it("deletes the families of an account that has a player row too", async () => {
    const uid = newUid("ar-del2");
    const principal = track(uid);
    expect([200, 201]).toContain((await request(main.server).put("/v1/me").set(idToken(uid))).status);
    const family = await register(uid);
    expect((await request(main.server).delete("/v1/me").set(idToken(uid))).status).toBe(204);
    expect(await familyRow(family.familyId)).toBeUndefined();
    expect((await sql.query("SELECT 1 FROM players WHERE id = $1", [principal])).rowCount).toBe(0);
  });
});

describe("cleanup worker (R8)", () => {
  const insertFamily = async (principal: string, opts: { state?: "active" | "revoked"; revokedDaysAgo?: number; idleDaysAgo?: number; absoluteHoursAgo?: number }) => {
    const id = randomUUID();
    const revoked = opts.state === "revoked";
    const absolute = opts.absoluteHoursAgo === undefined ? "now() + interval '3 days'" : `now() - interval '${opts.absoluteHoursAgo} hours'`;
    await sql.query(
      `INSERT INTO admin_refresh_families (family_id, principal, envelope, state, revoke_reason, revoked_at, absolute_expires_at, created_at, updated_at)
       VALUES ($1, $2, '\\x01', $3, $4, ${revoked ? `now() - interval '${opts.revokedDaysAgo ?? 0} days'` : "NULL"}, ${absolute}, now() - interval '10 days', now())`,
      [id, principal, revoked ? "revoked" : "active", revoked ? "signed_out" : null],
    );
    const idle = opts.idleDaysAgo === undefined ? "now() + interval '1 day'" : `now() - interval '${opts.idleDaysAgo} days'`;
    await sql.query(
      `INSERT INTO admin_refresh_tokens (token_hash, family_id, state, idle_expires_at, created_at) VALUES ($1, $2, 'current', ${idle}, now() - interval '13 days')`,
      [Buffer.from(newToken().hash, "hex"), id],
    );
    return id;
  };

  it("does not start a timer under APP_ENV=test", () => {
    const worker = main.app.get(AdminRefreshCleanup) as unknown as { timer: unknown };
    expect(worker.timer).toBeUndefined();
  });

  it("deletes families past their absolute expiry, with an idle token expired over 7 days, and revoked over 7 days; keeps the rest", async () => {
    const principal = track(newUid("ar-clean"));
    const gone = {
      absolute: await insertFamily(principal, { absoluteHoursAgo: 1 }),
      idle: await insertFamily(principal, { idleDaysAgo: 8 }),
      revoked: await insertFamily(principal, { state: "revoked", revokedDaysAgo: 8 }),
    };
    const kept = {
      active: await insertFamily(principal, {}),
      idleRecent: await insertFamily(principal, { idleDaysAgo: 6 }),
      revokedRecent: await insertFamily(principal, { state: "revoked", revokedDaysAgo: 6 }),
    };
    const worker = main.app.get(AdminRefreshCleanup);
    // At least these three: the run is global, so another test's expired rows may go with them.
    expect(await worker.run()).toBeGreaterThanOrEqual(3);
    for (const id of Object.values(gone)) {
      expect(await familyRow(id), id).toBeUndefined();
      expect(await tokenRows(id)).toHaveLength(0);
    }
    for (const id of Object.values(kept)) expect(await familyRow(id), id).toBeDefined();
    await worker.run();
    for (const id of Object.values(kept)) expect(await familyRow(id), id).toBeDefined();
  });

  it("works in batches of 1,000 and stops after 20 batches per run", async () => {
    const principal = track(newUid("ar-batch"));
    await sql.query(
      `INSERT INTO admin_refresh_families (family_id, principal, envelope, state, absolute_expires_at, created_at, updated_at)
       SELECT gen_random_uuid(), $1, '\\x01', 'active', now() - interval '1 hour', now() - interval '2 days', now() FROM generate_series(1, 20500)`,
      [principal],
    );
    const worker = main.app.get(AdminRefreshCleanup);
    const own = async () => (await sql.query("SELECT count(*)::int AS n FROM admin_refresh_families WHERE principal = $1", [principal])).rows[0].n as number;
    // 20 batches of 1,000, however many other expired rows (other tests') share the run; this principal's 20,500 outlast it.
    expect(await worker.run()).toBe(20_000);
    expect(await own()).toBeGreaterThanOrEqual(500);
    for (let i = 0; i < 5 && (await own()) > 0; i++) await worker.run();
    expect(await own()).toBe(0);
  }, 120_000);
});

describe("logs (R9)", () => {
  it("carry the route, outcome, reason and family id, and never the token, a hash, the envelope or the key", async () => {
    const lines: string[] = [];
    const logSpy = vi.spyOn(Logger.prototype, "log").mockImplementation((message: unknown) => void lines.push(String(message)));
    const warnSpy = vi.spyOn(Logger.prototype, "warn").mockImplementation((message: unknown) => void lines.push(String(message)));
    const errorSpy = vi.spyOn(Logger.prototype, "error").mockImplementation((message: unknown) => void lines.push(String(message)));
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      const family = await register(undefined, { envelope: envelopeOf(64) });
      const next = newToken();
      await rotate(main.server, family.first.token, next.hash);
      await rotate(main.server, family.first.token, newToken().hash); // reuse
      await request(main.server).post(ENVELOPE).set(internal()).send({ token: next.token, envelope: envelopeOf(33) });
      await request(main.server).post(revokePath(family.familyId)).set(internal());
      const all = lines.join("\n");
      expect(all).toContain(`familyId=${family.familyId}`);
      expect(all).toContain("route=rotate outcome=refused reason=reused");
      expect(all).toContain("route=rotate outcome=ok");
      for (const secret of [family.first.token, family.first.hash, next.token, next.hash, family.envelope, INTERNAL_KEY]) {
        expect(all.includes(secret), `a log line carries ${secret.slice(0, 8)}...`).toBe(false);
      }
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      stdoutSpy.mockRestore();
    }
  });
});
