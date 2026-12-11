import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { MIN_ROUND_MS } from "../src/rounds/rounds.service.js";
import { RANK_THRESHOLDS } from "../src/rules/ranks.js";
import type { Rank } from "../src/rules/ranks.js";
import { resetAirportDeckWarnings } from "../src/trips/airport-deck.js";
import { Fixtures, boot } from "./editorial-helpers.js";
import type { Booted, PublishedMedia } from "./editorial-helpers.js";
import { emulatorToken } from "./tokens.js";
import { newKey, openBody } from "./trip-helpers.js";

// Server-dealt Airport Spotter, the Trip half (docs/plans/server-dealt-airport-spotter.md slice A1). Several apps on one database:
// switch on (no demo account), switch on with a demo account (photos of fx are demo-owned), the same with the dev-demo waiver, switch
// off, and a switch that lists every other module plus airport-spotter. Rows are inserted by SQL (synthetic FIXTURE text); photos go
// through the real upload and publish routes. Dealt bodies validate against openapi.yaml (slice A2).

const spec: any = parse(readFileSync(new URL("../docs/openapi.yaml", import.meta.url), "utf8"));
const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
ajv.addSchema({ $id: "spec", components: spec.components });
const check = (schema: string, value: unknown) => {
  const validate = ajv.compile({ $ref: `spec#/components/schemas/${schema}` });
  expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
};

const MODULE = "airport-spotter";
const ID = (n: number) => `apt-a${n}`;
// n: [airport, owner (fx = the demo-owned photographer, fx2 = another), credit]
const SPEC: [number, string, "fx" | "fx2"][] = [
  [1, "LAX", "fx"],
  [2, "LAX", "fx"],
  [3, "DFW", "fx"],
  [4, "LAX", "fx2"],
  [5, "DFW", "fx2"],
  [6, "ORD", "fx2"],
];
const NULL_CREDIT = 6;
const DEMO_OWNED = [1, 2, 3].map(ID);
const OTHERS = [4, 5, 6].map(ID);

let on: Booted;
let demoOn: Booted;
let waived: Booted;
let off: Booted;
let mixed: Booted;
let sql: pg.Pool;
let fx: Fixtures;
let fx2: Fixtures;
const media = new Map<number, PublishedMedia>();

const dbId = (m: PublishedMedia) => Number(m.id.replace("med-", ""));
const insertItem = (n: number, answer: string, rank: Rank = "trainee") =>
  sql.query(
    `INSERT INTO content_items (module, id, rank, status, source, data, version, media_id, created_at, updated_at, updated_by, created_by)
     VALUES ($1, $2, $3, 'approved', 'client_sheet', $4::jsonb, 1, $5, now(), now(), 'test', 'test')`,
    [MODULE, ID(n), rank, JSON.stringify({ answer, wrong: ["AAA", "BBB", "CCC"], sourceFile: `FIXTURE-${n}.jpg` }), dbId(media.get(n) as PublishedMedia)],
  );
const clearRows = async () => {
  await sql.query("DELETE FROM content_items WHERE module = $1", [MODULE]);
  resetAirportDeckWarnings();
};
const seed = async () => {
  await clearRows();
  for (const [n, airport] of SPEC) await insertItem(n, airport);
};

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  on = await boot({ dealFromItems: [MODULE], demoPrincipal: undefined, devDemoWaiver: undefined });
  fx = new Fixtures(sql, () => on.server);
  fx2 = new Fixtures(sql, () => on.server);
  await fx.init();
  await fx2.init();
  demoOn = await boot({ dealFromItems: [MODULE], demoPrincipal: fx.owner.principal, devDemoWaiver: undefined });
  waived = await boot({ dealFromItems: [MODULE], demoPrincipal: fx.owner.principal, devDemoWaiver: "dev-demo" });
  off = await boot({ dealFromItems: [] });
  mixed = await boot({ dealFromItems: ["code-search", "atc-match", "call-sign-match", MODULE] });
  for (const [n, , who] of SPEC) media.set(n, await (who === "fx" ? fx : fx2).publishedMedia(n === NULL_CREDIT ? null : `Credit ${n}`));
});
afterAll(async () => {
  await clearRows();
  await fx.cleanup();
  await fx2.cleanup();
  for (const b of [on, demoOn, waived, off, mixed]) await b.app.close();
  await sql.end();
});
beforeEach(seed);

type Player = { auth: Record<string, string>; principal: string };
async function newPlayer(rank: Rank = "trainee"): Promise<Player> {
  const uid = `uid-${randomUUID()}`;
  const auth = { Authorization: `Bearer ${emulatorToken(uid)}` };
  expect((await request(on.server).put("/v1/me").set(auth)).status).toBe(201);
  const principal = `firebase:demo-airplane-games:${uid}`;
  await sql.query("UPDATE players SET status_points = $1 WHERE id = $2", [RANK_THRESHOLDS[rank], principal]);
  return { auth, principal };
}
const open = (b: Booted, p: Player, module = MODULE, key = newKey(), over: Record<string, unknown> = {}) =>
  request(b.server).post("/v1/trips").set(p.auth).set("Idempotency-Key", key).send(openBody(module, over));
const deckRows = async (tripId: string) => (await sql.query("SELECT format, deck FROM trip_decks WHERE trip_id = $1", [tripId])).rows;
const idsOf = (res: request.Response) => (res.body.flights as { itemId: string }[]).map((f) => f.itemId);
const stripLinks = (flights: any[]) => flights.map((f) => ({ ...f, photo: { ...f.photo, url: null, expiresAt: null } }));

describe("Airport Spotter Trip open", () => {
  it("switch on: ten dealt Flights, release null, stored as choice.v1 with the pinned versions", async () => {
    const res = await open(on, await newPlayer());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.trip.mode).toBe("dealt");
    expect(res.body.trip.release).toBeNull();
    check("FlightSegmentEnvelope", res.body);
    for (const f of res.body.flights) check("Flight", f);
    expect(res.body).not.toHaveProperty("codeSearchBoards");
    expect(res.body).not.toHaveProperty("matchingBoards");
    const flights = res.body.flights as any[];
    expect(flights).toHaveLength(10);
    flights.forEach((f, i) => {
      expect(Object.keys(f)).toEqual(["flightNumber", "kind", "itemId", "cardKey", "photo", "credit", "options", "correctIndex", "repeat"]);
      expect(f.flightNumber).toBe(i + 1);
      expect(f.kind).toBe("choice");
      expect(f.cardKey).toBeNull();
      expect(f.photo.url).toEqual(expect.any(String));
      expect(f.options.map((o: any) => o.id)).toEqual(["A", "B", "C", "D"]);
      const spec = SPEC.find(([n]) => ID(n) === f.itemId) as (typeof SPEC)[number];
      expect(f.options[f.correctIndex].label).toBe(spec[1]); // bare IATA code
    });
    expect(new Set(idsOf(res)).size).toBe(6); // 6 photographed items, repeats fill to 10
    const rows = await deckRows(res.body.trip.tripId);
    expect(rows).toHaveLength(1);
    expect(rows[0].format).toBe("choice.v1");
    for (const e of rows[0].deck) {
      const n = Number(e.itemId.slice(5));
      expect([e.itemVersion, e.mediaId, e.mediaVersion, e.cardKey]).toEqual([1, dbId(media.get(n) as PublishedMedia), 1, null]);
    }
  });

  it("credit comes from the published version; a photo with no credit is dealt with credit null", async () => {
    const res = await open(on, await newPlayer());
    for (const f of res.body.flights as any[]) {
      const n = Number(f.itemId.slice(5));
      expect(f.credit).toBe(n === NULL_CREDIT ? null : `Credit ${n}`);
    }
    expect(idsOf(res)).toContain(ID(NULL_CREDIT));
  });

  it("the same key replays the same deck with fresh links; a new key deals a new deck; no 409", async () => {
    const p = await newPlayer();
    const key = newKey();
    const first = await open(on, p, MODULE, key);
    const again = await open(on, p, MODULE, key);
    expect(again.status).toBe(200);
    expect(again.body.trip.mode).toBe("dealt");
    expect(again.body.trip.release).toBeNull();
    expect(again.body.flights).toHaveLength(10);
    expect(JSON.stringify(stripLinks(again.body.flights))).toBe(JSON.stringify(stripLinks(first.body.flights)));
    const next = await open(on, p);
    expect(next.status).toBe(201);
    expect(idsOf(next)).not.toEqual(idsOf(first));
  });

  it("replay after the switch is OFF still returns the stored deck; a new open is client mode", async () => {
    const p = await newPlayer();
    const key = newKey();
    const first = await open(on, p, MODULE, key);
    const replay = await open(off, p, MODULE, key);
    expect(replay.status).toBe(200);
    expect(replay.body.trip.mode).toBe("dealt");
    expect(replay.body.trip.release).toBeNull();
    check("FlightSegmentEnvelope", replay.body);
    expect(JSON.stringify(stripLinks(replay.body.flights))).toBe(JSON.stringify(stripLinks(first.body.flights)));
    const fresh = await open(off, p);
    expect(fresh.body.trip.mode).toBe("client");
    expect(Object.keys(fresh.body).sort()).toEqual(["hintGrants", "progress", "trip"]);
    expect(await deckRows(fresh.body.trip.tripId)).toEqual([]);
  });

  it("retire or relink between open and replay changes nothing", async () => {
    const p = await newPlayer();
    const key = newKey();
    const first = await open(on, p, MODULE, key);
    await sql.query("UPDATE content_items SET status = 'retired', version = version + 1, media_id = NULL WHERE module = $1", [MODULE]);
    const again = await open(on, p, MODULE, key);
    expect(again.status).toBe(200);
    expect(JSON.stringify(stripLinks(again.body.flights))).toBe(JSON.stringify(stripLinks(first.body.flights)));
  });

  it("a photo republished or withdrawn after the open still replays the pinned version", async () => {
    const x = await fx2.publishedMedia("Pinned Credit");
    await clearRows();
    await sql.query(
      `INSERT INTO content_items (module, id, rank, status, source, data, version, media_id, created_at, updated_at, updated_by, created_by)
       VALUES ($1, $2, 'trainee', 'approved', 'client_sheet', $3::jsonb, 1, $4, now(), now(), 'test', 'test')`,
      [MODULE, ID(90), JSON.stringify({ answer: "LAX", wrong: ["AAA", "BBB", "CCC"], sourceFile: "FIXTURE-90.jpg" }), dbId(x)],
    );
    const p = await newPlayer();
    const key = newKey();
    const first = await open(on, p, MODULE, key);
    expect(first.body.flights).toHaveLength(10); // one photographed item repeats to 10 (short but non-empty deals anyway)
    expect(new Set(idsOf(first)).size).toBe(1);
    const revision = await fx2.republishWithCredit(x, "Changed Credit");
    const afterRepublish = await open(on, p, MODULE, key);
    expect(JSON.stringify(stripLinks(afterRepublish.body.flights))).toBe(JSON.stringify(stripLinks(first.body.flights)));
    expect(afterRepublish.body.flights[0].credit).toBe("Pinned Credit");
    await fx2.withdraw(x.id, revision);
    const afterWithdraw = await open(on, p, MODULE, key);
    expect(afterWithdraw.status).toBe(200);
    expect(JSON.stringify(stripLinks(afterWithdraw.body.flights))).toBe(JSON.stringify(stripLinks(first.body.flights)));
    // a NEW open no longer deals the withdrawn photo: nothing dealable = client mode
    expect((await open(on, p)).body.trip.mode).toBe("client");
  });
});

describe("pool rules and the fallback boundary (G2, G7)", () => {
  it("an unlinked item is never dealt", async () => {
    await sql.query("UPDATE content_items SET media_id = NULL WHERE id = $1", [ID(1)]);
    for (let i = 0; i < 3; i++) expect(idsOf(await open(on, await newPlayer()))).not.toContain(ID(1));
  });

  it("nothing dealable at the rank or lower: client mode, no deck row, no error", async () => {
    await sql.query("UPDATE content_items SET rank = 'captain'");
    const res = await open(on, await newPlayer("trainee"));
    expect(res.status).toBe(201);
    expect(res.body.trip.mode).toBe("client");
    expect(res.body).not.toHaveProperty("flights");
    expect(await deckRows(res.body.trip.tripId)).toEqual([]);
    await sql.query("UPDATE content_items SET media_id = NULL");
    expect((await open(on, await newPlayer("captain"))).body.trip.mode).toBe("client");
    await sql.query("UPDATE content_items SET status = 'retired'");
    expect((await open(on, await newPlayer("captain"))).body.trip.mode).toBe("client");
  });

  it("short but non-empty: dealt with repeats; a higher-rank player deals the lower ranks too", async () => {
    await sql.query("UPDATE content_items SET media_id = NULL WHERE id <> ALL($1)", [[ID(1), ID(2), ID(3)]]);
    const res = await open(on, await newPlayer());
    expect(res.body.trip.mode).toBe("dealt");
    expect(res.body.flights).toHaveLength(10);
    expect(new Set(idsOf(res))).toEqual(new Set(DEMO_OWNED));
    expect(res.body.flights.some((f: any) => f.repeat)).toBe(true);
    await sql.query("UPDATE content_items SET rank = 'first-officer' WHERE id = $1", [ID(1)]);
    const captain = await open(on, await newPlayer("captain"));
    expect(new Set(idsOf(captain))).toEqual(new Set(DEMO_OWNED));
    const trainee = await open(on, await newPlayer("trainee")); // never a higher rank
    expect(idsOf(trainee)).not.toContain(ID(1));
  });

  it("ASSUMPTION: demo-owned photos are left out without the waiver and dealt with it", async () => {
    const without = await open(demoOn, await newPlayer());
    expect(without.body.trip.mode).toBe("dealt");
    expect(new Set(idsOf(without))).toEqual(new Set(OTHERS));
    const withWaiver = await open(waived, await newPlayer());
    expect(new Set(idsOf(withWaiver))).toEqual(new Set([...DEMO_OWNED, ...OTHERS]));
    // all photos demo-owned and no waiver: nothing dealable
    await sql.query("UPDATE content_items SET media_id = NULL WHERE id = ANY($1)", [OTHERS]);
    expect((await open(demoOn, await newPlayer())).body.trip.mode).toBe("client");
    expect((await open(waived, await newPlayer())).body.trip.mode).toBe("dealt");
  });

  it("two items on the same photo bytes: one photograph is not dealt twice as new questions", async () => {
    await sql.query("UPDATE content_items SET media_id = $1 WHERE id = ANY($2)", [dbId(media.get(4) as PublishedMedia), [ID(4), ID(5), ID(6)]]);
    await sql.query("UPDATE content_items SET media_id = NULL WHERE id = ANY($1)", [DEMO_OWNED]);
    const res = await open(on, await newPlayer());
    expect(res.body.flights.filter((f: any) => !f.repeat)).toHaveLength(1);
  });
});

describe("Rounds and the other modules", () => {
  it("a Round on the dealt Trip banks on v1 facts; picks and a non-null aircraftKey are 400", async () => {
    const p = await newPlayer();
    const opened = await open(on, p);
    const trip = opened.body.trip.tripId as string;
    const issue = async () => {
      const res = await request(on.server).post("/v1/rounds").set(p.auth).send({ tripId: trip });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      await sql.query("UPDATE rounds SET issued_at = issued_at - ($1::int * interval '1 millisecond') WHERE id = $2", [MIN_ROUND_MS * 2, res.body.round.roundId]);
      return res.body.round.roundId as string;
    };
    const result = (id: string, extra: Record<string, unknown> = {}) =>
      request(on.server)
        .post(`/v1/rounds/${id}/result`)
        .set(p.auth)
        .send({ finished: true, errorCount: 0, usedHint: false, timeRemainingFraction: 0.9, aircraftKey: null, answerMs: 1500, attempts: 1, ...extra });
    const first = await issue();
    expect((await result(first, { picks: ["A"] })).status).toBe(400);
    expect((await result(first, { aircraftKey: "787" })).status).toBe(400);
    const ok = await result(first);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await sql.query("SELECT rounds_banked FROM trips WHERE id = $1", [trip])).rows[0].rounds_banked).toBe(1);
  });

  it("with airport-spotter in the list, the other modules open exactly as with the switch off", async () => {
    for (const module of ["aircraft-identifier-military", "code-search", "identifier", "atc-match", "call-sign-match", "tail-identifier"]) {
      const p = await newPlayer();
      const key = newKey();
      for (const b of [mixed, on]) {
        for (const res of [await open(b, p, module, key), await open(b, p, module, key)]) {
          if (res.status === 400) continue; // a module id the open route does not know
          expect(res.body, module).not.toHaveProperty("flights");
          expect(res.body.trip.release, module).toBeNull();
          if (["aircraft-identifier-military", "identifier"].includes(module)) expect(await deckRows(res.body.trip.tripId), module).toEqual([]);
        }
      }
    }
    const res = await open(mixed, await newPlayer(), "aircraft-identifier-military");
    expect(Object.keys(res.body).sort()).toEqual(["hintGrants", "progress", "trip"]);
    expect(res.body.trip.mode).toBe("client");
  });

  it("an Airport Trip's own contentVersion is never read as a release on replay", async () => {
    const p = await newPlayer();
    const key = newKey();
    await open(on, p, MODULE, key, { contentVersion: "r7-abcdef123456" });
    const again = await open(on, p, MODULE, key, { contentVersion: "r7-abcdef123456" });
    expect(again.status).toBe(200);
    expect(again.body.trip.release).toBeNull();
  });
});
