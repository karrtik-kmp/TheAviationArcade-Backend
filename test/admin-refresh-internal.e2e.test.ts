import { randomUUID } from "node:crypto";
import pg from "pg";
import { ThrottlerStorage } from "@nestjs/throttler";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { demoPrincipal } from "./roles-helpers.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { INTERNAL_BUCKET, INTERNAL_LIMIT_PER_MIN } from "../src/admin-refresh/internal-access.js";
import { INTERNAL_KEY, buildApp, cleanFamilies, cookie, envelopeOf, inDays, internal, newToken, newUid, registerFamily } from "./admin-refresh-helpers.js";
import type { TestApp } from "./admin-refresh-helpers.js";

// docs/plans/admin-session-refresh.md R6: who may reach /v1/internal, how it is counted, and what the version gate and the public rate
// limit do to it. A request that fails any check looks like an unknown route (404) and is not counted.

const ROTATE = "/v1/internal/admin-refresh/rotate";
const revokePath = (familyId: string) => `/v1/internal/admin-refresh/families/${familyId}/revoke`;

let sql: pg.Pool;
let main: TestApp;
let noKey: TestApp;
let limited: TestApp;
let publicLimited: TestApp;
let gated: TestApp;
const apps: TestApp[] = [];
const principals: string[] = [];

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const build = async (...args: Parameters<typeof buildApp>) => {
    const built = await buildApp(...args);
    apps.push(built);
    return built;
  };
  main = await build();
  noKey = await build({ adminRefreshInternalKeyDigest: undefined });
  limited = await build({}, { internalLimitPerMin: 3 });
  publicLimited = await build({ rateLimitPublicPerMin: 2, rateLimitAuthPerMin: 2 });
  gated = await build({ minClientBuild: 100 });
});

afterAll(async () => {
  await cleanFamilies(sql, principals);
  await frozenDelete(sql, "admin_audit", "target = ANY($1::text[])", [principals]);
  await sql.end();
  for (const built of apps) await built.app.close();
});

const unknownRoute = async (server: TestApp["server"]) => (await request(server).post("/v1/internal/does-not-exist").set(internal())).body;
const stripRequestId = (body: { error: { code: string; message: string } }) => ({ code: body.error.code, message: body.error.message });

describe("internal access", () => {
  const revoke = (server: TestApp["server"]) => request(server).post(revokePath(randomUUID()));

  it("lets a loopback request with the key through", async () => {
    expect((await revoke(main.server).set(internal())).status).toBe(204);
  });

  it("answers 404 not_found, like an unknown route, to a missing key, a wrong key, and a key of the wrong length", async () => {
    const unknown = stripRequestId(await unknownRoute(main.server));
    expect(unknown.code).toBe("not_found");
    for (const key of [undefined, "", "wrong", `${INTERNAL_KEY}x`, INTERNAL_KEY.toUpperCase()]) {
      const req = revoke(main.server);
      const res = await (key === undefined ? req : req.set("X-Internal-Key", key));
      expect(res.status, String(key)).toBe(404);
      expect(stripRequestId(res.body), String(key)).toEqual(unknown);
    }
  });

  it("answers 404 when any proxy header is present, even empty, and when the header is not the only one", async () => {
    for (const header of ["X-Forwarded-For", "X-Real-IP", "Forwarded", "x-forwarded-for"]) {
      for (const value of ["203.0.113.9", "127.0.0.1", ""]) {
        const res = await revoke(main.server).set(internal()).set(header, value);
        expect(res.status, `${header}: ${value}`).toBe(404);
        expect(res.body.error.code).toBe("not_found");
      }
    }
  });

  it("answers 404 to every route, every method and a rotate with a good body when the key setting is unset", async () => {
    const body = { token: newToken().token, successorHash: newToken().hash };
    expect((await request(noKey.server).post(ROTATE).set(internal()).send(body)).status).toBe(404);
    expect((await request(noKey.server).post(ROTATE).send(body)).status).toBe(404);
    expect((await revoke(noKey.server).set(internal())).status).toBe(404);
    expect((await request(noKey.server).post("/v1/internal/admin-refresh/envelope").set(internal()).send({})).status).toBe(404);
    // The public register route is not affected by the internal key.
    const uid = newUid();
    principals.push(demoPrincipal(uid));
    const res = await request(noKey.server)
      .post("/v1/me/admin-refresh-families")
      .set(cookie(uid))
      .send({ familyId: randomUUID(), tokenHash: newToken().hash, envelope: envelopeOf(), absoluteExpiresAt: inDays(2) });
    expect(res.status).toBe(201);
  });

  it("does not count a refused request, and answers 429 with Retry-After past 600 a minute (3 here)", async () => {
    for (let i = 0; i < 12; i++) expect((await revoke(limited.server).set("X-Internal-Key", "wrong")).status).toBe(404);
    for (let i = 0; i < 3; i++) expect((await revoke(limited.server).set(internal())).status).toBe(204);
    const over = await revoke(limited.server).set(internal());
    expect(over.status).toBe(429);
    expect(over.body.error.code).toBe("rate_limited");
    expect(Number(over.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    // A refused request still looks absent, not limited, even while the bucket is full.
    expect((await revoke(limited.server).set("X-Internal-Key", "wrong")).status).toBe(404);
  });

  it("is not blocked by a full public ip:127.0.0.1 bucket, and does not add to it", async () => {
    // The public bucket of the loopback address, in the same storage RateLimitGuard uses (limit 2 a minute on this app), filled.
    const storage = publicLimited.app.get<ThrottlerStorage>(ThrottlerStorage);
    let record = await storage.increment("default:ip:127.0.0.1", 60_000, 2, 0, "default");
    for (let i = 0; i < 3; i++) record = await storage.increment("default:ip:127.0.0.1", 60_000, 2, 0, "default");
    expect(record.isBlocked).toBe(true);
    for (let i = 0; i < 5; i++) expect((await revoke(publicLimited.server).set(internal())).status).toBe(204);
    const rotate = await request(publicLimited.server).post(ROTATE).set(internal()).send({ token: newToken().token, successorHash: newToken().hash });
    expect(rotate.status).toBe(401); // judged by the service (unknown token), not turned away by the limiter
    // The six calls were counted in the internal bucket (five revokes and the rotate); this probe is the seventh hit.
    const internalBucket = await storage.increment(INTERNAL_BUCKET, 60_000, INTERNAL_LIMIT_PER_MIN, 0, "default");
    expect(internalBucket.totalHits).toBe(7);
    expect(internalBucket.isBlocked).toBe(false);
  });

  it("is mounted by configureApp ahead of the body parser: a forwarded request with a body over 16 KB is 404, not 413", async () => {
    const big = JSON.stringify({ token: "x".repeat(20_000) });
    const refused = await request(main.server).post(ROTATE).set(internal()).set("X-Forwarded-For", "203.0.113.9").set("Content-Type", "application/json").send(big);
    expect(refused.status).toBe(404);
    expect(refused.body.error.code).toBe("not_found");
    // Control: the same body from an allowed caller reaches the body parser, which refuses it.
    const allowed = await request(main.server).post(ROTATE).set(internal()).set("Content-Type", "application/json").send(big);
    expect(allowed.status).toBe(413);
  });

  it("is outside the client version gate, as is register, while another route is gated", async () => {
    expect((await request(gated.server).get("/v1/me/roles").set(cookie(newUid()))).status).toBe(426);
    expect((await revoke(gated.server).set(internal())).status).toBe(204);
    const family = await registerFamily(gated.server);
    principals.push(family.principal);
    const res = await request(gated.server).post(ROTATE).set(internal()).send({ token: family.first.token, successorHash: newToken().hash });
    expect(res.status).toBe(200);
  });

  it("needs no bearer token and ignores one", async () => {
    const res = await revoke(main.server).set(internal()).set("Authorization", "Bearer not-a-token");
    expect(res.status).toBe(204);
  });
});
