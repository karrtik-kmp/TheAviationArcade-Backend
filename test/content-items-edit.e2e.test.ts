import { randomUUID } from "node:crypto";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { XLSX_MIME, readFirstSheet } from "../src/content/xlsx.js";
import { MIN_ROUND_MS } from "../src/rounds/rounds.service.js";
import { rankDisplayName } from "../src/rules/catalog.js";
import { militaryCardKey } from "../src/rules/clipper-cards.js";
import { BLOB_STORE } from "../src/storage/blob-store.js";
import type { MemoryBlobStore } from "../src/storage/memory-blob-store.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { clientSheet } from "./fixtures.js";
import { factsFor, newKey, openBody } from "./trip-helpers.js";
import { seedAdmins } from "./roles-helpers.js";
import { emulatorToken } from "./tokens.js";

// A1: staff edit-in-place of content items (PATCH .../items/:id, POST .../retire, POST .../restore).

const MODULE = "aircraft-identifier-military";
const STAFF_PRINCIPAL = "firebase:demo-airplane-games:staff";
const BASE = `/v1/admin/content/${MODULE}`;
const staff = { Authorization: `Bearer ${emulatorToken("staff")}` };
const nonStaff = { Authorization: `Bearer ${emulatorToken("player-1")}` };

let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let sql: pg.Pool;
// The sheet beforeEach imported. xlsx bytes embed a zip timestamp, so a sheet rebuilt later can differ (new sha256) when a
// second boundary falls in between; tests that re-upload "the same sheet" must reuse these exact bytes.
let sheet: Buffer;

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  // Admin access comes from account_roles only (Backend ADR-0002).
  await seedAdmins(sql, "staff");
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();
});

afterAll(async () => {
  await app.close();
  await sql.end();
});

beforeEach(async () => {
  await sql.query("DELETE FROM content_items");
  await sql.query("DELETE FROM content_imports");
  await frozenDelete(sql, "admin_audit");
  app.get<MemoryBlobStore>(BLOB_STORE).clear();
  sheet = await clientSheet(6);
  const res = await request(server).post(`${BASE}/imports`).set(staff).set("Content-Type", XLSX_MIME).send(sheet);
  expect(res.status).toBe(201);
});

const ITEM = (id: string) => `${BASE}/items/${id}`;
const patch = (id: string, body: unknown, headers: Record<string, string> = staff) => request(server).patch(ITEM(id)).set(headers).send(body as object);
const retire = (id: string, body: unknown = { version: 1 }, headers: Record<string, string> = staff) =>
  request(server).post(`${ITEM(id)}/retire`).set(headers).send(body as object);
const restore = (id: string, body: unknown = { version: 1 }, headers: Record<string, string> = staff) =>
  request(server).post(`${ITEM(id)}/restore`).set(headers).send(body as object);

async function row(id: string) {
  return (await sql.query("SELECT * FROM content_items WHERE module = $1 AND id = $2", [MODULE, id])).rows[0];
}
async function audits(action?: string) {
  return (await sql.query("SELECT * FROM admin_audit WHERE ($1::text IS NULL OR action = $1) AND action <> 'content_import' ORDER BY id", [action ?? null])).rows;
}
const dataOf = (id: string) => row(id).then((r) => r.data as { answer: string; wrong: string[]; sourceFile: string; photographer: string });
const with_ = async (id: string, change: Record<string, unknown>) => ({ ...(await dataOf(id)), ...change });
/** A staff answer edit made before 0.40.0 (PATCH refuses one now): written straight to the row as the old route did. */
async function legacyAnswerEdit(id: string, answer: string) {
  await sql.query(
    "UPDATE content_items SET data = jsonb_set(data, '{answer}', to_jsonb($3::text)), version = version + 1, source = 'admin', updated_at = now() WHERE module = $1 AND id = $2",
    [MODULE, id, answer],
  );
}

describe("edit routes: gate and lookups", () => {
  it("401 without a token and 403 for a non-staff caller, on all three routes", async () => {
    const routes = [
      () => request(server).patch(ITEM("mil-a1")).send({ version: 1 }),
      () => request(server).post(`${ITEM("mil-a1")}/retire`).send({ version: 1 }),
      () => request(server).post(`${ITEM("mil-a1")}/restore`).send({ version: 1 }),
    ];
    for (const call of routes) {
      const res = await call();
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe("unauthorized");
    }
    for (const res of [await patch("mil-a1", { version: 1 }, nonStaff), await retire("mil-a1", { version: 1 }, nonStaff), await restore("mil-a1", { version: 1 }, nonStaff)]) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("forbidden");
    }
    expect((await row("mil-a1")).version).toBe(1);
  });

  it("an unknown module mapping or unknown item id is 404 not_found, on every route", async () => {
    const other = "/v1/admin/content/atc-match/items/mil-a1";
    for (const res of [
      await request(server).patch(other).set(staff).send({ version: 1 }),
      await request(server).post(`${other}/retire`).set(staff).send({ version: 1 }),
      await request(server).post(`${other}/restore`).set(staff).send({ version: 1 }),
      await patch("mil-a99", { version: 1 }),
      await retire("mil-a99"),
      await restore("mil-a99"),
      await patch("x".repeat(200), { version: 1 }),
    ]) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("not_found");
    }
    expect(await audits()).toHaveLength(0);
  });

  it("the body is strict: an extra field, a missing or non-integer version, a bad rank or non-object data is 400", async () => {
    const bad: unknown[] = [
      {}, { version: 0 }, { version: 1.5 }, { version: "1" }, { version: 1, extra: true }, { version: 1, rank: "admiral" },
      { version: 1, data: "x" }, { version: 1, data: [] }, { version: 1, data: null }, { version: 1, status: "retired" }, { version: 1, id: "mil-a2" },
    ];
    for (const body of bad) {
      const res = await patch("mil-a1", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe("invalid_request");
    }
    for (const body of [{}, { version: 1, extra: 1 }, { version: -1 }]) {
      expect((await retire("mil-a1", body)).status).toBe(400);
      expect((await restore("mil-a1", body)).status).toBe(400);
    }
    expect((await row("mil-a1")).version).toBe(1);
  });
});

describe("PATCH an item", () => {
  it("applies a rank edit: version + 1, source admin, updated_by, a field diff in the response and one audit row", async () => {
    const before = await row("mil-a2");
    const res = await patch("mil-a2", { version: 1, rank: "captain", data: await dataOf("mil-a2") });
    expect(res.status).toBe(200);
    expect(res.body.changed).toBe(true);
    expect(res.body.item).toMatchObject({ id: "mil-a2", rank: "captain", status: "approved", source: "admin", version: 2 });
    expect(res.body.diff).toEqual([{ field: "rank", from: before.rank, to: "captain" }]);
    const stored = await row("mil-a2");
    expect(stored).toMatchObject({ version: 2, source: "admin", updated_by: STAFF_PRINCIPAL, rank: "captain" });
    expect(stored.updated_at.getTime()).toBeGreaterThanOrEqual(before.updated_at.getTime());
    const log = await audits();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actor: STAFF_PRINCIPAL, action: "content_edit", target: MODULE });
    expect(log[0].detail).toEqual({ id: "mil-a2", fromVersion: 1, version: 2, diff: res.body.diff });
    expect((await row("mil-a3")).version).toBe(1); // nothing else moved
  });

  it("rank alone works", async () => {
    const rankOnly = await patch("mil-a1", { version: 1, rank: "chief-pilot" });
    expect(rankOnly.body.diff).toEqual([{ field: "rank", from: "trainee", to: "chief-pilot" }]);
    expect(rankOnly.body.item).toMatchObject({ version: 2, rank: "chief-pilot" });
  });

  it("any change to the client payload is 422 client_answer_not_editable: the row, its version and the audit stay as they were (B4 / OI-10)", async () => {
    const before = await row("mil-a1");
    const changes: Record<string, unknown>[] = [
      { answer: "Staff Wording" },
      { wrong: ["Other 1", "Other 2", "Other 3"] },
      { sourceFile: "MA_free.jpg" },
      { sourceFile: "   " },
      { photographer: "New Person" },
    ];
    for (const change of changes) {
      for (const body of [{ version: 1, data: await with_("mil-a1", change) }, { version: 1, rank: "captain", data: await with_("mil-a1", change) }]) {
        const res = await patch("mil-a1", body);
        expect(res.status, JSON.stringify(body)).toBe(422);
        expect(res.body.error.code).toBe("client_answer_not_editable");
      }
    }
    expect(await row("mil-a1")).toEqual(before);
    expect(await audits()).toHaveLength(0);
  });

  it("a stale version is 409 version_conflict and nothing changes", async () => {
    expect((await patch("mil-a1", { version: 1, rank: "captain" })).status).toBe(200);
    const stale = await patch("mil-a1", { version: 1, rank: "trainee" });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("version_conflict");
    const ahead = await patch("mil-a1", { version: 9, rank: "trainee" });
    expect(ahead.status).toBe(409);
    expect(await row("mil-a1")).toMatchObject({ version: 2, rank: "captain" });
    expect(await audits()).toHaveLength(1);
  });

  it("an unchanged edit is 200 changed:false with no bump and no audit row", async () => {
    for (const body of [{ version: 1 }, { version: 1, rank: "trainee" }, { version: 1, data: await dataOf("mil-a1"), rank: "trainee" }]) {
      const res = await patch("mil-a1", body);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ changed: false, diff: [], item: { id: "mil-a1", version: 1 } });
    }
    // Spacing the sheet would trim away is also no change.
    const padded = await with_("mil-a1", { answer: "  Aircraft 1  " });
    expect((await patch("mil-a1", { version: 1, data: padded })).body.changed).toBe(false);
    expect((await row("mil-a1")).version).toBe(1);
    expect(await audits()).toHaveLength(0);
  });

  it("an invalid payload is 422 import_invalid and nothing changes (the sheet's own rules)", async () => {
    const good = await dataOf("mil-a1");
    const cases: Record<string, unknown>[] = [
      { ...good, answer: "   " },
      { ...good, wrong: ["", "b", "c"] },
      { ...good, wrong: ["a", "b"] },
      { ...good, wrong: [good.answer.toUpperCase(), "b", "c"] },
      { ...good, extra: 1 },
      { ...good, answer: 5 },
    ];
    for (const data of cases) {
      const res = await patch("mil-a1", { version: 1, data });
      expect(res.status, JSON.stringify(data)).toBe(422);
      expect(res.body.error.code).toBe("import_invalid");
    }
    expect(await row("mil-a1")).toMatchObject({ version: 1 });
    expect(await audits()).toHaveLength(0);
  });

  it("an item stored in an older shape (one the validator now refuses) can still change rank when the data is sent back verbatim", async () => {
    await sql.query("UPDATE content_items SET data = jsonb_set(data, '{wrong}', data->'wrong' || '\"Fourth\"'::jsonb) WHERE module = $1 AND id = 'mil-a1'", [MODULE]);
    const old = await dataOf("mil-a1");
    expect(old.wrong).toHaveLength(4);
    const res = await patch("mil-a1", { version: 1, rank: "captain", data: old });
    expect(res.status).toBe(200);
    expect(res.body.item).toMatchObject({ id: "mil-a1", rank: "captain", version: 2 });
    // A changed payload is still checked.
    const bad = await patch("mil-a1", { version: 2, data: { ...old, wrong: ["a", "b"] } });
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe("import_invalid");
  });

  it("editing a retired item keeps it retired", async () => {
    expect((await retire("mil-a3")).status).toBe(200);
    const res = await patch("mil-a3", { version: 2, rank: "chief-pilot" });
    expect(res.status).toBe(200);
    expect(res.body.item).toMatchObject({ status: "retired", version: 3, source: "admin" });
    expect((await row("mil-a3")).status).toBe("retired");
  });

  it("a Military item with no stored card_key (older than migration 0009) gets the key of its stored answer on an edit", async () => {
    expect((await row("mil-a4")).card_key).toBe(militaryCardKey("Aircraft 4"));
    await sql.query("UPDATE content_items SET card_key = NULL WHERE module = $1 AND id = 'mil-a5'", [MODULE]);
    expect((await patch("mil-a5", { version: 1, rank: "captain" })).status).toBe(200);
    expect((await row("mil-a5")).card_key).toBe(militaryCardKey("Aircraft 5"));
    // an unchanged request writes nothing, so the key stays null
    await sql.query("UPDATE content_items SET card_key = NULL WHERE module = $1 AND id = 'mil-a6'", [MODULE]);
    expect((await patch("mil-a6", { version: 1 })).body.changed).toBe(false);
    expect((await row("mil-a6")).card_key).toBeNull();
  });

  it("the export and the list reflect the edit, with the new version", async () => {
    await patch("mil-a2", { version: 1, rank: "captain" });
    const res = await request(server)
      .get(`${BASE}/export`)
      .set(staff)
      .buffer(true)
      .parse((r, done) => {
        const chunks: Buffer[] = [];
        r.on("data", (c: Buffer) => chunks.push(c));
        r.on("end", () => done(null, Buffer.concat(chunks)));
      });
    const rows = (await readFirstSheet(res.body as Buffer)) as (string | number)[][];
    const line = rows.find((r) => r[0] === "mil-a2");
    expect(line?.[1]).toBe(2);
    expect(line?.[2]).toBe(rankDisplayName("captain"));
    const list = await request(server).get(`${BASE}/items`).set(staff);
    expect(list.body.items.find((i: { id: string }) => i.id === "mil-a2")).toMatchObject({ version: 2, source: "admin" });
  });
});

describe("retire and restore", () => {
  it("round-trips: retired then approved, version + 1 each, one audit row each, repeats are changed:false", async () => {
    const out = await retire("mil-a5");
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ changed: true, item: { id: "mil-a5", status: "retired", version: 2, source: "admin" } });
    expect(out.body.diff).toEqual([{ field: "status", from: "approved", to: "retired" }]);
    expect(await row("mil-a5")).toMatchObject({ status: "retired", version: 2, updated_by: STAFF_PRINCIPAL });

    const again = await retire("mil-a5", { version: 2 });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ changed: false, diff: [], item: { status: "retired", version: 2 } });

    const back = await restore("mil-a5", { version: 2 });
    expect(back.status).toBe(200);
    expect(back.body).toMatchObject({ changed: true, item: { status: "approved", version: 3 } });
    expect(back.body.diff).toEqual([{ field: "status", from: "retired", to: "approved" }]);

    const repeat = await restore("mil-a5", { version: 3 });
    expect(repeat.body).toMatchObject({ changed: false, item: { status: "approved", version: 3 } });

    const log = await audits();
    expect(log.map((r) => r.action)).toEqual(["content_retire", "content_restore"]);
    expect(log[0].detail).toEqual({ id: "mil-a5", fromVersion: 1, version: 2, diff: out.body.diff });
    expect(log.every((r) => r.actor === STAFF_PRINCIPAL && r.target === MODULE)).toBe(true);
  });

  it("a stale version is 409 version_conflict, also for a no-op state", async () => {
    expect((await retire("mil-a5")).status).toBe(200);
    for (const res of [await retire("mil-a5", { version: 1 }), await restore("mil-a5", { version: 1 }), await restore("mil-a5", { version: 7 })]) {
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("version_conflict");
    }
    expect(await row("mil-a5")).toMatchObject({ status: "retired", version: 2 });
    expect(await audits()).toHaveLength(1);
  });

  it("a retired item no longer counts in Trip coverage, and counts again once restored", async () => {
    const coverage = async () =>
      (await request(server).post(`${BASE}/trip-coverage`).set(staff).send({ itemIds: ["mil-a1"] })).body.ranks.find((r: { rank: string }) => r.rank === "trainee").distinct;
    const before = await coverage();
    expect(before).toBeGreaterThan(0);
    await retire("mil-a1");
    expect(await coverage()).toBe(before - 1);
    await restore("mil-a1", { version: 2 });
    expect(await coverage()).toBe(before);
  });
});

describe("re-uploading the client sheet after a staff change", () => {
  const upload = (bytes: Buffer, query = "") => request(server).post(`${BASE}/imports${query}`).set(staff).set("Content-Type", XLSX_MIME).send(bytes);

  it("with no staff change the identical sheet is still a replay (dry run and apply)", async () => {
    const bytes = sheet;
    const dry = await upload(bytes, "?dryRun=true");
    expect(dry.body).toMatchObject({ dryRun: true, replay: true });
    const res = await upload(bytes);
    expect(res.status).toBe(200);
    expect(res.body.replayed).toBe(true);
  });

  it("the real lazy card_key freeze (a Round on a Military item with no key) is not an edit: updated_at stays and the sheet still replays", async () => {
    const bytes = sheet;
    // A row older than migration 0009: no frozen key. Set directly, leaving updated_at alone.
    await sql.query("UPDATE content_items SET card_key = NULL WHERE module = $1 AND id = 'mil-a1'", [MODULE]);
    const before = await row("mil-a1");
    expect(before.card_key).toBeNull();

    const uid = `uid-${randomUUID()}`;
    const player = { Authorization: `Bearer ${emulatorToken(uid)}` };
    expect((await request(server).put("/v1/me").set(player)).status).toBe(201);
    const trip = await request(server).post("/v1/trips").set(player).set("Idempotency-Key", newKey()).send(openBody(MODULE));
    expect(trip.status, JSON.stringify(trip.body)).toBe(201);
    const issued = await request(server).post("/v1/rounds").set(player).send({ tripId: trip.body.trip.tripId });
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    const roundId = issued.body.round.roundId as string;
    await sql.query("UPDATE rounds SET issued_at = issued_at - ($1::int * interval '1 millisecond') WHERE id = $2", [MIN_ROUND_MS * 2, roundId]);
    const banked = await request(server)
      .post(`/v1/rounds/${roundId}/result`)
      .set(player)
      .send({ finished: true, errorCount: 0, usedHint: false, timeRemainingFraction: 0.9, ...factsFor(MODULE, { aircraftKey: "mil-a1" }) });
    expect(banked.status, JSON.stringify(banked.body)).toBe(200);

    const after = await row("mil-a1");
    expect(after.card_key).toBe(militaryCardKey(String(before.data.answer))); // the freeze really ran
    expect(after.updated_at).toEqual(before.updated_at);
    expect(after.version).toBe(before.version);
    expect((await upload(bytes)).body.replayed).toBe(true);
  });

  it("an edit stamped by the database clock still ends the replay when the process clock is a day behind", async () => {
    const bytes = sheet;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 24 * 3_600_000 });
    try {
      // The staff token is minted on the same (faked) clock, so the request is accepted as of a day ago.
      const dayAgo = { Authorization: `Bearer ${emulatorToken("staff")}` };
      expect((await patch("mil-a2", { version: 1, rank: "captain" }, dayAgo)).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
    const edited = await row("mil-a2");
    const receipt = (await sql.query("SELECT last_applied_at FROM content_imports WHERE module = $1", [MODULE])).rows[0];
    expect(edited.updated_at.getTime()).toBeGreaterThanOrEqual(receipt.last_applied_at.getTime()); // not a day earlier
    const dry = await upload(bytes, "?dryRun=true");
    expect(dry.body.replay).toBe(false);
  });

  it("a staff restore also counts: the same sheet is planned afterwards, not replayed", async () => {
    const bytes = sheet;
    expect((await retire("mil-a3")).status).toBe(200);
    expect((await restore("mil-a3", { version: 2 })).status).toBe(200);
    const dry = await upload(bytes, "?dryRun=true");
    expect(dry.body.replay).toBe(false);
    const res = await upload(bytes, dry.body.requiresConfirm ? `?confirm=${dry.body.planHash}` : "");
    expect(res.status).toBe(201);
    expect(res.body.replayed).toBe(false);
    expect(await row("mil-a3")).toMatchObject({ status: "approved", version: 3 });
  });

  it("a retired item comes back to approved when the same sheet is uploaded again (confirm flow)", async () => {
    const bytes = sheet;
    expect((await retire("mil-a3")).status).toBe(200);
    const dry = await upload(bytes, "?dryRun=true");
    expect(dry.status).toBe(200);
    expect(dry.body.replay).toBe(false);
    expect(dry.body.requiresConfirm).toBe(true);
    expect(dry.body.rows.find((r: { id: string }) => r.id === "mil-a3")).toMatchObject({ action: "update" });
    expect((await upload(bytes)).status).toBe(422);
    const res = await upload(bytes, `?confirm=${dry.body.planHash}`);
    expect(res.status).toBe(201);
    expect(res.body.replayed).toBe(false);
    expect(await row("mil-a3")).toMatchObject({ status: "approved", version: 3, source: "client_sheet" });
    expect((await upload(bytes)).body.replayed).toBe(true); // nothing changed since: a replay again
  });

  it("an item whose answer staff changed before 0.40.0 is restored to the client's data when the same sheet is uploaded again", async () => {
    const bytes = sheet;
    const original = await dataOf("mil-a2");
    await legacyAnswerEdit("mil-a2", "Staff Wording");
    expect((await dataOf("mil-a2")).answer).toBe("Staff Wording");
    const dry = await upload(bytes, "?dryRun=true");
    expect(dry.body.replay).toBe(false);
    expect(dry.body.requiresConfirm).toBe(true);
    const res = await upload(bytes, `?confirm=${dry.body.planHash}`);
    expect(res.status).toBe(201);
    expect(await dataOf("mil-a2")).toEqual(original);
    expect(await row("mil-a2")).toMatchObject({ version: 3, source: "client_sheet" });
  });
});

describe("PUT .../items/:id/media (media plan T6)", () => {
  const link = (id: string, body: unknown, headers: Record<string, string> = staff) => request(server).put(`${ITEM(id)}/media`).set(headers).send(body as object);
  const made: number[] = [];
  async function newMedia(state: "unverified" | "published" | "withdrawn" = "unverified"): Promise<string> {
    const published = state === "published" ? 1 : null;
    const { rows } = await sql.query(
      `INSERT INTO media_items (owner, state, draft_version, published_version, created_by, updated_by, created_at, updated_at)
       VALUES ($1, $2, 1, $3, $1, $1, now(), now()) RETURNING id`,
      [STAFF_PRINCIPAL, state, published],
    );
    made.push(Number(rows[0].id));
    return `med-${rows[0].id}`;
  }
  afterAll(async () => {
    await sql.query("DELETE FROM content_items"); // the foreign key to the media rows
    await sql.query("DELETE FROM media_erasures WHERE media_id = ANY($1::bigint[])", [made]);
    if (made.length > 0) await sql.query("DELETE FROM media_items WHERE id = ANY($1::bigint[])", [made]);
  });

  it("a held (deleted-account) item cannot be linked unless it is published (NFR-07)", async () => {
    const unpublished = await newMedia("withdrawn");
    const kept = await newMedia("published");
    await sql.query("INSERT INTO media_erasures (media_id) VALUES ($1), ($2)", [unpublished.slice(4), kept.slice(4)]);
    const refused = await link("mil-a1", { mediaId: unpublished, expectedVersion: 1 });
    expect(refused.status).toBe(422);
    expect(refused.body.error).toMatchObject({ code: "media_invalid", message: "This photo belongs to a deleted account." });
    expect((await row("mil-a1")).media_id).toBeNull();
    expect((await link("mil-a1", { mediaId: kept, expectedVersion: 1 })).status).toBe(200);
  });

  it("401 without a token and 403 for a non-staff caller", async () => {
    expect((await request(server).put(`${ITEM("mil-a1")}/media`).send({ mediaId: null, expectedVersion: 1 })).status).toBe(401);
    const res = await link("mil-a1", { mediaId: null, expectedVersion: 1 }, nonStaff);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("forbidden");
  });

  it("the body is strict", async () => {
    const bad: unknown[] = [
      {}, { mediaId: null }, { expectedVersion: 1 }, { mediaId: null, expectedVersion: 0 }, { mediaId: null, expectedVersion: "1" },
      { mediaId: "med-1", expectedVersion: 1, extra: 1 }, { mediaId: "x", expectedVersion: 1 }, { mediaId: "med-0", expectedVersion: 1 },
      { mediaId: "MED-1", expectedVersion: 1 }, { mediaId: 5, expectedVersion: 1 }, { mediaId: "med-01", expectedVersion: 1 },
    ];
    for (const body of bad) {
      const res = await link("mil-a1", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe("invalid_request");
    }
    expect((await row("mil-a1")).version).toBe(1);
  });

  it("links, lists, then unlinks: version + 1, source admin, a media diff and one content_media_link audit row each", async () => {
    const media = await newMedia();
    const res = await link("mil-a2", { mediaId: media, expectedVersion: 1 });
    expect(res.status).toBe(200);
    expect(res.body.changed).toBe(true);
    expect(res.body.item).toMatchObject({ id: "mil-a2", version: 2, source: "admin", mediaId: media });
    expect(res.body.diff).toEqual([{ field: "media", from: null, to: media }]);
    expect(await row("mil-a2")).toMatchObject({ version: 2, source: "admin", updated_by: STAFF_PRINCIPAL, media_id: media.slice(4) });
    const list = await request(server).get(`${BASE}/items`).set(staff);
    expect(list.body.items.find((i: { id: string }) => i.id === "mil-a2").mediaId).toBe(media);
    expect(list.body.items.find((i: { id: string }) => i.id === "mil-a3").mediaId).toBeNull();

    const back = await link("mil-a2", { mediaId: null, expectedVersion: 2 });
    expect(back.status).toBe(200);
    expect(back.body.diff).toEqual([{ field: "media", from: media, to: null }]);
    expect(back.body.item).toMatchObject({ version: 3, mediaId: null });
    const log = await audits("content_media_link");
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({ actor: STAFF_PRINCIPAL, action: "content_media_link", target: MODULE });
    expect(log[0].detail).toEqual({ id: "mil-a2", fromVersion: 1, version: 2, diff: res.body.diff });
    expect((await row("mil-a3")).version).toBe(1);
  });

  it("linking the stored value (or unlinking an unlinked item) is changed: false, with no bump and no audit row", async () => {
    const media = await newMedia("published");
    const none = await link("mil-a1", { mediaId: null, expectedVersion: 1 });
    expect(none.status).toBe(200);
    expect(none.body).toMatchObject({ changed: false, diff: [], item: { version: 1, mediaId: null } });
    expect((await link("mil-a1", { mediaId: media, expectedVersion: 1 })).body.changed).toBe(true);
    const same = await link("mil-a1", { mediaId: media, expectedVersion: 2 });
    expect(same.body).toMatchObject({ changed: false, diff: [], item: { version: 2, mediaId: media } });
    expect(await audits("content_media_link")).toHaveLength(1);
  });

  it("any existing media item may be linked, whatever its state", async () => {
    for (const [i, state] of (["unverified", "published", "withdrawn"] as const).entries()) {
      const media = await newMedia(state);
      const res = await link(`mil-a${i + 1}`, { mediaId: media, expectedVersion: 1 });
      expect(res.status, state).toBe(200);
      expect(res.body.item.mediaId).toBe(media);
    }
  });

  it("a stale version is 409 version_conflict, an unknown media item is 422 media_invalid, an unknown item or module is 404; nothing is written", async () => {
    const media = await newMedia();
    expect((await link("mil-a1", { mediaId: media, expectedVersion: 1 })).status).toBe(200);
    const stale = await link("mil-a1", { mediaId: null, expectedVersion: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("version_conflict");

    const unknown = await link("mil-a2", { mediaId: "med-999999999", expectedVersion: 1 });
    expect(unknown.status).toBe(422);
    expect(unknown.body.error.code).toBe("media_invalid");

    const noItem = await link("mil-a99", { mediaId: media, expectedVersion: 1 });
    expect(noItem.status).toBe(404);
    expect(noItem.body.error.code).toBe("not_found");
    expect((await link("x".repeat(200), { mediaId: null, expectedVersion: 1 })).status).toBe(404);
    expect((await request(server).put("/v1/admin/content/atc-match/items/mil-a1/media").set(staff).send({ mediaId: null, expectedVersion: 1 })).status).toBe(404);

    expect(await row("mil-a1")).toMatchObject({ version: 2, media_id: media.slice(4) });
    expect((await row("mil-a2")).version).toBe(1);
    expect(await audits("content_media_link")).toHaveLength(1);
  });

  it("a link made during the module lock is 409 import_in_progress", async () => {
    const media = await newMedia();
    const holder = await sql.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`content-import:${MODULE}`]);
      const res = await link("mil-a1", { mediaId: media, expectedVersion: 1 });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("import_in_progress");
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    expect((await row("mil-a1")).version).toBe(1);
  });

  it("an import never changes a link, and the export carries a Media Id column that the import ignores", async () => {
    const media = await newMedia();
    for (const id of ["mil-a1", "mil-a2", "mil-a3", "mil-a4", "mil-a5", "mil-a6"]) {
      expect((await link(id, { mediaId: media, expectedVersion: 1 })).status).toBe(200);
    }
    await sql.query("UPDATE content_items SET media_id = NULL WHERE module = $1 AND id = 'mil-a6'", [MODULE]);

    const exported = await request(server).get(`${BASE}/export`).set(staff).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    expect(exported.status).toBe(200);
    const cells = await readFirstSheet(exported.body as Buffer);
    expect(cells[0]!.at(-1)).toBe("Media Id");
    expect(cells.slice(1).map((r) => [r[0], r.at(-1) ?? ""])).toEqual([
      ["mil-a1", media], ["mil-a2", media], ["mil-a3", media], ["mil-a4", media], ["mil-a5", media], ["mil-a6", ""],
    ]);
    // Re-importing the export (Media Id column included) leaves every link as it is.
    expect((await request(server).post(`${BASE}/imports`).set(staff).set("Content-Type", XLSX_MIME).send(exported.body as Buffer)).status).toBe(201);

    // A different client sheet updates rows but never touches media_id.
    const changed = await clientSheet(6, (rows) => { rows[8]![6] = "Someone Else"; });
    const dry = await request(server).post(`${BASE}/imports?dryRun=true`).set(staff).set("Content-Type", XLSX_MIME).send(changed);
    expect(dry.body.counts.updated).toBeGreaterThan(0);
    const applied = await request(server).post(`${BASE}/imports?confirm=${dry.body.planHash}`).set(staff).set("Content-Type", XLSX_MIME).send(changed);
    expect(applied.status).toBe(201);
    const stored = (await sql.query("SELECT id, media_id FROM content_items WHERE module = $1 ORDER BY id", [MODULE])).rows;
    expect(stored.map((r) => [r.id, r.media_id === null ? null : `med-${r.media_id}`])).toEqual([
      ["mil-a1", media], ["mil-a2", media], ["mil-a3", media], ["mil-a4", media], ["mil-a5", media], ["mil-a6", null],
    ]);
  });

  it("a link counts as a staff write: the client sheet no longer replays", async () => {
    const media = await newMedia();
    expect((await request(server).post(`${BASE}/imports?dryRun=true`).set(staff).set("Content-Type", XLSX_MIME).send(sheet)).body.replay).toBe(true);
    expect((await link("mil-a1", { mediaId: media, expectedVersion: 1 })).status).toBe(200);
    const dry = await request(server).post(`${BASE}/imports?dryRun=true`).set(staff).set("Content-Type", XLSX_MIME).send(sheet);
    expect(dry.body.replay).toBe(false);
  });
});

describe("concurrency and the module lock", () => {
  it("two edits with the same version: exactly one wins, the other is a 409 and nothing is applied twice", async () => {
    const [a, b] = await Promise.all([
      patch("mil-a1", { version: 1, rank: "captain" }),
      patch("mil-a1", { version: 1, rank: "check-airman" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const loser = a.status === 409 ? a : b;
    expect(["version_conflict", "import_in_progress"]).toContain(loser.body.error.code);
    expect((await row("mil-a1")).version).toBe(2);
    expect(await audits("content_edit")).toHaveLength(1);
  });

  it("many concurrent retire/edit calls with one version still produce exactly one winner", async () => {
    const results = await Promise.all([
      ...Array.from({ length: 4 }, () => retire("mil-a2")),
      ...Array.from({ length: 4 }, () => patch("mil-a2", { version: 1, rank: "captain" })),
    ]);
    expect(results.filter((r) => r.status === 200 && r.body.changed === true)).toHaveLength(1);
    expect(results.every((r) => r.status === 200 || r.status === 409)).toBe(true);
    expect((await row("mil-a2")).version).toBe(2);
  });

  it("an edit while the module lock is held (an import applying) is 409 import_in_progress with Retry-After, then works", async () => {
    const holder = await sql.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`content-import:${MODULE}`]);
      for (const res of [await patch("mil-a1", { version: 1, rank: "captain" }), await retire("mil-a1")]) {
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe("import_in_progress");
        expect(res.headers["retry-after"]).toBe("2");
      }
      expect((await row("mil-a1")).version).toBe(1);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    expect((await patch("mil-a1", { version: 1, rank: "captain" })).status).toBe(200);
  });

  it("an import after an edit plans against the edited row", async () => {
    await patch("mil-a1", { version: 1, rank: "captain" });
    // A different sheet from the first import (so it is not a replay): row 6 gets a new photographer.
    const sheet = await clientSheet(6, (rows) => { rows[8]![6] = "Someone Else"; });
    const dry = await request(server).post(`${BASE}/imports?dryRun=true`).set(staff).set("Content-Type", XLSX_MIME).send(sheet);
    expect(dry.status).toBe(200);
    expect(dry.body.counts.updated).toBe(2); // mil-a1: the sheet says Trainee, the edit made it Captain; mil-a6: the photographer
    expect(dry.body.rows.find((r: { id: string }) => r.id === "mil-a1").diff).toEqual([{ field: "rank", from: "captain", to: "trainee" }]);
  });
});
