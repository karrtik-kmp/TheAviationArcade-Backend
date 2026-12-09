import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Migration 0045 (docs/plans/member-hints.md, T31): over a database seeded at 0044, in a throwaway `_test` database that is dropped afterwards.
// The hint ledger kind CHECK admits `member_day_grant` (and still refuses an unknown kind; one row per date per player), and `trips` gains
// `member_day_grant`, false for every existing Trip, so a pre-migration Trip replays with no grant.

const DB = "airplane_games_mig0045_test";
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
  // A copy of the migrations folder whose journal stops at 0044.
  dir = mkdtempSync(join(tmpdir(), "mig0045-"));
  cpSync("drizzle", dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  journal.entries = journal.entries.filter((e: { tag: string }) => e.tag < "0045");
  expect(journal.entries.at(-1).tag.startsWith("0044")).toBe(true);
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
  pool.query("INSERT INTO hint_ledger (player_id, delta, kind, ref, created_at) VALUES ($1, 1, $2, $3, $4)", [PLAYER, kind, ref, T1]);

describe("migration 0045", () => {
  it("defaults trips.member_day_grant to false for an existing Trip, admits member_day_grant once per date and refuses unknown kinds", async () => {
    await migrate(drizzle({ client: pool }), { migrationsFolder: dir });
    await pool.query("INSERT INTO players (id, created_at, updated_at) VALUES ($1, $2, $2)", [PLAYER, T1]);
    await pool.query(
      `INSERT INTO trips (id, player_id, idempotency_key, module, rank, pleasure_cruise, status, rounds_banked, local_date, utc_offset_minutes,
         content_version, opened_at, expires_at)
       VALUES ($1, $2, 'k1', 'identifier', 'trainee', false, 'open', 0, '2026-01-01', 0, 'v1', $3, $3::timestamptz + interval '30 minutes')`,
      [TRIP, PLAYER, T1],
    );
    expect(await violated(ledger("member_day_grant", "2026-01-01"))).toBe("hint_ledger_kind_check"); // not before 0045

    await migrate(drizzle({ client: pool }), { migrationsFolder: "./drizzle" }); // to head

    const trip = (await pool.query("SELECT member_day_grant FROM trips WHERE id = $1", [TRIP])).rows[0];
    expect(trip).toEqual({ member_day_grant: false });
    expect(await violated(ledger("member_day_grant", "2026-01-01"))).toBeNull();
    expect(await violated(ledger("member_day_grant", "2026-01-01"))).toBe("hint_ledger_idempotency"); // paid once per date
    expect(await violated(ledger("member_day_grant", "2026-01-02"))).toBeNull();
    expect(await violated(ledger("day_streak_grant", "2026-01-01"))).toBeNull(); // another kind, the same ref
    expect(await violated(ledger("jackpot", "2026-01-03"))).toBe("hint_ledger_kind_check");
    expect(await violated(pool.query("UPDATE trips SET member_day_grant = true WHERE id = $1", [TRIP]))).toBeNull();
    expect(await violated(pool.query("UPDATE trips SET member_day_grant = NULL WHERE id = $1", [TRIP]))).toBe("23502");
  });
});
