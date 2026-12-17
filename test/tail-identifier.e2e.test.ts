import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { XLSX_MIME } from "../src/content/xlsx.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { seedAdmins } from "./roles-helpers.js";
import { emulatorToken } from "./tokens.js";
import { xlsx } from "./fixtures.js";
import type { TestCell } from "./fixtures.js";

// Tail Identifier import/export end to end (12-17 layout). Rows are built in memory, no binary fixture.

const MODULE = "tail-identifier";
const BASE = `/v1/admin/content/${MODULE}`;
const staff = { Authorization: `Bearer ${emulatorToken("staff")}` };
const nonStaff = { Authorization: `Bearer ${emulatorToken("player-1")}` };

const HEADER: TestCell[] = [null, "Rank", "Correct Answer", "Incorrect Answer 1", "Incorrect Answer 2", "Incorrect Answer 3", "File Name", "Image Status", "Original File Name", "Source", "Photographer"];
const RANKS = ["Trainee", "First Officer", "Captain", "Check Airman", "Chief Pilot"];
const row = (n: number, over: Partial<Record<"rank" | "answer" | "file", TestCell>> = {}): TestCell[] => [
  null, over.rank ?? RANKS[n % 5] ?? "Trainee", over.answer ?? `Airline ${n}`, `W${n}a`, `W${n}b`, `W${n}c`, "file" in over ? (over.file as TestCell) : `TI_${n}.jpg`, "Copied", null, "TI 1", `Photographer ${n}`,
];
const sheet = (rows: TestCell[][], title = "Questions") => xlsx([[null], [null, "Tail Identifier"], [null, title], [null], HEADER, ...rows]);
const rowsOf = (count: number) => Array.from({ length: count }, (_, i) => row(i + 1));

let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let sql: pg.Pool;

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await seedAdmins(sql, "staff");
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();
});

afterAll(async () => {
  await sql.query("DELETE FROM content_items WHERE module = $1", [MODULE]);
  await app.close();
  await sql.end();
});

beforeEach(async () => {
  await sql.query("DELETE FROM content_items WHERE module = $1", [MODULE]);
  await sql.query("DELETE FROM content_imports WHERE module = $1", [MODULE]);
  await frozenDelete(sql, "admin_audit");
});

const upload = (bytes: Buffer, query = "") => request(server).post(`${BASE}/imports${query}`).set(staff).set("Content-Type", XLSX_MIME).send(bytes);
const exportBytes = () =>
  request(server).get(`${BASE}/export`).set(staff).buffer(true).parse((response, done) => {
    const chunks: Buffer[] = [];
    response.on("data", (chunk: Buffer) => chunks.push(chunk));
    response.on("end", () => done(null, Buffer.concat(chunks)));
  });

describe("Tail Identifier import", () => {
  it("is 200 (no longer 404), creates ti-a1.. in sheet order, leaves out photo-less rows with a warning; non-staff is 403", async () => {
    const bytes = await sheet([...rowsOf(3), row(4, { file: null }), row(5)]);
    const dry = await upload(bytes, "?dryRun=true");
    expect(dry.status).toBe(200);
    expect(dry.body.counts).toMatchObject({ created: 4, updated: 0, unchanged: 0, retired: 0 });
    expect(dry.body.warnings).toHaveLength(1);
    expect((await sql.query("SELECT COUNT(*)::int AS n FROM content_items WHERE module = $1", [MODULE])).rows[0].n).toBe(0);
    expect((await upload(bytes)).status).toBe(201);
    const items = (await request(server).get(`${BASE}/items`).set(staff)).body.items as { id: string; data: { answer: string } }[];
    expect(items.map((i) => i.id).sort((a, b) => a.localeCompare(b, "en", { numeric: true }))).toEqual(["ti-a1", "ti-a2", "ti-a3", "ti-a4"]);
    expect(items.find((i) => i.id === "ti-a4")?.data.answer).toBe("Airline 5");
    expect((await request(server).get(`${BASE}/items`).set(nonStaff)).status).toBe(403);
  });

  it("the same sheet again is all unchanged and needs no confirm", async () => {
    await upload(await sheet(rowsOf(6)));
    const again = await upload(await sheet(rowsOf(6), "Questions again"), "?dryRun=true"); // other bytes, same rows
    expect(again.body.counts).toMatchObject({ created: 0, updated: 0, unchanged: 6, retired: 0 });
    expect(again.body.requiresConfirm).toBe(false);
  });

  it("an added row creates, a changed row updates, a dropped row retires (confirm needed)", async () => {
    await upload(await sheet(rowsOf(4)));
    const changed = [row(1, { answer: "Renamed" }), row(2), row(3), row(5)]; // row 4 dropped, row 5 added
    const dry = await upload(await sheet(changed), "?dryRun=true");
    expect(dry.body.counts).toMatchObject({ created: 1, updated: 1, unchanged: 2, retired: 1 });
    expect(dry.body.requiresConfirm).toBe(true);
    expect((await upload(await sheet(changed))).status).toBe(422);
    expect((await upload(await sheet(changed), `?confirm=${dry.body.planHash}`)).status).toBe(201);
    const rows = (await sql.query("SELECT id, status, data->>'answer' AS answer FROM content_items WHERE module = $1", [MODULE])).rows as { id: string; status: string; answer: string }[];
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get("ti-a1")).toMatchObject({ status: "approved", answer: "Renamed" });
    expect(byId.get("ti-a4")?.status).toBe("retired");
    expect(byId.get("ti-a5")).toMatchObject({ status: "approved", answer: "Airline 5" });
  });

  it("the export reads back as an unchanged admin export, in the client's column wording", async () => {
    await upload(await sheet(rowsOf(5)));
    const exported = await exportBytes();
    expect(exported.status).toBe(200);
    const back = await upload(exported.body as Buffer, "?dryRun=true");
    expect(back.status).toBe(200);
    expect(back.body.counts).toMatchObject({ created: 0, updated: 0, unchanged: 5, retired: 0 });
    expect(back.body.requiresConfirm).toBe(false);
  });
});
