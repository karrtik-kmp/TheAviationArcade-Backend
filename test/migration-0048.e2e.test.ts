import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Migration 0048 (docs/plans/server-dealt-matching.md D-9): the trip_decks format CHECK also allows 'matching.v1'. Nothing else changes (no
// column, no data). Over a database that has a Code Search deck at 0047, in a throwaway `_test` database that is dropped afterwards.

const DB = "airplane_games_mig0048_test";
const T1 = "2026-12-05T10:00:00.000Z";
const T2 = "2026-12-05T10:30:00.000Z";
const TRIP = "00000000-0000-4000-8000-000000000048";
const TRIP_2 = "00000000-0000-4000-8000-000000000042";
const RESTRICT_VIOLATION = "23001";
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
  dir = mkdtempSync(join(tmpdir(), "mig0048-"));
  cpSync("drizzle", dir, { recursive: true });
  pool = new pg.Pool({ connectionString: target.toString() });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.tag.slice(0, 4) <= "0047") }));
  await migrate(drizzle({ client: pool }), { migrationsFolder: dir });
  writeFileSync(journalPath, JSON.stringify(journal));
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await admin.end();
  rmSync(dir, { recursive: true, force: true });
});

const deck = (n = 10) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ itemId: `X-${i}`, itemVersion: 1 })));
const insertDeck = (tripId: string, format: string, body = deck()) =>
  pool.query("INSERT INTO trip_decks (trip_id, format, deck, created_at) VALUES ($1, $2, $3::jsonb, $4)", [tripId, format, body, T1]);
const insertTrip = (id: string, key: string, player = "p1") =>
  pool.query(
    `INSERT INTO trips (id, player_id, idempotency_key, module, rank, pleasure_cruise, status, rounds_banked, local_date, utc_offset_minutes, content_version, opened_at, expires_at)
     VALUES ($1, $5, $2, 'aircraft-identifier-military', 'trainee', false, 'open', 0, '2026-12-05', 0, 'r1-0123456789ab', $3, $4)`,
    [id, key, T1, T2, player],
  );
async function violated(run: Promise<unknown>): Promise<string | null> {
  try {
    await run;
    return null;
  } catch (e) {
    const err = e as { code?: string; constraint?: string };
    return err.constraint ?? err.code ?? "unknown";
  }
}

describe("migration 0048", () => {
  it("widens only the format CHECK: a grid.v1 deck survives, matching.v1 is accepted, others and the shape rule still refuse, the guard still holds", async () => {
    await pool.query("INSERT INTO players (id, created_at, updated_at) VALUES ('p1', $1, $1)", [T1]);
    await insertTrip(TRIP, "k1");
    await pool.query("INSERT INTO players (id, created_at, updated_at) VALUES ('p2', $1, $1)", [T1]);
    await insertTrip(TRIP_2, "k2", "p2");
    await insertDeck(TRIP, "grid.v1");
    expect(await violated(insertDeck(TRIP_2, "matching.v1"))).toBe("trip_decks_format_check"); // not yet at 0047
    const columnsBefore = (await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'trip_decks' ORDER BY column_name")).rows;
    const before = (await pool.query("SELECT to_jsonb(d) AS j FROM trip_decks d")).rows;

    await migrate(drizzle({ client: pool }), { migrationsFolder: dir }); // 0048

    expect((await pool.query("SELECT to_jsonb(d) AS j FROM trip_decks d")).rows).toEqual(before);
    expect((await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'trip_decks' ORDER BY column_name")).rows).toEqual(columnsBefore);
    const checks = (await pool.query(`SELECT conname, convalidated FROM pg_constraint WHERE conrelid = 'trip_decks'::regclass AND contype = 'c' ORDER BY conname`)).rows;
    expect(checks).toEqual([
      { conname: "trip_decks_deck_check", convalidated: true },
      { conname: "trip_decks_format_check", convalidated: true },
    ]);
    expect(await violated(insertDeck(TRIP_2, "matching.v2"))).toBe("trip_decks_format_check");
    expect(await violated(insertDeck(TRIP_2, "", deck()))).toBe("trip_decks_format_check");
    expect(await violated(insertDeck(TRIP_2, "matching.v1", deck(9)))).toBe("trip_decks_deck_check");
    expect(await violated(insertDeck(TRIP_2, "matching.v1"))).toBeNull();
    expect(await violated(pool.query("UPDATE trip_decks SET format = 'grid.v1' WHERE trip_id = $1", [TRIP_2]))).toBe(RESTRICT_VIOLATION);
    expect(await violated(pool.query("DELETE FROM trip_decks WHERE trip_id = $1", [TRIP_2]))).toBe(RESTRICT_VIOLATION);
  });

  it("is idempotent under the migrator (a second run changes nothing)", async () => {
    await migrate(drizzle({ client: pool }), { migrationsFolder: dir });
    expect((await pool.query("SELECT count(*)::int AS n FROM trip_decks")).rows[0].n).toBe(2);
  });
});
