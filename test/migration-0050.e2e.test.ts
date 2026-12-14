import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Migration 0050 (docs/plans/marketplace-staff-edit.md, T51): marketplace_categories.version (NOT NULL DEFAULT 1, >= 1) and nullable updated_at /
// updated_by (paired CHECK), marketplace_products.link_by_staff (NOT NULL DEFAULT false). Over a database seeded at 0049 with real rows, in a
// throwaway `_test` database dropped afterwards.

const DB = "airplane_games_mig0050_test";
let admin: pg.Client;
let dir: string;
let pool: pg.Pool;

beforeAll(async () => {
  const base = new URL(process.env.DATABASE_URL ?? "");
  const target = new URL(base.toString());
  target.pathname = `/${DB}`;
  admin = new pg.Client({ connectionString: new URL("/postgres", base).toString() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${DB}"`);
  dir = mkdtempSync(join(tmpdir(), "mig0050-"));
  cpSync("drizzle", dir, { recursive: true });
  pool = new pg.Pool({ connectionString: target.toString() });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.tag.slice(0, 4) <= "0049") }));
  await migrate(drizzle({ client: pool }), { migrationsFolder: dir });
  writeFileSync(journalPath, JSON.stringify(journal));
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await admin.end();
  rmSync(dir, { recursive: true, force: true });
});

async function violated(run: Promise<unknown>): Promise<string | null> {
  try {
    await run;
    return null;
  } catch (e) {
    const err = e as { code?: string; constraint?: string };
    return err.constraint ?? err.code ?? "unknown";
  }
}
const insertCategory = (slug: string) =>
  pool.query(`INSERT INTO marketplace_categories (parent_id, slug, name, sort_order, created_at, created_by) VALUES (NULL, $1, $1, 0, now(), 'test') RETURNING id`, [slug]);

describe("migration 0050", () => {
  it("gives existing rows version 1, no rename and link_by_staff false, adds no index and sets lock_timeout first", async () => {
    const cat = Number((await insertCategory("books")).rows[0].id);
    const sub = Number(
      (await pool.query(`INSERT INTO marketplace_categories (parent_id, slug, name, sort_order, created_at, created_by) VALUES ($1, 'kids', 'Kids', 0, now(), 'test') RETURNING id`, [cat])).rows[0].id,
    );
    await pool.query(
      `INSERT INTO marketplace_products (slug, title, author, category_id, retailer, affiliate_url, isbn, description, created_at, updated_at, created_by, updated_by)
       VALUES ('planes-go-9781452128993', 'Planes Go', 'S', $1, 'bookshop', 'https://bookshop.org/a/3052/9781452128993', '9781452128993', 'd', now(), now(), 't', 't')`,
      [sub],
    );
    const indexesBefore = (await pool.query("SELECT indexname FROM pg_indexes WHERE tablename LIKE 'marketplace_%' ORDER BY indexname")).rows;
    const productBefore = (await pool.query("SELECT to_jsonb(p) AS j FROM marketplace_products p")).rows[0].j;

    await migrate(drizzle({ client: pool }), { migrationsFolder: dir }); // 0050

    const categories = (await pool.query("SELECT version, updated_at, updated_by FROM marketplace_categories")).rows;
    expect(categories).toHaveLength(2);
    expect(categories.every((c) => c.version === 1 && c.updated_at === null && c.updated_by === null)).toBe(true);
    expect((await pool.query("SELECT to_jsonb(p) AS j FROM marketplace_products p")).rows[0].j).toEqual({ ...productBefore, link_by_staff: false });
    expect((await pool.query("SELECT indexname FROM pg_indexes WHERE tablename LIKE 'marketplace_%' ORDER BY indexname")).rows).toEqual(indexesBefore);
    const file = readFileSync(join(dir, "0050_marketplace_staff_edit.sql"), "utf8");
    expect(file.indexOf("SET LOCAL lock_timeout = '5s'")).toBeGreaterThan(-1);
    expect(file.indexOf("SET LOCAL lock_timeout")).toBeLessThan(file.indexOf("ALTER TABLE"));
    const cols = await pool.query(
      `SELECT table_name, column_name, is_nullable, column_default FROM information_schema.columns
       WHERE (table_name = 'marketplace_categories' AND column_name IN ('version','updated_at','updated_by'))
          OR (table_name = 'marketplace_products' AND column_name = 'link_by_staff') ORDER BY table_name, column_name`,
    );
    expect(cols.rows.map((r) => `${r.table_name}.${r.column_name}:${r.is_nullable}:${r.column_default ?? ""}`)).toEqual([
      "marketplace_categories.updated_at:YES:",
      "marketplace_categories.updated_by:YES:",
      "marketplace_categories.version:NO:1",
      "marketplace_products.link_by_staff:NO:false",
    ]);
  });

  it("version is at least 1", async () => {
    const { id } = (await insertCategory("version-check")).rows[0];
    const set = (v: number) => pool.query("UPDATE marketplace_categories SET version = $1 WHERE id = $2", [v, id]);
    expect(await violated(set(2))).toBeNull();
    for (const bad of [0, -1]) expect(await violated(set(bad)), String(bad)).toBe("marketplace_categories_version_check");
  });

  it("updated_at and updated_by are both null or both set, and updated_by is 1 to 256 characters", async () => {
    const { id } = (await insertCategory("pair-check")).rows[0];
    const set = (at: string | null, by: string | null) => pool.query("UPDATE marketplace_categories SET updated_at = $1, updated_by = $2 WHERE id = $3", [at, by, id]);
    expect(await violated(set("2026-12-14T00:00:00Z", "firebase:p:u"))).toBeNull();
    expect(await violated(set("2026-12-14T00:00:00Z", "x".repeat(256)))).toBeNull();
    expect(await violated(set(null, null))).toBeNull();
    expect(await violated(set("2026-12-14T00:00:00Z", null))).toBe("marketplace_categories_updated_pair_check");
    expect(await violated(set(null, "firebase:p:u"))).toBe("marketplace_categories_updated_pair_check");
    expect(await violated(set("2026-12-14T00:00:00Z", ""))).toBe("marketplace_categories_updated_by_check");
    expect(await violated(set("2026-12-14T00:00:00Z", "x".repeat(257)))).toBe("marketplace_categories_updated_by_check");
  });

  it("link_by_staff is NOT NULL", async () => {
    expect(await violated(pool.query("UPDATE marketplace_products SET link_by_staff = NULL"))).toBe("23502");
    expect(await violated(pool.query("UPDATE marketplace_products SET link_by_staff = true"))).toBeNull();
  });
});
