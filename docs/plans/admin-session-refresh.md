# Plan: Admin session cookies (24 h cap by authority) and the Admin's refresh-token store (API 0.36.0)

**Status:** plan gate passed with changes (senior-lead, backend-expert, devops-expert; all "approve with changes"),
2026-11-30, and user answers folded in. Building. One combined wave (user, 2026-11-30: "One combined wave").
**Briefs:** `../../docs/briefs/backend-session-cookie-credential.md` item 3 (Admin part, cap 24 h) and
`../../docs/briefs/backend-admin-refresh-tokens.md` (items 1–13). They serve `../../Admin/docs/SESSION_COOKIES_PLAN.md`
(D1, D2, D14, A1). Builds on 0.35.0 (`docs/plans/session-cookies.md`, live on dev since 2026-11-30).

**User answers (2026-11-30):**
- the internal routes use loopback **plus a per-environment shared secret** plus an nginx deny;
- a staff member without their own photographer role gets 403 on the website photographer desk under a 5-day cookie
  (accepted; they turn photographer on once through `POST /v1/me/roles/photographer`);
- register refuses a **blocked** account and the **shared demo account**.

**Why now:** on 0.35.0 a staff member's 5-day website cookie still gets admin scope on the six cookie-allowed media handlers
(`media.controller.ts` passes `roles.includes("admin")` to the service). The website does not send cookies yet, so nothing
uses this today; Part 1 closes it.

## Part 1: Admin routes and the 24 h cap

| # | Decision |
|---|---|
| P1 | **Allowlist grows** to every handler under `/v1/admin/accounts/**`, `/v1/admin/audit`, `/v1/admin/content/**` (modules, `documents/**`, items, releases, draft, publish, export, imports, Field Awards import, trip coverage), `/v1/admin/editorial/**`, `/v1/admin/media/**` (now with publish, review, withdraw), `/v1/admin/role-requests`, `/v1/admin/store/players/**`, `/v1/admin/store/products/**`, `/v1/admin/store/purchases`, plus the 0.35.0 routes and Part 2's register route. **Not** `/v1/admin/me` and no other `/v1/me/*` route. Still `@SessionCookieAllowed()` per handler; the guard reads handler metadata only. Pin test: the decorated set equals the routes the registered controllers expose under those prefixes plus the literal non-admin list; `/v1/admin/me` and every economy or ledger route absent; every decorated `/v1/admin` handler has non-empty `requiredRoles()` (so no cookie-allowed admin route can skip the cap). The register route's entry is added at integration. |
| P2 | **Lifetime travels with the identity.** `verifyCredential` returns `sessionLifetimeSeconds = exp − iat` for a cookie (undefined for an ID token). `FirebaseAuthGuard` sets `req.sessionLifetimeSeconds` with `req.credentialKind`, and `roleBodyReader`'s probe copies both, so the pre-body check is capped too. |
| P3 | **Cap in `RolesService.authorize`**, where every staff check goes through (verified: `media.controller.ts` reads `CallerRoles`; `actorStillAdmin` sits behind `@Roles("admin")`; `rolesOf` serves only `GET /v1/me/roles`; `holdsPhotographer` is CLI only). When `credentialKind === "sessionCookie"` and **not** (`sessionLifetimeSeconds ≤ 86,400`), so undefined counts as too long (fail closed), `admin` is dropped from the active roles for this request, as for the demo account. `CallerRoles` then never shows `admin`. |
| P4 | **Answer:** evaluate `satisfiesRoles` uncapped and capped. If only the cap makes it fail **and** the route's required roles are `admin` only → **401 `unauthorized`** (brief: "otherwise 401"). On a mixed route (`photographer` or `admin`) the request continues as a non-admin: it passes with an active photographer role, else 403 `forbidden` (user accepted, 2026-11-30). ASSUMPTION test: an admin with an unverified email under a 5-day cookie → 403 (the email rule fails either way). |
| P5 | `GET /v1/me/roles` keeps listing an active `admin` row for any cookie: it reads roles, it doesn't use them. |
| P6 | **Body readers:** the xlsx import, Field Awards import, trip coverage and FAQ import readers take session cookies (`sessionCookies: true`) with the cap, so a 5-day cookie gets 401 before the body is read. |
| P7 | `roles:grant` prints one line: a signed-in admin's session keeps the old `email_verified` until its next renewal (≤ 24 h) or sign-in (refresh brief item 11). |

## Part 2: refresh-token families

| # | Decision |
|---|---|
| R1 | **Migration 0034** (new, immutable once applied). Tables `admin_refresh_families` (`family_id uuid PK`, `principal text` with the principal format CHECK, `envelope bytea` 1–4096 bytes, `state` `active` \| `revoked`, `revoke_reason` `reused` \| `signed_out` \| `role_revoked` \| `blocked` \| `evicted`, `revoked_at`, `absolute_expires_at`, `created_at`, `updated_at`) and `admin_refresh_tokens` (`token_hash bytea PK` 32 bytes, `family_id` FK ON DELETE CASCADE, `state` `current` \| `used`, `successor_hash bytea` 32 bytes, `used_at`, `idle_expires_at`, `created_at`). bytea through a drizzle `customType` (Buffer I/O). CHECKs: `(state='active') = (revoke_reason IS NULL)`, `(state='revoked') = (revoked_at IS NOT NULL)`, `(state='used') = (successor_hash IS NOT NULL AND used_at IS NOT NULL)`, `absolute_expires_at > created_at AND absolute_expires_at <= created_at + interval '14 days 5 minutes'`, `idle_expires_at <=` the family's absolute limit (checked in code). Indexes: partial unique `tokens(family_id) WHERE state='current'`; `tokens(family_id, idle_expires_at)`; `families(principal) WHERE state='active'`; `families(absolute_expires_at)`. 0034 also **drops and re-adds `admin_audit_action_check`** with the full list plus `refresh_reuse`, as 0031 did. Audit actor for `refresh_reuse`: `system:admin-refresh`; target the principal; detail `{ familyId }`. No FK to `players`: an Admin account may have no player row. |
| R2 | **Register** `POST /v1/me/admin-refresh-families`, `@SkipClientVersion()`, bearer = **session cookie with lifetime ≤ 24 h only** (ID token or longer cookie → 401), verified as every cookie (revocation included). Refused with 403 `forbidden` for a blocked account (an active `photographer` block row) and for the demo account (user 2026-11-30). Body `.strict()`: `familyId` UUID (normalised lowercase), `tokenHash` `^[0-9a-f]{64}$`, `envelope` base64url (`^[A-Za-z0-9_-]+$`, no padding, decode then re-encode must match, 1–4096 bytes), `absoluteExpiresAt` ISO with offset, > db-now and ≤ db-now + 14 days + 5 min skew. Principal from the bearer. `idle_expires_at` = min(db-now + 2 days, absolute). A principal advisory lock (`pg_advisory_xact_lock(hashtextextended('admin-refresh:'||principal,0))`) serialises a principal's family writes. At most 20 active families per principal: past that the oldest is revoked as `evicted`. Duplicate `familyId` or `tokenHash` → 409 `family_exists`. 201 `{ familyId, idleExpiresAt, absoluteExpiresAt }`. |
| R3 | **Rotate** `POST /v1/internal/admin-refresh/rotate`. Body `.strict()`: `token` `^[A-Za-z0-9_-]{43}$` (re-encodes to itself), `successorHash` 64 lowercase hex; `successorHash == sha256(token)` → 400. Transaction: (1) unlocked read of `family_id` by `sha256(token)` (unknown → `unknown`); (2) `FOR UPDATE` the family; (3) `FOR UPDATE` the token and decide only from locked rows; (4) `databaseNow(tx)` (`clock_timestamp()`) once, after the locks. `current`, family active, not idle- or absolute-expired → UPDATE it to `used` (successor hash, `used_at`) **before** INSERTing the successor `current` row (`idle` = min(now + 2 d, absolute)); answer `{ uid, familyId, envelope, idleExpiresAt, absoluteExpiresAt }`. `used`, `used_at` within 60 s, same successor hash (`timingSafeEqual`), family active **and the successor still `current`** → the same answer from the stored successor row and the family's current envelope. Any other `used` (after 60 s, different hash, successor already rotated) → revoke the family (`reused`) and audit `refresh_reuse`. Successor-hash PK collision → `reused`. Expired / revoked / unknown → 401 with `reason` `idle_expired` \| `absolute_expired` \| `revoked` \| `unknown` \| `reused`: the five-value set of R3 and R4 (`reused` for a rotate reuse that revoked the family, a successor-hash collision, and an envelope update with a `used` token, which refuses but does NOT revoke). The transaction **returns an outcome** and the controller throws the 401 after commit, so a revocation and its audit row survive the 401 (pattern of `decide()`). `uid` from `uidOfAccountPrincipal(principal, configured project)`; mismatch → `unknown`. Rotate never reads `account_roles`. |
| R4 | **Update envelope** `POST /v1/internal/admin-refresh/envelope`: body `token` (the current one) and `envelope` (as R2); same family-then-token locks; only a `current` token of an active, unexpired family, else 401 with one of the five reasons of R3 (a `used` token is `reused` and revokes nothing). 204. |
| R5 | **Revoke** `POST /v1/internal/admin-refresh/families/{familyId}/revoke`, no body: `UPDATE … SET state='revoked', revoke_reason='signed_out' … WHERE family_id=$1 AND state='active'` (never overwrites `reused`). Idempotent 204, also for an unknown family. |
| R6 | **Internal access**, in Express middleware `app.use("/v1/internal", …)` in `configureApp`, ahead of the body parser and every Nest guard. All of these must hold, else **404 `not_found`** (the routes look absent): `req.socket.remoteAddress` (never `req.ip`) is 127.0.0.1, ::1 or ::ffff:127.0.0.1 (undefined refused); no `X-Forwarded-For`, `X-Real-IP` or `Forwarded` header (present but empty counts as present); header `X-Internal-Key` equals the key from `ADMIN_REFRESH_INTERNAL_KEY_FILE` (`timingSafeEqual` over SHA-256 digests; a different key per environment). Setting unset → the internal routes are always 404 and the backend logs one start-up warning; a set path that is missing, unreadable or shorter than 32 bytes of key stops the start (as the other key files). Only after that, the request counts in its own bucket `internal:admin-refresh`, 600/min, in the existing ThrottlerStorage (429 with `Retry-After`). `RateLimitGuard` and `ClientVersionGuard` skip the internal routes (handler metadata), and `FirebaseAuthGuard` treats them as `@Public()`. A route-level `@InternalOnly()` repeats the socket and key check as a second layer. Defence in depth: nginx on `api.` and `dev.api.` returns 404 for `location ~* ^/api/v1/internal(/\|$)`, placed before the `\.env` regex (sent to the design-docs session; a verified rollout precondition). The routes stay under `/v1/` so `noStore` applies; API docs hide the `internal` tag on hosted dev. |
| R7 | **Account changes** end families in the existing transaction, after the role lock, then the principal lock: `decide` with `role==='admin' && decision==='revoke'` → revoke as `role_revoked`; `setBlocked` with `block` → revoke as `blocked`; account deletion → **delete** the principal's families (the envelope is the account's encrypted Firebase refresh token, so it goes with the account), inside `clearEmails`' transaction, which runs even when there is no player row. Plain functions `revokeFamiliesOf(tx, principal, reason)` / `deleteFamiliesOf(tx, principal)` in `src/admin-refresh/`, no DI, so `src/accounts` imports no module cycle. Lock order: role lock → principal lock → families → tokens; rotate takes family → token. No cycle. |
| R8 | **Cleanup worker** (MirrorWorker pattern: `setTimeout`, `unref`, first run delayed and jittered, `onModuleDestroy` stops and awaits the tick, skipped while draining): hourly, database clock, batches of 1,000 with `FOR UPDATE SKIP LOCKED` on the families, at most 20 batches and a statement timeout per run; deletes families past `absolute_expires_at`, families whose `current` token is idle-expired for > 7 days, and revoked families with `revoked_at` older than 7 days (tokens cascade). One log line per run with the count. |
| R9 | **Logs:** never the token, a hash, the envelope or the key; one line per internal call with route, outcome, reason and `familyId`. |

## Part 3: contract and docs

OpenAPI **0.36.0**: the Admin prefixes accept `firebaseSessionCookie`; the 24 h authority cap with its 401 (admin-only
routes) and 403 (mixed routes) answers; register; the three internal routes under a tag `internal` ("loopback and
`X-Internal-Key` only; 404 otherwise"). Regenerate `contracts/`. ARCHITECTURE.md:
- the cap and why it sits in `RolesService.authorize`;
- the refresh store, as an **explicit exception** to "don't build our own credential auth" (user 2026-11-30, refresh brief
  "Backend table"): Firebase still owns every credential, and the Backend never decrypts the envelope or mints a token;
- the risks: an envelope plus the Admin's key mints Firebase ID tokens valid on game routes; reuse detection; anyone with the
  internal key can revoke a family they can name;
- the rule that nginx must keep setting `X-Real-IP` / `X-Forwarded-For`.

README "Identity" bullet. `docs/TASKS.md` verification entry.

## Slices (implementers, explicit file ownership)

`src/common/request-context.ts` already has `sessionLifetimeSeconds` (added by the integrator before the slices start).

| Slice | Owner files |
|---|---|
| A. Cap and allowlist | `src/auth/firebase.ts`, `src/auth/authenticate.ts`, `src/auth/firebase-auth.guard.ts`, `src/auth/session-cookie.decorator.ts`, `src/auth/roles.ts`, `src/app.setup.ts`, the `@SessionCookieAllowed()` lines on the Admin controllers (`accounts.controller.ts`, `admin.controller.ts` audit only, `content.controller.ts`, `content-admin.controller.ts`, `editorial-admin.controller.ts`, `media.controller.ts`, `releases.controller.ts`, `store-admin.controller.ts`, `store-purchases-admin.controller.ts`), `scripts/roles-grant.mjs`; tests `test/session-cookie.e2e.test.ts`, `test/session-cap.e2e.test.ts` (new), role and verifier unit tests |
| B. Refresh store | `drizzle/0034_*.sql` + meta, `src/db/schema.ts`, `src/db/enums.ts`, `src/admin-refresh/*` (new: service, controllers, `internal-access.ts` exporting the middleware and `@InternalOnly()`, worker, `revokeFamiliesOf` / `deleteFamiliesOf`), `src/app.module.ts`, `src/platform/rate-limit.ts` (skip internal routes), `src/platform/client-version.ts` only if the skip needs it, `src/config/config.module.ts` (`ADMIN_REFRESH_INTERNAL_KEY_FILE`), `src/accounts/role-store.ts` (R7), `.env.example`; tests `test/admin-refresh*.test.ts`, `test/migration-0034.e2e.test.ts` |
| C. Contract and docs | `docs/openapi.yaml`, `contracts/`, `docs/ARCHITECTURE.md`, `README.md`, `docs/plans/dev-deploy-0.36.md` (new) |

A and B run in parallel; C last. The integrator mounts B's middleware in `app.setup.ts` (one line), adds the register
route to A's pin test, writes `docs/TASKS.md` and sends the nginx and server-env messages.

## Tests

Part 1: a ≤ 24 h cookie on each Admin prefix with an admin works; exactly 86,400 s capped-free, 86,401 s capped; a 5-day cookie
on an admin-only route → 401; on the media desk an admin who isn't a photographer → 403, one who is → 200 with own photos
only; `CallerRoles` never holds `admin` under a long cookie; a session cookie with no lifetime is capped; ID tokens unchanged;
xlsx import with a ≤ 24 h cookie works, with a 5-day cookie answers 401 before the body is read; `/v1/admin/me` refuses
cookies; pin test with the non-empty-roles meta check.
Part 2: register with a ≤ 24 h cookie only (ID token, > 24 h cookie refused); blocked and demo accounts refused; strict bodies
(non-canonical base64url, uppercase hex, bad UUID, envelope 0 or 4097 bytes, absolute > 14 days); duplicate family; the
20-family cap evicts the oldest; rotate happy path; parallel rotations in the window → one successor row, same answer; a repeat in
the window with a different hash → family revoked; a repeat after the window → revoked; a repeat after the successor was
rotated → revoked; revoked family refused inside the window; the family stays revoked and the audit row exists after the 401;
idle and absolute expiry; idle never past absolute; update-envelope only with the current token; revoke idempotent, unknown
family 204, never overwrites `reused`; role revoke and block revoke families; account deletion deletes them, with and without a
player row; internal access: forwarded header, empty header, non-loopback socket, missing or wrong key, setting unset → 404
and not counted; a full public `ip:127.0.0.1` bucket doesn't block rotate; the internal bucket 429; client-version gate set →
internal routes and register unaffected; cleanup (each rule, batch); logs carry no token, hash, envelope or key; migration 0034
(tables, CHECKs, audit CHECK accepts `refresh_reuse` and old rows still valid).

Verification commands, from PowerShell (vitest needs the uppercase `H:`): `npm run typecheck`, `npx vitest run`,
`npm run test:e2e` (Docker Postgres), `npm run contracts:write` + `test/contracts.test.ts`.

## Rollout

Runbook `docs/plans/dev-deploy-0.36.md`:
- `pg_dump` backup first;
- install `ADMIN_REFRESH_INTERNAL_KEY_FILE` (`head -c 32 /dev/urandom | base64`, `install -o root -g aviation -m 0640`) in
  the dev env before the restart;
- deploy pinned to a commit zip;
- migration count 35; `/v1/health/ready`;
- loopback checks on the server: with `X-Forwarded-For` → 404, without the key → 404, with the key → 204 on a random
  family's revoke;
- after the design-docs session's nginx change: public checks on `/api/v1/internal/…`, `/api/v1/Internal/…` and
  `/api//v1/internal/…` → 404.

0034 adds two tables and widens one CHECK (old rows stay valid; no `--stop-first`). Rollback: the Admin stops using refresh
first, then the previous backend zip; 0034 stays (the old build ignores it).

**Needs the user's sign-off:** the dev deploy and its backup, the key file on the server and in the Admin's env, and the nginx
change (design-docs session). Then report 0.36.0 to the website and Admin sessions, including the 401/403 split and the staff
photographer-role note. No prod deploy.
