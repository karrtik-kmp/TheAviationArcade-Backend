import { eq, sql } from "drizzle-orm";
import type { DatabaseService } from "../database/database.module.js";
import { databaseNow } from "../database/clock.js";
import { adminAudit, contentItems } from "../db/schema.js";
import { lockContentModule } from "./content-lock.js";

/** The one approved use (plan snapshot-2026-12-17-import, S8 / U-1): the legacy Aircraft Identifier items, wire module `identifier`. */
export const PURGE_MODULES: Record<string, string> = { "aircraft-identifier": "identifier" };

export type PurgeOutcome =
  | { ok: true; applied: boolean; count: number; ids: string[] }
  | { ok: false; references: Record<string, number>; ids: string[] };

/**
 * Permanently delete every content item of one module, under the module lock, refusing (changing nothing) when anything refers to
 * one of them. No foreign key points at content_items, so each reference is checked by item id: frozen release items and dealt Trip decks (`itemId`).
 * (`rounds.aircraft_key` is not checked: for Identifier it holds a Card key, never an item id.) Linked media rows stay (only the account-erasure sweep removes media).
 * Writes one `content_purge_module` audit row.
 */
export async function purgeModule(database: DatabaseService, cliModule: string, apply: boolean, operator: string): Promise<PurgeOutcome> {
  const module = PURGE_MODULES[cliModule];
  if (module === undefined) throw new Error(`Only ${Object.keys(PURGE_MODULES).join(", ")} can be purged.`);
  return database.withTransaction(async (tx) => {
    await lockContentModule(tx, module);
    const ids = (await tx.select({ id: contentItems.id }).from(contentItems).where(eq(contentItems.module, module)).orderBy(contentItems.id)).map((r) => r.id);
    if (ids.length === 0) return { ok: true as const, applied: false, count: 0, ids };
    const idArray = sql`ARRAY[${sql.join(ids.map((i) => sql`${i}`), sql`, `)}]::text[]`;
    const count = async (query: ReturnType<typeof sql>) => Number((await tx.execute<{ n: string }>(query)).rows[0]?.n ?? 0);
    const references = {
      content_release_items: await count(sql`SELECT count(*) AS n FROM content_release_items WHERE module = ${module} AND item_id = ANY(${idArray})`),
      trip_decks: await count(
        sql`SELECT count(*) AS n FROM trip_decks d JOIN trips t ON t.id = d.trip_id WHERE t.module = ${module}
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(d.deck) e WHERE e->>'itemId' = ANY(${idArray}))`,
      ),
    };
    if (Object.values(references).some((n) => n > 0)) return { ok: false as const, references, ids };
    if (!apply) return { ok: true as const, applied: false, count: ids.length, ids };
    await tx.delete(contentItems).where(eq(contentItems.module, module));
    await tx.insert(adminAudit).values({
      actor: `operator:${operator}`.slice(0, 256),
      action: "content_purge_module",
      target: module,
      detail: { module, count: ids.length, ids },
      createdAt: await databaseNow(tx),
    });
    return { ok: true as const, applied: true, count: ids.length, ids };
  });
}
