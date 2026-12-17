import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { XLSX_MIME, readFirstSheet } from "../src/content/xlsx.js";
import { BLOB_STORE } from "../src/storage/blob-store.js";
import type { MemoryBlobStore } from "../src/storage/memory-blob-store.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { seedAdmins } from "./roles-helpers.js";
import { emulatorToken } from "./tokens.js";
import { xlsx } from "./fixtures.js";
import type { TestCell } from "./fixtures.js";

// I1: the Airport Spotter importer end to end, on the client's real sheet.

const MODULE = "airport-spotter";
const BASE = `/v1/admin/content/${MODULE}`;
const staff = { Authorization: `Bearer ${emulatorToken("staff")}` };

let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let sql: pg.Pool;
let blobs: MemoryBlobStore;

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  // Admin access comes from account_roles only (Backend ADR-0002).
  await seedAdmins(sql, "staff");
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();
  blobs = app.get<MemoryBlobStore>(BLOB_STORE);
});

afterAll(async () => {
  await app.close();
  await sql.end();
});

beforeEach(async () => {
  await sql.query("DELETE FROM content_items");
  await sql.query("DELETE FROM content_imports");
  await frozenDelete(sql, "admin_audit");
  blobs.clear();
});

const upload = (bytes: Buffer, query = "") => request(server).post(`${BASE}/imports${query}`).set(staff).set("Content-Type", XLSX_MIME).send(bytes);
const exportBytes = async (): Promise<Buffer> => {
  const res = await request(server)
    .get(`${BASE}/export`)
    .set(staff)
    .buffer(true)
    .parse((response, done) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => done(null, Buffer.concat(chunks)));
    });
  expect(res.status).toBe(200);
  return res.body as Buffer;
};

// A 12-17 sheet in memory: header on row 5 from column B, names ignored.
const HEADER = ["Rank", "Correct Airport Code", "Correct Airport Name", "Incorrect Airport Code 1", "Incorrect Airport Name 1", "Incorrect Airport Code 2", "Incorrect Airport Name 2", "Incorrect Airport Code 3", "Incorrect Airport Name 3", "File Name", "Image Status"];
type Q = { rank: string; answer: string; wrong: string[]; file: string | null };
const sheet = (qs: Q[], note = "") =>
  xlsx([[null], [null, "Airport Spotter"], [null, note || "Questions"], [null], [null, ...HEADER], ...qs.map((q) => [null, q.rank, q.answer, "n", q.wrong[0] ?? null, "n", q.wrong[1] ?? null, "n", q.wrong[2] ?? null, "n", q.file, "Copied"])]);
const q = (n: number, rank = "Captain"): Q => ({ rank, answer: "LAX", wrong: ["DEN", "LAS", "PIT"], file: `API_LAX_${n}.jpg` });
/** Changes to stored items need the dry run's planHash as `confirm`. */
const confirmed = async (bytes: Buffer) => upload(bytes, `?confirm=${(await upload(bytes, "?dryRun=true")).body.planHash}`);
const ids = async (): Promise<string[]> => (await sql.query("SELECT id FROM content_items WHERE module = $1 ORDER BY id", [MODULE])).rows.map((r) => r.id);

describe("Airport Spotter import (12-17 layout)", () => {
  const base = [q(1), q(2, "Trainee"), q(3, "Chief Pilot")];

  it("dry run writes nothing; apply creates apt-a1.. approved with no card_key; a replay and a re-saved copy change nothing", async () => {
    const dry = await upload(await sheet(base), "?dryRun=true");
    expect(dry.status).toBe(200);
    expect(dry.body.counts).toEqual({ created: 3, updated: 0, unchanged: 0, retired: 0 });
    expect(await ids()).toEqual([]);

    const bytes = await sheet(base);
    const res = await upload(bytes);
    expect(res.status).toBe(201);
    expect(res.body.import).toMatchObject({ module: MODULE, created: 3 });
    const rows = (await sql.query("SELECT id, rank, status, card_key, data FROM content_items WHERE module = $1 ORDER BY id", [MODULE])).rows;
    expect(rows.map((r) => [r.id, r.rank, r.status, r.card_key])).toEqual([["apt-a1", "captain", "approved", null], ["apt-a2", "trainee", "approved", null], ["apt-a3", "chief-pilot", "approved", null]]);
    expect(rows[0].data).toEqual({ answer: "LAX", wrong: ["DEN", "LAS", "PIT"], sourceFile: "API_LAX_1.jpg" });
    expect((await upload(bytes)).body.replayed).toBe(true);
    const again = await upload(await sheet(base, "Questions v2"));
    expect(again.status).toBe(201);
    expect(again.body.import).toMatchObject({ created: 0, updated: 0, unchanged: 3, retired: 0 });
  });

  it("an added row creates, a changed row updates, a dropped row retires", async () => {
    await upload(await sheet(base));
    const changed = [{ ...q(1), wrong: ["DEN", "LAS", "SEA"] }, q(2, "Trainee"), q(4)]; // row 1 changed, row 3 dropped, row 4 added
    const res = await confirmed(await sheet(changed));
    expect(res.status).toBe(201);
    expect(res.body.import).toMatchObject({ created: 1, updated: 1, unchanged: 1, retired: 1 });
    const rows = (await sql.query("SELECT id, status, data FROM content_items WHERE module = $1 ORDER BY id", [MODULE])).rows;
    expect(rows.map((r) => [r.id, r.status])).toEqual([["apt-a1", "approved"], ["apt-a2", "approved"], ["apt-a3", "retired"], ["apt-a4", "approved"]]);
    expect(rows[0].data.wrong).toEqual(["DEN", "LAS", "SEA"]);
  });

  it("leaves out rows without a photo or with a repeated code, and still imports TXL, all as warnings", async () => {
    const res = await upload(
      await sheet([
        { ...q(1), file: null },
        { ...q(2), wrong: ["DEN", "LAX", "PIT"] },
        { rank: "Trainee", answer: "TXL", wrong: ["BER", "HAM", "FRA"], file: "API_TXL_1.jpg" },
      ]),
      "?dryRun=true",
    );
    expect(res.status).toBe(200);
    expect(res.body.counts.created).toBe(1);
    expect(res.body.warnings.map((w: { row: number }) => w.row).sort()).toEqual([6, 7, 8]);
  });

  it("two same-key rows (one photo, rank and answer) both import and are paired in order across re-imports", async () => {
    const pair = (a: string, b: string) => [
      { rank: "First Officer", answer: "DFW", wrong: ["DTW", "DAL", a], file: "API_DFW_1.jpg" },
      { rank: "First Officer", answer: "DFW", wrong: ["PIT", "EWR", b], file: "API_DFW_1.jpg" },
    ];
    expect((await upload(await sheet(pair("AUS", "JFK")))).body.import).toMatchObject({ created: 2 });
    expect(await ids()).toEqual(["apt-a1", "apt-a2"]);
    const same = await upload(await sheet(pair("AUS", "JFK"), "again"));
    expect(same.body.import).toMatchObject({ created: 0, updated: 0, unchanged: 2, retired: 0 });
    // Changing the second row updates apt-a2 only; the first stays put.
    const edit = await confirmed(await sheet(pair("AUS", "SEA")));
    expect(edit.body.import).toMatchObject({ created: 0, updated: 1, unchanged: 1 });
    expect((await sql.query("SELECT data FROM content_items WHERE id = 'apt-a2' AND module = $1", [MODULE])).rows[0].data.wrong).toEqual(["PIT", "EWR", "SEA"]);
    expect((await sql.query("SELECT data FROM content_items WHERE id = 'apt-a1' AND module = $1", [MODULE])).rows[0].data.wrong).toEqual(["DTW", "DAL", "AUS"]);
  });

  it("export round-trips (export re-imports all unchanged), an answer cell edit is refused, a level edit is one update", async () => {
    await upload(await sheet(base));
    const bytes = await exportBytes();
    const rows = (await readFirstSheet(bytes)) as TestCell[][];
    expect(rows[0]?.slice(0, 9)).toEqual(["Id", "Version", "LEVEL", "Correct Airport", "Wrong Airport 1", "Wrong Airport 2", "Wrong Airport 3", "File name", "Status"]);
    expect(rows[1]?.slice(0, 8)).toEqual(["apt-a1", 1, "Captain", "LAX", "DEN", "LAS", "PIT", "API_LAX_1.jpg"]);
    expect((await upload(bytes)).body.import).toMatchObject({ created: 0, updated: 0, unchanged: 3 });

    const answer = rows.map((r) => [...r]);
    (answer[2] as TestCell[])[4] = "OAK";
    const refused = await upload(await xlsx(answer));
    expect(refused.status).toBe(422);
    expect(refused.body.report).toEqual([expect.objectContaining({ id: "apt-a2", message: expect.stringContaining("client_answer_not_editable") })]);

    const edited = rows.map((r) => [...r]);
    (edited[2] as TestCell[])[2] = "Captain"; // apt-a2 was Trainee
    const res = await confirmed(await xlsx(edited));
    expect(res.status).toBe(201);
    expect(res.body.import).toMatchObject({ created: 0, updated: 1, unchanged: 2 });
  });

  it("staff PATCH of a rank is an edit; the next client sheet sees a changed key and retires and re-creates the item", async () => {
    await upload(await sheet(base));
    const ok = await request(server).patch(`${BASE}/items/apt-a1`).set(staff).send({ version: 1, rank: "chief-pilot", data: { answer: "LAX", wrong: ["DEN", "LAS", "PIT"], sourceFile: "API_LAX_1.jpg" } });
    expect(ok.status).toBe(200);
    const dry = await upload(await sheet(base, "again"), "?dryRun=true");
    expect(dry.body.counts).toMatchObject({ created: 1, retired: 1, unchanged: 2 });
    expect(dry.body.requiresConfirm).toBe(true);
  });

  it("trip-coverage answers for airport-spotter", async () => {
    await upload(await sheet([q(1, "Trainee"), q(2, "Captain")]));
    const res = await request(server).post(`${BASE}/trip-coverage`).set(staff).send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ module: MODULE, policy: "capped-per-airport", flightsPerTrip: 10 });
  });
});

describe("Airport Spotter module routes", () => {
  it("lists the module as importable (empty), exports a header-only file, and other modules without a mapping stay 404", async () => {
    expect((await request(server).get(`${BASE}/items`).set(staff)).body).toEqual({ items: [] });
    expect(((await readFirstSheet(await exportBytes())) as TestCell[][]).length).toBe(1);
    expect((await request(server).get("/v1/admin/content/no-such-module/items").set(staff)).status).toBe(404);
  });
});
