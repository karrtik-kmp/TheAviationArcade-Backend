import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Migration 0046 (docs/plans/rewarded-ad-hint.md, T32): over a database seeded at 0045, in a throwaway `_test` database that is dropped afterwards.
// The hint ledger CHECK admits `ad_reward`; `ad_reward_events` dedupes on (network, event_id), checks its outcome, is append-only (UPDATE and direct
// DELETE refused, orphan rows included) yet follows an erased player (ON DELETE CASCADE, ruling R4); `trips_player_opened` exists; the cap's partial
// indexes serve its queries.

const DB = "airplane_games_mig0046_test";
const T1 = "2026-01-01T00:00:00.000Z";
const PLAYER = "firebase:p:a";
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
  // A copy of the migrations folder whose journal stops at 0045.
  dir = mkdtempSync(join(tmpdir(), "mig0046-"));
  cpSync("drizzle", dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  journal.entries = journal.entries.filter((e: { tag: string }) => e.tag < "0046");
  expect(journal.entries.at(-1).tag.startsWith("0045")).toBe(true);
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

const PLAYER_B = "firebase:p:b";

const ledger = (kind: string, ref: string) =>
  pool.query("INSERT INTO hint_ledger (player_id, delta, kind, ref, created_at) VALUES ($1, 1, $2, $3, $4)", [PLAYER, kind, ref, T1]);
const event = (eventId: string, player: string | null, outcome: string, localDate: string | null = player ? "2026-01-01" : null) =>
  pool.query("INSERT INTO ad_reward_events (event_id, player_id, local_date, outcome, event_time) VALUES ($1, $2, $3, $4, $5)", [eventId, player, localDate, outcome, T1]);

describe("migration 0046", () => {
  it("adds the ad_reward ledger kind, the append-only ad_reward_events table and the trips index", async () => {
    await migrate(drizzle({ client: pool }), { migrationsFolder: dir });
    await pool.query("INSERT INTO players (id, created_at, updated_at) VALUES ($1, $2, $2), ($3, $2, $2)", [PLAYER, T1, PLAYER_B]);
    expect(await violated(ledger("ad_reward", "evt_1"))).toBe("hint_ledger_kind_check"); // not before 0046

    await migrate(drizzle({ client: pool }), { migrationsFolder: "./drizzle" }); // to head

    // The ledger kind: once per event id, another kind may share the ref, an unknown kind is refused.
    expect(await violated(ledger("ad_reward", "evt_1"))).toBeNull();
    expect(await violated(ledger("ad_reward", "evt_1"))).toBe("hint_ledger_idempotency");
    expect(await violated(ledger("member_day_grant", "evt_1"))).toBeNull();
    expect(await violated(ledger("jackpot", "evt_2"))).toBe("hint_ledger_kind_check");

    // The events table: the global dedupe key, the outcome list, the event id shape.
    expect(await violated(event("evt_1", PLAYER, "granted"))).toBeNull();
    expect(await violated(event("evt_1", PLAYER_B, "capped"))).toBe("ad_reward_events_network_event"); // global, across players
    expect(await violated(event("evt_2", PLAYER, "paid"))).toBe("ad_reward_events_outcome_check");
    expect(await violated(event("bad id", PLAYER, "granted"))).toBe("ad_reward_events_event_id_check");
    expect(await violated(event("evt_3", null, "orphan"))).toBeNull();
    expect(await violated(pool.query("INSERT INTO ad_reward_events (event_id, outcome, event_time) VALUES ('evt_4', 'granted', $1)", [T1]))).toBeNull(); // no outcome<->player CHECK
    expect((await pool.query("SELECT network, received_at IS NOT NULL AS stamped FROM ad_reward_events WHERE event_id = 'evt_1'")).rows[0]).toEqual({ network: "levelplay", stamped: true });

    // Append-only: no UPDATE, no direct DELETE (an orphan with a NULL player included), no TRUNCATE.
    expect(await violated(pool.query("UPDATE ad_reward_events SET outcome = 'capped' WHERE event_id = 'evt_1'"))).toBe("23001");
    expect(await violated(pool.query("DELETE FROM ad_reward_events WHERE event_id = 'evt_1'"))).toBe("23001");
    expect(await violated(pool.query("DELETE FROM ad_reward_events WHERE event_id = 'evt_3'"))).toBe("23001");
    expect(await violated(pool.query("TRUNCATE ad_reward_events"))).toBe("23001");

    // An erased player takes its rows with it (account deletion is final); orphan rows stay.
    expect(await violated(event("evt_5", PLAYER, "capped"))).toBeNull();
    expect(await violated(pool.query("DELETE FROM players WHERE id = $1", [PLAYER]))).toBeNull();
    expect((await pool.query("SELECT event_id FROM ad_reward_events ORDER BY event_id")).rows.map((r) => r.event_id)).toEqual(["evt_3", "evt_4"]);

    // The trips index for the last Trip's offset.
    const index = (await pool.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'trips_player_opened'")).rows[0];
    expect(index.indexdef).toMatch(/\(player_id, opened_at DESC/);
  });

  it("the cap's partial indexes serve its day and rolling 24 hour queries", async () => {
    await pool.query(
      `INSERT INTO players (id, created_at, updated_at) SELECT 'firebase:p:bulk' || g, $1, $1 FROM generate_series(1, 1500) g`,
      [T1],
    );
    await pool.query(
      `INSERT INTO ad_reward_events (event_id, player_id, local_date, outcome, event_time)
       SELECT 'bulk' || g, 'firebase:p:bulk' || g, '2026-01-01', 'granted', $1 FROM generate_series(1, 1500) g`,
      [T1],
    );
    await pool.query("ANALYZE ad_reward_events");
    const plan = async (query: string) =>
      (await pool.query(`EXPLAIN ${query}`, ["firebase:p:bulk7"])).rows.map((r) => r["QUERY PLAN"]).join("\n");
    const day = await plan("SELECT count(*) FROM ad_reward_events WHERE player_id = $1 AND outcome = 'granted' AND local_date = '2026-01-01'");
    expect(day).toMatch(/Index (Only )?Scan using ad_reward_events_granted_(day|time)/); // either partial index serves it (both lead with player_id)
    const rolling = await plan(
      "SELECT count(*) FROM ad_reward_events WHERE player_id = $1 AND outcome = 'granted' AND event_time > '2025-12-31T00:00:00Z' AND event_time <= '2026-01-02T00:00:00Z'",
    );
    expect(rolling).toMatch(/Index (Only )?Scan using ad_reward_events_granted_(day|time)/);
    expect(day + rolling).not.toContain("Seq Scan");
  });
});
