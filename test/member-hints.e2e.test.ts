import { randomUUID } from "node:crypto";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { setTestDatabaseClockSkew } from "../src/database/clock.js";
import { MIN_ROUND_MS } from "../src/rounds/rounds.service.js";
import { addDays } from "../src/rules/trips.js";
import { emulatorToken } from "./tokens.js";
import { factsFor, localClock, newKey, openBody } from "./trip-helpers.js";

// T31 (docs/plans/member-hints.md, API 0.51.0, migration 0045): the First Class Pass day hint (POST /v1/me/daily-hint and the Trip open) and the
// Trip hint every 2nd Trip for a member. The real Nest app against the real test database. The database clock is shifted per test and always
// reset (G7), so the midnight cases are judged at known instants.

const PREFIX = "firebase:demo-airplane-games:";
const DAY = "2030-06-15";
const PASS_UNTIL = "2040-01-01T00:00:00Z";

let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let sql: pg.Pool;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: ["error"], bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
});

afterAll(async () => {
  setTestDatabaseClockSkew(0);
  await sql.end();
  await app.close();
});

beforeEach(() => setTestDatabaseClockSkew(0));
afterEach(() => setTestDatabaseClockSkew(0));

type Player = Awaited<ReturnType<typeof newPlayer>>;

async function newPlayer(options: { pass?: boolean | string } = {}) {
  const uid = `uid-${randomUUID()}`;
  const auth = { Authorization: `Bearer ${emulatorToken(uid)}` };
  expect((await request(server).put("/v1/me").set(auth)).status).toBe(201);
  const principal = `${PREFIX}${uid}`;
  const p = { uid, auth, principal };
  if (options.pass) await setPass(p, typeof options.pass === "string" ? options.pass : PASS_UNTIL);
  return p;
}

const setPass = (p: Player, until: string | null) => sql.query("UPDATE players SET first_class_until = $1 WHERE id = $2", [until, p.principal]);

/** Shifts the database clock to the instant `ms` (read the unshifted clock first, so a drifting Docker clock cannot matter). */
async function setDbTime(ms: number) {
  setTestDatabaseClockSkew(0);
  const t = (await sql.query("SELECT clock_timestamp() AS t")).rows[0].t as Date;
  setTestDatabaseClockSkew(ms - t.getTime());
}
/** The UTC instant at which a player at `offset` minutes reads `hhmm` on `date`. */
const localInstant = (date: string, hhmm: string, offset: number) => Date.parse(`${date}T${hhmm}:00Z`) - offset * 60_000;
const utc = (date: string, hhmm = "12:00") => localInstant(date, hhmm, 0);

const daily = (p: Player, localDate: string, utcOffsetMinutes = 0) => request(server).post("/v1/me/daily-hint").set(p.auth).send({ localDate, utcOffsetMinutes });
const open = (p: Player, overrides: Record<string, unknown> = {}, key: string = newKey()) =>
  request(server).post("/v1/trips").set(p.auth).set("Idempotency-Key", key).send(openBody("atc-match", overrides));
const progress = async (p: Player) => (await request(server).get("/v1/me/progress").set(p.auth)).body.progress;
const complete = (p: Player, tripId: string) => request(server).post(`/v1/trips/${tripId}/complete`).set(p.auth);

const row = async <T = Record<string, any>>(query: string, params: unknown[]) => (await sql.query(query, params)).rows[0] as T;
const versionOf = async (p: Player) => (await row("SELECT version FROM players WHERE id = $1", [p.principal])).version as number;
const hintsOf = async (p: Player) => (await row("SELECT hints FROM players WHERE id = $1", [p.principal])).hints as number;
const dayRows = async (p: Player) =>
  (await sql.query("SELECT delta, ref FROM hint_ledger WHERE player_id = $1 AND kind = 'member_day_grant' ORDER BY ref", [p.principal])).rows;
const grant = (ref: string) => ({ kind: "member_day_grant", hints: 1, ref });

async function expectLedgersBalanced(p: Player) {
  const r = await row(
    `SELECT pl.miles, pl.hints,
            (SELECT COALESCE(SUM(delta), 0)::int FROM miles_ledger WHERE player_id = pl.id) AS miles_sum,
            (SELECT COALESCE(SUM(delta), 0)::int FROM hint_ledger WHERE player_id = pl.id) AS hints_sum
       FROM players pl WHERE pl.id = $1`,
    [p.principal],
  );
  expect(r.miles).toBe(r.miles_sum);
  expect(r.hints).toBe(r.hints_sum);
}

async function bank(p: Player, tripId: string) {
  const issued = await request(server).post("/v1/rounds").set(p.auth).send({ tripId });
  expect(issued.status, JSON.stringify(issued.body)).toBe(201);
  const roundId = issued.body.round.roundId as string;
  await sql.query("UPDATE rounds SET issued_at = issued_at - ($1::int * interval '1 millisecond') WHERE id = $2", [MIN_ROUND_MS * 2, roundId]);
  const res = await request(server)
    .post(`/v1/rounds/${roundId}/result`)
    .set(p.auth)
    .send({ finished: true, errorCount: 0, usedHint: false, timeRemainingFraction: 0.9, ...factsFor("atc-match") });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res;
}

/** Opens a Trip with `overrides` and banks ten perfect Rounds in it; returns the tripId. */
async function playTrip(p: Player, overrides: Record<string, unknown>) {
  const opened = await open(p, overrides);
  expect(opened.status, JSON.stringify(opened.body)).toBe(201);
  const tripId = opened.body.trip.tripId as string;
  for (let i = 0; i < 10; i += 1) await bank(p, tripId);
  return tripId;
}
const presetTrips = (p: Player, n: number) =>
  sql.query(
    "INSERT INTO player_counters (player_id, trips_completed, updated_at) VALUES ($1, $2, now()) ON CONFLICT (player_id) DO UPDATE SET trips_completed = $2",
    [p.principal, n],
  );

describe("POST /v1/me/daily-hint", () => {
  it("pays a Pass member one hint for the local date, once, and a second call pays nothing and writes nothing", async () => {
    const p = await newPlayer({ pass: true });
    await setDbTime(utc(DAY));
    const hintsBefore = await hintsOf(p);
    const versionBefore = await versionOf(p);
    const first = await daily(p, DAY);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.hintGrants).toEqual([grant(DAY)]);
    expect(first.body.progress).toMatchObject({ hints: hintsBefore + 1, version: versionBefore + 1, firstClassPass: true });
    expect(await dayRows(p)).toEqual([{ delta: 1, ref: DAY }]);

    const again = await daily(p, DAY);
    expect(again.status).toBe(200);
    expect(again.body.hintGrants).toEqual([]);
    expect(again.body.progress.hints).toBe(hintsBefore + 1);
    expect(await versionOf(p)).toBe(versionBefore + 1);
    expect(await dayRows(p)).toHaveLength(1);
    await expectLedgersBalanced(p);
  });

  it("answers an empty list for a player without a Pass and writes nothing", async () => {
    const p = await newPlayer();
    await setDbTime(utc(DAY));
    const versionBefore = await versionOf(p);
    const res = await daily(p, DAY);
    expect(res.status).toBe(200);
    expect(res.body.hintGrants).toEqual([]);
    expect(await dayRows(p)).toEqual([]);
    expect(await versionOf(p)).toBe(versionBefore);
    await expectLedgersBalanced(p);
  });

  it("a Pass bought mid day pays that same day when nothing was paid for the date yet", async () => {
    const p = await newPlayer();
    await setDbTime(utc(DAY, "09:00"));
    expect((await daily(p, DAY)).body.hintGrants).toEqual([]);
    await setPass(p, PASS_UNTIL);
    await setDbTime(utc(DAY, "15:00"));
    const bought = await daily(p, DAY);
    expect(bought.body.hintGrants).toEqual([grant(DAY)]);
    expect((await daily(p, DAY)).body.hintGrants).toEqual([]);
    expect(await dayRows(p)).toEqual([{ delta: 1, ref: DAY }]);
  });

  it("is strict about the body, 404 for an unregistered player and 401 without a token", async () => {
    const p = await newPlayer({ pass: true });
    await setDbTime(utc(DAY));
    for (const bad of [{}, { localDate: DAY }, { utcOffsetMinutes: 0 }, { localDate: "15/06/2030", utcOffsetMinutes: 0 }, { localDate: "2030-02-30", utcOffsetMinutes: 0 }, { localDate: DAY, utcOffsetMinutes: 841 }, { localDate: DAY, utcOffsetMinutes: -721 }, { localDate: DAY, utcOffsetMinutes: 5.5 }, { localDate: DAY, utcOffsetMinutes: 0, extra: 1 }]) {
      const res = await request(server).post("/v1/me/daily-hint").set(p.auth).send(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    const stranger = { Authorization: `Bearer ${emulatorToken(`uid-${randomUUID()}`)}` };
    const missing = await request(server).post("/v1/me/daily-hint").set(stranger).send({ localDate: DAY, utcOffsetMinutes: 0 });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("player_not_found");
    expect((await request(server).post("/v1/me/daily-hint").send({ localDate: DAY, utcOffsetMinutes: 0 })).status).toBe(401);
    expect(await dayRows(p)).toEqual([]);
  });

  it("a localDate two days off is 422 local_date_mismatch and writes no ledger row and no version bump", async () => {
    const p = await newPlayer({ pass: true });
    await setDbTime(utc(DAY));
    const versionBefore = await versionOf(p);
    for (const localDate of [addDays(DAY, -2), addDays(DAY, 2)]) {
      const res = await daily(p, localDate);
      expect(res.status, localDate).toBe(422);
      expect(res.body.error.code).toBe("local_date_mismatch");
    }
    expect(await dayRows(p)).toEqual([]);
    expect(await versionOf(p)).toBe(versionBefore);
  });

  it("the Trip open pays the same grant once: a daily-hint call before it pays, the open then pays nothing, and the reverse", async () => {
    const a = await newPlayer({ pass: true });
    await setDbTime(utc(DAY));
    expect((await daily(a, DAY)).body.hintGrants).toEqual([grant(DAY)]);
    const openA = await open(a, { localDate: DAY });
    expect(openA.status).toBe(201);
    expect(openA.body.hintGrants).toEqual([]);
    expect((await row("SELECT member_day_grant FROM trips WHERE id = $1", [openA.body.trip.tripId])).member_day_grant).toBe(false);

    const b = await newPlayer({ pass: true });
    const openB = await open(b, { localDate: DAY });
    expect(openB.body.hintGrants).toEqual([grant(DAY)]);
    expect((await daily(b, DAY)).body.hintGrants).toEqual([]);
    expect(await dayRows(a)).toHaveLength(1);
    expect(await dayRows(b)).toHaveLength(1);
    await expectLedgersBalanced(a);
    await expectLedgersBalanced(b);
  });
});

describe("POST /v1/trips pays the day hint", () => {
  it("a member's first open of the date pays one member_day_grant; a non member's open pays none and bumps no version", async () => {
    const member = await newPlayer({ pass: true });
    const plain = await newPlayer();
    await setDbTime(utc(DAY));
    const hintsBefore = await hintsOf(member);
    const versionBefore = await versionOf(member);
    const res = await open(member, { localDate: DAY });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.hintGrants).toEqual([grant(DAY)]);
    expect(res.body.progress).toMatchObject({ hints: hintsBefore + 1, version: versionBefore + 1 });
    expect((await row("SELECT member_day_grant FROM trips WHERE id = $1", [res.body.trip.tripId])).member_day_grant).toBe(true);
    expect(await dayRows(member)).toEqual([{ delta: 1, ref: DAY }]);

    const plainBefore = { hints: await hintsOf(plain), version: await versionOf(plain) };
    const none = await open(plain, { localDate: DAY });
    expect(none.status).toBe(201);
    expect(none.body.hintGrants).toEqual([]);
    expect({ hints: await hintsOf(plain), version: await versionOf(plain) }).toEqual(plainBefore);
    expect(await dayRows(plain)).toEqual([]);
    expect((await row("SELECT member_day_grant FROM trips WHERE id = $1", [none.body.trip.tripId])).member_day_grant).toBe(false);
    await expectLedgersBalanced(member);
  });

  it("a second open the same day pays nothing; the same key replays what that open paid and writes nothing", async () => {
    const p = await newPlayer({ pass: true });
    await setDbTime(utc(DAY));
    const key = newKey();
    const secondKey = newKey();
    const first = await open(p, { localDate: DAY }, key);
    expect(first.body.hintGrants).toEqual([grant(DAY)]);
    const second = await open(p, { localDate: DAY }, secondKey);
    expect(second.status).toBe(201);
    expect(second.body.hintGrants).toEqual([]);
    const version = await versionOf(p);
    const hints = await hintsOf(p);

    const replay = await open(p, { localDate: DAY }, key);
    expect(replay.status).toBe(200);
    expect(replay.body.hintGrants).toEqual([grant(DAY)]);
    const replaySecond = await open(p, { localDate: DAY }, secondKey);
    expect(replaySecond.status).toBe(200);
    expect(replaySecond.body.hintGrants).toEqual([]);
    expect(await versionOf(p)).toBe(version);
    expect(await hintsOf(p)).toBe(hints);
    expect(await dayRows(p)).toHaveLength(1);
  });

  it("a refused date pays nothing: 422 writes no row, no Trip and no version bump", async () => {
    const p = await newPlayer({ pass: true });
    await setDbTime(utc(DAY));
    const versionBefore = await versionOf(p);
    const res = await open(p, { localDate: addDays(DAY, 3) });
    expect(res.status).toBe(422);
    expect(await dayRows(p)).toEqual([]);
    expect((await row("SELECT COUNT(*)::int AS n FROM trips WHERE player_id = $1", [p.principal])).n).toBe(0);
    expect(await versionOf(p)).toBe(versionBefore);
  });

  it("six parallel opens for one member on one date pay exactly one grant", async () => {
    const p = await newPlayer({ pass: true });
    await setDbTime(utc(DAY));
    const hintsBefore = await hintsOf(p);
    const results = await Promise.all(Array.from({ length: 6 }, () => open(p, { localDate: DAY })));
    expect(results.map((r) => r.status)).toEqual(Array(6).fill(201));
    expect(results.flatMap((r) => r.body.hintGrants as unknown[])).toEqual([grant(DAY)]);
    expect(await dayRows(p)).toEqual([{ delta: 1, ref: DAY }]);
    expect((await row("SELECT COUNT(*)::int AS n FROM trips WHERE player_id = $1 AND member_day_grant", [p.principal])).n).toBe(1);
    expect(await hintsOf(p)).toBe(hintsBefore + 1);
    await expectLedgersBalanced(p);
  });

  it("six parallel daily-hint calls pay exactly one grant, and the ledger UNIQUE refuses a hand-inserted duplicate", async () => {
    const p = await newPlayer({ pass: true });
    await setDbTime(utc(DAY));
    const results = await Promise.all(Array.from({ length: 6 }, () => daily(p, DAY)));
    expect(results.map((r) => r.status)).toEqual(Array(6).fill(200));
    expect(results.flatMap((r) => r.body.hintGrants as unknown[])).toEqual([grant(DAY)]);
    await expect(
      sql.query("INSERT INTO hint_ledger (player_id, delta, kind, ref, created_at) VALUES ($1, 1, 'member_day_grant', $2, now())", [p.principal, DAY]),
    ).rejects.toMatchObject({ code: "23505", constraint: "hint_ledger_idempotency" });
    await expectLedgersBalanced(p);
  });
});

describe("local midnight (G7)", () => {
  const OFFSETS = [-720, 0, 330, 840];

  it.each(OFFSETS)("offset %i: 23:50 pays the date, 00:05 the next date pays again, a repeat pays nothing", async (offset) => {
    const p = await newPlayer({ pass: true });
    const next = addDays(DAY, 1);
    await setDbTime(localInstant(DAY, "23:50", offset));
    const first = await daily(p, DAY, offset);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.hintGrants).toEqual([grant(DAY)]);
    await setDbTime(localInstant(next, "00:05", offset));
    expect((await daily(p, DAY, offset)).body.hintGrants).toEqual([]); // still inside the 15 minute window, already paid
    const second = await daily(p, next, offset);
    expect(second.body.hintGrants).toEqual([grant(next)]);
    expect((await daily(p, next, offset)).body.hintGrants).toEqual([]);
    expect(await dayRows(p)).toEqual([{ delta: 1, ref: DAY }, { delta: 1, ref: next }]);
    await expectLedgersBalanced(p);
  });

  // The window edges, a minute inside and a minute outside (the test cannot pin the exact second): the next date from 23:46, the date until 00:14.
  it.each(OFFSETS.flatMap((offset) => [
    { offset, at: "23:44", date: "next", ok: false },
    { offset, at: "23:46", date: "next", ok: true },
    { offset, at: "00:14", date: "prev", ok: true },
    { offset, at: "00:16", date: "prev", ok: false },
  ]))("offset $offset at $at, the $date date: accepted $ok", async ({ offset, at, date, ok }) => {
    const p = await newPlayer({ pass: true });
    // 23:44/23:46 on DAY looks at DAY+1; 00:14/00:16 on DAY+1 looks at DAY.
    const clockDate = at.startsWith("23") ? DAY : addDays(DAY, 1);
    const localDate = date === "next" ? addDays(DAY, 1) : DAY;
    await setDbTime(localInstant(clockDate, at, offset));
    const versionBefore = await versionOf(p);
    const res = await daily(p, localDate, offset);
    if (ok) {
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.hintGrants).toEqual([grant(localDate)]);
    } else {
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("local_date_mismatch");
      expect(await dayRows(p)).toEqual([]);
      expect(await versionOf(p)).toBe(versionBefore);
    }
    await expectLedgersBalanced(p);
  });

  it("the same UTC instant is a different local date at different offsets, and each is judged by its own offset", async () => {
    const instant = utc(DAY, "23:00"); // UTC-12 reads DAY 11:00, UTC reads DAY 23:00, UTC+14 reads DAY+1 13:00
    for (const [offset, date, wrong] of [[-720, DAY, addDays(DAY, 1)], [0, DAY, addDays(DAY, 1)], [840, addDays(DAY, 1), DAY]] as const) {
      const p = await newPlayer({ pass: true });
      await setDbTime(instant);
      expect((await daily(p, wrong, offset)).status, `offset ${offset} wrong date`).toBe(422);
      expect((await daily(p, date, offset)).body.hintGrants, `offset ${offset}`).toEqual([grant(date)]);
    }
  });
});

describe("the monotonic date guard and the Pass window", () => {
  it("ASSUMPTION: a date not later than the last one paid pays nothing (claim D+1 via +840, then the real local D+1 pays 0, then D+2 pays)", async () => {
    const p = await newPlayer({ pass: true });
    const d1 = addDays(DAY, 1);
    await setDbTime(utc(DAY, "12:00")); // UTC+14 reads DAY+1 02:00
    expect((await daily(p, d1, 840)).body.hintGrants).toEqual([grant(d1)]);
    expect((await daily(p, DAY, 0)).body.hintGrants).toEqual([]); // the real local DAY: earlier than DAY+1
    expect((await daily(p, DAY, -720)).body.hintGrants).toEqual([]);
    await setDbTime(utc(d1, "12:00"));
    expect((await daily(p, d1, 0)).body.hintGrants).toEqual([]); // the real local DAY+1 was already paid
    await setDbTime(utc(addDays(DAY, 2), "12:00"));
    expect((await daily(p, addDays(DAY, 2), 0)).body.hintGrants).toEqual([grant(addDays(DAY, 2))]);
    expect(await dayRows(p)).toEqual([{ delta: 1, ref: d1 }, { delta: 1, ref: addDays(DAY, 2) }]);
    await expectLedgersBalanced(p);
  });

  it("ASSUMPTION: missed days are never back-filled; a gap pays one hint for the new date", async () => {
    const p = await newPlayer({ pass: true });
    await setDbTime(utc(DAY));
    await daily(p, DAY);
    const later = addDays(DAY, 9);
    await setDbTime(utc(later));
    expect((await daily(p, later)).body.hintGrants).toEqual([grant(later)]);
    expect(await dayRows(p)).toHaveLength(2);
  });

  it("a day_streak_grant with a later ref does not shadow the guard (the max is filtered by kind)", async () => {
    const p = await newPlayer({ pass: true });
    await sql.query("INSERT INTO hint_ledger (player_id, delta, kind, ref, created_at) VALUES ($1, 1, 'day_streak_grant', $2, now())", [p.principal, addDays(DAY, 30)]);
    await sql.query("UPDATE players SET hints = hints + 1 WHERE id = $1", [p.principal]);
    await setDbTime(utc(DAY));
    expect((await daily(p, DAY)).body.hintGrants).toEqual([grant(DAY)]);
  });

  it("the max(ref) read is served by hint_ledger_idempotency", async () => {
    const p = await newPlayer({ pass: true });
    await setDbTime(utc(DAY));
    await daily(p, DAY);
    await sql.query("ANALYZE hint_ledger");
    const client = await sql.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      const plan = await client.query(`EXPLAIN SELECT max(ref) FROM hint_ledger WHERE player_id = '${p.principal}' AND kind = 'member_day_grant'`);
      // Both player-leading indexes serve it; on a tiny table the planner's pick between them flips with the stats.
      expect(plan.rows.map((r) => r["QUERY PLAN"]).join("\n")).toMatch(/hint_ledger_(idempotency|player_time)/);
    } finally {
      await client.query("ROLLBACK"); // never hand an open transaction back to the pool (a failure here used to time out every later test)
      client.release();
    }
  });

  it("a Pass that expires between two calls pays the first and not the second; a renewed Pass pays again; a refund keeps banked hints and stops grants", async () => {
    const p = await newPlayer({ pass: new Date(utc(DAY, "12:30")).toISOString() });
    await setDbTime(utc(DAY, "12:00"));
    expect((await daily(p, DAY)).body.hintGrants).toEqual([grant(DAY)]);
    const d1 = addDays(DAY, 1);
    await setDbTime(utc(d1, "12:00")); // the Pass ended yesterday
    const lapsed = await daily(p, d1);
    expect(lapsed.body.hintGrants).toEqual([]);
    expect(lapsed.body.progress.firstClassPass).toBe(false);
    const d2 = addDays(DAY, 2);
    await setPass(p, PASS_UNTIL);
    await setDbTime(utc(d2, "12:00"));
    expect((await daily(p, d2)).body.hintGrants).toEqual([grant(d2)]);
    const banked = await hintsOf(p);
    await setPass(p, null); // refunded
    const d3 = addDays(DAY, 3);
    await setDbTime(utc(d3, "12:00"));
    expect((await daily(p, d3)).body.hintGrants).toEqual([]);
    expect(await hintsOf(p)).toBe(banked);
    expect(await dayRows(p)).toEqual([{ delta: 1, ref: DAY }, { delta: 1, ref: d2 }]);
    await expectLedgersBalanced(p);
  });
});

describe("the Trip hint cadence", () => {
  it("a member completing the 2nd Trip gets a trip_grant (cumulative count 2); the replay shows the same grant", async () => {
    const p = await newPlayer({ pass: true });
    await presetTrips(p, 1);
    const clock = localClock(12);
    const tripId = await playTrip(p, clock);
    const done = await complete(p, tripId);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.hintGrants).toEqual([{ kind: "trip_grant", hints: 1, ref: tripId }]);
    const replay = await complete(p, tripId);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.hintGrants).toEqual(done.body.hintGrants);
    await expectLedgersBalanced(p);
  });

  it("a non member completing the 2nd Trip gets none, the 4th gets one", async () => {
    const p = await newPlayer();
    await presetTrips(p, 1);
    expect((await complete(p, await playTrip(p, localClock(12)))).body.hintGrants).toEqual([]);
    await presetTrips(p, 3);
    const fourth = await playTrip(p, localClock(12));
    expect((await complete(p, fourth)).body.hintGrants).toEqual([{ kind: "trip_grant", hints: 1, ref: fourth }]);
  });

  it("ASSUMPTION: the cadence counts the cumulative Trips with no catch-up when the Pass starts mid count (3 done, 5 done)", async () => {
    const four = await newPlayer({ pass: true });
    await presetTrips(four, 3);
    const t4 = await playTrip(four, localClock(12));
    expect((await complete(four, t4)).body.hintGrants).toHaveLength(1);

    const six = await newPlayer({ pass: true });
    await presetTrips(six, 5);
    const t6 = await playTrip(six, localClock(12));
    expect((await complete(six, t6)).body.hintGrants).toHaveLength(1);

    const sixPlain = await newPlayer();
    await presetTrips(sixPlain, 5);
    const t6p = await playTrip(sixPlain, localClock(12));
    expect((await complete(sixPlain, t6p)).body.hintGrants).toEqual([]);

    const odd = await newPlayer({ pass: true });
    await presetTrips(odd, 2); // the 3rd Trip: odd, no hint, and buying the Pass paid nothing by itself
    expect((await complete(odd, await playTrip(odd, localClock(12)))).body.hintGrants).toEqual([]);
  });

  it("ASSUMPTION: the Pass is judged at the 10th Round's bank time: lapsed after it still pays the member cadence, refunded to nothing pays cadence 4", async () => {
    const lapsed = await newPlayer({ pass: new Date(Date.now() + 3_600_000).toISOString() });
    await presetTrips(lapsed, 1);
    const tripId = await playTrip(lapsed, localClock(12));
    // The Pass ends after the 10th Round was banked and before /complete.
    await sql.query("UPDATE players SET first_class_until = now() - interval '1 second' WHERE id = $1", [lapsed.principal]);
    await sql.query("UPDATE rounds SET completed_at = now() - interval '1 minute' WHERE trip_id = $1", [tripId]);
    const done = await complete(lapsed, tripId);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.hintGrants).toEqual([{ kind: "trip_grant", hints: 1, ref: tripId }]);

    const refunded = await newPlayer({ pass: true });
    await presetTrips(refunded, 1);
    const refundedTrip = await playTrip(refunded, localClock(12));
    await setPass(refunded, null);
    expect((await complete(refunded, refundedTrip)).body.hintGrants).toEqual([]);
  });
});

describe("one open that does everything (G4, T30 + T31)", () => {
  it("an implicit completion with trip_grant and a perfect-Trip bonus, a streak reset and a member_day_grant: exact rows and one version bump", async () => {
    const p = await newPlayer({ pass: true });
    await presetTrips(p, 1);
    await setDbTime(utc(DAY));
    const first = await playTrip(p, { localDate: DAY });
    const d1 = addDays(DAY, 1);
    await setDbTime(utc(d1));

    const before = await row("SELECT hints, miles, status_points, perfect_streak, version FROM players WHERE id = $1", [p.principal]);
    expect(before.perfect_streak).toBeGreaterThan(0);
    const hintRowsBefore = (await sql.query("SELECT id FROM hint_ledger WHERE player_id = $1", [p.principal])).rows.map((r) => r.id);
    const milesRowsBefore = (await sql.query("SELECT id FROM miles_ledger WHERE player_id = $1", [p.principal])).rows.map((r) => r.id);

    const opened = await open(p, { localDate: d1 });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    // The implicit completion's Trip hint shows only in progress.hints (Q6); the open lists its own day hint.
    expect(opened.body.hintGrants).toEqual([grant(d1)]);

    const after = await row("SELECT hints, miles, status_points, perfect_streak, version FROM players WHERE id = $1", [p.principal]);
    expect(after.version).toBe(before.version + 1);
    expect(after.hints).toBe(before.hints + 2);
    expect(after.perfect_streak).toBe(0);
    expect(after.miles).toBe(before.miles + 1500);
    expect(after.status_points).toBe(before.status_points + 1500);
    expect(opened.body.progress).toMatchObject({ hints: before.hints + 2, perfectStreak: 0 });

    const newHints = (await sql.query("SELECT kind, ref, delta FROM hint_ledger WHERE player_id = $1 AND NOT (id = ANY($2::bigint[])) ORDER BY kind", [p.principal, hintRowsBefore])).rows;
    expect(newHints).toEqual([
      { kind: "member_day_grant", ref: d1, delta: 1 },
      { kind: "trip_grant", ref: first, delta: 1 },
    ]);
    const newMiles = (await sql.query("SELECT kind, ref, delta FROM miles_ledger WHERE player_id = $1 AND NOT (id = ANY($2::bigint[]))", [p.principal, milesRowsBefore])).rows;
    expect(newMiles).toEqual([{ kind: "trip_bonus", ref: first, delta: 1500 }]);

    const replay = await complete(p, first);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.hintGrants).toEqual([{ kind: "trip_grant", hints: 1, ref: first }]);
    expect(replay.body.perfectTripBonus).toEqual({ statusPoints: 1500, miles: 1500 });
    await expectLedgersBalanced(p);
  });

  it("an open that grants nothing and has nothing to reset makes no balance change and no version bump", async () => {
    const p = await newPlayer();
    await setDbTime(utc(DAY));
    const before = await versionOf(p);
    expect((await open(p, { localDate: DAY })).status).toBe(201);
    expect(await versionOf(p)).toBe(before);
  });

  it("the 7th consecutive day with a Pass pays day_streak_grant, member_day_grant and (on a 2nd Trip) trip_grant: +3 and three distinct rows", async () => {
    const p = await newPlayer({ pass: true });
    const yesterday = addDays(DAY, -1);
    await sql.query(
      `INSERT INTO player_counters (player_id, trips_completed, last_played_date, flights_on_last_played_date, day_streak, best_day_streak, updated_at)
       VALUES ($1, 1, $2, 1, 6, 6, now())`,
      [p.principal, yesterday],
    );
    await setDbTime(utc(DAY));
    const hintsBefore = await hintsOf(p);
    const tripId = await playTrip(p, { localDate: DAY });
    const done = await complete(p, tripId);
    expect(done.body.hintGrants).toEqual([{ kind: "trip_grant", hints: 1, ref: tripId }]);
    expect(await hintsOf(p)).toBe(hintsBefore + 3);
    const rows = (await sql.query("SELECT kind, ref, delta FROM hint_ledger WHERE player_id = $1 AND kind <> 'starter' ORDER BY kind", [p.principal])).rows;
    expect(rows).toEqual([
      { kind: "day_streak_grant", ref: DAY, delta: 1 },
      { kind: "member_day_grant", ref: DAY, delta: 1 },
      { kind: "trip_grant", ref: tripId, delta: 1 },
    ]);
    await expectLedgersBalanced(p);
  });
});
