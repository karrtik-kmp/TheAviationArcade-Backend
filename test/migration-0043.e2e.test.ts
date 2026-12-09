import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Migration 0043 (docs/plans/perfect-trip-bonus.md G1, G6): over a database seeded at 0042, in a throwaway `_test` database that is dropped
// afterwards. The Miles ledger kind CHECK admits `trip_bonus` (and still refuses an unknown kind); `trips` gains two integer columns that
// default to 0 for every existing Trip (a pre-migration completed Trip therefore reads "no bonus"), and both refuse a negative value.

const DB = "airplane_games_mig0043_test";
const T1 = "2026-01-01T00:00:00.000Z";
const PLAYER = "firebase:p:a";
const TRIP = "00000000-0000-4000-8000-000000000001";
let admin: pg.Client;
let dir: string;
let url: string;
let pool: pg.Pool;

beforeAll(async () => {
  const base = new URL(process.env.DATABASE_URL ?? "");
  const target = new URL(base.toString());
  target.pathname = `/${DB}`;
  url = target.toString();
  admin = new pg.Client({ connectionString: new URL("/postgres", base).toString() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${DB}"`);
  // A copy of the migrations folder whose journal stops at 0042.
  dir = mkdtempSync(join(tmpdir(), "mig0043-"));
  cpSync("drizzle", dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  journal.entries = journal.entries.filter((e: { tag: string }) => e.tag < "0043");
  expect(journal.entries.at(-1).tag.startsWith("0042")).toBe(true);
  writeFileSync(journalPath, JSON.stringify(journal));
  pool = new pg.Pool({ connectionString: url });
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

const ledger = (kind: string, ref: string) =>
  pool.query("INSERT INTO miles_ledger (player_id, delta, kind, ref, created_at) VALUES ($1, 1000, $2, $3, $4)", [PLAYER, kind, ref, T1]);

describe("migration 0043", () => {
  it("defaults the bonus columns to 0 for an existing completed Trip, admits trip_bonus and refuses unknown kinds and negatives", async () => {
    await migrate(drizzle({ client: pool }), { migrationsFolder: dir });
    await pool.query("INSERT INTO players (id, created_at, updated_at) VALUES ($1, $2, $2)", [PLAYER, T1]);
    await pool.query(
      `INSERT INTO trips (id, player_id, idempotency_key, module, rank, pleasure_cruise, status, rounds_banked, local_date, utc_offset_minutes,
         content_version, opened_at, expires_at, closed_at, outcome, correct, hint_used, best_streak, miles, status_points, go_around, night_trip,
         completion_local_date, catalog_version)
       VALUES ($1, $2, 'k1', 'identifier', 'trainee', false, 'completed', 10, '2026-01-01', 0, 'v1', $3, $3::timestamptz + interval '30 minutes', $3,
         'all_correct', 10, false, 10, 500, 500, false, false, '2026-01-01', 1)`,
      [TRIP, PLAYER, T1],
    );
    expect(await violated(ledger("trip_bonus", TRIP))).not.toBeNull(); // not before 0043

    await migrate(drizzle({ client: pool }), { migrationsFolder: "./drizzle" }); // to head

    const trip = (await pool.query("SELECT bonus_status_points, bonus_miles FROM trips WHERE id = $1", [TRIP])).rows[0];
    expect(trip).toEqual({ bonus_status_points: 0, bonus_miles: 0 });
    expect(await violated(ledger("trip_bonus", TRIP))).toBeNull();
    expect(await violated(ledger("trip_bonus", TRIP))).toBe("miles_ledger_idempotency"); // paid once per Trip
    expect(await violated(ledger("round_award", "r1"))).toBeNull();
    expect(await violated(ledger("jackpot", "r2"))).toBe("miles_ledger_kind_check");
    expect(await violated(pool.query("UPDATE trips SET bonus_status_points = -1 WHERE id = $1", [TRIP]))).toBe("trips_bonus_status_points_check");
    expect(await violated(pool.query("UPDATE trips SET bonus_miles = -1 WHERE id = $1", [TRIP]))).toBe("trips_bonus_miles_check");
    expect(await violated(pool.query("UPDATE trips SET bonus_status_points = 1000, bonus_miles = 1000 WHERE id = $1", [TRIP]))).toBeNull();
  });
});
