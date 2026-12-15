# Leaderboards (U8, SH-12, MG-LDB-01, MG-LDB-02)

Ruling OI-16 (2026-12-01): rank by Status Points, per rank, with the Callsign shown. Requested 2026-12-15 (build what needs no
client content). Contract planned in API 0.64.0, built in 0.65.0 with migration 0051.

## Routes

| Route | Who | What |
|---|---|---|
| `GET /v1/public/leaderboards/status-points?rank=&limit=&cursor=` | anyone (public, per-IP limit, not version gated) | Top players by lifetime Status Points. Without `rank`: the global board. With `rank`: only players whose Certified Rank is that rank, positioned within it. |
| `GET /v1/me/leaderboard` | signed-in player (guests too) | The caller's own global and rank position, or `entry: null` when they are not on the board. |

Entry: `{ position, callsign, statusPoints, rank }`. Nothing else about a player: never the principal, UID, email or display name.

- **Who is listed.** Players with a Callsign, except (a) the demo account (`DEMO_ACCOUNT_UID`) and (b) blocked accounts: any
  `account_roles` row in state `blocked`. ASSUMPTION: "blocked" means that account-level block (today only photographers can be
  blocked); a forum ban or suspension is forum-only and does not hide a player from the leaderboard. Firebase Anonymous guests with
  a Callsign are listed (they are players; their Callsign is public like anyone's).
- **Rank** is the Certified Rank derived from lifetime SP (`certifiedRankFor`, thresholds from `src/rules/ranks.ts`), not the
  Active Rank: SP never decreases, so a dialled-down Pleasure Cruise does not move a player between boards.
- **Order and ties.** SP descending, then Callsign A-Z (byte order). `position` is competition rank ("1, 2, 2, 4"): equal SP
  share a position.
- **Paging.** `limit` 1-100 (default 25); keyset `cursor` (opaque, as in the forum) on `(status_points, sort_callsign)`, the
  Callsign as it was at the rebuild. No duplicates or skips within one snapshot; after a rebuild the next page continues after
  the same (SP, Callsign) point of the new snapshot. A released Callsign or a deleted player drops off at once (live join), which
  can leave a gap in the positions until the next rebuild.
- **Caching.** Public reads: `public, max-age=60, stale-while-revalidate=300` plus a strong ETag (304 on `If-None-Match`).
  `/v1/me/leaderboard`: `no-store`, like every `/v1/me` read. `refreshedAt` says when the snapshot was built (`null` before the first rebuild). Bearer token only (the Unity app), no session cookie.

## Design for load: a refreshed snapshot, not a live sort

Chosen: a **snapshot table** `leaderboard_entries`, rebuilt every 5 minutes by a worker in one transaction (DELETE then INSERT ...
SELECT with window functions). It stores per player: SP, rank, `sort_callsign`, global `position` and `rank_position`, with
indexes on `(status_points DESC, sort_callsign)` and `(rank, status_points DESC, sort_callsign)`. A one-row
`leaderboard_state.refreshed_at` is written in the same transaction. No foreign key to `players`: a plain one would block account
deletion and a cascading one would make deletion wait on the rebuild; the live join to `players` drops deleted players instead.

Why not a live index on `players(status_points DESC)`: it serves the top pages cheaply, but each row's `position`, and above all
"my position", needs `COUNT(*)` of everyone above, which is O(players above) per request and grows with the player base. The
snapshot makes every read an index lookup: a page is a range scan on `(status_points, sort_callsign)` (or `(rank, status_points, sort_callsign)`), my position is a primary-key
lookup. The cost is one sort of the Callsign holders every 5 minutes, done by one instance, and a board up to 5 minutes stale,
which a leaderboard can afford.

- The rebuild runs under `pg_try_advisory_xact_lock`, so with several instances only one rebuilds; the others skip that tick.
  Readers keep seeing the old snapshot until the rebuild commits (MVCC), so a page is never half-built.
- The rank thresholds and the demo principal are bound as parameters from `src/rules/ranks.ts` and config, so there is no second
  copy of the thresholds in SQL (the CASE is generated from `RANK_THRESHOLDS`; a test checks it against `certifiedRankFor` at
  every threshold ±1). That is also why this is a table and not a materialized view (a view cannot read config).
- The rebuild sets `statement_timeout` locally, as the other workers do.
- The Callsign is joined live from `players` at read time, so a deleted player drops off at once and a changed Callsign shows at
  once; SP, rank, position and exclusions follow the next rebuild.
- First rebuild about 10 s after boot (jittered), then every 5 minutes; off under `APP_ENV=test`, where tests call `rebuild()`.
- shortcut: DELETE + INSERT rewrites every row each tick; fine to a few hundred thousand Callsign holders. Past that, rebuild into
  a fresh table and swap, or only write changed rows.

Plan review (backend-expert, 2026-12-15): approve with changes; the cursor, no-FK, rank-CASE, state-row and timeout changes above
are from it.

## Not built

MG-LDB-05 (achievement showcase), friends or module boards, time-windowed (weekly) boards, staff moderation of the board itself.
