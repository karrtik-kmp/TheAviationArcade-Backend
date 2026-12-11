import { randomUUID } from "node:crypto";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MIN_ROUND_MS } from "../src/rounds/rounds.service.js";
import { RANK_THRESHOLDS } from "../src/rules/ranks.js";
import { Fixtures, boot } from "./editorial-helpers.js";
import type { Booted } from "./editorial-helpers.js";
import { fixtureIata } from "./matching-rows.js";
import { emulatorToken } from "./tokens.js";
import { newKey, openBody } from "./trip-helpers.js";

// The `matches` fact of a dealt ATC Match / Call Sign Match Flight (docs/plans/matches-fact.md, API 0.55.0). Two apps on one database: dealing
// on and off. This file owns the two modules' content rows while it runs.

const MODULES = ["atc-match", "call-sign-match"] as const;
const PREFIX: Record<string, string> = { "atc-match": "ATM-TR", "call-sign-match": "CSM-TRN" };

let on: Booted;
let off: Booted;
let sql: pg.Pool;
let fx: Fixtures;

const data = (module: string, k: number) => ({
  pairs: Array.from({ length: 5 }, (_, i) =>
    module === "atc-match"
      ? { left: `FIXTURE Airport ${k}-${i + 1}`, right: fixtureIata(k * 5 + i) }
      : { left: `FIXTURE CS ${k}-${i + 1}`, right: `FIXTURE Airline ${k}-${i + 1}` },
  ),
});
const clearRows = () => sql.query("DELETE FROM content_items WHERE module = ANY($1)", [[...MODULES]]);

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  on = await boot({ dealFromItems: [...MODULES] });
  off = await boot({ dealFromItems: [] });
  fx = new Fixtures(sql, () => on.server);
  await fx.init();
});
afterAll(async () => {
  await clearRows();
  await fx.cleanup();
  await on.app.close();
  await off.app.close();
  await sql.end();
});
beforeEach(async () => {
  await clearRows();
  for (const m of MODULES) {
    for (let k = 1; k <= 12; k++) {
      await sql.query(
        `INSERT INTO content_items (module, id, rank, status, source, data, version, created_at, updated_at, updated_by, created_by)
         VALUES ($1, $2, 'trainee', 'approved', 'client_sheet', $3::jsonb, 1, now(), now(), 'test', 'test')`,
        [m, `${PREFIX[m]}-${String(k).padStart(4, "0")}`, JSON.stringify(data(m, k))],
      );
    }
  }
});

type Player = { auth: Record<string, string>; principal: string };
async function newPlayer(): Promise<Player> {
  const uid = `uid-${randomUUID()}`;
  const auth = { Authorization: `Bearer ${emulatorToken(uid)}` };
  expect((await request(on.server).put("/v1/me").set(auth)).status).toBe(201);
  const principal = `firebase:demo-airplane-games:${uid}`;
  await sql.query("UPDATE players SET status_points = $1 WHERE id = $2", [RANK_THRESHOLDS.trainee, principal]);
  return { auth, principal };
}

type Link = { left: string; right: string; hint?: true };
const v1 = { finished: true, errorCount: 0, usedHint: false, timeRemainingFraction: 0.9, aircraftKey: null, answerMs: 1500, attempts: 1 };

/** A dealt (or client-mode) Trip with the player and the ids of its first board. */
async function setup(b: Booted, module: string) {
  const p = await newPlayer();
  const opened = await request(b.server).post("/v1/trips").set(p.auth).set("Idempotency-Key", newKey()).send(openBody(module));
  expect(opened.status).toBe(201);
  const ids = ((opened.body.matchingBoards?.[0]?.pairs ?? []) as { id: string }[]).map((x) => x.id);
  const issue = async () => {
    const res = await request(b.server).post("/v1/rounds").set(p.auth).send({ tripId: opened.body.trip.tripId });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    await sql.query("UPDATE rounds SET issued_at = issued_at - ($1::int * interval '1 millisecond') WHERE id = $2", [MIN_ROUND_MS * 2, res.body.round.roundId]);
    return res.body.round.roundId as string;
  };
  const result = (roundId: string, extra: Record<string, unknown>) =>
    request(b.server).post(`/v1/rounds/${roundId}/result`).set(p.auth).send({ ...v1, ...extra });
  const hint = (roundId: string) => request(b.server).post(`/v1/rounds/${roundId}/hint`).set(p.auth);
  const row = async (roundId: string) => (await sql.query("SELECT * FROM rounds WHERE id = $1", [roundId])).rows[0];
  return { p, ids, issue, result, hint, row, tripId: opened.body.trip.tripId as string };
}
const good = (ids: string[]): Link[] => ids.map((id) => ({ left: id, right: id }));

describe.each(MODULES)("%s dealt Round result with matches", (module) => {
  it("a perfect board banks Perfect from the derived facts", async () => {
    const t = await setup(on, module);
    expect(t.ids).toHaveLength(5);
    const first = await t.issue();
    const ok = await t.result(first, { matches: good(t.ids) });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.award.statusPoints).toBeGreaterThan(0);
    expect(await t.row(first)).toMatchObject({ status: "completed", finished: true, error_count: 0, attempts: 1 });
  });

  it("claiming Perfect with a wrong link is refused and the Round stays open; the corrected resend banks", async () => {
    const t = await setup(on, module);
    const id = await t.issue();
    const [a, b] = t.ids as [string, string];
    const links = [{ left: a, right: b }, ...good(t.ids)];
    const refused = await t.result(id, { matches: links }); // claims errorCount 0
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain("errorCount");
    expect((await t.row(id)).status).toBe("open");
    const fixed = await t.result(id, { matches: links, errorCount: 1, attempts: 2 });
    expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
    expect(await t.row(id)).toMatchObject({ finished: true, error_count: 1, attempts: 2 });
  });

  it("each of the four disagreeing fields is refused, naming the field, and nothing banks", async () => {
    const t = await setup(on, module);
    const id = await t.issue();
    const m = good(t.ids);
    const cases: [string, Record<string, unknown>][] = [
      ["finished", { finished: false }],
      ["errorCount", { errorCount: 1 }],
      ["attempts", { attempts: 2 }],
      ["usedHint", { usedHint: true }],
    ];
    for (const [field, extra] of cases) {
      const res = await t.result(id, { matches: m, ...extra });
      expect(res.status, field).toBe(400);
      expect(JSON.stringify(res.body), field).toContain(field);
    }
    expect((await t.row(id)).status).toBe("open");
  });

  it("matches missing on a dealt matching Round is refused; an empty list is accepted as an unfinished board", async () => {
    const t = await setup(on, module);
    const id = await t.issue();
    const missing = await t.result(id, {});
    expect(missing.status).toBe(400);
    expect(JSON.stringify(missing.body)).toContain("matches are required");
    const empty = await t.result(id, { matches: [], finished: false, attempts: 0 });
    expect(empty.status, JSON.stringify(empty.body)).toBe(200);
    expect(await t.row(id)).toMatchObject({ finished: false, error_count: 0, attempts: 0 });
  });

  it("an unfinished board with errors banks honestly (attempts = errors)", async () => {
    const t = await setup(on, module);
    const id = await t.issue();
    const [a, b, c] = t.ids as [string, string, string];
    const res = await t.result(id, { matches: [{ left: a, right: a }, { left: b, right: c }], finished: false, errorCount: 1, attempts: 1 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await t.row(id)).toMatchObject({ finished: false, error_count: 1, attempts: 1 });
  });

  it("refusals: an unknown pair id, a link after completion, a locked pair, picks alongside", async () => {
    const t = await setup(on, module);
    const id = await t.issue();
    const [a, b] = t.ids as [string, string];
    const cases: [Link[], string][] = [
      [[{ left: "NOPE", right: "NOPE" }], "does not have"],
      [[...good(t.ids), { left: a, right: b }], "after the board was completed"],
      [[{ left: a, right: a }, { left: a, right: b }], "already matched"],
    ];
    for (const [matches, reason] of cases) {
      const res = await t.result(id, { matches });
      expect(res.status, reason).toBe(400);
      expect(JSON.stringify(res.body), reason).toContain(reason);
    }
    const withPicks = await t.result(id, { matches: good(t.ids), picks: ["A"] });
    expect(withPicks.status).toBe(400);
    expect((await t.row(id)).status).toBe("open");
  });

  it("hint: needs a spent hint, once, on an unmatched pair; the spent hint is paid and usedHint must say so", async () => {
    const t = await setup(on, module);
    const id = await t.issue();
    const [a, ...rest] = t.ids as [string, ...string[]];
    const withHint: Link[] = [{ left: a, right: a, hint: true }, ...good(rest)];
    const unspent = await t.result(id, { matches: withHint, usedHint: true });
    expect(unspent.status).toBe(400);
    expect(JSON.stringify(unspent.body)).toContain("no hint was spent");
    expect((await t.hint(id)).status).toBe(200);
    expect((await t.result(id, { matches: withHint, usedHint: false })).status).toBe(400); // usedHint disagrees
    expect((await t.result(id, { matches: [{ left: a, right: a }, { left: a, right: a, hint: true }, ...good(rest)], usedHint: true })).status).toBe(400); // matched pair
    expect((await t.result(id, { matches: [{ left: a, right: a, hint: true }, { left: rest[0] as string, right: rest[0] as string, hint: true }], usedHint: true, finished: false, attempts: 0 })).status).toBe(400); // two hints
    const ok = await t.result(id, { matches: withHint, usedHint: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await t.row(id)).toMatchObject({ finished: true, used_hint: true, hint_used: true });
  });

  it("a hint spent but never revealed (or its response lost): usedHint false or true both bank, as hinted (no Perfect)", async () => {
    for (const usedHint of [false, true]) {
      const t = await setup(on, module);
      const id = await t.issue();
      expect((await t.hint(id)).status).toBe(200);
      const res = await t.result(id, { matches: good(t.ids), usedHint });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await t.row(id)).toMatchObject({ finished: true, used_hint: true, hint_used: true });
    }
  });

  it("usedHint true with no hint element and no spent hint is refused", async () => {
    const t = await setup(on, module);
    const id = await t.issue();
    const res = await t.result(id, { matches: good(t.ids), usedHint: true });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("usedHint");
  });

  it("a completed Round replays whatever the second body holds; a concurrent double submit banks once", async () => {
    const t = await setup(on, module);
    const id = await t.issue();
    const [x, y] = await Promise.all([t.result(id, { matches: good(t.ids) }), t.result(id, { matches: good(t.ids) })]);
    expect([x.status, y.status]).toEqual([200, 200]);
    expect([x.body.replayed, y.body.replayed].sort()).toEqual([false, true]);
    const replay = await t.result(id, { finished: false, errorCount: 9, attempts: 9 }); // no matches at all: ignored
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    const ledger = await sql.query("SELECT count(*)::int AS n FROM miles_ledger WHERE ref = $1 AND kind = 'round_award'", [id]);
    expect(ledger.rows[0].n).toBe(1);
  });

  it("body limits: 300 links of 80 characters pass the parser; 301 is 400 invalid_request", async () => {
    const t = await setup(on, module);
    const id = await t.issue();
    const long = "x".repeat(80);
    const three = (n: number) => Array.from({ length: n }, () => ({ left: long, right: long }));
    const big = await t.result(id, { matches: three(300) });
    expect(big.status).toBe(400);
    expect(JSON.stringify(big.body)).toContain("does not have"); // read in full, refused by the derivation, not by the parser (413)
    const over = await t.result(id, { matches: three(301) });
    expect(over.status).toBe(400);
    expect(JSON.stringify(over.body)).not.toContain("does not have");
    const hintFalse = await t.result(id, { matches: [{ left: "a", right: "a", hint: false }] });
    expect(hintFalse.status).toBe(400);
  });
});

describe("matches elsewhere", () => {
  it("client mode (dealing off): v1 facts bank as before and matches is refused", async () => {
    const t = await setup(off, "atc-match");
    const id = await t.issue();
    const withMatches = await t.result(id, { matches: [] });
    expect(withMatches.status).toBe(400);
    expect(JSON.stringify(withMatches.body)).toContain("matches only apply");
    expect((await t.result(id, {})).status).toBe(200);
  });

  it("an open dealt Trip stays checked after the dealing switch is off", async () => {
    const t = await setup(on, "atc-match");
    const id = await t.issue();
    // Same database, same Trip, the app with dealing off: the stored deck still demands matches.
    const res = await request(off.server).post(`/v1/rounds/${id}/result`).set(t.p.auth).send(v1);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("matches are required");
  });

  it("Military with matches is refused", async () => {
    const t = await setup(on, "aircraft-identifier-military");
    const id = await t.issue();
    const res = await t.result(id, { matches: [] });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("matches only apply");
  });
});
