import { readFileSync } from "node:fs";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { APP_CONFIG, loadConfig } from "../src/config/config.module.js";
import { readFirstSheet, XLSX_MIME } from "../src/content/xlsx.js";
import { MarketplaceService } from "../src/marketplace/marketplace.service.js";
import { xlsx } from "./fixtures.js";
import type { TestCell } from "./fixtures.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { demoPrincipal, seedAdmins } from "./roles-helpers.js";
import { emulatorToken } from "./tokens.js";

// docs/plans/marketplace.md: the client's Bookshop sheet (delivered 2026-12-04, copied verbatim into test/fixtures), the staff desk and
// the public reads. The real Nest app against the real test database.

const SHEET = readFileSync(new URL("./fixtures/bookshop-aviation-2026-12-04.xlsx", import.meta.url));
const IMPORTS = "/v1/admin/marketplace/imports";
const STAFF_UID = "mkt-staff";
const STAFF = demoPrincipal(STAFF_UID);
const staff = { Authorization: `Bearer ${emulatorToken(STAFF_UID)}`, "X-Client": "web" };
const player = { Authorization: `Bearer ${emulatorToken("mkt-player")}`, "X-Client": "web" };

let sql: pg.Pool;
let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
const mediaIds: number[] = [];

async function reset() {
  await sql.query("DELETE FROM marketplace_products");
  await sql.query("DELETE FROM marketplace_categories WHERE parent_id IS NOT NULL");
  await sql.query("DELETE FROM marketplace_categories");
}

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await seedAdmins(sql, STAFF_UID);
  await reset();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(APP_CONFIG).useValue(loadConfig(process.env)).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();
});

beforeEach(reset);

afterAll(async () => {
  await reset();
  if (mediaIds.length > 0) await sql.query("DELETE FROM media_items WHERE id = ANY($1)", [mediaIds]);
  await frozenDelete(sql, "admin_audit", "actor = $1", [STAFF]);
  await sql.query("DELETE FROM account_roles WHERE principal = $1", [STAFF]);
  await app.close();
  await sql.end();
});

const upload = (bytes: Buffer, query = "", h: Record<string, string> = staff) =>
  request(server).post(`${IMPORTS}${query}`).set(h).set("Content-Type", XLSX_MIME).set("X-File-Name", "Bookshop Aviation Spreadsheet.xlsx").send(bytes);

/** Dry run then confirm; returns the applied report. */
async function importSheet(bytes: Buffer) {
  const dry = await upload(bytes, "?dryRun=true");
  expect(dry.status, JSON.stringify(dry.body)).toBe(200);
  const res = await upload(bytes, `?confirm=${dry.body.planHash}`);
  expect([200, 201]).toContain(res.status);
  return res.body;
}

async function sheetRows(): Promise<TestCell[][]> {
  return (await readFirstSheet(SHEET)) as TestCell[][];
}

const ids = async () => (await sql.query<{ id: string; version: number }>("SELECT id, version FROM marketplace_products ORDER BY id")).rows;
const patch = (id: string | number, body: object, h: Record<string, string> = staff) => request(server).patch(`/v1/admin/marketplace/products/${id}`).set(h).send(body);

describe("the client's sheet", () => {
  it("imports all 56 rows with nothing rejected, unpublished, and stores none of the widget markup", async () => {
    const dry = await upload(SHEET, "?dryRun=true");
    expect(dry.status).toBe(200);
    expect(dry.body.counts).toEqual({ rows: 56, added: 56, changed: 0, unchanged: 0, rejected: 0, notInSheet: 0 });
    expect(dry.body.affiliateIds).toEqual(["3052"]);
    expect(dry.body.categoriesAdded.map((c: { subcategory: string }) => c.subcategory).sort()).toEqual(["Coloring Books", "Kids", "Middle Grade", "Sticker Book"]);
    expect((await sql.query("SELECT count(*)::int AS n FROM marketplace_products")).rows[0].n).toBe(0); // a dry run writes nothing

    const res = await upload(SHEET, `?confirm=${dry.body.planHash}`);
    expect(res.status).toBe(201);
    expect(res.body.applied).toBe(true);

    const counts = (await sql.query("SELECT c.slug, count(*)::int AS n FROM marketplace_products p JOIN marketplace_categories c ON c.id = p.category_id GROUP BY c.slug ORDER BY c.slug")).rows;
    expect(counts).toEqual([
      { slug: "coloring-books", n: 5 },
      { slug: "kids", n: 48 },
      { slug: "middle-grade", n: 2 },
      { slug: "sticker-book", n: 1 },
    ]);
    const { rows } = await sql.query("SELECT * FROM marketplace_products");
    expect(rows.every((r) => r.published === false && r.featured === false)).toBe(true);
    const everything = JSON.stringify(rows) + JSON.stringify((await sql.query("SELECT * FROM marketplace_categories")).rows);
    expect(everything).not.toMatch(/<script|widgets\.js|data-sku|data-affiliate-id/i);
    // Trailing spaces in author names (brief §3.4) are trimmed; descriptions keep their line breaks.
    expect(rows.every((r) => r.author === r.author.trim())).toBe(true);
    expect(rows.some((r) => r.description.includes("\n"))).toBe(true);
  });

  it("a re-import of the same sheet changes nothing and needs no confirm", async () => {
    await importSheet(SHEET);
    const before = await ids();
    const res = await upload(SHEET);
    expect(res.status).toBe(200);
    expect(res.body.applied).toBe(false);
    expect(res.body.counts).toMatchObject({ added: 0, changed: 0, unchanged: 56 });
    expect(await ids()).toEqual(before);
  });

  it("a corrected row updates text but keeps slug, published, featured; a stale confirm is refused", async () => {
    await importSheet(SHEET);
    const [first] = await ids();
    expect((await patch(first!.id, { version: 1, published: true, featured: true })).status).toBe(200);
    const { rows: [before] } = await sql.query("SELECT * FROM marketplace_products WHERE id = $1", [first!.id]);

    const rows = await sheetRows();
    const at = rows.findIndex((r) => typeof r[4] === "string" && r[4].endsWith(before.isbn));
    rows[at]![0] = "A Corrected Title";
    const corrected = await xlsx(rows);
    const missing = await upload(corrected);
    expect(missing.status).toBe(422);
    expect(missing.body.error.code).toBe("import_invalid");
    expect(await upload(corrected, `?confirm=${"0".repeat(64)}`)).toMatchObject({ status: 409 });

    const report = await importSheet(corrected);
    expect(report.changed).toEqual([{ row: at + 1, isbn: before.isbn, title: "A Corrected Title", fields: ["title"] }]);
    const { rows: [after] } = await sql.query("SELECT * FROM marketplace_products WHERE id = $1", [first!.id]);
    expect(after).toMatchObject({ title: "A Corrected Title", slug: before.slug, published: true, featured: true, version: before.version + 1 });
  });

  it("rejects a bad row and imports the rest", async () => {
    const rows = await sheetRows();
    rows[1]![5] = String(rows[1]![5]).replace(/data-sku="\d+"/, 'data-sku="9781452128993"');
    rows[2]![6] = "Nice <script>alert(1)</script>";
    const report = await importSheet(await xlsx(rows));
    expect(report.counts).toMatchObject({ added: 54, rejected: 2 });
    expect(report.rejected.map((r: { row: number }) => r.row)).toEqual([2, 3]);
    expect(JSON.stringify((await sql.query("SELECT * FROM marketplace_products")).rows)).not.toMatch(/<script/i);
  });

  it("two imports at once: one writes, the other is refused as stale, none fails", async () => {
    const dry = await upload(SHEET, "?dryRun=true");
    const [a, b] = await Promise.all([upload(SHEET, `?confirm=${dry.body.planHash}`), upload(SHEET, `?confirm=${dry.body.planHash}`)]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect((await sql.query("SELECT count(*)::int AS n FROM marketplace_products")).rows[0].n).toBe(56);
  });

  it("a sheet without the header is 400, not a server error", async () => {
    const res = await upload(await xlsx([["Name", "Link"], ["x", "y"]]), "?dryRun=true");
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("invalid_request");
  });

  it("is staff-only", async () => {
    expect((await upload(SHEET, "?dryRun=true", player)).status).toBe(403);
    expect((await request(server).post(`${IMPORTS}?dryRun=true`).set("Content-Type", XLSX_MIME).send(SHEET)).status).toBe(401);
  });
});

describe("staff edits and public reads", () => {
  it("publish, feature, version fence, and only published products are public", async () => {
    await importSheet(SHEET);
    const pub = await request(server).get("/v1/public/marketplace/categories");
    expect(pub.status).toBe(200);
    expect(pub.body).toEqual({ categories: [] });

    const [one, two] = await ids();
    expect((await patch(one!.id, { version: 1 })).status).toBe(400); // nothing to change
    expect((await patch(one!.id, { version: 1, title: "x" })).status).toBe(400); // client text is not editable
    expect((await patch(one!.id, { version: 1, published: true }, player)).status).toBe(403);
    const ok = await patch(one!.id, { version: 1, published: true });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ published: true, version: 2 });
    expect((await patch(one!.id, { version: 1, featured: true })).status).toBe(409);
    expect((await patch(two!.id, { version: 1, published: true, featured: true })).status).toBe(200);

    const cats = (await request(server).get("/v1/public/marketplace/categories")).body.categories;
    expect(cats).toHaveLength(1);
    expect(cats[0]).toMatchObject({ slug: "books", name: "Books", count: 2 });

    const list = await request(server).get("/v1/public/marketplace/products?category=books&pageSize=1");
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ page: 1, pageSize: 1, total: 2 });
    expect(list.body.products[0].id).toBe(Number(two!.id)); // featured first
    const product = list.body.products[0];
    expect(product.bookshop).toEqual({ affiliateId: "3052", isbn: product.isbn });
    expect(product.affiliateUrl).toBe(`https://bookshop.org/a/3052/${product.isbn}`);
    expect(Object.keys(product)).not.toContain("published");

    expect((await request(server).get(`/v1/public/marketplace/products/${product.slug}`)).body.id).toBe(product.id);
    expect((await request(server).get(`/v1/public/marketplace/products/${product.id}`)).body.slug).toBe(product.slug);
    const hidden = (await ids())[2]!;
    expect((await request(server).get(`/v1/public/marketplace/products/${hidden.id}`)).status).toBe(404);
    expect((await request(server).get("/v1/public/marketplace/products?subcategory=kids")).status).toBe(400);
    expect((await request(server).get("/v1/public/marketplace/products?q=x&subcategory=kids")).status).toBe(400);
    expect((await request(server).get(`/v1/public/marketplace/products?q=${"a".repeat(101)}`)).status).toBe(400);
    expect((await request(server).get("/v1/public/marketplace/products?category=books&page=0")).status).toBe(400);
  });

  it("search: every word must match title, author or description, literally, published only, category optional", async () => {
    await importSheet(SHEET);
    const [a, b, c, d] = await ids();
    const set = (id: string, title: string, author: string, description: string) =>
      sql.query("UPDATE marketplace_products SET title = $2, author = $3, description = $4 WHERE id = $1", [id, title, author, description]);
    await set(a!.id, "Zyxjet Wings", "Ann Pilot", "A story about clouds.");
    await set(b!.id, "Clouds Below", "Zyxjet Crew", "100% fun_for kids");
    await set(c!.id, "Hangar Tales", "Bob", "The zyxjet hangar book.");
    await set(d!.id, "Zyxjet Hidden", "Ann Pilot", "Never published.");
    await app.get(MarketplaceService).bulkSetPublished({}, true, STAFF, true);
    await sql.query("UPDATE marketplace_products SET published = false WHERE id = $1", [d!.id]);

    const search = async (query: string) => {
      const res = await request(server).get(`/v1/public/marketplace/products?${query}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return { total: res.body.total as number, ids: (res.body.products as { id: number }[]).map((p) => String(p.id)).sort() };
    };
    const zyx = await search("q=ZYXJET&pageSize=60"); // title, author, description; case-insensitive; the unpublished row never
    expect(zyx).toEqual({ total: 3, ids: [a!.id, b!.id, c!.id].sort() });
    expect(await search("q=%20zyxjet%20%20clouds%20")).toEqual({ total: 2, ids: [a!.id, b!.id].sort() }); // every word, any field
    expect((await search("q=zyxjet%20hangar%20nomatchword")).total).toBe(0);
    expect((await search("q=100%25")).ids).toEqual([b!.id]); // % is literal
    expect((await search("q=fun_for")).ids).toEqual([b!.id]);
    expect((await search("q=fun_fo_")).total).toBe(0); // _ is not a wildcard
    expect((await search("q=%25")).total).toBe(1);
    expect((await search("q=%5C")).total).toBe(0); // a lone backslash is literal, not an escape error
    expect((await search("q=zyxjet&category=books&subcategory=nope")).total).toBe(0);
    expect((await search("q=zyxjet&category=books")).total).toBe(3);
    expect((await search("q=zyxjet&pageSize=1&page=2")).ids).toHaveLength(1);
    expect((await search("")).total).toBe(55); // no query: every published product
    expect((await search("q=%20%20")).total).toBe(55); // blank q is no filter
  });

  it("bulk publish: dry run writes nothing, scope is honoured, only changed rows bump and audit, unknown slugs refuse", async () => {
    await importSheet(SHEET);
    const service = app.get(MarketplaceService);
    const dry = await service.bulkSetPublished({ category: "books", subcategory: "coloring-books" }, true, STAFF, false);
    expect(dry).toMatchObject({ matched: 5 });
    expect(dry.changed).toHaveLength(5);
    expect((await sql.query("SELECT count(*)::int AS n FROM marketplace_products WHERE published")).rows[0].n).toBe(0);

    await service.bulkSetPublished({ category: "books", subcategory: "coloring-books" }, true, STAFF, true);
    const all = await service.bulkSetPublished({}, true, STAFF, true);
    expect(all).toMatchObject({ matched: 56 });
    expect(all.changed).toHaveLength(51); // the 5 already published are left alone
    const versions = (await sql.query("SELECT version, count(*)::int AS n FROM marketplace_products GROUP BY version")).rows;
    expect(versions).toEqual([{ version: 2, n: 56 }]);
    const audits = (await sql.query("SELECT count(*)::int AS n FROM admin_audit WHERE actor = $1 AND action = 'marketplace_edit'", [STAFF])).rows[0].n;
    expect(audits).toBeGreaterThanOrEqual(56);
    expect((await request(server).get("/v1/public/marketplace/categories")).body.categories[0].count).toBe(56);

    const down = await service.bulkSetPublished({ category: "books", subcategory: "kids" }, false, STAFF, true);
    expect(down.changed).toHaveLength(48);
    await expect(service.bulkSetPublished({ category: "toys" }, true, STAFF, false)).rejects.toMatchObject({ status: 404 });
    await expect(service.bulkSetPublished({ category: "books", subcategory: "nope" }, true, STAFF, false)).rejects.toMatchObject({ status: 404 });
  });

  it("an override image must be published, and a withdrawn one disappears from public reads", async () => {
    await importSheet(SHEET);
    const [one] = await ids();
    const media = async (state: "published" | "unverified") =>
      Number(
        (
          await sql.query(
            `INSERT INTO media_items (owner, state, draft_version, published_version, created_by, updated_by, created_at, updated_at)
             VALUES ($1, $2, 1, $3, $1, $1, now(), now()) RETURNING id`,
            [STAFF, state, state === "published" ? 1 : null],
          )
        ).rows[0].id,
      );
    const draft = await media("unverified");
    const live = await media("published");
    mediaIds.push(draft, live);
    expect((await patch(one!.id, { version: 1, imageMediaId: `med-${draft}` })).status).toBe(422);
    const set = await patch(one!.id, { version: 1, published: true, imageMediaId: `med-${live}` });
    expect(set.body).toMatchObject({ imageMediaId: `med-${live}`, imageLive: true });
    expect((await request(server).get(`/v1/public/marketplace/products/${one!.id}`)).body.imageMediaId).toBe(`med-${live}`);
    await sql.query("UPDATE media_items SET state = 'withdrawn', published_version = NULL WHERE id = $1", [live]);
    expect((await request(server).get(`/v1/public/marketplace/products/${one!.id}`)).body.imageMediaId).toBeNull();
  });
});
