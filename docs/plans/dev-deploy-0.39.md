# Plan: deploy Backend 0.39.0 to hosted dev (`dev.api.playairplanegames.com`)

Status: **ready, waiting for the user's sign-off** (task T1 of `../../tasks/todo.md`, 2026-12-07). This session has no server
access: every server step is the user's, run as root from the `server/` scripts folder. Checks marked **(me)** are mine. Dev only.

**Found 2026-12-07 (me), before any step:** dev's served spec already says `0.38.0`, and
`GET /api/v1/public/marketplace/categories` lists 56 published books (Kids 48, Coloring Books 5, Middle Grade 2, Sticker Book 1).
Nothing in the docs records that deploy; most likely a deploy from the `main` branch zip when `origin/main` was `f80000d` (0.38.0).
So migrations 0035 and 0036, the import and the publish are probably already done, and 0.38.0 -> 0.39.0 is code only. The steps
below still work from 0.36.0: step 2 tells which case it is, and steps 3-4 are dry runs that should report nothing to change.

## What this deploy brings

- **0.37.0, dealer contract v2** (see `dev-deploy-0.37.md`): players see no change; staff `trip-coverage` returns the new `ranks[]`
  shape. **Migration 0035** widens the `content_releases.deal_rule` CHECK.
- **0.38.0, Marketplace** (plan `marketplace.md`): two tables, the Bookshop importer, three staff routes and three public reads.
  **Migration 0036** adds `marketplace_categories`, `marketplace_products` and widens the `admin_audit` CHECK.
- **0.39.0:** optional `q` text search on `GET /v1/public/marketplace/products`; `category` becomes optional. No migration.
- 37 migrations in all (`0000`-`0036`). Both new ones run in one transaction each with `lock_timeout = 5s`; old rows stay valid, so no
  `--stop-first`.
- **No new setting**, no nginx change, no new key.

## Before the deploy

1. **Backup.** Take a dump and check it is not empty:
   ```bash
   sudo -u postgres pg_dump -Fc airplane_games_dev > /var/lib/aviation-arcade/backups/airplane_games_dev-before-0039.dump
   ls -l /var/lib/aviation-arcade/backups/airplane_games_dev-before-0039.dump
   ```
   Use any backup folder you already have; the path above is an example.
2. Note the zip you roll back to: `ls -t /var/lib/aviation-arcade/releases/ | grep backend-dev | head -3` (the 0.36.0 one, `ff56752`).

## Steps (user, on the server, as root)

1. Deploy, pinned to the checked commit:
   ```bash
   curl -fL -o /tmp/backend-d814389.zip https://github.com/karrtik-kmp/TheAviationArcade-Backend/archive/d814389bc225b4fcb48fdd787d7d52d07d123f52.zip
   sudo ./backend-deploy.sh dev --zip /tmp/backend-d814389.zip
   ```
   The migrate step applies `0035` and `0036`. Judge it by its exit code. If it fails on `lock_timeout`, the failing migration was
   rolled back whole: run the same command again.
2. Check the database and the app:
   ```bash
   sudo -u postgres psql -d airplane_games_dev -Atc "select count(*) from drizzle.__drizzle_migrations"   # expect 37
   sudo -u postgres psql -d airplane_games_dev -Atc "select to_regclass('public.marketplace_products')"    # expect marketplace_products
   curl -fsS http://127.0.0.1:3001/v1/health/ready                                                        # expect {"status":"ready"}
   ```
3. **Import the client's Bookshop sheet** (`docs/Bookshop Aviation Spreadsheet.xlsx`; the release carries a byte-identical copy at
   `test/fixtures/bookshop-aviation-2026-12-04.xlsx`, md5 `7ff08c2de9ef2a9321ea5729ea8d5cf2`). Dry run first; it prints the target
   database and writes nothing:
   ```bash
   cd /var/www/dev.api.playairplanegames.com/html
   md5sum test/fixtures/bookshop-aviation-2026-12-04.xlsx
   sudo runuser -u aviation -- env NODE_EXTRA_CA_CERTS=/etc/aviation-arcade/pg-ca.crt \
     node --env-file=../envVar/.env scripts/marketplace-import.mjs --file test/fixtures/bookshop-aviation-2026-12-04.xlsx
   ```
   Check the printed database is `airplane_games_dev`. Expected now: 56 unchanged, 0 added, 0 rejected (already imported); then
   stop here, there is nothing to write. Only if it says 56 to add, 0 rejected, affiliate id 3052, write it:
   ```bash
   sudo runuser -u aviation -- env NODE_EXTRA_CA_CERTS=/etc/aviation-arcade/pg-ca.crt \
     node --env-file=../envVar/.env scripts/marketplace-import.mjs --file test/fixtures/bookshop-aviation-2026-12-04.xlsx --yes
   ```
4. **Publish them all** (dev only, for the client's demo). Dry run, then write:
   ```bash
   sudo runuser -u aviation -- env NODE_EXTRA_CA_CERTS=/etc/aviation-arcade/pg-ca.crt \
     node --env-file=../envVar/.env scripts/marketplace-publish.mjs --all
   sudo runuser -u aviation -- env NODE_EXTRA_CA_CERTS=/etc/aviation-arcade/pg-ca.crt \
     node --env-file=../envVar/.env scripts/marketplace-publish.mjs --all --yes
   ```
   Expected now: nothing to change (already published), so skip the `--yes` line. If it lists 56, run it. A re-run of either
   command writes nothing.

## Public checks (me)

- `GET https://dev.api.playairplanegames.com/api/v1/health` is 200 and `/api/docs/openapi.yaml` says `version: 0.39.0` (health
  carries no version; the served spec does).
- `GET /api/v1/public/marketplace/products?pageSize=60` returns 56 products in all (`total`), `GET .../categories` lists them.
- `GET /api/v1/public/marketplace/products?q=airplane` answers 200 (0.39.0 search).
- `GET /api/v1/me/roles` with an unsigned token is 401; `POST /api/v1/internal/admin-refresh/rotate` is still 404.
- Migration count 37 comes from step 2 (the user's output).

## Rollback

`sudo ./backend-deploy.sh dev --zip /var/lib/aviation-arcade/releases/<the 0.36.0 backend-dev zip>`. Migrations stay: 0.36.0 ignores
the marketplace tables, writes only `nearest-ranks` (the widened CHECK accepts it) and writes no new audit actions. The website's
marketplace pages then get 404 from the public reads. To undo the data too, restore the dump from the backup step (this loses
everything written since):
```bash
sudo -u postgres pg_restore --clean --if-exists -d airplane_games_dev /var/lib/aviation-arcade/backups/airplane_games_dev-before-0039.dump
```
Stop the app first (`apm2 stop aviation-backend-dev`) and deploy the 0.36.0 zip before restoring, or the 0.39.0 build meets a schema
without its tables.

## Not in this deploy

Production (`api.`), the website (T3) and the Admin (T2), which deploy after this is healthy. After this: record the result in
`docs/TASKS.md` and tell the website, Admin and Unity sessions that dev runs 0.39.0.
