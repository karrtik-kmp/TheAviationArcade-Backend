import { existsSync, readFileSync } from "node:fs";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { militaryMapping } from "../src/content/modules/military.js";
import { XLSX_MIME, readFirstSheet } from "../src/content/xlsx.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { xlsx } from "./fixtures.js";
import { seedAdmins } from "./roles-helpers.js";
import { emulatorToken } from "./tokens.js";

// Josh's 12-17 Military sheet imported over the content dev holds today (the 10-26 import, mil-a1..a31): the pinned ids make the
// one-off operator command unnecessary. Client files are read only; the test skips when they are absent.

const MODULE = "aircraft-identifier-military";
const IMPORTS = `/v1/admin/content/${MODULE}/imports`;
const staff = { Authorization: `Bearer ${emulatorToken("staff")}` };
const DOCS = new URL("../../docs/Airplane Games/", import.meta.url);
const SHEET_10_26 = new URL("../../docs/Military Airplane Identifier v1.xlsx", import.meta.url);
const SHEET_12_17 = new URL(
  "2026-12-17/Airplane Games Game Files - Military Airplane Identifier/Military Airplane Identifier - Master Questions.xlsx",
  DOCS,
);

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
  await app?.close();
  await sql?.end();
});
beforeEach(async () => {
  await sql.query("DELETE FROM content_items");
  await sql.query("DELETE FROM content_imports");
  await frozenDelete(sql, "admin_audit");
});

const upload = (bytes: Buffer, query = "") => request(server).post(`${IMPORTS}${query}`).set(staff).set("Content-Type", XLSX_MIME).send(bytes);
const row = async (id: string) => (await sql.query("SELECT status, card_key, data FROM content_items WHERE module = $1 AND id = $2", [MODULE, id])).rows[0];

describe.skipIf(!existsSync(SHEET_12_17) || !existsSync(SHEET_10_26))("Military 12-17 import over the 10-26 content", () => {
  it("mil-a5 becomes the C-17 in place, mil-a7 is the one retirement and keeps its card key, mil-a32/a33 are created by pin, no answer moves, a re-run is unchanged", async () => {
    // The state on dev: the 10-26 sheet's rows as mil-a<sheet row - 3> (an admin-export sheet creates them without a confirm).
    const old = militaryMapping.parse(await readFirstSheet(readFileSync(SHEET_10_26)));
    const seeded = militaryMapping
      .exportRows(old.rows.map((r) => ({ id: `mil-a${r.row - 3}`, rank: r.rank, status: "approved" as const, version: 1, data: r.data })))
      .map((cells, i) => (i === 0 ? cells : [cells[0] as string, "", ...cells.slice(2)])); // no Version: these ids are new

    const seed = await upload(await xlsx(seeded));
    expect(seed.status, JSON.stringify(seed.body).slice(0, 500)).toBe(201);
    const before = Object.fromEntries(await Promise.all(["mil-a5", "mil-a7"].map(async (id) => [id, await row(id)] as const)));
    expect(before["mil-a7"].data.answer).toBe("Rockwell B-1B Lancer");
    expect(before["mil-a5"].data.answer).toBe("Boeing C-17 Globemaster III");

    const bytes = readFileSync(SHEET_12_17);
    const dry = await upload(bytes, "?dryRun=true");
    expect(dry.status).toBe(200);
    expect(dry.body.retirements.map((r: { id: string }) => r.id)).toEqual(["mil-a7"]);
    expect(dry.body.requiresConfirm).toBe(true);
    expect((await upload(bytes)).status).toBe(422); // unconfirmed
    const done = await upload(bytes, `?confirm=${dry.body.planHash}`);
    expect(done.status).toBe(201);
    expect(done.body.import).toMatchObject({ retired: 1, created: 164 });

    const a5 = await row("mil-a5");
    expect(a5.data).toMatchObject({ answer: "Boeing C-17 Globemaster III", sourceFile: "MAI_BOEING_C-17_GLOBEMASTER_III_10232026_001.jpg" });
    expect(a5.card_key).toBe(before["mil-a5"].card_key);
    const a7 = await row("mil-a7");
    expect(a7).toMatchObject({ status: "retired", card_key: before["mil-a7"].card_key });
    expect(a7.data).toEqual(before["mil-a7"].data); // untouched
    expect(await row("mil-a32")).toMatchObject({ status: "approved", data: { answer: "Sikorsky UH-60 Black Hawk" } });
    expect(await row("mil-a33")).toMatchObject({ status: "approved", data: { answer: "Lockheed C-130 Hercules" } });
    expect(await row("mil-a34")).toBeDefined();
    expect((await sql.query("SELECT count(*)::int AS n FROM content_items WHERE module = $1 AND status = 'retired'", [MODULE])).rows[0].n).toBe(1);
    expect((await sql.query("SELECT count(*)::int AS n FROM content_items WHERE module = $1", [MODULE])).rows[0].n).toBe(195);
    // No answer moved to another id: every old item (except mil-a7) kept its answer.
    for (const r of old.rows) {
      const id = `mil-a${r.row - 3}`;
      if (id !== "mil-a7") expect((await row(id)).data.answer, id).toBe((r.data as { answer: string }).answer);
    }

    // The same bytes replay (the planner-level "all 194 unchanged" re-run is in military-mapping.test.ts); nothing moved.
    expect((await upload(bytes, "?dryRun=true")).body).toMatchObject({ replay: true });
  });
});
