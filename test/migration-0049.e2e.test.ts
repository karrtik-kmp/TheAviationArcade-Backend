import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Migration 0049 (docs/plans/potd-aircraft-featured-order.md, T47): three nullable aircraft text columns on media_submissions and on
// editorial_items (the entry's staff overrides), editorial_items.featured (NOT NULL DEFAULT false) and gallery_order, with CHECKs and no
// index (Gate G3). Over a database seeded at 0048 with real rows, in a throwaway `_test` database dropped afterwards.

const DB = "airplane_games_mig0049_test";
let admin: pg.Client;
let dir: string;
let pool: pg.Pool;
let secondMedia: number;

beforeAll(async () => {
  const base = new URL(process.env.DATABASE_URL ?? "");
  const target = new URL(base.toString());
  target.pathname = `/${DB}`;
  admin = new pg.Client({ connectionString: new URL("/postgres", base).toString() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${DB}"`);
  dir = mkdtempSync(join(tmpdir(), "mig0049-"));
  cpSync("drizzle", dir, { recursive: true });
  pool = new pg.Pool({ connectionString: target.toString() });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.tag.slice(0, 4) <= "0048") }));
  await migrate(drizzle({ client: pool }), { migrationsFolder: dir });
  writeFileSync(journalPath, JSON.stringify(journal));
  const m = await pool.query(
    `INSERT INTO media_items (owner, state, draft_version, created_by, updated_by, created_at, updated_at)
     VALUES ('firebase:demo-airplane-games:u1', 'unverified', 1, 'test', 'test', now(), now()), ('firebase:demo-airplane-games:u2', 'unverified', 1, 'test', 'test', now(), now()) RETURNING id`,
  );
  secondMedia = Number(m.rows[1].id);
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
describe("migration 0049", () => {
  it("adds the columns with defaults to existing rows, leaves them untouched, adds no index and sets lock_timeout first", async () => {
    await pool.query("INSERT INTO media_submissions (media_id, full_name, updated_at, updated_by) VALUES ($1, 'Pat', now(), 'test')", [secondMedia]);
    await pool.query(
      `INSERT INTO editorial_items (kind, media_id, status, data, created_at, updated_at, created_by, updated_by) VALUES ('plane-of-the-day', $1, 'draft', '{"title":"Old"}'::jsonb, now(), now(), 't', 't')`,
      [secondMedia],
    );
    const subBefore = (await pool.query("SELECT to_jsonb(s) AS j FROM media_submissions s")).rows[0].j;
    const itemBefore = (await pool.query("SELECT to_jsonb(e) AS j FROM editorial_items e")).rows[0].j;
    const indexesBefore = (await pool.query("SELECT indexname FROM pg_indexes WHERE tablename IN ('editorial_items','media_submissions') ORDER BY indexname")).rows;

    await migrate(drizzle({ client: pool }), { migrationsFolder: dir }); // 0049

    const sub = (await pool.query("SELECT to_jsonb(s) AS j FROM media_submissions s")).rows[0].j;
    expect(sub).toEqual({ ...subBefore, manufacturer: null, model: null, variant: null });
    const item = (await pool.query("SELECT to_jsonb(e) AS j FROM editorial_items e")).rows[0].j;
    expect(item).toEqual({ ...itemBefore, manufacturer: null, model: null, variant: null, featured: false, gallery_order: null });
    expect((await pool.query("SELECT indexname FROM pg_indexes WHERE tablename IN ('editorial_items','media_submissions') ORDER BY indexname")).rows).toEqual(indexesBefore);
    const file = readFileSync(join(dir, "0049_potd_aircraft_placement.sql"), "utf8");
    expect(file.indexOf("SET LOCAL lock_timeout = '5s'")).toBeGreaterThan(-1);
    expect(file.indexOf("SET LOCAL lock_timeout")).toBeLessThan(file.indexOf("ALTER TABLE"));
    const cols = await pool.query(
      `SELECT table_name, column_name, is_nullable, column_default FROM information_schema.columns
       WHERE (table_name = 'editorial_items' AND column_name IN ('manufacturer','model','variant','featured','gallery_order'))
          OR (table_name = 'media_submissions' AND column_name IN ('manufacturer','model','variant')) ORDER BY table_name, column_name`,
    );
    expect(cols.rows.map((r) => `${r.table_name}.${r.column_name}:${r.is_nullable}:${r.column_default ?? ""}`)).toEqual([
      "editorial_items.featured:NO:false",
      "editorial_items.gallery_order:YES:",
      "editorial_items.manufacturer:YES:",
      "editorial_items.model:YES:",
      "editorial_items.variant:YES:",
      "media_submissions.manufacturer:YES:",
      "media_submissions.model:YES:",
      "media_submissions.variant:YES:",
    ]);
  });

  it.each(["manufacturer", "model", "variant"])("the %s CHECK on both tables: 1 to 100 characters, no control characters, null allowed", async (col) => {
    for (const [table, write] of [
      ["media_submissions", (v: string | null) => pool.query(`UPDATE media_submissions SET ${col} = $1 WHERE media_id = $2`, [v, secondMedia])],
      ["editorial_items", (v: string | null) => pool.query(`UPDATE editorial_items SET ${col} = $1`, [v])],
    ] as const) {
      const name = `${table}_${col}_check`;
      expect(await violated(write("x")), table).toBeNull();
      expect(await violated(write("x".repeat(100)))).toBeNull();
      expect(await violated(write("\u{1F6E9}".repeat(100)))).toBeNull(); // length() counts code points
      expect(await violated(write(null))).toBeNull();
      for (const bad of ["", "x".repeat(101), "a\u0007b", "a\nb"]) expect(await violated(write(bad)), `${table} ${JSON.stringify(bad)}`).toBe(name);
    }
  });

  it("gallery_order is 1 to 10000 or null; featured is NOT NULL", async () => {
    const set = (v: number | null) => pool.query("UPDATE editorial_items SET gallery_order = $1", [v]);
    for (const ok of [1, 10000, null]) expect(await violated(set(ok)), String(ok)).toBeNull();
    for (const bad of [0, -1, 10001]) expect(await violated(set(bad)), String(bad)).toBe("editorial_items_gallery_order_check");
    expect(await violated(pool.query("UPDATE editorial_items SET featured = NULL"))).toBe("23502");
    expect(await violated(pool.query("UPDATE editorial_items SET featured = true"))).toBeNull();
  });
});
