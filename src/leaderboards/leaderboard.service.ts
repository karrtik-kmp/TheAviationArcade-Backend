import { Inject, Injectable, Logger } from "@nestjs/common";
import type { OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { and, asc, eq, gt, isNotNull, lt, lte, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { z } from "zod";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";
import { databaseNow } from "../database/clock.js";
import { rootCause } from "../database/database-errors.js";
import { DatabaseService } from "../database/database.module.js";
import type { Tx } from "../database/database.module.js";
import { leaderboardEntries as e, leaderboardState, players } from "../db/schema.js";
import { decodeCursor, encodeCursor } from "../forum/forum-cursor.js";
import { DrainState } from "../platform/drain-state.js";
import { RANKS, RANK_THRESHOLDS } from "../rules/ranks.js";
import type { Rank } from "../rules/ranks.js";

export const LEADERBOARD_PAGE_DEFAULT = 25;
export const LEADERBOARD_PAGE_MAX = 100;
const REBUILD_INTERVAL_MS = 300_000;
const STATEMENT_TIMEOUT = "60s";
const SNAPSHOT = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

/** Keyset position: the last row's Status Points and its Callsign at the rebuild. */
const cursorShape = z.strictObject({ p: z.number().int().min(0).max(2_147_483_647), c: z.string().regex(/^[A-Z0-9]{3,16}$/) });

/** Certified Rank of `column` in SQL, generated from RANK_THRESHOLDS so it cannot drift from certifiedRankFor (boundary test in e2e). */
export function certifiedRankSql(column: SQL): SQL {
  const whens = [...RANKS].reverse().map((rank) => sql`WHEN ${column} >= ${RANK_THRESHOLDS[rank]}::int THEN ${rank}::text`);
  return sql`(CASE ${sql.join(whens, sql` `)} END)`;
}

/**
 * Status Points leaderboards (T58, docs/plans/leaderboards.md). Reads come from the `leaderboard_entries` snapshot, never a live sort of
 * `players`; one instance rebuilds it every 5 minutes (try-lock, the others skip). Timer after the AdminRefreshCleanup pattern: off under
 * APP_ENV=test, where tests call `rebuild()`.
 */
@Injectable()
export class LeaderboardService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger("Leaderboard");
  private timer: NodeJS.Timeout | undefined;
  private inflight: Promise<unknown> | undefined;
  private stopped = false;

  constructor(
    private readonly database: DatabaseService,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, "appEnv" | "demoPrincipal">,
    private readonly drain: DrainState,
  ) {}

  onModuleInit(): void {
    if (this.config.appEnv !== "test") this.schedule(10_000);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.inflight;
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.inflight = (this.drain.draining ? Promise.resolve() : this.rebuild())
        .catch((error: unknown) => {
          const root = rootCause(error);
          this.logger.warn(`rebuild failed: ${root instanceof Error ? root.message : "unknown error"}`);
        })
        .finally(() => {
          this.inflight = undefined;
          this.schedule(REBUILD_INTERVAL_MS);
        });
    }, delayMs + Math.floor(Math.random() * 30_000));
    this.timer.unref();
  }

  /** One rebuild. Returns the number of listed players, or null when another instance holds the lock. */
  async rebuild(): Promise<number | null> {
    return this.database.withTransaction(async (tx) => {
      const lock = await tx.execute<{ locked: boolean }>(sql`SELECT pg_try_advisory_xact_lock(hashtextextended('leaderboard-rebuild', 0)) AS locked`);
      if (lock.rows[0]?.locked !== true) return null;
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`));
      const now = await databaseNow(tx);
      const demo = this.config.demoPrincipal;
      await tx.delete(e);
      const inserted = await tx.execute(sql`
        INSERT INTO leaderboard_entries (player_id, status_points, sort_callsign, rank, position, rank_position)
        SELECT id, sp, callsign, rank, rank() OVER (ORDER BY sp DESC), rank() OVER (PARTITION BY rank ORDER BY sp DESC)
        FROM (
          SELECT p.id, p.status_points AS sp, p.callsign, ${certifiedRankSql(sql`p.status_points`)} AS rank
          FROM players p
          WHERE p.callsign IS NOT NULL
            ${demo === undefined ? sql`` : sql`AND p.id <> ${demo}`}
            AND NOT EXISTS (SELECT 1 FROM account_roles r WHERE r.principal = p.id AND r.state = 'blocked')
        ) s`);
      await tx
        .insert(leaderboardState)
        .values({ id: 1, refreshedAt: now })
        .onConflictDoUpdate({ target: leaderboardState.id, set: { refreshedAt: now } });
      const listed = inserted.rowCount ?? 0;
      this.logger.log(`rebuild listed=${listed}`);
      return listed;
    });
  }

  private async refreshedAt(tx: Tx): Promise<string | null> {
    const [row] = await tx.select({ at: leaderboardState.refreshedAt }).from(leaderboardState).where(eq(leaderboardState.id, 1));
    return row ? row.at.toISOString() : null;
  }

  async board(query: { rank?: Rank | undefined; limit?: number | undefined; cursor?: string | undefined }) {
    const limit = query.limit ?? LEADERBOARD_PAGE_DEFAULT;
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, cursorShape);
    const callsignC = sql`${e.sortCallsign} COLLATE "C"`;
    // One read-only snapshot for the rows and `refreshedAt`, so a rebuild committing in between cannot pair them wrongly.
    return this.database.withTransaction(async (tx) => {
      const rows = await tx
        .select({ position: query.rank ? e.rankPosition : e.position, callsign: players.callsign, statusPoints: e.statusPoints, rank: e.rank, sortCallsign: e.sortCallsign })
        .from(e)
        .innerJoin(players, eq(players.id, e.playerId))
        .where(
          and(
            isNotNull(players.callsign),
            query.rank ? eq(e.rank, query.rank) : undefined,
            // `sp <= p` bounds the index range; the OR only filters the rows tied at p.
            after ? and(lte(e.statusPoints, after.p), or(lt(e.statusPoints, after.p), gt(callsignC, sql`${after.c} COLLATE "C"`))) : undefined,
          ),
        )
        // NULLS LAST matches the index order (drizzle writes DESC indexes that way).
        .orderBy(sql`${e.statusPoints} DESC NULLS LAST`, asc(callsignC))
        .limit(limit + 1);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        rank: query.rank ?? null,
        refreshedAt: await this.refreshedAt(tx),
        entries: page.map((r) => ({ position: r.position, callsign: r.callsign as string, statusPoints: r.statusPoints, rank: r.rank as Rank })),
        nextCursor: rows.length > limit && last ? encodeCursor({ p: last.statusPoints, c: last.sortCallsign }) : null,
      };
    }, SNAPSHOT);
  }

  async mine(principal: string) {
    return this.database.withTransaction(async (tx) => {
      const [row] = await tx
        .select({ position: e.position, rankPosition: e.rankPosition, callsign: players.callsign, statusPoints: e.statusPoints, rank: e.rank })
        .from(e)
        .innerJoin(players, eq(players.id, e.playerId))
        .where(and(eq(e.playerId, principal), isNotNull(players.callsign)));
      return {
        refreshedAt: await this.refreshedAt(tx),
        entry: row ? { position: row.position, rankPosition: row.rankPosition, callsign: row.callsign as string, statusPoints: row.statusPoints, rank: row.rank as Rank } : null,
      };
    }, SNAPSHOT);
  }
}
