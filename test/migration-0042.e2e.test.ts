import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prefixQuery } from "../src/admin/players/players-admin.service.js";
import * as schema from "../src/db/schema.js";

// Migration 0042 (docs/plans/player-search.md D3, G1): the C-collation partial index behind the staff Callsign prefix search. The e2e
// database is already migrated, so this reads the catalog and runs EXPLAIN on the exact service query.

let pool: pg.Pool;
beforeAll(() => {
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
});
afterAll(() => pool.end());

describe("players_callsign_prefix", () => {
  it("is a partial btree on the callsign in the C collation", async () => {
    const { rows } = await pool.query("SELECT indexdef FROM pg_indexes WHERE tablename = 'players' AND indexname = 'players_callsign_prefix'");
    expect(rows).toHaveLength(1);
    const def = rows[0].indexdef as string;
    expect(def).toContain("USING btree");
    expect(def).toMatch(/\(callsign COLLATE "C"\)/);
    expect(def).toContain("WHERE (callsign IS NOT NULL)");
  });

  it("the service query uses it for a prefix and for a keyset page, with sequential scans off", async () => {
    const db = drizzle({ client: pool, schema });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      for (const after of [undefined, "ABCD"]) {
        const { sql, params } = prefixQuery(db, "ABC", after, 26).toSQL();
        // EXPLAIN takes literals here: substitute the bound values (all are [A-Z0-9%] text) so the planner sees the prefix.
        const literal = params.reduce<string>((text, value, i) => text.replace(`$${i + 1}`, `'${String(value)}'`), sql);
        const plan = (await client.query(`EXPLAIN ${literal}`)).rows.map((r) => r["QUERY PLAN"] as string).join("\n");
        expect(plan, plan).toContain("players_callsign_prefix");
      }
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
