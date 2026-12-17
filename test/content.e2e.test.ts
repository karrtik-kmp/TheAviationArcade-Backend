import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { sanitiseFileName } from "../src/content/content.controller.js";
import { compareIds } from "../src/content/content-modules.js";
import { XLSX_MIME, readFirstSheet } from "../src/content/xlsx.js";
import { DEALER_POOLS } from "../src/rules/dealer-fixture.js";
import { RANKS } from "../src/rules/ranks.js";
import { BLOB_STORE, StorageRequestError } from "../src/storage/blob-store.js";
import { MemoryBlobStore } from "../src/storage/memory-blob-store.js";
import { CLIENT_HEADER, clientRow, clientSheet, xlsx } from "./fixtures.js";
import type { TestCell } from "./fixtures.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { seedAdmins } from "./roles-helpers.js";
import { unfinishedUpload as sharedUnfinishedUpload } from "./upload-helpers.js";
import { emulatorToken } from "./tokens.js";

// Phase 5.0 admin content store: admin gate, import/export semantics, idempotency, storage failure.
// The "staff" uid holds an active admin row in account_roles (seeded below; Backend ADR-0002). Role rules: roles.e2e.test.ts.

const MODULE = "aircraft-identifier-military";
const STAFF_PRINCIPAL = "firebase:demo-airplane-games:staff";
const IMPORTS = `/v1/admin/content/${MODULE}/imports`;
const ITEMS = `/v1/admin/content/${MODULE}/items`;
const EXPORT = `/v1/admin/content/${MODULE}/export`;
const COVERAGE = `/v1/admin/content/${MODULE}/trip-coverage`;

const staff = { Authorization: `Bearer ${emulatorToken("staff")}` };
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

const apps: NestExpressApplication[] = [];
const savedEnv = { ...process.env };
let sql: pg.Pool;

async function buildApp(env: Record<string, string> = {}) {
  Object.assign(process.env, env);
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  apps.push(app);
  return { app, server: app.getHttpServer(), blobs: app.get<MemoryBlobStore>(BLOB_STORE) };
}

let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let blobs: MemoryBlobStore;

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  // Admin access comes from account_roles only (Backend ADR-0002).
  await seedAdmins(sql, "staff");
  ({ server, blobs } = await buildApp());
});

afterAll(async () => {
  await sql.end();
});

beforeEach(async () => {
  // The e2e database is shared across runs: start each test from no content.
  await sql.query("DELETE FROM content_items");
  await sql.query("DELETE FROM content_imports");
  await frozenDelete(sql, "admin_audit");
  blobs.clear();
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

afterAll(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const upload = (bytes: Buffer, query = "", headers: Record<string, string> = staff, target = server) =>
  request(target).post(`${IMPORTS}${query}`).set(headers).set("Content-Type", XLSX_MIME).send(bytes);

async function download(headers = staff, target = server): Promise<{ bytes: Buffer; res: request.Response }> {
  const res = await request(target)
    .get(EXPORT)
    .set(headers)
    .buffer(true)
    .parse((response, done) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => done(null, Buffer.concat(chunks)));
    });
  return { bytes: res.body as Buffer, res };
}

const count = async (table: string) => (await sql.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${table}`)).rows[0]?.n;

/** Export rows as TestCells (header first), ready to edit and re-upload. */
/** An admin-export data row in the current export layout (Rank, five Incorrect Answer columns, File Name, Photographer) for client row n. */
function adminRow(id: string, n: number): TestCell[] {
  const c = clientRow(n);
  return [id, null, c[0] ?? null, c[1] ?? null, c[2] ?? null, c[3] ?? null, c[4] ?? null, null, null, c[5] ?? null, c[6] ?? null];
}
async function exportedRows(): Promise<TestCell[][]> {
  const { bytes } = await download();
  return (await readFirstSheet(bytes)) as TestCell[][];
}

/** Another Level for an export row (column 2), so an edited export changes only the rank. */
const otherLevel = (level: unknown) => (level === "Chief Pilot" ? "Captain" : "Chief Pilot");

describe("staff gate", () => {
  const routes = [
    ["get", "/v1/admin/me"],
    ["get", ITEMS],
    ["get", EXPORT],
    ["post", IMPORTS],
    ["post", COVERAGE],
  ] as const;

  it("no token is 401 first, on every admin route", async () => {
    for (const [method, path] of routes) {
      const res = await request(server)[method](path);
      expect(res.status, `${method} ${path}`).toBe(401);
      expect(res.body.error.code).toBe("unauthorized");
      expect(res.headers["www-authenticate"]).toBe("Bearer");
    }
    expect((await request(server).get("/v1/admin/me").set("Authorization", "Bearer garbage")).status).toBe(401);
  });

  it("a signed-in caller with no role is 403 forbidden 'Requires the admin role.'", async () => {
    const caller = bearer(emulatorToken(`uid-${randomUUID()}`));
    for (const [method, path] of routes) {
      const res = await request(server)[method](path).set(caller);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.body.error).toMatchObject({ code: "forbidden", message: "Requires the admin role." });
    }
    // Importing is refused before the file is looked at: nothing stored, nothing written.
    const res = await upload(await clientSheet(), "", caller);
    expect(res.status).toBe(403);
    expect(await count("content_imports")).toBe(0);
    expect(blobs.size).toBe(0);
  });

  it("an active admin whose email is not verified is 403", async () => {
    const res = await request(server)
      .get("/v1/admin/me")
      .set(bearer(emulatorToken("staff", "demo-airplane-games", "password", { emailVerified: false })));
    expect(res.status).toBe(403);
  });

  it("a token with no email claim is 403, and a client-chosen role or header grants nothing", async () => {
    const noEmail = bearer(emulatorToken("staff", "demo-airplane-games", "password", { email: null }));
    expect((await request(server).get("/v1/admin/me").set(noEmail)).status).toBe(403);
    const res = await request(server)
      .get("/v1/admin/me")
      .set(bearer(emulatorToken(`uid-${randomUUID()}`)))
      .set("X-Role", "admin")
      .set("X-Staff-Email", "staff@sites.test")
      .query({ role: "admin", email: "staff@sites.test" });
    expect(res.status).toBe(403);
  });

  it("the email address grants nothing: a former allowlist address without a role row is 403 (Google sign-in too)", async () => {
    const res = await request(server)
      .get("/v1/admin/me")
      .set(bearer(emulatorToken(`uid-${randomUUID()}`, "demo-airplane-games", "google.com", { email: "staff@sites.test" })));
    expect(res.status).toBe(403);
  });

  it("an active verified admin gets { principal, staff: true, roles } and needs no player row", async () => {
    const res = await request(server).get("/v1/admin/me").set(staff);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ principal: STAFF_PRINCIPAL, staff: true, roles: ["admin"] });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect((await sql.query("SELECT 1 FROM players WHERE id = $1", [STAFF_PRINCIPAL])).rowCount).toBe(0);
  });

  it("the client version gate does not apply to /v1/admin/*", async () => {
    const gated = await buildApp({ MIN_CLIENT_BUILD: "100" });
    const control = await request(gated.server).get("/v1/me/progress").set(staff);
    expect(control.status).toBe(426);
    for (const [method, path] of routes.filter(([, path]) => path !== IMPORTS)) {
      const res = await request(gated.server)[method](path).set(staff);
      expect(res.status, `${method} ${path}`).toBe(200);
    }
    expect((await upload(await clientSheet(2), "?dryRun=true", staff, gated.server)).status).toBe(200);
  });
});

describe("import validation", () => {
  it("an unknown module is 404 not_found", async () => {
    for (const module of ["bogus"]) {
      for (const [method, suffix] of [["post", "imports"], ["get", "items"], ["get", "export"]] as const) {
        const call = request(server)[method](`/v1/admin/content/${module}/${suffix}`).set(staff);
        const res = await (method === "post" ? call.set("Content-Type", XLSX_MIME).send(await clientSheet(1)) : call);
        expect(res.status, `${module} ${suffix}`).toBe(404);
        expect(res.body.error.code).toBe("not_found");
      }
    }
  });

  it("anything but an xlsx body is 400 invalid_request", async () => {
    const json = await request(server).post(IMPORTS).set(staff).send({ hello: "world" });
    expect(json.status).toBe(400);
    expect(json.body.error.code).toBe("invalid_request");
    const noBody = await request(server).post(IMPORTS).set(staff).set("Content-Type", XLSX_MIME);
    expect(noBody.status).toBe(400);
    const garbage = await upload(Buffer.from("this is not a spreadsheet"));
    expect(garbage.status).toBe(400);
    expect(garbage.body.error.code).toBe("invalid_request");
    const wrongType = await request(server).post(IMPORTS).set(staff).set("Content-Type", "text/csv").send("a,b");
    expect(wrongType.status).toBe(400);
  });

  it("an upload over 5 MB is 413, and the 16 KB JSON limit still holds elsewhere", async () => {
    const big = await upload(Buffer.alloc(5 * 1024 * 1024 + 1, 1));
    expect(big.status).toBe(413);
    expect(big.body.error.code).toBe("invalid_request");
    const json = await request(server).post("/v1/rounds").set(staff).send({ module: "atc-match", pad: "x".repeat(20_000) });
    expect(json.status).toBe(413);
    // The raw parser is not mounted anywhere else.
    const elsewhere = await request(server).post("/v1/rounds").set(staff).set("Content-Type", XLSX_MIME).send(Buffer.alloc(100));
    expect(elsewhere.status).toBe(400);
  });

  it("an anonymous upload is refused as 401 without the body being read", async () => {
    const res = await request(server).post(IMPORTS).set("Content-Type", XLSX_MIME).send(await clientSheet(1));
    expect(res.status).toBe(401);
  });

  it("dryRun must be exactly true or false, and no other query is accepted", async () => {
    const bytes = await clientSheet(2);
    expect((await upload(bytes, "?dryRun=maybe")).status).toBe(400);
    expect((await upload(bytes, "?dryRun=true&dryRun=false")).status).toBe(400);
    expect((await upload(bytes, "?force=true")).status).toBe(400);
    expect((await upload(bytes, "?confirm=not-a-hash")).status).toBe(400);
    expect((await upload(bytes, `?dryRun=true&confirm=${"a".repeat(64)}`)).status).toBe(400);
    expect((await upload(bytes, "?dryRun=false")).status).toBe(201);
  });

  it("a zip bomb is 400 'too large when unpacked' and writes nothing", async () => {
    const { zipSync } = await import("fflate");
    const bomb = Buffer.from(zipSync({ "xl/worksheets/sheet1.xml": new Uint8Array(60 * 1024 * 1024) }, { level: 9 }));
    const res = await upload(bomb);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe("Spreadsheet is too large when unpacked.");
    expect(await count("content_imports")).toBe(0);
  });

  it("sanitises the uploaded file name", () => {
    expect(sanitiseFileName("../../etc/Military v1.xlsx")).toBe("Military v1.xlsx");
    expect(sanitiseFileName("C:\\Users\\me\\sheet?.xlsx")).toBe("sheet_.xlsx");
    expect(sanitiseFileName("<script>alert(1)</script>.xlsx")).toBe("script_.xlsx");
    expect(sanitiseFileName(undefined)).toBe("import.xlsx");
    expect(sanitiseFileName("   ")).toBe("import.xlsx");
    expect(sanitiseFileName("x".repeat(300)).length).toBe(200);
  });
});

describe("import, replay and listing", () => {
  it("dryRun plans 31 creates with the warnings and writes and stores nothing", async () => {
    const res = await upload(await clientSheet(31), "?dryRun=true");
    expect(res.status).toBe(200);
    expect(res.body.dryRun).toBe(true);
    expect(res.body.counts).toEqual({ created: 31, updated: 0, unchanged: 0, retired: 0 });
    expect(res.body).toMatchObject({ kind: "client_sheet", requiresConfirm: false, retirements: [] });
    expect(res.body.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(res.body.rows).toHaveLength(31);
    expect(res.body.rows[0]).toEqual({ row: 4, id: "mil-a1", action: "create" });
    expect(res.body.warnings.map((w: { row: number }) => w.row)).toEqual([35, 36]);
    expect(await count("content_items")).toBe(0);
    expect(await count("content_imports")).toBe(0);
    expect(await count("admin_audit")).toBe(0);
    expect(blobs.size).toBe(0);
  });

  it("applies: 201 summary, original bytes stored by sha256, approved items, one audit row, no email stored", async () => {
    const bytes = await clientSheet(31);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const res = await upload(bytes).set("X-File-Name", "../Military Airplane Identifier v1.xlsx");
    expect(res.status).toBe(201);
    expect(res.body.replayed).toBe(false);
    expect(res.body.import).toMatchObject({
      module: MODULE,
      fileName: "Military Airplane Identifier v1.xlsx",
      sha256: sha,
      byteSize: bytes.length,
      created: 31,
      updated: 0,
      unchanged: 0,
      retired: 0,
    });
    expect(res.body.warnings).toHaveLength(2);

    const stored = await blobs.get(`imports/${MODULE}/${sha}.xlsx`);
    expect(Buffer.from(stored ?? []).equals(bytes)).toBe(true);
    expect(blobs.contentTypeOf(`imports/${MODULE}/${sha}.xlsx`)).toBe(XLSX_MIME);
    const receipt = (await sql.query("SELECT blob_key, imported_by FROM content_imports")).rows[0];
    expect(receipt).toEqual({ blob_key: `imports/${MODULE}/${sha}.xlsx`, imported_by: STAFF_PRINCIPAL });

    const list = await request(server).get(ITEMS).set(staff);
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(31);
    // Natural order: mil-a2 before mil-a10.
    expect(list.body.items.map((i: { id: string }) => i.id)).toEqual(Array.from({ length: 31 }, (_, i) => `mil-a${i + 1}`));
    expect(list.body.items[0]).toMatchObject({
      id: "mil-a1",
      rank: "trainee",
      status: "approved",
      source: "client_sheet",
      version: 1,
      data: { answer: "Aircraft 1", wrong: ["Wrong 1a", "Wrong 1b", "Wrong 1c"], sourceFile: "MA_test_1.jpg", photographer: "Photographer 1" },
    });
    expect(typeof list.body.items[0].updatedAt).toBe("string");
    expect((await sql.query("SELECT DISTINCT updated_by, import_id FROM content_items")).rows).toEqual([
      { updated_by: STAFF_PRINCIPAL, import_id: res.body.import.id },
    ]);

    const audit = (await sql.query("SELECT actor, action, target, detail FROM admin_audit")).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor: STAFF_PRINCIPAL, action: "content_import", target: MODULE });
    expect(audit[0].detail).toMatchObject({ importId: res.body.import.id, sha256: sha, created: 31 });
    // No email anywhere in what was written.
    const everything = JSON.stringify([
      (await sql.query("SELECT * FROM content_items")).rows,
      (await sql.query("SELECT * FROM content_imports")).rows,
      audit,
    ]);
    expect(everything).not.toContain("@");
  });

  it("identical bytes replay: 200 replayed:true, the same receipt, no new rows", async () => {
    const bytes = await clientSheet(5);
    const first = await upload(bytes);
    const second = await upload(bytes);
    expect(second.status).toBe(200);
    expect(second.body.replayed).toBe(true);
    expect(second.body.import).toEqual(first.body.import);
    expect(await count("content_imports")).toBe(1);
    expect(await count("content_items")).toBe(5);
    expect(await count("admin_audit")).toBe(1);
  });

  it("an empty module lists no items", async () => {
    const list = await request(server).get(ITEMS).set(staff);
    expect(list.body).toEqual({ items: [] });
  });

  it("any row error is 422 import_invalid with the report, and nothing is written or stored", async () => {
    const bytes = await clientSheet(4, (rows) => {
      rows[4] = ["Admiral", "A", "B", "C", "D", "x.jpg", "P"]; // mil-a2: unknown Level
      rows[5] = ["Captain", "Dup", "Dup", "C", "D", "x.jpg", "P"]; // mil-a3: repeated answer
    });
    for (const query of ["", "?dryRun=true"]) {
      const res = await upload(bytes, query);
      expect(res.status, query).toBe(422);
      expect(res.body.error.code).toBe("import_invalid");
      expect(res.body.error.requestId).toBeTruthy();
      const errors = res.body.report.filter((r: { level: string }) => r.level === "error");
      // A client sheet has no ids until the whole file is valid, so errors are located by sheet row.
      expect(errors.map((r: { row: number }) => r.row)).toEqual([5]); // the repeated answer on row 6 leaves that row out with a warning
    }
    expect(await count("content_items")).toBe(0);
    expect(await count("content_imports")).toBe(0);
    expect(blobs.size).toBe(0);
  });

  it("a repeated Id in one file is an error", async () => {
    const bytes = await xlsx([["Id", ...CLIENT_HEADER], ["mil-a1", ...clientRow(1)], ["mil-a1", ...clientRow(2)]]);
    const res = await upload(bytes);
    expect(res.status).toBe(422);
    expect(res.body.report).toEqual([{ row: 3, id: "mil-a1", level: "error", message: "Duplicate id (first used on row 2)." }]);
  });

  it("an Id-column file whose content differs from stored content, without a Version, is a conflict, never an overwrite", async () => {
    await upload(await clientSheet(3));
    const rows = await exportedRows();
    rows[1]![1] = null; // drop the Version of mil-a1 ...
    rows[1]![3] = "Someone Else"; // ... and change it
    const res = await upload(await xlsx(rows));
    expect(res.status).toBe(422);
    expect(res.body.report.filter((r: { level: string }) => r.level === "conflict")).toEqual([
      expect.objectContaining({ row: 2, id: "mil-a1", level: "conflict", message: expect.stringContaining("export, edit and re-import") }),
    ]);
    expect((await sql.query("SELECT data->>'answer' AS a FROM content_items WHERE id = 'mil-a1'")).rows[0].a).toBe("Aircraft 1");
    expect(await count("content_imports")).toBe(1);
  });

  it("no storage configured (BLOB_STORE=none): apply is 503 storage_unavailable with Retry-After, dryRun still works", async () => {
    const none = await buildApp({ BLOB_STORE: "none" });
    const bytes = await clientSheet(3);
    const res = await upload(bytes, "", staff, none.server);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("storage_unavailable");
    expect(res.headers["retry-after"]).toBe("5");
    expect(await count("content_items")).toBe(0);
    expect(await count("content_imports")).toBe(0);
    expect((await upload(bytes, "?dryRun=true", staff, none.server)).status).toBe(200);
  });

  it("a storage refusal that a retry will not fix (Bunny 401/403) is 503 storage_unavailable without Retry-After", async () => {
    const own = await buildApp();
    own.blobs.put = async () => {
      throw new StorageRequestError(403);
    };
    const res = await upload(await clientSheet(3), "", staff, own.server);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("storage_unavailable");
    expect(res.headers["retry-after"]).toBeUndefined();
    expect(await count("content_items")).toBe(0);
    expect(await count("content_imports")).toBe(0);
  });

  it("concurrent identical uploads: exactly one 201; the rest replay (200) or are told to retry (409 import_in_progress)", async () => {
    const bytes = await clientSheet(31);
    const results = await Promise.all(Array.from({ length: 4 }, () => upload(bytes)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 201)) {
      expect([200, 409]).toContain(r.status);
      if (r.status === 409) {
        expect(r.body.error.code).toBe("import_in_progress");
        expect(r.headers["retry-after"]).toBe("2");
      }
    }
    expect(await count("content_imports")).toBe(1);
    expect(await count("content_items")).toBe(31);
    expect(await count("admin_audit")).toBe(1);
  });

  it("concurrent imports of two different files into an empty module: one wins; the other is refused (422 plan or 409 busy); nothing is half-written", async () => {
    const a = await clientSheet(10);
    const b = await clientSheet(10, (rows) => {
      rows[3] = ["Trainee", "Different", "x", "y", "z", "a.jpg", "P"];
    });
    const results = await Promise.all([upload(a), upload(b)]);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect([409, 422]).toContain(results.find((r) => r.status !== 201)?.status);
    expect(await count("content_items")).toBe(10);
    expect(await count("content_imports")).toBe(1);
    const winner = results.find((r) => r.status === 201);
    const stored = (await sql.query("SELECT data->>'answer' AS a FROM content_items WHERE id = 'mil-a1'")).rows[0].a;
    expect(stored).toBe(winner === results[0] ? "Aircraft 1" : "Different");
  });

  it("keeps Unicode intact from sheet to database to export", async () => {
    const bytes = await clientSheet(2, (rows) => {
      rows[3] = ["Captain", "Hartsfield\u2013Jackson \u2014 Atlanta", "Caf\u00e9 \u00dcber", "\u65e5\u672c\u8a9e", "\u00d1and\u00fa", "MA_test_1.jpg", "Zo\u00eb"];
    });
    expect((await upload(bytes)).status).toBe(201);
    const item = (await request(server).get(ITEMS).set(staff)).body.items[0];
    expect(item.data.answer).toBe("Hartsfield\u2013Jackson \u2014 Atlanta");
    const rows = await exportedRows();
    expect(rows[1]?.[3]).toBe("Hartsfield\u2013Jackson \u2014 Atlanta");
    expect(rows[1]?.[10]).toBe("Zo\u00eb");
  });
});

describe("export and round trip", () => {
  it("exports xlsx with the client's columns and wording, natural id order and download headers", async () => {
    await upload(await clientSheet(12));
    const { res } = await download();
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain(XLSX_MIME);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["content-disposition"]).toMatch(new RegExp(`^attachment; filename="${MODULE}-\\d{4}-\\d{2}-\\d{2}\\.xlsx"$`));
    const rows = await exportedRows();
    expect(rows[0]).toEqual(["Id", "Version", "Rank", "Correct Answer", "Incorrect Answer 1", "Incorrect Answer 2", "Incorrect Answer 3", "Incorrect Answer 4", "Incorrect Answer 5", "File Name", "Photographer", "Status", "Media Id"]);
    expect(rows.slice(1).map((r) => r[0])).toEqual(Array.from({ length: 12 }, (_, i) => `mil-a${i + 1}`));
    expect(rows[1]).toEqual(["mil-a1", 1, "Trainee", "Aircraft 1", "Wrong 1a", "Wrong 1b", "Wrong 1c", null, null, "MA_test_1.jpg", "Photographer 1", "approved", null]);
    expect(rows[4]?.[2]).toBe("Check Airman");
    expect(rows[5]?.[2]).toBe("Chief Pilot");
  });

  it("an empty module exports just the header row", async () => {
    const rows = await exportedRows();
    expect(rows).toHaveLength(1);
  });

  it("import -> export -> re-import -> edit one cell -> stale re-import, with replay and conflict rules", async () => {
    const original = await clientSheet(31);
    expect((await upload(original)).status).toBe(201);

    // Re-importing the export changes nothing: every row unchanged (a new receipt, but no writes to items).
    const exported = await download();
    const same = await upload(exported.bytes);
    expect(same.status).toBe(201);
    expect(same.body.import).toMatchObject({ created: 0, updated: 0, unchanged: 31 });
    expect((await sql.query("SELECT COUNT(*)::int AS n FROM content_items WHERE version = 1 AND source = 'client_sheet'")).rows[0].n).toBe(31);

    // The same export bytes again are a replay.
    const replay = await upload(exported.bytes);
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.import.id).toBe(same.body.import.id);

    // Editing an answer cell is refused (client content changes only through the client's sheet; B4 / OI-10).
    const answerEdit = await exportedRows();
    answerEdit[3]![3] = "Edited Answer";
    const refused = await upload(await xlsx(answerEdit));
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe("import_invalid");
    expect(refused.body.report).toEqual([expect.objectContaining({ row: 4, id: "mil-a3", level: "error", message: expect.stringContaining("client_answer_not_editable") })]);
    expect((await sql.query("SELECT data->>'answer' AS a, version FROM content_items WHERE id = 'mil-a3'")).rows[0]).toEqual({ a: "Aircraft 3", version: 1 });

    // Edit one cell (Level of mil-a3) in the export and import: exactly one update.
    const edited = await exportedRows();
    expect(edited[3]?.[0]).toBe("mil-a3");
    edited[3]![2] = otherLevel(edited[3]![2]);
    const editedBytes = await xlsx(edited);
    const update = await upload(editedBytes);
    expect(update.status).toBe(201);
    expect(update.body.import).toMatchObject({ created: 0, updated: 1, unchanged: 30 });
    const item = (await request(server).get(ITEMS).set(staff)).body.items.find((i: { id: string }) => i.id === "mil-a3");
    expect(item).toMatchObject({ version: 2, source: "admin", data: { answer: "Aircraft 3" } });
    expect(await count("admin_audit")).toBe(3);

    // The new export carries Version 2 for that row and round-trips as all-unchanged again.
    const after = await exportedRows();
    expect(after[3]?.[1]).toBe(2);
    expect(after[1]?.[1]).toBe(1);
    expect((await upload(await xlsx(after))).body.import).toMatchObject({ updated: 0, unchanged: 31 });

    // A stale copy (Version 1 for mil-a3) with another edit is a conflict; the stored row is untouched.
    const stale = await exportedRows();
    stale[3]![1] = 1;
    stale[3]![2] = otherLevel(stale[3]![2]);
    const conflict = await upload(await xlsx(stale));
    expect(conflict.status).toBe(422);
    expect(conflict.body.error.code).toBe("import_invalid");
    expect(conflict.body.report).toEqual([
      expect.objectContaining({ row: 4, id: "mil-a3", level: "conflict", message: expect.stringContaining("out of date") }),
    ]);
    expect((await sql.query("SELECT rank, version FROM content_items WHERE id = 'mil-a3'")).rows[0]).toEqual({ rank: item.rank, version: 2 });
  });

  it("ASSUMPTION: replay applies only while the receipt is the module's latest import; the old export's bytes after later edits are planned (and conflict), never replayed", async () => {
    await upload(await clientSheet(5));
    const oldExport = (await download()).bytes;
    const recorded = await upload(oldExport);
    expect(recorded.status).toBe(201); // all unchanged, recorded
    // Latest receipt: a dry run says it would replay, and so does the apply.
    const dry = await upload(oldExport, "?dryRun=true");
    expect(dry.body).toMatchObject({ dryRun: true, replay: true, import: { id: recorded.body.import.id } });
    expect((await upload(oldExport)).body.replayed).toBe(true);

    const edited = await exportedRows();
    edited[2]![2] = otherLevel(edited[2]![2]);
    expect((await upload(await xlsx(edited))).body.import.updated).toBe(1);

    // No longer the latest: the dry run and the apply both plan it, and the stale Version 1 is a conflict.
    for (const query of ["?dryRun=true", ""]) {
      const again = await upload(oldExport, query);
      expect(again.status, query).toBe(422);
      expect(again.body.report).toEqual([expect.objectContaining({ id: "mil-a2", level: "conflict" })]);
    }
    expect((await sql.query("SELECT version FROM content_items WHERE id = 'mil-a2'")).rows[0].version).toBe(2);
  });

  it("re-importing earlier bytes that still plan cleanly refreshes their receipt and makes it the latest again", async () => {
    const first = await clientSheet(3);
    const second = await clientSheet(4); // adds one row
    const one = await upload(first);
    expect((await upload(second)).status).toBe(201);
    // `first` again is not the latest, so it is planned: the 4th question is no longer listed -> retire, needs confirm.
    const plan = await upload(first, "?dryRun=true");
    expect(plan.body).toMatchObject({ replay: false, requiresConfirm: true, counts: { retired: 1 } });
    const again = await upload(first, `?confirm=${plan.body.planHash}`);
    expect(again.status).toBe(201);
    expect(again.body.import.id).toBe(one.body.import.id); // same (module, sha256) receipt, refreshed
    expect(await count("content_imports")).toBe(2);
    expect((await upload(first, "?dryRun=true")).body).toMatchObject({ replay: true });
    expect(await count("admin_audit")).toBe(3);
  });

  it("an Id-column file may not change a stored question's file name (client content), or jump ahead in ids", async () => {
    await upload(await clientSheet(3));
    const rows = await exportedRows();
    rows[2]![9] = rows[1]![9]!; // mil-a2 takes mil-a1's file name
    const clash = await upload(await xlsx(rows));
    expect(clash.status).toBe(422);
    expect(clash.body.report).toEqual([expect.objectContaining({ row: 3, id: "mil-a2", level: "error", message: expect.stringContaining("client_answer_not_editable") })]);

    const blank = await exportedRows();
    blank[3]![9] = null;
    const blankReport = (await upload(await xlsx(blank))).body.report as { level: string }[];
    expect(blankReport.filter((r) => r.level === "error")).toEqual([expect.objectContaining({ row: 4, id: "mil-a3", message: expect.stringContaining("client_answer_not_editable") })]);

    const jump = await exportedRows();
    jump.push(adminRow("mil-a900", 9));
    const far = await upload(await xlsx(jump));
    expect(far.status).toBe(422);
    expect(far.body.report).toEqual([expect.objectContaining({ id: "mil-a900", message: expect.stringContaining("continue the existing sequence") })]);
    expect(await count("content_items")).toBe(3);
  });

  it("rows absent from a later file are left alone (no deletes), and new rows can be added", async () => {
    await upload(await clientSheet(5));
    const rows = await exportedRows();
    const partial = await xlsx([rows[0]!, rows[1]!, adminRow("mil-a6", 6)]);
    const res = await upload(partial);
    expect(res.status).toBe(201);
    expect(res.body.import).toMatchObject({ created: 1, updated: 0, unchanged: 1 });
    expect(await count("content_items")).toBe(6);
  });

  it("a Version for an id that does not exist is a conflict", async () => {
    const res = await upload(await xlsx([["Id", "Version", ...CLIENT_HEADER], ["mil-a1", 1, ...clientRow(1)]]));
    expect(res.status).toBe(422);
    expect(res.body.report[0]).toMatchObject({ level: "conflict", id: "mil-a1" });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The client's own sheet (no Id column) is authoritative. These are the rules the user ruled on 2026-10-28.

/** The sheet's data row n is rows[n + 2]; Correct Answer is column 1. */
const answerOf = (n: number) => (rows: TestCell[][]) => {
  rows[n + 2]![1] = `Edited ${n}`;
};
/** A different byte stream with the same parsed content, so it is not an idempotent replay. */
const reshaped = (count: number, edit?: (rows: TestCell[][]) => void) =>
  clientSheet(count, (rows) => {
    rows[rows.length - 1] = ["First Officer", null, null, null, null, null, null]; // the Level-only placeholder
    edit?.(rows);
  });

type Row = { id: string; status: string; version: number; source: string; data: { answer: string } };
async function itemMap(): Promise<Map<string, Row>> {
  const list = await request(server).get(ITEMS).set(staff);
  return new Map((list.body.items as Row[]).map((i) => [i.id, i]));
}
const planOf = async (bytes: Buffer) => (await upload(bytes, "?dryRun=true")).body;

describe("client sheet is authoritative", () => {
  it("first import into an empty module: ids by row order, source client_sheet, no confirm", async () => {
    const res = await upload(await clientSheet(5));
    expect(res.status).toBe(201);
    const items = await itemMap();
    expect([...items.keys()]).toEqual(["mil-a1", "mil-a2", "mil-a3", "mil-a4", "mil-a5"]);
    expect(items.get("mil-a3")).toMatchObject({ status: "approved", version: 1, source: "client_sheet", data: { answer: "Aircraft 3" } });
  });

  it("re-importing the original sheet shape is all unchanged: no confirm, no updates, no retirements", async () => {
    await upload(await clientSheet(31));
    const bytes = await reshaped(31);
    const plan = await planOf(bytes);
    expect(plan.counts).toEqual({ created: 0, updated: 0, unchanged: 31, retired: 0 });
    expect(plan.requiresConfirm).toBe(false);
    const res = await upload(bytes);
    expect(res.status).toBe(201);
    expect(res.body.import).toMatchObject({ created: 0, updated: 0, unchanged: 31, retired: 0 });
    expect((await sql.query("SELECT COUNT(*)::int AS n FROM content_items WHERE version = 1 AND status = 'approved'")).rows[0].n).toBe(31);
  });

  it("a row inserted mid-sheet keeps every existing id; the new row takes the next free id", async () => {
    await upload(await clientSheet(5));
    const bytes = await clientSheet(5, (rows) => {
      rows.splice(5, 0, clientRow(99)); // between data rows 2 and 3
    });
    const plan = await planOf(bytes);
    expect(plan.counts).toEqual({ created: 1, updated: 0, unchanged: 5, retired: 0 });
    expect(plan.requiresConfirm).toBe(false);
    expect(plan.rows.map((r: { id: string }) => r.id)).toEqual(["mil-a1", "mil-a2", "mil-a34", "mil-a3", "mil-a4", "mil-a5"]);
    expect((await upload(bytes)).status).toBe(201); // creates only: no confirm
    const items = await itemMap();
    expect(items.get("mil-a3")?.data.answer).toBe("Aircraft 3");
    expect(items.get("mil-a34")?.data.answer).toBe("Aircraft 99");
    expect(items.get("mil-a3")?.version).toBe(1);
  });

  it("a changed answer shows a field diff and needs the dry run's confirm; apply writes version 2 with source client_sheet", async () => {
    await upload(await clientSheet(5));
    const bytes = await clientSheet(5, answerOf(2));
    const plan = await planOf(bytes);
    expect(plan.counts).toEqual({ created: 0, updated: 1, unchanged: 4, retired: 0 });
    expect(plan.requiresConfirm).toBe(true);
    expect(plan.rows.find((r: { id: string }) => r.id === "mil-a2")).toEqual({
      row: 5,
      id: "mil-a2",
      action: "update",
      diff: [{ field: "answer", from: "Aircraft 2", to: "Edited 2" }],
    });

    // No confirm: 422 saying a dry run is required; nothing written, nothing stored.
    const before = blobs.size;
    const missing = await upload(bytes);
    expect(missing.status).toBe(422);
    expect(missing.body.error.code).toBe("import_invalid");
    expect(missing.body.error.message).toContain("dryRun=true");
    expect(blobs.size).toBe(before);
    expect(await count("content_imports")).toBe(1);
    expect((await itemMap()).get("mil-a2")?.data.answer).toBe("Aircraft 2");

    const res = await upload(bytes, `?confirm=${plan.planHash}`);
    expect(res.status).toBe(201);
    expect(res.body.import).toMatchObject({ created: 0, updated: 1, unchanged: 4, retired: 0 });
    expect((await itemMap()).get("mil-a2")).toMatchObject({ version: 2, source: "client_sheet", data: { answer: "Edited 2" } });
    expect((await sql.query("SELECT updated_by FROM content_items WHERE id = 'mil-a2'")).rows[0].updated_by).toBe(STAFF_PRINCIPAL);
    const audit = (await sql.query("SELECT detail FROM admin_audit ORDER BY id DESC LIMIT 1")).rows[0].detail;
    expect(audit).toMatchObject({ kind: "client_sheet", updated: 1, updatedIds: ["mil-a2"], retiredIds: [] });
  });

  it("a rank change is an update too, with the rank in the diff", async () => {
    await upload(await clientSheet(3));
    const bytes = await clientSheet(3, (rows) => {
      rows[3]![0] = "Chief Pilot"; // data row 1 was Trainee
    });
    const plan = await planOf(bytes);
    expect(plan.rows[0]).toMatchObject({ id: "mil-a1", action: "update", diff: [{ field: "rank", from: "trainee", to: "chief-pilot" }] });
  });

  it("a stale or foreign confirm is 409 plan_changed and writes nothing", async () => {
    await upload(await clientSheet(5));
    const editA = await clientSheet(5, answerOf(2));
    const editB = await clientSheet(5, answerOf(3));
    const planA = await planOf(editA);
    const planB = await planOf(editB);

    // A hash from another file's dry run does not authorise this file.
    const foreign = await upload(editA, `?confirm=${planB.planHash}`);
    expect(foreign.status).toBe(409);
    expect(foreign.body.error.code).toBe("plan_changed");
    // Nor does a made-up one.
    expect((await upload(editA, `?confirm=${"0".repeat(64)}`)).status).toBe(409);
    expect(await count("content_imports")).toBe(1);

    // Data changes after the dry run: B is applied first, so A's reviewed plan is stale (mil-a3 moved on).
    expect((await upload(editB, `?confirm=${planB.planHash}`)).status).toBe(201);
    const stale = await upload(editA, `?confirm=${planA.planHash}`);
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("plan_changed");
    expect(stale.body.error.requestId).toBeTruthy();
    const items = await itemMap();
    expect(items.get("mil-a2")?.data.answer).toBe("Aircraft 2");
    expect(items.get("mil-a3")?.data.answer).toBe("Edited 3");
    expect(await count("content_imports")).toBe(2);

    // A fresh dry run of the same file gives a hash that works.
    const fresh = await planOf(editA);
    expect(fresh.planHash).not.toBe(planA.planHash);
    expect((await upload(editA, `?confirm=${fresh.planHash}`)).status).toBe(201);
  });

  it("retires rows the file no longer lists, then brings them back as approved when they reappear", async () => {
    await upload(await clientSheet(5));
    const fewer = await clientSheet(3);
    const plan = await planOf(fewer);
    expect(plan.counts).toEqual({ created: 0, updated: 0, unchanged: 3, retired: 2 });
    expect(plan.retirements).toEqual([
      { id: "mil-a4", naturalKey: "MA_test_4.jpg" },
      { id: "mil-a5", naturalKey: "MA_test_5.jpg" },
    ]);
    expect(plan.requiresConfirm).toBe(true);
    expect((await upload(fewer)).status).toBe(422);

    const retired = await upload(fewer, `?confirm=${plan.planHash}`);
    expect(retired.status).toBe(201);
    expect(retired.body.import).toMatchObject({ created: 0, updated: 0, unchanged: 3, retired: 2 });
    let items = await itemMap();
    expect(items.get("mil-a4")).toMatchObject({ status: "retired", version: 2, source: "client_sheet" });
    expect(items.get("mil-a5")).toMatchObject({ status: "retired", version: 2 });
    expect(items.get("mil-a1")).toMatchObject({ status: "approved", version: 1 });
    expect(items.size).toBe(5); // retired rows stay in the list, they are not deleted
    const audit = (await sql.query("SELECT detail FROM admin_audit ORDER BY id DESC LIMIT 1")).rows[0].detail;
    expect(audit.retiredIds).toEqual(["mil-a4", "mil-a5"]);

    // The export carries them with a Status column.
    const rows = await exportedRows();
    expect(rows.slice(1).map((r) => [r[0], r[11]])).toEqual([
      ["mil-a1", "approved"],
      ["mil-a2", "approved"],
      ["mil-a3", "approved"],
      ["mil-a4", "retired"],
      ["mil-a5", "retired"],
    ]);

    // A retired question that is not listed again is left alone (not retired a second time).
    const again = await planOf(await reshaped(3));
    expect(again.counts).toEqual({ created: 0, updated: 0, unchanged: 3, retired: 0 });

    // Listed again: back to approved, version + 1, even though its content is unchanged.
    const back = await reshaped(5);
    const backPlan = await planOf(back);
    expect(backPlan.counts).toEqual({ created: 0, updated: 2, unchanged: 3, retired: 0 });
    expect(backPlan.rows.find((r: { id: string }) => r.id === "mil-a4").diff).toEqual([{ field: "status", from: "retired", to: "approved" }]);
    expect((await upload(back)).status).toBe(422);
    expect((await upload(back, `?confirm=${backPlan.planHash}`)).status).toBe(201);
    items = await itemMap();
    expect(items.get("mil-a4")).toMatchObject({ status: "approved", version: 3, source: "client_sheet" });
    expect(items.get("mil-a5")).toMatchObject({ status: "approved", version: 3 });
  });

  it("an admin-export import never retires anything and ignores the Status column", async () => {
    await upload(await clientSheet(5));
    const rows = await exportedRows();
    // Keep only the header and the first three rows, and claim Status "retired" on a kept row.
    const partial = [rows[0]!, rows[1]!, rows[2]!, rows[3]!];
    partial[1]![11] = "retired";
    const plan = await planOf(await xlsx(partial));
    expect(plan.kind).toBe("admin_export");
    expect(plan.counts).toEqual({ created: 0, updated: 0, unchanged: 3, retired: 0 });
    expect(plan.retirements).toEqual([]);
    expect(plan.requiresConfirm).toBe(false);
    const res = await upload(await xlsx(partial));
    expect(res.status).toBe(201);
    const items = await itemMap();
    expect([...items.values()].every((i) => i.status === "approved" && i.version === 1)).toBe(true);
  });

  it("admin-export creates and updates are source admin and need no confirm (the Version check guards them)", async () => {
    await upload(await clientSheet(3));
    const rows = await exportedRows();
    const level = rows[1]![2];
    rows[1]![2] = otherLevel(level);
    rows.push(adminRow("mil-a4", 9));
    const bytes = await xlsx(rows);
    const plan = await planOf(bytes);
    expect(plan.counts).toEqual({ created: 1, updated: 1, unchanged: 2, retired: 0 });
    expect(plan.requiresConfirm).toBe(false);
    expect(plan.rows[0].diff).toEqual([{ field: "rank", from: expect.any(String), to: otherLevel(level) === "Captain" ? "captain" : "chief-pilot" }]);
    expect((await upload(bytes)).status).toBe(201);
    const items = await itemMap();
    expect(items.get("mil-a1")).toMatchObject({ source: "admin", version: 2 });
    expect(items.get("mil-a4")).toMatchObject({ source: "admin", version: 1, status: "approved" });
  });

  it("a repeated file name is a row error into an EMPTY module too (user, 2026-10-28)", async () => {
    const repeated = await clientSheet(3, (rows) => {
      rows[5]![5] = "MA_test_1.jpg";
    });
    for (const query of ["", "?dryRun=true"]) {
      const res = await upload(repeated, query);
      expect(res.status, query).toBe(422);
      expect(res.body.error.code).toBe("import_invalid");
      expect(res.body.report.filter((r: { level: string }) => r.level === "error")).toHaveLength(1);
    }
    expect(await count("content_items")).toBe(0);
    expect(await count("content_imports")).toBe(0);
  });

  it("a blank file name on a client-sheet row leaves the row out with a warning and uses no number", async () => {
    const blank = await clientSheet(3, (rows) => {
      rows[4]![5] = null; // data row 2 (sheet row 5): its number is not used by another row
    });
    const dry = await upload(blank, "?dryRun=true");
    expect(dry.status).toBe(200);
    expect(dry.body.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          row: 5,
          level: "warning",
          message: "Left out: no photo file. Row 5 (`Aircraft 2`). Answers: Aircraft 2 / Wrong 2a / Wrong 2b / Wrong 2c",
        }),
      ]),
    );
    expect((await upload(blank)).status).toBe(201);
    expect([...(await itemMap()).keys()].sort()).toEqual(["mil-a1", "mil-a3"]);
  });

  it("a repeated file name is a row error when the module already has questions; a blank one is left out and writes nothing", async () => {
    await upload(await clientSheet(3));
    const repeated = await clientSheet(3, (rows) => {
      rows[3]![5] = "dup.jpg";
      rows[5]![5] = "dup.jpg"; // data row 3 reuses data row 1's file name (a name no pin knows, so the repeat is what fails)
    });
    for (const query of ["", "?dryRun=true"]) {
      const res = await upload(repeated, query);
      expect(res.status, query).toBe(422);
      expect(res.body.error.code).toBe("import_invalid");
      expect(res.body.report.filter((r: { level: string }) => r.level === "error")).toEqual([
        expect.objectContaining({ row: 6, level: "error", message: expect.stringContaining('"dup.jpg" is repeated (first used on row 4)') }),
      ]);
    }
    const blank = await clientSheet(3, (rows) => {
      rows[4]![5] = null;
    });
    const dry = await upload(blank, "?dryRun=true");
    expect(dry.status).toBe(200);
    expect(dry.body.warnings.some((w: { row: number; message: string }) => w.row === 5 && w.message.startsWith("Left out: no photo file."))).toBe(true);
    // The left-out row writes nothing: the stored mil-a2 is simply not listed any more, so it is retired (needs the confirm).
    expect(dry.body.counts).toEqual({ created: 0, updated: 0, unchanged: 2, retired: 1 });
    expect(dry.body.requiresConfirm).toBe(true);
    expect(await count("content_imports")).toBe(1);
    expect(await count("admin_audit")).toBe(1);
  });

  it("identical bytes replay before any confirm is asked for", async () => {
    await upload(await clientSheet(3));
    const bytes = await clientSheet(3, answerOf(1));
    const plan = await planOf(bytes);
    expect((await upload(bytes, `?confirm=${plan.planHash}`)).status).toBe(201);
    const again = await upload(bytes); // no confirm, but it is the same bytes
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect((await itemMap()).get("mil-a1")?.version).toBe(2); // not applied twice
  });

  it("the audit row and the item list say what happened; no email is stored", async () => {
    await upload(await clientSheet(3));
    const bytes = await clientSheet(2, answerOf(1));
    const plan = await planOf(bytes);
    await upload(bytes, `?confirm=${plan.planHash}`);
    const everything = JSON.stringify([
      (await sql.query("SELECT * FROM content_items")).rows,
      (await sql.query("SELECT * FROM admin_audit")).rows,
    ]);
    expect(everything).not.toContain("@");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The 5 MB body is read only after the token and staff rule have passed.

/** POST headers plus the start of a body that never ends; resolves with the response status (test/upload-helpers.ts). */
function unfinishedUpload(headers: Record<string, string>, path = IMPORTS, contentType = XLSX_MIME): Promise<number> {
  return sharedUnfinishedUpload(server, headers, path, contentType);
}

describe("auth before the upload body", () => {
  it("a junk token is 401 while the body is still unsent: it is never read", async () => {
    expect(await unfinishedUpload({ Authorization: "Bearer junk" })).toBe(401);
  });

  it("a valid token that is not staff is 403 before the body is read", async () => {
    expect(await unfinishedUpload(bearer(emulatorToken(`uid-${randomUUID()}`)))).toBe(403);
  });

  it("an oversized body from a junk token is 401 (with WWW-Authenticate), not 413", async () => {
    const res = await request(server)
      .post(IMPORTS)
      .set({ Authorization: "Bearer junk" })
      .set("Content-Type", XLSX_MIME)
      .send(Buffer.alloc(6 * 1024 * 1024))
      .catch((e: Error) => e);
    if (res instanceof Error) return; // the server may close the socket before the client finishes sending
    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toBe("Bearer");
  });

  it("staff still gets the 413 for an oversized body", async () => {
    const res = await upload(Buffer.alloc(6 * 1024 * 1024)).catch((e: Error) => e);
    if (!(res instanceof Error)) expect(res.status).toBe(413);
  });
});

// B5: per-rank Trip coverage of the stored approved content, computed by B3's tripCoverage.
describe("trip coverage", () => {
  const coverage = (body?: unknown, headers: Record<string, string> = staff, path = COVERAGE) => {
    const req = request(server).post(path).set(headers);
    return body === undefined ? req : req.send(body as object);
  };
  /** The short-deck field: different questions in the Trip at each rank (below 10, the Trip repeats). */
  const byRank = (res: request.Response) => Object.fromEntries((res.body.ranks as { rank: string; distinct: number }[]).map((r) => [r.rank, r.distinct]));
  const flightsByRank = (res: request.Response) => Object.fromEntries((res.body.ranks as { rank: string; flights: number }[]).map((r) => [r.rank, r.flights]));
  const all = (n: number) => Object.fromEntries(RANKS.map((rank) => [rank, n]));

  /** The coverage block of the published dealer.v2.json for military-v2 under a policy: the file, not retyped numbers. */
  function published(policy: string): Record<string, { flights: number; distinct: number; constraintHeld: boolean }> {
    const file = JSON.parse(readFileSync(new URL("../contracts/dealer.v2.json", import.meta.url), "utf8"));
    const entry = file.coverage.find((c: { pool: string; policy: string }) => c.pool === "military-v2" && c.policy === policy);
    expect(entry, `dealer.v2.json has no military-v2 coverage for ${policy}`).toBeDefined();
    return entry.perRank;
  }
  const ranksOf = (res: request.Response) =>
    Object.fromEntries((res.body.ranks as { rank: string }[]).map(({ rank, ...rest }) => [rank, rest]));

  it("answers 200 with the policy, flightsPerTrip and the five ranks in order, each { rank, flights, distinct, constraintHeld } and no dealable", async () => {
    expect((await upload(await clientSheet(31))).status).toBe(201);
    const res = await coverage({});
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toMatchObject({ module: MODULE, policy: "capped-distinct-answer", flightsPerTrip: 10 });
    expect(res.body.ranks.map((r: { rank: string }) => r.rank)).toEqual([...RANKS]);
    expect(Object.keys(res.body).sort()).toEqual(["flightsPerTrip", "module", "policy", "ranks"]);
    for (const r of res.body.ranks) expect(Object.keys(r).sort()).toEqual(["constraintHeld", "distinct", "flights", "rank"]);
    // 31 rows cycling through the five ranks with distinct answers: Trainee has 7 questions (a1, a6 ... a31), every other rank 10 or more.
    expect(flightsByRank(res)).toEqual(all(10));
    expect(byRank(res)).toEqual({ trainee: 7, "first-officer": 10, captain: 10, "check-airman": 10, "chief-pilot": 10 });
    expect(res.body.ranks.every((r: { constraintHeld: boolean }) => r.constraintHeld)).toBe(true);
  });

  it("an absent body is the same as {}", async () => {
    await upload(await clientSheet(31));
    const res = await coverage();
    expect(res.status).toBe(200);
    expect(flightsByRank(res)).toEqual(all(10));
  });

  const REAL_SHEET = new URL("../../docs/Airplane Games/Airplane Games/Military Airplane Identifier v1.xlsx", import.meta.url);
  it.skipIf(!existsSync(REAL_SHEET))("the client's real 11-24 sheet (33 rows): every rank holds 10 Flights, with the published military-v2 numbers with mil-a7 left out", async () => {
    // Imported as delivered into an empty module: mil-a7 (B-1B) has no photo file, so it is left out with a warning and keeps its
    // number unused. Every file name is pinned, so the ids are exactly the military-v2 pool's.
    const bytes = readFileSync(REAL_SHEET);
    const imported = await upload(bytes);
    expect(imported.status).toBe(201);
    expect(imported.body.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ level: "warning", message: expect.stringContaining("Left out: no photo file. Row 10 (`Rockwell B-1B Lancer`)") })]),
    );
    const ids = [...(await itemMap()).keys()].sort(compareIds);
    expect(ids).toEqual((DEALER_POOLS["military-v2"] ?? []).map((q) => q.id).sort(compareIds));
    expect(ids).not.toContain("mil-a7");
    const res = await coverage({});
    expect(res.status).toBe(200);
    expect(flightsByRank(res)).toEqual(all(10));
    expect(ranksOf(res)).toEqual(published(res.body.policy));
    expect(ranksOf(res).trainee).toEqual({ flights: 10, distinct: 7, constraintHeld: true });
  });

  it("itemIds restricts the count (a pool of 3 still deals 10 Flights, with 3 different questions, and none below the items' rank); order and repeats do not matter", async () => {
    await upload(await clientSheet(31));
    // mil-a1 Trainee, mil-a2 First Officer, mil-a10 Chief Pilot.
    const res = await coverage({ itemIds: ["mil-a10", "mil-a2", "mil-a1", "mil-a2"] });
    expect(res.status).toBe(200);
    expect(flightsByRank(res)).toEqual(all(10));
    expect(byRank(res)).toEqual({ trainee: 1, "first-officer": 2, captain: 2, "check-airman": 2, "chief-pilot": 3 });
    expect(byRank(await coverage({ itemIds: ["mil-a2", "mil-a1", "mil-a10"] }))).toEqual(byRank(res));
    expect(byRank(await coverage({ itemIds: [] }))).toEqual(all(0));
    // Only a Chief Pilot question: nothing can be dealt below its rank (never higher), 10 Flights of the one question at it.
    const top = await coverage({ itemIds: ["mil-a10"] });
    expect(flightsByRank(top)).toEqual({ ...all(0), "chief-pilot": 10 });
    expect(byRank(top)).toEqual({ ...all(0), "chief-pilot": 1 });
  });

  it("retired rows are not counted, whether or not they are named", async () => {
    await upload(await clientSheet(31));
    await sql.query("UPDATE content_items SET status = 'retired' WHERE module = $1 AND id NOT IN ('mil-a1', 'mil-a2', 'mil-a3', 'mil-a4')", [MODULE]);
    expect(byRank(await coverage({}))).toEqual({ trainee: 1, "first-officer": 2, captain: 3, "check-airman": 4, "chief-pilot": 4 });
    // Named and retired: known, so no 422, but not counted.
    expect(byRank(await coverage({ itemIds: ["mil-a1", "mil-a2", "mil-a31"] }))).toEqual({ trainee: 1, "first-officer": 2, captain: 2, "check-airman": 2, "chief-pilot": 2 });
    expect(flightsByRank(await coverage({ itemIds: ["mil-a31"] }))).toEqual(all(0));
  });

  it("a row without a photo is not dealable", async () => {
    await upload(await clientSheet(31));
    await sql.query(
      `UPDATE content_items SET data = jsonb_set(data, '{sourceFile}', '"  "') WHERE module = $1 AND id IN ('mil-a1', 'mil-a2')`,
      [MODULE],
    );
    // mil-a3 (Captain) is the only photographed one: nothing below Captain.
    expect(byRank(await coverage({ itemIds: ["mil-a1", "mil-a2", "mil-a3"] }))).toEqual({ ...all(1), trainee: 0, "first-officer": 0 });
    expect(flightsByRank(await coverage({ itemIds: ["mil-a1", "mil-a2"] }))).toEqual(all(0));
    expect(byRank(await coverage({}))).toEqual({ trainee: 6, "first-officer": 10, captain: 10, "check-airman": 10, "chief-pilot": 10 }); // 29 photographed rows remain
  });

  /** Keep only mil-a1..mil-a<n> approved, all at Trainee, with the given [sourceFile, answer] pairs. */
  async function thinPool(pairs: [string, string][]) {
    await upload(await clientSheet(31));
    await sql.query("UPDATE content_items SET status = 'retired' WHERE module = $1", [MODULE]);
    for (const [i, [sourceFile, answer]] of pairs.entries()) {
      await sql.query(
        `UPDATE content_items SET status = 'approved', rank = 'trainee', data = $3::jsonb WHERE module = $1 AND id = $2`,
        [MODULE, `mil-a${i + 1}`, JSON.stringify({ answer, wrong: [`w${i}a`, `w${i}b`, `w${i}c`], sourceFile, photographer: "p" })],
      );
    }
  }

  it("a thin pool still deals 10 Flights (it repeats); distinct counts different questions, and the distinct-answer limit relaxes only when it must", async () => {
    // Four photos, answers X, X, Y, Y: the strict pass takes one per answer, the relaxed pass the other two, then the Trip repeats.
    await thinPool([["p1.jpg", "X"], ["p2.jpg", "X"], ["p3.jpg", "Y"], ["p4.jpg", "Y"]]);
    const res = await coverage({});
    expect(res.status).toBe(200);
    expect(flightsByRank(res)).toEqual(all(10));
    expect(byRank(res)).toEqual(all(4));
    expect(res.body.ranks.every((r: { constraintHeld: boolean }) => r.constraintHeld === false)).toBe(true);
    expect(byRank(await coverage({ itemIds: ["mil-a1", "mil-a3", "mil-a4"] }))).toEqual(all(3));
    const sameAnswer = await coverage({ itemIds: ["mil-a1", "mil-a2"] });
    expect(byRank(sameAnswer)).toEqual(all(2));
    expect(sameAnswer.body.ranks[0].constraintHeld).toBe(false);
    const one = await coverage({ itemIds: ["mil-a1"] });
    expect(flightsByRank(one)).toEqual(all(10));
    expect(byRank(one)).toEqual(all(1));
    expect(one.body.ranks[0].constraintHeld).toBe(true); // one item cannot break the limit
  });

  it("distinct is the number of different photos whatever the storage order: one photo with two answer keys", async () => {
    // Five photographed rows over three photos (p2 has answers Y and Z, p1 has X and Y). Each photo is dealt once.
    await thinPool([["p2.jpg", "Y"], ["p2.jpg", "Z"], ["p1.jpg", "X"], ["p1.jpg", "Y"], ["p0.jpg", "Y"]]);
    // Rewrite the rows newest-first so a sequential scan returns them in reverse id order.
    for (const n of [5, 4, 3, 2, 1]) {
      await sql.query("UPDATE content_items SET updated_at = now() WHERE module = $1 AND id = $2", [MODULE, `mil-a${n}`]);
    }
    const res = await coverage({});
    expect(flightsByRank(res)).toEqual(all(10));
    expect(byRank(res)).toEqual(all(3));
  });

  it("an empty module counts nothing", async () => {
    const res = await coverage({});
    expect(res.status).toBe(200);
    expect(byRank(res)).toEqual(all(0));
  });

  it("an id the module does not store is 422 unknown_item_ids, naming it", async () => {
    await upload(await clientSheet(31));
    const res = await coverage({ itemIds: ["mil-a1", "mil-a99", "nope"] });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("unknown_item_ids");
    expect(res.body.error.message).toContain("mil-a99");
    expect(res.body.error.message).toContain("nope");
    expect(res.body.ranks).toBeUndefined();
  });

  it("a module with no content mapping is 404, for a known module id or an unknown name", async () => {
    for (const module of ["call-sign-match", "atc", "no-such-module"]) {
      const res = await coverage({}, staff, `/v1/admin/content/${module}/trip-coverage`);
      expect(res.status, module).toBe(404);
      expect(res.body.error.code).toBe("not_found");
    }
  });

  it("the strict body is 400 invalid_request: unknown field, wrong types, blank or over-long id, null", async () => {
    await upload(await clientSheet(31));
    const bad: unknown[] = [
      { itemIds: ["mil-a1"], extra: 1 },
      { module: MODULE },
      { itemIds: "mil-a1" },
      { itemIds: [1] },
      { itemIds: [""] },
      { itemIds: ["x".repeat(65)] },
      { itemIds: null },
      [],
    ];
    for (const body of bad) {
      const res = await coverage(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe("invalid_request");
    }
  });

  it("2000 ids are accepted (they fit this route's own JSON limit); 2001 is 400", async () => {
    await upload(await clientSheet(31));
    const known = Array.from({ length: 31 }, (_, i) => `mil-a${i + 1}`);
    const ok = await coverage({ itemIds: Array.from({ length: 2000 }, (_, i) => known[i % 31]) });
    expect(ok.status).toBe(200);
    expect(flightsByRank(ok)).toEqual(all(10));
    // 2000 ids of the maximum length is about 134 KB of JSON: parsed fine, then unknown.
    const longIds = await coverage({ itemIds: Array.from({ length: 2000 }, () => "mil-a1".padEnd(64, "x")) });
    expect(longIds.status).toBe(422);
    const tooMany = await coverage({ itemIds: Array.from({ length: 2001 }, () => "mil-a1") });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.error.code).toBe("invalid_request");
  });

  it("no token is 401 and a non-staff caller is 403", async () => {
    expect((await request(server).post(COVERAGE).send({})).status).toBe(401);
    const other = await coverage({ itemIds: ["mil-a1"] }, bearer(emulatorToken(`uid-${randomUUID()}`)));
    expect(other.status).toBe(403);
    expect(other.body.error.code).toBe("forbidden");
  });
});

describe("auth before the trip-coverage body", () => {
  const json = (n: number) => ({ itemIds: Array.from({ length: n }, () => "mil-a1") });
  const OVER_16KB = { pad: "x".repeat(20_000) }; // JSON over the global 16 KB limit, under the route's 160 KB

  it("a junk token is 401 and a non-staff token 403 while the body is still unsent", async () => {
    expect(await unfinishedUpload({ Authorization: "Bearer junk" }, COVERAGE, "application/json")).toBe(401);
    expect(await unfinishedUpload(bearer(emulatorToken(`uid-${randomUUID()}`)), COVERAGE, "application/json")).toBe(403);
  });

  it("an over-16 KB body is 401 for a junk token and 413 for no token, as on the xlsx route", async () => {
    const junk = await request(server).post(COVERAGE).set({ Authorization: "Bearer junk" }).send(OVER_16KB).catch((e: Error) => e);
    if (!(junk instanceof Error)) {
      expect(junk.status).toBe(401);
      expect(junk.headers["www-authenticate"]).toBe("Bearer");
    }
    const anon = await request(server).post(COVERAGE).send(OVER_16KB).catch((e: Error) => e);
    if (!(anon instanceof Error)) expect(anon.status).toBe(413);
  });

  it("a non-staff caller with an over-16 KB body is 403", async () => {
    const res = await request(server).post(COVERAGE).set(bearer(emulatorToken(`uid-${randomUUID()}`))).send(OVER_16KB).catch((e: Error) => e);
    if (!(res instanceof Error)) expect(res.status).toBe(403);
  });

  it("staff may send up to 160 KB (a 20 KB body with an unknown field is 400, not 413) and gets 413 above it", async () => {
    await upload(await clientSheet(31));
    const within = await request(server).post(COVERAGE).set(staff).send(OVER_16KB);
    expect(within.status).toBe(400);
    expect((await request(server).post(COVERAGE).set(staff).send(json(2000))).status).toBe(200);
    const over = await request(server).post(COVERAGE).set(staff).send({ pad: "x".repeat(170_000) }).catch((e: Error) => e);
    if (!(over instanceof Error)) {
      expect(over.status).toBe(413);
      expect(over.body.error.code).toBe("invalid_request");
    }
  });

  it("a body that is not JSON is 415 (its itemIds would otherwise be ignored); an empty one is fine", async () => {
    await upload(await clientSheet(31));
    const text = await request(server).post(COVERAGE).set(staff).set("Content-Type", "text/plain").send('{"itemIds":["mil-a1"]}');
    expect(text.status).toBe(415);
    expect(text.body.error.code).toBe("invalid_request");
    const form = await request(server).post(COVERAGE).set(staff).type("form").send({ itemIds: "mil-a1" });
    expect(form.status).toBe(415);
    const none = await request(server).post(COVERAGE).set(staff).set("Content-Type", "text/plain");
    expect(none.status).toBe(200);
    const charset = await request(server).post(COVERAGE).set(staff).set("Content-Type", "application/json; charset=utf-8").send('{"itemIds":["mil-a1"]}');
    expect(charset.status).toBe(200);
  });
});
