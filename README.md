# Airplane Games — game backend

The server the mobile app (Unity, `C:\Unity\Projects\AviationArcade_v2`) calls for player identity and
progress. A standalone Node server — **NestJS + PostgreSQL (Drizzle)** — verifying Firebase ID tokens from
the same Firebase project the website (`../website`) uses, so a player is one principal across app,
website and backend. Deployed separately from the website. Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

This slice covers **player identity and progress**, plus an **admin-only content store** (Phase 5.0:
import and export of question spreadsheets; nothing reaches players yet). Content delivery to players,
purchases, Flight Segment bonuses, leaderboards and the community forum are later slices — see [docs/TASKS.md](docs/TASKS.md).

## Setup

Node >= 22.13 (24 preferred), Docker Desktop running. Run everything from this directory.

```sh
npm ci                        # install the locked dependencies
cp .env.example .env          # once; local-only values, git-ignored
docker compose up -d          # Postgres 18 on 127.0.0.1:5433 (dev db + airplane_games_test)
npm run db:migrate            # apply drizzle/ migrations to the dev database
```

Host port is **5433** because 5432 is often taken by another local Postgres.

## Commands

```sh
npm run start:dev             # watch mode, http://127.0.0.1:3000
npm run build && npm start    # compiled server (dist/main.js)
npm run typecheck             # tsc --noEmit
npm test                      # unit tests: rules + token verification (no database)
npm run test:e2e              # API tests against airplane_games_test (refuses any db not ending _test)
npm run db:generate           # new migration from src/db/schema.ts (never edit an applied one)
npm run contracts:write       # builds, then regenerates contracts/*.json (see contracts/README.md); commit the result
npm run bunny:check           # builds, then probes Bunny Storage (upload/read/delete one object). Needs real credentials: only with the owner's sign-off
npm run stores:check          # builds, then read-only checks of the configured Apple / Google keys. Live calls: only with the owner's sign-off
npm run auth:emulator         # Firebase Auth Emulator (pinned firebase-tools via npx) on 127.0.0.1:9199; the e2e suite starts it itself
```

Granting `admin` marks the account's email verified in Firebase, so a local backend needs `FIREBASE_AUTH_EMULATOR_HOST`. Point it
at the emulator you sign in with: the website's (`127.0.0.1:9099`) for accounts made there, or this repo's (`127.0.0.1:9199`).

`.env` points at `demo-airplane-games` and accepts unsigned Firebase Auth Emulator tokens. Start the
emulator from the website repo (`npm run auth:emulator` in `../website`, port 9099) and sign in there to
mint tokens. Emulator tokens are honoured only for exactly `demo-airplane-games`; the production project
can never accept them.

To accept real sign-ins from the cloud project locally (e.g. a Unity build signed in with Firebase), set
`FIREBASE_PROJECT_ID=airplane-games-9fe1e` and `ALLOW_EMULATOR_TOKENS=false` (in `.env` or the
shell; shell values win). No credentials are needed: the backend only fetches Google's public signing
keys. Players created this way live in your local database only.

### Configuration

| Variable | Notes |
|---|---|
| `APP_ENV` | Required: `local`, `test` or `production`. `.env` is never loaded when it is `production` |
| `DATABASE_URL` | Postgres connection string |
| `FIREBASE_PROJECT_ID` | `demo-airplane-games` locally; `airplane-games-9fe1e` on the dev and production servers (ruling 2026-11-16). The old project `airplane-games-auth-20261022` is retired: its tokens are refused, and rows keyed `firebase:airplane-games-auth-20261022:<uid>` stay as they are (a principal is project + uid, never re-keyed or matched by email) |
| `ALLOW_EMULATOR_TOKENS` | Local only. Production refuses to boot with it on, or with a `demo-` project |
| `HOST` / `PORT` | Default `127.0.0.1` / `3000`. Use `0.0.0.0` inside a container |
| `DB_POOL_MAX` | Default 10. Statement/lock timeouts 5 s, idle-in-transaction 15 s |
| `DATABASE_SSL` | `disable` / `require` / `verify-full`. Default `disable` locally; production accepts only `verify-full`. `require` encrypts without checking the certificate. Never put `sslmode`, `sslnegotiation` or other ssl parameters in `DATABASE_URL`: startup fails |
| `DATABASE_CA_CERT` | Optional PEM trusted for the server certificate (`verify-full` only); literal `
` become newlines. Without it, system roots |
| `TRUST_PROXY` | Default `false`. Reverse-proxy hops to trust for the client IP (`1`–`99`). Set only behind a proxy you control, or clients can spoof their IP. Production logs a warning while it is off, and refuses to start with it off when `SMTP_HOST` is set (without it every visitor would share one contact-form bucket) |
| `RATE_LIMIT_AUTH_PER_MIN` / `RATE_LIMIT_PUBLIC_PER_MIN` | Defaults 120 / 60 per sliding 60 s window; excess requests are refused only while over the limit (no lockout). Authenticated routes share one budget per principal; public routes are per IP (today only the guest media read, `GET /v1/public/media`, which the website's server calls, so size this for its egress). Health routes exempt. Counters are shared by every instance (see `RATE_LIMIT_STORE`) |
| `RATE_LIMIT_STORE` | `postgres` (default) or `memory`. `postgres` keeps the counters in `rate_limit_hits` (migration 0014), keyed by a hash, so all instances share one limit; `memory` is per process and writes nothing. Failure policy is fail-open: if the shared counter cannot answer (database down, 0014 not applied, a stuck lock), requests are not refused and are counted per instance for 5 s at a time, with a warning logged (repeated every 5 min while it lasts) and `rateLimit: "degraded"` added to the `/v1/health/ready` body, which stays 200. The counter runs on its own small pool (`RATE_LIMIT_POOL_MAX`, 1.5 s connect timeout, which is also the longest wait for a free connection, and 500 ms statement/lock timeouts) so a flood cannot take gameplay's connections. A request that only waited for a busy pool falls back for itself alone; the 5 s degrade is for real database failures |
| `RATE_LIMIT_POOL_MAX` | Default 3 (1–10). Size of the rate limiter's own pool; used only with `RATE_LIMIT_STORE=postgres`. It is in addition to `DB_POOL_MAX` |
| `MIN_CLIENT_BUILD` | Optional, 1–999999999. When set, requests need `X-Client-Version: <build>` at or above it, else 426. Health routes, the guest media read, `DELETE /v1/me` and the website's server (`X-Client: web`) exempt. Unset = gate off (build scheme undecided) |
| `SHUTDOWN_DRAIN_MS` | Default 10000. On SIGTERM/SIGINT: `/v1/health/ready` turns 503, then the server stops accepting, finishes in-flight requests (answering `Connection: close`), closes the pool and exits 0; exit 1 past the deadline; a second signal exits at once |
| `API_DOCS` | `true` / `false`. Swagger UI for `docs/openapi.yaml` at `/docs/` (see "API docs"). Default `true` only when `APP_ENV=local` and `HOST` is loopback (`127.0.0.1`, `::1`, `localhost`), otherwise `false`; `true` with `APP_ENV=production` is refused unless the `DATABASE_URL` database name ends `_dev` and `HOST` is loopback (the hosted dev instance) |
| `BLOB_STORE` | `none` / `memory` / `bunny`. Where staff-uploaded files go. Default `memory` locally and in tests (lost on restart), `none` in production (uploads answer 503 `storage_unavailable`); production refuses `memory` |
| `BUNNY_STORAGE_ZONE` / `BUNNY_STORAGE_PASSWORD` | Required when `BLOB_STORE=bunny`. Zone `airplanegames-dev` for local and hosted dev, a separate zone for production (ARCHITECTURE.md "File storage"), and its read-write zone password, used exactly as given (not trimmed); a secret, never logged or echoed in config errors. Any `BUNNY_STORAGE_*` set while `BLOB_STORE` is not `bunny` fails at startup |
| `BUNNY_STORAGE_REGION` / `BUNNY_STORAGE_PREFIX` | Default `de` (endpoint `https://de-s3.storage.bunnycdn.com`) and `backend/`. The prefix keeps this backend's objects apart from the website's: lowercase `[a-z0-9_-]` segments, ending in `/`, no leading `/` or `..` |
| `BUNNY_CDN_HOST` / `BUNNY_CDN_TOKEN_KEY` | Both or neither; both required when `APP_ENV=production`. No default host: set it explicitly. While set, `BUNNY_STORAGE_PREFIX` must be `backend/` (the signer path allow-list is tied to it). The token-protected pull zone hostname (for example `name.b-cdn.net`) and its advanced token authentication security key (a secret: never logged, echoed or returned). Needed only to sign image links; outside production, without them an image preview has `url: null` and reason `cdn_not_configured` |
| `UGS_PROJECT_ID` / `UGS_ENVIRONMENT_ID` / `UGS_SERVICE_ACCOUNT_KEY_ID` / `UGS_SERVICE_ACCOUNT_SECRET` / `UGS_OIDC_PROVIDER` | Optional, **all five or none** (a partial set fails at startup, naming the missing variables only). Refused at startup with a `demo-` `FIREBASE_PROJECT_ID` (except `APP_ENV=test`, whose values are fake), so a demo player can never write to real UGS. Turns on the UGS progress mirror and `PUT /v1/me/ugs-link`. The secret is a service account secret, never logged or echoed. `UGS_OIDC_PROVIDER` is the Player Auth OIDC provider id (`oidc-` + up to 15 of `a-z0-9_-`, for example `oidc-firebase`) |
| `UGS_MIRROR_MAX_PER_MIN` | Default 25, 1–33. Cloud Save calls per minute (token bucket, burst ≤ 10), **shared by all instances** through one Postgres row (`ugs_budget`), so run every instance with the same value. UGS allows about 33/min sustained per project and IP. Setting it without the other `UGS_*` variables fails at startup |
| `UGS_MIRROR_MIN_INTERVAL_SEC` | Default 300, 0–3600; 0 turns the delay off. The least time between two copy writes for one player (C3): Rounds inside the interval coalesce into one write of the latest version. The first write after a link or re-link is not delayed (a Round that was already waiting when the player re-linked becomes due at once), and deletions are never delayed. Optional like `UGS_MIRROR_MAX_PER_MIN`, so it is not one of the five required variables, but setting it without them also fails at startup |
| `DEMO_ACCOUNT_UID` | Optional. The Firebase uid of the website's shared demo account (a password handed to testers); same uid rules as any principal (1-128 characters, no `:` or `/`, no control characters), otherwise startup fails. The derived principal `firebase:<FIREBASE_PROJECT_ID>:<uid>` can never hold `photographer` or `admin`: the roles guard ignores any such row, and self-activation (`POST /v1/me/roles/photographer`), admin grant, `roles:grant` and `media:import` refuse it (ADR-0002 follow-up, incident 2026-11-04). Not a secret. Revoke and block still work, so cleanup is possible. Set it wherever the demo account exists |
| `MEDIA_PENDING_CAP_PER_ACCOUNT` | Optional, integer 1-1000, default 20 (blank = default). How many photos a non-admin account may have waiting for review (`unverified` and not declined); a new upload over it is 429 `submission_limit` and stores nothing (user ruling 2026-11-26). Admins and `media:import` are exempt; replays, new versions, edits and rights statements are not capped. Not a secret |
| `MEDIA_ERASURE_RETENTION_DAYS` | Optional, integer 0-3650 (blank = unset). Days a deleted account's unpublished photo submissions stay held (hidden, read-only for staff) before the hourly sweep deletes their versions and files (NFR-07, `docs/plans/account-deletion-photographer-data.md`). Unset: nothing is erased (the client has not given the number yet). 0: the next sweep. Published photos are never erased. Not a secret |
| `DEV_DEMO_WAIVER` | Optional, **dev backend only**; the only value is `dev-demo` (empty = unset, any other value fails startup). With it: a photo may be published with no `licenceName` (the version is stamped `media_versions.licence_waiver = 'dev-demo'`, audit `media_publish.licenceWaived`), a Plane of the Day item may be scheduled or published with an EMPTY `factualSource` (a non-empty non-https one is still refused; the Aircraft Identifier kind is never waived; audit `editorial_save.factualSourceWaived`), and the demo seed loads a Military photo that the client's sheet gives no photographer with `creditRequired` false (audit `media_import.creditWaived`; no name is ever invented). Startup is refused unless the `DATABASE_URL` database name ends `_dev` (or `APP_ENV=test` with a `demo-` project); a name ending `_prod` or no name is refused under every `APP_ENV`, and the error names the variable only. A loud warning is logged while it is on. No API field carries it. **Restoring the rule:** remove the variable and restart; new publishes and schedules need a licence or an https source again, photos and items already live (or scheduled) keep being served because the public read does not re-check them, and a re-save of such an item while it stays live is 422 until a source is added. Find waived photos with `SELECT media_id, version FROM media_versions WHERE licence_waiver IS NOT NULL` (or in the audit); credit-waived seed photos have `credit_required = false` and no `credit_name`. **Never copy dev media rows into production** (migration 0026 lets any database hold a waived version; only this guard keeps them off production) |
| `STORE_VERIFIER` | `none` (default), `fake` or `stores`. Who checks store purchases. `none`: `POST /v1/purchases` answers 503 `store_unavailable` (the app keeps the purchase pending). `fake`: the deterministic test store (see "Purchases"); a startup error when `APP_ENV=production`, and outside `APP_ENV=test` unless `FIREBASE_PROJECT_ID` starts with `demo-`. `stores`: the real Apple and Google verifiers, for the stores whose settings are given (below); refused with a `demo-` project outside `APP_ENV=test` |
| `APPLE_BUNDLE_ID`, `APPLE_IAP_KEY_ID`, `APPLE_IAP_ISSUER_ID`, `APPLE_APP_APPLE_ID`, `APPLE_IAP_KEY_FILE` or `APPLE_IAP_KEY` | Apple App Store Server API (all or none; one key form). Only with `STORE_VERIFIER=stores`. Owner steps: [docs/setup/store-credentials.md](docs/setup/store-credentials.md) |
| `GOOGLE_PLAY_PACKAGE_NAME`, `GOOGLE_PLAY_SERVICE_ACCOUNT_FILE` or `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` | Google Play Developer API (all or none; one key form). Only with `STORE_VERIFIER=stores`. A key file may be outside the repo or in its own git-ignored `secrets/` folder (not in production) |
| `GOOGLE_PUBSUB_AUDIENCE`, `GOOGLE_PUBSUB_PUSH_SERVICE_ACCOUNT` | The OIDC audience and service-account email of the Pub/Sub push subscription that calls `/v1/store/notifications/google`. Both or neither; only with `STORE_VERIFIER=stores` and the Google Play settings. Not secrets |
| `STORE_NOTIFICATIONS` | `on` (default) or `off`. Kill switch for the store notification routes: `off` answers 503 on both and skips the hourly store jobs (Apple catch-up, Google voided sweep, retention); the acknowledge sweeper keeps running. See "Store notifications" below |
| `FIREBASE_ADMIN_SERVICE_ACCOUNT_FILE` | Real projects only. Path to a service-account JSON key of `FIREBASE_PROJECT_ID` (its `project_id` must match) with the Firebase Authentication Admin role, read like the store keys (outside the repo, or its git-ignored `secrets/` folder when not in production). Granting `admin` uses it to mark the account's email verified (ADR-0002 follow-up 2026-11-19). Unset: the server starts with a warning and every admin grant answers 503. Owner and server steps: [docs/setup/firebase-admin.md](docs/setup/firebase-admin.md) |
| `FIREBASE_AUTH_EMULATOR_HOST` | `demo-airplane-games` only, never in production: loopback `host:port` of the Auth Emulator that admin grants use instead (`npm run auth:emulator`, 127.0.0.1:9199). The e2e suite sets it and starts the emulator itself |
| `ADMIN_REFRESH_INTERNAL_KEY_FILE` | Optional. Path to a file holding the per-environment shared secret (at least 32 bytes of key, from a random generator such as `openssl rand -base64 32`) that the Admin's server sends as `X-Internal-Key` to the loopback-only `/v1/internal/admin-refresh/*` routes (0.36.0). A different key on every environment, read like the store keys (outside the repo, or its git-ignored `secrets/` folder when not in production). Unset: those routes always answer 404 and start-up logs one warning. A set path that is missing, unreadable or too short stops the start. Never logged |
| `STORE_ENABLED` | Production with `stores` only: `apple`, `google` or `apple,google`, matching the configured stores |
| `SHUTDOWN_PRESTOP_MS` | Default 5000 in production, 0 elsewhere. How long `/ready` reports 503 before the listener closes, so load balancers stop routing first. Counts inside `SHUTDOWN_DRAIN_MS`; both must stay below the host's termination grace period (Kubernetes default 30 s) |
| `SMTP_HOST` | Contact form (`POST /v1/public/contact`): the SMTP host that sends each message to `CONTACT_TO`. Mail is sent only when `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD_FILE` and `SMTP_FROM` are all set; a partial set stops startup, naming the setting only. Unset: messages are stored and stay `pending` (the route answers 202). Production with SMTP set also needs `TRUST_PROXY` (see above) |
| `SMTP_PORT` | Default 587 |
| `SMTP_SECURITY` | `starttls` (default) or `tls` (implicit TLS, usually port 465). Outside `APP_ENV=local` the connection requires TLS |
| `SMTP_USER` | Login of the sending account. Not a secret |
| `SMTP_PASSWORD_FILE` | Path to a file holding the SMTP password, read like the other key files (outside the repo, or its git-ignored `secrets/` folder when not in production). Never logged or echoed |
| `SMTP_FROM` | The fixed From address on every contact mail. Replies go to the sender's validated address (Reply-To) |
| `CONTACT_TO` | Default `atc@playairplanegames.com`. Recipient of every contact mail |
| `CONTACT_PER_IP_PER_HOUR` | Default 5. Contact submissions per client IP per hour; over it is 429 `rate_limited` with `Retry-After`. Counted before validation, so invalid bodies count too |
| `CONTACT_GLOBAL_PER_HOUR` | Default 200. Contact submissions per hour across all IPs; over it is 429 `rate_limited` with `Retry-After`. Shared by every instance under `RATE_LIMIT_STORE=postgres` |
| `DEAL_FROM_ITEMS` | DEV ONLY. Comma list of `code-search`, `atc-match`, `call-sign-match`, `airport-spotter`. Default unset (off, Trips open in client mode; production leaves it unset). With it, the Trip open deals ten boards from approved content items at the player's rank (`codeSearchBoards`, or `matchingBoards` for the two matching modules), or ten photo `flights` for `airport-spotter` (approved items with a published photo; demo-owned photos only with `DEV_DEMO_WAIVER`; no `release`; never in production until an answer check exists). Any other value refuses to boot |
| `DEAL_FROM_RELEASES` | DEV ONLY. Comma list; the only accepted value is `aircraft-identifier-military`. Default unset (off, Trips open in client mode). With it, the server deals the Military Trip from the module's ACTIVE content release at open (`POST /v1/trips` carries `flights`). Any other value refuses to boot. Needs `RELEASE_DELIVERY_SINCE` |
| `RELEASE_DELIVERY_SINCE` | Required when `DEAL_FROM_RELEASES` is set. An ISO instant with a zone, for example `2026-12-09T00:00:00Z`. Only a release activation made at or after it is delivered, so turning delivery on needs a FRESH activation after sign-off. An invalid value refuses to boot. Not a secret |
| `DEALT_PICKS_REQUIRED` | Optional, `true` or `false`, default off (blank = off). On: a result for a dealt Military Round without `picks` (the tapped option ids) is 400 `invalid_request`; off: a v1-only body still banks on the client's facts. Turning it on hosted dev or prod is a hosting change and needs the user's explicit sign-off. Not a secret |
| `LEVELPLAY_REWARDS` | `on` or `off`, default **`off`** (T32, rewarded-ad hint, docs/plans/rewarded-ad-hint.md). `off` makes `GET /v1/ads/levelplay/reward` answer 503 with `Retry-After: 60` and record nothing. This is a backend ingest pause, not the monetization switch (Unity's Remote Config flag still hides the offer). **LevelPlay retries a non-200 for about 8 days (20 times in 24 hours, then once a day for 7 days); an event older than that is lost**, so a long pause loses rewards, and a wrong dashboard URL or key means a week of retries. Rollback is this switch: migration 0046 cannot be reversed once the first reward is granted (the ledger CHECK would refuse the older list). Needs `LEVELPLAY_PRIVATE_KEY_FILE`; `on` without a valid key, or in production with `TRUST_PROXY` off, stops startup. It stays `off` until a hosted-dev Test-button call from the LevelPlay dashboard has been recorded; turning it on hosted dev or prod is a hosting change and needs the user's explicit sign-off (rollout checklist below). Not a secret |
| `LEVELPLAY_PRIVATE_KEY_FILE` | Path to a file holding the LevelPlay private key (the dashboard's S2S "private key"); one key and one file per environment (dev and prod each have their own key and callback URL). Read like the other key files (outside the repo, or its git-ignored `secrets/` when not in production; mode 600, owned by the service user); the content is trimmed, so a trailing newline or CRLF is fine, and a key shorter than 16 characters or with whitespace or control characters inside is refused. Validated whenever it is set, even with the switch off. Never logged. **Rotation order:** write the new key to the file and restart the backend first, then change the key in the LevelPlay dashboard (callbacks signed with the old key answer 401 and are retried in between, so do both in one short window). **`TRUST_PROXY`:** the callback has its own per-IP bucket (600 a minute, 30 a minute for failed signatures) keyed by the client IP, so behind nginx `TRUST_PROXY=1` is required (production refuses to start with the switch on and it off), and the nginx location for the callback must log only the path (or `access_log off`), because the query holds the signature |
| `FORUM_PARTICIPATION` | `on` or `off`, default **`off`** (T43, community forum, docs/plans/community-forum.md). The launch gate: while `off`, members' comment, like and report writes answer 403 `forum_closed` (checked before `email_not_verified`). Reads, the staff routes, delete-own and appeals still work, and admins may still post and like so staff can rehearse. Clients read `participationOpen` from the public reads and `GET /v1/me/forum/standing`. Strict: anything but `on` or `off` stops startup. Turning it `on` on hosted dev or prod is a hosting change and needs the user's explicit sign-off. Not a secret |
| `FORUM_COMMENTS_PER_HOUR` / `FORUM_COMMENTS_PER_DAY` | Defaults 6 / 30 (1–10000). Comments per account per hour and per day (F-2 ASSUMPTION, changeable here). Over either is 429 `rate_limited` with `Retry-After`, `extra.bucket` (`hour` or `day`) and `extra.retryAfterSeconds`. Counted before the transaction, so a 409 `topic_locked` or `comment_pending` uses a unit; 422 and gate refusals do not. Stored in the same throttler storage as `RATE_LIMIT_STORE` |
| `FORUM_REPORTS_PER_HOUR` | Default 20 (1–10000). Reports per account per hour. Over it is 429 `rate_limited`, as above |
| `FORUM_LIKES_PER_HOUR` | Default 300 (1–10000). Likes per account per hour. Over it is 429 `rate_limited`, as above |

Hosted instances (prod and dev on the Hostinger server) are set up and deployed with the scripts in `../server/` (see its README).

### API docs

With the defaults (`APP_ENV=local`, `HOST=127.0.0.1`) the server also serves Swagger UI for `docs/openapi.yaml` at
<http://127.0.0.1:3000/docs/>, same origin, so "Try it out" needs no CORS (`/docs` redirects to `/docs/`). Click
**Authorize** and paste a Firebase ID token (without `Bearer `). Locally that is an Auth Emulator token: start the emulator
in the website repo (see Commands above), sign in there and copy the ID token. The token is kept in the page only and is gone
after a reload. `API_DOCS` is on by default only when `APP_ENV=local` and `HOST` is loopback; an explicit `API_DOCS=true`
serves them on any `HOST` outside production (unthrottled, so keep it off on a shared network). The spec is read at startup:
restart the server to see edits to `docs/openapi.yaml`.

**On the hosted dev backend** add `API_DOCS=true` to the dev instance's `.env` and redeploy; the UI is then at
<https://dev.api.playairplanegames.com/api/docs/> (the proxy strips `/api`; every reference in the page is relative, so it
works under that prefix). It is open, with no password, by user ruling 2026-11-17. Dev uses the same Firebase project as
production, so a token pasted there is a real account token acting on dev data (the page does not store it). In production the
variable is refused unless the database name ends `_dev` and `HOST` is loopback, so the production database (`_prod`) can never
serve docs. `swagger-ui-dist` is a regular dependency (it ships with `npm prune --omit=dev`).

### Container

`docker build -t airplane-games-backend:local .` builds a non-root image running `node dist/main.js` on
`0.0.0.0:3000`. It does not contain migrations: run `npm run db:migrate` from a repo checkout or CI (it needs dev
dependencies) against the target database before rolling out the new image; a migrate image target is
Phase 6. It
contains no `.env` file: supply `APP_ENV`, `DATABASE_URL`, `FIREBASE_PROJECT_ID` and the rest through the
environment. Node's keep-alive/headers/request timeouts (65/66/70 s) sit above the usual 60 s proxy idle
timeout; see `src/platform/server-timeouts.ts`.

## API

API 0.7.0: Progress and the UGS copy (`schemaVersion` 3) carry a required `evaluatedAt`, the DATABASE clock at the
instant the view was built (the same instant judges lazy Trip expiry). The game orders copies by `(version,
evaluatedAt)`: `version` orders stored changes, `evaluatedAt` orders time-derived changes at one version (user ruling
2026-11-02, D-1 amended). `updatedAt` is not an evaluation time. Trip opens reject reuse of a key unless module,
localDate, utcOffsetMinutes and contentVersion all match (422 `idempotency_key_reused`): persist the original body with
the key and retry both unchanged, including across midnight.

The contract is [docs/openapi.yaml](docs/openapi.yaml), kept in step with the code by a parity test.
The table lists only what is built. Flight Segments (Unity Trips: open, abandon, Rounds inside a segment) are built
(slice T2), and so is completing one (slice T3, API 0.5.0: outcome, Field Awards, Clipper Cards, the Trip hint). The rest
and so are the content manifest and its immutable documents (slice T4, API 0.9.0) and the Pilot Logbook (slice T5, API 0.10.0), and the staff edit-and-publish routes for the documents (slice T6, API 0.11.0).
Nothing is `x-planned` any more; the design, with a section per slice as built, is
[docs/design/trips-awards-logbook.md](docs/design/trips-awards-logbook.md).

> **Breaking change for the Unity app (API 0.4.0, slice T2, 2026-10-29).** The Round routes changed shape:
> `POST /v1/rounds` takes `{ tripId }` instead of `{ module }`, and `POST /v1/rounds/:id/result` requires the Flight
> facts `aircraftKey`, `answerMs` and `attempts`. Both answer 400 `invalid_request` to the old bodies. To play a Trip
> the app now: (1) `POST /v1/trips` with a fresh `Idempotency-Key` and `{ module, flightCount: 10, localDate,
> utcOffsetMinutes, contentVersion }` (module and rank are fixed for the whole segment, rank is the player's Active
> Rank); (2) `POST /v1/rounds { tripId }` per Flight; (3) `POST /v1/rounds/:id/result` with the old four fields plus
> `aircraftKey` (Identifier: the aircraft family, e.g. `787`, which must be a seeded Card family; Military: the
> question id `mil-aN`; every other module: `null`), `answerMs` and `attempts`; (4) after the tenth banked Round,
> `POST /v1/trips/:id/complete` (API 0.5.0, slice T3: a new route plus one behaviour change). Opening the next segment while a
> full one is still open completes the full one first, so `POST /v1/trips` no longer returns 409 `trip_full` (0.4.0 did); Unity must
> not treat that code as expected there any more. Vocabulary: a backend Round is a
> Unity Flight, a Flight Segment is a Unity Trip.
All endpoints except health and the guest media read (`GET /v1/public/media`) need `Authorization: Bearer <Firebase ID token>`. Errors are
`{ "error": { "code", "message", "requestId" } }`; every response carries `X-Request-Id`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/v1/health` | Liveness, public. No database, not rate limited |
| GET | `/v1/health/ready` | Readiness, public, not rate limited: `SELECT 1` within 2 s (cached ~1 s), else (or while shutting down) 503 `service_unavailable` |
| PUT | `/v1/me` | Sign-in handshake. Creates the player on first call (201), else 200. Returns progress |
| GET | `/v1/me/progress` | Progress, including `version` (it orders stored changes; `evaluatedAt`, the database clock, orders the rest at equal versions). 404 `player_not_found` until `PUT /v1/me` |
| PUT | `/v1/me/active-rank` | `{ rank }`. Dial Active Rank down (Pleasure Cruise) or back to Certified. A changed value bumps `version`; the value already in force changes nothing. 403 above Certified |
| PUT | `/v1/me/ugs-link` | `{ ugsToken }`. Proves server-side that a UGS player is this Firebase user, then links it so progress is mirrored to UGS. 201 first link, 200 same/replaced; 400 bad UGS token, 403 no proof, 404 `player_not_found` / `not_found` (mirror off), 409 `ugs_link_conflict`, 503 `auth_unavailable` / `service_unavailable` |
| POST | `/v1/trips` | `{ module, flightCount: 10, localDate, utcOffsetMinutes, contentVersion }` and a required `Idempotency-Key`. Opens a Flight Segment at Active Rank (abandons the player's open one; its Perfect Streak starts at 0). 201 opened, 200 replay of a key already used with the same module, localDate, utcOffsetMinutes and contentVersion, 422 `local_date_mismatch` (beyond 15 minutes of server time plus the offset), 422 `idempotency_key_reused` (the key opened a segment with a different module, localDate, utcOffsetMinutes or contentVersion). A full open segment is completed first (same transaction), not abandoned |
| POST | `/v1/trips/:id/complete` | No body, after the 10th banked Round. In one player-locked transaction: the outcome, the Award counters (Go Around, Red-Eye ...), Clipper Cards, all 28 Field Awards, the Trip hint (`trip_grant`, +1 on every 4th completed segment), Perfect Streak back to 0, and the UGS copy republished at once. Returns `{ trip, fieldAwards, clipperCards, hintGrants, replayed, progress }`. Idempotent: a repeat returns the identical lists with `replayed: true` and pays nothing twice. 404 `trip_not_found`, 409 `trip_incomplete` (fewer than 10 banked), 410 `trip_expired` (partial and past expiry) / `trip_closed` (abandoned) |
| GET | `/v1/me/logbook` | The Pilot Logbook (slice T5, API 0.10.0): `recentTrips` (the 20 newest completed Trips), `daily`, `lifetime`, `counters`, every Clipper Card, and all 28 Field Awards against the catalog in force. One read-only REPEATABLE READ snapshot: no lock, no write, nothing bumped. `Logbook.version` is the Logbook's own counter (`players.logbook_version`), **not** `Progress.version`; it rises when a Round is banked or a Trip is completed (including the lazy completion inside `POST /v1/trips`), and not on an abandon, a replay, a hint, a rank change or a refusal. Strong `ETag` (`lb-` + 32 hex) over the player, the counter and the Field Award and aircraft-tag versions in force, so a catalog publish changes it with no player write; `If-None-Match` (exact, weak, list or `*`) gives 304. `Cache-Control: private, no-cache` (an exception to the `/v1` no-store). `earned` is the stored fact, never `current >= target`. 404 `player_not_found` until `PUT /v1/me`; 503 `service_unavailable` while the content documents are unseeded. Size: 20 Trips, 28 awards, one record per Card held (about 8 KB today) |
| GET | `/v1/content/manifest` | Any signed-in player. Unity `ManifestWire`/`ModuleWire` (`version`, `generatedAtUtc`, `modules[] { id, enabled: true, contentVersion: null, assetBundleUrl: null }`) plus `documents[] { name, format, version, sha256, byteSize, url }`: the highest version of each document. `version` is a stable hash and the strong `ETag`; `If-None-Match` (exact, weak, list or `*`) gives 304. `Cache-Control: no-cache` (an exception to the `/v1` no-store). `generatedAtUtc` is the newest document `createdAt`, not the request time |
| GET | `/v1/content/documents/:name/:version` | Any signed-in player. `name` is `field-awards`, `clipper-cards` or `aircraft-tags`. The document's canonical JSON bytes (keys sorted, no whitespace, UTF-8, integers only; their SHA-256 is the manifest's `sha256` and the `ETag`). `Cache-Control: private, max-age=31536000, immutable`; 304 for the matching `If-None-Match`. 404 `not_found` for an unknown name or version (also a malformed version). 500 only for a corrupted row (never served) |
| POST | `/v1/trips/:id/abandon` | No body. Closes the segment and its open Round; 200, `replayed: true` when it was already closed or expired. 404 `trip_not_found`, 409 `trip_full`, 410 `trip_closed` |
| POST | `/v1/rounds` | `{ tripId }`. Issues the segment's next single-use Round (flight number banked + 1; a re-issue keeps the number); abandons any other open Round. 404 `trip_not_found`, 409 `trip_full`, 410 `trip_expired` / `trip_closed` |
| DELETE | `/v1/me` | Account deletion: erases the player and its Rounds. 204 whether or not a player existed |
| POST | `/v1/rounds/:id/result` | `{ finished, errorCount, usedHint, timeRemainingFraction, aircraftKey, answerMs, attempts }`. Scores and banks it from the segment's own Perfect Streak; moves the day streak (+1 hint on every 7th consecutive local day, `hintGrants`). Flight facts that break a module rule are 400 and bank nothing. An `Idempotency-Key` header is accepted and ignored (the Round id is the key) |
| POST | `/v1/rounds/:id/hint` | No body. Spends the Round's one hint; a repeat is a free 200 replay. 409 `insufficient_hints`. A paid hint always scores as used |
| POST | `/v1/shop/miles-hint-pack` | No body, `Idempotency-Key` header. 5,000 Miles → 10 hints; same key replays. 409 `insufficient_miles` |
| GET | `/v1/store/products` | The store catalog the app may sell: `productId`, `kind` (`hint_pack` / `miles_pack` / `first_class_pass`), `hints`, `miles` or `passPeriod`. No titles or prices (the store shows localized prices) |
| GET | `/v1/me/entitlements` | First Class Pass state and the player's `commerceToken` (created on first read). Pass it to the store as Apple `appAccountToken` / Google `obfuscatedAccountId` (32 hex) |
| POST | `/v1/purchases` | `{ store, productId, transactionId \| purchaseToken }`. The server asks the store, then grants once (hints, or extends `firstClassUntil`). 200 `granted` / `pending`; 409 `purchase_owned_by_other`; 422 `purchase_invalid` / `purchase_revoked`; 503 `store_unavailable`. Whether to finish the store transaction: table in openapi |
| GET, PUT, POST | `/v1/admin/store/products[/:productId[/retire\|/restore]]` | Admin: list, create/edit (optimistic `version`; `kind` and `demo` fixed), retire, restore. Audited |
| GET | `/v1/admin/me` | Admin only. `{ principal, staff: true, roles }` (`roles` = the caller's ACTIVE roles); 403 `forbidden` for anyone else, a photographer included |
| POST | `/v1/admin/content/:module/imports` | Admin only. Raw `.xlsx` body (≤ 5 MB), optional `X-File-Name`, `?dryRun=true` (plan + field diffs + `planHash`), `?confirm=<planHash>`. 201 imported, 200 plan or `replayed: true`, 422 `import_invalid` (row report, or "dry run first"), 409 `plan_changed` or `import_in_progress`, 503 `storage_unavailable` |
| POST | `/v1/admin/content/:module/trip-coverage` | Admin only. Optional JSON `{ itemIds?: string[] }` (≤ 2000, repeats count once). 200 `{ module, policy, flightsPerTrip, ranks: [{ rank, flights, distinct, constraintHeld }] }`: what a Trip would hold per rank from the module's approved items (dealer v2: `distinct` under 10 means the Trip repeats; blank photo not dealable). 404 for a module with no mapping or no deal policy, 422 `unknown_item_ids`, 400 for a bad body |
| GET | `/v1/admin/content/documents` | Admin only (T6). `{ documents: [...] }`, one per document name: `publishedVersion` (the version players are served), `draftVersion` (0 = no draft), `changed`, `edits`, `changes` |
| GET | `/v1/admin/content/documents/:name/draft` | Admin only. The draft plus `body`, the document a publish would write now (a preview, not served). 404 for an unknown name |
| PATCH | `/v1/admin/content/documents/:name/draft` | Admin only. `{ draftVersion, awards \| names \| entries }` per document: Field Award `title`/`criteria`/`target`/`hidden`, Card `name`, a Card's tag list. Never an id or metric (400). Stale `draftVersion` = 409 `version_conflict`; an unknown Card = 422 `content_invalid` |
| POST | `/v1/admin/content/documents/:name/draft/discard` | Admin only. `{ draftVersion }`. 200, clears the draft (also the way out of a stored draft that no longer validates) |
| POST | `/v1/admin/content/documents/:name/publish` | Admin only. `{ draftVersion, note? }`. 201 `{ name, version, previousVersion, sha256, byteSize, draftVersion, changeCount, manifestVersion }`. One transaction: next immutable version, one `content_publish` audit row, draft reset. 409 `version_conflict` / `nothing_to_publish`, 422 `content_invalid`; nothing is written on a refusal |
| GET | `/v1/admin/content/:module/items` | Admin only. Items in natural id order, retired ones included (`status`) |
| GET | `/v1/admin/content/:module/export` | Admin only. `.xlsx` in the client's columns plus `Id`, `Version`, `Status` (retired rows included) |

Result status codes: 200 banked (or `replayed: true` for a Round already banked — safe to retry),
404 not this player's Round, 410 expired or abandoned (`round_expired`, `round_closed`, or `trip_expired` when the segment ran out first), 400 bad Flight facts, 429 submitted too soon after issue (retry after
`Retry-After`), 503 `auth_unavailable` when Google's signing keys cannot be fetched, 503
`service_unavailable` when the database is unreachable or times out (both with `Retry-After`).
Unknown routes are 404 `not_found`. Bodies are JSON only, at most 16 KB: malformed or extra-field
bodies are 400 `invalid_request`, oversized 413, wrong charset/encoding 415 (same code). 401s carry
`WWW-Authenticate: Bearer`; `/v1` responses other than health are `Cache-Control: no-store`.

Any route can also return 429 `rate_limited` (with `Retry-After`; distinct from `round_too_fast`), and,
when `MIN_CLIENT_BUILD` is set, 426 `client_update_required` (checked before authentication; health
routes and `DELETE /v1/me` exempt, so an outdated app can still delete its account). `POST /v1/rounds`
and `POST /v1/trips` return 201 (the trip route answers 200 for an `Idempotency-Key` it already used).

Ranks and module IDs on the wire are kebab-case: `trainee`, `first-officer`, `captain`, `check-airman`,
`chief-pilot`; modules are the Unity `ModuleRegistry` BackendIds (`atc-match`, `identifier`,
`aircraft-identifier-military`, …) — see `src/rules/`.

## Admin content

The backend Postgres is the source of truth for admin-curated question content (the website admin and Unity
consume it in later slices). Admin routes need the `admin` role: an ACTIVE row for the verified principal in the
`account_roles` table and a Firebase-verified token email ([ADR-0002](docs/adr/ADR-0002-role-based-access.md)). Roles are
read on every request, so a revoke takes effect on the next call; no environment list (the retired `STAFF_EMAILS`), email,
header or body field can grant one. The first admin comes from `npm run roles:grant` (see "First admin"). Admin routes sit behind the normal auth and rate-limit guards and
are exempt from the app's client version gate. Modules with a mapping: `aircraft-identifier-military`, `identifier`, `airport-spotter`, `tail-identifier`, `runway-identifier`
(Josh's 2026-12-17 "Master Questions" sheets, plan [snapshot-2026-12-17-import](docs/plans/snapshot-2026-12-17-import.md); imported as `approved`),
plus `code-search`, `atc-match` and `call-sign-match`; any other module is 404. Importing is all-or-nothing (any row error → 422, nothing written) and a retry is safe: identical
bytes replay while that upload is still the module's latest import (a dry run says `replay: true`); bytes of an older
import are planned again like any file. One import per module at a time (409 `import_in_progress`, retry after 2 s).
The token and the admin role are checked before the upload body is read (the request is rate limited first, per principal, so refusals count). Sheets are limited to 5,000 rows and 50
columns, judged by every cell reference (so a near-empty sheet with one far-off cell is refused, 400). Two kinds
of file (ruled 2026-10-28):

- **Client sheet** (no `Id` column; the client's own spreadsheet) is authoritative. Rows are matched to stored
  items by the trimmed `file` value, so inserting a row mid-sheet keeps every id; unmatched rows get the next free
  id (`mil-a<highest + 1>`); a changed row is an update (version + 1, source `client_sheet`); stored rows the file
  no longer lists are **retired** (status `retired`, kept, version + 1) and come back as `approved` if listed again.
  A repeated `file` value is a row error, into an empty module too (ruled 2026-10-28, so later sheets can
  always match by file name); a missing one is a row error too, except that a Military client-sheet row with answers but
  no `file` is left out with a warning (user, 2026-12-02). Into an empty module, Military rows are created as Unity
  numbers them (`mil-a<P>`, P = the sheet row counted from the first non-blank row under the header), so a left-out
  row's number stays unused. Anything that updates or retires
  needs `?confirm=<planHash>` from a dry run of the same file (otherwise 422; if data changed since, 409
  `plan_changed`). Creates-only imports need no confirm.
- **Admin export** (has an `Id` column; our export, edited) is versioned: an edit applies to exactly the `Version` it
  was exported at, a stale one is a conflict. It never retires anything and its `Status` column is ignored on import.
  It must keep `file` names non-blank and unique across the module (retired items included), and new ids must
  continue the sequence (at most the highest existing number plus the file's row count).

The original upload is kept forever in Bunny Storage under `backend/imports/<module>/<sha256>.xlsx`. No email is
stored: receipts and the append-only audit log carry the admin's principal. Details: ARCHITECTURE.md "Admin content store".

### First admin

The first admin (and recovery when no active admin is left) is granted by the operator, not the API. On the dev backend
(`FIREBASE_PROJECT_ID=airplane-games-9fe1e`), the user first signs up on `dev.playairplanegames.com`, copies the uid from the
Firebase console of `airplane-games-9fe1e`, then runs this once on the server:

```
npm run roles:grant -- <firebase-uid> [--email <address>] --yes
```

It builds, then grants `admin` to `firebase:<FIREBASE_PROJECT_ID>:<uid>` with the same role store as the API (role lock,
revision bump, `role_grant` audit row, actor `operator:<os user>`). It prints the target database host and name (never the
password) and the full principal it is about to grant (check it before confirming), and refuses without `--yes`. It also
refuses (exit 2, before connecting) the configured `DEMO_ACCOUNT_UID`, which can never be admin. It accepts only `admin`, refuses when ANY active admin exists (checked in the same
locked transaction as the grant), refuses a full principal of another project or a bad uid, and refuses a `demo-` project when
`APP_ENV=production`. A `revoked` admin row becomes `active` again. Settings come from the shell or `.env` and are checked by the server's own config loader, so the TLS rules
(`DATABASE_SSL`, `DATABASE_CA_CERT`, no ssl options in `DATABASE_URL`) and every other server setting are enforced as for the API:
`DATABASE_URL`, `FIREBASE_PROJECT_ID`, `APP_ENV`. Exit codes: 0 granted, 1 unexpected
failure, 2 refused by arguments or settings, 3 refused by the database state. Every later admin is granted through
`POST /v1/admin/accounts/{principal}/roles/admin/grant`.

**On the hosted server**, run the already-built script directly, as root from the app folder (dev shown; prod is
`/var/www/api.playairplanegames.com/html`):

```
cd /var/www/dev.api.playairplanegames.com/html
sudo runuser -u aviation -- env NODE_EXTRA_CA_CERTS=/etc/aviation-arcade/pg-ca.crt node --env-file=../envVar/.env scripts/roles-grant.mjs <firebase-uid> --yes
```

- Not `npm run roles:grant` there: it runs `nest build` first, which rewrites the live `dist/` the running service uses
  and needs the Nest CLI (a devDependency). The script itself only imports the compiled code in `dist/` (config loader,
  `RoleStore`), so the deployed build is enough.
- Not `node --env-file=... npm run ...`: `node` takes `npm` as a script path and fails with
  `Cannot find module '.../html/npm'`. `npm run` is not a node script.
- The script loads `.env` only from the current folder; the server's env file is `../envVar/.env`, so pass it with
  `node --env-file=../envVar/.env`. That file must set `FIREBASE_ADMIN_SERVICE_ACCOUNT_FILE` (the server keeps the key at
  `../envVar/firebase-admin.json`), or the script refuses (exit 2).
- With `npm run` (locally), `--` stands alone before the uid: `-- <uid>`, not `--<uid>`, which the script reads as an
  unknown option and refuses (exit 2). Calling the script with `node` needs no `--`.
- It refuses (exit 3) when ANY active admin already exists. Then an existing admin grants the role from the Admin's
  Users desk (`POST /v1/admin/accounts/{principal}/roles/admin/grant`).

`--email` (or `--email=<address>`) stores a typed, unverified, display-only email on the admin row, validated by the same
helper as the API (trimmed, lowercased, one `@`, 3-320 characters); a bad value exits 2 with nothing written. An admin can
later correct it with `PUT /v1/admin/accounts/{principal}/roles/admin/email`. No email is ever written to the audit log.
Any verified account turns on photo submission itself with `POST /v1/me/roles/photographer` (no approval, ruling 2026-11-26;
at most `MEDIA_PENDING_CAP_PER_ACCOUNT`, default 20, photos waiting for review). `POST .../roles/photographer/block` and
`.../unblock` keep an account out of (or let it back into) photo submission; a revoked account can turn it back on itself;
an active admin cannot be blocked, and admin cannot be granted (API or this command) to a blocked account (409).

### Importing website photo proposals (D1)

A one-off operator command (plan [media-import](docs/plans/media-import.md)); there is no HTTP route for it:

```
npm run media:import -- --bundle <dir>          # dry run: reads, prints a per-entry report, writes nothing
npm run media:import -- --bundle <dir> --yes    # imports; refused unless BLOB_STORE=bunny
```

The bundle is a directory with `manifest.json` and the image files (see the plan for the manifest format). Without `--yes` it is a
dry run on any store: it reads the database and the files, never writes a row, an audit entry or a blob. `--yes` exits 2 unless
`BLOB_STORE=bunny` (a memory store is per process and would be lost), and imports each entry in its own transaction after writing
and reading back its blob. Settings are checked by the server's config loader as for `roles:grant`. Each entry is reported as
imported, would import, already imported (a re-run is safe) or refused with the reason. Exit codes: 0 all fine, 1 unexpected
failure, 2 refused by arguments, settings or manifest, 3 entries refused and none imported, 4 partial success. Audit actor
`operator:<os user>`. Never run `--yes` against the real store without the user's sign-off.

### Purging the legacy Aircraft Identifier items (one time)

Operator command for the 12-17 snapshot import (plan [snapshot-2026-12-17-import](docs/plans/snapshot-2026-12-17-import.md), S8): permanently
deletes every `identifier` content item so ids restart at `ai-a1`. There is no HTTP route; `--module aircraft-identifier` is the only value.

```
npm run content:purge-module -- --module aircraft-identifier             # dry run: prints the count and ids, changes nothing
npm run content:purge-module -- --module aircraft-identifier --confirm   # deletes and writes one admin_audit row
```

It runs under the module lock and refuses, changing nothing, while a release item, a Round (`aircraft_key`) or a dealt Trip deck still names
one of the items (no foreign key points at `content_items`, so it checks by id). Linked media rows stay. The target database is printed first.
Exit codes: 0 done, dry run or nothing to purge, 1 unexpected failure, 2 refused by arguments or settings, 3 refused because items are
referenced. Audit action `content_purge_module`, actor `operator:<os user>`, detail `{ module, count, ids }` (migration 0053). Never run
it against a hosted database without the user's sign-off.

### Importing the Marketplace Bookshop sheet

The command-line twin of `POST /v1/admin/marketplace/imports` (plan [marketplace](docs/plans/marketplace.md)), for loading the client's
sheet without an admin token:

```
npm run marketplace:import -- --file <xlsx>          # dry run: prints the report, writes nothing
npm run marketplace:import -- --file <xlsx> --yes    # writes the products it just printed
```

It runs the server's own `MarketplaceService`: the same row checks (Bookshop link, ISBN-13 checksum, `data-sku`, plain text only;
the sheet's `<script>` is never stored), upsert by ISBN, advisory lock and one `marketplace_import` audit row with the actor
`operator:<os user>`. `--yes` applies exactly the plan it printed; if the products change in between, nothing is written. New
products start unpublished; publish them in the Admin desk. A re-run with the same sheet writes nothing. Settings are checked
by the server's config loader as for `roles:grant`, and the target database is printed first. Exit codes: 0 fine, 1 unexpected
failure, 2 refused by arguments or settings, 3 refused by the sheet or the database. On Windows, a path with spaces may not
survive `npm run` from Git Bash: use PowerShell, or `node scripts/marketplace-import.mjs` after `npm run build`. Never run
`--yes` against a hosted database without the user's sign-off.

### Publishing Marketplace products in bulk

Imported products start unpublished. To publish many at once (for example all of them on dev for the client's demo):

```
npm run marketplace:publish -- --all                                   # dry run: lists what would change, writes nothing
npm run marketplace:publish -- --category books --subcategory kids --yes
npm run marketplace:publish -- --category books --unpublish --yes       # take them down again
```

A scope is required (`--all`, or `--category` with an optional `--subcategory`, both slugs). Only products not already in the asked
state change; each gets `version` + 1 and its own `marketplace_edit` audit row by `operator:<os user>`, as a `PATCH` would. Exit
codes: 0 fine, 1 unexpected failure, 2 refused by arguments or settings, 3 unknown category or subcategory. On the hosted servers
dev dependencies are pruned, so run `node --env-file=../envVar/.env scripts/marketplace-publish.mjs ...` as the app user, like
`roles-grant.mjs` in `../server/README.md` (the same applies to `marketplace-import.mjs`). Never publish on live without the
user's sign-off.

### Dev demo seed (scenario E4)

An operator command that loads the client's content into a DEV backend (plan [demo-seed](docs/plans/demo-seed.md), section G). There is no
HTTP route for it, and it publishes nothing:

```
npm run demo:seed-content -- --docs <docs dir> --delivery <2026-09-28 dir> --owner <uid>                 # dry run: prints, writes nothing
npm run demo:seed-content -- --docs <docs dir> --delivery <2026-09-28 dir> --owner <uid> --yes           # writes
                             [--photographer <uid>]... [--photographers <file: one uid per line, # comments>]
```

`--docs` holds `Military Airplane Identifier v1.xlsx` and its `Military Airplane Identifier - Pictures*` folder; `--delivery` is the
client folder with `Airplane Identifier v1.xlsx`, `Airplane Games - Game Play.xlsx` and the `Airplane Identifier-*` and
`Plane of the Day-*` folders. Both are read-only (no links followed, size caps). `--owner` is the staff photographer (or admin) account
that owns every photo; a bare Firebase uid is bound to the configured project. It must already hold the role: list it with
`--photographer` to grant it in the same run. The dry run prints the target (host, port, database, `APP_ENV`, Firebase project, blob
store, owner and photographer principals, and a warning for any principal the backend has never seen: it cannot prove a uid exists in
Firebase) and one line per role, question set, photo, link and Plane of the Day entry, with counts. It uses a store that refuses every
write, so it can never write a blob.

What it loads, each through the write path the Admin uses (nothing is written twice):

- **Photographer roles:** each `--photographer` gets `photographer` through the operator grant (audited as `operator:<os user>`), from
  no row or a pending request. A rejected, revoked or blocked row is refused, so a re-run never overturns a decision (the account turns the role back on
  itself, after an admin unblock if blocked).
- **Questions:** the Military sheet (31 rows) and the Identifier sheet (31 questions: `ai-a8` and `ai-a14` are left out as Unity does,
  `ai-a11-2` and `ai-a18-2` are the second question on a shared photo) as a normal content import. A module whose stored content
  would change (an update or a retirement) is refused with the difference listed; the seed never overwrites staff-edited content.
- **Photos:** one `unverified` draft per image file (30 Military, 31 Identifier, 5 Plane of the Day), owned by `--owner`, with the rights
  statement `v1_authorised` stated by the operator: **with `--yes` you state the client's licence for these photos.** Credit and licence
  are set at upload and never refilled: Military credit is the sheet's Photographer with licence name "Unsplash License" (a row with no
  photographer gets no credit and is reported); Identifier credit "Josh M (@iamjoshmark)" and Plane of the Day credit "<Photographer> (@handle)",
  both with **no licence name** (the user is asked before publishing). Sheet names are matched exactly, then ignoring case, then by stem
  when the sheet has no image extension (each non-exact match is reported). `mil-a5` (the C-17) has no photo and none is substituted.
- **Links:** an item gets its photo only when it has none and staff never linked or cleared one.
- **Plane of the Day:** the five entries become drafts (title, aircraft, photographer, Instagram link, credit `@handle`, description;
  the factual source stays empty and is reported) **only once their photo is published**. Until then they are listed as waiting.

**Publishing stays with the user.** After the first run, set a licence name on a photo in the Admin and publish it; the next run creates
exactly that Plane of the Day draft. A re-run with nothing new writes nothing (the report says unchanged). A second `--yes` run at the
same time is refused by a database lock.

**Refusals (exit 2, before connecting):** unknown or missing arguments; a `demo-` Firebase project; a `DATABASE_URL` with no database name,
a name ending `_prod` (any `APP_ENV`), or, under `APP_ENV=production`, any name not ending `_dev`; `--yes` without `BLOB_STORE=bunny` or
with `DEMO_ACCOUNT_UID` unset; an owner or photographer that is not a valid uid, is a full principal of another project, or is the demo
account; folders that are not the client's. Exit codes after that are as `media:import`: 0 fine, 1 failure, 3 refused and nothing done,
4 partial.

**Running it on dev (needs the user's sign-off; not done by any agent).** The dev backend runs `APP_ENV=production` against
`airplane_games_dev`, whose Postgres listens on the server's 127.0.0.1 with `verify-full`, and the files are on the user's PC. Either:

1. copy the two folders to the server (read-only for the app user) and run the command there as the app user with the dev env file
   (`BLOB_STORE=bunny`, `DEMO_ACCOUNT_UID` and the Bunny settings come from it); or
2. open an SSH tunnel from the PC to the server's Postgres and run it locally with a dev env file whose `DATABASE_URL` uses the tunnel,
   the CA (`DATABASE_CA_CERT`) and the database hostname the certificate is valid for.

Run the dry run first and read it, then `--yes`.

### Dev Code Search boards

An operator command that loads the client's Code Search master (compiled by Unity, `code_search_master.json`, 3,740 boards) into a DEV
backend as `code-search` items, one item per board (plan [code-search](docs/plans/code-search.md)). No HTTP route, no photos:

```
npm run demo:seed-code-search -- --pack <code_search_master.json>          # dry run: prints, writes nothing
npm run demo:seed-code-search -- --pack <code_search_master.json> --yes    # writes
```

The pack must be the compiled schemaVersion 2 file (`reviewState` `client-supplied`, its rank table equal to the ladder, every board valid
for its rank through the port of Unity's `WordGridPuzzleValidator`). It is turned into the client-sheet layout (`Game ID | Level | Letters |
Targets`) and imported through the same content import the Admin uses, as `operator:<os user>`. It creates boards only: a run that would
update or retire a stored board is refused (exit 3) and the Admin import is the place for that. A re-run writes nothing. Refusals (exit 2,
before connecting): a `DATABASE_URL` with no database or one ending `_prod`, under `APP_ENV=production` any name not ending `_dev`, `--yes`
under production without `BLOB_STORE=bunny` (the import receipt keeps the generated sheet) or with `BLOB_STORE=none`. Running it on the
hosted dev database needs the user's sign-off, as the demo seed above.

Trips deal these boards only where `DEAL_FROM_ITEMS=code-search` is set (dev only; production leaves it unset): a Code Search Trip open
then carries ten boards of the player's rank in `codeSearchBoards`.

## Purchases (wave P)

Plan [docs/plans/purchases.md](docs/plans/purchases.md). The catalog is server data in `store_products`, edited by admins. Seed
the client's catalog under its placeholder store ids (flagged `demo`; demo rows are never listed or sold when
`APP_ENV=production`):

```
npm run store:seed-demo     # aa.hints.5, aa.hints.15, aa.miles.5000, aa.miles.25000, aa.firstclass.monthly, aa.firstclass.yearly; idempotent; refused in production
```

Miles packs (wave P-E, kind `miles_pack`) add their exact `miles` to the balance through the Miles ledger (kind
`store_purchase`); they never touch Status Points, ranks, Trip counters or Field Awards and get no First Class +50%. The two demo
amounts are placeholders (client question CQ7).

With `STORE_VERIFIER=fake` (local/test only) the store reference itself decides the outcome, so every path can be driven by hand
or from a Unity dev build: `fake~<ok|invalid|transient|revoked>~<productId>~<commerceToken|none>~<purchasedAtSec>[~<expiresAtSec>]`
as the Apple `transactionId` or the Google `purchaseToken` (Google's `productId` must match). A First Class Pass needs the
expiry; references that differ only in their times are renewals of one subscription.

With `STORE_VERIFIER=stores` (waves P2-P3) the server asks Apple (`@apple/app-store-server-library`, production then sandbox, signed
answers checked against `certs/apple/AppleRootCA-G3.cer`) and Google (Play Developer API v3 with a service-account token). A 422 is
answered only when the store says the purchase is bad; anything that may be ours is 503, so the app keeps the purchase. Key files
live outside the repo and are never logged. Not yet proven against a real store: the first sandbox purchase needs the owner's keys
and a device build.

### Store notifications (T33-T35, built locally, not deployed)

Apple (`POST /v1/store/notifications/apple`, App Store Server Notifications v2) and Google Play (`POST /v1/store/notifications/google`, through
Pub/Sub push) call the server directly; the app never calls them. Apple's signed payload and Google's OIDC token are the only credentials.
Behind nginx set `TRUST_PROXY=1`, or the per-IP bucket sees only the proxy. Point the store consoles at a host only after its routes are
verified (dev first). The owner's cloud steps, the rollback and the open rulings are in [docs/TASKS.md](docs/TASKS.md), "Store lifecycle (T33-T35)".
Without the real stores, tests use signed fixtures and fake clients only.

## Content documents and the manifest (slice T4)

Three published, versioned data documents live in `content_documents` (rows are immutable; a change is a new version for that
name): `field-awards` (the 28 Field Awards on the Unity code ids, the client's sheet text verbatim), `clipper-cards` and
`aircraft-tags`. `GET /v1/content/manifest` lists the highest version of each; the app pulls the ones that changed.
`catalogInForce(tx)` (what Trip completion judges against) reads the highest *valid* `field-awards` and `aircraft-tags`
versions (the manifest lists the same selection); a bad newest row is skipped with an error log once, verdicts are memoised per (name, version, sha256), and the recorded `catalog_version` is the field-awards version applied. With no valid document yet, completing a Trip answers a retryable 503 `service_unavailable`.
- **Seed.** Version 1 is generated, never typed: `field-awards` and `aircraft-tags` from the code constants in `src/rules`,
  `clipper-cards` from the commercial families plus the approved Military items. It runs at every start (idempotent, one
  transaction under an advisory lock, a name that already has any row is never touched) and again after each successful content
  import. `clipper-cards` v1 is sealed only once Military items exist, so a fresh database lists it after the first import and a
  database that already has content lists it at the first start. After v1, content changes reach the app only as a new
  version (the T6 publish, below). A database that is down at start does not stop the server; the seed retries in the background.
- **Bytes.** The served bytes are the canonical JSON of the stored `body` (`src/content/documents/canonical.ts`: UTF-8, keys
  sorted at every depth, no whitespace or newline, integers only), because `jsonb` keeps neither key order nor whitespace.
  `sha256` / `byte_size` are their digest and length, re-checked at every read; a mismatch is a 500, never a response.
- **Immutable.** Only `document-store.ts` writes the table (`test/content-documents.test.ts` scans for it) and a trigger
  refuses UPDATE and DELETE. A test that needs to drop a row it inserted disables the trigger in its own transaction.

## Editing and publishing the documents (slice T6)

Staff edit the draft of a document and publish it; players see nothing until the publish. A draft is a **mutable overlay** on the
version in force (`content_drafts`, one row per document name, created by the first edit), not a copy: Field Award fields,
Card names or a Card's tag list. Published versions stay immutable. Every edit, discard and publish of one name runs under a
per-name advisory lock, and `draftVersion` is the editors' version check: a stale one is 409 `version_conflict` and nothing
changes, so an edit never overwrites another editor's and two publishes can never write one version twice or lose an edit. A publish
validates the document with the T4 validators (28 ids once, each award's own metric, integer targets of at least 1), refuses an
unchanged draft (409 `nothing_to_publish`), then inserts version `highest + 1` through `document-store.ts`, writes exactly one
`content_publish` audit row (actor = the verified staff principal, the changes, the digest, the note) and resets the draft. The manifest
`version`, `catalogInForce`, later completions' `catalog_version` and the Logbook `ETag` move with it, with no player write; earned
awards never un-earn (U7) and a completion made under an older version replays unchanged.

`clipper-cards` is rebuilt from the approved Military content as it is at publish time, so publishing it is how a v1 sealed from a
small or trial set catches up (and how Cards of newly approved or retired items appear or go); a staff-edited Card name is kept. Not
built: Remote Config, and re-importing a later Field Awards sheet through plan, confirm and apply (follow-ups in `docs/TASKS.md`).

## UGS mirror

Decided 2026-10-28 (user): Unity Gaming Services is the game's first support path and reads progress from UGS first;
this backend stays the authority and the backup. Postgres is the **only writer** of progress and the server computes
every award. UGS holds a **one-way, server-written, player-read-only copy**: the game never writes progress to UGS and
the backend never reads it back. Off unless all `UGS_*` settings are given. Design and facts: ARCHITECTURE.md
"Unity Gaming Services".

- **Link.** After the game signs in to UGS (Firebase as the OIDC provider), it calls `PUT /v1/me/ugs-link` with the UGS
  player token. The server verifies the token (RS256, JWKS, issuer, `exp`/`nbf`, project and environment) and asks UGS
  Player Auth which external identity is on that UGS player; it must be provider `UGS_OIDC_PROVIDER` with the
  Firebase uid. Nothing the client names is trusted. One UGS player links to one backend player (409
  `ugs_link_conflict`, unless UGS no longer lists the other sign-in, in which case the link moves); re-linking the
  same UGS player is a 200 no-op answered without calling UGS; pointing at another UGS player replaces the link, bumps `version` once and
  queues deletion of the old copy. Link proofs are limited to 5 per hour per player (counted in memory, per instance) and
  to 12/min across all instances (burst 10, its own `ugs_budget` row), because UGS allows only 500 Player Auth admin calls
  per 30 min per project.
- **What is mirrored.** The Cloud Save **Protected** item `progress`: `{ schemaVersion: 3, uid, version, evaluatedAt, statusPoints,
  miles, hints, perfectStreak, certifiedRank, activeRank, firstClassUntil, updatedAt }` (see `UgsMirrorProgress` in
  `docs/openapi.yaml`). Field names and values match `GET /v1/me/progress`. `uid` is the owner's Firebase uid (user
  ruling 2026-10-29): after a link moves or an account is deleted and re-linked, the item can briefly hold the previous
  owner's copy, so the game uses a copy only when `uid` matches the signed-in user.
- **How.** Every transaction that changes progress (Round result, hint spend, hint pack, Active Rank change) writes a
  coalesced `ugs_mirror_outbox` row (one per player) in the same transaction, for linked players only. An in-process
  worker claims due rows (`FOR UPDATE SKIP LOCKED`, so several instances are safe), writes them to Cloud Save, and
  deletes the row only if its own claim is still current. Pacing is `UGS_MIRROR_MAX_PER_MIN`, one budget shared by every
  instance (D-4): a tick with due rows reserves as many tokens as there are due rows (at most 20) before it claims anything and refunds the ones it did not use (an idle tick does not touch the budget); refill and pause time use the database clock, so one instance's wrong clock cannot freeze or inflate the shared budget; a UGS 429 pauses
  **all** instances for `Retry-After`; 401/403 (our credentials) pause all of them for 15 min with one error log. **The pause is stored in the shared row, so it survives restarts of every instance.** After fixing the credentials, clear it instead of waiting out the 15 minutes: `UPDATE ugs_budget SET paused_until = NULL WHERE name = 'cloud_save_admin'` (the worker picks it up on its next tick); 5xx/network failures back off per row (5 s doubling to 15 min); another 4xx is retried
  and a write is dropped after 3 rejections (the next progress change queues it again), while a deletion keeps
  retrying daily. Every tick with due rows logs backlog and lag (never values). `/v1/health/ready` ignores UGS.
- **Ordering.** The game orders UGS copies (and a copy against a server answer) by `(version, evaluatedAt)` (user ruling
  2026-11-02, D-1 amended). `version` goes up for stored progress changes, an Active Rank change included, and
  `GET /v1/me/progress` returns the same counter (D-1, 2026-10-29). `evaluatedAt` is the database clock at the instant the
  copy was built (the worker reads the database clock inside `withLiveStreak` for each row, not the tick's time; the worker test proves the stamp is database time, the per-row call is by code); it orders changes that need no write, such as
  lazy Trip expiry. `updatedAt` is informational. A UGS re-link to a different UGS player and a stale-holder link move bump it (D-1); a first link enqueues at the current
  version without bumping it, and re-linking the same UGS player changes nothing.
- **Lag.** Writes are paced to stay inside UGS's admin rate limit (60 req/s and 1,000 per 30 min per project and IP, about
  33/min sustained, shared by all instances), and a player's copy is written at most once per
  `UGS_MIRROR_MIN_INTERVAL_SEC` (default 5 minutes; C3), so the copy can trail the server by that interval plus any backlog
  (the first write after a link or re-link is immediate, also for a Round that was waiting at that moment; a write at Trip end will skip the wait when server Trips exist). **The game must prefer the server whenever it
  is reachable** and use the UGS copy only as a fallback; the mirror is read-only for the game.
- **Account deletion.** `DELETE /v1/me` removes the link and queued work in its transaction and records the UGS player id
  in `ugs_mirror_deletions`, due only after any in-flight write could have finished (lease + request timeout); the
  worker deletes the Cloud Save item afterwards, best effort and retried. No network call happens inside the player
  lock.
- **Verified on `development`, 2026-11-02** (`npm run ugs:check -- --live`, one test player, token exchanged by the
  script): the token claims, `externalId` = Firebase uid, the link, and the Cloud Save copy after the link and after a
  banked Round. **Not verified:** a sign-in from the game, `production`, the Cloud Save delete, load or rate limits.
  Nothing in the tests contacts UGS: `vitest.e2e.config.ts` drops any `UGS_*` value read from `.env`.

## Rewarded-ad hint (LevelPlay callback, T32)

A completed rewarded video pays +1 hint, at most 2 per local day and at most 4 in any rolling 24 hours (Pass holders included). LevelPlay
calls `GET /v1/ads/levelplay/reward` (public, signature-authenticated, text/plain `<eventId>:OK`); the app reads `GET /v1/me/ad-rewards` for
"N left today". A player still stamped as a guest when a callback arrives (including one that linked an account but has not yet called `PUT /v1/me`) gets 503 with nothing recorded, so LevelPlay retries once `PUT /v1/me` clears the stamp. Guests earn nothing (`commerceToken` is null for a guest on `GET /v1/me/entitlements`). Contract: docs/openapi.yaml 0.52.0.

**Rollout checklist (user steps; no cloud step is taken by the agents)**

1. Deploy with `LEVELPLAY_REWARDS` off (the default). Migration 0046 runs with the deploy.
2. Create the key file outside the repo, mode 600, owned by the service user, one per environment (dev and prod each get their own LevelPlay key).
3. In the LevelPlay dashboard set the S2S URL template `https://<host>/v1/ads/levelplay/reward?appUserId=[USER_ID]&rewards=[REWARDS]&eventId=[EVENT_ID]&itemName=[ITEM_NAME]`
   and the private key; set the reward amount to 1. Point the nginx callback location at the backend with `access_log off` (or path-only logging).
4. Set `LEVELPLAY_PRIVATE_KEY_FILE` and `TRUST_PROXY=1`, then switch `LEVELPLAY_REWARDS=on` on dev, with the user's sign-off.
5. Press the dashboard Test button and record the raw callback (parameter names, the `timestamp` zone, whether `signature` and `timestamp` arrive without
   placeholders). An unknown user answered `:OK` and recorded as an orphan counts as a pass.
6. One device test with a LevelPlay test unit.
7. Production gets its own sign-off and its own key and URL.

While the switch is off, or after any error, LevelPlay retries for about 8 days; events older than that are lost.

## Design rules

- **Identity.** The principal is `firebase:<projectId>:<uid>`, taken only from a verified token. Email
  and password, Google and Apple (`apple.com`, added 2026-11-27 for Sign in with Apple) are the accounts; Firebase Anonymous guests are players too when
  `FIREBASE_ANONYMOUS_PLAYERS=true` (local and hosted dev; 0.34.0, [plans/guest-callsign.md](docs/plans/guest-callsign.md)).
  A guest links an account in the app and keeps its uid, so nothing moves; guests cannot buy or submit photos
  (403 `account_required`), and new guests are limited per IP (`GUEST_CREATE_PER_IP_PER_HOUR`, default 20; needs
  `TRUST_PROXY` behind a proxy). No email or display name is stored here. The Callsign (a public name tag, not a
  credential) is stored on the player: unique ignoring case, freed when the player is deleted.
  The website may also send a Firebase session cookie as the Bearer on its routes (roles, progress, media; revalidated
  against Firebase on each request; 0.35.0, [plans/session-cookies.md](docs/plans/session-cookies.md)); game tokens are unchanged.
  Since 0.36.0 the Admin's `/v1/admin` routes take a cookie too, but a cookie that lives more than 24 h carries no `admin` authority
  (401 on admin-only routes), and the Admin keeps its staff signed in with a refresh-token store: a register route and three
  loopback-only `/v1/internal/admin-refresh/*` routes (key `ADMIN_REFRESH_INTERNAL_KEY_FILE`; see ARCHITECTURE.md "Admin session
  cookies and the refresh store", [plans/admin-session-refresh.md](docs/plans/admin-session-refresh.md)).
- **The server is authoritative for the economy.** The client reports only what happened in a Round.
  Perfect Streak, First Class Pass and Pleasure Cruise are decided server-side, and request bodies are
  strict, so extra fields are rejected.
- **Bank once, never lose a write.** A Round closes and the player is credited in one Postgres
  transaction that first locks the player row (`SELECT … FOR UPDATE`), then its Flight Segment, then the Round. Lock order is
  always player → segment → Round. Every progress change goes through `PlayerBalance.update` (`src/balance/`), which locks the player first and bumps `players.version`.
- **Account deletion** erases only this backend's data. The app deletes the Firebase account itself (the
  backend's only Firebase admin access is the admin grant's email verification, ADR-0002 follow-up 2026-11-19); until it does, a still-valid token plus `PUT /v1/me`
  creates a fresh player at zero. The delete takes the player lock first, so an in-flight Round result
  either banks before it or gets 404 after.
- **Rules mirror Unity.** `src/rules/` ports `ScoreCalculator`, `FlightRank` and `PilotProgression`. Ranks: Trainee 0, First Officer 10k, Captain 50k,
  Check Airman 100k, Chief Pilot 400k SP.
  Change both together. Test names match the Unity tests.
- **Spec ambiguities are asserted, not buried** (Unity ADR-0004). Each is a test named `ASSUMPTION: …`.

## Known limitations of this slice

Results are client-reported. Server-issued single-use Rounds, one open Round per player, a minimum
Round duration and server-side streak/multiplier logic bound the damage, but a modified client can still
report perfect play. Checking answers server-side arrives with the content-release slice. Token
revocation is not checked: a disabled account's token works until it expires (about an hour).

## Open questions for Josh

Asserted in code and tests until ruled:

1. Speed bonus additive with completion award (spec's worked example implies it).
2. Pleasure Cruise cap applied before the First Class multiplier.
3. Unfinished Round pays nothing and breaks the streak (Unity prototype ruling).
4. Streak Miles pay on the streak carried *into* a Round, even if that Round breaks it (matches Unity).
5. Does a hint break the Perfect Streak? Server says yes (a hinted Round is not a Perfect Completion);
   since 2026-10-27 the Unity app agrees (`9576a63`). Still Josh's ruling.
6. Minimum Round duration is a provisional 3 s; needs per-module/per-rank timer lengths. Source of
   truth is the app's TripProfiles (e.g. ATC Match 15/20/25 s, Call Sign 15/20/20/15/15 s by rank); no
   consolidated table yet.
7. Deleting the account and signing up again re-grants the 5 starter hints (full erasure keeps no
   record of the grant). Acceptable, or keep a minimal tombstone?
8. The 7-day-streak hint grant (Unity `HintBank`) is built (T2, `day_streak_grant`), and so is the Trip-completion grant (+1 per 4 completed Trips, `trip_grant`, T3).
9. Settled 2026-10-29 after review: identical bytes replay only while they are the module's latest import (a safe
   retry); re-applying an older file's bytes is planned normally, so it conflicts or needs a fresh confirm instead
   of silently doing nothing.
10. Client sheet rows with an empty `file` or `Photographer` import with a warning, not an error. Should a row with
    no photo file be blocked?
