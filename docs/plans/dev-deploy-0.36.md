# Plan: deploy Backend 0.36.0 to hosted dev (`dev.api.playairplanegames.com`)

Status: **ready, waiting for the user's sign-off.** This session has no server access, so every server step is the user's, run as root
from the `server/` scripts folder. The public checks marked **(me)** are mine. Dev only; no production deploy.

## Needs the user's sign-off

- the dev deploy and its database backup;
- the key file on the server, and the same key in the Admin's env (dev);
- the nginx change on `api.` and `dev.api.` (owned by the design-docs session).

## What this deploy brings

- Session cookies work on every Admin route (not `GET /v1/admin/me`). A cookie that lives more than 24 h loses `admin`: 401 on
  admin-only routes, 403 on the media desk unless the account is a photographer.
- The Admin's refresh-token store: a register route and three internal routes that only the Admin's own server can reach.
- **Migration 0034** (35 migrations in all, `0000`-`0034`). It adds two tables and widens one CHECK. Old rows stay valid, so no
  `--stop-first`.
- **One new setting:** `ADMIN_REFRESH_INTERNAL_KEY_FILE`. Without it the app starts, logs one warning, and the internal routes answer
  404 (the Admin cannot refresh). A path that is missing, unreadable or too short stops the start, so install the file first.
- Session cookies still need `FIREBASE_ADMIN_SERVICE_ACCOUNT_FILE` (already set since 0.35.0).

## Before the deploy

1. **nginx (design-docs session).** On `api.` and `dev.api.`, return 404 for the internal path, placed before the `\.env` regex:
   ```nginx
   location ~* ^/api/v1/internal(/|$) { return 404; }
   ```
   The proxy must keep setting `X-Real-IP` and `X-Forwarded-For` on every proxied location. The backend uses them to tell a public
   request from the Admin's own loopback call. Do not remove them.
2. **Backup.** Take a dump and check it is not empty:
   ```bash
   sudo -u postgres pg_dump -Fc airplane_games_dev > /var/lib/aviation-arcade/backups/airplane_games_dev-before-0036.dump
   ls -l /var/lib/aviation-arcade/backups/airplane_games_dev-before-0036.dump
   ```
   Use any backup folder you already have; the path above is an example.
3. **Install the key file** (a different key from prod, never reused, never printed in a chat or a log):
   ```bash
   D=/var/www/dev.api.playairplanegames.com/envVar
   head -c 32 /dev/urandom | base64 > /tmp/admin-refresh.key
   sudo install -o root -g aviation -m 0640 /tmp/admin-refresh.key "$D/admin-refresh-internal.key"
   shred -u /tmp/admin-refresh.key
   echo 'ADMIN_REFRESH_INTERNAL_KEY_FILE=/var/www/dev.api.playairplanegames.com/envVar/admin-refresh-internal.key' | sudo tee -a "$D/.env"
   sudo ls -l "$D/admin-refresh-internal.key"
   ```
   Expect mode `-rw-r-----`, owner `root`, group `aviation`. Put the same key in the Admin's dev env (its own setting; see the Admin
   plan). Keep the `.env` line to one copy.
   The Admin's server must call the Backend at `http://127.0.0.1:3001` directly, not `https://dev.api...`. Through nginx every internal
   call is 404 by design (step 1), which looks exactly like a missing or wrong key.

## Steps (user, on the server, as root)

1. Deploy, pinned to the reviewed commit:
   ```bash
   curl -fL -o /tmp/backend-<COMMIT>.zip https://github.com/karrtik-kmp/TheAviationArcade-Backend/archive/<COMMIT>.zip
   sudo ./backend-deploy.sh dev --zip /tmp/backend-<COMMIT>.zip
   ```
   `<COMMIT>` is the full 40-character hash of the reviewed commit; I fill it in once the wave is committed. The migrate step applies
   `0034`. Judge it by its exit code.
2. Check the database and the app on the server:
   ```bash
   sudo -u postgres psql -d airplane_games_dev -Atc "select count(*) from drizzle.__drizzle_migrations"   # expect 35
   curl -fsS http://127.0.0.1:3001/v1/health/ready
   ```
   In the pm2 log, one start-up warning that `ADMIN_REFRESH_INTERNAL_KEY_FILE` is not set means the `.env` line is missing; a start
   error naming that setting means the file is missing, unreadable or too short.
3. **Loopback checks, on the server.** Read the key into a variable, never echo it:
   ```bash
   KEY=$(sudo cat /var/www/dev.api.playairplanegames.com/envVar/admin-refresh-internal.key)
   FAM=$(cat /proc/sys/kernel/random/uuid)
   U=http://127.0.0.1:3001/v1/internal/admin-refresh/families/$FAM/revoke
   curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "X-Internal-Key: $KEY" -H 'X-Forwarded-For: 1.2.3.4' "$U"   # expect 404
   curl -s -o /dev/null -w '%{http_code}\n' -X POST "$U"                                                          # expect 404 (no key)
   curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "X-Internal-Key: $KEY" "$U"                                # expect 204
   unset KEY
   ```
   The last call revokes a family that does not exist, which is a harmless 204.
4. **Public checks (me), after the nginx change.** Each must be 404, with and without a token:
   - `POST /api/v1/internal/admin-refresh/rotate`
   - `POST /api/v1/Internal/admin-refresh/rotate`
   - `POST /api//v1/internal/admin-refresh/rotate`
   - `POST /api/v1/internal/admin-refresh/families/<any uuid>/revoke`

   Also: openapi says `0.36.0`; health is 200; `GET /api/v1/me/roles` with an
   unsigned token is 401. The Admin turns refresh on only after these pass.
5. **Cookie check (later, by the Admin on dev):** a real session cookie of 24 h or less on `GET /v1/admin/audit` is 200 for an admin;
   a cookie of 5 days on the same route is 401; register with a 24 h cookie is 201.

## Rollback

The Admin stops using refresh first (its sessions fall back to sign-in every 24 h). Then:
`sudo ./backend-deploy.sh dev --zip /var/lib/aviation-arcade/releases/<previous backend-dev zip>`. Migration `0034` stays: the old build
ignores the new tables, and the widened audit CHECK still accepts every old row. The key file and the `.env` line can stay; the old
build ignores them. To undo the data too, restore the dump from the backup step (this loses everything written since).

## Not in this deploy

Production (`api.`), and any change to the website or the Admin themselves. After this: report 0.36.0 to the website and Admin
sessions, including the 401 / 403 split and the note that a staff member without their own photographer role gets 403 on the
website photographer desk under a 5-day cookie (they turn photographer on once at `POST /v1/me/roles/photographer`).
