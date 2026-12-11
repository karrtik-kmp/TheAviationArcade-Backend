import { randomUUID } from "node:crypto";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { APP_CONFIG } from "../src/config/config.module.js";
import type { AppConfig } from "../src/config/config.module.js";
import { DatabaseService } from "../src/database/database.module.js";
import type { Tx } from "../src/database/database.module.js";
import { MIN_ROUND_MS } from "../src/rounds/rounds.service.js";
import { RANK_THRESHOLDS } from "../src/rules/ranks.js";
import type { Rank } from "../src/rules/ranks.js";
import { dealMatchingDeck, deckToMatchingBoards, resetMatchingDeckWarnings } from "../src/trips/matching-deck.js";
import { Fixtures, boot } from "./editorial-helpers.js";
import type { Booted } from "./editorial-helpers.js";
import { clearCodeSearchItems, insertCodeSearchItems, loadSampleRecords } from "./code-search-rows.js";
import { fixtureIata } from "./matching-rows.js";
import { emulatorToken } from "./tokens.js";
import { newKey, openBody } from "./trip-helpers.js";

// Server-dealt ATC Match and Call Sign Match, the Trip half (docs/plans/server-dealt-matching.md M2, API 0.54.0, migration 0048). Three apps on
// one database: switch on for both modules, switch off, and code-search+atc-match for the Code Search byte check. Rows are inserted by SQL
// (synthetic FIXTURE text). This file owns the two modules' content rows while it runs.

const MODULES = ["atc-match", "call-sign-match"] as const;
const PREFIX: Record<string, string> = { "atc-match": "ATM-TR", "call-sign-match": "CSM-TRN" };
const FO_PREFIX: Record<string, string> = { "atc-match": "ATM-FO", "call-sign-match": "CSM-FO" };
const POOL = 40;
const records = loadSampleRecords();

let on: Booted;
let off: Booted;
let mixed: Booted;
let sql: pg.Pool;
let fx: Fixtures;

const data = (module: string, k: number, tag = "") => ({
  pairs: Array.from({ length: 5 }, (_, i) =>
    module === "atc-match"
      ? { left: `FIXTURE Airport ${tag}${k}-${i + 1}`, right: fixtureIata(k * 5 + i) }
      : { left: `FIXTURE CS ${tag}${k}-${i + 1}`, right: `FIXTURE Airline ${tag}${k}-${i + 1}` },
  ),
});
async function insertRows(module: string, prefix: string, rank: Rank, count: number, from = 1) {
  for (let k = from; k < from + count; k++) {
    await sql.query(
      `INSERT INTO content_items (module, id, rank, status, source, data, version, created_at, updated_at, updated_by, created_by)
       VALUES ($1, $2, $3, 'approved', 'client_sheet', $4::jsonb, 1, now(), now(), 'test', 'test')`,
      [module, `${prefix}-${String(k).padStart(4, "0")}`, rank, JSON.stringify(data(module, k))],
    );
  }
}
const clearRows = async () => {
  await sql.query("DELETE FROM content_items WHERE module = ANY($1)", [[...MODULES]]);
  resetMatchingDeckWarnings();
};

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  on = await boot({ dealFromItems: [...MODULES] });
  off = await boot({ dealFromItems: [] });
  mixed = await boot({ dealFromItems: ["code-search", "atc-match"] });
  fx = new Fixtures(sql, () => on.server);
  await fx.init();
});
afterAll(async () => {
  await clearRows();
  await clearCodeSearchItems(sql);
  await fx.cleanup();
  await on.app.close();
  await off.app.close();
  await mixed.app.close();
  await sql.end();
});
beforeEach(async () => {
  await clearRows();
  for (const m of MODULES) await insertRows(m, PREFIX[m] as string, "trainee", POOL);
});

type Player = { auth: Record<string, string>; principal: string };
async function newPlayer(rank: Rank = "trainee"): Promise<Player> {
  const uid = `uid-${randomUUID()}`;
  const auth = { Authorization: `Bearer ${emulatorToken(uid)}` };
  expect((await request(on.server).put("/v1/me").set(auth)).status).toBe(201);
  const principal = `firebase:demo-airplane-games:${uid}`;
  await sql.query("UPDATE players SET status_points = $1 WHERE id = $2", [RANK_THRESHOLDS[rank], principal]);
  return { auth, principal };
}
const open = (b: Booted, p: Player, module: string, key = newKey()) =>
  request(b.server).post("/v1/trips").set(p.auth).set("Idempotency-Key", key).send(openBody(module));
const deckRows = async (tripId: string) => (await sql.query("SELECT format, deck FROM trip_decks WHERE trip_id = $1", [tripId])).rows;
const idsOf = (res: request.Response) => (res.body.matchingBoards as { id: string }[]).map((b) => b.id);

describe.each(MODULES)("%s Trip open", (module) => {
  it("switch on: ten distinct boards of one stored round each, mode dealt, stored as matching.v1", async () => {
    const res = await open(on, await newPlayer(), module);
    expect(res.status).toBe(201);
    expect(res.body.trip.mode).toBe("dealt");
    expect(res.body.trip.release).toBeNull();
    const boards = res.body.matchingBoards as any[];
    expect(boards).toHaveLength(10);
    expect(new Set(boards.map((b) => b.id)).size).toBe(10);
    expect(res.body).not.toHaveProperty("codeSearchBoards");
    expect(res.body).not.toHaveProperty("flights");
    boards.forEach((b, i) => {
      expect(Object.keys(b)).toEqual(["id", "seed", "pairs"]); // no durationSeconds, no leftImageUrl
      expect(b.id.startsWith(PREFIX[module] as string)).toBe(true);
      expect(b.pairs).toHaveLength(5); // ASSUMPTION: 5 pairs because the master holds only 5-pair rounds; the 12-02 ruling is unmet
      expect(Object.keys(b.pairs[0])).toEqual(["id", "left", "right"]);
      expect(b.pairs.map((p: any) => ({ left: p.left, right: p.right }))).toEqual(data(module, Number(b.id.slice(-4))).pairs); // one stored round, never assembled
      b.pairs.forEach((p: any) => expect(p.id).toBe(module === "atc-match" ? p.right : p.left)); // D-2
      expect(b.seed).toBeGreaterThanOrEqual(0);
      expect(i === 0 || b.seed !== boards[i - 1].seed).toBe(true);
    });
    const rows = await deckRows(res.body.trip.tripId);
    expect(rows).toHaveLength(1);
    expect(rows[0].format).toBe("matching.v1");
    expect(rows[0].deck.map((e: any) => [e.itemId, e.itemVersion])).toEqual(boards.map((b) => [b.id, 1]));
  });

  it("the same key replays the same bytes; a new key draws a new deck", async () => {
    const p = await newPlayer();
    const key = newKey();
    const first = await open(on, p, module, key);
    const again = await open(on, p, module, key);
    expect(again.status).toBe(200);
    expect(JSON.stringify(again.body.matchingBoards)).toBe(JSON.stringify(first.body.matchingBoards));
    expect(again.body.trip.mode).toBe("dealt");
    const next = await open(on, p, module);
    expect(idsOf(next)).not.toEqual(idsOf(first));
  });

  it("a re-import (text and version changed) between open and replay changes nothing", async () => {
    const p = await newPlayer();
    const key = newKey();
    const first = await open(on, p, module, key);
    await sql.query("UPDATE content_items SET data = $2::jsonb, version = version + 1 WHERE module = $1", [module, JSON.stringify(data(module, 900, "NEW "))]);
    await sql.query("DELETE FROM content_items WHERE module = $1 AND id = $2", [module, idsOf(first)[0]]);
    const again = await open(on, p, module, key);
    expect(JSON.stringify(again.body.matchingBoards)).toBe(JSON.stringify(first.body.matchingBoards));
  });

  it("replay after the switch is turned OFF still returns the stored deck", async () => {
    const p = await newPlayer();
    const key = newKey();
    const first = await open(on, p, module, key);
    const replay = await open(off, p, module, key);
    expect(replay.status).toBe(200);
    expect(replay.body.trip.mode).toBe("dealt");
    expect(JSON.stringify(replay.body.matchingBoards)).toBe(JSON.stringify(first.body.matchingBoards));
  });

  it("switch off: client mode, no matchingBoards, no deck row", async () => {
    const res = await open(off, await newPlayer(), module);
    expect(res.status).toBe(201);
    expect(res.body.trip.mode).toBe("client");
    expect(res.body).not.toHaveProperty("matchingBoards");
    expect(Object.keys(res.body).sort()).toEqual(["hintGrants", "progress", "trip"]);
    expect(await deckRows(res.body.trip.tripId)).toEqual([]);
  });

  it("under ten approved rounds at the player's rank (own rank only): client mode; ten: dealt", async () => {
    await insertRows(module, FO_PREFIX[module] as string, "first-officer", 9);
    const p = await newPlayer("first-officer");
    const short = await open(on, p, module);
    expect(short.status).toBe(201);
    expect(short.body.trip.mode).toBe("client");
    expect(short.body).not.toHaveProperty("matchingBoards");
    expect(await deckRows(short.body.trip.tripId)).toEqual([]);
    await insertRows(module, FO_PREFIX[module] as string, "first-officer", 1, 10);
    const fine = await open(on, p, module);
    expect(idsOf(fine).every((id) => id.startsWith(FO_PREFIX[module] as string))).toBe(true);
  });

  it("an invalid stored row that is drawn opens in client mode; retired rows are never drawn", async () => {
    await sql.query("DELETE FROM content_items WHERE module = $1 AND id > $2", [module, `${PREFIX[module]}-0010`]);
    await sql.query("UPDATE content_items SET data = '{\"pairs\":[]}'::jsonb WHERE id = $1", [`${PREFIX[module]}-0005`]);
    const bad = await open(on, await newPlayer(), module); // exactly ten rows, one invalid: it is always drawn
    expect(bad.body.trip.mode).toBe("client");
    expect(await deckRows(bad.body.trip.tripId)).toEqual([]);
    await sql.query("UPDATE content_items SET status = 'retired' WHERE id = $1", [`${PREFIX[module]}-0005`]);
    expect((await open(on, await newPlayer(), module)).body.trip.mode).toBe("client"); // nine left
  });

  it("a row retired or rank-edited between the draw and the data read gives client mode (G5)", async () => {
    const db = on.app.get(DatabaseService);
    const raced = async (mutate: (id: string) => string) => {
      let n = 0;
      return db.withTransaction(async (tx) => {
        const proxy = new Proxy(tx, {
          get(target: any, prop) {
            if (prop !== "select") return target[prop];
            return (...args: unknown[]) => {
              const builder = target.select(...args);
              if (++n !== 1) return builder;
              return {
                from: (...a: unknown[]) => ({
                  where: (...w: unknown[]) =>
                    builder.from(...a).where(...w).then(async (rows: { id: string }[]) => {
                      await sql.query(mutate((rows[0] as { id: string }).id));
                      return rows;
                    }),
                }),
              };
            };
          },
        }) as Tx;
        return dealMatchingDeck(proxy, module, randomUUID(), "trainee", new Date());
      });
    };
    // The draw covers 10 of 40; mutating EVERY row guarantees a drawn one changes.
    const all = (set: string) => () => `UPDATE content_items SET ${set} WHERE module = '${module}'`;
    expect(await raced(all("status = 'retired'"))).toBe(false);
    await sql.query("UPDATE content_items SET status = 'approved', rank = 'trainee' WHERE module = $1", [module]);
    expect(await raced(all("rank = 'captain'"))).toBe(false);
    await sql.query("UPDATE content_items SET rank = 'trainee' WHERE module = $1", [module]);
    expect(await raced(all("version = version + 1"))).toBe(false);
    await sql.query("UPDATE content_items SET version = 1 WHERE module = $1", [module]);
  });

  it("a Round on the dealt Trip banks with the links in matches; picks and a non-null aircraftKey are 400", async () => {
    const p = await newPlayer();
    const opened = await open(on, p, module);
    const trip = opened.body.trip.tripId as string;
    const links = (opened.body.matchingBoards[0].pairs as { id: string }[]).map((x) => ({ left: x.id, right: x.id }));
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
        .send({ finished: true, errorCount: 0, usedHint: false, timeRemainingFraction: 0.9, aircraftKey: null, answerMs: 1500, attempts: 1, matches: links, ...extra });
    const first = await issue();
    const withPicks = await result(first, { picks: ["A"] });
    expect(withPicks.status).toBe(400);
    expect(JSON.stringify(withPicks.body)).toContain("picks only apply");
    const withKey = await result(first, { aircraftKey: "787" });
    expect(withKey.status).toBe(400);
    const ok = await result(first);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const trips = (await sql.query("SELECT rounds_banked FROM trips WHERE id = $1", [trip])).rows;
    expect(trips[0].rounds_banked).toBe(1);
  });

  it("trip-coverage stays 404 (counts are fixed by the sheet)", async () => {
    const res = await request(on.server).post(`/v1/admin/content/${module}/trip-coverage`).set(fx.admin.auth).send({});
    expect(res.status).toBe(404);
  });
});

describe("matching.v1 storage and the other modules", () => {
  it("the stored jsonb read back from real Postgres maps to the open response (key order rebuilt)", async () => {
    const res = await open(on, await newPlayer(), "atc-match");
    const [row] = await deckRows(res.body.trip.tripId);
    expect(JSON.stringify(deckToMatchingBoards(row.deck))).toBe(JSON.stringify(res.body.matchingBoards));
  });

  it("Military and Code Search open and replay bodies carry no matchingBoards, switch on", async () => {
    for (const module of ["aircraft-identifier-military", "code-search", "identifier"]) {
      const p = await newPlayer();
      const key = newKey();
      for (const res of [await open(on, p, module, key), await open(on, p, module, key)]) {
        expect(res.body, module).not.toHaveProperty("matchingBoards");
        expect(await deckRows(res.body.trip.tripId), module).toEqual([]);
      }
    }
  });

  it.skipIf(!records)("DEAL_FROM_ITEMS=code-search,atc-match leaves Code Search output the same as code-search alone", async () => {
    await clearCodeSearchItems(sql);
    await insertCodeSearchItems(sql, records!);
    const codeSearchOnly = await boot({ dealFromItems: ["code-search"] });
    try {
      for (const b of [mixed, codeSearchOnly]) {
        const p = await newPlayer();
        const key = newKey();
        const res = await open(b, p, "code-search", key);
        expect(Object.keys(res.body).sort()).toEqual(["codeSearchBoards", "hintGrants", "progress", "trip"]);
        expect(res.body.codeSearchBoards).toHaveLength(10);
        expect((await deckRows(res.body.trip.tripId))[0].format).toBe("grid.v1");
        expect(JSON.stringify((await open(b, p, "code-search", key)).body.codeSearchBoards)).toBe(JSON.stringify(res.body.codeSearchBoards));
      }
    } finally {
      await codeSearchOnly.app.close();
      await clearCodeSearchItems(sql);
    }
    expect((await open(mixed, await newPlayer(), "call-sign-match")).body.trip.mode).toBe("client"); // not listed on `mixed`
  });

  it("the app config keeps the two modules in DEAL_FROM_ITEMS only when listed", () => {
    expect(on.app.get<AppConfig>(APP_CONFIG).dealFromItems).toEqual([...MODULES]);
  });
});
