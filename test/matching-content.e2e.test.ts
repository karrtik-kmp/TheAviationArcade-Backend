import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { ATC_MATCH_CLIENT_HEADER, CALL_SIGN_MATCH_CLIENT_HEADER } from "../src/content/modules/matching.js";
import { XLSX_MIME } from "../src/content/xlsx.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { xlsx } from "./fixtures.js";
import type { TestCell } from "./fixtures.js";
import { atcClientRow, callSignClientRow } from "./matching-rows.js";
import { seedAdmins } from "./roles-helpers.js";
import { emulatorToken } from "./tokens.js";

// ATC Match and Call Sign Match content over HTTP (docs/plans/server-dealt-matching.md section 5, G9, G11): the client masters' sizes
// (ATC 6,000 rounds = a 6,001-row sheet, Call Sign 3,750 = 3,751 rows) with synthetic FIXTURE text. The ATC tests run in order on one import.

const ATC = "/v1/admin/content/atc-match";
const CS = "/v1/admin/content/call-sign-match";
const staff = { Authorization: `Bearer ${emulatorToken("staff")}` };
const ATC_PER_RANK = [750, 2000, 1500, 750, 1000];
const CS_PER_RANK = [750, 750, 750, 750, 750];
const RANKS = ["trainee", "first-officer", "captain", "check-airman", "chief-pilot"];
/** The full-update re-import (G11) must finish inside this; a reverse proxy cuts a request off at about a minute. */
const BUDGET_MS = 20_000;

let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let sql: pg.Pool;

const clean = async () => {
  await sql.query("DELETE FROM content_items WHERE module IN ('atc-match', 'call-sign-match')");
  await sql.query("DELETE FROM content_imports WHERE module IN ('atc-match', 'call-sign-match')");
};
beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await seedAdmins(sql, "staff");
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();
  await clean();
  await frozenDelete(sql, "admin_audit");
});
afterAll(async () => {
  await clean();
  await app.close();
  await sql.end();
});

type Item = { id: string; version: number; rank: string; status: string; data: { pairs: { left: string; right: string }[] } };
const upload = (base: string, bytes: Buffer, query = "") => request(server).post(`${base}/imports${query}`).set(staff).set("Content-Type", XLSX_MIME).send(bytes);
const items = async (base: string) => (await request(server).get(`${base}/items`).set(staff)).body.items as Item[];
const patch = (base: string, id: string, body: object) => request(server).patch(`${base}/items/${id}`).set(staff).send(body);
const post = (base: string, id: string, action: "retire" | "restore", version: number) =>
  request(server).post(`${base}/items/${id}/${action}`).set(staff).send({ version });
const exported = (base: string) =>
  request(server)
    .get(`${base}/export`)
    .set(staff)
    .buffer(true)
    .parse((response, done) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => done(null, Buffer.concat(chunks)));
    });

/** Rows of one sheet, in rank order. `tag` changes the text of every pair (a full update). */
function atcRows(count: number[], tag = ""): TestCell[][] {
  const rows: TestCell[][] = [[...ATC_MATCH_CLIENT_HEADER]];
  count.forEach((n, r) => {
    for (let k = 1; k <= n; k++) {
      const row = atcClientRow(r, k);
      rows.push(tag ? row.map((cell, i) => (i >= 5 && i % 2 === 0 ? `${String(cell)} ${tag}` : cell)) : row);
    }
  });
  return rows;
}
function callSignRows(): TestCell[][] {
  const rows: TestCell[][] = [[...CALL_SIGN_MATCH_CLIENT_HEADER]];
  CS_PER_RANK.forEach((n, r) => {
    for (let k = 1; k <= n; k++) rows.push(callSignClientRow(r, k));
  });
  return rows;
}

describe("ATC Match content (6,000 rounds)", () => {
  let original: Buffer;
  let updated: Buffer;
  beforeAll(async () => {
    original = await xlsx(atcRows(ATC_PER_RANK));
    updated = await xlsx(atcRows(ATC_PER_RANK, "EDITED"));
  });

  it("dry run plans 6,000 creates and stores nothing; apply with the plan hash stores them approved at the right ranks", async () => {
    const dry = await upload(ATC, original, "?dryRun=true");
    expect(dry.status).toBe(200);
    expect(dry.body.kind).toBe("client_sheet");
    expect(dry.body.counts).toEqual({ created: 6000, updated: 0, unchanged: 0, retired: 0 });
    expect((await sql.query("SELECT COUNT(*)::int AS n FROM content_items WHERE module = 'atc-match'")).rows[0].n).toBe(0);

    const res = await upload(ATC, original, `?confirm=${dry.body.planHash}`);
    expect(res.status).toBe(201);
    expect(res.body.import.created).toBe(6000);
    const stored = await items(ATC);
    expect(stored).toHaveLength(6000);
    expect(stored.every((i) => i.status === "approved" && i.version === 1 && i.data.pairs.length === 5)).toBe(true);
    RANKS.forEach((rank, r) => expect(stored.filter((i) => i.rank === rank), rank).toHaveLength(ATC_PER_RANK[r] as number));
    expect(stored.find((i) => i.id === "ATM-TR-0001")?.data.pairs[0]).toEqual({ left: "FIXTURE Airport 1-1", right: "AAF" });
  }, 60_000);

  it("an admin export re-imports as all unchanged; trip-coverage stays 404 for the module", async () => {
    const out = await exported(ATC);
    expect(out.status).toBe(200);
    const again = await upload(ATC, out.body as Buffer, "?dryRun=true");
    expect(again.status).toBe(200);
    expect(again.body.kind).toBe("admin_export");
    expect(again.body.counts).toEqual({ created: 0, updated: 0, unchanged: 6000, retired: 0 });
    expect((await request(server).post(`${ATC}/trip-coverage`).set(staff).send({})).status).toBe(404);
  }, 60_000);

  it("a re-import with changed text asks for confirmation, and a FULL update of 6,000 rounds finishes within the request budget (G11)", async () => {
    const missing = await upload(ATC, updated);
    expect(missing.status).toBe(422);
    expect(missing.body.error.message).toContain("dryRun=true");
    expect((await items(ATC)).every((i) => i.version === 1)).toBe(true);

    const dry = await upload(ATC, updated, "?dryRun=true");
    expect(dry.body.counts).toEqual({ created: 0, updated: 6000, unchanged: 0, retired: 0 });
    expect(dry.body.requiresConfirm).toBe(true);

    const started = Date.now();
    const res = await upload(ATC, updated, `?confirm=${dry.body.planHash}`);
    const took = Date.now() - started;
    console.log(`ATC full-update re-import (6,000 updates): ${took} ms`);
    expect(res.status).toBe(201);
    expect(res.body.import).toMatchObject({ created: 0, updated: 6000, unchanged: 0, retired: 0 });
    expect(took).toBeLessThan(BUDGET_MS);
    const after = await items(ATC);
    expect(after.every((i) => i.version === 2)).toBe(true);
    expect(after.find((i) => i.id === "ATM-TR-0001")?.data.pairs[0]?.left).toBe("FIXTURE Airport 1-1 EDITED");
  }, 90_000);

  it("G9: a rank edit is allowed and the id prefix may then mismatch the rank; retire and restore round-trip", async () => {
    const edited = await patch(ATC, "ATM-TR-0001", { version: 2, rank: "first-officer" });
    expect(edited.status).toBe(200);
    const row = (await items(ATC)).find((i) => i.id === "ATM-TR-0001") as Item;
    expect([row.rank, row.version]).toEqual(["first-officer", 3]); // ATM-TR names Trainee, the rank now says First Officer
    const back = await patch(ATC, "ATM-TR-0001", { version: 3, rank: "trainee" });
    expect(back.status).toBe(200);

    const retired = await post(ATC, "ATM-TR-0001", "retire", 4);
    expect(retired.status).toBe(200);
    expect(((await items(ATC)).find((i) => i.id === "ATM-TR-0001") as Item).status).toBe("retired");
    const restored = await post(ATC, "ATM-TR-0001", "restore", 5);
    expect(restored.status).toBe(200);
    expect(((await items(ATC)).find((i) => i.id === "ATM-TR-0001") as Item).status).toBe("approved");
  }, 60_000);

  it("a partial sheet retires the rest (needs confirm)", async () => {
    const partial = await xlsx(atcRows(ATC_PER_RANK, "EDITED").slice(0, -10)); // the last ten Chief Pilot rounds are left out
    const dry = await upload(ATC, partial, "?dryRun=true");
    expect(dry.body.counts).toEqual({ created: 0, updated: 0, unchanged: 5990, retired: 10 });
    expect(dry.body.requiresConfirm).toBe(true);
    expect((await upload(ATC, partial)).status).toBe(422);
    const res = await upload(ATC, partial, `?confirm=${dry.body.planHash}`);
    expect(res.status).toBe(201);
    const stored = await items(ATC);
    expect(stored.filter((i) => i.status === "retired").map((i) => i.id).sort()).toEqual(
      Array.from({ length: 10 }, (_, i) => `ATM-CP-${String(991 + i).padStart(4, "0")}`),
    );
  }, 60_000);
});

describe("Call Sign Match content (3,750 rounds)", () => {
  it("imports a 3,751-row sheet (dry run, then apply with the plan hash): 750 per rank, left = callsign, right = airline", async () => {
    const sheet = await xlsx(callSignRows());
    const dry = await upload(CS, sheet, "?dryRun=true");
    expect(dry.status).toBe(200);
    expect(dry.body.counts).toEqual({ created: 3750, updated: 0, unchanged: 0, retired: 0 });
    const res = await upload(CS, sheet, `?confirm=${dry.body.planHash}`);
    expect(res.status).toBe(201);
    const stored = await items(CS);
    expect(stored).toHaveLength(3750);
    RANKS.forEach((rank) => expect(stored.filter((i) => i.rank === rank), rank).toHaveLength(750));
    expect(stored.find((i) => i.id === "CSM-TRN-0001")?.data.pairs[0]).toEqual({ left: "FIXTURE CS 1-1", right: "FIXTURE Airline 1-1" });

    const out = await exported(CS);
    expect(out.status).toBe(200);
    const again = await upload(CS, out.body as Buffer, "?dryRun=true");
    expect(again.body.counts).toEqual({ created: 0, updated: 0, unchanged: 3750, retired: 0 });
    expect((await request(server).post(`${CS}/trip-coverage`).set(staff).send({})).status).toBe(404);
  }, 60_000);
});
