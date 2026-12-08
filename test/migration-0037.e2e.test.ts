import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Migration 0037 (docs/plans/plane-of-the-day-gallery.md, S0): over a database seeded at 0036, in a throwaway `_test` database that is
// dropped afterwards. pg_trgm, three media_submissions columns with their CHECKs, and the search indexes.

const DB = "airplane_games_mig0037_test";
let admin: pg.Client;
let dir: string;
let pool: pg.Pool;
let mediaId: number;

beforeAll(async () => {
  const base = new URL(process.env.DATABASE_URL ?? "");
  const target = new URL(base.toString());
  target.pathname = `/${DB}`;
  admin = new pg.Client({ connectionString: new URL("/postgres", base).toString() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${DB}"`);
  dir = mkdtempSync(join(tmpdir(), "mig0037-"));
  cpSync("drizzle", dir, { recursive: true });
  pool = new pg.Pool({ connectionString: target.toString() });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.tag.slice(0, 4) <= "0036") }));
  await migrate(drizzle({ client: pool }), { migrationsFolder: dir });
  writeFileSync(journalPath, JSON.stringify(journal));
  await migrate(drizzle({ client: pool }), { migrationsFolder: dir });
  const m = await pool.query(
    `INSERT INTO media_items (owner, state, draft_version, created_by, updated_by, created_at, updated_at)
     VALUES ('firebase:demo-airplane-games:u1', 'unverified', 1, 'test', 'test', now(), now()) RETURNING id`,
  );
  mediaId = Number(m.rows[0].id);
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await admin.end();
  rmSync(dir, { recursive: true, force: true });
});

/** Insert a submission row; null when accepted, else the violated constraint. */
async function insert(airport: string | null, name: string | null, link: string | null): Promise<string | null> {
  try {
    await pool.query(
      `INSERT INTO media_submissions (media_id, airport, public_name, public_link, updated_at, updated_by)
       VALUES ($1, $2, $3, $4, now(), 'test')`,
      [mediaId, airport, name, link],
    );
    return null;
  } catch (e) {
    const err = e as { constraint?: string; code?: string };
    return err.constraint ?? err.code ?? "unknown";
  }
}

describe("migration 0037", () => {
  it("creates pg_trgm and the search indexes", async () => {
    const ext = await pool.query("SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'");
    expect(ext.rowCount).toBe(1);
    const idx = await pool.query(
      "SELECT indexname, indexdef FROM pg_indexes WHERE indexname IN ('editorial_items_aircraft_trgm', 'media_submissions_public_name_trgm', 'media_submissions_airport')",
    );
    const defs = Object.fromEntries(idx.rows.map((r) => [r.indexname, r.indexdef as string]));
    expect(Object.keys(defs).sort()).toEqual(["editorial_items_aircraft_trgm", "media_submissions_airport", "media_submissions_public_name_trgm"]);
    expect(defs.editorial_items_aircraft_trgm).toMatch(/USING gin .*gin_trgm_ops.*plane-of-the-day/);
    expect(defs.media_submissions_public_name_trgm).toMatch(/USING gin .*gin_trgm_ops.*public_name IS NOT NULL/);
    expect(defs.media_submissions_airport).toMatch(/airport IS NOT NULL/);
  });

  it("keeps the keyset query on the existing editorial_items_kind_date index (no duplicate index added)", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL enable_seqscan = off");
      const plan = await c.query(
        `EXPLAIN SELECT id FROM editorial_items WHERE kind = 'plane-of-the-day' AND status IN ('scheduled', 'published')
         ORDER BY date_key DESC, id DESC LIMIT 25`,
      );
      expect(plan.rows.map((r) => r["QUERY PLAN"]).join("\n")).toContain("editorial_items_kind_date");
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
  });

  it("rejects bad links, names and airports, and accepts a valid row", async () => {
    expect(await insert(null, "Ann", "javascript:alert(1)")).toBe("media_submissions_public_link_check");
    expect(await insert(null, "Ann", "https://x.example/\u0001")).toBe("media_submissions_public_link_check");
    expect(await insert(null, "Ann", "https://x.example/a b")).toBe("media_submissions_public_link_check");
    expect(await insert(null, "Ann", `https://x.example/${"a".repeat(2040)}`)).toBe("media_submissions_public_link_check");
    expect(await insert(null, "Ann", null)).toBe("media_submissions_public_pair_check");
    expect(await insert(null, null, "https://x.example")).toBe("media_submissions_public_pair_check");
    expect(await insert(null, "A\u0001", "https://x.example")).toBe("media_submissions_public_name_check");
    expect(await insert(null, "", "https://x.example")).toBe("media_submissions_public_name_check");
    expect(await insert(null, "a".repeat(101), "https://x.example")).toBe("media_submissions_public_name_check");
    for (const bad of ["KL", "kl", "KLAXX", "KLA1"]) expect(await insert(bad, null, null)).toBe("media_submissions_airport_check");
    expect(await insert("KLAX", "Ann", "https://x.example/p?q=1")).toBeNull();
    const row = await pool.query("SELECT airport, public_name, public_link FROM media_submissions WHERE media_id = $1", [mediaId]);
    expect(row.rows).toEqual([{ airport: "KLAX", public_name: "Ann", public_link: "https://x.example/p?q=1" }]);
  });
});
