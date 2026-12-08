import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Migration 0038 (docs/plans/staff-grants.md, S1): over a database seeded at 0037, in a throwaway `_test` database that is dropped afterwards.
// rank_grants and pass_grants with their CHECKs, the append-only triggers, the player cascade and the two new audit actions.

const DB = "airplane_games_mig0038_test";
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
  dir = mkdtempSync(join(tmpdir(), "mig0038-"));
  cpSync("drizzle", dir, { recursive: true });
  pool = new pg.Pool({ connectionString: target.toString() });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.tag.slice(0, 4) <= "0037") }));
  await migrate(drizzle({ client: pool }), { migrationsFolder: dir });
  writeFileSync(journalPath, JSON.stringify(journal));
  await migrate(drizzle({ client: pool }), { migrationsFolder: dir });
  await pool.query("INSERT INTO players (id, created_at, updated_at) VALUES ('p1', now(), now()), ('p2', now(), now())");
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await admin.end();
  rmSync(dir, { recursive: true, force: true });
});

/** Run a statement; null when accepted, else the violated constraint (or the SQLSTATE and message for a trigger). */
async function run(sql: string, params: unknown[] = []): Promise<string | null> {
  try {
    await pool.query(sql, params);
    return null;
  } catch (e) {
    const err = e as { constraint?: string; code?: string; message?: string };
    return err.constraint ?? `${err.code}: ${err.message}`;
  }
}

const rank = (player: string, from: string, to: string, delta: number, reason = "Prize winner", actor = "firebase:demo-airplane-games:staff") =>
  run("INSERT INTO rank_grants (player_id, from_rank, to_rank, sp_delta, reason, actor) VALUES ($1, $2, $3, $4, $5, $6)", [player, from, to, delta, reason, actor]);
const pass = (player: string, endsAtSql: string, reason = "Prize winner") =>
  run(`INSERT INTO pass_grants (player_id, ends_at, reason, actor) VALUES ($1, ${endsAtSql}, $2, 'firebase:demo-airplane-games:staff')`, [player, reason]);

describe("migration 0038", () => {
  it("rank_grants CHECKs refuse a bad rank, a bad order, a zero delta, a bad reason and a bad actor", async () => {
    expect(await rank("p1", "trainee", "admiral", 5)).toBe("rank_grants_to_rank_check");
    expect(await rank("p1", "cadet", "captain", 5)).toBe("rank_grants_from_rank_check");
    expect(await rank("p1", "captain", "first-officer", 5)).toBe("rank_grants_order_check");
    expect(await rank("p1", "captain", "captain", 5)).toBe("rank_grants_order_check");
    expect(await rank("p1", "trainee", "captain", 0)).toBe("rank_grants_sp_delta_check");
    expect(await rank("p1", "trainee", "captain", -1)).toBe("rank_grants_sp_delta_check");
    expect(await rank("p1", "trainee", "captain", 5, "")).toBe("rank_grants_reason_check");
    expect(await rank("p1", "trainee", "captain", 5, "x".repeat(501))).toBe("rank_grants_reason_check");
    expect(await rank("p1", "trainee", "captain", 5, "x", "")).toBe("rank_grants_actor_check");
    expect(await rank("p1", "trainee", "captain", 5, "x", "a".repeat(257))).toBe("rank_grants_actor_check");
    expect((await pool.query("SELECT count(*)::int AS n FROM rank_grants")).rows[0].n).toBe(0);
  });

  it("pass_grants CHECKs refuse ends_at not after created_at and a bad reason", async () => {
    expect(await pass("p1", "now()")).toBe("pass_grants_ends_after_created_check");
    expect(await pass("p1", "now() - interval '1 day'")).toBe("pass_grants_ends_after_created_check");
    expect(await pass("p1", "now() + interval '1 day'", "")).toBe("pass_grants_reason_check");
    expect(await pass("p1", "now() + interval '1 day'", "x".repeat(501))).toBe("pass_grants_reason_check");
    expect((await pool.query("SELECT count(*)::int AS n FROM pass_grants")).rows[0].n).toBe(0);
  });

  it("accepts valid rows, refuses UPDATE, DELETE and TRUNCATE on both tables, and keeps the rows", async () => {
    expect(await rank("p1", "trainee", "chief-pilot", 400000, "x".repeat(500))).toBeNull();
    expect(await pass("p1", "now() + interval '30 days'")).toBeNull();
    for (const table of ["rank_grants", "pass_grants"]) {
      expect(await run(`UPDATE ${table} SET reason = 'edited'`), `update ${table}`).toMatch(/^23001: .*append-only/);
      expect(await run(`DELETE FROM ${table}`), `delete ${table}`).toMatch(/^23001: .*append-only/);
      expect(await run(`TRUNCATE ${table}`), `truncate ${table}`).toMatch(/^23001: .*append-only/);
      expect((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, table).toBe(1);
    }
  });

  it("deleting the player removes its grant rows (cascade) and leaves other players' rows", async () => {
    expect(await rank("p2", "trainee", "captain", 50000)).toBeNull();
    expect(await pass("p2", "now() + interval '1 day'")).toBeNull();
    await pool.query("DELETE FROM players WHERE id = 'p1'");
    for (const table of ["rank_grants", "pass_grants"]) {
      const { rows } = await pool.query(`SELECT player_id FROM ${table}`);
      expect(rows, table).toEqual([{ player_id: "p2" }]);
    }
  });

  it("admin_audit accepts rank_grant and pass_grant and still refuses an unknown action", async () => {
    const audit = (action: string) =>
      run("INSERT INTO admin_audit (actor, action, target, detail, created_at) VALUES ('a', $1, 't', '{}', now())", [action]);
    expect(await audit("rank_grant")).toBeNull();
    expect(await audit("pass_grant")).toBeNull();
    expect(await audit("rank_grant_typo")).toBe("admin_audit_action_check");
  });
});
