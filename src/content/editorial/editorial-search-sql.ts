import { sql } from "drizzle-orm";

/**
 * The one Plane of the Day `aircraft` search expression (docs/plans/plane-of-the-day-gallery.md A7). The GIN trigram index in
 * src/db/schema.ts (editorial_items_aircraft_trgm) is built on exactly this expression, so a query must use it verbatim for the
 * planner to pick the index. Unqualified column: use it in queries on `editorial_items` only.
 */
export const aircraftSearchSql = sql`("data" ->> 'aircraft')`;
