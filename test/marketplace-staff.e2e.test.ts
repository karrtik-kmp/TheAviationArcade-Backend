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
import { parseBookshopSheet } from "../src/marketplace/bookshop-import.js";
import { xlsx } from "./fixtures.js";
import type { TestCell } from "./fixtures.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { demoPrincipal, seedAdmins } from "./roles-helpers.js";
import { emulatorToken } from "./tokens.js";

// docs/plans/marketplace-staff-edit.md (T51, ruling M7): staff create of categories and products, category rename, product link edit, and what
// the re-import reports about them. The real Nest app against the real test database.

const SHEET = readFileSync(new URL("./fixtures/bookshop-aviation-2026-12-04.xlsx", import.meta.url));
const IMPORTS = "/v1/admin/marketplace/imports";
const CATEGORIES = "/v1/admin/marketplace/categories";
const PRODUCTS = "/v1/admin/marketplace/products";
const STAFF_UID = "mkt-staff-edit";
const STAFF = demoPrincipal(STAFF_UID);
const staff = { Authorization: `Bearer ${emulatorToken(STAFF_UID)}`, "X-Client": "web" };
const player = { Authorization: `Bearer ${emulatorToken("mkt-staff-edit-player")}`, "X-Client": "web" };

let sql: pg.Pool;
let app: NestExpressApplication;
let demoApp: NestExpressApplication; // the same database, but STAFF is "the shared demo account"
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let demoServer: ReturnType<NestExpressApplication["getHttpServer"]>;

async function reset() {
  await sql.query("DELETE FROM marketplace_products");
  await sql.query("DELETE FROM marketplace_categories WHERE parent_id IS NOT NULL");
  await sql.query("DELETE FROM marketplace_categories");
}

async function boot(overrides: Record<string, unknown> = {}) {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue({ ...loadConfig(process.env), ...overrides })
    .compile();
  const created = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(created);
  await created.listen(0, "127.0.0.1");
  return created;
}

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await seedAdmins(sql, STAFF_UID);
  await reset();
  app = await boot();
  server = app.getHttpServer();
  demoApp = await boot({ demoPrincipal: STAFF });
  demoServer = demoApp.getHttpServer();
});

beforeEach(reset);

afterAll(async () => {
  await reset();
  await frozenDelete(sql, "admin_audit", "actor = $1", [STAFF]);
  await sql.query("DELETE FROM account_roles WHERE principal = $1", [STAFF]);
  await demoApp.close();
  await app.close();
  await sql.end();
});

const upload = (bytes: Buffer, query = "") =>
  request(server).post(`${IMPORTS}${query}`).set(staff).set("Content-Type", XLSX_MIME).set("X-File-Name", "Bookshop.xlsx").send(bytes);

async function importSheet(bytes: Buffer) {
  const dry = await upload(bytes, "?dryRun=true");
  expect(dry.status, JSON.stringify(dry.body)).toBe(200);
  const res = await upload(bytes, `?confirm=${dry.body.planHash}`);
  expect([200, 201], JSON.stringify(res.body)).toContain(res.status);
  return res.body;
}

const sheetRows = async () => (await readFirstSheet(SHEET)) as TestCell[][];
const parsed = async () => parseBookshopSheet(await sheetRows()).rows;

const postCategory = (body: object, h: Record<string, string> = staff) => request(server).post(CATEGORIES).set(h).send(body);
const renameCategory = (id: string | number, body: object, h: Record<string, string> = staff) => request(server).patch(`${CATEGORIES}/${id}`).set(h).send(body);
const postProduct = (body: object, h: Record<string, string> = staff) => request(server).post(PRODUCTS).set(h).send(body);
const patchProduct = (id: string | number, body: object, h: Record<string, string> = staff) => request(server).patch(`${PRODUCTS}/${id}`).set(h).send(body);

/** A valid ISBN-13 that is not in the client's sheet: 978 + a 9-digit counter + check digit. */
function isbn(n: number): string {
  const body = `978${String(900_000_000 + n)}`;
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(body[i]) * (i % 2 === 0 ? 1 : 3);
  return `${body}${(10 - (sum % 10)) % 10}`;
}
const link = (code: string, affiliate = "3052") => `https://bookshop.org/a/${affiliate}/${code}`;

async function category(name: string, parentId?: number): Promise<{ id: number; slug: string; version: number }> {
  const res = await postCategory(parentId === undefined ? { name } : { name, parentId });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

/** A top-level category with one subcategory. */
async function books() {
  const top = await category("Aviation Books");
  const sub = await category("Kids", top.id);
  return { top, sub };
}

const newProduct = (subcategoryId: number, over: Record<string, unknown> = {}) => ({
  title: "Staff Made Book",
  author: "Pat Writer",
  subcategoryId,
  description: "A staff description.\nSecond line.",
  affiliateUrl: link(isbn(1)),
  ...over,
});

const audit = async (target: string) =>
  (await sql.query("SELECT action, actor, detail FROM admin_audit WHERE target = $1 ORDER BY id", [target])).rows;
const productRow = async (id: number | string) => (await sql.query("SELECT * FROM marketplace_products WHERE id = $1", [id])).rows[0];

/** The first subcategory the import made, with its top-level category. */
async function firstSub() {
  return (
    await sql.query(
      `SELECT c.id, c.name, c.slug, p.id AS top_id, p.name AS top_name, p.slug AS top_slug
       FROM marketplace_categories c JOIN marketplace_categories p ON p.id = c.parent_id ORDER BY c.id LIMIT 1`,
    )
  ).rows[0];
}

describe("category create", () => {
  it("creates a top-level category and a subcategory, slug from the name, version 1, sorted last among siblings", async () => {
    const top = await postCategory({ name: "  Aviation Books  " });
    expect(top.status).toBe(201);
    expect(top.body).toEqual({ id: expect.any(Number), parentId: null, slug: "aviation-books", name: "Aviation Books", version: 1 });
    const second = await postCategory({ name: "Gifts", parentId: null });
    expect(second.status).toBe(201);
    const sub = await postCategory({ name: "Kids", parentId: top.body.id });
    expect(sub.body).toEqual({ id: expect.any(Number), parentId: top.body.id, slug: "kids", name: "Kids", version: 1 });
    const sub2 = await postCategory({ name: "Adults", parentId: top.body.id });
    const orders = (await sql.query("SELECT id, sort_order FROM marketplace_categories")).rows;
    const order = (id: number) => orders.find((r) => Number(r.id) === id)?.sort_order;
    expect([order(top.body.id), order(second.body.id), order(sub.body.id), order(sub2.body.id)]).toEqual([0, 1, 0, 1]);
    expect(Number((await sql.query("SELECT count(*) AS n FROM marketplace_categories WHERE updated_at IS NOT NULL")).rows[0].n)).toBe(0);
  });

  it("can add a subcategory under a top-level category that already has products, and the admin tree shows version and zero products", async () => {
    await importSheet(SHEET);
    const before = await firstSub();
    const res = await postCategory({ name: "Brand New Shelf", parentId: Number(before.top_id) });
    expect(res.status).toBe(201);
    const tree = (await request(server).get(CATEGORIES).set(staff)).body.categories;
    const top = tree.find((t: { id: number }) => t.id === Number(before.top_id));
    expect(top.version).toBe(1);
    expect(top.subcategories.find((s: { id: number }) => s.id === res.body.id)).toEqual({ id: res.body.id, slug: "brand-new-shelf", name: "Brand New Shelf", version: 1, published: 0, total: 0 });
  });

  it("refuses a third level, an unknown parent, and a bad name or body", async () => {
    const { top, sub } = await books();
    for (const parentId of [sub.id, 999_999_999]) {
      const res = await postCategory({ name: "Deep", parentId });
      expect(res.status, String(parentId)).toBe(422);
      expect(res.body.error.code).toBe("content_invalid");
    }
    for (const name of ["   ", "!!!", "Line\nBreak", "<b>Bold</b>", "a\u0007b"]) {
      const res = await postCategory({ name, parentId: top.id });
      expect(res.status, JSON.stringify(name)).toBe(422);
    }
    for (const body of [{}, { name: "" }, { name: "x".repeat(81) }, { name: "Ok", parentId: 0 }, { name: "Ok", parentId: "1" }, { name: "Ok", slug: "mine" }]) {
      expect((await postCategory(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await sql.query("SELECT count(*)::int AS n FROM marketplace_categories")).rows[0].n).toBe(2);
  });

  it("a sibling with that slug or the same name ignoring case is 409 already_exists; the same name under another parent is fine", async () => {
    const { top, sub } = await books();
    for (const name of ["Aviation Books", "aviation   books", "AVIATION-BOOKS"]) {
      const res = await postCategory({ name });
      expect(res.status, name).toBe(409);
      expect(res.body.error.code).toBe("already_exists");
      expect(res.body).not.toHaveProperty("existingId");
    }
    expect((await postCategory({ name: "KIDS", parentId: top.id })).status).toBe(409);
    // Same name, different slug: a legacy row whose slug differs from its name.
    await sql.query("INSERT INTO marketplace_categories (parent_id, slug, name, sort_order, created_at, created_by) VALUES (NULL, 'legacy-slug', 'Zeta', 5, now(), 'test')");
    const clash = await postCategory({ name: "zeta" });
    expect(clash.status).toBe(409);
    expect(clash.body.error.message).toMatch(/Zeta/);
    // Another parent: allowed.
    const other = await category("Gifts");
    expect((await postCategory({ name: "Kids", parentId: other.id })).status).toBe(201);
    // A subcategory may share a top-level category's name.
    expect((await postCategory({ name: "Aviation Books", parentId: other.id })).status).toBe(201);
    expect(sub.id).toBeGreaterThan(0);
  });

  it("a new category with no published product stays hidden from the public reads", async () => {
    await books();
    const res = await request(server).get("/v1/public/marketplace/categories");
    expect(res.body).toEqual({ categories: [] });
  });

  it("writes one audit row with the ids, version and a name diff", async () => {
    const top = await category("Aviation Books");
    const rows = await audit(`mkt-category-${top.id}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: "marketplace_edit", actor: STAFF });
    expect(rows[0].detail).toMatchObject({ categoryId: top.id, parentId: null, version: 1, created: true, diff: [{ field: "name", from: null, to: "Aviation Books" }] });
  });
});

describe("category rename", () => {
  it("renames, keeps the slug, bumps the version, sets updated_by and audits", async () => {
    const { sub } = await books();
    const res = await renameCategory(sub.id, { version: 1, name: "Young Readers" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ id: sub.id, parentId: expect.any(Number), slug: "kids", name: "Young Readers", version: 2 });
    const row = (await sql.query("SELECT updated_by, updated_at FROM marketplace_categories WHERE id = $1", [sub.id])).rows[0];
    expect(row.updated_by).toBe(STAFF);
    expect(row.updated_at).toBeInstanceOf(Date);
    const rows = await audit(`mkt-category-${sub.id}`);
    expect(rows).toHaveLength(2);
    expect(rows[1].detail).toMatchObject({ categoryId: sub.id, fromVersion: 1, version: 2, diff: [{ field: "name", from: "Kids", to: "Young Readers" }] });
  });

  it("a stale version is 409 version_conflict, an unknown or malformed id is 404, a bad name is 422, an extra key is 400", async () => {
    const { sub } = await books();
    expect((await renameCategory(sub.id, { version: 1, name: "One" })).status).toBe(200);
    const stale = await renameCategory(sub.id, { version: 1, name: "Two" });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("version_conflict");
    expect((await renameCategory(999_999_999, { version: 1, name: "X" })).status).toBe(404);
    expect((await renameCategory("abc", { version: 1, name: "X" })).status).toBe(404);
    // Stateless 422 comes before the row is read: even a stale version with a bad name is 422.
    expect((await renameCategory(sub.id, { version: 1, name: "<b>" })).status).toBe(422);
    expect((await renameCategory(sub.id, { version: 2, name: "!!!" })).status).toBe(422);
    expect((await renameCategory(sub.id, { version: 2, name: "Ok", slug: "new" })).status).toBe(400);
    expect((await renameCategory(sub.id, { name: "Ok" })).status).toBe(400);
    expect((await sql.query("SELECT name, version FROM marketplace_categories WHERE id = $1", [sub.id])).rows[0]).toEqual({ name: "One", version: 2 });
  });

  it("a rename to a sibling's slug or name (ignoring case) is 409 already_exists; the stale check comes first", async () => {
    const { top, sub } = await books();
    await category("Adults", top.id);
    await sql.query("INSERT INTO marketplace_categories (parent_id, slug, name, sort_order, created_at, created_by) VALUES ($1, 'legacy-slug', 'Zeta', 5, now(), 'test')", [top.id]);
    for (const name of ["Adults", "ADULTS", "adults", "Zeta", "zeta"]) {
      const res = await renameCategory(sub.id, { version: 1, name });
      expect(res.status, name).toBe(409);
      expect(res.body.error.code).toBe("already_exists");
    }
    expect((await renameCategory(sub.id, { version: 7, name: "Adults" })).body.error.code).toBe("version_conflict");
    // The same name under a different parent is fine; a top-level rename clashes only with top-levels.
    const other = await category("Gifts");
    const lone = await category("Adults", other.id);
    expect((await renameCategory(lone.id, { version: 1, name: "Kids" })).status).toBe(200);
    expect((await renameCategory(sub.id, { version: 1, name: "Gifts" })).status).toBe(200);
    expect((await renameCategory(top.id, { version: 1, name: "gifts" })).status).toBe(409);
    expect((await sql.query("SELECT version FROM marketplace_categories WHERE id = $1", [sub.id])).rows[0].version).toBe(2);
  });

  it("the same name writes nothing; a case-only change is a rename", async () => {
    const { sub } = await books();
    const same = await renameCategory(sub.id, { version: 1, name: "  Kids " });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ name: "Kids", version: 1 });
    expect((await sql.query("SELECT updated_at FROM marketplace_categories WHERE id = $1", [sub.id])).rows[0].updated_at).toBeNull();
    expect(await audit(`mkt-category-${sub.id}`)).toHaveLength(1);
    const cased = await renameCategory(sub.id, { version: 1, name: "KIDS" });
    expect(cased.body).toMatchObject({ slug: "kids", name: "KIDS", version: 2 });
  });

  it("a renamed category shows its new name under the same slug on the public reads", async () => {
    await importSheet(SHEET);
    const sub = await firstSub();
    const { rows: [p] } = await sql.query("SELECT id, slug FROM marketplace_products WHERE category_id = $1 ORDER BY id LIMIT 1", [sub.id]);
    expect((await patchProduct(p.id, { version: 1, published: true })).status).toBe(200);
    const renamed = await renameCategory(sub.id, { version: 1, name: "Renamed Shelf" });
    expect(renamed.status).toBe(200);
    const pub = (await request(server).get("/v1/public/marketplace/categories")).body.categories;
    const top = pub.find((t: { slug: string }) => t.slug === sub.top_slug);
    expect(top.subcategories).toEqual([{ slug: sub.slug, name: "Renamed Shelf", count: 1 }]);
    const list = await request(server).get(`/v1/public/marketplace/products?category=${sub.top_slug}&subcategory=${sub.slug}`);
    expect(list.body.total).toBe(1);
    expect((await request(server).get(`/v1/public/marketplace/products/${p.slug}`)).body.subcategory).toEqual({ slug: sub.slug, name: "Renamed Shelf" });
  });
});

describe("product create", () => {
  it("creates an unpublished, unfeatured Bookshop product with the link rebuilt, no sheet row, and audits it", async () => {
    const { sub } = await books();
    const code = isbn(1);
    const res = await postProduct(newProduct(sub.id, { title: "  Staff Made Book ", affiliateUrl: ` ${link(code, "777")} ` }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      slug: `staff-made-book-${code}`,
      title: "Staff Made Book",
      author: "Pat Writer",
      retailer: "bookshop",
      affiliateUrl: link(code, "777"),
      isbn: code,
      bookshop: { affiliateId: "777", isbn: code },
      description: "A staff description.\nSecond line.",
      published: false,
      featured: false,
      version: 1,
      sourceRow: null,
      linkByStaff: false,
      imageMediaId: null,
      category: { slug: "aviation-books", name: "Aviation Books" },
      subcategory: { slug: "kids", name: "Kids" },
    });
    const rows = await audit(`mkt-${res.body.id}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: "marketplace_edit", actor: STAFF });
    expect(rows[0].detail).toMatchObject({ productId: res.body.id, version: 1, created: true });
    expect(rows[0].detail.diff).toEqual(expect.arrayContaining([{ field: "title", from: null, to: "Staff Made Book" }]));
    // Unpublished: not public until staff publish it.
    expect((await request(server).get(`/v1/public/marketplace/products/${res.body.slug}`)).status).toBe(404);
    expect((await request(server).get(PRODUCTS).set(staff)).body.products).toHaveLength(1);
    expect((await patchProduct(res.body.id, { version: 1, published: true })).status).toBe(200);
    expect((await request(server).get(`/v1/public/marketplace/products/${res.body.slug}`)).status).toBe(200);
  });

  it("keeps the description's line breaks and tabs and turns CRLF into LF, like the sheet", async () => {
    const { sub } = await books();
    const res = await postProduct(newProduct(sub.id, { description: "One.\r\nTwo.\tTab" }));
    expect(res.status).toBe(201);
    expect(res.body.description).toBe("One.\nTwo.\tTab");
  });

  it("refuses each bad value with 422 content_invalid and writes nothing", async () => {
    const { sub } = await books();
    const bad: [string, Record<string, unknown>][] = [
      ["markup in the title", { title: "<b>Bold</b>" }],
      ["markup in the description", { description: "Nice <script>alert(1)</script>" }],
      ["a control character", { author: "Pat\u0000" }],
      ["a bidi override", { title: "Planes ‮oG" }],
      ["a multi-line title", { title: "One\nTwo" }],
      ["a multi-line author", { author: "One\tTwo" }],
      ["a blank title", { title: "   " }],
      ["a blank description", { description: " \n " }],
      ["http link", { affiliateUrl: `http://bookshop.org/a/3052/${isbn(1)}` }],
      ["another host", { affiliateUrl: `https://bookshop.org.evil.com/a/3052/${isbn(1)}` }],
      ["a query string", { affiliateUrl: `${link(isbn(1))}?x=1` }],
      ["a failed ISBN checksum", { affiliateUrl: link("9781452128990") }],
    ];
    for (const [name, over] of bad) {
      const res = await postProduct(newProduct(sub.id, over));
      expect(res.status, name).toBe(422);
      expect(res.body.error.code, name).toBe("content_invalid");
    }
    expect((await sql.query("SELECT count(*)::int AS n FROM marketplace_products")).rows[0].n).toBe(0);
  });

  it("refuses a structure problem with 400 (and the stateless 422 never beats it)", async () => {
    const { sub } = await books();
    const body = newProduct(sub.id);
    for (const over of [{ title: "x".repeat(301) }, { description: "x".repeat(10_001) }, { subcategoryId: 0 }, { subcategoryId: "1" }, { extra: 1 }, { title: undefined }, { affiliateUrl: "x".repeat(2049) }]) {
      expect((await postProduct({ ...body, ...over })).status, JSON.stringify(over)).toBe(400);
    }
  });

  it("an unknown or top-level subcategory is 422", async () => {
    const { top } = await books();
    for (const subcategoryId of [top.id, 999_999_999]) {
      const res = await postProduct(newProduct(subcategoryId));
      expect(res.status, String(subcategoryId)).toBe(422);
      expect(res.body.error.code).toBe("content_invalid");
    }
  });

  it("an ISBN from the import is 409 already_exists naming the existing product; a retried create is 409 too", async () => {
    await importSheet(SHEET);
    const sub = await firstSub();
    const [existing] = (await sql.query("SELECT id, isbn FROM marketplace_products ORDER BY id LIMIT 1")).rows;
    const res = await postProduct(newProduct(Number(sub.id), { affiliateUrl: link(existing.isbn) }));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("already_exists");
    expect(res.body.error.message).toContain(`product ${existing.id}`);
    expect(res.body.existingId).toBe(Number(existing.id));
    const first = await postProduct(newProduct(Number(sub.id)));
    expect(first.status).toBe(201);
    const again = await postProduct(newProduct(Number(sub.id)));
    expect(again.status).toBe(409);
    expect(again.body.error.message).toContain(`product ${first.body.id}`);
    expect(again.body.existingId).toBe(first.body.id);
    // The same ISBN under another title is the same book.
    expect((await postProduct(newProduct(Number(sub.id), { title: "Another Title" }))).status).toBe(409);
  });

  it("a staff product is a not-in-sheet product and leaves the public reads right", async () => {
    await importSheet(SHEET);
    const sub = await firstSub();
    const created = await postProduct(newProduct(Number(sub.id)));
    expect(created.status).toBe(201);
    const res = await upload(SHEET, "?dryRun=true");
    expect(res.body.counts).toMatchObject({ added: 0, changed: 0, unchanged: 56, notInSheet: 1 });
    expect((await request(server).get("/v1/public/marketplace/products")).body.total).toBe(0);
    const admin = (await request(server).get(PRODUCTS).set(staff)).body;
    expect(admin.total).toBe(57);
    expect(admin.products.find((p: { id: number }) => p.id === created.body.id)).toMatchObject({ sourceRow: null, published: false });
  });
});

describe("product link edit", () => {
  async function imported() {
    await importSheet(SHEET);
    const { rows: [p] } = await sql.query("SELECT id, isbn, affiliate_url, version FROM marketplace_products ORDER BY id LIMIT 1");
    return p as { id: number; isbn: string; affiliate_url: string; version: number };
  }

  it("another ISBN is 422, the same ISBN under another affiliate id is rebuilt, flagged and audited with the ids", async () => {
    const p = await imported();
    const other = await patchProduct(p.id, { version: 1, affiliateUrl: link(isbn(2)) });
    expect(other.status).toBe(422);
    expect(other.body.error.code).toBe("content_invalid");
    expect((await productRow(p.id)).version).toBe(1);

    const res = await patchProduct(p.id, { version: 1, affiliateUrl: ` ${link(p.isbn, "4242")} ` });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ affiliateUrl: link(p.isbn, "4242"), bookshop: { affiliateId: "4242", isbn: p.isbn }, linkByStaff: true, version: 2 });
    expect(await productRow(p.id)).toMatchObject({ link_by_staff: true, affiliate_url: link(p.isbn, "4242"), updated_by: STAFF });
    const rows = await audit(`mkt-${p.id}`);
    expect(rows).toHaveLength(1);
    expect(rows[0].detail).toMatchObject({
      productId: Number(p.id),
      fromVersion: 1,
      version: 2,
      diff: [{ field: "affiliateUrl", from: p.affiliate_url, to: link(p.isbn, "4242") }],
      affiliateId: { from: p.affiliate_url.split("/")[4], to: "4242" },
    });
  });

  it("a link that rebuilds to the stored one writes nothing and leaves the flag", async () => {
    const p = await imported();
    const same = await patchProduct(p.id, { version: 1, affiliateUrl: ` ${p.affiliate_url} ` });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ version: 1, linkByStaff: false });
    expect(await audit(`mkt-${p.id}`)).toHaveLength(0);
    // Changed, then edited back to the same: version 2 flagged, the repeat writes nothing.
    expect((await patchProduct(p.id, { version: 1, affiliateUrl: link(p.isbn, "4242") })).status).toBe(200);
    const again = await patchProduct(p.id, { version: 2, affiliateUrl: link(p.isbn, "4242") });
    expect(again.body).toMatchObject({ version: 2, linkByStaff: true });
    expect(await audit(`mkt-${p.id}`)).toHaveLength(1);
  });

  it("affiliateUrl can ride with publish; title or description with it is still 400; a bad link is 422 before the version is read", async () => {
    const p = await imported();
    expect((await patchProduct(p.id, { version: 1, affiliateUrl: link(p.isbn), title: "Nope" })).status).toBe(400);
    expect((await patchProduct(p.id, { version: 1, affiliateUrl: link(p.isbn), description: "Nope" })).status).toBe(400);
    expect((await patchProduct(p.id, { version: 1, affiliateUrl: "" })).status).toBe(400);
    expect((await patchProduct(p.id, { version: 1, affiliateUrl: `${link(p.isbn)}?x=1` })).status).toBe(422);
    expect((await patchProduct(p.id, { version: 9, affiliateUrl: "https://example.com/x" })).status).toBe(422);
    // Row-dependent 422 comes after the version fence.
    expect((await patchProduct(p.id, { version: 9, affiliateUrl: link(isbn(2)) })).body.error.code).toBe("version_conflict");
    expect((await patchProduct(999_999_999, { version: 1, affiliateUrl: link(p.isbn) })).status).toBe(404);
    const both = await patchProduct(p.id, { version: 1, published: true, affiliateUrl: link(p.isbn, "4242") });
    expect(both.body).toMatchObject({ published: true, linkByStaff: true, version: 2 });
    expect((await audit(`mkt-${p.id}`))[0]!.detail.diff).toEqual([
      { field: "published", from: false, to: true },
      { field: "affiliateUrl", from: p.affiliate_url, to: link(p.isbn, "4242") },
    ]);
  });

  it("publish alone does not set the flag", async () => {
    const p = await imported();
    expect((await patchProduct(p.id, { version: 1, published: true })).body.linkByStaff).toBe(false);
  });
});

describe("who may call them", () => {
  const calls: [string, (h: Record<string, string>, via?: ReturnType<NestExpressApplication["getHttpServer"]>) => request.Test][] = [
    ["POST categories", (h, via = server) => request(via).post(CATEGORIES).set(h).send({ name: "Gifts" })],
    ["PATCH categories/:id", (h, via = server) => request(via).patch(`${CATEGORIES}/1`).set(h).send({ version: 1, name: "Gifts" })],
    ["POST products", (h, via = server) => request(via).post(PRODUCTS).set(h).send(newProduct(1))],
    ["PATCH products/:id", (h, via = server) => request(via).patch(`${PRODUCTS}/1`).set(h).send({ version: 1, affiliateUrl: link(isbn(1)) })],
  ];

  it.each(calls)("%s: 401 without a token, 403 for a player and for the demo account", async (_name, call) => {
    expect((await call({ "X-Client": "web" })).status).toBe(401);
    expect((await call(player)).status).toBe(403);
    expect((await call(staff, demoServer)).status).toBe(403);
  });

  it("the demo account's refusal writes nothing", async () => {
    await request(demoServer).post(CATEGORIES).set(staff).send({ name: "Gifts" });
    expect((await sql.query("SELECT count(*)::int AS n FROM marketplace_categories")).rows[0].n).toBe(0);
  });
});

describe("concurrency", () => {
  it("two parallel creates of one category slug give 201 and 409", async () => {
    const [a, b] = await Promise.all([postCategory({ name: "Gifts" }), postCategory({ name: "gifts" })]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect([a, b].find((r) => r.status === 409)!.body.error.code).toBe("already_exists");
    expect((await sql.query("SELECT count(*)::int AS n FROM marketplace_categories")).rows[0].n).toBe(1);
  });

  it("two parallel creates of one ISBN give 201 and 409", async () => {
    const { sub } = await books();
    const [a, b] = await Promise.all([postProduct(newProduct(sub.id)), postProduct(newProduct(sub.id, { title: "Other Title" }))]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect([a, b].find((r) => r.status === 409)!.body.error.code).toBe("already_exists");
    expect((await sql.query("SELECT count(*)::int AS n FROM marketplace_products")).rows[0].n).toBe(1);
    const winner = [a, b].find((r) => r.status === 201)!;
    expect([a, b].find((r) => r.status === 409)!.body.existingId).toBe(winner.body.id);
  });

  it("a create waits while the import lock is held in another connection, then goes ahead", async () => {
    const holder = await sql.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('marketplace-import', 0))");
      let finished = false;
      const pending = postCategory({ name: "Gifts" }).then((res) => {
        finished = true;
        return res;
      });
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(finished).toBe(false);
      expect((await sql.query("SELECT count(*)::int AS n FROM marketplace_categories")).rows[0].n).toBe(0);
      await holder.query("COMMIT");
      const res = await pending;
      expect(res.status).toBe(201);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
  });

  it("the other staff writes wait for the lock too, and a link edit does not", async () => {
    const { top, sub } = await books();
    const made = await postProduct(newProduct(sub.id));
    const holder = await sql.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('marketplace-import', 0))");
      const state = { rename: false, product: false };
      const rename = renameCategory(sub.id, { version: 1, name: "Young Readers" }).then((r) => ((state.rename = true), r));
      const product = postProduct(newProduct(sub.id, { affiliateUrl: link(isbn(5)) })).then((r) => ((state.product = true), r));
      // PATCH products/:id takes no advisory lock: it answers while the lock is held.
      const link_ = await patchProduct(made.body.id, { version: 1, affiliateUrl: link(isbn(1), "4242") });
      expect(link_.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(state).toEqual({ rename: false, product: false });
      await holder.query("COMMIT");
      expect((await rename).status).toBe(200);
      expect((await product).status).toBe(201);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
    expect(top.id).toBeGreaterThan(0);
  });

  it("a confirm after a staff create of a sheet ISBN is 409 plan_changed", async () => {
    const { sub } = await books();
    const dry = await upload(SHEET, "?dryRun=true");
    expect(dry.body.counts.added).toBe(56);
    const [first] = await parsed();
    const created = await postProduct({
      title: first!.title,
      author: first!.author,
      subcategoryId: sub.id,
      description: first!.description,
      affiliateUrl: first!.affiliateUrl,
    });
    expect(created.status).toBe(201);
    const res = await upload(SHEET, `?confirm=${dry.body.planHash}`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("plan_changed");
  });

  it("bulk publish and an import serialise on the same lock", async () => {
    await importSheet(SHEET);
    const holder = await sql.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('marketplace-import', 0))");
      const { MarketplaceService } = await import("../src/marketplace/marketplace.service.js");
      const service = app.get(MarketplaceService);
      let done = false;
      const bulk = service.bulkSetPublished({}, true, STAFF, true).then((r) => ((done = true), r));
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(done).toBe(false);
      await holder.query("COMMIT");
      expect((await bulk).changed).toHaveLength(56);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
  });
});

describe("re-import after staff edits", () => {
  async function pick() {
    await importSheet(SHEET);
    const rows = await parsed();
    const { rows: [p] } = await sql.query("SELECT id, isbn, category_id FROM marketplace_products ORDER BY id LIMIT 1");
    const row = rows.find((r) => r.isbn === p.isbn)!;
    return { id: Number(p.id), isbn: p.isbn as string, categoryId: Number(p.category_id), row, rows };
  }

  /** The sheet with `isbn`'s row edited. */
  async function edited(code: string, change: (cells: TestCell[]) => void) {
    const rows = await sheetRows();
    const at = rows.findIndex((r) => typeof r[4] === "string" && r[4].endsWith(code));
    change(rows[at]!);
    return xlsx(rows);
  }

  it("keeps a staff rename (categoryNamesKept), reports a staff link (staff_link), and a confirm overwrites the link and clears the flag", async () => {
    const { id, isbn: code, categoryId, row } = await pick();
    const sub = (await sql.query("SELECT c.id, c.slug, c.name, p.name AS top_name, p.id AS top_id FROM marketplace_categories c JOIN marketplace_categories p ON p.id = c.parent_id WHERE c.id = $1", [categoryId])).rows[0];
    expect((await renameCategory(sub.id, { version: 1, name: "Renamed Shelf" })).status).toBe(200);
    expect((await patchProduct(id, { version: 1, affiliateUrl: link(code, "4242") })).status).toBe(200);

    const dry = await upload(SHEET, "?dryRun=true");
    expect(dry.status).toBe(200);
    expect(dry.body.counts).toMatchObject({ added: 0, changed: 1 });
    expect(dry.body.categoriesAdded).toEqual([]);
    expect(dry.body.categoryNamesKept).toEqual([{ category: sub.top_name, subcategory: "Renamed Shelf", stored: "Renamed Shelf", sheet: row.subcategory }]);
    expect(dry.body.changed).toEqual([{ row: row.row, isbn: code, title: row.title, fields: ["affiliateUrl"] }]);
    expect(dry.body.staffOverwrites).toEqual([{ row: row.row, isbn: code, title: row.title, fields: ["affiliateUrl"], reasons: ["staff_link"] }]);
    expect(dry.body.categoryNameClashes).toEqual([]);

    const res = await upload(SHEET, `?confirm=${dry.body.planHash}`);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await productRow(id)).toMatchObject({ affiliate_url: link(code, "3052"), link_by_staff: false, version: 3, source_row: row.row });
    // The import kept the stored name and made no look-alike category.
    expect((await sql.query("SELECT name FROM marketplace_categories WHERE id = $1", [sub.id])).rows[0].name).toBe("Renamed Shelf");
    expect(res.body.categoriesAdded).toEqual([]);
    const next = await upload(SHEET);
    expect(next.status).toBe(200);
    expect(next.body.applied).toBe(false);
    expect(next.body.staffOverwrites).toEqual([]);
  });

  it("a sheet that only differs in category names still returns applied: false, and lists what it kept", async () => {
    const { categoryId } = await pick();
    await renameCategory(categoryId, { version: 1, name: "Renamed Shelf" });
    const res = await upload(SHEET);
    expect(res.status).toBe(200);
    expect(res.body.applied).toBe(false);
    expect(res.body.counts).toMatchObject({ added: 0, changed: 0 });
    expect(res.body.categoryNamesKept).toHaveLength(1);
  });

  it("a staff-created ISBN in the sheet is listed as staff_created; a confirm applies, gives it a sheet row and keeps it", async () => {
    await importSheet(await xlsx((await sheetRows()).slice(0, -1))); // all but the last row
    const rows = await parsed();
    const last = rows[rows.length - 1]!;
    const sub = (await sql.query("SELECT id FROM marketplace_categories WHERE parent_id IS NOT NULL ORDER BY id LIMIT 1")).rows[0];
    const created = await postProduct({ title: "Staff Title", author: last.author, subcategoryId: Number(sub.id), description: last.description, affiliateUrl: last.affiliateUrl });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const dry = await upload(SHEET, "?dryRun=true");
    expect(dry.body.counts).toMatchObject({ added: 0, changed: 1, unchanged: 55 });
    const overwrite = dry.body.staffOverwrites.find((o: { isbn: string }) => o.isbn === last.isbn);
    expect(overwrite).toMatchObject({ row: last.row, title: last.title, reasons: ["staff_created"] });
    expect(overwrite.fields).toContain("title");
    expect(dry.body.changed.some((c: { isbn: string }) => c.isbn === last.isbn)).toBe(true);

    const res = await upload(SHEET, `?confirm=${dry.body.planHash}`);
    expect(res.status).toBe(201);
    expect(await productRow(created.body.id)).toMatchObject({ title: last.title, source_row: last.row, link_by_staff: false, version: 2, slug: created.body.slug });
    const again = await upload(SHEET);
    expect(again.body.applied).toBe(false);
    expect(again.body.staffOverwrites).toEqual([]);
  });

  it("a staff-created product identical to its sheet row is not written: nothing listed, source_row stays null", async () => {
    await importSheet(await xlsx((await sheetRows()).slice(0, -1)));
    const rows = await parsed();
    const last = rows[rows.length - 1]!;
    const sub = (await sql.query(
      `SELECT c.id FROM marketplace_categories c JOIN marketplace_categories p ON p.id = c.parent_id WHERE p.slug = $1 AND c.slug = $2`,
      [(await import("../src/marketplace/bookshop-import.js")).slugify(last.category), (await import("../src/marketplace/bookshop-import.js")).slugify(last.subcategory)],
    )).rows[0];
    expect(sub, "the last row's category exists from the other rows").toBeDefined();
    const created = await postProduct({ title: last.title, author: last.author, subcategoryId: Number(sub.id), description: last.description, affiliateUrl: last.affiliateUrl });
    expect(created.status).toBe(201);
    const res = await upload(SHEET);
    expect(res.status).toBe(200);
    expect(res.body.applied).toBe(false);
    expect(res.body.counts).toMatchObject({ added: 0, changed: 0, unchanged: 56 });
    expect(res.body.staffOverwrites).toEqual([]);
    expect((await productRow(created.body.id)).source_row).toBeNull();
  });

  it("flag lifecycle: kept and nothing listed when the sheet link equals the staff link; an import update clears it even then", async () => {
    const { id, isbn: code, row } = await pick();
    expect((await patchProduct(id, { version: 1, affiliateUrl: link(code, "4242") })).status).toBe(200);
    const sameLink = await edited(code, (cells) => (cells[4] = link(code, "4242")));
    const quiet = await upload(sameLink);
    expect(quiet.status).toBe(200);
    expect(quiet.body).toMatchObject({ applied: false, staffOverwrites: [] });
    expect(quiet.body.counts.changed).toBe(0);
    expect(await productRow(id)).toMatchObject({ link_by_staff: true, version: 2 });

    // A text change with the same link: the product is changed, but only its link was staff work and that is not overwritten.
    const retitled = await edited(code, (cells) => {
      cells[0] = "A Corrected Title";
      cells[4] = link(code, "4242");
    });
    const dry = await upload(retitled, "?dryRun=true");
    expect(dry.body.changed).toEqual([{ row: row.row, isbn: code, title: "A Corrected Title", fields: ["title"] }]);
    expect(dry.body.staffOverwrites).toEqual([]);
    expect((await upload(retitled, `?confirm=${dry.body.planHash}`)).status).toBe(201);
    expect(await productRow(id)).toMatchObject({ title: "A Corrected Title", link_by_staff: false, affiliate_url: link(code, "4242"), version: 3 });
  });

  it("an import insert leaves link_by_staff false", async () => {
    await importSheet(SHEET);
    expect((await sql.query("SELECT count(*)::int AS n FROM marketplace_products WHERE link_by_staff")).rows[0].n).toBe(0);
  });

  it("lists a new category whose name equals an existing sibling's (ignoring case); the lists are not in the plan hash", async () => {
    const { categoryId, row } = await pick();
    const sub = (await sql.query("SELECT c.id, c.slug, p.name AS top_name FROM marketplace_categories c JOIN marketplace_categories p ON p.id = c.parent_id WHERE c.id = $1", [categoryId])).rows[0];
    expect((await renameCategory(sub.id, { version: 1, name: "Children" })).status).toBe(200);
    // A sheet row now says "CHILDREN": a new slug ("children") under the same top, but the sibling "Children" (slug sub.slug) has that name.
    const changed = await edited(row.isbn, (cells) => (cells[3] = "CHILDREN"));
    const first = await upload(changed, "?dryRun=true");
    expect(first.body.categoriesAdded).toEqual([{ category: row.category, subcategory: "CHILDREN" }]);
    expect(first.body.categoryNameClashes).toEqual([{ category: row.category, subcategory: "CHILDREN", existingSlug: sub.slug }]);
    expect(first.body.staffOverwrites).toEqual([]);

    // A rename between dry run and confirm changes the lists, not the plan.
    expect((await renameCategory(sub.id, { version: 2, name: "Little Ones" })).status).toBe(200);
    const second = await upload(changed, "?dryRun=true");
    expect(second.body.categoryNameClashes).toEqual([]);
    expect(second.body.categoryNamesKept.length).toBeGreaterThan(0);
    expect(second.body.planHash).toBe(first.body.planHash);
    expect((await upload(changed, `?confirm=${first.body.planHash}`)).status).toBe(201);
  });
});
