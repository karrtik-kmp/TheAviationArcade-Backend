import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Migration 0035 (docs/plans/dealer-v2.md, slice B): over a database seeded at 0034, in a throwaway `_test` database that is dropped
// afterwards. The content_releases.deal_rule CHECK is widened to 'capped-distinct-answer'; an old 'nearest-ranks' row stays as it was.

const DB = "airplane_games_mig0035_test";
const MODULE = "aircraft-identifier-military";
let admin: pg.Client;
let dir: string;
let url: string;
let pool: pg.Pool;
let fullJournal: { entries: { tag: string }[] };

beforeAll(async () => {
  const base = new URL(process.env.DATABASE_URL ?? "");
  const target = new URL(base.toString());
  target.pathname = `/${DB}`;
  url = target.toString();
  admin = new pg.Client({ connectionString: new URL("/postgres", base).toString() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${DB}"`);
  dir = mkdtempSync(join(tmpdir(), "mig0035-"));
  cpSync("drizzle", dir, { recursive: true });
  fullJournal = JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8"));
  pool = new pg.Pool({ connectionString: url });
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await admin.end();
  rmSync(dir, { recursive: true, force: true });
});

/** Point the copied journal at the migrations up to and including `last` (a tag prefix such as "0034"). */
function journalUpTo(last: string): void {
  const journalPath = join(dir, "meta", "_journal.json");
  const entries = fullJournal.entries.filter((e) => e.tag.slice(0, 4) <= last);
  expect(entries.at(-1)?.tag.startsWith(last)).toBe(true);
  writeFileSync(journalPath, JSON.stringify({ ...fullJournal, entries }));
}

async function insertRelease(version: number, rule: string): Promise<string | null> {
  try {
    await pool.query(
      `INSERT INTO content_releases (module, version, basis, item_count, deal_rule, flight_kind, created_at, created_by)
       VALUES ($1, $2, 'mil-a1:1', 1, $3, 'choice', now(), 'test')`,
      [MODULE, version, rule],
    );
    return null;
  } catch (e) {
    const err = e as { code?: string; constraint?: string };
    return err.constraint ?? err.code ?? "unknown";
  }
}

describe("migration 0035", () => {
  it("at 0034 only nearest-ranks is accepted; after 0035 the old row is unchanged and both values (and nothing else) are accepted", async () => {
    journalUpTo("0034");
    await migrate(drizzle({ client: pool }), { migrationsFolder: dir });
    expect(await insertRelease(1, "nearest-ranks")).toBeNull();
    expect(await insertRelease(2, "capped-distinct-answer")).toBe("content_releases_deal_rule_check");

    journalUpTo("0035");
    await migrate(drizzle({ client: pool }), { migrationsFolder: dir });

    const old = await pool.query("SELECT deal_rule FROM content_releases WHERE module = $1 AND version = 1", [MODULE]);
    expect(old.rows).toEqual([{ deal_rule: "nearest-ranks" }]); // no backfill
    expect(await insertRelease(2, "capped-distinct-answer")).toBeNull();
    expect(await insertRelease(3, "nearest-ranks")).toBeNull();
    expect(await insertRelease(4, "lower-ranks")).toBe("content_releases_deal_rule_check");
    expect(await insertRelease(5, "capped")).toBe("content_releases_deal_rule_check");
  });
});
