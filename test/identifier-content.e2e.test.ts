import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { IDENTIFIER_EXPORT_HEADER } from "../src/content/modules/aircraft-identifier.js";
import { XLSX_MIME, readFirstSheet } from "../src/content/xlsx.js";
import { BLOB_STORE } from "../src/storage/blob-store.js";
import type { MemoryBlobStore } from "../src/storage/memory-blob-store.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { seedAdmins } from "./roles-helpers.js";
import { emulatorToken } from "./tokens.js";
import { xlsx } from "./fixtures.js";
import type { TestCell } from "./fixtures.js";

// The commercial Aircraft Identifier (module `identifier`) imported end to end from the 12-17 layout: ids are the planner's.

const MODULE = "identifier";
const BASE = `/v1/admin/content/${MODULE}`;
const staff = { Authorization: `Bearer ${emulatorToken("staff")}` };

const HEADER: TestCell[] = [
  null, "Rank", "Correct Answer", "Incorrect Answer 1", "Incorrect Answer 2", "Incorrect Answer 3", "Incorrect Answer 4", "Incorrect Answer 5",
  "Category", "File Name", "Image Status", "Original File Name", "Source", "Photographer", "Instagram Link", "Page URL", "Aircraft Family", "Body Type", "Engine Count",
];
const row = (rank: string, answer: string, wrong: string[], file: string, category: string | null, family: string | null, engines: TestCell): TestCell[] => [
  null, rank, answer, ...Array.from({ length: 5 }, (_, i) => wrong[i] ?? null), category, file, "Copied", null, null, null, null, null, family, family ? "Widebody" : null, engines,
];
/** Six sheet rows from row 6: 3, 4 and 5 wrong answers, a null engine count, text and number engine counts, a blank and a set category, one left out (row 8), one Boing, one slash file. */
const FIXTURE_ROWS: TestCell[][] = [
  row("Captain", "Boeing 787-10", ["Boeing 787-9", "Boeing 787-8", "Boing 767-200"], "ai-a1.jpg", null, "Boeing 787", 2), // row 6
  row("Trainee", "Boeing 787", ["Boeing 767", "Airbus A330", "Boeing 757"], "ai-a2.jpg", null, null, null), // row 7
  row("Captain", "Boeing 787-9", ["Boeing 787-10", "Boeing 787-10", "Airbus A330"], "ai-a8.jpg", null, null, null), // row 8: left out
  row("Trainee", "Airbus A321", ["Boeing 737", "Airbus A319", "Boeing 717"], "ai-a11.jpg", null, "Airbus A321", 2), // row 9
  row("Chief Pilot", "Airbus A321neo", ["Airbus A321ceo", "Airbus A320neo", "Airbus A320ceo", "Boeing 737 MAX 8", "Boeing 737-800"], "ai-a11.jpg", "Narrowbody", "Airbus A321", 2), // row 10
  row("Trainee", "Boeing 787", ["Boeing 777", "Boeing 767", "Boeing 757", "Airbus A350"], "ai-a23/jpg", "Regional", "Boeing 787", "4"), // row 11
];
const FIXTURE_IDS = ["ai-a1", "ai-a2", "ai-a3", "ai-a4", "ai-a5"];
const sheetOf = (rows: TestCell[][], header = HEADER) => xlsx([[null], [null, "Airplane Identifier"], [null, "Questions"], [null], header, ...rows]);

let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let sql: pg.Pool;
let blobs: MemoryBlobStore;
let fixture: Buffer;

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await seedAdmins(sql, "staff");
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();
  blobs = app.get<MemoryBlobStore>(BLOB_STORE);
  fixture = await sheetOf(FIXTURE_ROWS);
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
const items = async () => (await request(server).get(`${BASE}/items`).set(staff)).body.items as { id: string; version: number; rank: string; data: Record<string, unknown> }[];
const coverage = (body: unknown = {}) => request(server).post(`${BASE}/trip-coverage`).set(staff).send(body as object);
/** The same cells plus an extra blank column: different bytes, so it is planned rather than replayed. */
const resaved = () => sheetOf(FIXTURE_ROWS.map((r) => [...r, null]), [...HEADER, "Resolution"]);
const exportBytes = async () => {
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
  return exported.body as Buffer;
};

describe("Identifier import: a fixture sheet", () => {
  it("dry run numbers the kept rows ai-a1.., lists the fixes and the left-out row as warnings, and writes nothing", async () => {
    const res = await upload(fixture, "?dryRun=true");
    expect(res.status).toBe(200);
    expect(res.body.counts).toEqual({ created: 5, updated: 0, unchanged: 0, retired: 0 });
    expect(res.body.rows.map((r: { id: string }) => r.id)).toEqual(FIXTURE_IDS);
    expect(res.body.rows.map((r: { row: number }) => r.row)).toEqual([6, 7, 9, 10, 11]);
    const messages = res.body.warnings.map((w: { row: number; message: string }) => [w.row, w.message.split(":")[0]]);
    expect(messages).toEqual([
      [6, "Corrected on import"],
      [8, "Left out"],
      [11, "Corrected on import"],
    ]);
    expect((await sql.query("SELECT COUNT(*)::int AS n FROM content_items")).rows[0].n).toBe(0);
  });

  it("apply stores the five items (no card key) with the new payload, a re-import of the same bytes replays and a re-saved copy is all unchanged", async () => {
    const res = await upload(fixture);
    expect(res.status).toBe(201);
    expect(res.body.import).toMatchObject({ module: MODULE, created: 5, updated: 0, unchanged: 0, retired: 0 });

    const stored = await items();
    expect(stored.map((i) => i.id)).toEqual(FIXTURE_IDS);
    expect(stored.find((i) => i.id === "ai-a1")).toMatchObject({
      rank: "captain",
      data: {
        answer: "Boeing 787-10",
        wrong: ["Boeing 787-9", "Boeing 787-8", "Boeing 767-200"],
        sourceFile: "ai-a1.jpg",
        family: "Boeing 787",
        bodyType: "Widebody",
        engineCount: 2,
        category: "",
      },
    });
    expect(stored.find((i) => i.id === "ai-a2")?.data).toMatchObject({ family: "", bodyType: "", engineCount: null, category: "" });
    expect(stored.find((i) => i.id === "ai-a4")).toMatchObject({ rank: "chief-pilot", data: { sourceFile: "ai-a11.jpg", category: "Narrowbody" } });
    expect((stored.find((i) => i.id === "ai-a4")?.data["wrong"] as string[]).length).toBe(5);
    expect(stored.find((i) => i.id === "ai-a5")?.data).toMatchObject({ sourceFile: "ai-a23.jpg", engineCount: 4 });
    const rows = (await sql.query("SELECT id, status, source, card_key FROM content_items WHERE module = $1", [MODULE])).rows;
    expect(rows.every((r) => r.status === "approved" && r.source === "client_sheet" && r.card_key === null)).toBe(true);

    const replay = await upload(fixture);
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    const again = await upload(await resaved());
    expect(again.status).toBe(201);
    expect(again.body.import).toMatchObject({ created: 0, updated: 0, unchanged: 5, retired: 0 });
  });

  it("an added row creates, a changed row updates, a dropped row retires (the changes need the dry run's planHash)", async () => {
    await upload(fixture);
    const changed = FIXTURE_ROWS.map((r) => [...r]);
    (changed[0] as TestCell[])[3] = "Boeing 787-9X"; // row 6: wrong answer 1 (an update)
    changed.splice(1, 1); // row 7 (ai-a2) dropped
    changed.push(row("Captain", "Airbus A350", ["Airbus A330", "Boeing 777", "Boeing 787"], "ai-a99.jpg", null, "Airbus A350", 2)); // added
    const bytes = await sheetOf(changed);
    const dry = await upload(bytes, "?dryRun=true");
    expect(dry.body.counts).toEqual({ created: 1, updated: 1, unchanged: 3, retired: 1 });
    expect(dry.body.requiresConfirm).toBe(true);
    expect((await upload(bytes)).status).toBe(422);
    const applied = await upload(bytes, `?confirm=${dry.body.planHash}`);
    expect(applied.status).toBe(201);
    expect(applied.body.import).toMatchObject({ created: 1, updated: 1, unchanged: 3, retired: 1 });
    const stored = await items();
    expect(stored.find((i) => i.id === "ai-a1")?.data["wrong"]).toEqual(["Boeing 787-9X", "Boeing 787-8", "Boeing 767-200"]);
    expect(stored.find((i) => i.id === "ai-a6")?.data["sourceFile"]).toBe("ai-a99.jpg");
    expect((await sql.query("SELECT status FROM content_items WHERE module = $1 AND id = 'ai-a2'", [MODULE])).rows[0].status).toBe("retired");
  });

  it("PATCH ai-a3's rank (its payload sent back) works, and the next sheet import sees the new rank as a new key: one create and one retire", async () => {
    await upload(fixture);
    const before = (await items()).find((i) => i.id === "ai-a3")!;
    const res = await request(server)
      .patch(`${BASE}/items/ai-a3`)
      .set(staff)
      .send({ version: before.version, rank: "captain", data: before.data });
    expect(res.status).toBe(200);
    expect(res.body.item).toMatchObject({ id: "ai-a3", version: 2, source: "admin" });
    expect((await items()).find((i) => i.id === "ai-a4")?.version).toBe(1);

    const dry = await upload(await resaved(), "?dryRun=true");
    expect(dry.body.counts).toEqual({ created: 1, updated: 0, unchanged: 4, retired: 1 });
    expect(dry.body.requiresConfirm).toBe(true);
    expect(dry.body.retirements).toEqual([expect.objectContaining({ id: "ai-a3" })]);
  });

  it("PATCH refuses an invalid payload (a duplicate answer, 2 wrong answers) and a photographer key: 422, nothing changes", async () => {
    await upload(fixture);
    const patch = (data: unknown) => request(server).patch(`${BASE}/items/ai-a2`).set(staff).send({ version: 1, data });
    expect((await patch({ answer: "A", wrong: ["a", "c", "d"], sourceFile: "ai-a2.jpg" })).status).toBe(422);
    const two = await patch({ answer: "A", wrong: ["b", "c"], sourceFile: "ai-a2.jpg" });
    expect(two.status, JSON.stringify(two.body)).toBe(422);
    expect((await patch({ answer: "A", wrong: ["b", "c", "d"], sourceFile: "ai-a2.jpg", photographer: "P" })).status).toBe(422);
    expect((await items()).find((i) => i.id === "ai-a2")?.version).toBe(1);
  });

  it("PATCH refuses any change to the client payload, a blank file name included (422 client_answer_not_editable), nothing changes", async () => {
    await upload(fixture);
    const stored = (await items()).find((i) => i.id === "ai-a2")!.data as Record<string, unknown>;
    for (const change of [{ sourceFile: "" }, { sourceFile: "   " }, { answer: "Boeing 787 Dreamliner" }, { wrong: ["Other One", "Other Two", "Other Three"] }, { family: "X" }, { engineCount: 3 }]) {
      const res = await request(server).patch(`${BASE}/items/ai-a2`).set(staff).send({ version: 1, data: { ...stored, ...change } });
      expect(res.status, JSON.stringify(change)).toBe(422);
      expect(res.body.error.code).toBe("client_answer_not_editable");
    }
    expect((await items()).find((i) => i.id === "ai-a2")?.version).toBe(1);
  });

  it("export round-trips (3, 4 and 5 wrong answers, a null engine count, a blank category): re-importing it is all unchanged; one Rank cell is one update; a new id in sequence is created", async () => {
    await upload(fixture);
    const sheet = (await readFirstSheet(await exportBytes())) as TestCell[][];
    expect(sheet[0]).toEqual([...IDENTIFIER_EXPORT_HEADER, "Media Id"]);
    expect(sheet.slice(1).map((r) => r[0])).toEqual(FIXTURE_IDS);
    expect(sheet[2]?.slice(3, 14)).toEqual(["Boeing 787", "Boeing 767", "Airbus A330", "Boeing 757", null, null, "ai-a2.jpg", null, null, null, null]); // 3 wrong, null count, blank category

    const same = await upload(await xlsx(sheet));
    expect(same.body.import).toMatchObject({ created: 0, updated: 0, unchanged: 5, retired: 0 });

    const edited = sheet.map((r) => [...r]);
    (edited[2] as TestCell[])[2] = "Chief Pilot"; // ai-a2 Rank (answers are client content)
    edited.push(["ai-a6", null, "Trainee", "Boeing 737", "Airbus A320", "Airbus A321", "Boeing 757", null, null, "ai-a40.jpg", "", "", "", "", "approved", null]);
    const res = await upload(await xlsx(edited));
    expect(res.status).toBe(201);
    expect(res.body.import).toMatchObject({ created: 1, updated: 1, unchanged: 4 });
    expect((await items()).map((i) => i.id).sort()).toEqual([...FIXTURE_IDS, "ai-a6"]);
  });

  it("trip-coverage answers for identifier (capped): 10 Flights at every rank, distinct photos at the own and lower ranks", async () => {
    await upload(fixture);
    const res = await coverage();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ module: MODULE, policy: "capped" });
    // trainee: ai-a2, ai-a3 (a11.jpg), ai-a5 (a23.jpg) = 3 photos; captain adds ai-a1 = 4; chief pilot adds ai-a4, a second question on a11.jpg (still 4)
    const ranks = res.body.ranks as { rank: string; flights: number; distinct: number; constraintHeld: boolean }[];
    expect(Object.fromEntries(ranks.map((r) => [r.rank, r.distinct]))).toEqual({ trainee: 3, "first-officer": 3, captain: 4, "check-airman": 4, "chief-pilot": 4 });
    expect(ranks.map((r) => [r.flights, r.constraintHeld])).toEqual(Array.from({ length: 5 }, () => [10, true]));
  });

  it("release routes still refuse identifier (they are Military-only): 404 not_found", async () => {
    await upload(fixture);
    const list = await request(server).get(`${BASE}/releases`).set(staff);
    expect(list.status).toBe(404);
    expect(list.body.error.code).toBe("not_found");
    const create = await request(server).post(`${BASE}/releases`).set(staff).send({ itemIds: ["ai-a1"], basis: "x", previewed: true });
    expect(create.status).toBe(404);
    expect((await request(server).post(`${BASE}/releases/1/activate`).set(staff).send({ expectedPointerVersion: 0 })).status).toBe(404);
    expect((await request(server).post(`${BASE}/releases/restore`).set(staff).send({ expectedPointerVersion: 0 })).status).toBe(404);
  });

  it("another module is untouched, and a module with no mapping is still 404", async () => {
    await upload(fixture);
    expect((await request(server).get("/v1/admin/content/aircraft-identifier-military/items").set(staff)).body).toEqual({ items: [] });
    expect((await request(server).get("/v1/admin/content/no-such-module/items").set(staff)).status).toBe(404);
  });
});
