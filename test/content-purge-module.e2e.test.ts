import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PURGE_MODULES, purgeModule } from "../src/content/content-purge.js";
import { DatabaseService } from "../src/database/database.module.js";
import { frozenDelete } from "./frozen-cleanup.js";

// S8 of docs/plans/snapshot-2026-12-17-import.md: the one-time operator purge of the legacy Aircraft Identifier items.

let sql: pg.Pool;
let database: DatabaseService;

beforeAll(() => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  database = new DatabaseService(sql);
});
afterAll(async () => {
  await sql.query("DELETE FROM content_items");
  await frozenDelete(sql, "admin_audit");
  await sql.end();
});
beforeEach(async () => {
  await sql.query("DELETE FROM content_items");
  await frozenDelete(sql, "admin_audit");
});

const seed = (module: string, id: string) =>
  sql.query(
    `INSERT INTO content_items (module, id, rank, status, source, data, created_at, created_by, updated_at, updated_by)
     VALUES ($1, $2, 'trainee', 'approved', 'client_sheet', '{}', now(), 'test', now(), 'test')`,
    [module, id],
  );
const itemIds = async (module: string) => (await sql.query<{ id: string }>("SELECT id FROM content_items WHERE module = $1 ORDER BY id", [module])).rows.map((r) => r.id);
const audits = async () => (await sql.query<{ actor: string; target: string; detail: { module: string; count: number; ids: string[] } }>("SELECT actor, target, detail FROM admin_audit WHERE action = 'content_purge_module'")).rows;

async function seeded() {
  await seed("identifier", "ai-a1");
  await seed("identifier", "ai-a2");
  await seed("aircraft-identifier-military", "mil-a1");
}

describe("content:purge-module", () => {
  it("a dry run reports the ids and changes nothing", async () => {
    await seeded();
    const out = await purgeModule(database, "aircraft-identifier", false, "tester");
    expect(out).toEqual({ ok: true, applied: false, count: 2, ids: ["ai-a1", "ai-a2"] });
    expect(await itemIds("identifier")).toEqual(["ai-a1", "ai-a2"]);
    expect(await audits()).toHaveLength(0);
  });

  it("--confirm deletes every identifier item, leaves other modules and writes one audit row", async () => {
    await seeded();
    const out = await purgeModule(database, "aircraft-identifier", true, "tester");
    expect(out).toEqual({ ok: true, applied: true, count: 2, ids: ["ai-a1", "ai-a2"] });
    expect(await itemIds("identifier")).toEqual([]);
    expect(await itemIds("aircraft-identifier-military")).toEqual(["mil-a1"]);
    expect(await audits()).toEqual([{ actor: "operator:tester", target: "identifier", detail: { module: "identifier", count: 2, ids: ["ai-a1", "ai-a2"] } }]);
  });

  it("an item named in a dealt Trip deck refuses everything", async () => {
    await seeded();
    const player = `firebase:demo-airplane-games:purge-${randomUUID()}`;
    const trip = randomUUID();
    await sql.query("INSERT INTO players (id, created_at, updated_at) VALUES ($1, now(), now())", [player]);
    try {
      await sql.query(
        `INSERT INTO trips (id, player_id, idempotency_key, module, rank, pleasure_cruise, status, flight_count, rounds_banked, local_date,
                            utc_offset_minutes, content_version, opened_at, expires_at)
         VALUES ($1, $2, $3, 'identifier', 'trainee', false, 'open', 10, 0, current_date, 0, 'test', now(), now() + interval '30 minutes')`,
        [trip, player, `purge-${trip}`],
      );
      const deck = Array.from({ length: 10 }, (_, i) => ({ itemId: i === 3 ? "ai-a2" : `other-${i}` }));
      await sql.query("INSERT INTO trip_decks (trip_id, format, deck, created_at) VALUES ($1, 'choice.v1', $2::jsonb, now())", [trip, JSON.stringify(deck)]);
      const out = await purgeModule(database, "aircraft-identifier", true, "tester");
      expect(out).toMatchObject({ ok: false, references: { content_release_items: 0, trip_decks: 1 } });
      expect(await itemIds("identifier")).toEqual(["ai-a1", "ai-a2"]);
      expect(await audits()).toHaveLength(0);
    } finally {
      await sql.query("DELETE FROM players WHERE id = $1", [player]); // cascades to the trip and its deck
    }
  });

  it("an item frozen into a content release refuses everything", async () => {
    await seeded();
    // Release rows are immutable and need media: insert and remove them on one client with triggers and FKs off (replica role).
    const client = await sql.connect();
    const replica = async (statement: string, params: unknown[] = []) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(statement, params);
      await client.query("COMMIT");
    };
    try {
      await replica(
        `INSERT INTO content_releases (module, version, basis, item_count, deal_rule, flight_kind, created_at, created_by)
         VALUES ('identifier', 1, 'b', 1, 'capped-distinct-answer', 'choice', now(), 'test')`,
      );
      await replica(
        `INSERT INTO content_release_items (module, release_version, item_id, item_version, position, rank, media_id, media_version, photo_sha256, deal)
         VALUES ('identifier', 1, 'ai-a1', 1, 1, 'trainee', 1, 1, $1, '{}')`,
        ["a".repeat(64)],
      );
      const out = await purgeModule(database, "aircraft-identifier", true, "tester");
      expect(out).toMatchObject({ ok: false, references: { content_release_items: 1, trip_decks: 0 } });
      expect(await itemIds("identifier")).toEqual(["ai-a1", "ai-a2"]);
      expect(await audits()).toHaveLength(0);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await replica("DELETE FROM content_release_items WHERE module = 'identifier'").catch(() => undefined);
      await replica("DELETE FROM content_releases WHERE module = 'identifier'").catch(() => undefined);
      client.release();
    }
  });

  it("refuses any module but aircraft-identifier", async () => {
    await seeded();
    expect(Object.keys(PURGE_MODULES)).toEqual(["aircraft-identifier"]);
    for (const module of ["identifier", "aircraft-identifier-military", "atc-match"]) {
      await expect(purgeModule(database, module, true, "tester")).rejects.toThrow(/Only aircraft-identifier/);
    }
    expect(await itemIds("aircraft-identifier-military")).toEqual(["mil-a1"]);
  });

  it("re-running on an empty module is a no-op", async () => {
    const out = await purgeModule(database, "aircraft-identifier", true, "tester");
    expect(out).toEqual({ ok: true, applied: false, count: 0, ids: [] });
    expect(await audits()).toHaveLength(0);
  });
});
