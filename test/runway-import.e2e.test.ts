import { readFileSync } from "node:fs";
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


// T56 slice 1: the Runway Identifier importer end to end, on the client's real 2026-11-04 sheet.

const MODULE = "runway-identifier";
const BASE = `/v1/admin/content/${MODULE}`;
const staff = { Authorization: `Bearer ${emulatorToken("staff")}` };
const nonStaff = { Authorization: `Bearer ${emulatorToken("player-1")}` };
const STAFF_PRINCIPAL = "firebase:demo-airplane-games:staff";
const FIXTURE = new URL("./fixtures/runway-identifier-2026-11-04.xlsx", import.meta.url);

let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let sql: pg.Pool;
let blobs: MemoryBlobStore;
let real: Buffer;
let cells: TestCell[][];
const madeMedia: number[] = [];

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await seedAdmins(sql, "staff");
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();
  blobs = app.get<MemoryBlobStore>(BLOB_STORE);
  real = readFileSync(FIXTURE);
  cells = (await readFirstSheet(real)) as TestCell[][];
});

afterAll(async () => {
  await sql.query("DELETE FROM content_items");
  if (madeMedia.length > 0) await sql.query("DELETE FROM media_items WHERE id = ANY($1::bigint[])", [madeMedia]);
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

describe("Runway Identifier import", () => {
  it("dry run returns every warning untruncated and writes nothing; confirm creates rwy-a1..rwy-a120", async () => {
    const dry = await upload(real, "?dryRun=true");
    expect(dry.status).toBe(200);
    expect(dry.body.counts).toMatchObject({ created: 120, updated: 0, unchanged: 0, retired: 0 });
    expect(dry.body.warnings).toHaveLength(327); // 301 photo-less rows skipped + 26 "Check Pilot" rows
    expect((await sql.query("SELECT COUNT(*)::int AS n FROM content_items")).rows[0].n).toBe(0);

    const done = await upload(real);
    expect(done.status).toBe(201);
    expect(done.body.import).toMatchObject({ created: 120 });
    expect(done.body.warnings).toHaveLength(327);
    const items = (await request(server).get(`${BASE}/items`).set(staff)).body.items as { id: string; data: { answer: string; names: Record<string, string> } }[];
    expect(items.map((i) => i.id).sort((a, b) => a.localeCompare(b, "en", { numeric: true }))).toEqual(Array.from({ length: 120 }, (_, i) => `rwy-a${i + 1}`));
    const first = items.find((i) => i.id === "rwy-a1");
    expect(first?.data.names[first.data.answer]).toBeTruthy();
  });

  it("the same sheet again changes nothing and needs no confirm; the export reads back as an unchanged admin export", async () => {
    await upload(real);
    const resaved = await xlsx(cells.map((r) => [...r])); // other bytes, same cells
    const again = await upload(resaved, "?dryRun=true");
    expect(again.body.counts).toMatchObject({ created: 0, updated: 0, unchanged: 120, retired: 0 });
    expect(again.body.requiresConfirm).toBe(false);
    const exported = await request(server)
      .get(`${BASE}/export`)
      .set(staff)
      .buffer(true)
      .parse((response, done) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => done(null, Buffer.concat(chunks)));
      });
    expect(exported.status).toBe(200);
    const back = await upload(exported.body as Buffer, "?dryRun=true");
    expect(back.body.counts).toMatchObject({ created: 0, updated: 0, unchanged: 120 });
  });

  it("a sheet with one photo name blanked retires that item and needs confirm", async () => {
    await upload(real);
    const index = cells.findIndex((r) => r[4] !== null && r[4] !== "" && !/^x+$/i.test(String(r[4])));
    const changed = cells.map((r) => [...r]);
    const gone = String((changed[index] as TestCell[])[1]).toUpperCase();
    (changed[index] as TestCell[])[4] = null;
    const dry = await upload(await xlsx(changed), "?dryRun=true");
    expect(dry.body.counts).toMatchObject({ created: 0, retired: 1, unchanged: 119 });
    expect(dry.body.requiresConfirm).toBe(true);
    const blocked = await upload(await xlsx(changed));
    expect(blocked.status).toBe(422); // retirements need ?confirm=true
    const done = await upload(await xlsx(changed), `?confirm=${dry.body.planHash}`);
    expect(done.status).toBe(201);
    const row = (await sql.query("SELECT status FROM content_items WHERE module = $1 AND data->>'answer' = $2", [MODULE, gone])).rows[0];
    expect(row.status).toBe("retired");
  });
});

describe("Runway Identifier item routes", () => {
  const ITEM = (id: string) => `${BASE}/items/${id}`;

  it("rank-only edit works; any change to the data is 422 client_answer_not_editable", async () => {
    await upload(real);
    const item = ((await request(server).get(`${BASE}/items`).set(staff)).body.items as { id: string; rank: string; version: number; data: Record<string, unknown> }[]).find((i) => i.id === "rwy-a1") as { rank: string; version: number; data: Record<string, unknown> };
    const rank = item.rank === "trainee" ? "captain" : "trainee";
    const ok = await request(server).patch(ITEM("rwy-a1")).set(staff).send({ version: item.version, rank });
    expect(ok.status).toBe(200);
    expect(ok.body.item).toMatchObject({ id: "rwy-a1", rank, version: 2 });
    const same = await request(server).patch(ITEM("rwy-a1")).set(staff).send({ version: 2, rank: item.rank, data: item.data });
    expect(same.status).toBe(200); // the stored payload sent back unchanged passes validatePayload and is not "a change"
    expect(same.body.item).toMatchObject({ rank: item.rank, version: 3 });
    const data = { ...item.data, state: "Elsewhere" };
    const res = await request(server).patch(ITEM("rwy-a1")).set(staff).send({ version: 3, data });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("client_answer_not_editable");
  });

  it("a med-<n> media link bumps the version", async () => {
    await upload(real);
    const { rows } = await sql.query(
      `INSERT INTO media_items (owner, state, draft_version, published_version, created_by, updated_by, created_at, updated_at)
       VALUES ($1, 'unverified', 1, NULL, $1, $1, now(), now()) RETURNING id`,
      [STAFF_PRINCIPAL],
    );
    madeMedia.push(Number(rows[0].id));
    const res = await request(server).put(`${ITEM("rwy-a1")}/media`).set(staff).send({ mediaId: `med-${rows[0].id}`, expectedVersion: 1 });
    expect(res.status).toBe(200);
    expect((await sql.query("SELECT version, media_id FROM content_items WHERE module = $1 AND id = 'rwy-a1'", [MODULE])).rows[0]).toMatchObject({ version: 2, media_id: rows[0].id });
  });

  it("trip-coverage is 404 (no deal policy) and a non-admin is 403", async () => {
    expect((await request(server).post(`${BASE}/trip-coverage`).set(staff).send({})).status).toBe(404);
    const res = await request(server).get(`${BASE}/items`).set(nonStaff);
    expect(res.status).toBe(403);
    expect((await upload(real).set(nonStaff)).status).toBe(403);
  });
});
