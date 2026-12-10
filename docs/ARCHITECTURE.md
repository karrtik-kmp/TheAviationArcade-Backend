# Architecture baseline

Decided 2026-10-27. Rule: build well-defined basics that earn their place; nothing speculative.

## Platform

A standalone **Node** server, deployed separately from the website (which stays on Cloudflare):
**NestJS** (default Express platform), **PostgreSQL** via **Drizzle ORM** + `pg` (same ORM family as the
website), **zod 4** validation, **jose** for Firebase ID tokens. Local Postgres runs in **Docker Compose**.
Hosting target is not chosen yet.

Replaced on 2026-10-27: the first slice was a Cloudflare Worker (Hono + D1). Behaviour, API, rules and
tests were ported unchanged; D1's optimistic batch/retry became Postgres transactions with row locks.

## What we take from the company nodeDemo, and how

`mayurkmphasis/nodeDemo` (Express + Mongoose) was reviewed as a **checklist of concerns**, not as code:
its implementations have critical security defects (unauthenticated token minting and password reset,
unverified social login and subscription grants, committed and publicly served keys).

| Concern | nodeDemo | Our version | When |
|---|---|---|---|
| One error type + stable codes | `appError`, `messages.js` prose catalog | `ApiError(status, code, message)`; typed `ErrorCode` union Unity switches on; real HTTP statuses; `{error:{code,message,requestId}}` via one global exception filter | Node re-platform |
| Validation at the edge | joi (validated result discarded) | zod 4 strict schemas through a `ZodValidationPipe`; no class-validator | Node re-platform |
| Route modules | Express sub-routers | NestJS feature modules (controller + service per aggregate) | Node re-platform |
| Request logging | winston to public files, full bodies | One JSON line per request (id, route, status, ms) to stdout; `X-Request-Id`; never bodies/tokens | Node re-platform |
| Client version gate | string compare against DB | `X-Client-Version` integer vs `MIN_CLIENT_BUILD` config → 426 `client_update_required` | Unity integration slice |
| Rate limiting | express-rate-limit (disabled) | `@nestjs/throttler`, keyed by principal (IP for public routes); counters in Postgres (`rate_limit_hits`, shared by every instance, own small pool, fail-open to per-instance counting; `RATE_LIMIT_STORE=memory` for one process); 429 `rate_limited` | Rate-limit slice |
| API contract | Postman → generated Swagger served in prod | `docs/openapi.yaml` (or generated from zod via `z.toJSONSchema`) + parity test; Swagger UI served at `/docs/` locally and on dev (`API_DOCS`; needs a `_dev` database and loopback `HOST` in production; open on dev by user ruling 2026-11-17); never on the production database | Unity integration slice |
| Reference data | seeder on every boot (incl. an admin password) | Drizzle migrations; never credentials | As needed |
| Soft delete | `deletedAt`, keeps PII | Real deletion/anonymisation (store requirement) + Apple token revocation | Account-deletion slice |
| IAP flow shape | submit → verify → server notifications | Re-fetch from App Store Server API / Play Developer API; verified notifications; idempotent tables; see Purchases | Purchases slice |

## What we deliberately do not build

A repository class per table (services own their SQL; add a cross-aggregate service only when one use
case spans two) · a response envelope repeating the status, or non-HTTP codes (433/327) · our own JWT/
password/OTP auth (Firebase owns credentials; the one exception is the Admin's refresh-token store, see "Admin session cookies and the refresh store") · HMAC request signing (the secret ships in the app; use
Firebase App Check later if genuine-app proof is needed) · runtime secret fetch from Infisical (secrets come
from the host's environment/secret manager) · player uploads/multer (the uploads we do accept are role-gated and route-scoped, raw body only: a staff xlsx on `/v1/admin/content/:module/imports`, `/v1/admin/content/documents/field-awards/imports` and `/v1/admin/marketplace/imports`, and a JPEG/PNG on `/v1/admin/media`, 5 MB each; players never upload) · image resizing or transcoding, a public image URL or a URL stored in a row (links are signed per request; the anonymous guest read still returns signed 24 h links, which are not public URLs) · socket.io · Twilio/OTP
(Firebase handles email flows; nodemailer is used only for the contact form, see "Contact form") · an Admin inbox for contact messages (they go to the mailbox and stay in Postgres for 12 months) · Stripe/PayPal (the product sells nothing on the web; digital goods go
through the stores) · mongodump-style restore scripts (use the managed Postgres provider's backups / PITR)
· `google-play-billing-validator` (stale; use the Play Developer API v3 directly).

## Contact form

Plan [contact-form](plans/contact-form.md) (API 0.44.0, migration 0039). Public `POST /v1/public/contact` (no-store) takes name, email, subject, category and message.
- **Store first.** The row goes into `contact_messages` before any send, so an SMTP outage or a crash never loses a message.
- **Leased send.** With SMTP set, the row is inserted already leased and sent inline (8 s cap): 201 `sent`. A failure, a timeout or unset SMTP answers 202 `queued`; the caller never sees an SMTP error.
- **Worker.** Same process, `setTimeout` plus `unref`, `SKIP LOCKED` claims, one row per loop. It retries `failed` and due `pending` rows (backoff 1, 5, 30, 120, 360 min; 6 attempts), and hourly deletes rows older than 12 months.
- **SMTP.** Settings `SMTP_*` (see README); the password is read from a key-folder file. Until all required settings are set, rows stay `pending`.
- **Bodies are never logged.** The log line carries the id, category, status and attempt only.

## Layout

```
src/main.ts               bootstrap: request id + log middleware, global filter, shutdown hooks
src/config/               env parsed once with zod; fail fast
src/db/                   drizzle schema + pg Pool provider; migrations in drizzle/
src/common/               ApiError + ErrorCode, exception filter, ZodValidationPipe, request-id middleware
src/auth/                 firebase.ts (framework-free verifier), FirebaseAuthGuard, @Principal(), roles.ts (RolesGuard, @Roles(), RolesService, @CallerRoles())
src/accounts/             role store (ADR-0002), role routes, firebase-accounts.ts (Identity Toolkit by uid: the admin grant marks the email verified; service account or Auth Emulator, plain fetch)
src/rules/                pure, Unity-mirrored logic: scoring, ranks (isPleasureCruise), first-class, banking (bankRound), trips, Clipper Cards, Field Awards (+ products.ts catalog later)
src/platform/             client-version gate, rate limit, shutdown/drain, server timeouts
src/players/, src/rounds/, src/trips/ feature modules: controller (HTTP) + service (transactions, domain outcomes); src/trips/trip-store.ts holds the segment helpers RoundsService shares, src/trips/trip-completion.ts completes a full segment (Cards, counters, awards)
src/storage/              BlobStore (Bunny / memory / none), key validation
src/content/              staff xlsx import/export: module mappings, pure import planner, service, controller
src/admin/                GET /v1/admin/me (admin check for the website; lists the caller's active roles)
src/admin-refresh/        the Admin's refresh-token families: register route, loopback-only internal routes (internal-access.ts), cleanup worker
src/ugs/                  UGS progress mirror: link route, token check, outbox helper, worker, admin client
```

Concurrency rule: every balance change runs in `DatabaseService.withTransaction` (explicit client,
destroyed on an unexpected failure; a deliberate rollback such as a refused spend keeps it), first locks the player row (`SELECT … FOR UPDATE`), and bumps `players.version`.
Round, hint and shop writes (and the Active Rank change) all go through `PlayerBalance.update` in `src/balance/`,
which owns the lock, the ledger postings, the relative balance update, the version bump and the mirror enqueue (its
invariants are written on the class); callers keep their own SQL for their own tables inside the same transaction.
`bankRound` (`src/rules/banking.ts`) is the pure composition RoundsService calls inside that transaction: award (scoreRound + First Class Pass +
Pleasure Cruise), paid-or-claimed hint, new Perfect Streak and promotion in one result. No DB types. The Perfect Streak is
per Flight Segment (D-3, built in T2): `bankRound` is unchanged, the caller passes `players.perfect_streak` as
`state.perfectStreak`, and that stored value means "the open segment's streak" because every open, abandon and expiry resets
it (only when it is not already 0, so a no-op never bumps the version).

Flight Segments (Unity Trips, `trips`): one open per player (unique partial index), snapshotting module, Active Rank and
Pleasure Cruise at open. Lock order is player (`PlayerBalance.update`) → trip → Round → `player_counters`. Expiry is lazy: a
segment 30 minutes past its last activity with fewer than ten banked Rounds is expired for every route that touches it and is
closed (at its expiry) by the next write that sees it; there is no sweeper. `trips`, `player_counters` and the day log are written
only inside `PlayerBalance.update`'s transaction, by the files listed in `TRIP_WRITERS` in `test/balance-guard.test.ts` (a
structural guard). A Round result also writes the day log (`player_counters`) and may post a `day_streak_grant` hint, in the same
transaction as the Miles posting.

Completing a segment (T3, `POST /v1/trips/{id}/complete`, or implicitly when `POST /v1/trips` finds a full open one) runs
in one `PlayerBalance.update` transaction, in the lock order player → trip → Round → `player_counters` / Cards / awards:
the ten banked Rounds are folded in flight order through the pure `applyCompletedTrip` (counters, Go Around, Red-Eye), each
finished Round with a Card key upserts `player_clipper_cards`, all 28 awards are evaluated against `catalogInForce(tx)` (the highest valid
`field-awards` and `aircraft-tags` versions in `content_documents`, slice T4) and the new ones are inserted into `player_field_awards`, the segment row gets its
result columns, and the Trip hint is the only Trip-completion hint posting (`trip_grant`, UNIQUE (player, kind, ref = tripId)); the member daily hint (`member_day_grant`, T31) is posted by `POST /v1/me/daily-hint` and on Trip open; the rewarded ad (`ad_reward`, T32, off by default) is posted only by the LevelPlay callback `GET /v1/ads/levelplay/reward`. The step is
`republish` + `mirrorNow`; `players.version` bumps only when a hint is granted or the streak was not already 0 (U2). The answer
is read back from the tables (Cards by `first_trip_id`, awards by `trip_id`, the hint from the ledger), so the first answer and
every replay are the same lists. `player_clipper_cards` and `player_field_awards` are written only by
`src/trips/trip-completion.ts` (`AWARD_WRITERS` in the balance guard). `player_counters` is a cache: `test/trips.e2e.test.ts`
rebuilds it from stored segments and Rounds (`deriveDayLog`, `deriveTripCounters`) and compares.
Status Points now have a non-Round source: a perfect Trip's bonus is stored in `trips.bonus_status_points` (with `trips.bonus_miles` and a `trip_bonus` Miles row, T30, migration 0043), so reconciliation is `SUM(rounds.sp_awarded) + SUM(trips.bonus_status_points)`; the Trip's `miles` / `statusPoints` stay Rounds-only.

`PlayerBalance` is a deep module with one Postgres adapter, not a seam. Player creation (`open`: INSERT ... ON CONFLICT
DO NOTHING, the one write that cannot lock first), deletion (`erase`) and the UGS link records (`linkUgs`) live in it too.
`enqueueMirror` and the `ugs_mirror_deletions` writes sit in `src/balance/mirror-outbox.ts`, private to the module:
`test/balance-guard.test.ts` fails if any file outside `src/balance/` locks `players` FOR UPDATE, calls those helpers,
or inserts into the mirror queue tables or the ledgers (the checker is multiline-aware and unit-tested on seeded violations).
No write overwrites another. The database also enforces one open Round per player (unique partial index).

Auth is global (`APP_GUARD`); a route is public only with `@Public()` (health, the guest media read `GET /v1/public/media` and the Plane of the Day read `GET /v1/public/plane-of-the-day`, and the LevelPlay reward callback `GET /v1/ads/levelplay/reward`, authenticated by its MD5 signature, not a token). Production config refuses
emulator tokens and demo projects, and never reads `.env`.

## File storage: Bunny (decided 2026-10-27, user)

Any file or blob the backend stores (content-release packages and images, exports) goes to **Bunny
Storage** through its S3-compatible API, the same provider as the website (`../website/docs/BUNNY_STORAGE_SETUP.md`).
Not R2, S3 or local disk, and never as blobs in Postgres; Postgres keeps only keys/metadata.

- **Zones per environment (user, 2026-11-23; replaces the 2026-10-28 shared website zone).** Local development and
  the hosted dev backend share the storage zone `airplanegames-dev` (Frankfurt `de`, endpoint
  `https://de-s3.storage.bunnycdn.com`) and its pull zone `airplanegames-dev.b-cdn.net`. Production uses a separate
  storage zone of its own, with its own password, pull zone and token key (name not yet recorded here). Every zone
  needs S3 compatibility, which can only be enabled when the zone is created. The backend writes under the key prefix
  `backend/` (`BUNNY_STORAGE_PREFIX`) in each zone. The first files stored are staff xlsx imports at
  `backend/imports/<module>/<sha256>.xlsx`. A zone is probed only with the user's sign-off (`npm run bunny:check`).
- Private by default: the Storage Zone itself is never public and files there can only be read with the zone
  password. Game images are delivered through one token-authenticated pull zone with short-lived signed links (below).
- The read-write Storage Zone Password (S3 secret) comes from the host environment, never the repo or
  logs; not the Bunny account API key. No zone creation or other Bunny account change without user sign-off.
- Verify with a probe like the website's `npm run bunny:check` (upload one random object, compare bytes, delete).

### Game images (media pipeline; [ADR-0001](adr/ADR-0001-image-storage-and-delivery.md), plan [media-pipeline](plans/media-pipeline.md))

Built and in API 0.16.0, tested against the in-memory blob store and a stubbed signer. Nothing here has run against the
real Bunny zone: the pull zone, token key and Edge Rules are created only with the user's sign-off (plan T10).

- **Storage.** Image bytes are content-addressed in the environment's zone at `backend/content/photos/<sha256>.<jpg|png>` (the
  extension follows the sniffed type; JPEG and PNG only, 5 MB). The same bytes always land on the same key.
- **Upload path.** Backend only: staff post the raw image to `/v1/admin/media` (and `.../versions`), authorised by role
  (`photographer` for own items, `admin` for all). A pure sniffer checks magic bytes and reads the dimensions; the
  blob is put first, then the rows are written. The website and Unity never write to Bunny.
- **Tables.** `media_items` is the image (owner, state `unverified` | `published` | `withdrawn`, a draft version
  pointer, a published version pointer, an optimistic `revision`); `media_versions` holds one row per upload: path,
  hash, size, type, dimensions and the **licence fields of that version** (credit, licence name and URL, credit-required
  flag). A version is draft until published. A version that was ever live is never changed: new bytes or a new licence
  make a new version, and an old live version stays as it was for any release that froze it. No row stores a URL.
- **Delivery.** One Bunny pull zone per storage zone with zone-wide advanced token authentication. The backend signs
  one HS256 link per file (`src/platform/cdn-signer.ts`): valid 24 h, **one signature per file, no IP binding**. The
  token key (`BUNNY_CDN_TOKEN_KEY`) lives only in the backend environment and is never logged, stored or returned; the
  host is `BUNNY_CDN_HOST` with no default. Both are set or neither, both are required in production, and while they are
  set `BUNNY_STORAGE_PREFIX` must be `backend/` (the signer only signs paths under `/backend/content/photos/`).
  Without them (outside production) a preview carries `url: null` with reason `cdn_not_configured`.
- **Edge Rules (planned, plan T10, not created yet).** Block every request outside `/backend/content/photos/` (token auth
  covers the whole pull zone, so this keeps the website's private photos and the other `backend/` objects unreachable),
  edge cache 1 year (the path is a content hash), browser cache 24 h (matches the link lifetime).
- **Who gets links.** Staff: `GET /v1/admin/media/{mediaId}` returns a signed preview of the item's draft version in any
  state (photographers only for their own items; the list route carries no links). `GET /v1/media?ids=` (any signed-in
  caller, the website's server included, at most 50 ids) returns `ImageRef`s for **published** items only and signs the
  published version with its frozen licence; unknown, unpublished and withdrawn ids are simply absent. Guests:
  `GET /v1/public/media?ids=` is the anonymous twin (user ruling 2026-11-04, ADR-0001 §8 amendment): published only, the
  same signed 24 h links, no owner or principal, no website secret, an Authorization header ignored, rate limited per IP
  on the public tier. The website calls it from its server, so all guests share one budget (see the hosting notes).
- **Hosting notes for the guest media read.** Size `RATE_LIMIT_PUBLIC_PER_MIN` for the website's egress (one IP, every
  guest), and set `TRUST_PROXY` to the host's proxy hop count so the limiter keys on the real client address. The website
  must batch up to 50 ids per call, cache each `ImageRef`, refresh ahead of `expiresAt`, and keep serving cache on 429.
- **Rights statement and description (migration 0019, API 0.19.0; plan [media-rights-and-public](plans/media-rights-and-public.md)).**
  Every file version carries the photographer's rights statement: `rights_statement` (`v1_own`, `v1_authorised`, or
  `d1_private_review` for a photo imported from the old website review queue, never accepted on the wire), `rights_stated_by`
  and `rights_stated_at` (database clock), all set or all null (null only for rows from before 0019). The two uploads require
  the header `X-Rights-Statement: v1_own | v1_authorised`; sending it is the uploader's consent to the wording the website
  shows. The backend stores the code, not the wording. A published version must carry a `v1_*` statement: the publishable CHECK
  says so (added `NOT VALID` by hand in 0019 so published rows from before it survive; they cannot be updated again, and the
  publish step refuses a draft without a statement with 422 `content_invalid` before touching any version row). A licence or
  description edit that makes a new version copies the statement; a new file version copies the description and takes its own
  statement. `PUT /v1/admin/media/{mediaId}/rights` states rights for a draft that has none and was never published
  (409 `rights_already_stated` otherwise).
- **Owner-only uploads (user 2026-11-04, [ADR-0002](adr/ADR-0002-role-based-access.md) follow-up).** Only the item's owner
  uploads a new file version or states rights: a non-owner admin gets 403 `forbidden`, a non-owner photographer 404. Admins
  still edit licences and descriptions, publish and withdraw. This narrows "admin includes every photographer permission".
- **Description (staff only).** `media_versions.description`, 1-2000 code points, newlines allowed, edited with
  `PATCH` (`description`, string or null). It is never part of an `ImageRef`, `GET /v1/media` or the guest route. `rights`
  appears in the staff views only, and `rights.statedBy` for admin callers only.
- **Photo submission v2 (migration 0028, API 0.29.0; plan [photo-submission-v2](plans/photo-submission-v2.md)).** The
  client's agreement of 2026-12-01 adds the statement `v2_agreement_2026-12-01` (same three columns on the version as v1:
  `rights_statement`, `rights_stated_by`, `rights_stated_at`). Sending it is the photographer's acceptance of three confirmations
  (18+, copyright or legal authority, agreement incl. worldwide commercial and promotional use without payment); the code names
  the agreement version, a later agreement is a new code, and there is no separate boolean or `agreementVersion` field. A v2
  upload also needs the header `X-Submission`: base64url (no padding, canonical) of UTF-8 JSON `{ fullName, title, credit,
  instagramHandle?, instagramDisplayConsent? }`. A header, because the body is the raw image (multipart stays unbuilt) and a
  query string would reach access logs. Decoding is strict and runs before the idempotency lookup; errors never echo a value. The
  licence is filled in by the server (agreement name, no URL, `creditRequired`, credit from the submission) and cannot be edited
  on a v2 draft. `title` is photo content, one per file version like `description`.
  **`media_submissions` is the one mutable, erasable store of private submitter data**: one row per item (`full_name`,
  `instagram_handle`, `instagram_display_consent`, `updated_at/by`), edited in place, because a published version row is frozen
  for ever (0027 trigger) and a person's name must stay erasable (agreement section 8). Editing it makes no version and needs no
  publish. The legal record of who accepted what and when stays on the version rows, which are kept. Credit stays per version.
  `PUT .../rights` with v2 always makes a new draft version (never rewrites a published one); the live version switches when an
  admin publishes it. Idempotent replay compares a digest of the normalised submission (`media_upload_keys.submission_sha256`).
  **Privacy.** Name and Instagram fields appear only in `MediaItem.submission` for the owner and admins, never in an `ImageRef`,
  `GET /v1/media` or `GET /v1/public/media` (no title either). No email is stored. `admin_audit` never holds a name or handle
  (only changed flags and the consent from/to), and the access log never holds the header or the decoded name. The owner sets
  these fields; a non-owner admin may only remove them (privacy request); publishing a v2 draft whose item has no `fullName` is
  refused. Nothing in the game's or the public read paths changes.
- **Review feedback (migration 0029, API 0.30.0; plan [media-review-feedback](plans/media-review-feedback.md)).** An admin can send
  a photo back or turn it down with a reason: `POST /v1/admin/media/{mediaId}/review`. **A review is a sub-record of the item, not a
  `MediaState`**: five nullable columns on `media_items` (`review_decision` `changes_requested` | `declined`, `review_reason` 1-500
  code points, `review_version` the draft version decided on, `review_decided_by`, `review_decided_at`), all set or all null, so
  the game, the guest route, releases and every `state` check are untouched and a decision can apply to the pending draft of a
  published item (the live version is never touched). Reviewable: `unverified`, or `published` with a pending draft; `declined` only
  on `unverified`. It is written in the same `bump` UPDATE as the revision. **Clearing:** publish clears either decision; a committed
  owner write (new file version, a PATCH that changes anything, `PUT .../rights`) clears `changes_requested` in its own `bump`
  UPDATE, decided by `principal === owner` whatever the role; a no-op PATCH, an idempotent replay and a non-owner admin's write
  clear nothing. **Declined block:** the non-admin owner gets 409 `media_declined` on a new version, a rights move or a PATCH, except
  a PATCH that only removes private fields (an admin who owns the item is never blocked). **Visibility:** `MediaItem.review` for the
  owner (reason shown word for word, no `decidedBy`) and admins; never in `ImageRef`, `GET /v1/media` or `GET /v1/public/media`.
  **Audit:** `media_review` holds `reasonLength` only; the reason text is free text about a person's photo and never enters the
  append-only audit (`reviewCleared` on the clearing writes names only the decision). Only the current reason is kept. **Account
  deletion:** `media_items.review_reason` (and `review_decided_by`) is personal-adjacent free text; the account-deletion slice must
  clear the review columns of the user's items together with `media_submissions`.
- **D1 photo import (operator command, no route).** `npm run media:import -- --bundle <dir> [--yes]` turns the old website review
  queue into `unverified` items owned by their photographers, with rights `d1_private_review` and no licence; dry run by default,
  `--yes` only with `BLOB_STORE=bunny`; idempotent through `media_imports` ([plan](plans/media-import.md)).
- **Not built yet.** `ImageRef` on dealt Trips and Rounds (T9 / R4) and releases that freeze media versions (R2), both
  Wave B; Plane of the Day.

## Admin content store (Phase 5.0, decided 2026-10-28, user)

- **Authority.** Backend Postgres is the source of truth for admin-curated content (`content_items`, one row per
  module + id; payload in `data` jsonb, validated by the module mapping before every write). The website admin
  and Unity consume it in follow-ups; there is no player-facing content route. Releases are recorded but not
  delivered (see the Military releases bullet below), so nothing reaches players.
- **Military preparation** (W3 commit 1, API 0.24.0, migration 0023). `PUT /v1/admin/content/aircraft-identifier-military/items/:id/preparation`
  records the website desk's package stage (`missing_photo` → `rights_checked` → `content_prepared` → `previewed` →
  `approved`, forward one step, back to any) and evidence on the item itself (`prep_stage`, `prep_evidence`, `prep_version`);
  the question stays the client sheet's (no staff answers or hints). From `rights_checked` the linked photo must be a
  published, non-demo backend photo, on this route and on `PUT .../media`. Any later import, edit, relink, retire or restore
  makes the package `stale`; an approved package that went stale must step back to Previewed.
- **Military releases: recorded, not delivered** (W3 commit 2, API 0.25.0, migration 0024). `GET`/`POST /v1/admin/content/aircraft-identifier-military/releases`,
  `POST .../releases/{version}/activate` and `POST .../releases/restore` let staff freeze a chosen set of approved Military items (item
  versions, rank, Card key, photo version, hash and credit, the question as dealt) as an immutable release, make one the current
  release and step back (a history stack). Three tables (`content_releases`, `content_release_items` insert-only;
  `content_release_activations` append-only; triggers refuse UPDATE and DELETE), written only by `src/content/releases/release-store.ts`
  under a release try-lock and the module lock (busy: 409 `release_in_progress` / `import_in_progress`). **Nothing reads them for
  players:** no snapshot or package file, no manifest entry, no dealing, no player route; a Military release reaches no player. Turning
  delivery on is 5.Q R3 and needs the user's sign-off: R3 must not honour activations recorded before then (it needs a fresh activation),
  and adds its snapshot data in an insert-only side table, not on the release row ([design 3](design/releases-and-dealing.md)).
- **Roles** ([ADR-0002](adr/ADR-0002-role-based-access.md), supersedes the `STAFF_EMAILS` allowlist). Admin routes carry
  `@Roles("admin")`; `RolesGuard` (`src/auth/roles.ts`) runs after the auth and rate-limit guards (401 first, then 403
  `forbidden`) and reads the caller's ACTIVE roles from `account_roles` by the verified principal in one primary-key
  lookup per request, no cache, so a revoke applies to the next call. `admin` satisfies `photographer`; both need
  `email_verified === true` and an email claim in the token. The roles are on the request (`@CallerRoles()`) for
  ownership checks. `photographer` is self-issued by the server to a verified token at `POST /v1/me/roles/photographer`
  (ruling 2026-11-26: no approval; only a block stops it; at most 20 photos waiting for review per non-admin account, 429
  `submission_limit`); `admin` is never self-issued. Any other client-chosen role, header, query or email never grants
  anything; no environment list exists. An
  admin needs no player row. No email is stored anywhere: rows carry the principal only. The table's CHECKs tie the fields to the
  state: pending exactly while `decided_at` and `decided_by` are both NULL, only a photographer row can be pending (none new since 0031), and
  `revision >= 1` is the optimistic fence for decisions (R-b bumps it on every transition). The configured shared demo account
  (`DEMO_ACCOUNT_UID`) can never hold `photographer` or `admin`: the guard ignores such rows and the role store, `roles:grant`
  and `media:import` refuse it (incident 2026-11-04).
- **Import (`POST /v1/admin/content/:module/imports`).** Raw xlsx, 5 MB. Unzip-bomb guard before parsing
  (`fflate` streaming count of real output: 25 MB / 100 entries; the xlsx libraries have none), plus 5,000 rows
  and 50 columns checked on the cell references in every worksheet's XML before `read-excel-file` runs (it
  allocates a dense grid up to the furthest cell, so one cell at `XFD1048576` in a 3 KB file would exhaust memory).
  The upload middleware verifies the token and reads the caller's roles (same `RolesService`) before reading the body, and count the request against the per-principal rate limit first (`countAuthenticatedRequest`; `RateLimitGuard` then skips that request, so it counts once), so refused callers cannot flood role queries. The pure planner (`planImport`) treats two kinds of file differently (user, 2026-10-28):
  - *Client sheet* (no `Id` column) is authoritative. Rows match stored items by natural key (Military: the
    trimmed `file`, exact). Unmatched rows get the next free id (`mil-a<max suffix + 1>`, sheet order; into an empty
    module that is row order; Military instead uses Unity's row number `mil-a<P>`, P = the sheet row counted from the first non-blank row under the header, so blank, placeholder and left-out rows use up a number). A matched row with different rank/data is an update (version + 1,
    source `client_sheet`, `updated_by`) and the dry run returns a field-level diff `{ field, from, to }`. Stored
    approved items the file omits are retired (status `retired`, version + 1); a retired item listed again returns
    to `approved` (version + 1). A blank or repeated natural key is a row error, into an empty module too (user, 2026-10-28; exception, user 2026-12-02: a Military client-sheet row with answers but no `file` is left out with a warning), so later
    sheets can always match by it; we never guess. Re-importing the original sheet is all `unchanged`.
  - *Admin export* (has `Id`) keeps the Version check: no `Version` → create / unchanged / conflict; with
    `Version` → update / unchanged / conflict (source `admin`). It never retires, and its `Status` column is
    ignored on import. The resulting module (retired items included) must keep natural keys non-blank and
    unique, and new ids may not exceed the highest existing number plus the file's row count.
  - Gaps (empty `Photographer`/`file`) import as `approved` with warnings. Duplicate ids and unknown levels are errors.
  - *Confirm before overwrite.* The dry run returns `planHash` (sha256 of the canonical plan: actions, ids, content,
    diffs, retirements, against the stored versions). A client-sheet apply that would update or retire anything
    needs `?confirm=<planHash>`: missing → 422 `import_invalid` ("dry run first"); mismatch with the re-plan made
    under the lock (data changed since the dry run) → 409 `plan_changed`, nothing written. Creates-only applies and
    admin-export applies need none.
  - Any error or conflict → 422 `import_invalid` + report; nothing written. Apply: replay check first — identical
    bytes replay only while their receipt is the module's latest import (a dry run reports `replay: true`), so a
    retry is safe but re-applying an older file is planned normally; then store the original (content-addressed,
    so an orphan after a failed commit is harmless; **originals are kept forever**), then one transaction under
    `pg_try_advisory_xact_lock` per module (busy → 409 `import_in_progress`, never a pooled connection parked on the
    lock) that repeats the replay check, re-plans against the locked rows, checks the confirm hash against that
    re-plan, and writes receipt, items, retirements and an append-only `admin_audit` row (with the updated and
    retired ids). Re-applying older bytes refreshes their existing receipt (UNIQUE module + sha256): `created_at`/`imported_by` stay
    the FIRST import of those bytes and `last_applied_at`/`last_applied_by` (migration 0027) are the latest apply, with the counts
    of that run (`ImportSummary.createdAt` reports `last_applied_at`). Storage down or
    refusing → 503 `storage_unavailable` (Retry-After only when transient).
  - Military is the only importer for now; other modules need their own mapping.
- **Export.** `.xlsx` with `Id, Version, Level, Correct Answer, Wrong Answer 1-3, file, Photographer, Status`, retired
  rows included (`Status` is informational and ignored on import); editing it and re-importing is one edit path; staff
  also edit, retire and restore in place (`PATCH .../items/:id`, `.../retire`, `.../restore`, `PUT .../items/:id/media`; TASKS 5.M).
- **Callers.** The website reaches this API server-to-server through its Worker; browsers never call it, so there is
  no CORS configuration (none is added).
- **Not built (follow-ups).** Releases and versioned packages, player content delivery, server answer checks,
  importers for the other seven modules, Field
  Awards (the backend owns the catalog, thresholds and progress since C12, 2026-10-28; built after the Trips contract),
  website integration.

## Code Search dealt from items (M-CS, API 0.31.0, migration 0030, built 2026-11-25, dev only)

- **What.** `code-search` items are boards (one item = one board of the client's master pack, imported by `npm run demo:seed-code-search`
  or the Admin import). The filler letters come from Unity's importer, seeded by board id, and are stored as-is, never regenerated.
  Payload rules are a port of Unity's `WordGridPuzzleValidator`; rank fit (grid side, targets, city clues, directions) is the port of
  `CodeSearchLadder`, checked on import, on every staff edit (`validateItem`) and again when the pool is built.
- **Dealing.** Only where config `DEAL_FROM_ITEMS=code-search` (off by default; the hosted dev backend sets it, production does not): a
  Code Search Trip open draws ten approved boards at the Trip's rank by `grid-draw.v1` (`contracts/grid.v1.json`; seed = Trip id, the
  shared dealer RNG) inside the open transaction, stores them in `trip_decks` (insert-only, about 14 KB per Trip, kept with the Trip) and
  returns all ten in `codeSearchBoards` (ruling R-6, an exception to R-1). Fewer than ten boards at the rank: client mode. This deals
  from items, not from a release: releases deliver nothing yet, and R4 must accept or migrate these Trips. Rounds stay client facts.

## Server-dealt Trips (Wave B, API 0.46.0, migration 0041)

- **Switch.** Behind `DEAL_FROM_RELEASES=aircraft-identifier-military` (dev only; README), `POST /v1/trips` deals the whole Military deck from the active release at open (user ruling WB-5, "Whole deck at open"): all ten Flights and their answers. The R-1 one-Flight reveal is withdrawn for Military. The deck is stored in `trip_decks` as format `choice.v1` (migration 0041 only widens the format CHECK).
- **Source.** Release rows (`content_release_items`), never Bunny. `contentVersion` is `r<version>-` plus 12 hex characters of a sha256, computed and memoised per module and version. The manifest and `openTrip` both read the release through `readActiveRelease`. A Military open must echo it, else 409 `content_version_mismatch`.
- **Eligibility.** Only the newest activation counts, and only if its `created_at` is at or after `RELEASE_DELIVERY_SINCE`. A release with a `nearest-ranks` deal rule is not delivered (client mode).
- **Photos.** `ImageRef` for the release's frozen media version, never the published one. Links last 24 h. A replay of the same Idempotency-Key returns the stored deck with freshly minted links. Blobs of released versions are never purged.
- **Rounds.** A dealt Round takes `aircraftKey` from the deck's `itemId` (a different one is 400) and its Card key from the deck's `cardKey` (null means no Card). It writes nothing to `content_items`.

## Site documents: the FAQ (API 0.33.0, migration 0032, 2026-11-26)

Plan `docs/plans/faq-cms.md`; client request (Josh, 2026-11-26): an FAQ he can adjust himself (SRS WB-FAQ-01, -02, -04, -05).

- **Site documents vs game documents.** `content_documents` and `content_drafts` now hold two kinds. Game documents
  (`CONTENT_DOCUMENT_NAMES`: `field-awards`, `clipper-cards`, `aircraft-tags`) feed the manifest, `catalogVersion`, the Logbook ETag
  and `GET /v1/content/documents/:name/:version`. Site documents (`SITE_DOCUMENT_NAMES`: `faq`) share the tables, the draft lock, the
  publish transaction and the audit row, but reach no player: they are not in the manifest and a FAQ publish changes none of those
  bytes. `STORED_DOCUMENT_NAMES` (both) is what the name CHECKs and the staff routes accept; the game-facing code keeps the game list,
  so `faq` is 404 on the game route. The staff list `GET /v1/admin/content/documents` stays game-only.
- **Body and editing.** `faq.v1`: categories of `{ id, title, entries: [{ id, question, answer }] }`, plain text, strict zod on every
  read and write, entry ids unique across the document, 30 categories and 300 entries at most. Before the first publish the base is the
  empty body (version 0). Unlike the game documents, whose draft is a small overlay, the FAQ draft stores the whole working body
  (`edits = { faq, history }`), because it is free structure. Staff edit with `PATCH .../faq/draft` carrying 1 to 25 operations
  (`upsertCategory`, `removeCategory`, `moveCategory`, `upsertEntry`, `removeEntry`, `moveEntry`) applied in order, all or nothing under
  the same draft lock and `draftVersion` fence; a category can be removed only when empty so one click cannot delete answers in bulk.
  Publish needs at least one entry. Admin-only for now; nothing is seeded, staff transcribe client text only.
- **Text rule.** Title, question and answer: CRLF and CR become LF, trim, non-empty, no U+0000, no lone surrogate, no control character
  except newline, and a newline only in answers. No HTML, no Markdown.
- **Public read.** `GET /v1/public/faq` (`@Public() @SkipClientVersion()`, the per-IP public tier) returns the version in force with
  `ETag` (sha256 of the stored canonical bytes), `Cache-Control: no-cache` and 304 on `If-None-Match`; 404 `not_found` before the first
  publish. An Authorization header is ignored.
- **Dev to live copy (plan F10, user ruling 2026-11-26).** Josh (full `admin`) edits and publishes on dev; staff then
  `GET .../faq/export` there (the published FAQ as a file `{ kind: "faq-export", format, sourceHost, sourceVersion, publishedAt,
  sha256, categories }`, `Content-Disposition: attachment`), `POST .../faq/import` it on live into the DRAFT, review the draft, and
  publish with the normal route. `sha256` is over the canonical bytes of `{ format, categories }` (no `version`, which differs per
  host), so identical content has the same digest on both hosts; the importer recomputes it and refuses a mismatch (tamper check, 422
  `content_invalid`), as it does a wrong `kind` or `format` or a body that fails the FAQ rules. The import replaces the whole draft
  under the same lock and `draftVersion` fence (stale: 409), adds an `import` history entry and one `content_import` audit row; it
  never touches the live version. `sourceHost` is informational and never trusted. The import route alone has a 3 MB JSON body limit
  (300 entries of 2200 code points at 4 bytes fit); every other route keeps 16 KB.
- **Public rate limit (user ruling 2026-11-26; no code change).** Keep the per-IP public tier and no website secret (ruling
  2026-11-04). After the hosting move the website's server calls from one host, so every guest shares one IP budget; the website's FAQ
  reader caches 60 s with one request in flight and serves stale on error, so the FAQ costs about one request a minute. Keep
  `RATE_LIMIT_PUBLIC_PER_MIN` at 60 and size it at hosting together with the guest media read; `TRUST_PROXY` must equal the proxy hop count.

## Site documents: Aviation Community (T26, API 0.45.0, migration 0040, 2026-12-08)

Plan `docs/plans/aviation-community.md`; a second site-only document beside the FAQ, copied from it. It ships empty: the content waits on Josh (Q17).

- **Name and format.** `aviation-community` (format `aviation-community.v1`) is in `SITE_DOCUMENT_NAMES` only: outside the manifest, `catalogVersion` and the Logbook ETag. The game route for it is 404.
- **Body.** A flat, ordered list of `{ id, category, name, description, links, featured }`, at most 200 entries. `category` is one of the client's seven (CQ-3, SRS 5.7); `links` are 0 to 5 `{ label, url }` with https URLs only; `featured` is a required boolean with no cap. Text follows the FAQ rule.
- **Editing.** Admin only. `PATCH .../aviation-community/draft` takes 1 to 25 operations (`upsertEntry`, `removeEntry`, `moveEntry`), all or nothing under the draft lock and `draftVersion` fence. Publish needs at least one entry.
- **Dev to live copy.** `GET .../aviation-community/export` and `POST .../aviation-community/import` (admin only) work as for the FAQ, with `kind: "aviation-community-export"`; the import alone has the 3 MB body limit.
- **Public read.** `GET /v1/public/aviation-community[?featured=true]`: anonymous, `Cache-Control: no-cache`, ETag and 304 as for the FAQ. `featured=true` keeps list order and has its own ETag; 404 before the first publish.

## Editorial desks and Plane of the Day (W1, API 0.23.0, built 2026-11-05)

Plan `docs/plans/website-content.md`. The website's Aircraft Identifier and Plane of the Day desks keep their records in
`editorial_items` (kind `identifier` or `plane-of-the-day`; status `draft | scheduled | published | archived`), not in
`content_items`: the sheet importer retires rows a client file doesn't list, and the desks need drafts. Plane of the Day is
the concept's Daily Experience, **not a Module** (`MODULE_IDS` stays 8). Desk question fields are editorial only and never
dealt: dealable `identifier` questions come only from the client sheet (5.Q I3); a source-scan test keeps dealer, manifest
and release code away from `editorial_items`. Staff routes `GET/POST/PUT /v1/admin/editorial/{kind}/items` (admin, base-version
CAS, one audit row per change). Every item links one backend media item; publishing needs that media `published`, not
demo-owned, with a licence credit. A published photo counts as allowed for every use (user ruling WC-1, 2026-11-05: no
per-use usage offers). The public `GET /v1/public/plane-of-the-day?timeZone=` (no token) returns due features newest first;
the server computes the viewer's day from an IANA zone (offset zones refused, never past the UTC+14 date); the public credit
is the media version's frozen licence credit. Several features per date are allowed.

## Admin audit read (W4, API 0.26.0, built 2026-11-05)

`GET /v1/admin/audit` (admin only) returns the newest 50 `admin_audit` rows for the website's audit desk. The actor is the stored
principal (the backend never stores names or emails in audit rows). Photographer free text that lives only in audit rows is shown
as a length: `media_import.rightsEvidence` and `media_edit.note`. No paging or filters.

## Staff player search (T14, API 0.47.0, migration 0042; plan [player-search](plans/player-search.md))

Two staff-only reads (admin, session cookie allowed, no audit row): `GET /v1/admin/players?q=&cursor=&limit=` and `GET /v1/admin/players/{principal}/awards`.
`q` (3-16 characters after trim and upper-casing) is a Callsign prefix, matched with `LIKE` under `COLLATE "C"` through the partial index `players_callsign_prefix` (migration 0042). A `firebase:` principal of this project is an exact lookup, the only way to find a guest with no Callsign. Results are ordered by Callsign, with an opaque cursor bound to a digest of `q`; `limit` is 1-100, default 25. Rows carry the principal, Callsign, `anonymous` and `createdAt` only, never an email. The awards read returns Clipper Cards and Field Awards from `loadLogbook`, the loader `GET /v1/me/logbook` uses, so the two match.

## Community forum (T43, API 0.53.0, migration 0047; plan [community-forum](plans/community-forum.md))

**Built, off.** Code only, not deployed. Members cannot post, like or report until `FORUM_PARTICIPATION=on` (see the gate below).

**Module.** `src/forum` (`forum.module.ts`, registered in `app.module.ts`). Three controllers: `forum-public` (`/v1/public/forum/*`, anyone,
cacheable), `forum-member` (`/v1/me/forum/*`, bearer token only, `no-store`) and `forum-admin` (`/v1/admin/forum/*`, admin with a verified
email, session cookie allowed). Services split by read, member write and staff write. The rules live in pure helpers: text, cursor, standing,
limits, the comment state table (`forum-comment-state.ts`), the action writer (`forum-actions.ts`) and erasure (`forum-erasure.ts`).
The forum never touches `players` balances, ledgers, media or the game pipeline. No forum table references `media_*`, and no media route reads a forum table.
The contract is `docs/openapi.yaml` 0.53.0 (35 paths, 38 operations, tag `forum`).

**Tables (migration 0047).** All timestamps come from the database clock.
- `forum_categories`: four seeded rows, the client's names in order (Aircraft Identification, Aviation Photography, Game Feedback & Help,
  Announcements). No descriptions. Staff can rename or add; no delete route.
- `forum_topics`: created by staff. The slug is immutable. `status` is `published` or `hidden`; `locked` is a timestamp and actor pair.
  `last_activity_at` orders the list. It is not a count.
- `forum_comments`: `state` is `pending`, `visible`, `removed` or `deleted`. `visible_seq` (from sequence `forum_visible_seq`) orders the thread.
  One pending comment per member, enforced by a partial unique index.
- `forum_likes` (one per member per comment), `forum_reports` (one per member per comment), `forum_sanctions` (suspension or ban; one unlifted ban
  per member), `forum_appeals` (one per target, ever), and `forum_moderation_actions` (the log).
- No comment count is stored. Counts come from each page's own rows.

**Participation gate (`FORUM_PARTICIPATION`, default `off`).** A backend switch, not a database row, so no admin can flip it by mistake.
- Off: reads, the staff routes, delete-own and appeals all work. Comment, like and report answer 403 `forum_closed` for members.
- Admins may still post and like while it is off, so staff can rehearse and seed.
- The gate comes before `email_not_verified`, so a closed client never asks for verification.
- Turning it on hosted (dev or prod) is a hosting change. It needs the user's explicit sign-off. Staff own the queue before it opens.
- Clients read `participationOpen` from the public reads and the standing read. A write's `forum_closed` beats any cached value.

**Text only.** Every text field is plain text: comments, appeals, report notes, topic titles and bodies, and every reason.
- Stored as typed after Unicode NFC and newline normalisation. Never stripped, decoded or escaped. `<script>` is just characters.
- Refused: control characters, bidi and zero-width marks that spoof text, and noncharacters. ZWNJ, ZWJ and the emoji selector are allowed.
  Text that is empty after removing invisible characters counts as empty. A lone surrogate is refused.
- Lengths count code points after NFC. A bad text is 422 `forum_text_invalid` with `extra.rule` and `extra.max`.
- No media. There is no upload field anywhere in the forum. Clients render text as text, never as HTML or Markdown.

**Moderation log (`forum_moderation_actions`, append-only).** Triggers refuse UPDATE, DELETE and TRUNCATE, the same pattern as `admin_audit`
(migration 0027). Each staff write and each system write (an author's delete dismissing reports, actor `system:forum`) inserts one row in the
same transaction as the change. The row holds the actor, the kind, the staff reason, the affected member and the ids. Its `detail` keys are
limited by a CHECK. The log never holds comment text. Each staff action also writes one `admin_audit` row (`forum_action`, principal only, no text).
`GET /v1/admin/forum/actions` reads it, newest first. A member's standing shows the moderation outcomes that concern them.

**Erasure (`DELETE /v1/me`).** The `players` delete cascades to what the member owns. One hook, `ForumErasure.blankAppeals`, runs first in
`PlayersService.deletePlayer` and is idempotent.
- Deleted: the member's comments (every state), their likes, and their appeals of removals (the appeal dies with its comment).
- Kept, reporter blanked: reports they filed (`reporter_id` becomes NULL).
- Kept, text blanked: their appeals of sanctions (`body` empty, `erased_at` stamped). UNIQUE `sanction_id` still stops a second appeal of the same ban.
- Kept: sanctions, the moderation log and `admin_audit` rows, with the principal and the staff reason text, and no email.
  A ban survives deletion. A returning member with the same uid is still banned, and starts untrusted with no comments.
  The privacy text should say that staff reasons are kept (user answer U-1, 2026-12-10).

**Locks and races.**
- A comment write takes the topic row `FOR SHARE`, the member's sanction advisory lock in shared mode (`forum_sanction:<principal>`),
  and re-reads the sanction with the database clock inside the transaction. A lock or hide takes the topic `FOR UPDATE`, so it waits for in-flight posts.
- Every sanction write takes `pg_advisory_xact_lock` on the same key first.
- Every comment transition goes through `transitionComment`: `FOR UPDATE` on the comment row, then the state check, then the write.
  A losing racer gets 409 `forum_state_conflict`, or a 204 no-op for a repeated delete.
- A like is one `INSERT ... SELECT ... ON CONFLICT DO NOTHING` against a visible comment.
- A foreign-key violation (23503) on a member insert means the player was erased mid-flight. It maps to 403 `account_required` or 404 `not_found`, never 500.
- The rate limit counts before the transaction (the throttler storage, so `RATE_LIMIT_STORE=postgres` shares it). A 409 refusal uses one unit; a 422 or a gate refusal does not.

**Paging.** Keyset cursors, opaque, decoded strictly before any SQL. Comments order by `visible_seq`; topics by `last_activity_at` as a
microsecond-exact text key. The guarantee is no duplicates and no skips for rows untouched while paging. It is not a snapshot. Ids are JSON integers.

**Not built.** Photos or uploads in comments, editing comments, reactions other than like, share (the Website copies a link), direct messages,
anonymous posting, a moderator role, email or push notices, forum search, a guidelines page, and the Website and Admin desks (T44, T45).

## Purchases (design for the purchases slice)

**As built, wave P (2026-11-04, API 0.20.0; plan `docs/plans/purchases.md`, contract from `../docs/briefs/commerce.md`).**
The catalog is server data (`store_products`, admin-edited and audited; `demo` rows = placeholder store ids, never listed or
sold in production), seeded with the client's catalog (two hint packs, Pass monthly and yearly). `POST /v1/purchases` verifies
through a `StoreVerifier` port outside any transaction (`none` → 503, `fake` for local/test only), then grants in one
`PlayerBalance.update`: `store_transactions` UNIQUE (store, transaction_ref) by `ON CONFLICT DO NOTHING` + read-back (replay /
409), hint packs post hint kind `store_purchase`, a Pass upserts `store_subscriptions` (owner set once, expiry never moves back)
and recomputes `first_class_until` from active + grace rows. Ownership is the per-player `commerce_token` (not the uid); no token
on the store side → the first verified caller owns it (R3). Account deletion cascades the token and purchase rows (R4); `store_claims` keeps only the store reference (no player data,
never cascaded), so a receipt can never be granted twice, even after its owner's account is deleted. Only
`src/purchases/purchase-grant.ts` writes the two purchase tables (balance guard). Notifications, the acknowledge sweeper and refunds are built locally in the store lifecycle section below (T33-T35, not deployed). Staff read (P-D, API 0.21.0): a purchase list paged
on `id DESC` with a filter-bound cursor and exact lookups, and one player's entitlements from a READ ONLY snapshot; Google purchase
tokens are shown only as a 12-hex fingerprint and the `commerceToken` is never in a staff view. Miles packs (P-E, API 0.22.0,
migration 0021, user ruling monetization U11 reversing R1's "No Miles are sold"): kind `miles_pack` (`miles` 1..1,000,000), snapshotted as
`granted_miles` and posted as Miles ledger kind `store_purchase` (ref `<store>:<transactionRef>`); bought Miles change
`players.miles` only (never Status Points, ranks, Trip counters or Field Awards) and get no First Class +50% (ASSUMPTION tests).
A consumable whose verified transaction carries an expiry is a catalog mistake and stays `pending`. Store verifiers (P2-P3, API 0.22.1): `STORE_VERIFIER=stores`
dispatches to an Apple adapter (official library 3.1.0, production then sandbox on 4040010, JWS verified against the committed Apple
Root CA G3, the library HTTP routed through `fetch` with the caller's signal) and a Google adapter (plain `fetch`, jose-signed
service-account token with a single-flight cache, productsv2 / subscriptionsv2 chosen by catalog kind with one retry on the other
endpoint). `invalid` only when the store says the purchase is bad; every possibly-ours failure is `transient`. Google purchases are
acknowledged after commit, with the durable queue as the retry (the in-process retry chain is removed, see below). The bullets
below are the original design; the store lifecycle section records what was built.

- Client sends only a store reference (Apple `transactionId`, Google `purchaseToken` + `productId`).
  Server re-fetches from the store, checks bundle/package, catalog product, ownership token
  (`appAccountToken` / `obfuscatedAccountId` = random per-player UUID, never the uid) and revocation.
- Apple: on Node, Apple's official `@apple/app-store-server-library` is usable (API client + signed-data
  verification against Apple roots). Google: Play Developer API v3 (`subscriptionsv2.get`,
  `products.get`, acknowledge/consume) with a service-account token.
- Tables: `store_transactions` (unique per store transaction; idempotent credits), `store_subscriptions`
  (owner set once, status incl. grace/billing-retry/revoked, `last_event_at` ordering guard),
  `store_notifications` (dedupe). Consumable credits go through the hint and Miles ledgers (unique per player, kind, ref).
- `players.first_class_until` is only ever **recomputed** from active/grace subscriptions inside the
  player-locked transaction — the single write path. Consumable credits follow the `completeRound` pattern.
- Notifications: Apple ASSN v2 (signed, re-fetch status, handle renew/grace/expire/refund/revoke) and
  Google RTDN (Pub/Sub OIDC verified with jose, re-fetch `subscriptionsv2`, voided purchases). Return
  non-2xx on transient failure so stores retry. Acknowledge/consume Google purchases after commit.
- 409 purchase owned by another player, 422 invalid/revoked, 503 `store_unavailable` (never grant
  optimistically), 200 + `replayed` on repeat.
- **Decided 2026-10-27 (user):** sandbox (TestFlight / App Review) purchases grant real entitlements and
  rewards in production. Still record `environment` on every row for auditing.
- **Decided 2026-10-27 (user):** a refunded Status Point boost is reversed only if it has **not been used**;
  once used it stays. Implies a boost is held as an unused item and applied when the player uses it, so
  "Certified Rank never drops" holds. (Interpretation of "used" to confirm when the boost slice starts.)

**Store lifecycle (T33-T35, built locally, not deployed; API 0.50.0, migration `0044_store_lifecycle`; plan [store-lifecycle](plans/store-lifecycle.md)).**

Built:
- Receivers: `POST /v1/store/notifications/apple` (Apple ASSN v2; `src/store/apple-notifications*.ts`) and `POST /v1/store/notifications/google`
  (Pub/Sub push; `src/store/google-rtdn*.ts`). Both are `@Public`, outside the client version gate, with their own per-IP bucket
  (`store-notify:<store>`); Apple reads up to 128 KB. Google's OIDC token is checked before the body is read.
- Lifecycle service (`src/store/lifecycle/store-lifecycle.service.ts`): the one place that applies a normalized event (subscription state,
  refund, refund reversed) to a player, inside one `PlayerBalance.update`. A notification never creates a purchase.
- Ledger kind `store_refund` (Miles and hint ledgers) and audit action `store_refund`. `store_refunds` is append-only.
- Queue sweeper: `store_ack_queue` (Google only) gets a row in the grant transaction; the inline acknowledge deletes it on success; the
  worker claims due rows with `FOR UPDATE SKIP LOCKED`, backing off 1, 2, 5, 15 min. It replaces the in-memory retry chain.
- Worker (`src/store/store-lifecycle-worker.ts`, single-flight, leases in `store_sweep_state`): every 60 s the acknowledge sweep; hourly
  Apple catch-up (failed notifications, 7-day window), Google voided-purchases backstop, and notification-id retention (90 days).
- Kill switch `STORE_NOTIFICATIONS=off`: both routes answer 503 and the hourly jobs are skipped; the acknowledge sweep stays on.

Ordering rules:
- Idempotency: `store_notifications` (store, notification id) is written first inside the same transaction as the effect. A replay changes
  nothing; a crash leaves neither the id nor the effect.
- Stale events: a non-refund state event whose period expiry is earlier than the chain's `expires_at` is ignored, and `expires_at` never
  moves backwards. A revoked chain is left only by a later expiry or by `refund_reversed`.
- Refunds: a Miles or hint pack takes back `min(granted, held)`, never below 0; spent amounts are not collected. A Pass refund revokes the
  chain's time; staff pass grants stay (`GREATEST`).
- Environment: an Apple payload whose environment differs from the owner row's is ignored.
- Google: a voided or refund message is confirmed with Play before the transaction; the amount and the player come only from our rows.
- Unseen reference: an event for a purchase the server has not recorded is answered 503 for an hour (the store retries), then 200. A
  tombstoned reference (deleted account) is dropped at once.

Deliberately not built:
- No automatic chain creation from a notification (a new Google token enters through `POST /v1/purchases`).
- No re-credit on a reversed consumable refund.
- No consumption data reply to Apple's `CONSUMPTION_REQUEST`, and no chargeback review (`pendingRefundReviewNotification`); both are ignored.
- No parking table for unmatched events, and no JSON payload snapshots.

**Staff grants (planned, in progress; plan [staff-grants](plans/staff-grants.md), API 0.43.0, migration 0038).** Two staff-only
routes under `/v1/admin/players/{principal}/grants/` write append-only rows, `rank_grants` and `pass_grants`, each with a required
reason. A rank grant credits Status Points up to the target rank's threshold; rank stays derived from Status Points, never stored.
A Pass grant is an absolute end date (`endsAt`). `players.first_class_until = GREATEST(subscriptions, grants)`, so a later purchase
keeps a grant. Both routes write through `PlayerBalance.update` (the lock, the version bump and one `admin_audit` row naming the
staff member); `pass_grants` is written from `src/purchases/pass-grant.ts` inside it. The audit row never holds the reason text, only
ids, ranks, the delta, `endsAt` and the reason length. Revocation is out of scope.

## Unity Gaming Services (revised 2026-10-28, user)

**Decision (2026-10-28, binding; reverses the 2026-10-27 "UGS keeps no copy" ruling).** UGS is the first support path for
the game: it reads progress (and, later, content) from UGS first; this backend is the authority and the backup. Postgres
remains the **only writer** of Miles, Status Points, ranks, Rounds and entitlements and the server computes every award.
UGS receives a **one-way, server-written, player-read-only mirror** of progress in Cloud Save. The game never writes
progress to UGS and the backend never reads progress back from UGS. No UGS Economy currency. Content via CCD/Remote Config
with a Bunny backup is a follow-up, with releases.

State found on 2026-10-27 in Unity v2: `authentication`, `cloudsave`, `cloudcode`, `analytics` packages are installed,
but Authentication is never called (backlog BLK-10); the only Cloud Save/Cloud Code code is the Blocks Achievements
sample. Nothing existed to sync.

**Verified facts (2026-10-28, from docs.unity.com; re-check before changing):**

- Cloud Save player data **Protected** class: the player reads their own, only the server writes. Admin write: `POST
  https://services.api.unity.com/cloud-save/v1/data/projects/{projectId}/environments/{environmentId}/players/{playerId}/protected/items`
  with `{ key, value, writeLock? }`, returns `{ writeLock }`; value JSON up to 5 MB. Auth: `Authorization: Basic
  base64(keyId:secret)` of a service account with the role Cloud Save Editor (documented for the Cloud Save admin API, so
  no token exchange). Delete: `DELETE .../protected/items/{key}`.
- **Admin API rate limit: 60 req/s and 1,000 requests per 30 minutes per project per IP (about 33/min sustained).** This is the
  binding constraint and why the mirror is paced (default 25/min) and coalesced per player.
- UGS player tokens: RS256, JWKS `https://player-auth.services.api.unity.com/.well-known/jwks.json` (kid `public:<uuid>`), `iss`
  `https://player-auth.services.api.unity.com`, `sub` = the UGS player id, `exp`/`nbf`.
- Player Auth admin: `GET https://services.api.unity.com/player-identity/v1/projects/{projectId}/users/{playerId}` (Basic
  service account with scope `player_auth.users.get`, given by the project role Authentication Viewer, confirmed 2026-11-02; the docs
  name no role for it; the API must be enabled in the dashboard) returns `externalIds[] { externalId, providerId }`. Rate limit
  10 req/s and 500 per 30 minutes.

**Verified against a real `development` token, 2026-11-02 (`npm run ugs:check -- --live`):**

1. The token has `project_id` and `idd`, no top-level `upid` or `envId`; `aud` is an array with `idd`, `envName`, `envId` and `upid`
   entries. The code requires a project claim (either name) and an environment (from `aud` or a top-level `envId`), and ignores `idd`.
2. The `externalId` of the OIDC link equals the Firebase uid, and `providerId` equals `UGS_OIDC_PROVIDER` (`oidc-firebase`).
   If the service account credential is rejected, link answers 503 `service_unavailable`.

Both were seen on one player from a server-side token exchange, not yet from a game sign-in.

**Identity link (`PUT /v1/me/ugs-link`).** UGS Authentication with Firebase as an OpenID Connect provider (issuer
`https://securetoken.google.com/<projectId>`); the game signs in with the Firebase ID token and sends the resulting UGS token.
The server verifies it (jose, remote JWKS with the same fail-closed key handling as Firebase: unreachable keys are 503
`auth_unavailable`; a bad UGS token is 400 `invalid_request`, because 401 is reserved for the Firebase token), then proves
the link server-side with Player Auth admin (403 without proof; UGS down is 503 `service_unavailable`). A client-supplied UGS
player id is never accepted. Table `ugs_links` (`player_id` PK, `ugs_player_id` unique): re-link to the same UGS player is an
idempotent 200 that changes nothing; to another replaces the link under the player lock, bumps `version` once (D-1) and
queues deletion of the old copy (a first link enqueues at the current version without bumping it); a UGS player already
linked to another principal is 409 `ugs_link_conflict`, unless the same proof shows UGS no longer lists that principal's
uid, in which case the link moves (both players locked in id order; the caller's `version` is bumped, the old holder's
is not). A token for the UGS
player already on record is answered from `ugs_links` without a Player Auth call. Proof calls are limited to 5 per hour per
principal (in memory, per instance) and by the shared `player_auth_admin` budget row (12/min, burst 10, across all instances) under the
500 per 30 min Player Auth admin limit.

**Outbox and worker.** `ugs_mirror_outbox` holds at most one row per linked player (`version` = highest seen, `generation` =
count of enqueues, `due_at`, `attempts`, short `last_error`). `PlayerBalance.update` calls the helper
(`enqueueMirror`, private to `src/balance/`) inside the same transaction, after the player row is locked and updated, for every write that changes
what the mirror shows: Round result, hint spend, hint pack, Active Rank change, UGS link records (`PUT /v1/me` creation calls it
too, a no-op because a new player has no link). Every such change bumps `players.version` (D-1, 2026-10-29), so
`version` orders stored progress revisions and `GET /v1/me/progress` returns it. The game orders copies by `(version, evaluatedAt)`
(user ruling 2026-11-02, D-1 amended): `evaluatedAt` orders time-derived changes (lazy Trip expiry is read-only) at one version. It is
the DATABASE clock (`clock_timestamp()`, ms), taken once per Progress view or mirror snapshot in the same statement that judges the
expiry (`withLiveStreak`), so stamp and judgement are one instant and every instance shares one clock; costs one query per response.
Every Round and Trip write (`issueRound`, `completeRound`, `spendHint`, `openTrip`, `completeTrip`, `abandonTrip`) reads the database
clock once after the player lock (`databaseNow(tx)`, one extra query each) and uses it for every expiry, floor and `issued_at`
comparison in that call, so `issued_at`, deadlines and the response agree with themselves. `PlayerBalance.update` itself takes the
same clock once, after it locks the player row (`databaseNow(tx)`, `src/balance/player-balance.ts:154`), and hands it to the
callback as `locked.now`; row, ledger and outbox timestamps use it, not the process time. See "Clocks" below for every
table. `issueRound` moves a segment's `expires_at` without bumping `version`. With one clock, an issue can only extend
a segment no database-clocked read has yet seen expired, EXCEPT in a window that runs from the issue's `databaseNow(tx)` to its
COMMIT: if the old expiry falls inside it, a read that starts in that window sees the old expiry (0) and a later read sees the
extension (non-zero) at one version. Also, a read's snapshot precedes its `clock_timestamp()`, so a stale read can be stamped later
than a fresher read, and 0 could win at one version until the next read or banked Round. Both are display-only (the server scores
from the stored streak). Available closure, not taken: bump `version` (a margin) on issues in the last seconds before expiry.
The UGS copy is
`schemaVersion` 3 with `evaluatedAt` required; the row also carries a `generation` drawn from a sequence (never repeats, even
after the row is deleted and re-inserted) and each claim stamps a `claim_id`; the worker deletes or releases a row only if
both still match its claim, otherwise it is due again at once (migration 0007). The in-process worker (`src/ugs/`, only when
configured) is policy only (pacing, pauses, backoff, logging) and drives two `MirrorQueue` adapters in `src/ugs/mirror-queue.ts`, deletions first:
`ProgressWriteQueue` (`ugs_mirror_outbox`, with the generation-checked completion) and `CopyDeletionQueue` (`ugs_mirror_deletions`, with the
re-link check); tests use an in-memory queue (`test/in-memory-mirror-queue.ts`) for the claim/process/release contract. Each queue
claims due rows in a single `UPDATE ... FROM (SELECT ... FOR UPDATE SKIP LOCKED)` that moves `due_at` to a lease
of batch size × request timeout + 60 s (260 s), so instances never share a row and no network call is made while a row or
player lock is held. It reads the current player,
writes the Protected key `progress` (no `writeLock`: Postgres is the only writer and `version`/`updatedAt` in the value order
updates), paced by the shared Cloud Save budget (`UGS_MIRROR_MAX_PER_MIN`, burst ≤ 10, one Postgres row for all instances;
see "Budget and interval" below). A 429 pauses ALL instances for `Retry-After`; 401/403 (our credentials) pause all of them for
15 min with one error log; 5xx or network errors back off per row (5 s doubling, cap 15 min); another 4xx is logged once and a
write is dropped after 3 rejections (the next change re-queues it), a deletion retries daily. Each tick with due rows logs
backlog and lag. On shutdown it stops before the pool closes and aborts in-flight requests. Account deletion and re-link
record the old UGS player id in `ugs_mirror_deletions` in the same transaction, due at lease + request timeout so a write
already in flight cannot land after it; the worker deletes the Cloud Save item (retried). Known gap: a write in flight for a
holder at the moment its link moves can still land on that UGS player; the new holder's next write overwrites it.

**Budget and interval (D-4, C3; migration 0008).** Cloud Save writes and deletions share one token bucket across ALL instances:
the row `cloud_save_admin` of `ugs_budget` (`tokens` as of `refilled_at`, `paused_until`; rate `UGS_MIRROR_MAX_PER_MIN`, burst
min(rate, 10), both from configuration, so every instance must run the same value). `PostgresUgsBudget.reserve` runs in one short
transaction (`SELECT ... FOR UPDATE` on the row, the pure refill step shared with the in-memory bucket, `UPDATE`; no network call
while it is held). A tick with due rows reserves min(due rows, 20) tokens BEFORE claiming (an idle tick reserves nothing and does not touch the row),
claims at most that many rows (deletions first), and refunds every token it did not spend (unclaimed rows, rows released after a pause). A 429 or refused credentials write `paused_until`
(never shortened), which stops every instance at its next reserve. **A pause lives in the row, so it survives a restart of every
instance; to resume early after fixing credentials run `UPDATE ugs_budget SET paused_until = NULL WHERE name = 'cloud_save_admin'`
(the next tick reserves again).** Clocks: `PostgresUgsBudget` does all refill and pause arithmetic on the DATABASE clock
(`clock_timestamp()`; `pause` keeps only the duration the worker computed), so one instance's wrong clock can neither freeze nor
inflate the budget; the `nowMs` argument matters only to the in-memory twin and to tests (`budgetTime: "caller"`). Defence in
depth: a stored `refilled_at` more than 5 minutes ahead of now is clamped to now, and a clock that moves backwards mints nothing. The in-memory twin (`InMemoryUgsBudget`) is for unit tests. Guarantee: the sum of grants over all
instances is at most burst + rate x elapsed. Link proofs have their own row, `player_auth_admin` (12/min, burst 10); the 5 proofs
per hour per principal stays in memory, per instance (a fairness limit, not the UGS budget). If the table is unreachable the tick
fails and is logged; nothing is written to UGS without a reservation.

C3: a copy write for one player waits at least `UGS_MIRROR_MIN_INTERVAL_SEC` (default 300, 0 disables) after the previous one.
The worker records `ugs_mirror_pace(player_id, ugs_player_id, last_mirrored_at)` after each successful write (a table of its own,
because `ugs_links` is written only by `PlayerBalance`). `enqueueMirror` inserts a new row with `due_at = GREATEST(now,
last_mirrored_at + interval)` where the pace row must name the CURRENT link. A row that already exists keeps its `due_at` if it is
claimed or backing off; a waiting row takes `LEAST(its due_at, the new one)`: the same time for a Round on the same link (it
coalesces and writes the latest version once), but now after a re-link or link move. A change that lands while the write is in
flight re-queues the row with the same rule from the pace row of the current link (one interval after that write, or now when the
player re-linked meanwhile). An urgent enqueue on a claimed row is kept in `ugs_mirror_outbox.urgent` (a column rather than
moving `due_at`, which is the lease while claimed, so the lease keeps protecting the in-flight write); the reset honours and
clears it, and release/fail clear it too. Exempt:
the first write after a link, a re-link to another UGS player and a link move (the pace row names the UGS player it was
written for, so a different current link means "never written"), and deletions, which never use it. A waiting row is not
"due", so it does not show as backlog or lag. The write at Trip end (built in T3: `complete`, and an open that completes a full segment, set it): `PlayerBalance`
`Step.mirrorNow` (honoured only when the step enqueues: a change, a changed profile or `republish`) / `enqueueMirror({ dueNow })` makes the row due now, pulls a waiting row forward, and is remembered on a claimed row (backing-off rows keep their backoff).

**UGS to backend (unchanged, not built).** Triggers webhook action authenticated with `{{ hmac_sha256 "SECRET" }}` over the
rendered body (or the `{{ jwt }}` header), idempotent on `X-Unity-Event-ID`; public URL only.

Docs: docs.unity.com `cloud-save` (data access classes, admin API), `authentication/openid-connect`, `services-web-apis`,
`triggers/webhooks`.


## Clocks

Several clocks are in use, on purpose (the table lists them). A shared Drizzle timestamps helper was rejected (plan `docs/plans/schema-hardening.md`).

| Clock | Where | Used by |
|---|---|---|
| Database clock: `clock_timestamp()` read once after the lock (`databaseNow(tx)` / `databaseClock()`, `src/database/clock.ts`; ms) | every `PlayerBalance.update` (`player-balance.ts:154`, also :252, :286, :307), media and editorial writes, store catalog writes (`store-catalog.service.ts:127`, :184) | player-facing row timestamps, ledgers, outbox, trips and rounds, `media_versions`, `store_products`, `purchase-grant.ts` rows (`store_transactions`, `store_subscriptions`, `store_claims`; `now` passed in) |
| Database clock, microseconds: content-lock stamp (`databaseClockMicros()`, `src/content/content-lock.ts:31`) | content imports and item edits, read once after the module lock | `content_imports` (`created_at`, `last_applied_at`) and `content_items` stamps; compared with `>` in SQL |
| `now()` column default / SQL `now()` (transaction start) | `content_documents.created_at` (`document-store.ts:172` does not set it), `content_drafts.updated_at` (`draft-store.ts:38`, an explicit `now()` in the update), `store_*` `created_at`/`updated_at` defaults (`schema.ts:1093-1213`) | the `store_*` writers, including `store:seed-demo` since 0027, pass the database-clock `now` themselves, so those defaults fire only for `store_accounts` (`entitlements.service.ts:30`) and raw SQL |
| Process clock `new Date()` | draft history entries and the draft-edit audit stamp in `src/content/documents/content-admin.service.ts` (:161, :178, :243, :301) | history `at` values inside `content_drafts.edits` |

Migration 0027 adds these columns, all on the database clock: `content_imports.last_applied_at`, `media_versions.updated_at`,
`account_roles.updated_at`, `player_clipper_cards.last_identified_at`, `ugs_mirror_outbox.first_enqueued_at`,
`rounds.abandoned_at` (`LEAST(now, expires_at)`, so a Round abandoned after its Trip expired is stamped at the expiry) and
`ugs_link_events.created_at`. Their `*_by` columns are the verified principal.

## Append-only tables

The database refuses change on these (trigger pattern of migration 0024: a BEFORE row trigger plus a BEFORE TRUNCATE trigger,
`restrict_violation`):

| Table | UPDATE | DELETE | TRUNCATE |
|---|---|---|---|
| `content_documents` (0011; TRUNCATE since 0027) | refused | refused | refused |
| `content_releases`, `content_release_items`, `content_release_activations` (0024) | refused | refused | refused |
| `admin_audit` (0027) | refused | refused | refused |
| `forum_moderation_actions` (0047) | refused | refused | refused |
| `miles_ledger`, `hint_ledger`, `store_transactions`, `ugs_link_events` (0027) | refused | only as the cascade of deleting the `players` row (`pg_trigger_depth() > 1` and the player is gone) | refused |
| `media_versions` where `published_at IS NOT NULL` (0027) | refused | refused | refused |

- A direct `DELETE` of a ledger row is refused even for the owning player; only account erase (`PlayerBalance.erase`) passes.
- P4 refunds must be compensating rows (a negative or reversing entry), never a delete or update.
- The app's database role owns the tables, so the triggers guard against bugs, not a compromised role.
- Manual cleanup on a hosted database needs `ALTER TABLE ... DISABLE TRIGGER`, which needs the user's sign-off. Tests use
  `test/frozen-cleanup.ts`. A source-scan test forbids `DISABLE TRIGGER` and `session_replication_role` under `src/`.
- The new NOT VALID CHECKs (`rounds_abandoned_at_check`, `trips_completed_result_check`, `rounds_completed_at_check`) must never be
  `VALIDATE`d while legacy rows remain.
- **One system write that does not bump `version` or `updated_at`:** `content_items.card_key` is frozen the first time a Military
  Round needs it (`militaryKeyOf`, `src/rounds/rounds.service.ts:457-461`, design 3.5), only where it is still NULL. It is derived
  data, not a staff edit, so it must not look like one or conflict with a staff edit's base version.

## Sign in with Apple (adopted 2026-11-27)

Unity native SIWA with nonce → Firebase `apple.com` credential → normal Firebase ID token. The backend accepts `apple.com`
as an account provider, and an `apple.com` identity makes an `anonymous` token a linked account (`src/auth/firebase.ts`).
Never merge accounts by email server-side. Account deletion must revoke the Apple token (App Store guideline 5.1.1(v)); the
backend does not do that today, see docs/TASKS.md.

## Guests and Callsigns (0.34.0, docs/plans/guest-callsign.md)

User rulings 2026-11-26: every launch starts as a Firebase Anonymous guest, which is a real player; linking keeps the uid, so the
principal never changes and nothing is merged or moved (a link clash is refused in the app). The guest test lives in
`src/auth/firebase.ts` (`guestFor`): `anonymous` with no `email`/`google.com`/`apple.com` identity = guest (needs `FIREBASE_ANONYMOUS_PLAYERS`);
`anonymous` WITH one of them = linked account, whatever the flag, because Firebase documents no promise that `sign_in_provider`
changes on `linkWithCredential`. Guests cannot buy or submit photos (`@AccountRequired()`, 403 `account_required`); new guests are
limited per client IP in the shared rate-limit store. `players.anonymous_since` and the Callsign columns are profile fields written
only by PlayerBalance (invariants 13, 14) with no `version` bump, so neither Progress nor the UGS copy carries them.

**UGS (G5):** `PUT /v1/me/ugs-link` is unchanged. UGS's OIDC provider (`oidc-firebase`) verifies the Firebase ID token's signature,
issuer and audience; the backend then requires the UGS player's external identity for that provider to equal the Firebase uid.
A guest's token is an ordinary securetoken JWT, and the uid survives the link, so a guest's UGS link survives it too. Not tested
live: the UGS docs say nothing about required claims, and nothing documents that the external id is the token `sub` (it is
what A3 observed for password accounts).

**Not built:** clean-up of abandoned guests and the Callsigns they hold (squatting risk accepted for now; Firebase's own
auto-delete of anonymous users after 30 days needs Identity Platform and does not touch this database, so a guest deleted there
would leave an orphan player row and Callsign here).

## Session cookies (0.35.0, docs/plans/session-cookies.md)

The website keeps its members signed in with a Firebase session cookie and forwards it as `Authorization: Bearer`. Decisions:

- **Kind choice.** `verifyCredential` (`src/auth/firebase.ts`) reads the unverified `iss` only to pick a validator: exactly
  `https://session.firebase.google.com/<projectId>` is a session cookie, anything else goes down the ID-token path. Each kind
  verifies against its own fixed issuer and its own keys (RS256 only; the cookie keys are Google's X.509 map, cached by
  `max-age`, refetched at most once a minute on an unknown `kid`). A cookie key never validates an ID token and vice versa.
  Providers are password, google.com and apple.com; guests and linked-anonymous tokens are refused as cookies.
- **Allowlist.** `@SessionCookieAllowed()` on handlers, never a class. 0.35.0 had nine (`GET /v1/me/roles`,
  `POST /v1/me/roles/photographer`, `GET /v1/me/progress` and six media routes); **0.36.0 grew it** to every `/v1/admin` handler
  except `GET /v1/admin/me`, plus the register route `POST /v1/me/admin-refresh-families`. Anywhere else a cookie is 401 before any
  lookup. A test pins the list from controller metadata, and checks that every cookie-allowed admin handler has a non-empty role rule
  (so none can skip the 24 h cap).
- **Revocation authority.** Firebase is asked, per request, through `SessionRevocation` (`src/accounts`): a disabled or unknown
  account, or `auth_time` before the account's `validSince`, is 401. Definitive answers are cached per project and uid for 60 s
  (10,000 entries): an OK is reused, a refusal is cached as a refusal, an error is never cached. So a disable or revoke can take
  up to **60 s** to bite after a cached OK.
- **Fail closed.** Google unreachable or slow, or a malformed lookup answer: 503 `auth_unavailable`, `Retry-After: 5`. No
  Firebase Admin credential on the server: 503 `auth_unavailable`, `Retry-After: 60` (an operator error must not look like a
  bad cookie, or the website would clear every member's cookie). Cookie requests are counted against the per-principal rate
  limit before any lookup.
- **Latency.** One 3 s deadline covers the OAuth token mint plus the lookup, and a key refresh has its own 3 s: worst case
  about **6 s** for one request, normally nothing (cached) or at most 3 s.
- **Logging.** `Authorization` is never logged (the request log has rid, ip, method, route pattern, status and time only); a test
  asserts the log line carries no bearer.

## Admin session cookies and the refresh store (0.36.0, docs/plans/admin-session-refresh.md)

**The 24 h authority cap.** A website cookie lives up to 14 days; the Admin's staff sessions must not. `verifyCredential` returns the
cookie's lifetime (`exp - iat`), `FirebaseAuthGuard` puts it on the request beside the credential kind, and `RolesService.authorize`
(`src/auth/roles.ts`, `ADMIN_SESSION_MAX_SECONDS = 86400`) drops `admin` from the active roles of a request whose cookie lives
longer, or has no lifetime (fail closed). The cap sits in `authorize` because every staff check goes through it: `RolesGuard`, the
body-reader probe and `@CallerRoles()`, so a handler that reads `roles.includes("admin")` (the media desk) never sees `admin`
either. If only the cap makes the check fail on an admin-only route, the answer is 401 (sign in again), not 403. On a route that also
admits a photographer the request continues as a non-admin: it passes with an active `photographer` role, else 403. A staff member
without that role turns it on once at `POST /v1/me/roles/photographer`. `GET /v1/me/roles` still lists the `admin` row: it reads
roles and does not use them. ID tokens are never capped.

**The refresh store is an explicit exception to "our own auth is not built"** (user ruling 2026-11-30). The Admin keeps its staff
signed in past 24 h by holding a Firebase refresh token, encrypted by the Admin itself (the "envelope"), and renewing it with its own
opaque token. Firebase still owns every credential. The Backend stores `admin_refresh_families` and `admin_refresh_tokens` (migration
0034): the envelope as opaque bytes it never decrypts, and only SHA-256 hashes of the opaque tokens. It never mints a token, never
calls Firebase with the envelope, and never reads `account_roles` on rotate. Tokens rotate once per use; reuse beyond a 60 s retry
window revokes the whole family and writes the audit action `refresh_reuse`. A family ends at 14 days (absolute) or 2 days idle, on
sign-out, on admin revoke, on block, and on account deletion (its rows are deleted). Register takes a session cookie of 24 h or
less; rotate, envelope update and revoke are the `/v1/internal/admin-refresh/*` routes, reachable only by the Admin's own server.

**Internal access (R6).** Express middleware ahead of the body parser and every guard answers 404 `not_found` unless all hold: the
TCP peer (`req.socket.remoteAddress`, never `req.ip`) is loopback; no `X-Forwarded-For`, `X-Real-IP` or `Forwarded` header is present (an
empty one counts); and `X-Internal-Key` equals the key in `ADMIN_REFRESH_INTERNAL_KEY_FILE` (constant-time, different per
environment). Unset, the routes are always 404. A route-level `@InternalOnly()` repeats the check. They have their own throttle
bucket (600 per minute).

**Nginx must keep setting `X-Real-IP` and `X-Forwarded-For` on `api.` and `dev.api.`.** The loopback rule works only because every proxied
request carries one of them: nginx also reaches the backend from 127.0.0.1, so the headers are what tell a public request from the
Admin's own call. Do not remove or blank them in any location. Defence in depth: nginx returns 404 for
`location ~* ^/api/v1/internal(/|$)` (placed before the `\.env` regex; owned by the design-docs session).

**Risks, accepted:**
- An envelope plus the Admin's encryption key can mint Firebase ID tokens valid on the game routes of that account. The Backend holds
  ciphertext only; the key lives in the Admin. A database leak alone is not enough, a database leak plus the Admin key is.
- Reuse detection ends a family when an old token is replayed, which also logs out the honest holder if a thief rotates first. That
  is intended; the staff member signs in again.
- Anyone holding the internal key and running on the server's loopback can revoke a family whose id they can name, and can rotate with
  a token they hold. The key is per environment, 0640 `root:aviation`, never logged.
- The security of the loopback rule rests on nginx behaviour (above) and on the backend not being reachable except through nginx
  and loopback.
