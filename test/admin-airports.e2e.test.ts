import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { Ajv2020 } from "ajv/dist/2020.js";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { AIRPORT_PIN } from "../src/content/airports/airport-names.js";
import { clearRoles, demoPrincipal, seedRole } from "./roles-helpers.js";
import { emulatorToken } from "./tokens.js";

// T56 slice 2: GET /v1/admin/airports (docs/plans/runway-importer-airport-names.md). Items are inserted by SQL with ids prefixed
// `t56-`; other suites may leave their own approved items, so the checks look at the codes planted here.

const URL_PATH = "/v1/admin/airports";
const spec: any = parse(readFileSync(new URL("../docs/openapi.yaml", import.meta.url), "utf8"));
const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
ajv.addSchema({ $id: "spec", components: spec.components });

type Entry = { code: string; name: string | null; municipality: string | null; country: string | null; modules: string[] };

let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let sql: pg.Pool;
const principals: string[] = [];

async function caller(role: "admin" | "player") {
  const uid = `t56-${role}-${randomUUID()}`;
  principals.push(demoPrincipal(uid));
  if (role === "admin") await seedRole(sql, demoPrincipal(uid), "admin");
  return { Authorization: `Bearer ${emulatorToken(uid)}` };
}

let n = 0;
const insert = (module: string, data: unknown, status: "approved" | "retired" = "approved") =>
  sql.query(
    `INSERT INTO content_items (module, id, rank, status, source, data, version, created_at, updated_at, updated_by, created_by)
     VALUES ($1, $2, 'trainee', $3, 'client_sheet', $4::jsonb, 1, now(), now(), 'test', 'test')`,
    [module, `t56-${++n}`, status, JSON.stringify(data)],
  );

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();
  await sql.query("DELETE FROM content_items WHERE id LIKE 't56-%'");
  await insert("airport-spotter", { answer: "LAX", wrong: ["abe", "XQ1", "XQ2"], sourceFile: "f.jpg" });
  await insert("runway-identifier", { answer: "LAX", wrong: ["XQ1", "XQ3", "XQ4"], sourceFile: "g" });
  await insert("code-search", { letters: "x", targets: [{ code: "ABE" }, { code: "JFK" }] });
  await insert("airport-spotter", { answer: "XQ9", wrong: ["XQ8", "XQ7", "XQ6"], sourceFile: "h.jpg" }, "retired");
  await insert("runway-identifier", { answer: "XQ5", wrong: ["XQ4", "XQ3", "XQ2"], sourceFile: "i" }, "retired");
  await insert("aircraft-identifier-military",{ answer: "XQ0", wrong: ["XQ0", "XQ0", "XQ0"], sourceFile: "j.jpg" }); // another module: never counted
});

afterAll(async () => {
  await sql.query("DELETE FROM content_items WHERE id LIKE 't56-%'");
  await clearRoles(sql, ...principals);
  await app.close();
  await sql.end();
});

describe("GET /v1/admin/airports", () => {
  it("is 401 without a token and 403 for a non-admin", async () => {
    expect((await request(server).get(URL_PATH)).status).toBe(401);
    const res = await request(server).get(URL_PATH).set(await caller("player"));
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("forbidden");
  });

  it("lists the codes of approved items with names and sorted modules, sorted by code, in the contract's shape", async () => {
    const res = await request(server).get(URL_PATH).set(await caller("admin"));
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toContain("no-store");
    const validate = ajv.compile({ $ref: "spec#/components/schemas/AdminAirportList" });
    expect(validate(res.body), JSON.stringify(validate.errors)).toBe(true);
    expect(res.body.source).toEqual({ snapshot: AIRPORT_PIN.sourceSnapshot, url: AIRPORT_PIN.sourceUrl, license: AIRPORT_PIN.licenseUrl });
    const list = res.body.airports as Entry[];
    const codes = list.map((a) => a.code);
    expect(codes).toEqual([...codes].sort());
    expect(new Set(codes).size).toBe(codes.length);
    for (const a of list) expect(a.modules).toEqual([...a.modules].sort());
    const by = (code: string) => list.find((a) => a.code === code);
    const lax = AIRPORT_PIN.airports.LAX;
    expect(by("LAX")).toEqual({ code: "LAX", name: lax?.name, municipality: lax?.municipality, country: lax?.country, modules: ["airport-spotter", "runway-identifier"] });
    expect(by("ABE")?.modules).toEqual(["airport-spotter", "code-search"]); // stored lower-case "abe" is listed upper-case
    expect(by("JFK")?.modules).toEqual(["code-search"]);
    expect(by("XQ1")).toEqual({ code: "XQ1", name: null, municipality: null, country: null, modules: ["airport-spotter", "runway-identifier"] });
    expect(by("XQ3")?.modules).toEqual(["runway-identifier"]);
    for (const absent of ["XQ5", "XQ6", "XQ7", "XQ8", "XQ9", "XQ0"]) expect(by(absent), `${absent} must not be listed`).toBeUndefined();
  });

  it("takes no query parameters", async () => {
    expect((await request(server).get(`${URL_PATH}?x=1`).set(await caller("admin"))).status).toBe(400);
  });
});
