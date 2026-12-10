import { randomBytes, randomUUID } from "node:crypto";
import { ConsoleLogger, Logger } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { PlayerBalance } from "../src/balance/player-balance.js";
import { APP_CONFIG, loadConfig } from "../src/config/config.module.js";
import type { AppConfig } from "../src/config/config.module.js";
import { setTestDatabaseClockSkew } from "../src/database/clock.js";
import { levelPlaySignature } from "../src/rules/ad-rewards.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { emulatorToken, guestToken, linkedToken } from "./tokens.js";
import { newKey, openBody } from "./trip-helpers.js";

// T32 (docs/plans/rewarded-ad-hint.md, API 0.52.0, migration 0046): the LevelPlay rewarded-video callback and GET /v1/me/ad-rewards against the
// real Nest app and the test database. Fixtures are signed with the production helper; the golden md5 vector lives in test/ad-rewards.test.ts. The
// key is generated here, never a real one. Events use fixed past instants (a day-late callback counts on its event day), so no test depends on the
// UTC time of the run, except where the database clock is shifted on purpose.

const PREFIX = "firebase:demo-airplane-games:";
const PATH = "/v1/ads/levelplay/reward";
const KEY = `k-${randomBytes(24).toString("hex")}`;
const RUN = randomUUID().replaceAll("-", "").slice(0, 10);
const DAY_MS = 86_400_000;
const created: string[] = [];
let seq = 0;
let sql: pg.Pool;
const apps: NestExpressApplication[] = [];
let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;

async function buildApp(overrides: Partial<AppConfig> = {}, options: Parameters<typeof configureApp>[1] = {}, logger: false | ConsoleLogger = false) {
  const config: AppConfig = {
    ...loadConfig(process.env),
    rateLimitStore: "memory",
    anonymousPlayers: true,
    guestCreatePerIpPerHour: 100_000,
    levelPlay: { enabled: true, key: KEY },
    ...overrides,
  };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(APP_CONFIG).useValue(config).compile();
  const built = moduleRef.createNestApplication<NestExpressApplication>({ logger, bodyParser: false });
  configureApp(built, options);
  await built.listen(0, "127.0.0.1");
  apps.push(built);
  return built;
}

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  app = await buildApp();
  server = app.getHttpServer();
});

afterAll(async () => {
  setTestDatabaseClockSkew(0);
  await frozenDelete(sql, "ad_reward_events", "event_id LIKE $1", [`t${RUN}%`]);
  await sql.query("DELETE FROM players WHERE id = ANY($1::text[])", [created]);
  await sql.end();
  for (const built of apps) await built.close();
});

beforeEach(() => setTestDatabaseClockSkew(0));
afterEach(() => {
  setTestDatabaseClockSkew(0);
  vi.restoreAllMocks();
});

type Srv = typeof server;
type Player = { uid: string; auth: { Authorization: string }; principal: string; token: string };

const eid = () => `t${RUN}x${(seq += 1)}`;
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const hex = (token: string) => token.replaceAll("-", "");

async function newPlayer(options: { pass?: boolean; srv?: Srv } = {}): Promise<Player> {
  const srv = options.srv ?? server;
  const uid = `uid-${randomUUID()}`;
  const auth = bearer(emulatorToken(uid));
  expect((await request(srv).put("/v1/me").set(auth)).status).toBe(201);
  const principal = `${PREFIX}${uid}`;
  created.push(principal);
  if (options.pass) await sql.query("UPDATE players SET first_class_until = $1 WHERE id = $2", ["2040-01-01T00:00:00Z", principal]);
  const ent = await request(srv).get("/v1/me/entitlements").set(auth);
  expect(ent.status, JSON.stringify(ent.body)).toBe(200);
  return { uid, auth, principal, token: hex(ent.body.commerceToken as string) };
}

const stamp = (at: Date) => at.toISOString().slice(0, 16).replace(/[-T:]/g, "");
/** 12:00 UTC `daysAgo` days ago: a fixed past instant, inside no clock-ahead window. */
const noon = (daysAgo: number) => new Date(Math.floor(Date.now() / DAY_MS) * DAY_MS - daysAgo * DAY_MS + 12 * 3_600_000);
const dateOf = (at: Date, offset = 0) => new Date(at.getTime() + offset * 60_000).toISOString().slice(0, 10);

type Call = { eventId?: string; token: string; at?: Date; rewards?: string; offset?: number | string; key?: string; appUserId?: string };
/** The query of a correctly signed callback (production helper). `appUserId` overrides the form of the token (hyphenated or not) and is signed as sent. */
function params(call: Call): Record<string, string> {
  const eventId = call.eventId ?? eid();
  const timestamp = stamp(call.at ?? noon(1));
  const appUserId = call.appUserId ?? call.token;
  const rewards = call.rewards ?? "1";
  const out: Record<string, string> = { appUserId, rewards, eventId, timestamp, signature: levelPlaySignature({ timestamp, eventId, appUserId, rewards }, call.key ?? KEY) };
  if (call.offset !== undefined) out.custom_utcOffsetMinutes = String(call.offset);
  return out;
}
const hyphenate = (token: string) => `${token.slice(0, 8)}-${token.slice(8, 12)}-${token.slice(12, 16)}-${token.slice(16, 20)}-${token.slice(20)}`;
const callRaw = (query: string, srv: Srv = server) => request(srv).get(`${PATH}?${query}`);
const send = (p: Record<string, string>, srv: Srv = server) => callRaw(new URLSearchParams(p).toString(), srv);
const reward = (call: Call, srv: Srv = server) => send(params(call), srv);

const row = async <T = Record<string, any>>(query: string, args: unknown[]) => (await sql.query(query, args)).rows[0] as T;
const hintsOf = async (p: Player) => (await row("SELECT hints FROM players WHERE id = $1", [p.principal])).hints as number;
const versionOf = async (p: Player) => (await row("SELECT version FROM players WHERE id = $1", [p.principal])).version as number;
const events = async (p: Player) => (await sql.query("SELECT event_id, outcome, local_date::text AS local_date, event_time, player_id FROM ad_reward_events WHERE player_id = $1 ORDER BY id", [p.principal])).rows;
const eventById = async (id: string) => row("SELECT event_id, outcome, local_date::text AS local_date, event_time, player_id FROM ad_reward_events WHERE event_id = $1", [id]);
const adLedger = async (p: Player) => (await sql.query("SELECT delta, ref FROM hint_ledger WHERE player_id = $1 AND kind = 'ad_reward' ORDER BY id", [p.principal])).rows;
const allRows = async () => (await sql.query("SELECT count(*)::int AS n FROM ad_reward_events WHERE event_id LIKE $1", [`t${RUN}%`])).rows[0].n as number;
const eventCount = async (ids: string[]) => (await sql.query("SELECT 1 FROM ad_reward_events WHERE event_id = ANY($1::text[])", [ids])).rowCount ?? 0;

async function expectLedgersBalanced(p: Player) {
  const r = await row(
    `SELECT pl.hints, (SELECT COALESCE(SUM(delta), 0)::int FROM hint_ledger WHERE player_id = pl.id) AS hints_sum FROM players pl WHERE pl.id = $1`,
    [p.principal],
  );
  expect(r.hints).toBe(r.hints_sum);
}

/** Shifts the database clock to the instant `ms` (reads the unshifted clock first). */
async function setDbTime(ms: number) {
  setTestDatabaseClockSkew(0);
  const t = (await sql.query("SELECT clock_timestamp() AS t")).rows[0].t as Date;
  setTestDatabaseClockSkew(ms - t.getTime());
}

const status = (p: Player, localDate: string, offset = 0, srv: Srv = server) => request(srv).get(`/v1/me/ad-rewards?localDate=${localDate}&utcOffsetMinutes=${offset}`).set(p.auth);

describe("GET /v1/ads/levelplay/reward: a valid callback", () => {
  it("A_valid_signed_callback_grants_one_hint", async () => {
    const p = await newPlayer();
    const hints = await hintsOf(p);
    const version = await versionOf(p);
    const eventId = eid();
    const res = await reward({ eventId, token: p.token });
    expect(res.status).toBe(200);
    expect(res.text).toBe(`${eventId}:OK`);
    expect(res.headers["content-type"]).toMatch(/^text\/plain/);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(await hintsOf(p)).toBe(hints + 1);
    expect(await versionOf(p)).toBe(version + 1);
    expect(await adLedger(p)).toEqual([{ delta: 1, ref: eventId }]);
    const events1 = await events(p);
    expect(events1).toHaveLength(1);
    expect(events1[0]).toMatchObject({ event_id: eventId, outcome: "granted", local_date: dateOf(noon(1)) });
    await expectLedgersBalanced(p);
  });

  it("the amount is always +1: a signed rewards of 5 pays one hint", async () => {
    const p = await newPlayer();
    const hints = await hintsOf(p);
    expect((await reward({ token: p.token, rewards: "5" })).status).toBe(200);
    expect(await hintsOf(p)).toBe(hints + 1);
  });

  it("only GET is routed", async () => {
    const res = await request(server).post(PATH).send({});
    expect(res.status).toBe(404);
  });
});

describe("signature and shape", () => {
  it("A_bad_signature_is_401_and_grants_nothing", async () => {
    const p = await newPlayer();
    const hints = await hintsOf(p);
    const version = await versionOf(p);
    const rowsBefore = await allRows();
    const good = params({ token: p.token });
    const other = params({ token: p.token, key: "k-another-private-key-0000" });
    const cases: Record<string, Record<string, string>> = {
      "wrong key": other,
      "altered rewards": { ...good, rewards: "2" },
      "altered eventId": { ...good, eventId: eid() },
      "altered timestamp": { ...good, timestamp: stamp(noon(2)) },
      "non-hex": { ...good, signature: "z".repeat(32) },
      "wrong length (short)": { ...good, signature: good.signature!.slice(0, 31) },
      "wrong length (long)": { ...good, signature: `${good.signature}0` },
      "empty": { ...good, signature: "" },
    };
    for (const [name, query] of Object.entries(cases)) {
      const res = await send(query);
      expect(res.status, name).toBe(401);
      expect(res.body.error.code, name).toBe("invalid_signature");
      expect(JSON.stringify(res.body), name).not.toContain(good.signature);
      expect(res.text, name).not.toContain(KEY);
    }
    expect(await eventCount([good.eventId!, cases["altered eventId"]!.eventId!])).toBe(0);
    expect(await allRows()).toBe(rowsBefore);
    expect(await hintsOf(p)).toBe(hints);
    expect(await versionOf(p)).toBe(version);
    expect(await adLedger(p)).toEqual([]);
  });

  it("an uppercase valid signature is accepted", async () => {
    const p = await newPlayer();
    const q = params({ token: p.token });
    const res = await send({ ...q, signature: q.signature!.toUpperCase() });
    expect(res.status).toBe(200);
    expect(await adLedger(p)).toHaveLength(1);
  });

  it("a signature made over the untrimmed key is refused (the config trims the key; test/config.test.ts covers CRLF)", async () => {
    const p = await newPlayer();
    expect((await reward({ token: p.token, key: `${KEY}\r\n` })).status).toBe(401); // a signature over the untrimmed key is not ours
    expect((await reward({ token: p.token })).status).toBe(200);
  });

  it("the hyphenated and unhyphenated appUserId forms each verify only against their own string, and map to the same player", async () => {
    const p = await newPlayer();
    const hyphenated = hyphenate(p.token);
    const eventId = eid();
    const q = params({ eventId, token: p.token, appUserId: hyphenated });
    expect((await send({ ...q, appUserId: p.token })).status).toBe(401); // signed as hyphenated, sent unhyphenated
    expect((await send(q)).status).toBe(200);
    const plain = params({ token: p.token });
    expect((await send({ ...plain, appUserId: hyphenated })).status).toBe(401);
    expect((await send(plain)).status).toBe(200);
    expect(await adLedger(p)).toHaveLength(2);
  });

  it("Malformed_params_are_400", async () => {
    const p = await newPlayer();
    const good = params({ token: p.token });
    const rowsBefore = await allRows();
    const ids: string[] = [];
    const bad: Record<string, Record<string, string>> = {
      "script eventId": { ...good, eventId: "<script>alert(1)</script>" },
      "65 char eventId": { ...good, eventId: "e".repeat(65) },
      "bad timestamp": { ...good, timestamp: "2026133" },
      "11 digit timestamp": { ...good, timestamp: "20261209103" },
      "impossible timestamp": { ...good, timestamp: "202613091030" },
      "bad appUserId": { ...good, appUserId: "not-a-token" },
      "bad rewards": { ...good, rewards: "-1" },
    };
    for (const [name, query] of Object.entries(bad)) {
      const res = await send(query);
      expect(res.status, name).toBe(400);
      expect(res.body.error.code, name).toBe("invalid_request");
      expect(res.text, name).not.toContain("script");
      ids.push(query.eventId!);
    }
    for (const name of ["appUserId", "rewards", "eventId", "timestamp", "signature"]) {
      const { [name]: _dropped, ...rest } = good;
      const res = await send(rest);
      expect(res.status, `missing ${name}`).toBe(400);
    }
    // A repeated signed key.
    const repeated = new URLSearchParams(good);
    repeated.append("eventId", eid());
    expect((await callRaw(repeated.toString())).status).toBe(400);
    expect(await eventCount([...ids, good.eventId!])).toBe(0);
    expect(await allRows()).toBe(rowsBefore);
    expect(await adLedger(p)).toEqual([]);
  });

  it("A_timestamp_over_15_minutes_ahead_uses_the_database_clock_and_still_pays", async () => {
    const p = await newPlayer();
    const eventId = eid();
    const res = await reward({ eventId, token: p.token, at: new Date(Date.now() + 3_600_000) });
    expect(res.status).toBe(200);
    const stored = await eventById(eventId);
    expect(stored.outcome).toBe("granted");
    expect(Math.abs((stored.event_time as Date).getTime() - Date.now())).toBeLessThan(60_000);
  });
});

describe("dedupe and the cap", () => {
  it("A_replayed_eventId_is_OK_with_no_grant (sequential, parallel, and after the day turned)", async () => {
    const p = await newPlayer();
    const hints = await hintsOf(p);
    const eventId = eid();
    expect((await reward({ eventId, token: p.token })).text).toBe(`${eventId}:OK`);
    expect((await reward({ eventId, token: p.token })).text).toBe(`${eventId}:OK`);
    const parallelId = eid();
    const results = await Promise.all(Array.from({ length: 6 }, () => reward({ eventId: parallelId, token: p.token })));
    expect(results.map((r) => r.status)).toEqual(Array(6).fill(200));
    expect(results.map((r) => r.text)).toEqual(Array(6).fill(`${parallelId}:OK`));
    expect(await hintsOf(p)).toBe(hints + 2); // one grant per distinct event
    // A day later (database clock +1 day) the same events are still no-ops.
    await setDbTime(Date.now() + DAY_MS);
    expect((await reward({ eventId, token: p.token })).status).toBe(200);
    expect(await hintsOf(p)).toBe(hints + 2);
    expect(await adLedger(p)).toHaveLength(2);
    expect(await events(p)).toHaveLength(2);
    await expectLedgersBalanced(p);
  });

  it("A_third_reward_in_a_day_is_OK_with_no_grant: capped, no ledger row, no version bump, no mirror write", async () => {
    const p = await newPlayer();
    await sql.query("INSERT INTO ugs_links (player_id, ugs_player_id, linked_at) VALUES ($1, $2, now())", [p.principal, `ugs-${randomUUID()}`]);
    const at = noon(1);
    expect((await reward({ token: p.token, at })).status).toBe(200);
    expect((await reward({ token: p.token, at })).status).toBe(200);
    expect(await adLedger(p)).toHaveLength(2);
    await sql.query("DELETE FROM ugs_mirror_outbox WHERE player_id = $1", [p.principal]); // the two grants queued a copy write
    const version = await versionOf(p);
    const updatedAt = (await row("SELECT updated_at FROM players WHERE id = $1", [p.principal])).updated_at;
    const third = eid();
    const res = await reward({ eventId: third, token: p.token, at });
    expect(res.status).toBe(200);
    expect(res.text).toBe(`${third}:OK`);
    expect((await eventById(third)).outcome).toBe("capped");
    expect(await adLedger(p)).toHaveLength(2);
    expect(await versionOf(p)).toBe(version);
    expect((await row("SELECT updated_at FROM players WHERE id = $1", [p.principal])).updated_at).toEqual(updatedAt);
    expect((await sql.query("SELECT 1 FROM ugs_mirror_outbox WHERE player_id = $1", [p.principal])).rowCount).toBe(0);
    // Its retry on a later day stays capped and writes nothing.
    await setDbTime(Date.now() + DAY_MS);
    expect((await reward({ eventId: third, token: p.token, at })).status).toBe(200);
    expect((await eventById(third)).outcome).toBe("capped");
    expect(await adLedger(p)).toHaveLength(2);
    await expectLedgersBalanced(p);
  });

  it("six parallel distinct events pay exactly two", async () => {
    const p = await newPlayer();
    const hints = await hintsOf(p);
    const at = noon(1);
    const results = await Promise.all(Array.from({ length: 6 }, () => reward({ token: p.token, at })));
    expect(results.map((r) => r.status)).toEqual(Array(6).fill(200));
    expect(await hintsOf(p)).toBe(hints + 2);
    expect((await events(p)).map((e) => e.outcome).sort()).toEqual(["capped", "capped", "capped", "capped", "granted", "granted"]);
    await expectLedgersBalanced(p);
  });

  it("A_Pass_holder_is_capped_at_two_too", async () => {
    const p = await newPlayer({ pass: true });
    const at = noon(1);
    for (let i = 0; i < 3; i += 1) expect((await reward({ token: p.token, at })).status).toBe(200);
    expect(await adLedger(p)).toHaveLength(2);
  });

  it("A_reward_stacks_with_the_member_day_hint_and_the_7_day_streak_hint (G11)", async () => {
    const p = await newPlayer({ pass: true });
    const day = "2030-06-15";
    await setDbTime(Date.parse(`${day}T12:00:00Z`));
    const start = await hintsOf(p);
    // The member day hint, through the real route.
    const daily = await request(server).post("/v1/me/daily-hint").set(p.auth).send({ localDate: day, utcOffsetMinutes: 0 });
    expect(daily.status, JSON.stringify(daily.body)).toBe(200);
    expect(daily.body.hintGrants).toEqual([{ kind: "member_day_grant", hints: 1, ref: day }]);
    // The 7-day streak hint, written the way a banked Flight would (its own kind, the same date as ref).
    await sql.query("INSERT INTO hint_ledger (player_id, delta, kind, ref, created_at) VALUES ($1, 1, 'day_streak_grant', $2, now())", [p.principal, day]);
    await sql.query("UPDATE players SET hints = hints + 1 WHERE id = $1", [p.principal]);
    const at = noon(1);
    expect((await reward({ token: p.token, at })).status).toBe(200);
    expect((await reward({ token: p.token, at })).status).toBe(200);
    expect(await hintsOf(p)).toBe(start + 4);
    const kinds = (await sql.query("SELECT kind FROM hint_ledger WHERE player_id = $1 AND kind <> 'starter' ORDER BY kind", [p.principal])).rows.map((r) => r.kind);
    expect(kinds).toEqual(["ad_reward", "ad_reward", "day_streak_grant", "member_day_grant"]);
    await expectLedgersBalanced(p);
  });

  it("A_day_late_callback_counts_on_its_event_day", async () => {
    const p = await newPlayer();
    const late = noon(3);
    const recent = noon(1);
    expect((await reward({ token: p.token, at: late })).status).toBe(200);
    expect((await reward({ token: p.token, at: late })).status).toBe(200);
    // Two more on a later day still pay: the late ones did not use that day's allowance.
    expect((await reward({ token: p.token, at: recent })).status).toBe(200);
    expect((await reward({ token: p.token, at: recent })).status).toBe(200);
    // A third for the late day is capped, whatever day it arrives on.
    const extra = eid();
    expect((await reward({ eventId: extra, token: p.token, at: late })).status).toBe(200);
    expect((await eventById(extra)).outcome).toBe("capped");
    expect((await events(p)).map((e) => [e.local_date, e.outcome])).toEqual([
      [dateOf(late), "granted"],
      [dateOf(late), "granted"],
      [dateOf(recent), "granted"],
      [dateOf(recent), "granted"],
      [dateOf(late), "capped"],
    ]);
  });
});

describe("the local day", () => {
  it("The_local_day_changes_at_local_midnight", async () => {
    const D = dateOf(noon(5));
    const next = dateOf(new Date(noon(5).getTime() + DAY_MS));
    for (const offset of [-720, 0, 330, 840]) {
      const p = await newPlayer();
      const at = (date: string, hhmm: string) => new Date(Date.parse(`${date}T${hhmm}:00Z`) - offset * 60_000);
      for (let i = 0; i < 2; i += 1) expect((await reward({ token: p.token, at: at(D, "23:45"), offset })).status).toBe(200);
      const third = eid();
      expect((await reward({ eventId: third, token: p.token, at: at(D, "23:50"), offset })).status).toBe(200);
      for (let i = 0; i < 2; i += 1) expect((await reward({ token: p.token, at: at(next, "00:15"), offset })).status).toBe(200);
      const rows = await events(p);
      expect(rows.map((e) => [e.local_date, e.outcome]), `offset ${offset}`).toEqual([
        [D, "granted"],
        [D, "granted"],
        [D, "capped"],
        [next, "granted"],
        [next, "granted"],
      ]);
      expect(await adLedger(p)).toHaveLength(4);
    }
  });

  it("An_offset_flip_is_bounded", async () => {
    const D = dateOf(noon(3));
    const prev = dateOf(new Date(noon(3).getTime() - DAY_MS));
    const instant = new Date(Date.parse(`${D}T04:50:00Z`)); // -300: D-1 23:50. -285: D 00:05. UTC: D. +840: D 18:50.
    const withTrip = await newPlayer();
    const trip = await request(server)
      .post("/v1/trips")
      .set(withTrip.auth)
      .set("Idempotency-Key", newKey())
      .send(openBody("atc-match", { utcOffsetMinutes: -300, localDate: dateOf(new Date(), -300) }));
    expect(trip.status, JSON.stringify(trip.body)).toBe(201);
    const dayOf = async (call: Omit<Call, "token">, rawQuery?: (q: URLSearchParams) => void) => {
      const eventId = eid();
      const q = new URLSearchParams(params({ ...call, eventId, token: withTrip.token, at: instant }));
      rawQuery?.(q);
      expect((await callRaw(q.toString())).status).toBe(200);
      return (await eventById(eventId)).local_date;
    };
    expect(await dayOf({ offset: 840 })).toBe(prev); // far from the Trip's offset: the Trip's offset wins
    expect(await dayOf({ offset: -285 })).toBe(D); // 15 minutes apart: the claim stands
    for (const bad of ["900", "abc", "1.5", "-721", ""]) expect(await dayOf({ offset: bad }), `claim "${bad}"`).toBe(prev);
    expect(await dayOf({})).toBe(prev); // no claim: the Trip's offset
    // A repeated key is ignored (never the first or the last value).
    expect(
      await dayOf({}, (q) => {
        q.append("custom_utcOffsetMinutes", "-285");
        q.append("custom_utcOffsetMinutes", "-285");
      }),
    ).toBe(prev);
    // No Trip and no claim: UTC. No Trip, a claim: the claim.
    const fresh = await newPlayer();
    const noClaim = eid();
    await reward({ eventId: noClaim, token: fresh.token, at: instant });
    expect((await eventById(noClaim)).local_date).toBe(D);
    const claimOnly = eid();
    await reward({ eventId: claimOnly, token: fresh.token, at: instant, offset: -300 });
    expect((await eventById(claimOnly)).local_date).toBe(prev);
  });

  it("an older event retried after four newer grants is capped: no 24 hour window holds five grants", async () => {
    const p = await newPlayer();
    const T = new Date(Date.parse(`${dateOf(noon(4))}T09:00:00Z`));
    const at = (h: number) => new Date(T.getTime() + h * 3_600_000);
    // Three local days (-720: the day before, +840: the day after, 0: the day itself), so the per-day cap alone would allow all five.
    for (const h of [1, 2]) expect((await reward({ token: p.token, at: at(h), offset: -720 })).status).toBe(200);
    for (const h of [3, 4]) expect((await reward({ token: p.token, at: at(h), offset: 840 })).status).toBe(200);
    const older = eid();
    expect((await reward({ eventId: older, token: p.token, at: T, offset: 0 })).status).toBe(200);
    expect((await eventById(older)).outcome).toBe("capped");
    expect(await adLedger(p)).toHaveLength(4);
  });

  it("An_offset_flip_cannot_exceed_4_in_24h (the backstop)", async () => {
    const p = await newPlayer();
    const at = new Date(Date.parse(`${dateOf(noon(3))}T11:00:00Z`));
    const hints = await hintsOf(p);
    // -720, 0 and +840 file one instant under three different days; two each would be six grants without the 24 hour cap.
    for (const offset of [-720, -720, 0, 0, 840, 840]) expect((await reward({ token: p.token, at, offset })).status).toBe(200);
    expect(await hintsOf(p)).toBe(hints + 4);
    expect((await events(p)).map((e) => e.outcome)).toEqual(["granted", "granted", "granted", "granted", "capped", "capped"]);
    await expectLedgersBalanced(p);
  });
});

describe("unknown users, guests and erasure", () => {
  it("An_unknown_user_is_OK_and_recorded_as_orphan; an orphan replay is a no-op", async () => {
    const token = randomUUID().replaceAll("-", "");
    const eventId = eid();
    const res = await reward({ eventId, token });
    expect(res.status).toBe(200);
    expect(res.text).toBe(`${eventId}:OK`);
    expect(await eventById(eventId)).toMatchObject({ outcome: "orphan", player_id: null, local_date: null });
    expect((await reward({ eventId, token })).status).toBe(200);
    expect((await sql.query("SELECT 1 FROM ad_reward_events WHERE event_id = $1", [eventId])).rowCount).toBe(1);
  });

  it("ASSUMPTION: guests earn nothing (U-A): commerceToken is null, no row is created, a leftover token is 503 with nothing recorded until PUT /v1/me clears the stamp, GET is 403", async () => {
    const uid = `uid-${randomUUID()}`;
    const principal = `${PREFIX}${uid}`;
    created.push(principal);
    const auth = bearer(guestToken(uid));
    expect((await request(server).put("/v1/me").set(auth)).status).toBe(201);
    const ent = await request(server).get("/v1/me/entitlements").set(auth);
    expect(ent.status).toBe(200);
    expect(ent.body.commerceToken).toBeNull();
    expect((await sql.query("SELECT 1 FROM store_accounts WHERE player_id = $1", [principal])).rowCount).toBe(0);
    const forbidden = await request(server).get(`/v1/me/ad-rewards?localDate=${dateOf(new Date())}&utcOffsetMinutes=0`).set(auth);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe("account_required");

    // A token the guest already held before this change.
    const leftover = (await row<{ commerce_token: string }>("INSERT INTO store_accounts (player_id) VALUES ($1) RETURNING commerce_token", [principal])).commerce_token;
    const hints = (await row("SELECT hints FROM players WHERE id = $1", [principal])).hints as number;
    const eventId = eid();
    const deferred = await reward({ eventId, token: hex(leftover) });
    expect(deferred.status).toBe(503); // still stamped as a guest: nothing recorded, LevelPlay retries
    expect(deferred.headers["retry-after"]).toBeDefined();
    expect(deferred.text).not.toContain(":OK");
    expect(await eventCount([eventId])).toBe(0);
    expect((await row("SELECT hints FROM players WHERE id = $1", [principal])).hints).toBe(hints);
    expect((await sql.query("SELECT 1 FROM hint_ledger WHERE player_id = $1 AND kind = 'ad_reward'", [principal])).rowCount).toBe(0);
    // Still a guest on entitlements (null), even with a row.
    expect((await request(server).get("/v1/me/entitlements").set(auth)).body.commerceToken).toBeNull();

    // Linking the account (same uid) and the first PUT /v1/me clears the guest flag: the signed-in account earns.
    const linked = bearer(linkedToken(uid));
    expect((await request(server).put("/v1/me").set(linked)).status).toBe(200);
    const after = await request(server).get("/v1/me/entitlements").set(linked);
    expect(hex(after.body.commerceToken)).toBe(hex(leftover));
    // The retry of the very event that was deferred now pays.
    expect((await reward({ eventId, token: hex(leftover) })).text).toBe(`${eventId}:OK`);
    expect((await eventById(eventId)).outcome).toBe("granted");
    expect((await row("SELECT hints FROM players WHERE id = $1", [principal])).hints).toBe(hints + 1);
    expect((await request(server).get(`/v1/me/ad-rewards?localDate=${dateOf(new Date())}&utcOffsetMinutes=0`).set(linked)).status).toBe(200);
  });

  it("an account that linked but has not called PUT /v1/me yet: entitlements gives a token (a read), the callback is 503 and records nothing until PUT /v1/me", async () => {
    const uid = `uid-${randomUUID()}`;
    const principal = `${PREFIX}${uid}`;
    created.push(principal);
    expect((await request(server).put("/v1/me").set(bearer(guestToken(uid)))).status).toBe(201);
    const linked = bearer(linkedToken(uid));
    const ent = await request(server).get("/v1/me/entitlements").set(linked);
    expect(ent.status).toBe(200);
    expect(ent.body.commerceToken).not.toBeNull();
    expect((await row("SELECT anonymous_since FROM players WHERE id = $1", [principal])).anonymous_since).not.toBeNull(); // the read cleared nothing
    const eventId = eid();
    expect((await reward({ eventId, token: hex(ent.body.commerceToken) })).status).toBe(503);
    expect(await eventCount([eventId])).toBe(0);
    expect((await request(server).put("/v1/me").set(linked)).status).toBe(200);
    expect((await reward({ eventId, token: hex(ent.body.commerceToken) })).text).toBe(`${eventId}:OK`);
    expect((await eventById(eventId)).outcome).toBe("granted");
  });

  it("erasing a player with granted and capped event rows succeeds, and the old token is then an orphan (G1)", async () => {
    const p = await newPlayer();
    const at = noon(1);
    for (let i = 0; i < 3; i += 1) expect((await reward({ token: p.token, at })).status).toBe(200);
    expect((await events(p)).map((e) => e.outcome)).toEqual(["granted", "granted", "capped"]);
    const erased = await sql.query("DELETE FROM players WHERE id = $1", [p.principal]);
    expect(erased.rowCount).toBe(1);
    expect((await sql.query("SELECT 1 FROM ad_reward_events WHERE player_id = $1", [p.principal])).rowCount).toBe(0);
    const eventId = eid();
    expect((await reward({ eventId, token: p.token })).text).toBe(`${eventId}:OK`);
    expect((await eventById(eventId)).outcome).toBe("orphan");
  });

  it("a player erased between the token lookup and the lock is recorded as an orphan", async () => {
    const p = await newPlayer();
    const real = PlayerBalance.prototype.update;
    vi.spyOn(PlayerBalance.prototype, "update").mockImplementationOnce(async function (this: PlayerBalance, ...args: Parameters<PlayerBalance["update"]>) {
      await sql.query("DELETE FROM players WHERE id = $1", [p.principal]);
      return real.apply(this, args);
    } as never);
    const eventId = eid();
    expect((await reward({ eventId, token: p.token })).text).toBe(`${eventId}:OK`);
    expect((await eventById(eventId)).outcome).toBe("orphan");
  });
});

describe("the switch, the rate limits and the logs", () => {
  it("The_switch_off_answers_503_and_writes_nothing", async () => {
    const off = await buildApp({ levelPlay: { enabled: false, key: undefined } });
    const p = await newPlayer({ srv: off.getHttpServer() });
    const q = params({ token: p.token });
    const res = await send(q, off.getHttpServer());
    expect(res.status).toBe(503);
    expect(res.headers["retry-after"]).toBe("60");
    expect(res.body.error.code).toBe("service_unavailable");
    // Even a malformed call: the switch is judged first, nothing is read.
    expect((await send({ ...q, eventId: "<x>" }, off.getHttpServer())).status).toBe(503);
    expect(await eventCount([q.eventId!])).toBe(0);
    expect(await adLedger(p)).toEqual([]);
  });

  it("the per-IP bucket answers 429 before any lookup", async () => {
    const small = await buildApp({}, { adCallbackLimitPerMin: 3 });
    const p = await newPlayer({ srv: small.getHttpServer() });
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await reward({ token: p.token, at: noon(2) }, small.getHttpServer())).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
  });

  it("a flood of failed signatures is stopped by its own tighter bucket", async () => {
    const strict = await buildApp({}, { adCallbackLimitPerMin: 100_000 });
    const p = await newPlayer({ srv: strict.getHttpServer() });
    const good = params({ token: p.token });
    const statuses: number[] = [];
    for (let i = 0; i < 32; i += 1) statuses.push((await send({ ...good, signature: "0".repeat(32) }, strict.getHttpServer())).status);
    expect(statuses.slice(0, 30)).toEqual(Array(30).fill(401));
    expect(statuses.slice(30)).toEqual([429, 429]);
    expect((await send(good, strict.getHttpServer())).status).toBe(200); // a good callback still passes
  });

  it("The_secret_is_never_logged (good, bad, malformed, clock-ahead and failing calls)", async () => {
    const logged: string[] = [];
    const capture = (chunk: unknown) => {
      logged.push(String(chunk));
      return true;
    };
    // An object logger: after a `logger: false` app, an array of levels cannot bring the static logger back.
    const logApp = await buildApp({}, {}, new ConsoleLogger("test", { logLevels: ["log", "warn", "error"] }));
    const srv = logApp.getHttpServer();
    const p = await newPlayer({ srv });
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(capture as never);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(capture as never);
    const good = params({ token: p.token });
    const bad = params({ token: p.token, key: "k-wrong-key-for-the-log-test" });
    const ahead = params({ token: p.token, at: new Date(Date.now() + 3_600_000) });
    const failing = params({ token: p.token });
    const secrets = [KEY, good.signature!, bad.signature!, ahead.signature!, failing.signature!, p.token, hyphenate(p.token), good.eventId!, ahead.eventId!, failing.eventId!, "k-wrong-key-for-the-log-test"];
    try {
      expect((await send(good, srv)).status).toBe(200);
      expect((await send(bad, srv)).status).toBe(401);
      expect((await send({ ...good, timestamp: "garbage" }, srv)).status).toBe(400);
      expect((await send(ahead, srv)).status).toBe(200);
      // A database failure whose message carries everything (as drizzle's does: the SQL and its parameters).
      vi.spyOn(PlayerBalance.prototype, "update").mockRejectedValueOnce(Object.assign(new Error(`Failed query: insert ... params: ${p.token},${failing.signature},${KEY}`), { code: "XX000" }));
      const failed = await send(failing, srv);
      expect(failed.status).toBe(503);
      expect(failed.body.error.code).toBe("service_unavailable");
      expect(JSON.stringify(failed.body)).not.toContain(KEY);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      Logger.overrideLogger(false);
    }
    const text = logged.join("");
    for (const secret of secrets) expect(text, secret).not.toContain(secret);
    expect(text).not.toMatch(/appUserId|signature=|custom_utcOffsetMinutes/);
    for (const outcome of ["granted", "bad_signature", "malformed", "clock_ahead", "error"]) expect(text, outcome).toContain(`outcome=${outcome}`);
    expect(text).toMatch(/ev=[0-9a-f]{12}\b/);
  });

  it("a database error answers 503 with Retry-After, never :OK, and records nothing", async () => {
    const p = await newPlayer();
    vi.spyOn(PlayerBalance.prototype, "update").mockRejectedValueOnce(new Error("boom"));
    const q = params({ token: p.token });
    const res = await send(q);
    expect(res.status).toBe(503);
    expect(res.headers["retry-after"]).toBeDefined();
    expect(res.text).not.toContain(":OK");
    expect(await eventCount([q.eventId!])).toBe(0);
    expect((await send(q)).text).toBe(`${q.eventId}:OK`); // LevelPlay's retry then succeeds
  });

  it("latency smoke (informational, no assertion on the time)", async () => {
    const p = await newPlayer();
    const times: number[] = [];
    for (let i = 0; i < 30; i += 1) {
      const started = process.hrtime.bigint();
      expect((await reward({ token: p.token, at: noon(1 + (i % 4)) })).status).toBe(200);
      times.push(Number(process.hrtime.bigint() - started) / 1e6);
    }
    times.sort((a, b) => a - b);
    console.info(`levelplay callback latency over 30 calls: p50=${times[15]!.toFixed(1)}ms p95=${times[28]!.toFixed(1)}ms (LevelPlay allows 400ms)`);
    await expectLedgersBalanced(p);
  });
});

describe("GET /v1/me/ad-rewards", () => {
  it("reports 2, 1, 0 left as events land, writes nothing, and bumps no version", async () => {
    const now = Date.parse("2030-06-15T11:00:00Z");
    await setDbTime(now);
    const p = await newPlayer();
    const day = "2030-06-15";
    const version = await versionOf(p);
    const read = async () => (await status(p, day)).body;
    expect(await read()).toEqual({ localDate: day, limit: 2, used: 0, remaining: 2 });
    expect((await reward({ token: p.token, at: new Date(now), offset: 0 })).status).toBe(200);
    expect(await read()).toEqual({ localDate: day, limit: 2, used: 1, remaining: 1 });
    expect((await reward({ token: p.token, at: new Date(now), offset: 0 })).status).toBe(200);
    expect(await read()).toEqual({ localDate: day, limit: 2, used: 2, remaining: 0 });
    expect(await versionOf(p)).toBe(version + 2); // only the two grants
    const res = await status(p, day);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(await versionOf(p)).toBe(version + 2);
  });

  it("remaining is the smaller of the day and the rolling 24 hour allowance", async () => {
    const now = Date.parse("2030-06-15T11:00:00Z");
    await setDbTime(now);
    const p = await newPlayer();
    // Filed under the days before and after the app's day, so `used` is 0 for the app's day but four rewards paid in 24 hours.
    for (const offset of [-720, -720, 840, 840]) expect((await reward({ token: p.token, at: new Date(now), offset })).status).toBe(200);
    expect((await status(p, "2030-06-15")).body).toEqual({ localDate: "2030-06-15", limit: 2, used: 0, remaining: 0 });
  });

  it("422 local_date_mismatch, 400 on a bad query, 401 without a token, 404 before PUT /v1/me", async () => {
    const p = await newPlayer();
    const mismatch = await status(p, "2020-01-01");
    expect(mismatch.status).toBe(422);
    expect(mismatch.body.error.code).toBe("local_date_mismatch");
    expect((await request(server).get("/v1/me/ad-rewards?localDate=nope&utcOffsetMinutes=0").set(p.auth)).status).toBe(400);
    expect((await request(server).get(`/v1/me/ad-rewards?localDate=${dateOf(new Date())}&utcOffsetMinutes=900`).set(p.auth)).status).toBe(400);
    expect((await request(server).get(`/v1/me/ad-rewards?localDate=${dateOf(new Date())}`).set(p.auth)).status).toBe(400);
    expect((await request(server).get(`/v1/me/ad-rewards?localDate=${dateOf(new Date())}&utcOffsetMinutes=0`)).status).toBe(401);
    const stranger = bearer(emulatorToken(`uid-${randomUUID()}`));
    const unknown = await request(server).get(`/v1/me/ad-rewards?localDate=${dateOf(new Date())}&utcOffsetMinutes=0`).set(stranger);
    expect(unknown.status).toBe(404);
  });
});
