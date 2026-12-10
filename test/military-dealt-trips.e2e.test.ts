import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import pg from "pg";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { APP_CONFIG } from "../src/config/config.module.js";
import type { AppConfig } from "../src/config/config.module.js";
import { BLANK_EVIDENCE } from "../src/content/preparation/military-preparation.js";
import type { PrepEvidence } from "../src/content/preparation/military-preparation.js";
import { releaseBasis } from "../src/content/releases/release-rules.js";
import { XLSX_MIME } from "../src/content/xlsx.js";
import { MIN_ROUND_MS } from "../src/rounds/rounds.service.js";
import { resetActiveReleaseCache } from "../src/trips/active-release.js";
import { Fixtures, boot } from "./editorial-helpers.js";
import type { Booted, PublishedMedia } from "./editorial-helpers.js";
import { clientSheet } from "./fixtures.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { emulatorToken } from "./tokens.js";
import { newKey, openBody } from "./trip-helpers.js";

// Server-dealt Military Trips (docs/plans/server-dealt-trips.md, API 0.46.0, migration 0041). Two apps on one database: delivery on
// (DEAL_FROM_RELEASES + RELEASE_DELIVERY_SINCE) and delivery off (the default). Releases are built through the real admin routes over twelve
// approved items (3 Trainee, 3 First Officer, 2 Captain, 2 Check Airman, 2 Chief Pilot), so a Trainee Trip repeats questions (D5).

const MODULE = "aircraft-identifier-military";
const BASE = `/v1/admin/content/${MODULE}`;
const ITEMS = 12;
const spec: any = parse(readFileSync(new URL("../docs/openapi.yaml", import.meta.url), "utf8"));
const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
ajv.addSchema({ $id: "spec", components: spec.components });
const check = (schema: string, value: unknown) => {
  const validate = ajv.compile({ $ref: `spec#/components/schemas/${schema}` });
  expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
};

let on: Booted;
let off: Booted;
let sql: pg.Pool;
let fx: Fixtures;
const pool: PublishedMedia[] = []; // pool[i] is the photo of mil-a<i+1>
const tainted = new Set<number>();
const cfg = () => on.app.get<AppConfig>(APP_CONFIG);

const admin = () => fx.admin.auth as Record<string, string>;
const id = (n: number) => `mil-a${n}`;
const ids = (n: number) => Array.from({ length: n }, (_, i) => id(i + 1));
const evidence: PrepEvidence = {
  ...BLANK_EVIDENCE,
  photoSource: "media",
  permission: "Client supplied under licence",
  attribution: "A. Pilot",
  referenceUrl: "https://example.com/ref",
  checklist: { identity: true, answers: true, crop: true, clipperCard: true },
};

const post = (path: string, body: unknown) => request(on.server).post(`${BASE}${path}`).set(admin()).send(body as object);
const items = async () => (await request(on.server).get(`${BASE}/items`).set(admin())).body.items as { id: string; version: number }[];
async function upload(selection = ids(ITEMS)) {
  const basis = releaseBasis((await items()).filter((i) => selection.includes(i.id)));
  const res = await post("/releases", { itemIds: selection, basis, previewed: true });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.number as number;
}
const activate = async (version: number, pointerVersion: number) => {
  const res = await post(`/releases/${version}/activate`, { expectedPointerVersion: pointerVersion });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};
const restore = async (pointerVersion: number) => {
  const res = await post("/releases/restore", { expectedPointerVersion: pointerVersion });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};

/** Remove every release row. The three tables refuse UPDATE and DELETE, so the cleanup disables the triggers itself (as military-releases.e2e does). */
async function wipeReleases(): Promise<void> {
  const client = await sql.connect();
  const triggers = [["content_release_activations", "content_release_activations_immutable"], ["content_release_items", "content_release_items_immutable"], ["content_releases", "content_releases_immutable"]] as const;
  try {
    await client.query("BEGIN");
    for (const [table, trigger] of triggers) await client.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
    for (const [table] of triggers) await client.query(`DELETE FROM ${table}`);
    for (const [table, trigger] of triggers) await client.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  resetActiveReleaseCache();
}

type Player = { auth: Record<string, string>; principal: string };
async function newPlayer(): Promise<Player> {
  const uid = `uid-${randomUUID()}`;
  const auth = { Authorization: `Bearer ${emulatorToken(uid)}` };
  expect((await request(on.server).put("/v1/me").set(auth)).status).toBe(201);
  return { auth, principal: `firebase:demo-airplane-games:${uid}` };
}
const open = (b: Booted, p: Player, contentVersion: string, key = newKey(), module = MODULE) =>
  request(b.server).post("/v1/trips").set(p.auth).set("Idempotency-Key", key).send(openBody(module, { contentVersion }));
const manifest = async (b: Booted = on, p?: Player) => {
  const res = await request(b.server).get("/v1/content/manifest").set((p ?? (await newPlayer())).auth);
  expect(res.status).toBe(200);
  return res;
};
const manifestVersionOf = async (b: Booted = on) => {
  const res = await manifest(b);
  return { contentVersion: res.body.modules.find((m: any) => m.id === MODULE).contentVersion as string | null, version: res.body.version as string, etag: res.headers.etag as string };
};
const active = async () => (await manifestVersionOf()).contentVersion as string;
const deckRows = async (tripId: string) => (await sql.query("SELECT format, deck FROM trip_decks WHERE trip_id = $1", [tripId])).rows;
const tripCount = async (p: Player) => Number((await sql.query("SELECT count(*)::int AS n FROM trips WHERE player_id = $1", [p.principal])).rows[0].n);
const stripLinks = (flights: any[]) => flights.map((f) => ({ ...f, photo: { ...f.photo, url: null, expiresAt: null } }));

async function backdate(roundId: string) {
  await sql.query("UPDATE rounds SET issued_at = issued_at - ($1::int * interval '1 millisecond') WHERE id = $2", [MIN_ROUND_MS * 2, roundId]);
}
const issue = async (b: Booted, p: Player, tripId: string) => {
  const res = await request(b.server).post("/v1/rounds").set(p.auth).send({ tripId });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  await backdate(res.body.round.roundId);
  return res.body.round.roundId as string;
};
const result = (b: Booted, p: Player, roundId: string, body: Record<string, unknown> = {}) =>
  request(b.server)
    .post(`/v1/rounds/${roundId}/result`)
    .set(p.auth)
    .send({ finished: true, errorCount: 0, usedHint: false, timeRemainingFraction: 0.9, aircraftKey: null, answerMs: 1500, attempts: 1, ...body });

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  off = await boot();
  on = await boot({ dealFromReleases: [MODULE], releaseDeliverySince: new Date(Date.now() - 3600_000) });
  fx = new Fixtures(sql, () => on.server);
  await fx.init();
  for (let n = 0; n < ITEMS; n++) pool.push(await fx.publishedMedia(`Credit ${n + 1}`));
});

afterAll(async () => {
  await wipeReleases();
  await sql.query("DELETE FROM content_items");
  await fx.cleanup();
  await on.app.close();
  await off.app.close();
  await sql.end();
});

beforeEach(async () => {
  await wipeReleases();
  await frozenDelete(sql, "admin_audit", "target = $1 AND action LIKE 'release_%'", [MODULE]);
  await sql.query("DELETE FROM content_items");
  await sql.query("DELETE FROM content_imports");
  const imported = await request(on.server).post(`${BASE}/imports`).set(admin()).set("Content-Type", XLSX_MIME).send(await clientSheet(ITEMS));
  expect(imported.status, JSON.stringify(imported.body)).toBe(201);
  for (let n = 1; n <= ITEMS; n++) {
    await sql.query("UPDATE content_items SET prep_stage = 'approved', prep_evidence = $3::jsonb, prep_version = version, media_id = $4 WHERE module = $1 AND id = $2", [
      MODULE,
      id(n),
      JSON.stringify(evidence),
      pool[n - 1]!.id.slice(4),
    ]);
  }
  cfg().releaseDeliverySince = new Date(Date.now() - 3600_000);
  await activate(await upload(), 0);
});

afterEach(async () => {
  for (const index of tainted) pool[index] = await fx.publishedMedia(`Credit ${index + 1}`);
  tainted.clear();
});

describe("opening a Trip", () => {
  it("the manifest lists the active release, and the manifest version and ETag move on activate and restore, and not with the switch off", async () => {
    const first = await manifestVersionOf();
    expect(first.contentVersion).toMatch(/^r1-[0-9a-f]{12}$/);
    const offFirst = await manifestVersionOf(off);
    expect(offFirst.contentVersion).toBeNull();

    await activate(await upload(ids(11)), 1);
    const second = await manifestVersionOf();
    expect(second.contentVersion).toMatch(/^r2-[0-9a-f]{12}$/);
    expect(second.version).not.toBe(first.version);
    expect(second.etag).not.toBe(first.etag);

    await restore(2);
    const restored = await manifestVersionOf();
    expect(restored.contentVersion).toBe(first.contentVersion);
    expect(restored.version).toBe(first.version);

    const offLast = await manifestVersionOf(off);
    expect(offLast).toEqual(offFirst); // the delivery-off manifest never moved
  });

  it("201 with ten Flights, mode dealt and the release; stored as choice.v1; the response validates against the contract", async () => {
    const p = await newPlayer();
    const contentVersion = await active();
    const res = await open(on, p, contentVersion);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    check("FlightSegmentEnvelope", res.body);
    expect(res.body.trip).toMatchObject({ module: MODULE, rank: "trainee", mode: "dealt", release: { version: 1, contentVersion }, contentVersion });
    const flights = res.body.flights as any[];
    expect(flights).toHaveLength(10);
    expect(flights.map((f) => f.flightNumber)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    for (const f of flights) {
      check("Flight", f);
      expect(f.options.map((o: any) => o.id)).toEqual(["A", "B", "C", "D"]);
      expect(f.options[f.correctIndex].label).toMatch(/^Aircraft \d+$/);
      expect(f.photo).toMatchObject({ reason: null });
      expect(f.photo.url).toMatch(/^https:\/\//);
      expect(f.cardKey).toMatch(/^mil:/);
    }
    // 3 Trainee items fill ten Flights (D5): questions repeat and the second sighting is flagged.
    expect(new Set(flights.map((f) => f.itemId)).size).toBe(3);
    expect(flights.filter((f) => f.repeat)).toHaveLength(7);

    const rows = await deckRows(res.body.trip.tripId);
    expect(rows).toHaveLength(1);
    expect(rows[0].format).toBe("choice.v1");
    expect(Object.keys(rows[0].deck[0]).sort()).toEqual(["cardKey", "correctIndex", "credit", "itemId", "itemVersion", "mediaId", "mediaVersion", "options", "repeat"]);
    expect(JSON.stringify(rows[0].deck)).not.toContain("https://");
    const stored = (await sql.query("SELECT content_version FROM trips WHERE id = $1", [res.body.trip.tripId])).rows[0];
    expect(stored.content_version).toBe(contentVersion);
  });

  it("a replay is 200 with the same stored deck and fresh links (also with the switch off), and stores no second deck", async () => {
    const p = await newPlayer();
    const cv = await active();
    const key = newKey();
    const first = await open(on, p, cv, key);
    const again = await open(on, p, cv, key);
    expect(again.status).toBe(200);
    check("FlightSegmentEnvelope", again.body);
    expect(stripLinks(again.body.flights)).toEqual(stripLinks(first.body.flights));
    expect(again.body.trip).toMatchObject({ mode: "dealt", release: { version: 1, contentVersion: cv } });
    expect(await deckRows(first.body.trip.tripId)).toHaveLength(1);
    const offReplay = await open(off, p, cv, key);
    expect(offReplay.status).toBe(200);
    expect(stripLinks(offReplay.body.flights)).toEqual(stripLinks(first.body.flights));
  });

  it("a new key is a new deal and the previous Trip is abandoned", async () => {
    const p = await newPlayer();
    const cv = await active();
    const a = await open(on, p, cv);
    const b = await open(on, p, cv);
    expect(b.status).toBe(201);
    expect(b.body.trip.tripId).not.toBe(a.body.trip.tripId);
    expect(b.body.flights).not.toEqual(a.body.flights);
    expect((await sql.query("SELECT status FROM trips WHERE id = $1", [a.body.trip.tripId])).rows[0].status).toBe("abandoned");
  });

  it("409 for 'bundled' and for a stale version, with activeContentVersion; nothing is written and the open Trip stays open", async () => {
    const p = await newPlayer();
    const cv = await active();
    const live = await open(on, p, cv);
    const before = await tripCount(p);
    for (const sent of ["bundled", "r1-000000000000", "r9-0123456789ab"]) {
      const res = await open(on, p, sent);
      expect(res.status, sent).toBe(409);
      expect(res.body.error.code).toBe("content_version_mismatch");
      expect(res.body.activeContentVersion).toBe(cv);
      check("ContentVersionMismatch", res.body);
    }
    expect(await tripCount(p)).toBe(before);
    expect((await sql.query("SELECT status FROM trips WHERE id = $1", [live.body.trip.tripId])).rows[0].status).toBe("open");
    // The documented retry: the active version with a new key.
    expect((await open(on, p, cv)).status).toBe(201);
  });

  it("a reused key with a different contentVersion is 422 idempotency_key_reused (the replay check comes first)", async () => {
    const p = await newPlayer();
    const cv = await active();
    const key = newKey();
    expect((await open(on, p, cv, key)).status).toBe(201);
    const res = await open(on, p, "bundled", key);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("idempotency_key_reused");
  });

  it("other modules are untouched by the version check", async () => {
    const p = await newPlayer();
    const res = await open(on, p, "test-pack-1", newKey(), "atc-match");
    expect(res.status).toBe(201);
    expect(res.body.trip).toMatchObject({ mode: "client", release: null });
    expect(res.body).not.toHaveProperty("flights");
  });

  it("with the switch off the Trip opens in client mode: no flights, no deck, any contentVersion", async () => {
    const p = await newPlayer();
    const res = await open(off, p, "bundled");
    expect(res.status).toBe(201);
    check("FlightSegmentEnvelope", res.body);
    expect(res.body.trip).toMatchObject({ mode: "client", release: null });
    expect(res.body).not.toHaveProperty("flights");
    expect(await deckRows(res.body.trip.tripId)).toEqual([]);
  });

  it("an activation older than RELEASE_DELIVERY_SINCE is ignored: client mode and a null manifest entry", async () => {
    cfg().releaseDeliverySince = new Date(Date.now() + 3600_000);
    expect((await manifestVersionOf()).contentVersion).toBeNull();
    const res = await open(on, await newPlayer(), "bundled");
    expect(res.status).toBe(201);
    expect(res.body.trip.mode).toBe("client");
  });

  it("the newest activation counts, not an earlier one: A before since, B after, then a restore (after since) gives A", async () => {
    const [{ at }] = (await sql.query("SELECT created_at + interval '1 millisecond' AS at FROM content_release_activations ORDER BY sequence DESC LIMIT 1")).rows;
    cfg().releaseDeliverySince = new Date(at);
    // Release 1's activation is before since: nothing is delivered yet.
    expect((await manifestVersionOf()).contentVersion).toBeNull();
    await activate(await upload(ids(11)), 1);
    const b = await active();
    expect(b).toMatch(/^r2-/);
    await restore(2); // the restore row is after since: a deliberate staff act, honoured even though it points at an older release
    const a = await active();
    expect(a).toMatch(/^r1-/);
    const res = await open(on, await newPlayer(), a);
    expect(res.status).toBe(201);
    expect(res.body.trip.release.version).toBe(1);
  });

  it("an active nearest-ranks release (before dealer v2) is not delivered: client mode", async () => {
    const [release] = (await sql.query("SELECT to_jsonb(r) AS j FROM content_releases r")).rows;
    const itemRows = (await sql.query("SELECT to_jsonb(i) AS j FROM content_release_items i")).rows;
    const [activation] = (await sql.query("SELECT to_jsonb(a) - 'id' AS j FROM content_release_activations a")).rows;
    await wipeReleases();
    await sql.query("INSERT INTO content_releases SELECT * FROM jsonb_populate_record(NULL::content_releases, $1::jsonb)", [JSON.stringify({ ...release.j, deal_rule: "nearest-ranks" })]);
    for (const row of itemRows) await sql.query("INSERT INTO content_release_items SELECT * FROM jsonb_populate_record(NULL::content_release_items, $1::jsonb)", [JSON.stringify(row.j)]);
    await sql.query("INSERT INTO content_release_activations (module, sequence, kind, release_version, history, created_at, created_by, note) SELECT module, sequence, kind, release_version, history, created_at, created_by, note FROM jsonb_populate_record(NULL::content_release_activations, $1::jsonb)", [JSON.stringify(activation.j)]);
    expect((await manifestVersionOf()).contentVersion).toBeNull();
    const res = await open(on, await newPlayer(), "bundled");
    expect(res.status).toBe(201);
    expect(res.body.trip.mode).toBe("client");
  });

  it("an empty deal throws, rolls the whole open back (no Trip, no deck) and answers 503", async () => {
    // Break the invariant: every item of the active release is Chief Pilot, so a Trainee has nothing at or below its rank.
    const release = (await sql.query("SELECT to_jsonb(r) AS j FROM content_releases r")).rows[0].j;
    const itemRows = (await sql.query("SELECT to_jsonb(i) AS j FROM content_release_items i")).rows;
    const activation = (await sql.query("SELECT to_jsonb(a) - 'id' AS j FROM content_release_activations a")).rows[0].j;
    await wipeReleases();
    await sql.query("INSERT INTO content_releases SELECT * FROM jsonb_populate_record(NULL::content_releases, $1::jsonb)", [JSON.stringify(release)]);
    for (const row of itemRows) await sql.query("INSERT INTO content_release_items SELECT * FROM jsonb_populate_record(NULL::content_release_items, $1::jsonb)", [JSON.stringify({ ...row.j, rank: "chief-pilot" })]);
    await sql.query("INSERT INTO content_release_activations (module, sequence, kind, release_version, history, created_at, created_by, note) SELECT module, sequence, kind, release_version, history, created_at, created_by, note FROM jsonb_populate_record(NULL::content_release_activations, $1::jsonb)", [JSON.stringify(activation)]);
    const p = await newPlayer();
    const res = await open(on, p, await active());
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("service_unavailable");
    expect(await tripCount(p)).toBe(0);
    expect((await sql.query("SELECT count(*)::int AS n FROM trip_decks d JOIN trips t ON t.id = d.trip_id WHERE t.player_id = $1", [p.principal])).rows[0].n).toBe(0);
  });
});

describe("after the Trip is open", () => {
  it("a later activation, a restore and a newer media version leave the stored deck and its photo versions unchanged", async () => {
    const p = await newPlayer();
    const cv = await active();
    const key = newKey();
    const first = await open(on, p, cv, key);
    await activate(await upload(ids(11)), 1);
    await restore(2);
    const first0 = first.body.flights[0];
    const index = Number(first0.itemId.slice(5)) - 1;
    await fx.republishWithCredit(pool[index]!, "A New Credit"); // media version 2 is now published
    tainted.add(index);
    const again = await open(on, p, cv, key);
    expect(again.status).toBe(200);
    expect(stripLinks(again.body.flights)).toEqual(stripLinks(first.body.flights));
    expect(again.body.flights[0].photo.version).toBe(1);
    expect(again.body.flights[0].photo.sha256).toBe(first0.photo.sha256);
    // The replay of an older key also still answers once a different release is active.
    await activate(await upload(ids(11)), 3);
    expect((await open(on, p, cv, key)).status).toBe(200);
  });

  it("a withdrawn media item still resolves on replay (released versions are pinned), with a freshly minted link", async () => {
    const p = await newPlayer();
    const cv = await active();
    const key = newKey();
    const first = await open(on, p, cv, key);
    const index = Number(first.body.flights[0].itemId.slice(5)) - 1;
    await fx.withdraw(pool[index]!.id, pool[index]!.revision);
    tainted.add(index);
    const again = await open(on, p, cv, key);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.flights[0].photo.url).toMatch(/^https:\/\//);
    expect(again.body.flights[0].photo.sha256).toBe(first.body.flights[0].photo.sha256);
  });

  it("without a CDN the photo url is null with a reason", async () => {
    const noCdn = await boot({ dealFromReleases: [MODULE], releaseDeliverySince: new Date(Date.now() - 3600_000), cdn: undefined });
    try {
      const res = await open(noCdn, await newPlayer(), await active());
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      for (const f of res.body.flights) expect(f.photo).toMatchObject({ url: null, expiresAt: null, reason: "cdn_not_configured" });
      check("FlightSegmentEnvelope", res.body);
    } finally {
      await noCdn.app.close();
    }
  });
});

describe("Rounds of a dealt Trip", () => {
  const dealt = async () => {
    const p = await newPlayer();
    const opened = await open(on, p, await active());
    return { p, tripId: opened.body.trip.tripId as string, flights: opened.body.flights as any[] };
  };

  it("aircraftKey null is accepted, the deck's itemId and Card key are stored, and nothing is written to content_items", async () => {
    const { p, tripId, flights } = await dealt();
    // An item whose Card key is not frozen yet: the client-mode path would freeze it now; the dealt path must not touch the row.
    await sql.query("UPDATE content_items SET card_key = NULL WHERE module = $1 AND id = $2", [MODULE, flights[0].itemId]);
    const before = (await sql.query("SELECT id, card_key, version, data FROM content_items WHERE module = $1 ORDER BY id", [MODULE])).rows;
    const roundId = await issue(on, p, tripId);
    const res = await result(on, p, roundId, { aircraftKey: null });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const stored = (await sql.query("SELECT aircraft_key, card_key FROM rounds WHERE id = $1", [roundId])).rows[0];
    expect(stored).toEqual({ aircraft_key: flights[0].itemId, card_key: flights[0].cardKey });
    expect((await sql.query("SELECT id, card_key, version, data FROM content_items WHERE module = $1 ORDER BY id", [MODULE])).rows).toEqual(before);
    expect(before.find((r: any) => r.id === flights[0].itemId).card_key).toBeNull();
  });

  it("identity follows the stored deck, not the delivery list: with DEAL_FROM_RELEASES emptied the Round still closes server-checked and the replay still answers the deck", async () => {
    const { p, tripId, flights } = await dealt();
    const roundId = await issue(on, p, tripId);
    const config = cfg();
    const saved = config.dealFromReleases;
    config.dealFromReleases = [];
    try {
      const other = ids(ITEMS).find((x) => x !== flights[0].itemId)!;
      const bad = await result(on, p, roundId, { aircraftKey: other });
      expect(bad.status, JSON.stringify(bad.body)).toBe(400); // the stored deck still decides: a different question is refused
      const good = await result(on, p, roundId, { aircraftKey: null });
      expect(good.status, JSON.stringify(good.body)).toBe(200);
      expect((await sql.query("SELECT aircraft_key, card_key FROM rounds WHERE id = $1", [roundId])).rows[0]).toEqual({ aircraft_key: flights[0].itemId, card_key: flights[0].cardKey });
    } finally {
      config.dealFromReleases = saved;
    }
  });

  it("the dealt itemId as aircraftKey is accepted; a different one (even another real question) is 400 and banks nothing", async () => {
    const { p, tripId, flights } = await dealt();
    const roundId = await issue(on, p, tripId);
    const other = ids(ITEMS).find((x) => x !== flights[0].itemId)!;
    const bad = await result(on, p, roundId, { aircraftKey: other });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("invalid_request");
    expect((await sql.query("SELECT status FROM rounds WHERE id = $1", [roundId])).rows[0].status).toBe("open");
    const good = await result(on, p, roundId, { aircraftKey: flights[0].itemId });
    expect(good.status, JSON.stringify(good.body)).toBe(200);
  });

  it("ASSUMPTION: choice Flight errorCount <= 3 and attempts <= 4 (the 400 bounds)", async () => {
    const { p, tripId } = await dealt();
    const roundId = await issue(on, p, tripId);
    expect((await result(on, p, roundId, { errorCount: 4, attempts: 5 })).status).toBe(400);
    expect((await result(on, p, roundId, { errorCount: 3, attempts: 5 })).status).toBe(400);
    expect((await result(on, p, roundId, { errorCount: 3, attempts: 4 })).status).toBe(200);
  });

  it("a client-mode Round is unchanged: the key is required and the Card key is frozen on the item; it equals the dealt Card key for the same item", async () => {
    const { p, tripId, flights } = await dealt();
    const roundId = await issue(on, p, tripId);
    expect((await result(on, p, roundId)).status).toBe(200);
    const dealtCard = flights[0].cardKey as string;
    const itemId = flights[0].itemId as string;
    await sql.query("UPDATE content_items SET card_key = NULL WHERE module = $1 AND id = $2", [MODULE, itemId]); // client mode freezes it from the answer

    const client = await newPlayer();
    const cOpen = await open(off, client, "bundled");
    expect(cOpen.body.trip.mode).toBe("client");
    const cRound = await issue(off, client, cOpen.body.trip.tripId);
    expect((await result(off, client, cRound, { aircraftKey: null })).status).toBe(400); // client mode still demands the question id
    const done = await result(off, client, cRound, { aircraftKey: itemId });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect((await sql.query("SELECT card_key FROM rounds WHERE id = $1", [cRound])).rows[0].card_key).toBe(dealtCard);
    expect((await sql.query("SELECT card_key FROM content_items WHERE module = $1 AND id = $2", [MODULE, itemId])).rows[0].card_key).toBe(dealtCard);
  });

  describe("picks (docs/plans/dealt-picks.md, API 0.49.0)", () => {
    const rightOf = (f: any) => f.options[f.correctIndex].id as string;
    const wrongOf = (f: any) => f.options.map((o: any) => o.id as string).filter((x: string) => x !== rightOf(f));
    const row = async (roundId: string) =>
      (await sql.query("SELECT status, finished, error_count, attempts, sp_awarded, miles_awarded FROM rounds WHERE id = $1", [roundId])).rows[0];
    const v1 = { finished: true, errorCount: 0, attempts: 1 };

    it("a client lying upward gets the derived facts: stored row and award follow the picks, never a 400", async () => {
      const { p, tripId, flights } = await dealt();
      const f = flights[0];
      const roundId = await issue(on, p, tripId);
      const miss = await result(on, p, roundId, { ...v1, picks: wrongOf(f) });
      expect(miss.status, JSON.stringify(miss.body)).toBe(200);
      expect(await row(roundId)).toMatchObject({ status: "completed", finished: false, error_count: 3, attempts: 3, sp_awarded: 0, miles_awarded: 0 });
      expect(miss.body.award).toMatchObject({ completion: "unfinished", statusPoints: 0, miles: 0 });
    });

    it("wrong then right scores errorCount 1, the same award as an honest client and the stored row holds the derived facts", async () => {
      const a = await dealt();
      const b = await dealt();
      const fa = a.flights[0];
      const fb = b.flights[0];
      const lying = await issue(on, a.p, a.tripId);
      const honest = await issue(on, b.p, b.tripId);
      const l = await result(on, a.p, lying, { ...v1, picks: [wrongOf(fa)[0], rightOf(fa)] });
      const h = await result(on, b.p, honest, { finished: true, errorCount: 1, attempts: 2, picks: [wrongOf(fb)[0], rightOf(fb)] });
      expect(l.status, JSON.stringify(l.body)).toBe(200);
      expect(h.status).toBe(200);
      expect(l.body.award).toEqual(h.body.award);
      expect(await row(lying)).toMatchObject({ finished: true, error_count: 1, attempts: 2 });
      // And a clean first tap pays at least as much as the second-try one.
      const c = await dealt();
      const cleanId = await issue(on, c.p, c.tripId);
      const clean = await result(on, c.p, cleanId, { ...v1, picks: [rightOf(c.flights[0])] });
      expect(clean.body.award.statusPoints).toBeGreaterThanOrEqual(l.body.award.statusPoints);
      expect(await row(cleanId)).toMatchObject({ finished: true, error_count: 0, attempts: 1 });
    });

    it("an impossible sequence is 400 and banks nothing; the Round stays open for a valid retry", async () => {
      const { p, tripId, flights } = await dealt();
      const f = flights[0];
      const [w1, w2, w3] = wrongOf(f);
      const roundId = await issue(on, p, tripId);
      for (const picks of [[rightOf(f), w1], [w1, w2, w3, rightOf(f)]]) {
        const res = await result(on, p, roundId, { ...v1, picks });
        expect(res.status, JSON.stringify(picks)).toBe(400);
        expect(res.body.error.code).toBe("invalid_request");
        expect((await row(roundId)).status).toBe("open");
      }
      expect((await result(on, p, roundId, { ...v1, picks: [rightOf(f)] })).status).toBe(200);
    });

    it("a hint spent through the API caps the picks, also when the body says usedHint false", async () => {
      const { p, tripId, flights } = await dealt();
      const f = flights[0];
      const [w1, w2] = wrongOf(f);
      const roundId = await issue(on, p, tripId);
      expect((await request(on.server).post(`/v1/rounds/${roundId}/hint`).set(p.auth)).status).toBe(200);
      expect((await result(on, p, roundId, { ...v1, usedHint: false, picks: [w1, w2, rightOf(f)] })).status).toBe(400);
      expect((await result(on, p, roundId, { ...v1, usedHint: false, picks: [w1, rightOf(f)] })).status).toBe(200);
      expect(await row(roundId)).toMatchObject({ finished: true, error_count: 1, attempts: 2 });
    });

    it("picks on a Round of a client-mode Military Trip and of another module are 400; the same body without picks is 200", async () => {
      const client = await newPlayer();
      const cOpen = await open(off, client, "bundled");
      const cRound = await issue(off, client, cOpen.body.trip.tripId);
      const withPicks = await result(off, client, cRound, { aircraftKey: "mil-a1", picks: ["A"], finished: false, errorCount: 1, attempts: 1 });
      expect(withPicks.status).toBe(400);
      expect(withPicks.body.error.code).toBe("invalid_request");
      expect((await result(off, client, cRound, { aircraftKey: "mil-a1", finished: false, errorCount: 1, attempts: 1 })).status).toBe(200);

      const other = await newPlayer();
      const oOpen = await open(on, other, "test-pack-1", newKey(), "atc-match");
      const oRound = await issue(on, other, oOpen.body.trip.tripId);
      expect((await result(on, other, oRound, { picks: ["A"] })).status).toBe(400);
      expect((await result(on, other, oRound)).status).toBe(200);
    });

    it("a v1-only body banks with DEALT_PICKS_REQUIRED off and is 400 with it on; a body with picks passes either way", async () => {
      const a = await dealt();
      expect((await result(on, a.p, await issue(on, a.p, a.tripId), v1)).status).toBe(200);
      cfg().dealtPicksRequired = true;
      try {
        const b = await dealt();
        const roundId = await issue(on, b.p, b.tripId);
        const res = await result(on, b.p, roundId, v1);
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe("invalid_request");
        expect((await row(roundId)).status).toBe("open");
        expect((await result(on, b.p, roundId, { ...v1, picks: [rightOf(b.flights[0])] })).status).toBe(200);
      } finally {
        cfg().dealtPicksRequired = false;
      }
    });

    it("a replay with different well-formed picks returns the first award and changes nothing", async () => {
      const { p, tripId, flights } = await dealt();
      const f = flights[0];
      const roundId = await issue(on, p, tripId);
      const first = await result(on, p, roundId, { ...v1, picks: [rightOf(f)] });
      expect(first.status).toBe(200);
      const again = await result(on, p, roundId, { ...v1, picks: wrongOf(f) });
      expect(again.status).toBe(200);
      expect(again.body.replayed).toBe(true);
      expect(again.body.award).toEqual(first.body.award);
      expect(await row(roundId)).toMatchObject({ finished: true, error_count: 0, attempts: 1 });
    });
  });

  it("a full Trainee Trip with repeated questions completes and collects one Card per distinct answer", async () => {
    const { p, tripId, flights } = await dealt();
    expect(flights.filter((f) => f.repeat).length).toBeGreaterThan(0);
    for (let n = 0; n < 10; n++) {
      const res = await result(on, p, await issue(on, p, tripId), { aircraftKey: flights[n].itemId });
      expect(res.status, `${n}: ${JSON.stringify(res.body)}`).toBe(200);
    }
    const done = await request(on.server).post(`/v1/trips/${tripId}/complete`).set(p.auth);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const cards = (await sql.query("SELECT card_key FROM player_clipper_cards WHERE player_id = $1 ORDER BY card_key", [p.principal])).rows.map((r) => r.card_key);
    expect(cards).toEqual([...new Set(flights.map((f) => f.cardKey as string))].sort());
    expect(cards).toHaveLength(3);
  });
});
