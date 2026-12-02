# Plan: deploy Backend 0.37.0 to hosted dev (`dev.api.playairplanegames.com`)

Status: **ready; the user said yes to a dev deploy (2026-12-02).** This session has no server access, so every server step is the
user's, run as root from the `server/` scripts folder. The public checks marked **(me)** are mine. Dev only; no production deploy.

## What this deploy brings

- **Dealer contract v2** (`contracts/dealer.v2.json`, plan `docs/plans/dealer-v2.md`). Trips for Aircraft Identifier, Military and
  Airport Spotter take up to 6 Flights from the player's own rank and the rest from lower ranks, never higher. Short pools repeat
  questions to fill 10 Flights, least-shown first (D5, every environment). Military keeps distinct answers and Airport Spotter keeps
  at most 2 Flights per airport where it can, relaxing one step at a time.
- **Players see no change from this deploy.** The game deals its own Trips; the backend runs the dealer only for the staff coverage
  route and the Military release check. Players get v2 when Unity ships its port of `dealer.v2.json`. The Trip report route already
  accepts a Flight that repeats a question.
- Today's Aircraft Identifier decks are unchanged (24 frozen v1 decks are reproduced exactly).
- **Breaking, staff only:** `POST /v1/admin/content/{module}/trip-coverage` returns `ranks[]` as
  `{ rank, flights, distinct, constraintHeld }` and now answers for Airport Spotter. Nothing calls it yet.
- The Military release check refuses only a rank with no approved question at or below it. New releases store the rule
  `capped-distinct-answer`; older releases keep `nearest-ranks`.
- **Migration 0035** (36 migrations in all, `0000`-`0035`). It widens one CHECK on `content_releases.deal_rule`. No data changes and
  old rows stay valid, so no `--stop-first`. It takes a short lock on `content_releases` and gives up after 5 s rather than queueing.
- **No new setting**, no nginx change, no new key.

## Before the deploy

1. **Backup.** Take a dump and check it is not empty:
   ```bash
   sudo -u postgres pg_dump -Fc airplane_games_dev > /var/lib/aviation-arcade/backups/airplane_games_dev-before-0037.dump
   ls -l /var/lib/aviation-arcade/backups/airplane_games_dev-before-0037.dump
   ```
   Use any backup folder you already have; the path above is an example.

## Steps (user, on the server, as root)

1. Deploy, pinned to the reviewed commit:
   ```bash
   curl -fL -o /tmp/backend-68bd7cd.zip https://github.com/karrtik-kmp/TheAviationArcade-Backend/archive/68bd7cdae8171093bd6de9786f10e0e2e620af2a.zip
   sudo ./backend-deploy.sh dev --zip /tmp/backend-68bd7cd.zip
   ```
   `68bd7cd` is the reviewed wave commit. The migrate step applies `0035`. Judge it by its exit code. If the migrate step fails on
   `lock_timeout`, nothing was changed (the migration runs in one transaction): run the same command again.
2. Check the database and the app on the server:
   ```bash
   sudo -u postgres psql -d airplane_games_dev -Atc "select count(*) from drizzle.__drizzle_migrations"   # expect 36
   sudo -u postgres psql -d airplane_games_dev -Atc "select pg_get_constraintdef(oid) from pg_constraint where conname = 'content_releases_deal_rule_check'"
   curl -fsS http://127.0.0.1:3001/v1/health/ready
   ```
   The constraint must list both `nearest-ranks` and `capped-distinct-answer`.
3. **Public checks (me):** openapi says `0.37.0`; health is 200; `GET /api/v1/me/roles` with an unsigned token is 401; the internal
   path is still 404 from outside.
4. **Coverage check (needs an admin sign-in, so the user's or the Admin's):** `POST /api/v1/admin/content/{module}/trip-coverage` with
   no body. Every rank with a question at or below it shows `flights: 10`; `distinct` under 10 means that rank's Trip repeats
   questions. Airport Spotter now answers 200. The exact numbers depend on dev's own content, not on the frozen contract pools.

## Rollback

`sudo ./backend-deploy.sh dev --zip /var/lib/aviation-arcade/releases/<previous backend-dev zip>` (0.36.0, `ff56752`). Migration `0035`
stays: 0.36.0 never reads `deal_rule` back and only writes `nearest-ranks`, which the widened CHECK accepts. A Military release
published under 0.37.0 keeps `capped-distinct-answer` and 0.36.0 serves it as it is. To undo the data too, restore the dump from the
backup step (this loses everything written since).

## Not in this deploy

Production (`api.`), the website, the Admin and the game. After this: record the result in `docs/TASKS.md` and tell the website, Admin
and Unity sessions that dev runs 0.37.0.
