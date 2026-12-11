import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { Ajv2020 } from "ajv/dist/2020.js";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { ERROR_CODES } from "../src/common/errors.js";
import { CONTACT_MAILER } from "../src/contact/mailer.js";
import { ADMIN_AUDIT_ACTIONS, STORE_PRODUCT_KINDS } from "../src/db/enums.js";
import { SEED_COMMERCIAL_CARD_KEYS } from "../src/rules/aircraft-tags.js";
import { MODULE_IDS } from "../src/rules/modules.js";
import { RANKS } from "../src/rules/ranks.js";
import { XLSX_MIME } from "../src/content/xlsx.js";
import { mirrorSnapshot } from "../src/ugs/mirror-policy.js";
import { communityContentSha256 } from "../src/content/documents/community.js";
import { faqContentSha256 } from "../src/content/documents/faq.js";
import { resetDocumentMemo } from "../src/content/documents/document-store.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { clientSheet } from "./fixtures.js";
import { seedAdmins } from "./roles-helpers.js";
import { DEMO_HINT_5, DEMO_MILES_5000, DEMO_PASS_MONTHLY, seedDemoProducts } from "./store-helpers.js";
import { APP_CONFIG, loadConfig } from "../src/config/config.module.js";
import { fakeReference } from "../src/purchases/fake-store-verifier.js";
import { emulatorToken } from "./tokens.js";
import { clearCodeSearchItems, insertCodeSearchItems, loadSampleRecords } from "./code-search-rows.js";
import { factsFor, newKey, openBody } from "./trip-helpers.js";
import { Fixtures, boot, goodData } from "./editorial-helpers.js";
import type { Booted } from "./editorial-helpers.js";

// docs/openapi.yaml is the client contract. These tests fail when it and the code drift.

const spec: any = parse(readFileSync(new URL("../docs/openapi.yaml", import.meta.url), "utf8"));
const HTTP_METHODS = ["get", "put", "post", "delete", "patch", "head", "options"];

let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let sql: pg.Pool;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  // Admin access comes from account_roles only (Backend ADR-0002).
  await seedAdmins(sql, "staff");
});

afterAll(async () => {
  await sql.end();
  await app.close();
});

/** `x-planned: true` marks a designed but not yet built operation, schema, parameter, header or response. */
const isPlanned = (node: unknown): boolean =>
  !!node && typeof node === "object" && (node as Record<string, unknown>)["x-planned"] === true;

/** Built operations by default; with `planned`, only the x-planned ones. */
function specRoutes(which: "built" | "planned" = "built"): string[] {
  const out: string[] = [];
  for (const [path, item] of Object.entries<any>(spec.paths)) {
    for (const method of Object.keys(item)) {
      if (HTTP_METHODS.includes(method) && isPlanned(item[method]) === (which === "planned")) {
        out.push(`${method.toUpperCase()} ${path.replace(/\{(\w+)\}/g, ":$1")}`);
      }
    }
  }
  return out.sort();
}

function expressRoutes(): string[] {
  const router = (app.getHttpAdapter().getInstance() as any).router;
  const out: string[] = [];
  for (const layer of router.stack) {
    if (!layer.route) continue;
    for (const method of Object.keys(layer.route.methods)) {
      out.push(`${method.toUpperCase()} ${String(layer.route.path)}`);
    }
  }
  return out.sort();
}

/**
 * Every `x-error-codes` list in paths and components. Codes under an `x-planned` node count as planned only:
 * by default they are skipped, with `planned` only they are collected.
 */
function collectErrorCodes(node: unknown, found: Set<string>, planned = false, inPlanned = false): void {
  if (Array.isArray(node)) {
    for (const item of node) collectErrorCodes(item, found, planned, inPlanned);
  } else if (node && typeof node === "object") {
    const here = inPlanned || isPlanned(node);
    for (const [key, value] of Object.entries(node)) {
      if (key === "x-error-codes") {
        if (here === planned) for (const code of value as string[]) found.add(code);
      } else collectErrorCodes(value, found, planned, here);
    }
  }
}

/** Sample values for path parameters of planned operations. */
const PLANNED_PATH_SAMPLES: Record<string, string> = {
  name: "field-awards",
  version: "1",
  mediaId: "med-1",
  module: "aircraft-identifier-military",
  id: "mil-a1",
};

describe("openapi contract parity", () => {
  it("documents exactly the routes Express registers (x-planned operations excluded)", () => {
    const registered = expressRoutes();
    // Guard against the enumeration silently finding nothing.
    expect(registered.length).toBeGreaterThan(0);
    expect(specRoutes()).toEqual(registered);
  });

  it("x-planned operations are not served yet: not registered, and 404 not_found (today: the planned media contract, plan T0)", async () => {
    // Every x-planned operation is checked. Today those are the media routes (plan T0); a route that gets built must lose its
    // mark in the same change, or the registered-route assertion below fails.
    const planned = specRoutes("planned");
    const registered = new Set(expressRoutes());
    const auth = { Authorization: `Bearer ${emulatorToken(`uid-${randomUUID()}`)}` };
    for (const route of planned) {
      expect(registered.has(route), `${route} is registered: drop its x-planned mark`).toBe(false);
      const [method, path] = route.split(" ") as [string, string];
      const url = path.replace(/:(\w+)/g, (_match, param: string) => PLANNED_PATH_SAMPLES[param] ?? randomUUID());
      const res = await (request(server) as any)[method.toLowerCase()](url).set(auth);
      expect(res.status, `${route} -> ${res.status}`).toBe(404);
      expect(res.body.error.code, route).toBe("not_found");
    }
    // Every planned operation says why it is not built and where it is designed.
    for (const item of Object.values<any>(spec.paths)) {
      for (const method of Object.keys(item).filter((m) => HTTP_METHODS.includes(m))) {
        if (isPlanned(item[method])) expect(typeof item[method]["x-planned-note"]).toBe("string");
      }
    }
  });

  it("uses exactly the ErrorCode values, and its Error enum lists them all (planned codes apart)", () => {
    const used = new Set<string>();
    collectErrorCodes({ paths: spec.paths, responses: spec.components.responses }, used);
    expect([...used].sort()).toEqual([...ERROR_CODES].sort());
    expect([...spec.components.schemas.Error.properties.error.properties.code.enum].sort()).toEqual(
      [...ERROR_CODES].sort(),
    );
  });

  it("planned-only error codes are listed in x-planned-enum and are not ErrorCode values yet", () => {
    const known = new Set<string>(ERROR_CODES);
    const used = new Set<string>();
    collectErrorCodes({ paths: spec.paths, responses: spec.components.responses }, used, true);
    const plannedOnly = [...used].filter((code) => !known.has(code)).sort();
    const listed: string[] = spec.components.schemas.Error.properties.error.properties.code["x-planned-enum"] ?? [];
    expect([...listed].sort()).toEqual(plannedOnly);
    for (const code of listed) expect(known.has(code), `${code} is built: move it to enum`).toBe(false);
  });

  it("UgsMirrorProgress matches the value the mirror writes", () => {
    const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
    ajv.addSchema({ $id: "spec", components: spec.components });
    const validate = ajv.compile({ $ref: "spec#/components/schemas/UgsMirrorProgress" });
    const player = {
      id: "firebase:demo-airplane-games:u1", statusPoints: 1200, miles: 30, hints: 5, perfectStreak: 2, activeRank: null,
      firstClassUntil: null, version: 4, logbookVersion: 1, createdAt: new Date(), updatedAt: new Date(),
      anonymousSince: null, callsign: null, callsignClaimedAt: null, callsignChangedAt: null,
    };
    const value = mirrorSnapshot({ ...player, evaluatedAt: new Date() });
    expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
    expect(validate(mirrorSnapshot({ ...player, firstClassUntil: new Date(), evaluatedAt: new Date() }))).toBe(true);
    expect(validate({ ...value, extra: 1 })).toBe(false);
    expect(validate({ ...value, schemaVersion: 1 })).toBe(false);
    expect(validate({ ...value, schemaVersion: 2 })).toBe(false); // v3 is the only schema: no real copy was ever written
    expect(value.schemaVersion).toBe(3);
    expect(value.evaluatedAt).toEqual(expect.any(String));
    const { evaluatedAt: _evaluatedAt, ...withoutStamp } = value;
    expect(validate(withoutStamp)).toBe(false); // evaluatedAt is required since 0.7.0
    const { uid: _uid, ...withoutOwner } = value;
    expect(validate(withoutOwner)).toBe(false);
  });

  it("rank and module enums match src/rules", () => {
    expect(spec.components.schemas.Rank.enum).toEqual([...RANKS]);
    expect(spec.components.schemas.ModuleId.enum).toEqual([...MODULE_IDS]);
  });

  it("store product kinds match src/db/enums", () => {
    expect([...spec.components.schemas.StoreProductKind.enum].sort()).toEqual([...STORE_PRODUCT_KINDS].sort());
  });

  it("audit actions match src/db/enums", () => {
    expect([...spec.components.schemas.AuditEvent.properties.action.enum].sort()).toEqual([...ADMIN_AUDIT_ACTIONS].sort());
  });

  it("every path response and status code is declared (no route lacks a 2xx)", () => {
    for (const [path, item] of Object.entries<any>(spec.paths)) {
      for (const method of Object.keys(item).filter((m) => HTTP_METHODS.includes(m))) {
        const statuses = Object.keys(item[method].responses);
        expect(statuses.some((s) => s.startsWith("2")), `${method} ${path}`).toBe(true);
      }
    }
  });
});

describe("openapi contract: real responses validate against the spec", () => {
  const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
  ajv.addSchema({ $id: "spec", components: spec.components });
  const check = (schemaName: string, value: unknown) => {
    const validate = ajv.compile({ $ref: `spec#/components/schemas/${schemaName}` });
    expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
  };
  const rejects = (schemaName: string, value: unknown) => {
    const validate = ajv.compile({ $ref: `spec#/components/schemas/${schemaName}` });
    expect(validate(value), schemaName).toBe(false);
  };

  const uid = `uid-${randomUUID()}`;
  const auth = { Authorization: `Bearer ${emulatorToken(uid)}` };

  it("health, progress, issued round, banked result and replay, errors", async () => {
    const live = await request(server).get("/v1/health");
    check("Liveness", live.body);
    const ready = await request(server).get("/v1/health/ready");
    check("Readiness", ready.body);

    const created = await request(server).put("/v1/me").set(auth);
    expect(created.status).toBe(201);
    check("SignInEnvelope", created.body);
    rejects("ProgressEnvelope", created.body);
    check("SignInEnvelope", (await request(server).put("/v1/me").set(auth)).body);
    const progress = await request(server).get("/v1/me/progress").set(auth);
    check("ProgressEnvelope", progress.body);

    // T2: a Round belongs to a Flight Segment. Open one (201, then the same Idempotency-Key replays it with 200).
    const key = newKey();
    const opened = await request(server).post("/v1/trips").set(auth).set("Idempotency-Key", key).send(openBody("identifier"));
    expect(opened.status).toBe(201);
    check("FlightSegmentEnvelope", opened.body);
    expect(opened.body.hintGrants).toEqual([]); // 0.51.0: present on the open, empty without a First Class Pass
    const tripId = opened.body.trip.tripId as string;
    const reopened = await request(server).post("/v1/trips").set(auth).set("Idempotency-Key", key).send(openBody("identifier"));
    expect(reopened.status).toBe(200);
    check("FlightSegmentEnvelope", reopened.body);
    expect(reopened.body.trip.tripId).toBe(tripId);

    const issued = await request(server).post("/v1/rounds").set(auth).send({ tripId });
    expect(issued.status).toBe(201);
    check("RoundEnvelope", issued.body);
    expect(issued.body.round).toMatchObject({ tripId, flightNumber: 1, module: "identifier" });
    const roundId = issued.body.round.roundId as string;

    await sql.query(
      "UPDATE rounds SET issued_at = issued_at - interval '10 seconds' WHERE id = $1",
      [roundId],
    );
    const result = { finished: true, errorCount: 0, usedHint: false, timeRemainingFraction: 0.9, ...factsFor("identifier") };
    // The Unity outbox sends an Idempotency-Key here; it is documented as accepted and ignored.
    const banked = await request(server)
      .post(`/v1/rounds/${roundId}/result`).set(auth).set("Idempotency-Key", "outbox-r1").send(result);
    expect(banked.status).toBe(200);
    check("RoundResultResponse", banked.body);
    expect(banked.body.replayed).toBe(false);
    expect(banked.body.trip).toEqual({ tripId, roundsBanked: 1, perfectStreak: 1 });
    expect(banked.body.hintGrants).toEqual([]);
    const replay = await request(server)
      .post(`/v1/rounds/${roundId}/result`).set(auth).set("Idempotency-Key", "a-different-key").send(result);
    check("RoundResultResponse", replay.body);
    expect(replay.body.replayed).toBe(true);

    const next = await request(server).post("/v1/rounds").set(auth).send({ tripId });
    expect(next.body.round.flightNumber).toBe(2);
    const hintPath = `/v1/rounds/${next.body.round.roundId}/hint`;
    const spent = await request(server).post(hintPath).set(auth);
    expect(spent.status).toBe(200);
    check("HintResponse", spent.body);
    expect(spent.body.hint.replayed).toBe(false);
    const respent = await request(server).post(hintPath).set(auth);
    check("HintResponse", respent.body);
    expect(respent.body.hint.replayed).toBe(true);

    const poor = await request(server).post("/v1/shop/miles-hint-pack").set(auth).set("Idempotency-Key", "k1");
    expect(poor.status).toBe(409);
    check("Error", poor.body);
    expect(poor.body.error.code).toBe("insufficient_miles");
    // Arrange the balance with its ledger row, so players.miles = SUM(miles_ledger.delta) still holds.
    const principal = `firebase:demo-airplane-games:${uid}`;
    await sql.query("UPDATE players SET miles = miles + 5000 WHERE id = $1", [principal]);
    await sql.query(
      "INSERT INTO miles_ledger (player_id, delta, kind, ref, created_at) VALUES ($1, 5000, 'round_award', $2, now())",
      [principal, randomUUID()],
    );
    const bought = await request(server).post("/v1/shop/miles-hint-pack").set(auth).set("Idempotency-Key", "k1");
    expect(bought.status).toBe(200);
    check("PurchaseResponse", bought.body);
    expect(bought.body.purchase.replayed).toBe(false);
    const rebought = await request(server).post("/v1/shop/miles-hint-pack").set(auth).set("Idempotency-Key", "k1");
    check("PurchaseResponse", rebought.body);
    expect(rebought.body.purchase.replayed).toBe(true);
    const keyless = await request(server).post("/v1/shop/miles-hint-pack").set(auth);
    expect(keyless.status).toBe(400);
    check("Error", keyless.body);

    await sql.query("UPDATE players SET hints = 0 WHERE id = $1", [`firebase:demo-airplane-games:${uid}`]);
    const second = await request(server).post("/v1/rounds").set(auth).send({ tripId });
    const dry = await request(server).post(`/v1/rounds/${second.body.round.roundId}/hint`).set(auth);
    expect(dry.status).toBe(409);
    check("Error", dry.body);
    expect(dry.body.error.code).toBe("insufficient_hints");

    const rankUp = await request(server).put("/v1/me/active-rank").set(auth).send({ rank: "captain" });
    expect(rankUp.status).toBe(403);
    check("Error", rankUp.body);
    expect(rankUp.body.error.code).toBe("rank_not_certified");
    expect(rankUp.headers["x-request-id"]).toBe(rankUp.body.error.requestId);

    // Segment errors validate against Error; abandon answers FlightSegmentAbandoned (and again as a replay).
    const missing = await request(server).post(`/v1/trips/${randomUUID()}/abandon`).set(auth);
    expect(missing.status).toBe(404);
    check("Error", missing.body);
    expect(missing.body.error.code).toBe("trip_not_found");
    const badDate = await request(server).post("/v1/trips").set(auth).set("Idempotency-Key", newKey())
      .send(openBody("identifier", { localDate: "2001-01-01" }));
    expect(badDate.status).toBe(422);
    check("Error", badDate.body);
    expect(badDate.body.error.code).toBe("local_date_mismatch");
    const abandoned = await request(server).post(`/v1/trips/${tripId}/abandon`).set(auth);
    expect(abandoned.status).toBe(200);
    check("FlightSegmentAbandoned", abandoned.body);
    expect(abandoned.body).toMatchObject({ replayed: false, trip: { status: "abandoned", perfectStreak: 0 } });
    const abandonedAgain = await request(server).post(`/v1/trips/${tripId}/abandon`).set(auth);
    check("FlightSegmentAbandoned", abandonedAgain.body);
    expect(abandonedAgain.body.replayed).toBe(true);
    const gone = await request(server).post("/v1/rounds").set(auth).send({ tripId });
    expect(gone.status).toBe(410);
    check("Error", gone.body);
    expect(gone.body.error.code).toBe("trip_closed");

    const unauth = await request(server).get("/v1/me/progress");
    expect(unauth.status).toBe(401);
    check("Error", unauth.body);
    expect(unauth.headers["www-authenticate"]).toBe("Bearer");

    const unknown = await request(server).get("/v1/nope").set(auth);
    expect(unknown.status).toBe(404);
    check("Error", unknown.body);

    expect((await request(server).delete("/v1/me").set(auth)).status).toBe(204);
  });

  it("member day hint (0.51.0): the daily-hint response and the Trip open of a Pass member validate against the spec", async () => {
    const uid = `uid-${randomUUID()}`;
    const member = { Authorization: `Bearer ${emulatorToken(uid)}` };
    await request(server).put("/v1/me").set(member);
    await sql.query("UPDATE players SET first_class_until = now() + interval '30 days' WHERE id = $1", [`firebase:demo-airplane-games:${uid}`]);
    const body = { localDate: new Date().toISOString().slice(0, 10), utcOffsetMinutes: 0 };
    const first = await request(server).post("/v1/me/daily-hint").set(member).send(body);
    expect(first.status).toBe(200);
    check("DailyHintResponse", first.body);
    expect(first.body.hintGrants).toHaveLength(1);
    const again = await request(server).post("/v1/me/daily-hint").set(member).send(body);
    check("DailyHintResponse", again.body);
    expect(again.body.hintGrants).toEqual([]);
    rejects("DailyHintResponse", { ...first.body, extra: 1 });
    const bad = await request(server).post("/v1/me/daily-hint").set(member).send({ ...body, localDate: "2001-01-01" });
    expect(bad.status).toBe(422);
    check("Error", bad.body);
    expect(bad.body.error.code).toBe("local_date_mismatch");

    const otherUid = `uid-${randomUUID()}`;
    const other = { Authorization: `Bearer ${emulatorToken(otherUid)}` };
    await request(server).put("/v1/me").set(other);
    await sql.query("UPDATE players SET first_class_until = now() + interval '30 days' WHERE id = $1", [`firebase:demo-airplane-games:${otherUid}`]);
    const opened = await request(server).post("/v1/trips").set(other).set("Idempotency-Key", newKey()).send(openBody("identifier"));
    expect(opened.status).toBe(201);
    check("FlightSegmentEnvelope", opened.body);
    expect(opened.body.hintGrants).toEqual([{ kind: "member_day_grant", hints: 1, ref: opened.body.trip.localDate }]);
  });

  it("rewarded-ad hint (0.52.0): the status read, a signed-in entitlements token, a null token and the callback's errors validate against the spec", async () => {
    const uid = `uid-${randomUUID()}`;
    const auth = { Authorization: `Bearer ${emulatorToken(uid)}` };
    await request(server).put("/v1/me").set(auth);
    const ent = await request(server).get("/v1/me/entitlements").set(auth);
    expect(ent.status).toBe(200);
    check("Entitlements", ent.body);
    expect(ent.body.commerceToken).toMatch(/^[0-9a-f-]{36}$/);
    check("Entitlements", { ...ent.body, commerceToken: null }); // a guest's answer
    rejects("Entitlements", { ...ent.body, commerceToken: undefined });
    rejects("Entitlements", { ...ent.body, commerceToken: 5 });

    const today = new Date().toISOString().slice(0, 10);
    const status = await request(server).get(`/v1/me/ad-rewards?localDate=${today}&utcOffsetMinutes=0`).set(auth);
    expect(status.status, JSON.stringify(status.body)).toBe(200);
    check("AdRewardsStatus", status.body);
    expect(status.body).toEqual({ localDate: today, limit: 2, used: 0, remaining: 2 });
    rejects("AdRewardsStatus", { ...status.body, extra: 1 });
    rejects("AdRewardsStatus", { ...status.body, remaining: -1 });
    const mismatch = await request(server).get("/v1/me/ad-rewards?localDate=2001-01-01&utcOffsetMinutes=0").set(auth);
    expect(mismatch.status).toBe(422);
    check("Error", mismatch.body);
    const bad = await request(server).get("/v1/me/ad-rewards?localDate=2001-01-01").set(auth);
    expect(bad.status).toBe(400);
    check("Error", bad.body);

    // The callback (public; the test app has the switch off): the 503 is the documented error shape, and nothing needs a token.
    const off = await request(server).get("/v1/ads/levelplay/reward?eventId=e1");
    expect(off.status).toBe(503);
    check("Error", off.body);
    expect(off.headers["retry-after"]).toBe("60");
  });

  it("callsigns (0.34.0): availability for each status, claim, replay, taken, invalid, too soon validate against the spec", async () => {
    const holder = { Authorization: `Bearer ${emulatorToken(`uid-${randomUUID()}`)}` };
    const other = { Authorization: `Bearer ${emulatorToken(`uid-${randomUUID()}`)}` };
    expect((await request(server).put("/v1/me").set(holder)).status).toBe(201);
    const value = `O${randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
    const second = `P${value.slice(1)}`;
    const third = `Q${value.slice(1)}`;
    for (const typed of [value.toLowerCase(), "pilot", "a-b", "x".repeat(80)]) {
      const res = await request(server).get(`/v1/callsigns/${typed}/availability`).set(other);
      expect(res.status).toBe(200);
      check("CallsignAvailability", res.body);
    }
    const claimed = await request(server).post("/v1/callsigns/claim").set(holder).send({ callsign: value });
    expect(claimed.status).toBe(200);
    check("CallsignClaim", claimed.body);
    check("CallsignClaim", (await request(server).post("/v1/callsigns/claim").set(holder).send({ callsign: value })).body);
    check("CallsignAvailability", (await request(server).get(`/v1/callsigns/${value}/availability`).set(holder)).body);
    check("SignInEnvelope", (await request(server).put("/v1/me").set(holder)).body);
    expect((await request(server).put("/v1/me").set(other)).status).toBe(201);
    const taken = await request(server).post("/v1/callsigns/claim").set(other).send({ callsign: value });
    expect(taken.status).toBe(409);
    check("Error", taken.body);
    const invalid = await request(server).post("/v1/callsigns/claim").set(other).send({ callsign: "a b" });
    expect(invalid.status).toBe(422);
    check("Error", invalid.body);
    expect((await request(server).post("/v1/callsigns/claim").set(holder).send({ callsign: second })).status).toBe(200);
    const soon = await request(server).post("/v1/callsigns/claim").set(holder).send({ callsign: third });
    expect(soon.status).toBe(409);
    check("CallsignChangeTooSoon", soon.body);
    rejects("Error", soon.body);
    rejects("CallsignClaimRequest", { deviceId: "d", callsign: value });
    for (const auth of [holder, other]) expect((await request(server).delete("/v1/me").set(auth)).status).toBe(204);
  });

  it("complete: the completion, its replay and trip_incomplete validate against the spec", async () => {
    const player = { Authorization: `Bearer ${emulatorToken(`uid-${randomUUID()}`)}` };
    expect((await request(server).put("/v1/me").set(player)).status).toBe(201);
    const opened = await request(server).post("/v1/trips").set(player).set("Idempotency-Key", newKey()).send(openBody("identifier"));
    expect(opened.status).toBe(201);
    const tripId = opened.body.trip.tripId as string;
    const bankOne = async () => {
      const issued = await request(server).post("/v1/rounds").set(player).send({ tripId });
      const roundId = issued.body.round.roundId as string;
      await sql.query("UPDATE rounds SET issued_at = issued_at - interval '10 seconds' WHERE id = $1", [roundId]);
      const res = await request(server)
        .post(`/v1/rounds/${roundId}/result`)
        .set(player)
        .send({ finished: true, errorCount: 0, usedHint: false, timeRemainingFraction: 0.9, ...factsFor("identifier", { aircraftKey: "747" }) });
      expect(res.status).toBe(200);
    };
    await bankOne();
    const early = await request(server).post(`/v1/trips/${tripId}/complete`).set(player);
    expect(early.status).toBe(409);
    check("Error", early.body);
    expect(early.body.error.code).toBe("trip_incomplete");
    for (let n = 2; n <= 10; n += 1) await bankOne();

    const done = await request(server).post(`/v1/trips/${tripId}/complete`).set(player);
    expect(done.status).toBe(200);
    check("FlightSegmentCompletion", done.body);
    expect(done.body.replayed).toBe(false);
    expect(done.body.clipperCards).toMatchObject([{ key: "747", module: "identifier" }]);
    expect(done.body.fieldAwards.length).toBeGreaterThan(0);
    const replay = await request(server).post(`/v1/trips/${tripId}/complete`).set(player);
    check("FlightSegmentCompletion", replay.body);
    expect(replay.body).toEqual({
      ...done.body,
      replayed: true,
      progress: { ...done.body.progress, evaluatedAt: replay.body.progress.evaluatedAt },
    });
    expect(Date.parse(replay.body.progress.evaluatedAt)).toBeGreaterThanOrEqual(Date.parse(done.body.progress.evaluatedAt));
    expect(done.headers["cache-control"]).toBe("no-store");
    expect(done.body.perfectTripBonus).toEqual({ statusPoints: 1000, miles: 1000 }); // ten perfect Flights (T30)
    rejects("FlightSegmentCompletion", { ...done.body, extra: 1 });
    rejects("FlightSegmentCompletion", { ...done.body, perfectTripBonus: { ...done.body.perfectTripBonus, extra: 1 } });
    rejects("FlightSegmentCompletion", { ...done.body, perfectTripBonus: { statusPoints: 1000 } });
    rejects("FlightSegmentCompletion", { ...done.body, perfectTripBonus: undefined });
    rejects("FlightSegmentCompletion", { ...done.body, fieldAwards: [{ id: "made-up", earnedAt: "2026-10-29T12:00:00Z" }] });

    const fourth = await request(server).post("/v1/trips").set(player).set("Idempotency-Key", newKey()).send(openBody("identifier"));
    expect(fourth.status).toBe(201);
    check("FlightSegmentEnvelope", fourth.body);
    const gone = await request(server).post(`/v1/trips/${randomUUID()}/complete`).set(player);
    expect(gone.status).toBe(404);
    check("Error", gone.body);
    expect((await request(server).delete("/v1/me").set(player)).status).toBe(204);
  });

  it("admin routes: staff responses and errors validate against the spec", async () => {
    const staff = { Authorization: `Bearer ${emulatorToken("staff")}` };
    const module = "aircraft-identifier-military";
    await sql.query("DELETE FROM content_items");
    await sql.query("DELETE FROM content_imports");
    await frozenDelete(sql, "admin_audit");
    const upload = (bytes: Buffer, query = "") =>
      request(server).post(`/v1/admin/content/${module}/imports${query}`).set(staff).set("Content-Type", XLSX_MIME).send(bytes);

    const me = await request(server).get("/v1/admin/me").set(staff);
    expect(me.status).toBe(200);
    check("AdminMe", me.body);
    const notStaff = await request(server).get("/v1/admin/me").set(auth);
    expect(notStaff.status).toBe(403);
    check("Error", notStaff.body);
    expect(notStaff.body.error.code).toBe("forbidden");

    const bytes = await clientSheet(6);
    const dry = await upload(bytes, "?dryRun=true");
    expect(dry.status).toBe(200);
    check("ImportDryRun", dry.body);
    const applied = await upload(bytes);
    expect(applied.status).toBe(201);
    check("ImportApplied", applied.body);
    const replayed = await upload(bytes);
    expect(replayed.status).toBe(200);
    check("ImportReplayed", replayed.body);

    const items = await request(server).get(`/v1/admin/content/${module}/items`).set(staff);
    check("ContentItemList", items.body);
    expect(items.body.items).toHaveLength(6);
    const item = `/v1/admin/content/${module}/items/mil-a1`;
    const edited = await request(server).patch(item).set(staff).send({ version: 1, rank: "captain" });
    expect(edited.status).toBe(200);
    check("ContentItemChange", edited.body);
    const unchanged = await request(server).patch(item).set(staff).send({ version: 2 });
    check("ContentItemChange", unchanged.body);
    expect(unchanged.body.changed).toBe(false);
    const retired = await request(server).post(`${item}/retire`).set(staff).send({ version: 2 });
    expect(retired.status).toBe(200);
    check("ContentItemChange", retired.body);
    const restored = await request(server).post(`${item}/restore`).set(staff).send({ version: 3 });
    expect(restored.status).toBe(200);
    check("ContentItemChange", restored.body);
    const stale = await request(server).patch(item).set(staff).send({ version: 1, rank: "trainee" });
    expect(stale.status).toBe(409);
    check("Error", stale.body);
    expect(stale.body.error.code).toBe("version_conflict");
    const badPayload = await request(server).patch(item).set(staff).send({ version: 4, data: { answer: "" } });
    expect(badPayload.status).toBe(422);
    check("Error", badPayload.body);
    const answerEdit = await request(server).patch(item).set(staff).send({ version: 4, data: { ...items.body.items.find((i: { id: string }) => i.id === "mil-a1").data, answer: "Staff Wording" } });
    expect(answerEdit.status).toBe(422);
    check("Error", answerEdit.body);
    expect(answerEdit.body.error.code).toBe("client_answer_not_editable");
    rejects("ContentItemChange", { ...edited.body, extra: 1 });
    rejects("ContentItemEditRequest", { version: 1, status: "retired" });
    const exported = await request(server).get(`/v1/admin/content/${module}/export`).set(staff);
    expect(exported.status).toBe(200);
    expect(exported.headers["content-type"]).toContain(XLSX_MIME);

    const invalid = await upload(await clientSheet(2, (rows) => { rows[3] = ["Admiral", "A", "B", "C", "D", "x.jpg", "P"]; }));
    expect(invalid.status).toBe(422);
    check("ImportInvalid", invalid.body);
    expect(invalid.body.error.code).toBe("import_invalid");
    const garbage = await upload(Buffer.from("nope"));
    expect(garbage.status).toBe(400);
    check("Error", garbage.body);
    const unknownModule = await request(server).get("/v1/admin/content/runway-identifier/items").set(staff);
    expect(unknownModule.status).toBe(404);
    check("Error", unknownModule.body);
    rejects("ImportInvalid", { error: invalid.body.error });
    rejects("AdminMe", { principal: "x", staff: false });

    const detail = (extra: object) => JSON.stringify({ mediaId: "med-1", ...extra });
    await sql.query(
      `INSERT INTO admin_audit (actor, action, target, detail, created_at) VALUES
         ('operator:josh', 'media_import', 'med-1', $1::jsonb, now()),
         ('firebase:demo-airplane-games:pat', 'media_edit', 'med-1', $2::jsonb, now())`,
      [detail({ sourceId: "d1-1", rightsEvidence: "Mine; mail me" }), detail({ changes: { credit: { from: null, to: "P" } }, note: "Secret note" })],
    );
    const audit = await request(server).get("/v1/admin/audit").set(staff);
    expect(audit.status).toBe(200);
    check("AuditEventList", audit.body);
    const [editEvent, importEvent] = audit.body.events;
    expect(editEvent.detail).toMatchObject({ noteLength: 11 });
    expect(importEvent.detail).toMatchObject({ rightsEvidenceLength: 13 });
    expect(JSON.stringify(audit.body)).not.toMatch(/Secret note|mail me/);
    const auditBad = await request(server).get("/v1/admin/audit?limit=1").set(staff);
    expect(auditBad.status).toBe(400);
    check("Error", auditBad.body);
    rejects("AuditEventList", { events: [{ ...editEvent, action: "not_an_action" }] });

    const economy = await request(server).get("/v1/admin/economy").set(staff);
    expect(economy.status).toBe(200);
    check("EconomySettings", economy.body);
    const economyBad = await request(server).get("/v1/admin/economy?x=1").set(staff);
    expect(economyBad.status).toBe(400);
    check("Error", economyBad.body);
    rejects("EconomySettings", { ...economy.body, extra: 1 });
    rejects("EconomySettings", { ...economy.body, scoring: { ...economy.body.scoring, extra: 1 } });
    rejects("EconomySettings", { ...economy.body, ranks: [{ ...economy.body.ranks[0], extra: 1 }] });
    rejects("EconomySettings", { ...economy.body, format: "economy.v2" });
    expect(economy.body.trips).toMatchObject({ tripsPerEarnedHintWithPass: 2, memberHintsPerDay: 1 }); // 0.51.0
    rejects("EconomySettings", { ...economy.body, trips: { ...economy.body.trips, memberHintsPerDay: undefined } });
    // 0.52.0 (T32): the rewarded-ad rules and the callback's event counts by outcome over the last 24 hours.
    expect(economy.body.adRewards).toEqual({ hintsPerEvent: 1, hintsPerDay: 2, maxPer24Hours: 4 });
    expect(Object.keys(economy.body.adRewardEvents24h).sort()).toEqual(["capped", "granted", "orphan"]);
    rejects("EconomySettings", { ...economy.body, adRewardEvents24h: undefined });
    rejects("EconomySettings", { ...economy.body, adRewardEvents24h: { ...economy.body.adRewardEvents24h, extra: 1 } });
    rejects("EconomySettings", { ...economy.body, adRewards: { ...economy.body.adRewards, maxPer24Hours: undefined } });
  });

  it("staff grants (0.43.0): both 200 bodies and every refusal validate against the spec", async () => {
    const staff = { Authorization: `Bearer ${emulatorToken("staff")}` };
    const mk = async () => {
      const id = `spec-grant-${randomUUID()}`;
      expect((await request(server).put("/v1/me").set({ Authorization: `Bearer ${emulatorToken(id)}` })).status).toBe(201);
      return `firebase:demo-airplane-games:${id}`;
    };
    const url = (principal: string, kind: "rank" | "pass") => `/v1/admin/players/${encodeURIComponent(principal)}/grants/${kind}`;
    const error = (res: { status: number; body: unknown }, status: number, code: string) => {
      expect(res.status).toBe(status);
      check("Error", res.body);
      expect((res.body as { error: { code: string } }).error.code).toBe(code);
    };
    const target = await mk();
    const guest = await mk();
    await sql.query("UPDATE players SET anonymous_since = now() WHERE id = $1", [guest]);
    const future = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

    const rank = await request(server).post(url(target, "rank")).set(staff).send({ rank: "captain", reason: "Tournament winner" });
    expect(rank.status).toBe(200);
    check("RankGrantResult", rank.body);
    expect(rank.body).toMatchObject({ principal: target, fromRank: "trainee", toRank: "captain", statusPointsGranted: 50000, statusPoints: 50000 });
    error(await request(server).post(url(target, "rank")).set(staff).send({ rank: "captain", reason: "Again" }), 409, "rank_not_higher");
    error(await request(server).post(url(target, "rank")).set(staff).send({ rank: "captain" }), 422, "reason_required");
    error(await request(server).post(url(target, "rank")).set(staff).send({ rank: "captain", reason: "x".repeat(501) }), 422, "reason_invalid");
    error(await request(server).post(url(target, "rank")).set(staff).send({ rank: "trainee", reason: "No" }), 400, "invalid_request");
    error(await request(server).post(url(target, "rank")).set(staff).send({ rank: "captain", reason: "No", extra: 1 }), 400, "invalid_request");
    // Precedence: an unknown player with a bad reason is 422, with a good one 404.
    const nobody = `firebase:demo-airplane-games:nobody-${randomUUID()}`;
    error(await request(server).post(url(nobody, "rank")).set(staff).send({ rank: "captain" }), 422, "reason_required");
    error(await request(server).post(url(nobody, "rank")).set(staff).send({ rank: "captain", reason: "Ok" }), 404, "player_not_found");
    const rankGuest = await request(server).post(url(guest, "rank")).set(staff).send({ rank: "first-officer", reason: "Guest ok" });
    expect(rankGuest.status).toBe(200);
    check("RankGrantResult", rankGuest.body);

    const endsAt = future(30);
    const pass = await request(server).post(url(target, "pass")).set(staff).send({ endsAt, reason: "Press trip" });
    expect(pass.status).toBe(200);
    check("PassGrantResult", pass.body);
    expect(pass.body).toMatchObject({ principal: target, firstClassUntil: endsAt, previousUntil: null });
    error(await request(server).post(url(target, "pass")).set(staff).send({ endsAt, reason: "Replay" }), 409, "pass_not_extended");
    error(await request(server).post(url(target, "pass")).set(staff).send({ reason: "No date" }), 422, "end_date_required");
    error(await request(server).post(url(target, "pass")).set(staff).send({ endsAt: future(60) }), 422, "reason_required");
    error(await request(server).post(url(target, "pass")).set(staff).send({ endsAt: future(60), reason: " " }), 422, "reason_required");
    error(await request(server).post(url(target, "pass")).set(staff).send({ endsAt: future(60), reason: "x".repeat(501) }), 422, "reason_invalid");
    error(await request(server).post(url(target, "pass")).set(staff).send({ endsAt: future(-1), reason: "Past" }), 422, "end_date_not_future");
    error(await request(server).post(url(target, "pass")).set(staff).send({ endsAt: "2030-01-01", reason: "No offset" }), 400, "invalid_request");
    error(await request(server).post(url(guest, "pass")).set(staff).send({ endsAt: future(30), reason: "Guest" }), 409, "grant_target_guest");
    // A past endsAt is judged before the guest refusal.
    error(await request(server).post(url(guest, "pass")).set(staff).send({ endsAt: future(-1), reason: "Past guest" }), 422, "end_date_not_future");
    error(await request(server).post(url(nobody, "pass")).set(staff).send({ endsAt: future(30), reason: "Ok" }), 404, "player_not_found");
    error(await request(server).post(url(nobody, "pass")).set(staff).send({ endsAt: future(30) }), 422, "reason_required");

    for (const kind of ["rank", "pass"] as const) {
      error(await request(server).post(url(target, kind)).send({}), 401, "unauthorized");
      error(await request(server).post(url(target, kind)).set(auth).send({}), 403, "forbidden");
    }
    const entitlements = await request(server)
      .get(`/v1/admin/store/players/${encodeURIComponent(target)}/entitlements`)
      .set(staff);
    expect(entitlements.status).toBe(200);
    check("StaffEntitlements", entitlements.body);
    expect(entitlements.body).toMatchObject({ firstClassPass: true, firstClassUntil: endsAt, productId: null });

    const audit = await request(server).get("/v1/admin/audit").set(staff);
    check("AuditEventList", audit.body);
    expect(audit.body.events.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(["rank_grant", "pass_grant"]));
    rejects("RankGrantResult", { ...rank.body, extra: 1 });
    rejects("PassGrantResult", { ...pass.body, extra: 1 });
    for (const [schema, body, ok] of [
      ["RankGrantRequest", { rank: "captain", reason: "r" }, true],
      ["RankGrantRequest", { rank: "trainee", reason: "r" }, false],
      ["RankGrantRequest", { rank: "captain", reason: "r", extra: 1 }, false],
      ["PassGrantRequest", { endsAt, reason: "r" }, true],
      ["PassGrantRequest", { endsAt, reason: "x".repeat(501) }, false],
      ["PassGrantRequest", { endsAt, reason: "r", extra: 1 }, false],
    ] as const) {
      const validate = ajv.compile({ $ref: `spec#/components/schemas/${schema}` });
      expect(validate(body), `${schema} ${JSON.stringify(body)}`).toBe(ok);
    }
  });

  it("contact form (0.44.0): 201, 202 (queued and honeypot), 422 with fields, 400, 413 and 429 validate against the spec", async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue({
        ...loadConfig(process.env),
        rateLimitStore: "memory",
        contactPerIpPerHour: 3, // the 201, the honeypot and the 422 count; a malformed or oversize body never reaches the limiter
        contactGlobalPerHour: 100_000,
        smtp: { host: "smtp.invalid", port: 587, security: "starttls", user: "u", password: "p", from: "noreply@playairplanegames.com" },
      })
      .overrideProvider(CONTACT_MAILER)
      .useValue({ send: async () => undefined })
      .compile();
    const contactApp = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
    configureApp(contactApp);
    await contactApp.listen(0, "127.0.0.1");
    const contactServer = contactApp.getHttpServer();
    const body = { name: "Ada", email: "ada@example.com", subject: "Hello", category: "support", message: "A message of ten or more." };
    const send = (b: unknown) => request(contactServer).post("/v1/public/contact").send(b as object);
    try {
      await sql.query("DELETE FROM contact_messages");
      const sent = await send({ ...body, website: "" });
      expect(sent.status).toBe(201);
      check("ContactResult", sent.body);
      const honeypot = await send({ ...body, website: "x" });
      expect(honeypot.status).toBe(202);
      check("ContactResult", honeypot.body);
      expect(honeypot.body).toEqual({ status: "queued" });
      const invalid = await send({ ...body, category: "sales", extra: 1 });
      expect(invalid.status).toBe(422);
      check("ContactInvalid", invalid.body);
      expect(invalid.body.error.code).toBe("contact_invalid");
      expect(invalid.body.fields.sort()).toEqual(["body", "category"]);
      const malformed = await request(contactServer).post("/v1/public/contact").set("Content-Type", "application/json").send("{ not json");
      expect(malformed.status).toBe(400);
      check("Error", malformed.body);
      const big = await send({ ...body, message: "x".repeat(17 * 1024) });
      expect(big.status).toBe(413);
      check("Error", big.body);
      const limited = await send(body);
      expect(limited.status).toBe(429);
      check("Error", limited.body);
      expect(limited.headers["retry-after"]).toBeDefined();
      check("ContactRequest", body);
      rejects("ContactRequest", { ...body, website: "x" });
      rejects("ContactRequest", { ...body, category: "sales" });
      rejects("ContactRequest", { ...body, extra: 1 });
      rejects("ContactResult", { status: "failed" });
      rejects("ContactInvalid", { error: invalid.body.error, fields: [] });
      expect(spec.components.schemas.ContactCategory.enum).toEqual(["general", "support", "partnership"]);
    } finally {
      await sql.query("DELETE FROM contact_messages");
      await contactApp.close();
    }
  });

  it("Code Search Trip open (0.31.0): a dealt open and its replay validate, another module carries no codeSearchBoards, a stripped board is refused", async () => {
    const records = loadSampleRecords();
    expect(records, "test/fixtures/code-search-sample.json is missing").toBeDefined();
    // The shared app has the dev switch off (the default); a second app deals from items.
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue({ ...loadConfig(process.env), dealFromItems: ["code-search"] })
      .compile();
    const dealApp = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
    configureApp(dealApp);
    await dealApp.listen(0, "127.0.0.1");
    const dealServer = dealApp.getHttpServer();
    const playerUid = `spec-cs-${randomUUID()}`;
    const player = { Authorization: `Bearer ${emulatorToken(playerUid)}` };
    try {
      await clearCodeSearchItems(sql);
      await insertCodeSearchItems(sql, records!);
      expect((await request(dealServer).put("/v1/me").set(player)).status).toBe(201);
      const key = newKey();
      const opened = await request(dealServer).post("/v1/trips").set(player).set("Idempotency-Key", key).send(openBody("code-search"));
      expect(opened.status).toBe(201);
      check("FlightSegmentEnvelope", opened.body);
      expect(opened.body.codeSearchBoards).toHaveLength(10);
      const replay = await request(dealServer).post("/v1/trips").set(player).set("Idempotency-Key", key).send(openBody("code-search"));
      expect(replay.status).toBe(200);
      check("FlightSegmentEnvelope", replay.body);
      expect(replay.body.codeSearchBoards).toEqual(opened.body.codeSearchBoards);
      check("CodeSearchBoard", opened.body.codeSearchBoards[0]);

      const other = await request(dealServer).post("/v1/trips").set(player).set("Idempotency-Key", newKey()).send(openBody("identifier"));
      expect(other.status).toBe(201);
      check("FlightSegmentEnvelope", other.body);
      expect(other.body).not.toHaveProperty("codeSearchBoards");

      // Contract strictness: an unknown key, a short deck and a missing board key are all refused.
      const board = opened.body.codeSearchBoards[0];
      rejects("CodeSearchBoard", { ...board, answer: "x" });
      rejects("CodeSearchBoard", { ...board, clueMode: "Hard" });
      const { durationSeconds: _d, ...withoutClock } = board;
      rejects("CodeSearchBoard", withoutClock);
      rejects("CodeSearchTarget", { ...board.targets[0], cells: [{ row: 0 }] });
      rejects("FlightSegmentEnvelope", { ...opened.body, codeSearchBoards: opened.body.codeSearchBoards.slice(1) });
      // With the switch off (the shared app, the default) a Code Search open validates without the field.
      const client = await request(server).post("/v1/trips").set(player).set("Idempotency-Key", newKey()).send(openBody("code-search"));
      expect(client.status).toBe(201);
      check("FlightSegmentEnvelope", client.body);
      expect(client.body).not.toHaveProperty("codeSearchBoards");
    } finally {
      await clearCodeSearchItems(sql);
      await dealApp.close();
    }
  });

  it("server-dealt Military Trip (0.46.0): the golden fixture validates; a stripped or extended Flight, a bad mode and a bad manifest entry are refused", () => {
    const fixture = JSON.parse(readFileSync(new URL("../contracts/trip-open.choice.v1.json", import.meta.url), "utf8"));
    const first = fixture.cases[0];
    check("Flight", first.flights[0]);
    for (const c of fixture.cases) for (const f of c.flights) check("Flight", f);
    expect(first.flights).toHaveLength(10);
    // A no-CDN photo is a valid ImageRef too (the null link with its reason).
    check("Flight", { ...first.flights[0], photo: { ...first.flights[0].photo, url: null, expiresAt: null, reason: "cdn_not_configured" } });
    rejects("Flight", { ...first.flights[0], answer: "x" });
    rejects("Flight", { ...first.flights[0], kind: "matching" });
    rejects("Flight", { ...first.flights[0], options: first.flights[0].options.slice(1) });
    const { correctIndex: _c, ...withoutIndex } = first.flights[0];
    rejects("Flight", withoutIndex);
    const trip = {
      tripId: first.tripId, module: "aircraft-identifier-military", rank: "trainee", pleasureCruise: false, status: "open", flightCount: 10, roundsBanked: 0,
      currentRoundId: null, perfectStreak: 0, localDate: "2026-12-08", utcOffsetMinutes: 0, contentVersion: fixture.release.contentVersion,
      openedAt: "2026-12-08T12:00:00.000Z", expiresAt: "2026-12-08T12:30:00.000Z", closedAt: null,
    };
    check("FlightSegment", { ...trip, ...first.trip });
    check("FlightSegment", trip); // abandon and complete carry neither field
    check("FlightSegment", { ...trip, mode: "client", release: null });
    rejects("FlightSegment", { ...trip, mode: "hybrid" });
    rejects("FlightSegment", { ...trip, release: { version: 0, contentVersion: "r1-abc" } });
    check("ManifestModule", { id: "aircraft-identifier-military", enabled: true, contentVersion: fixture.release.contentVersion, assetBundleUrl: null });
    check("ManifestModule", { id: "aircraft-identifier-military", enabled: true, contentVersion: null, assetBundleUrl: null });
    rejects("ManifestModule", { id: "aircraft-identifier-military", enabled: true, contentVersion: "has spaces", assetBundleUrl: null });
    check("ContentVersionMismatch", { error: { code: "content_version_mismatch", message: "x", requestId: "r" }, activeContentVersion: fixture.release.contentVersion });
    rejects("ContentVersionMismatch", { error: { code: "content_version_mismatch", message: "x", requestId: "r" } });
  });

  it("Miles packs: a real purchase response, the product lists and a staff row validate against the spec", async () => {
    await seedDemoProducts(sql);
    // The purchase route needs the fake store, which the shared app does not have: a second app with STORE_VERIFIER=fake.
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue({ ...loadConfig(process.env), storeVerifier: "fake" })
      .compile();
    const fakeApp = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
    configureApp(fakeApp);
    await fakeApp.listen(0, "127.0.0.1");
    const buyerUid = `spec-miles-${randomUUID()}`;
    const buyer = `firebase:demo-airplane-games:${buyerUid}`;
    const buyerAuth = { Authorization: `Bearer ${emulatorToken(buyerUid)}` };
    const staff = { Authorization: `Bearer ${emulatorToken("staff")}` };
    try {
      expect((await request(fakeApp.getHttpServer()).put("/v1/me").set(buyerAuth)).status).toBe(201);
      const ref = fakeReference({ productId: DEMO_MILES_5000, purchasedAtSec: 1_000_000_000 + Math.floor(Math.random() * 900_000_000) });
      const bought = await request(fakeApp.getHttpServer())
        .post("/v1/purchases")
        .set(buyerAuth)
        .send({ store: "google", productId: DEMO_MILES_5000, purchaseToken: ref });
      expect(bought.status).toBe(200);
      check("StorePurchaseResponse", bought.body);
      expect(bought.body.storePurchase).toMatchObject({ kind: "miles_pack", grantedMiles: 5000, grantedHints: null, grantedUntil: null });
      const replay = await request(fakeApp.getHttpServer())
        .post("/v1/purchases")
        .set(buyerAuth)
        .send({ store: "google", productId: DEMO_MILES_5000, purchaseToken: ref });
      check("StorePurchaseResponse", replay.body);
      expect(replay.body.replayed).toBe(true);
      rejects("StorePurchase", { ...bought.body.storePurchase, grantedMiles: 0 });
      const { grantedMiles: _gm, ...withoutMiles } = bought.body.storePurchase;
      rejects("StorePurchase", withoutMiles);

      const products = await request(server).get("/v1/store/products").set(buyerAuth);
      expect(products.status).toBe(200);
      check("StoreProductList", products.body);
      // The shared database may hold other tests' Miles packs; the two seeded ones are always there.
      const seeded = products.body.products.filter((p: { productId: string }) => p.productId.startsWith("aa.miles."));
      expect(seeded.map((p: { miles: number }) => p.miles)).toEqual([25000, 5000]);
      const admin = await request(server).get("/v1/admin/store/products").set(staff);
      expect(admin.status).toBe(200);
      check("AdminStoreProductList", admin.body);
      rejects("AdminStoreProduct", { ...admin.body.products[0], miles: 0 });
      rejects("StoreProduct", { productId: "aa.miles.5000", kind: "miles_pack", miles: 1_000_001 });

      const staffList = await request(server).get(`/v1/admin/store/purchases?player=${encodeURIComponent(buyer)}`).set(staff);
      expect(staffList.status).toBe(200);
      check("StaffStorePurchaseList", staffList.body);
      expect(staffList.body.purchases[0]).toMatchObject({ kind: "miles_pack", grant: { type: "miles", miles: 5000 } });
      check("StaffStoreGrant", { type: "miles", miles: 5 });
      rejects("StaffStoreGrant", { type: "miles", miles: 5, hints: 5 });
      rejects("StaffStoreGrant", { type: "miles", miles: 0 });
      rejects("StaffStoreGrant", { type: "miles" });
    } finally {
      await sql.query("DELETE FROM players WHERE id = $1", [buyer]);
      await fakeApp.close();
    }
  });

  it("admin routes: staff player search and awards validate against the spec", async () => {
    const staff = { Authorization: `Bearer ${emulatorToken("staff")}` };
    const tag = `Q${Array.from({ length: 5 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join("")}`;
    const mk = async (callsign: string) => {
      const principal = `firebase:demo-airplane-games:spec-ps-${randomUUID()}`;
      await sql.query("INSERT INTO players (id, created_at, updated_at, callsign, callsign_claimed_at) VALUES ($1, now(), now(), $2, now())", [principal, callsign]);
      return principal;
    };
    const ids = [await mk(`${tag}ONE`), await mk(`${tag}TWO`)];
    try {
      const base = `/v1/admin/players?q=${tag}&limit=1`;
      const page = await request(server).get(base).set(staff);
      expect(page.status).toBe(200);
      check("AdminPlayerPage", page.body);
      expect(page.body.players).toHaveLength(1);
      expect(page.body.nextCursor).toEqual(expect.any(String));
      const next = await request(server).get(`${base}&cursor=${page.body.nextCursor}`).set(staff);
      expect(next.status).toBe(200);
      check("AdminPlayerPage", next.body);
      expect(next.body.players).toHaveLength(1);
      expect(next.body.nextCursor).toBeNull();
      for (const row of [...page.body.players, ...next.body.players]) check("AdminPlayerRow", row);
      rejects("AdminPlayerRow", { ...page.body.players[0], email: "a@b.co" });
      rejects("AdminPlayerPage", { ...page.body, extra: 1 });

      const badSearch = await request(server).get("/v1/admin/players?q=a@b.co").set(staff);
      expect(badSearch.status).toBe(400);
      check("Error", badSearch.body);

      const awardsUrl = (principal: string) => `/v1/admin/players/${encodeURIComponent(principal)}/awards`;
      const awards = await request(server).get(awardsUrl(ids[0] as string)).set(staff);
      expect(awards.status).toBe(200);
      check("AdminPlayerAwards", awards.body);
      rejects("AdminPlayerAwards", { ...awards.body, email: "a@b.co" });

      const missing = await request(server).get(awardsUrl(`firebase:demo-airplane-games:nobody-${randomUUID()}`)).set(staff);
      expect(missing.status).toBe(404);
      check("Error", missing.body);
      expect(missing.body.error.code).toBe("player_not_found");
      const badAwards = await request(server).get(`${awardsUrl(ids[0] as string)}?x=1`).set(staff);
      expect(badAwards.status).toBe(400);
      check("Error", badAwards.body);
    } finally {
      await sql.query("DELETE FROM players WHERE id = ANY($1::text[])", [ids]);
    }
  });

  it("admin routes: staff purchases and entitlements validate against the spec", async () => {
    const staff = { Authorization: `Bearer ${emulatorToken("staff")}` };
    await seedDemoProducts(sql);
    const buyerUid = `spec-buyer-${randomUUID()}`;
    const buyer = `firebase:demo-airplane-games:${buyerUid}`;
    expect((await request(server).put("/v1/me").set({ Authorization: `Bearer ${emulatorToken(buyerUid)}` })).status).toBe(201);
    try {
      const googleToken = `spec-google-${randomUUID()}`;
      await sql.query(
        `INSERT INTO store_transactions (store, transaction_ref, player_id, product_id, kind, environment, order_id, original_ref, purchased_at, granted_hints, granted_until)
         VALUES ('apple', $1, $3, $4, 'hint_pack', 'sandbox', NULL, NULL, now(), 5, NULL),
                ('google', $2, $3, $5, 'first_class_pass', 'sandbox', 'GPA.1', $2, now(), NULL, now() + interval '30 days')`,
        [`spec-${randomUUID()}`, googleToken, buyer, DEMO_HINT_5, DEMO_PASS_MONTHLY],
      );
      await sql.query(
        "INSERT INTO store_subscriptions (store, original_ref, player_id, product_id, status, expires_at, period_expires_at, state_as_of, last_event_at) VALUES ('google', $1, $2, $3, 'active', now() + interval '30 days', now() + interval '30 days', now(), now())",
        [`spec-orig-${randomUUID()}`, buyer, DEMO_PASS_MONTHLY],
      );
      await sql.query("UPDATE players SET first_class_until = now() + interval '30 days' WHERE id = $1", [buyer]);

      const base = `/v1/admin/store/purchases?player=${encodeURIComponent(buyer)}&limit=1`;
      const page = await request(server).get(base).set(staff);
      expect(page.status).toBe(200);
      check("StaffStorePurchaseList", page.body);
      expect(page.body.purchases).toHaveLength(1);
      expect(page.body.nextCursor).toEqual(expect.any(String));
      const next = await request(server).get(`${base}&cursor=${page.body.nextCursor}`).set(staff);
      expect(next.status).toBe(200);
      check("StaffStorePurchaseList", next.body);
      const both = [...page.body.purchases, ...next.body.purchases];
      expect(both.map((p: { grant: { type: string } }) => p.grant.type).sort()).toEqual(["first_class_pass", "hints"]);
      for (const row of both) check("StaffStorePurchase", row);
      expect(JSON.stringify(both)).not.toContain(googleToken);
      const empty = await request(server).get(`/v1/admin/store/purchases?player=${encodeURIComponent(`firebase:demo-airplane-games:nobody-${randomUUID()}`)}`).set(staff);
      expect(empty.status).toBe(200);
      check("StaffStorePurchaseList", empty.body);

      const badCursor = await request(server).get("/v1/admin/store/purchases?cursor=AAAA").set(staff);
      expect(badCursor.status).toBe(400);
      check("Error", badCursor.body);

      const ent = await request(server).get(`/v1/admin/store/players/${encodeURIComponent(buyer)}/entitlements`).set(staff);
      expect(ent.status).toBe(200);
      check("StaffEntitlements", ent.body);
      expect(ent.body.subscriptions).toHaveLength(1);
      expect(ent.body.firstClassPass).toBe(true);
      const missing = await request(server)
        .get(`/v1/admin/store/players/${encodeURIComponent(`firebase:demo-airplane-games:nobody-${randomUUID()}`)}/entitlements`)
        .set(staff);
      expect(missing.status).toBe(404);
      check("Error", missing.body);
      expect(missing.body.error.code).toBe("player_not_found");

      rejects("StaffStorePurchaseList", { ...page.body, extra: 1 });
      rejects("StaffStorePurchase", { ...page.body.purchases[0], commerceToken: "x" });
      rejects("StaffEntitlements", { ...ent.body, commerceToken: "x" });
      rejects("StaffStoreSubscription", { ...ent.body.subscriptions[0], extra: 1 });
      const { grant: _grant, ...withoutGrant } = page.body.purchases[0];
      rejects("StaffStorePurchase", withoutGrant);
      // A grant carrying both shapes, or missing its own field, matches no branch of the oneOf.
      rejects("StaffStoreGrant", { type: "hints", hints: 5, until: "2026-01-01T00:00:00.000Z" });
      rejects("StaffStoreGrant", { type: "first_class_pass", until: "2026-01-01T00:00:00.000Z", hints: 5 });
      rejects("StaffStoreGrant", { type: "hints", until: "2026-01-01T00:00:00.000Z" });
    } finally {
      await sql.query("DELETE FROM players WHERE id = $1", [buyer]);
    }
  });

  it("content: the manifest and each served document validate against the spec, headers included (slice T4)", async () => {
    const manifest = await request(server).get("/v1/content/manifest").set(auth);
    expect(manifest.status).toBe(200);
    check("ContentManifest", manifest.body);
    expect(manifest.headers["cache-control"]).toBe(spec.components.headers.NoCache.schema.const);
    expect(manifest.headers["etag"]).toMatch(new RegExp(spec.components.headers.ETag.schema.pattern));
    const schemaOf: Record<string, string> = {
      "field-awards": "FieldAwardCatalogDocument",
      "clipper-cards": "ClipperCardCatalogDocument",
      "aircraft-tags": "AircraftTagDocument",
    };
    expect(manifest.body.documents.length).toBeGreaterThanOrEqual(2);
    for (const entry of manifest.body.documents as { name: string; url: string }[]) {
      const served = await request(server).get(entry.url).set(auth);
      expect(served.status, entry.url).toBe(200);
      check(schemaOf[entry.name] as string, served.body);
      expect(served.headers["cache-control"]).toBe(spec.components.headers.Immutable.schema.const);
      expect(served.headers["etag"]).toMatch(new RegExp(spec.components.headers.ETag.schema.pattern));
    }
    const missing = await request(server).get("/v1/content/documents/field-awards/999").set(auth);
    expect(missing.status).toBe(404);
    check("Error", missing.body);
    expect((await request(server).get("/v1/content/manifest")).status).toBe(401);
  });

  it("logbook: a real response (with history) validates against the spec, headers and 304 included (slice T5)", async () => {
    const reader = { Authorization: `Bearer ${emulatorToken(`uid-${randomUUID()}`)}` };
    expect((await request(server).put("/v1/me").set(reader)).status).toBe(201);
    const empty = await request(server).get("/v1/me/logbook").set(reader);
    expect(empty.status).toBe(200);
    check("LogbookEnvelope", empty.body);

    // History: one completed identifier segment (two Cards) and one open segment with a banked Round.
    const opened = await request(server).post("/v1/trips").set(reader).set("Idempotency-Key", newKey()).send(openBody("identifier"));
    expect(opened.status).toBe(201);
    const tripId = opened.body.trip.tripId as string;
    for (let n = 0; n < 10; n += 1) {
      const issued = await request(server).post("/v1/rounds").set(reader).send({ tripId });
      const roundId = issued.body.round.roundId as string;
      await sql.query("UPDATE rounds SET issued_at = issued_at - interval '10 seconds' WHERE id = $1", [roundId]);
      const key = n % 2 === 0 ? "787" : "A320";
      const banked = await request(server)
        .post(`/v1/rounds/${roundId}/result`).set(reader)
        .send({ finished: true, errorCount: 0, usedHint: false, timeRemainingFraction: 0.9, ...factsFor("identifier", { aircraftKey: key }) });
      expect(banked.status, JSON.stringify(banked.body)).toBe(200);
    }
    const completed = await request(server).post(`/v1/trips/${tripId}/complete`).set(reader);
    expect(completed.status).toBe(200);

    const res = await request(server).get("/v1/me/logbook").set(reader);
    expect(res.status).toBe(200);
    check("LogbookEnvelope", res.body);
    expect(res.body.logbook.recentTrips).toHaveLength(1);
    expect(res.body.logbook.clipperCards).toHaveLength(2);
    expect(res.body.logbook.fieldAwards.awards.some((a: { earned: boolean }) => a.earned)).toBe(true);
    expect(res.headers["cache-control"]).toBe(spec.components.headers.PrivateNoCache.schema.const);
    expect(res.headers["etag"]).toMatch(new RegExp(spec.components.headers.ETag.schema.pattern));
    const notModified = await request(server).get("/v1/me/logbook").set(reader).set("If-None-Match", res.headers["etag"] as string);
    expect(notModified.status).toBe(304);
    expect(notModified.headers["cache-control"]).toBe(spec.components.headers.PrivateNoCache.schema.const);
    expect(notModified.headers["etag"]).toBe(res.headers["etag"]);

    // The declared responses are exactly the ones the route can answer.
    expect(Object.keys(spec.paths["/v1/me/logbook"].get.responses).sort()).toEqual(["200", "304", "401", "404", "426", "429", "503"]);
    expect(spec.paths["/v1/me/logbook"].get["x-planned"]).toBeUndefined();
    const stranger = { Authorization: `Bearer ${emulatorToken(`uid-${randomUUID()}`)}` };
    const missing = await request(server).get("/v1/me/logbook").set(stranger);
    expect(missing.status).toBe(404);
    check("Error", missing.body);

    // The schema is strict.
    rejects("LogbookEnvelope", { logbook: { ...res.body.logbook, extra: 1 } });
    rejects("LogbookEnvelope", { logbook: { ...res.body.logbook, recentTrips: Array(21).fill(res.body.logbook.recentTrips[0]) } });
    rejects("LogbookEnvelope", { logbook: { ...res.body.logbook, fieldAwards: { ...res.body.logbook.fieldAwards, awards: [{ id: "first-solo", current: 0, target: 1, earned: false, earnedAt: null }] } } });
    rejects("LogbookEnvelope", res.body.logbook);
  });

  it("request schemas accept and reject the same bodies as the server", async () => {
    const result = { finished: true, errorCount: 0, usedHint: false, timeRemainingFraction: 0.5, ...factsFor("atc-match") };
    const open = openBody("atc-match");
    const facts = "RoundResultWithFlightFactsRequest";
    const cases: { schema: string; body: unknown; ok: boolean }[] = [
      { schema: facts, body: result, ok: true },
      { schema: facts, body: { ...result, errorCount: 1000, attempts: 1000 }, ok: true },
      { schema: facts, body: { ...result, errorCount: 1001 }, ok: false },
      { schema: facts, body: { ...result, errorCount: 1.5 }, ok: false },
      { schema: facts, body: { ...result, timeRemainingFraction: 1.01 }, ok: false },
      { schema: facts, body: { ...result, extra: 1 }, ok: false },
      { schema: facts, body: { ...result, answerMs: 1_800_001 }, ok: false },
      { schema: facts, body: { ...result, aircraftKey: "" }, ok: false },
      { schema: facts, body: { finished: true, errorCount: 0, usedHint: false, timeRemainingFraction: 0.5 }, ok: false },
      // 0.49.0 picks: option ids A-D, at most 4, no repeats ([] is a timeout).
      { schema: facts, body: { ...result, picks: ["B", "A"] }, ok: true },
      { schema: facts, body: { ...result, picks: [] }, ok: true },
      { schema: facts, body: { ...result, picks: ["A", "B", "C", "D"] }, ok: true },
      { schema: facts, body: { ...result, picks: ["E"] }, ok: false },
      { schema: facts, body: { ...result, picks: ["A", "B", "C", "D", "A"] }, ok: false },
      { schema: facts, body: { ...result, picks: ["A", "A"] }, ok: false },
      { schema: facts, body: { ...result, picks: "A" }, ok: false },
      { schema: "SetActiveRankRequest", body: { rank: "trainee" }, ok: true },
      { schema: "SetActiveRankRequest", body: { rank: "admiral" }, ok: false },
      { schema: "StartRoundInSegmentRequest", body: { tripId: randomUUID() }, ok: true },
      { schema: "StartRoundInSegmentRequest", body: { module: "atc-match" }, ok: false },
      { schema: "StartRoundInSegmentRequest", body: { tripId: randomUUID(), module: "atc-match" }, ok: false },
      { schema: "OpenFlightSegmentRequest", body: open, ok: true },
      { schema: "OpenFlightSegmentRequest", body: { ...open, module: "bogus" }, ok: false },
      { schema: "OpenFlightSegmentRequest", body: { ...open, flightCount: 9 }, ok: false },
      { schema: "OpenFlightSegmentRequest", body: { ...open, utcOffsetMinutes: 841 }, ok: false },
      { schema: "OpenFlightSegmentRequest", body: { ...open, utcOffsetMinutes: -721 }, ok: false },
      { schema: "OpenFlightSegmentRequest", body: { ...open, localDate: "29/10/2026" }, ok: false },
      { schema: "OpenFlightSegmentRequest", body: { ...open, rank: "captain" }, ok: false },
    ];
    const player = { Authorization: `Bearer ${emulatorToken(`uid-${randomUUID()}`)}` };
    await request(server).put("/v1/me").set(player);
    for (const { schema, body, ok } of cases) {
      const validate = ajv.compile({ $ref: `spec#/components/schemas/${schema}` });
      expect(validate(body), `${schema} ${JSON.stringify(body)}`).toBe(ok);
      const path =
        schema === facts
          ? `/v1/rounds/${randomUUID()}/result`
          : schema === "SetActiveRankRequest"
            ? "/v1/me/active-rank"
            : schema === "OpenFlightSegmentRequest"
              ? "/v1/trips"
              : "/v1/rounds";
      const method = schema === "SetActiveRankRequest" ? "put" : "post";
      const res = await request(server)[method](path).set(player).set("Idempotency-Key", newKey()).send(body as object);
      // Server-side: invalid bodies are 400; valid ones get past validation (any non-400 status).
      expect(res.status === 400, `server ${schema} ${JSON.stringify(body)} -> ${res.status}`).toBe(!ok);
    }
  });

  it("response schemas are strict: an extra field or wrong enum fails validation", () => {
    rejects("ProgressEnvelope", { progress: { nope: 1 } });
    rejects("PurchaseResponse", { purchase: { hints: 10, priceMiles: 5000 }, progress: {} });
    rejects("Error", { error: { code: "made_up", message: "x", requestId: "y" } });
  });
});

describe("openapi contract: planned schemas are coherent (not served yet)", () => {
  const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
  ajv.addSchema({ $id: "spec", components: spec.components });
  const valid = (schemaName: string, value: unknown) =>
    ajv.compile({ $ref: `spec#/components/schemas/${schemaName}` })(value) as boolean;

  it("planned request bodies are strict", () => {
    const open = { module: "identifier", flightCount: 10, localDate: "2026-10-29", utcOffsetMinutes: 330, contentVersion: "2026-10-28+a41ae3b7" };
    expect(valid("OpenFlightSegmentRequest", open)).toBe(true);
    expect(valid("OpenFlightSegmentRequest", { ...open, flightCount: 9 })).toBe(false);
    expect(valid("OpenFlightSegmentRequest", { ...open, utcOffsetMinutes: 841 })).toBe(false);
    expect(valid("OpenFlightSegmentRequest", { ...open, localDate: "29/10/2026" })).toBe(false);
    expect(valid("OpenFlightSegmentRequest", { ...open, rank: "captain" })).toBe(false);

    const tripId = randomUUID();
    expect(valid("StartRoundInSegmentRequest", { tripId })).toBe(true);
    expect(valid("StartRoundInSegmentRequest", { module: "identifier" })).toBe(false);
    expect(valid("StartRoundInSegmentRequest", { tripId, module: "identifier" })).toBe(false);

    const facts = { finished: true, errorCount: 0, usedHint: false, timeRemainingFraction: 0.8, aircraftKey: "787", answerMs: 1500, attempts: 1 };
    expect(valid("RoundResultWithFlightFactsRequest", facts)).toBe(true);
    expect(valid("RoundResultWithFlightFactsRequest", { ...facts, aircraftKey: null })).toBe(true);
    expect(valid("RoundResultWithFlightFactsRequest", { ...facts, aircraftKey: "mil-a4" })).toBe(true);
    expect(valid("RoundResultWithFlightFactsRequest", { ...facts, aircraftKey: "" })).toBe(false);
    expect(valid("RoundResultWithFlightFactsRequest", { ...facts, answerMs: -1 })).toBe(false);
    const { attempts: _attempts, ...withoutAttempts } = facts;
    expect(valid("RoundResultWithFlightFactsRequest", withoutAttempts)).toBe(false);
    expect(valid("RoundResultWithFlightFactsRequest", { ...facts, extra: 1 })).toBe(false);
  });

  it("the documented commercial key list equals the seeded Card catalog exactly", () => {
    const text: string = spec.components.schemas.RoundResultWithFlightFactsRequest.description;
    const listed = /\(U9: ([^)]*)\)/.exec(text.replace(/\s+/g, " "))?.[1]?.split(" ") ?? [];
    expect([...listed].sort()).toEqual([...SEED_COMMERCIAL_CARD_KEYS].sort());
  });

  it("the manifest keeps Unity's ManifestWire and ModuleWire fields (ApiWireModels.cs)", () => {
    const manifest = spec.components.schemas.ContentManifest;
    for (const field of ["version", "generatedAtUtc", "modules"]) expect(manifest.required).toContain(field);
    expect(Object.keys(spec.components.schemas.ManifestModule.properties).sort()).toEqual(
      ["assetBundleUrl", "contentVersion", "enabled", "id"],
    );
    const sample = {
      version: "m-3f2a9c",
      generatedAtUtc: "2026-10-29T12:00:00Z",
      modules: MODULE_IDS.map((id) => ({ id, enabled: true, contentVersion: null, assetBundleUrl: null })),
      documents: [
        { name: "field-awards", format: "field-awards.v1", version: 1, sha256: "a".repeat(64), byteSize: 9000, url: "/v1/content/documents/field-awards/1" },
      ],
    };
    expect(valid("ContentManifest", sample)).toBe(true);
    expect(valid("ContentManifest", { ...sample, modules: [{ id: "identifier", enabled: false, contentVersion: null, assetBundleUrl: null }] })).toBe(false);
  });

  it("the Field Award catalog keys the 28 Unity code ids", () => {
    const ids: string[] = spec.components.schemas.FieldAwardId.enum;
    expect(ids).toHaveLength(28);
    expect(new Set(ids).size).toBe(28);
    const award = {
      id: "first-flight", sheetId: "first-solo", sheetRow: 2, title: "First Solo", criteria: "Complete your first Trip.",
      thresholdCell: "1 Trip", target: 1, metric: "trips-completed", hidden: false, rulings: [],
    };
    const doc = {
      format: "field-awards.v1", version: 1, awards: [award],
      source: { file: "Field Awards #1.xlsx", sha256: "a41ae3b7a4d9a237c0aa4bb1919e77934484e61c511ccb641d053a7a0a76e593", importDate: "2026-10-28" },
    };
    expect(valid("FieldAwardCatalogDocument", doc)).toBe(true);
    expect(valid("FieldAwardCatalogDocument", { ...doc, awards: [{ ...award, id: "first-solo" }] })).toBe(false);
    expect(valid("FieldAwardCatalogDocument", { ...doc, awards: [{ ...award, miles: 100 }] })).toBe(false);
  });

  it("planned media schemas accept their samples and stay strict (plan T0)", () => {
    const licence = { credit: "A. Pilot", licenceName: "CC BY 4.0", licenceUrl: "https://example.org/l", sourceUrl: null, attributionText: null, creditRequired: true };
    const version = {
      version: 1, sha256: "a".repeat(64), contentType: "image/jpeg", byteSize: 1000, width: 800, height: 600, licence,
      description: null, title: null, rights: null, publishedAt: null, createdAt: "2026-11-03T12:00:00Z",
    };
    const item = {
      id: "med-1", state: "unverified", revision: 1, draftVersion: 1, publishedVersion: null, draft: version, submission: null, review: null,
      createdAt: "2026-11-03T12:00:00Z", updatedAt: "2026-11-03T12:00:00Z",
    };
    expect(valid("MediaItem", item)).toBe(true);
    expect(valid("MediaItem", { ...item, owner: "firebase:demo-airplane-games:u1" })).toBe(true); // admin callers only
    expect(valid("MediaItem", { ...item, state: "deleted" })).toBe(false);
    expect(valid("MediaItem", { ...item, extra: 1 })).toBe(false);
    for (const id of ["med-0", "med-01", "med-1234567890123456", "mil-a1", "med-", "med--1"]) {
      expect(valid("MediaId", id), id).toBe(false);
    }
    expect(valid("MediaId", "med-999999999999999")).toBe(true); // 15 digits: a JavaScript-safe integer

    const ref = { mediaId: "med-1", version: 1, sha256: "a".repeat(64), contentType: "image/png", width: 8, height: 8, licence };
    const signed = { ...ref, url: "https://cdn.example.org/x?token=t&expires=1", expiresAt: "2026-11-04T12:00:00Z", reason: null };
    const unsigned = { ...ref, url: null, expiresAt: null, reason: "cdn_not_configured" };
    expect(valid("ImageRef", signed)).toBe(true);
    expect(valid("ImageRef", unsigned)).toBe(true);
    expect(valid("ImageRef", { ...signed, expiresAt: null })).toBe(false); // url and expiresAt are both set or both null
    expect(valid("ImageRef", { ...unsigned, reason: null })).toBe(false);
    expect(valid("ImageRef", { ...signed, reason: "cdn_not_configured" })).toBe(false);
    expect(valid("ImageRef", { ...signed, owner: "x" })).toBe(false);

    expect(valid("MediaList", { items: [item], nextCursor: null })).toBe(true);
    expect(valid("MediaList", { items: [item] })).toBe(false);
    expect(valid("MediaImages", { images: [signed] })).toBe(true);
    expect(valid("MediaEditRequest", { revision: 2, licence: { credit: null, creditRequired: false }, note: "fix" })).toBe(true);
    expect(valid("MediaEditRequest", { revision: 2, licence: { licenceUrl: "ftp://x" } })).toBe(false);
    expect(valid("MediaEditRequest", { licence: { credit: "x" } })).toBe(false);
    expect(valid("MediaEditRequest", { revision: 2, licence: { credit: "x" } })).toBe(true);
    expect(valid("MediaEditRequest", { revision: 2 })).toBe(false); // licence or description is required
    expect(valid("MediaEditRequest", { revision: 2, description: "Line\nTwo" })).toBe(true);
    expect(valid("MediaEditRequest", { revision: 2, description: null })).toBe(true);
    expect(valid("MediaEditRequest", { revision: 2, description: "x".repeat(2001) })).toBe(false);
    expect(valid("MediaRightsRequest", { revision: 2, statement: "v1_own" })).toBe(true);
    expect(valid("MediaRightsRequest", { revision: 2, statement: "d1_private_review" })).toBe(false); // never accepted on the wire
    expect(valid("MediaRightsRequest", { revision: 2 })).toBe(false);
    const rights = { statement: "v1_authorised", statedAt: "2026-11-04T12:00:00Z" };
    expect(valid("MediaItem", { ...item, draft: { ...version, description: "A note", rights } })).toBe(true);
    expect(valid("MediaItem", { ...item, draft: { ...version, rights: { ...rights, statedBy: "firebase:demo-airplane-games:u1" } } })).toBe(true); // admin callers only
    expect(valid("MediaItem", { ...item, draft: { ...version, rights: { ...rights, statement: "own" } } })).toBe(false);
    expect(valid("ImageRef", { ...signed, description: "x" })).toBe(false); // staff-only fields are never on an ImageRef
    expect(valid("ImageRef", { ...signed, rights })).toBe(false);
    expect(valid("MediaEditRequest", { revision: 2, note: "fix" })).toBe(false); // a note-only call is not an edit
    expect(valid("MediaEditRequest", { revision: 2, licence: {} })).toBe(false); // an empty licence edit changes nothing
    expect(valid("MediaEditRequest", { revision: 2, licence: { credit: "x" }, owner: "x" })).toBe(false);
    expect(valid("MediaRevisionRequest", { revision: 1, extra: 1 })).toBe(false);
    expect(valid("ContentItemMediaRequest", { mediaId: null, expectedVersion: 3 })).toBe(true);
    expect(valid("ContentItemMediaRequest", { mediaId: "med-7", expectedVersion: 3 })).toBe(true);
    expect(valid("ContentItemMediaRequest", { mediaId: "7", expectedVersion: 3 })).toBe(false);
  });

  it("planned response samples validate", () => {
    const progress = {
      evaluatedAt: "2026-10-29T12:00:00.000Z", version: 3, statusPoints: 1200, miles: 300, hints: 6, certifiedRank: "trainee", activeRank: "trainee", pleasureCruise: false,
      selectableRanks: ["trainee"], nextRank: { rank: "first-officer", statusPoints: 10000 }, perfectStreak: 0, firstClassPass: false,
    };
    const trip = {
      tripId: randomUUID(), module: "aircraft-identifier-military", rank: "trainee", pleasureCruise: false, flights: 10, correct: 10,
      outcome: "all_correct", hintUsed: false, goAround: true, nightTrip: false, bestStreak: 10, miles: 900, statusPoints: 1000,
      localDate: "2026-10-29", completedAt: "2026-10-29T12:00:00Z", catalogVersion: 1,
    };
    const completion = {
      trip,
      fieldAwards: [{ id: "go-around", earnedAt: "2026-10-29T12:00:00Z" }],
      clipperCards: [{ key: "eurofighter typhoon", module: "aircraft-identifier-military", firstCollectedAt: "2026-10-29T12:00:00Z" }],
      hintGrants: [{ kind: "trip_grant", hints: 1, ref: trip.tripId }],
      perfectTripBonus: { statusPoints: 1000, miles: 1000 },
      replayed: false,
      progress,
    };
    expect(valid("FlightSegmentCompletion", completion)).toBe(true);
    expect(valid("FlightSegmentCompletion", { ...completion, perfectTripBonus: null })).toBe(true);
    const { perfectTripBonus: _omitted, ...withoutBonus } = completion;
    expect(valid("FlightSegmentCompletion", withoutBonus)).toBe(false); // required, nullable
    expect(valid("FlightSegmentCompletion", { ...completion, perfectTripBonus: { statusPoints: 1000, miles: 1000, extra: 1 } })).toBe(false);
    expect(valid("FlightSegmentCompletion", { ...completion, perfectTripBonus: { statusPoints: 1000 } })).toBe(false);
    expect(valid("FlightSegmentCompletion", { ...completion, perfectTripBonus: { statusPoints: 1000.5, miles: 1000 } })).toBe(false);
    expect(valid("FlightSegmentCompletion", { ...completion, hintGrants: [{ kind: "starter", hints: 5, ref: "x" }] })).toBe(false);
    expect(valid("ProgressEnvelope", { progress })).toBe(true);

    // 0.51.0 (T31): the member day hint.
    const dayGrant = { kind: "member_day_grant", hints: 1, ref: "2026-12-09" };
    expect(valid("HintGrant", dayGrant)).toBe(true);
    expect(valid("HintGrant", { ...dayGrant, kind: "starter" })).toBe(false);
    expect(valid("HintGrant", { ...dayGrant, extra: 1 })).toBe(false);
    expect(valid("DailyHintResponse", { hintGrants: [dayGrant], progress })).toBe(true);
    expect(valid("DailyHintResponse", { hintGrants: [], progress })).toBe(true);
    expect(valid("DailyHintResponse", { progress })).toBe(false);
    expect(valid("DailyHintResponse", { hintGrants: [{ ...dayGrant, kind: "bogus" }], progress })).toBe(false);
    expect(valid("DailyHintRequest", { localDate: "2026-12-09", utcOffsetMinutes: 330 })).toBe(true);
    expect(valid("DailyHintRequest", { localDate: "2026-12-09", utcOffsetMinutes: 841 })).toBe(false);
    expect(valid("DailyHintRequest", { localDate: "09/12/2026", utcOffsetMinutes: 0 })).toBe(false);
    expect(valid("DailyHintRequest", { localDate: "2026-12-09", utcOffsetMinutes: 0, extra: 1 })).toBe(false);
    expect(valid("DailyHintRequest", { localDate: "2026-12-09" })).toBe(false);
    expect(spec.components.schemas.FlightSegmentEnvelope.required).not.toContain("hintGrants"); // optional
  });
});

describe("openapi contract: the staff edit and publish routes (0.11.0)", () => {
  const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
  ajv.addSchema({ $id: "spec", components: spec.components });
  const check = (schemaName: string, value: unknown) => {
    const validate = ajv.compile({ $ref: `spec#/components/schemas/${schemaName}` });
    expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
  };
  const rejects = (schemaName: string, value: unknown) =>
    expect(ajv.compile({ $ref: `spec#/components/schemas/${schemaName}` })(value), schemaName).toBe(false);
  const staff = { Authorization: `Bearer ${emulatorToken("staff")}` };
  const BASE = "/v1/admin/content/documents";

  afterAll(async () => {
    await sql.query("DELETE FROM content_drafts");
    await frozenDelete(sql, "admin_audit", "action = 'content_publish'");
    const client = await sql.connect();
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE content_documents DISABLE TRIGGER content_documents_immutable");
      await client.query("DELETE FROM content_documents WHERE version > 1 AND name = 'field-awards'");
      await client.query("ALTER TABLE content_documents ENABLE TRIGGER content_documents_immutable");
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });

  it("real list, draft, edit, discard and publish responses and the three refusals validate", async () => {
    await sql.query("DELETE FROM content_drafts");
    const list = await request(server).get(BASE).set(staff);
    expect(list.status).toBe(200);
    check("ContentDraftList", list.body);
    const read = await request(server).get(`${BASE}/field-awards/draft`).set(staff);
    check("ContentDraftDetail", read.body);
    const edit = { draftVersion: read.body.draftVersion, awards: [{ id: "century", title: "Century (edited)", target: 120 }] };
    check("FieldAwardsDraftEdit", edit);
    const edited = await request(server).patch(`${BASE}/field-awards/draft`).set(staff).send(edit);
    expect(edited.status).toBe(200);
    check("ContentDraft", edited.body);
    check("ContentDraftDetail", (await request(server).get(`${BASE}/field-awards/draft`).set(staff)).body);
    rejects("FieldAwardsDraftEdit", { ...edit, awards: [{ id: "century", metric: "x", title: "a" }] });
    rejects("FieldAwardsDraftEdit", { ...edit, awards: [{ id: "century", target: 0 }] });
    check("ClipperCardsDraftEdit", { draftVersion: 0, names: [{ key: "787", name: "Boeing 787" }] });
    check("AircraftTagsDraftEdit", { draftVersion: 0, entries: [{ cardKey: "787", tags: ["heavy"] }] });
    rejects("AircraftTagsDraftEdit", { draftVersion: 0, entries: [{ cardKey: "787", tags: ["heavy", "heavy"] }] });

    const stale = await request(server).post(`${BASE}/field-awards/publish`).set(staff).send({ draftVersion: 0 });
    expect(stale.status).toBe(409);
    check("Error", stale.body);
    expect(stale.body.error.code).toBe("version_conflict");

    const published = await request(server).post(`${BASE}/field-awards/publish`).set(staff).send({ draftVersion: edited.body.draftVersion, note: "contract test" });
    expect(published.status).toBe(201);
    check("ContentPublishResult", published.body);
    const nothing = await request(server).post(`${BASE}/field-awards/publish`).set(staff).send({ draftVersion: published.body.draftVersion });
    expect(nothing.status).toBe(409);
    expect(nothing.body.error.code).toBe("nothing_to_publish");
    check("Error", nothing.body);

    await sql.query("INSERT INTO content_drafts (name, version, edits, updated_by) VALUES ('aircraft-tags', 1, $1::jsonb, 'test')", [JSON.stringify({ tags: { "787": ["bogus"] } })]);
    const invalid = await request(server).get(`${BASE}/aircraft-tags/draft`).set(staff);
    expect(invalid.status).toBe(422);
    expect(invalid.body.error.code).toBe("content_invalid");
    check("Error", invalid.body);
    const cleared = await request(server).post(`${BASE}/aircraft-tags/draft/discard`).set(staff).send({ draftVersion: 1 });
    expect(cleared.status).toBe(200);
    check("ContentDraft", cleared.body);
    check("ContentDraftList", (await request(server).get(BASE).set(staff)).body);
  });
});

describe("openapi contract: the FAQ site document (0.33.0)", () => {
  const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
  ajv.addSchema({ $id: "spec", components: spec.components });
  const validator = (schemaName: string) => ajv.compile({ $ref: `spec#/components/schemas/${schemaName}` });
  const check = (schemaName: string, value: unknown) => {
    const validate = validator(schemaName);
    expect(validate(value), `${schemaName} ${JSON.stringify(validate.errors)}`).toBe(true);
  };
  const staff = { Authorization: `Bearer ${emulatorToken("staff")}` };
  const FAQ = "/v1/admin/content/documents/faq";

  async function cleanFaq() {
    await sql.query("DELETE FROM content_drafts WHERE name = 'faq'");
    await frozenDelete(sql, "admin_audit", "action IN ('content_publish', 'content_import') AND target = 'faq'");
    const client = await sql.connect();
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE content_documents DISABLE TRIGGER content_documents_immutable");
      await client.query("DELETE FROM content_documents WHERE name = 'faq'");
      await client.query("ALTER TABLE content_documents ENABLE TRIGGER content_documents_immutable");
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    resetDocumentMemo();
  }

  beforeAll(cleanFaq);
  afterAll(cleanFaq);

  it("real FaqPublic, FaqExport, faq ContentDraft, ContentDraftDetail and ContentPublishResult responses validate", async () => {
    const empty = await request(server).get(`${FAQ}/draft`).set(staff);
    expect(empty.status).toBe(200);
    check("ContentDraftDetail", empty.body);
    expect(empty.body.publishedVersion).toBeNull();

    const edit = {
      draftVersion: 0,
      operations: [
        { op: "upsertCategory", id: "general", title: "General" },
        { op: "upsertEntry", categoryId: "general", id: "what-is-it", question: "What is it?", answer: "One.\n\nTwo." },
      ],
    };
    check("FaqEditRequest", edit);
    const edited = await request(server).patch(`${FAQ}/draft`).set(staff).send(edit);
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    check("ContentDraft", edited.body);
    check("ContentDraftDetail", (await request(server).get(`${FAQ}/draft`).set(staff)).body);
    check("ContentDraftList", (await request(server).get("/v1/admin/content/documents").set(staff)).body);

    const published = await request(server).post(`${FAQ}/publish`).set(staff).send({ draftVersion: edited.body.draftVersion, note: "contract test" });
    expect(published.status, JSON.stringify(published.body)).toBe(201);
    check("ContentPublishResult", published.body);
    expect(published.body.name).toBe("faq");
    check("ContentDraftDetail", (await request(server).get(`${FAQ}/draft`).set(staff)).body);

    const pub = await request(server).get("/v1/public/faq");
    expect(pub.status).toBe(200);
    check("FaqPublic", pub.body);
    const exported = await request(server).get(`${FAQ}/export`).set(staff);
    expect(exported.status).toBe(200);
    check("FaqExport", exported.body);
    check("FaqImportRequest", { draftVersion: 0, file: exported.body });

    // An import answers with a faq ContentDraft.
    const current = (await request(server).get(`${FAQ}/draft`).set(staff)).body.draftVersion;
    const imported = await request(server).post(`${FAQ}/import`).set(staff).send({ draftVersion: current, file: exported.body });
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    check("ContentDraft", imported.body);
  });

  it("the response schemas are strict", () => {
    expect(validator("FaqPublic")({ format: "faq.v1", version: 1, publishedAt: "2026-11-26T10:00:00.000Z", categories: [], extra: 1 })).toBe(false);
    expect(validator("FaqPublic")({ format: "faq.v1", version: 0, publishedAt: "2026-11-26T10:00:00.000Z", categories: [] })).toBe(false);
    expect(validator("FaqExport")({ kind: "faq-backup", format: "faq.v1", sourceHost: "h", sourceVersion: 1, publishedAt: "x", sha256: "0".repeat(64), categories: [] })).toBe(false);
    expect(validator("FaqExport")({ kind: "faq-export", format: "faq.v1", sourceHost: "h", sourceVersion: 1, publishedAt: "x", sha256: "Z".repeat(64), categories: [] })).toBe(false);
  });

  it("request schemas accept and reject the same bodies as the server", async () => {
    const cat = { op: "upsertCategory", id: "a", title: "A" };
    const entry = { op: "upsertEntry", categoryId: "a", id: "e", question: "Q?", answer: "A." };
    const file = (categories: unknown[]) => ({
      kind: "faq-export",
      format: "faq.v1",
      sourceHost: "dev.example.com",
      sourceVersion: 1,
      publishedAt: "2026-11-26T10:00:00.000Z",
      sha256: faqContentSha256(categories as never),
      categories,
    });
    const one = [{ id: "a", title: "A", entries: [{ id: "e", question: "Q?", answer: "A." }] }];
    const ops = (...operations: unknown[]) => ({ draftVersion: 0, operations });
    // A body the spec refuses must be a 400 on the server; one it accepts must get past the shape check (any other status).
    const cases: { schema: string; body: unknown; ok: boolean }[] = [
      { schema: "FaqEditRequest", body: ops(cat, entry), ok: true },
      { schema: "FaqEditRequest", body: ops({ op: "moveCategory", id: "a", position: 29 }), ok: true },
      { schema: "FaqEditRequest", body: ops({ op: "moveCategory", id: "a", position: 30 }), ok: false },
      { schema: "FaqEditRequest", body: ops({ op: "moveEntry", id: "e", categoryId: "a", position: 299 }), ok: true },
      { schema: "FaqEditRequest", body: ops({ op: "moveEntry", id: "e", categoryId: "a", position: 300 }), ok: false },
      { schema: "FaqEditRequest", body: ops({ op: "moveEntry", id: "e", categoryId: "a", position: -1 }), ok: false },
      { schema: "FaqEditRequest", body: ops({ op: "removeEntry", id: "e" }, { op: "removeCategory", id: "a" }), ok: true },
      { schema: "FaqEditRequest", body: ops(), ok: false },
      { schema: "FaqEditRequest", body: ops(...Array(26).fill(cat)), ok: false },
      { schema: "FaqEditRequest", body: ops(...Array(25).fill(cat)), ok: true },
      { schema: "FaqEditRequest", body: { draftVersion: -1, operations: [cat] }, ok: false },
      { schema: "FaqEditRequest", body: ops({ ...cat, extra: 1 }), ok: false },
      { schema: "FaqEditRequest", body: ops({ ...cat, id: "Bad Id" }), ok: false },
      { schema: "FaqEditRequest", body: ops({ ...cat, title: "x".repeat(81) }), ok: false },
      { schema: "FaqEditRequest", body: ops({ op: "explode", id: "a" }), ok: false },
      { schema: "FaqEditRequest", body: { operations: [cat] }, ok: false },
      { schema: "FaqImportRequest", body: { draftVersion: 0, file: file(one) }, ok: true },
      { schema: "FaqImportRequest", body: { draftVersion: 0, file: file([]) }, ok: true },
      { schema: "FaqImportRequest", body: { file: file(one) }, ok: false },
      { schema: "FaqImportRequest", body: { draftVersion: 0 }, ok: false },
      { schema: "FaqImportRequest", body: { draftVersion: 0, file: file(one), extra: 1 }, ok: false },
      { schema: "FaqImportRequest", body: { draftVersion: 2_000_000_001, file: file(one) }, ok: false },
    ];
    for (const { schema, body, ok } of cases) {
      const label = `${schema} ${JSON.stringify(body).slice(0, 120)}`;
      expect(validator(schema)(body), label).toBe(ok);
      const res =
        schema === "FaqEditRequest"
          ? await request(server).patch(`${FAQ}/draft`).set(staff).send(body as object)
          : await request(server).post(`${FAQ}/import`).set(staff).send(body as object);
      expect(res.status === 400, `server ${label} -> ${res.status} ${JSON.stringify(res.body).slice(0, 160)}`).toBe(!ok);
      await sql.query("DELETE FROM content_drafts WHERE name = 'faq'");
    }
  });
});

describe("openapi contract: the Aviation Community site document (0.45.0)", () => {
  const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
  ajv.addSchema({ $id: "spec", components: spec.components });
  const validator = (schemaName: string) => ajv.compile({ $ref: `spec#/components/schemas/${schemaName}` });
  const check = (schemaName: string, value: unknown) => {
    const validate = validator(schemaName);
    expect(validate(value), `${schemaName} ${JSON.stringify(validate.errors)}`).toBe(true);
  };
  const staff = { Authorization: `Bearer ${emulatorToken("staff")}` };
  const AC = "/v1/admin/content/documents/aviation-community";

  async function clean() {
    await sql.query("DELETE FROM content_drafts WHERE name = 'aviation-community'");
    await frozenDelete(sql, "admin_audit", "action IN ('content_publish', 'content_import') AND target = 'aviation-community'");
    const client = await sql.connect();
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE content_documents DISABLE TRIGGER content_documents_immutable");
      await client.query("DELETE FROM content_documents WHERE name = 'aviation-community'");
      await client.query("ALTER TABLE content_documents ENABLE TRIGGER content_documents_immutable");
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    resetDocumentMemo();
  }

  beforeAll(clean);
  afterAll(clean);

  const entry = { id: "e", category: "simulators", name: "N", description: "D", links: [{ label: "L", url: "https://example.com/" }], featured: true };
  const upsert = { op: "upsertEntry", ...entry };

  it("real AviationCommunityPublic, Export, ContentDraft, ContentDraftDetail and ContentPublishResult responses validate", async () => {
    const empty = await request(server).get(`${AC}/draft`).set(staff);
    expect(empty.status).toBe(200);
    check("ContentDraftDetail", empty.body);

    const edit = { draftVersion: 0, operations: [upsert, { op: "upsertEntry", ...entry, id: "f", featured: false }, { op: "moveEntry", id: "f", position: 0 }, { op: "removeEntry", id: "f" }] };
    check("AviationCommunityEditRequest", edit);
    const edited = await request(server).patch(`${AC}/draft`).set(staff).send(edit);
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    check("ContentDraft", edited.body);
    check("ContentDraftDetail", (await request(server).get(`${AC}/draft`).set(staff)).body);

    const published = await request(server).post(`${AC}/publish`).set(staff).send({ draftVersion: edited.body.draftVersion });
    expect(published.status, JSON.stringify(published.body)).toBe(201);
    check("ContentPublishResult", published.body);

    for (const query of ["", "?featured=true"]) {
      const pub = await request(server).get(`/v1/public/aviation-community${query}`);
      expect(pub.status).toBe(200);
      check("AviationCommunityPublic", pub.body);
    }
    const exported = await request(server).get(`${AC}/export`).set(staff);
    expect(exported.status).toBe(200);
    check("AviationCommunityExport", exported.body);
    check("AviationCommunityImportRequest", { draftVersion: 0, file: exported.body });
    const current = (await request(server).get(`${AC}/draft`).set(staff)).body.draftVersion;
    const imported = await request(server).post(`${AC}/import`).set(staff).send({ draftVersion: current, file: exported.body });
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    check("ContentDraft", imported.body);
  });

  it("the response schemas are strict", () => {
    const base = { format: "aviation-community.v1", version: 1, publishedAt: "2026-12-08T10:00:00.000Z", entries: [] as unknown[] };
    expect(validator("AviationCommunityPublic")({ ...base, extra: 1 })).toBe(false);
    expect(validator("AviationCommunityPublic")({ ...base, version: 0 })).toBe(false);
    expect(validator("AviationCommunityPublic")({ ...base, entries: [{ ...entry, category: "forums" }] })).toBe(false);
    expect(validator("AviationCommunityPublic")({ ...base, entries: [{ ...entry, links: [{ label: "L", url: "http://example.com/" }] }] })).toBe(false);
    expect(validator("AviationCommunityExport")({ kind: "faq-export", format: "aviation-community.v1", sourceHost: "h", sourceVersion: 1, publishedAt: "x", sha256: "0".repeat(64), entries: [] })).toBe(false);
  });

  it("request schemas accept and reject the same bodies as the server", async () => {
    const file = (entries: unknown[]) => ({
      kind: "aviation-community-export",
      format: "aviation-community.v1",
      sourceHost: "dev.example.com",
      sourceVersion: 1,
      publishedAt: "2026-12-08T10:00:00.000Z",
      sha256: communityContentSha256(entries as never),
      entries,
    });
    const ops = (...operations: unknown[]) => ({ draftVersion: 0, operations });
    const cases: { schema: string; body: unknown; ok: boolean }[] = [
      { schema: "AviationCommunityEditRequest", body: ops(upsert), ok: true },
      { schema: "AviationCommunityEditRequest", body: ops({ op: "removeEntry", id: "e" }), ok: true },
      { schema: "AviationCommunityEditRequest", body: ops({ op: "moveEntry", id: "e", position: 199 }), ok: true },
      { schema: "AviationCommunityEditRequest", body: ops({ op: "moveEntry", id: "e", position: 200 }), ok: false },
      { schema: "AviationCommunityEditRequest", body: ops({ op: "moveEntry", id: "e", position: -1 }), ok: false },
      { schema: "AviationCommunityEditRequest", body: ops(), ok: false },
      { schema: "AviationCommunityEditRequest", body: ops(...Array(26).fill({ op: "removeEntry", id: "e" })), ok: false },
      { schema: "AviationCommunityEditRequest", body: ops(...Array(25).fill({ op: "removeEntry", id: "e" })), ok: true },
      { schema: "AviationCommunityEditRequest", body: ops({ ...upsert, category: "forums" }), ok: false },
      { schema: "AviationCommunityEditRequest", body: ops({ ...upsert, links: Array(6).fill(entry.links[0]) }), ok: false },
      { schema: "AviationCommunityEditRequest", body: ops({ ...upsert, links: [{ label: "L", url: "http://example.com/" }] }), ok: false },
      { schema: "AviationCommunityEditRequest", body: ops({ ...upsert, extra: 1 }), ok: false },
      { schema: "AviationCommunityEditRequest", body: ops({ ...upsert, id: "Bad Id" }), ok: false },
      { schema: "AviationCommunityEditRequest", body: ops({ ...upsert, name: "x".repeat(121) }), ok: false },
      { schema: "AviationCommunityEditRequest", body: { operations: [upsert] }, ok: false },
      { schema: "AviationCommunityImportRequest", body: { draftVersion: 0, file: file([entry]) }, ok: true },
      { schema: "AviationCommunityImportRequest", body: { draftVersion: 0, file: file([]) }, ok: true },
      { schema: "AviationCommunityImportRequest", body: { file: file([entry]) }, ok: false },
      { schema: "AviationCommunityImportRequest", body: { draftVersion: 0, file: file([entry]), extra: 1 }, ok: false },
    ];
    for (const { schema, body, ok } of cases) {
      const label = `${schema} ${JSON.stringify(body).slice(0, 120)}`;
      expect(validator(schema)(body), label).toBe(ok);
      const res =
        schema === "AviationCommunityEditRequest"
          ? await request(server).patch(`${AC}/draft`).set(staff).send(body as object)
          : await request(server).post(`${AC}/import`).set(staff).send(body as object);
      expect(res.status === 400, `server ${label} -> ${res.status} ${JSON.stringify(res.body).slice(0, 160)}`).toBe(!ok);
      await sql.query("DELETE FROM content_drafts WHERE name = 'aviation-community'");
    }
  });
});

describe("openapi contract: the Plane of the Day gallery (0.41.0)", () => {
  const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
  ajv.addSchema({ $id: "spec", components: spec.components });
  const validator = (schemaName: string) => ajv.compile({ $ref: `spec#/components/schemas/${schemaName}` });
  const check = (schemaName: string, value: unknown) => {
    const validate = validator(schemaName);
    expect(validate(value), `${schemaName} ${JSON.stringify(validate.errors)}`).toBe(true);
  };
  const GALLERY_CACHE = "public, max-age=60, stale-while-revalidate=300";
  const ARCHIVE = "/v1/public/plane-of-the-day/archive";
  const BY_ID = "/v1/public/plane-of-the-day";
  const DESK = "/v1/admin/editorial/plane-of-the-day/items";
  const TAG = `Spec${randomUUID().slice(0, 6)}`;

  let booted: Booted;
  let limited: Booted;
  let gsql: pg.Pool;
  let fx: Fixtures;
  let pastId = "";
  let futureId = "";
  let mediaId = "";

  async function entry(media: { id: string }, date: string, aircraft: string): Promise<string> {
    const made = await request(booted.server).post(DESK).set(fx.admin.auth).send({ mediaId: media.id });
    expect(made.status).toBe(201);
    const saved = await request(booted.server).put(`${DESK}/${made.body.item.id}`).set(fx.admin.auth).send({ version: 1, status: "published", data: goodData({ aircraft }), dateKey: date });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    return made.body.item.id;
  }

  beforeAll(async () => {
    gsql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    booted = await boot();
    limited = await boot({ rateLimitStore: "memory", rateLimitPublicPerMin: 2, rateLimitAuthPerMin: 1000 });
    fx = new Fixtures(gsql, () => booted.server);
    await fx.init();
    const past = await fx.publishedMedia("Spec Credit");
    const future = await fx.publishedMedia("Spec Credit");
    mediaId = past.id;
    // The owner sets the gallery fields through the real PATCH, so the submission row is the one production writes.
    const set = await request(booted.server).patch(`/v1/admin/media/${past.id}`).set(fx.owner.auth).send({
      revision: past.revision,
      airport: "klax",
      instagram: { handle: "spec_pilot", displayConsent: true },
      publicLink: { name: "Spec Pilot", url: "https://example.com/spec" },
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    pastId = await entry(past, "2020-02-01", `Boeing ${TAG} 747`);
    futureId = await entry(future, "2031-04-01", `${TAG} Future`);
  });

  afterAll(async () => {
    await fx.cleanup();
    await gsql.end();
    await booted.app.close();
    await limited.app.close();
  });

  it("the archive: 200, 304 and the empty page validate, with the documented headers", async () => {
    const res = await request(booted.server).get(`${ARCHIVE}?aircraft=${TAG}&limit=48`);
    expect(res.status).toBe(200);
    check("PlaneOfTheDayArchive", res.body);
    expect(res.body.features.map((f: { id: string }) => f.id)).toEqual([pastId]);
    expect(res.body.features[0]).toMatchObject({ airport: "KLAX", photographer: "Spec Pilot", photographerLink: { name: "Spec Pilot", url: "https://example.com/spec" }, instagram: "@spec_pilot" });
    expect(res.headers["cache-control"]).toBe(spec.components.headers.GalleryCache.schema.const);
    expect(res.headers["cache-control"]).toBe(GALLERY_CACHE);
    expect(res.headers.etag).toMatch(new RegExp(spec.components.headers.ETag.schema.pattern));
    expect(res.headers["x-request-id"]).toBeTruthy();
    const again = await request(booted.server).get(`${ARCHIVE}?aircraft=${TAG}&limit=48`).set("If-None-Match", res.headers.etag as string);
    expect(again.status).toBe(304);
    expect(again.headers.etag).toBe(res.headers.etag);
    expect(again.headers["cache-control"]).toBe(GALLERY_CACHE);
    const none = await request(booted.server).get(`${ARCHIVE}?aircraft=${TAG}nomatch`);
    expect(none.status).toBe(200);
    expect(none.body).toMatchObject({ features: [], nextCursor: null });
    check("PlaneOfTheDayArchive", none.body);
  });

  it("the archive pages: a real nextCursor validates against the schema", async () => {
    const res = await request(booted.server).get(`${ARCHIVE}?limit=1`);
    expect(res.status).toBe(200);
    check("PlaneOfTheDayArchive", res.body);
    if (res.body.nextCursor !== null) {
      const next = await request(booted.server).get(`${ARCHIVE}?limit=1&cursor=${res.body.nextCursor}`);
      expect(next.status).toBe(200);
      check("PlaneOfTheDayArchive", next.body);
    }
  });

  it("by id: 200 and 304 validate; a future entry, an unknown id and a malformed id are 404, 404 and 400 Error bodies", async () => {
    const res = await request(booted.server).get(`${BY_ID}/${pastId}`);
    expect(res.status).toBe(200);
    check("PublicFeature", res.body);
    expect(res.headers["cache-control"]).toBe(GALLERY_CACHE);
    expect((await request(booted.server).get(`${BY_ID}/${pastId}`).set("If-None-Match", res.headers.etag as string)).status).toBe(304);
    for (const [id, status, code] of [[futureId, 404, "not_found"], ["ed-999999999", 404, "not_found"], ["ed-0", 400, "invalid_request"], ["archived", 400, "invalid_request"]] as const) {
      const bad = await request(booted.server).get(`${BY_ID}/${id}`);
      expect(bad.status, id).toBe(status);
      expect(bad.body.error.code).toBe(code);
      expect(bad.headers["cache-control"]).toBe("no-store");
      check("Error", bad.body);
    }
  });

  it("the existing read carries the new PublicFeature keys", async () => {
    const res = await request(booted.server).get(BY_ID);
    expect(res.status).toBe(200);
    check("PlaneOfTheDay", res.body);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("archive 400s (limit, search, airport, cursor, unknown and repeated keys, zone) and 429 are Error bodies", async () => {
    for (const query of ["?limit=0", "?limit=49", "?aircraft=ab", "?airport=KLA1", "?cursor=bad", "?extra=1", "?limit=1&limit=2", "?timeZone=%2B02"]) {
      const res = await request(booted.server).get(`${ARCHIVE}${query}`);
      expect(res.status, query).toBe(400);
      expect(res.body.error.code).toBe("invalid_request");
      expect(res.headers["cache-control"]).toBe("no-store");
      check("Error", res.body);
    }
    const statuses: number[] = [];
    let last: request.Response | undefined;
    for (let i = 0; i < 4; i++) {
      last = await request(limited.server).get(ARCHIVE);
      statuses.push(last.status);
    }
    expect(statuses).toContain(429);
    expect(last?.headers["retry-after"]).toMatch(/^[0-9]+$/);
    check("Error", last?.body);
  });

  it("MediaItem.submission carries the flat gallery keys and validates", async () => {
    const detail = await request(booted.server).get(`/v1/admin/media/${mediaId}`).set(fx.owner.auth);
    expect(detail.status).toBe(200);
    check("MediaItem", detail.body.item);
    expect(detail.body.item.submission).toMatchObject({ airport: "KLAX", publicName: "Spec Pilot", publicLink: "https://example.com/spec" });
  });

  it("the editorial PUT refuses a differing photographer or instagram with content_invalid", async () => {
    const stored = await request(booted.server).get(`${DESK}`).set(fx.admin.auth);
    const item = stored.body.items.find((i: { id: string }) => i.id === pastId);
    for (const field of ["photographer", "instagram"]) {
      const res = await request(booted.server).put(`${DESK}/${pastId}`).set(fx.admin.auth).send({ version: item.version, status: "published", dateKey: item.dateKey, data: { ...item.data, [field]: "Staff Typed" } });
      expect(res.status, field).toBe(422);
      expect(res.body.error.code).toBe("content_invalid");
      check("EditorialInvalid", res.body);
    }
  });

  it("request schemas accept and reject the same PATCH bodies as the server", async () => {
    const fresh = await fx.publishedMedia("Spec Body");
    const cases: { body: Record<string, unknown>; ok: boolean }[] = [
      { body: { airport: "EGLL" }, ok: true },
      { body: { airport: null }, ok: true },
      { body: { publicLink: { name: "A", url: "https://example.com/a" } }, ok: true },
      { body: { publicLink: null }, ok: true },
      { body: { publicLink: { name: "A", url: "https://example.com/a", extra: 1 } }, ok: false },
      { body: { publicLink: { name: "A" } }, ok: false },
      { body: { publicLink: { name: "A", url: "javascript:alert(1)" } }, ok: false },
      { body: { airport: "KLA1" }, ok: false },
      { body: { airport: "K" }, ok: false },
      { body: { note: "only a note" }, ok: false },
    ];
    for (const { body, ok } of cases) {
      const full = { revision: fresh.revision, ...body };
      expect(validator("MediaEditRequest")(full), JSON.stringify(body)).toBe(ok);
      const res = await request(booted.server).patch(`/v1/admin/media/${fresh.id}`).set(fx.owner.auth).send(full);
      expect(res.status === 400, `server ${JSON.stringify(body)} -> ${res.status}`).toBe(!ok);
    }
  });

  it("the submission schema accepts and rejects the documented shapes", () => {
    const base = { fullName: "A B", title: "T", credit: "C" };
    expect(validator("MediaSubmission")({ ...base, airport: "KLAX", publicName: "N", publicLink: "https://example.com" })).toBe(true);
    expect(validator("MediaSubmission")({ ...base, airport: null, publicName: null, publicLink: null })).toBe(true);
    expect(validator("MediaSubmission")({ ...base, publicName: "x".repeat(101) })).toBe(false);
    expect(validator("MediaSubmission")({ ...base, extra: 1 })).toBe(false);
  });

  it("the response schemas are strict and require the new PublicFeature keys", () => {
    const feature = {
      id: "ed-1", date: "2026-12-01", title: "T", aircraft: "A", manufacturer: null, model: null, variant: null, featured: false, airport: null, photographer: "", photographerLink: null, instagram: "", description: "D",
      image: { mediaId: "med-1", version: 1, sha256: "a".repeat(64), width: 1, height: 1, contentType: "image/jpeg", url: null, expiresAt: null, reason: "cdn_not_configured", licence: { credit: "C", licenceName: "L", licenceUrl: null, sourceUrl: null, attributionText: null, creditRequired: true } },
    };
    const { airport: _a, ...noAirport } = feature;
    const { photographerLink: _p, ...noLink } = feature;
    expect(validator("PublicFeature")({ ...feature, photographerLink: { name: "N", url: "https://example.com" }, airport: "KLAX" })).toBe(true);
    expect(validator("PublicFeature")(noAirport)).toBe(false);
    expect(validator("PublicFeature")(noLink)).toBe(false);
    const { featured: _f, ...noFeatured } = feature;
    expect(validator("PublicFeature")(noFeatured)).toBe(false);
    expect(validator("PublicFeature")({ ...feature, extra: 1 })).toBe(false);
    expect(validator("PublicFeature")({ ...feature, photographerLink: { name: "N" } })).toBe(false);
    expect(validator("PublicFeature")({ ...feature, airport: "kl" })).toBe(false);
    expect(validator("PlaneOfTheDayArchive")({ day: "2026-12-08", features: [], nextCursor: null })).toBe(true);
    expect(validator("PlaneOfTheDayArchive")({ day: "2026-12-08", features: [] })).toBe(false);
    expect(validator("PlaneOfTheDayArchive")({ day: "2026-12-08", features: Array(49).fill(feature), nextCursor: null })).toBe(false);
    expect(validator("PlaneOfTheDayArchive")({ day: "2026-12-08", features: [], nextCursor: null, extra: 1 })).toBe(false);
  });
});
