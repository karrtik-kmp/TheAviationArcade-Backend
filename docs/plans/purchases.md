# Purchases (Phase 4), wave P: catalog, purchase route, fake store

Status: **built** (2026-11-04, slices P-A, P-B, P-C; integration by the lead). Earlier: approved with changes, revised (2026-11-04). Reviews: senior-lead, backend-expert, game-domain-expert (all
"approve with changes"); every finding is folded in below. Design: `docs/ARCHITECTURE.md` "Purchases"; port: brief S8
(`../docs/briefs/backend.md`); proposed contract: **`../docs/briefs/commerce.md`** (Unity session, 2026-11-04), adopted.

## User rulings (2026-11-04)

- R1 "Use demo plans for now and start working; the plans can be modified and added." → staff-editable catalog, seeded with
  **the client's catalog** (Unity CF-33 / BLK-13, `Contracts/products.v1.json`): `aa.hints.5` (+5 hints), `aa.hints.15`
  (+15 hints), `aa.firstclass.monthly`, `aa.firstclass.yearly`. These rows are `demo` because the **store ids are
  placeholders** (final ids: Unity Q4); the hint counts and monthly/yearly split are client numbers. No Miles are sold
  (Miles are earned and spent; `aa.hints.miles` is the existing `/v1/shop/miles-hint-pack`, not a store product).
- R2 The First Class **+50% stays ON** in the backend (`src/rules/scoring.ts:63`). A Pass bought here makes it live. Unity
  wires it `false` today (pending CQ1); the user's ruling is sent to Unity to align (rules-sync).
- R3 **Adopt the commerce brief**: `commerceToken` via `GET /v1/me/entitlements`, 409 `purchase_owned_by_other`, response
  `{ status, replayed, storePurchase, progress }`, schema names `StorePurchaseRequest` / `StorePurchaseResponse` /
  `Entitlements`, and **a purchase with no account token is owned by the first verified caller, set once**.
- R4 **Account deletion is final**: store token and purchase rows cascade, but a no-personal-data `store_claims` tombstone remembers every granted store reference, so an old receipt (tokened or not) answers 409 for any new account.
- Deviation from brief S8 step 1 (port lands with only the fake adapter), by R1. Mitigation: the fake cannot be configured
  in production or against a real Firebase project; demo products are never listed or sold in production.

## Non-goals (this wave)

Real Apple / Google adapters (P2, P3); store notifications, acknowledge retry sweeper, refunds/revokes after grant (P4);
ads and Pass hint grants (brief "Ads", U7: later waves, their hint kinds then); Status Point boosts (P5, IAP-2/3); prices.

## Slice P-A: contract, schema, shared catalog read (first)

**Migration `0020_store_purchases` (generated; second `db:generate` reports no changes):**

`store_products`: `product_id` text PK (`^[a-z0-9][a-z0-9._]{0,99}$`), `kind` CHECK IN (`hint_pack`, `first_class_pass`),
`hints` int (hint_pack: 1..1000, else NULL), `pass_period` CHECK IN (`P1M`, `P1Y`) (first_class_pass only, else NULL;
informational, the store's expiry is authoritative), `title` text 1..100 (**staff-only**, never shown to players), `demo`
boolean, `status` CHECK IN (`active`, `retired`), `version` int >= 1, `created_at`, `updated_at`. Per-kind rule CHECK.

`store_accounts`: `player_id` PK → players ON DELETE CASCADE, `commerce_token` uuid UNIQUE, `created_at`.

`store_transactions`: `store` CHECK IN (`apple`, `google`), `transaction_ref` text, UNIQUE (store, transaction_ref);
`player_id` → players ON DELETE CASCADE (index); `product_id` → store_products RESTRICT; `kind` (same list as products);
`environment` CHECK IN (`production`, `sandbox`, `fake`); `order_id` text null; `original_ref` text null;
`purchased_at`; `granted_hints` int null; `granted_until` timestamptz null; `created_at`. Rule CHECKs: hint_pack →
granted_hints NOT NULL and original_ref NULL; first_class_pass → granted_until and original_ref NOT NULL.

`store_subscriptions`: PK (store, original_ref); `player_id` → players ON DELETE CASCADE (index), set once; `product_id`;
`status` CHECK IN (`active`, `grace`, `billing_retry`, `on_hold`, `expired`, `revoked`) (pinned now for P4);
`expires_at`; `last_event_at`; `created_at`, `updated_at`.

`hint_ledger_kind_check` + `store_purchase`; `admin_audit_action_check` + `store_product_create`, `store_product_edit`,
`store_product_retire`, `store_product_restore`.

TS lists in `src/db/enums.ts` (`STORE_PRODUCT_KINDS`, `STORE_PRODUCT_STATUSES`, `STORES`, `STORE_ENVIRONMENTS`,
`STORE_SUBSCRIPTION_STATUSES`, audit actions) and `ledger-kinds.ts`; every new IN-list CHECK in `EXPECTED_ENUM_CHECKS`, rule
CHECKs in `RULE_CHECKS` with a behaviour test (`test/schema-parity.ts`).

**Contract `docs/openapi.yaml` (API 0.20.0), all `x-planned` / `x-planned-enum`** (the parity test forbids built routes and
`ERROR_CODES` before they are served; the lead drops the marks at integration and runs `npm run contracts:write`). Every
purchase outcome documents the client action, **finish** or **keep pending**:

| Answer | Client action |
|---|---|
| 200 `status: granted` (new or `replayed: true`) | finish the store transaction (consume consumables per D3) |
| 200 `status: pending` (valid store purchase, product not in the catalog or not sellable here; nothing written) | keep pending, resend later |
| 503 `store_unavailable` + `Retry-After` (store transient, or no verifier configured; nothing written) | keep pending, resend |
| 409 `purchase_owned_by_other` | finish (it belongs to another account) |
| 422 `purchase_invalid` (store says invalid), `purchase_revoked` | finish; nothing granted |

Routes: `POST /v1/purchases`, `GET /v1/me/entitlements`, `GET /v1/store/products`, `GET /v1/admin/store/products`,
`PUT /v1/admin/store/products/{productId}`, `POST .../{productId}/retire`, `POST .../{productId}/restore`; planned only (P4):
`POST /v1/store/notifications/apple`, `POST /v1/store/notifications/google`. Codes: `store_unavailable`, `purchase_invalid`,
`purchase_revoked`, `purchase_owned_by_other`.

**Shared code (P-A owns; P-B and P-C import, never edit):** `src/store/catalog.ts` (`findProduct(tx|db, id)`,
`isSellable(product, appEnv)` = active-or-retired and not (demo and production); `isListed` = active and not (demo and
production)), `src/store/demo-products.ts` (the one seed list, from R1), `test/store-helpers.ts` (seed the demo list,
grant/revoke admin role helpers reuse `test/roles-helpers.ts`). Skeleton `src/store/store.module.ts`,
`src/purchases/purchases.module.ts` in `app.module.ts`. Config `STORE_VERIFIER = none | fake` (default none); `fake` is a
config error unless `APP_ENV != production` AND (`APP_ENV = test` OR `FIREBASE_PROJECT_ID` starts with `demo-`) (same shape
as the emulator-token rule). `.env.example`.

## Slice P-B: catalog (after P-A, parallel with P-C)

- `GET /v1/store/products` (signed-in): listed products `{ products: [{ productId, kind, hints?, passPeriod? }] }`. No
  title, no price (the app shows its own client-supplied copy and the store's localized price).
- Admin (`@Roles("admin")`, same guards as `ContentAdminController`; 403 test for a player): `GET` all with `version`,
  `title`, `demo`, `status`; `PUT` strict `{ version?, kind, title, hints?, passPeriod?, demo }`: no `version` = create
  (409 `version_conflict` if it exists), with `version` = edit; `kind` and `demo` immutable (422 `content_invalid`);
  creating `demo: true` in production is 422. `retire` / `restore` with `{ version }`. One audit row per write (principal
  from the token). Edits never change past grants (grants are snapshotted).
- `npm run store:seed-demo` (refused in production; idempotent: creates missing rows from `demo-products.ts`, never edits).
- Production start: log a warning if any active demo product exists (they are hidden and unsellable anyway).

## Slice P-C: purchases (after P-A, parallel with P-B)

**Port** `src/purchases/store-verifier.ts` (brief S8): `verify(ref, signal) → valid{tx} | invalid{reason} |
transient{retryAfterMs?}`; `acknowledge(tx, signal) → ok | transient` (Google only). `VerifiedTransaction = { store,
environment, productId, transactionRef, originalRef | null, orderId | null, accountToken | null, purchasedAt,
expiresAt | null, revoked }`. Field mapping, pinned now: Apple `transactionRef` = `transactionId`, `originalRef` =
`originalTransactionId`. Google (re-check against the Play docs in P3 before any real row): one-time `transactionRef` =
`purchaseToken`; subscription `transactionRef` = per-renewal `orderId`, `originalRef` = first `purchaseToken` of the
`linkedPurchaseToken` chain. Account tokens compare after lower-casing and stripping hyphens (Google gets 32 hex, D4).

**FakeStoreVerifier**, deterministic, no clock: reference `fake~<outcome>~<productId>~<token|none>~<purchasedAtSec>[~<expiresAtSec>]`,
split on `~` (product ids contain dots), outcome ∈ `ok | invalid | transient | revoked`; malformed = invalid; Google's body
`productId` must equal the embedded one. Subscriptions: `originalRef` = `fake~<productId>~<token|none>`, so references
differing only in times are renewals of one subscription.

**`GET /v1/me/entitlements`**: `{ commerceToken, firstClassPass, firstClassUntil, productId | null, evaluatedAt }`; the
token is created on first read (`INSERT ... ON CONFLICT (player_id) DO NOTHING`, then SELECT; random UUID v4, never derived
from the uid); 404 `player_not_found` before `PUT /v1/me`.

**`POST /v1/purchases`** (signed-in, version gate, rate limit; `Idempotency-Key` accepted and ignored). Strict body:
`{ store: "apple", productId, transactionId, jws? }` or `{ store: "google", productId, purchaseToken }`; per-field
patterns and lengths (Apple id `^[A-Za-z0-9._~-]{1,256}$`, Google token `^[A-Za-z0-9._~:-]{1,1024}$` (as built; 4096 in the first draft would overflow a btree entry), jws <= 12 KB,
unused until P2). Flow:
1. 404 if no player. `STORE_VERIFIER=none` → 503 `store_unavailable`.
2. Verify outside any transaction. transient → 503 + `Retry-After`; invalid → 422 `purchase_invalid`; `productId` differs
   from the body → 422 `purchase_invalid`; revoked → 422 `purchase_revoked`.
3. One `PlayerBalance.update` (player row locked first), all writes in `src/purchases/purchase-grant.ts`:
   a. Product read inside the callback; unknown or not sellable here → step with no change, response `status: pending`.
   b. Ownership: `tx.accountToken` present and not the caller's `commerceToken` → 409 (returned, not thrown).
   c. `INSERT store_transactions ... ON CONFLICT (store, transaction_ref) DO NOTHING RETURNING`; no row → SELECT it: same
      player = replay (no `change`, so no version bump; `status: granted, replayed: true`, the recorded grant, current
      progress); another player = 409.
   d. hint_pack: posting `{ account: "hints", kind: "store_purchase", ref: "<store>:<transactionRef>", delta: hints }`.
   e. first_class_pass: `INSERT store_subscriptions ... ON CONFLICT (store, original_ref) DO UPDATE SET expires_at =
      GREATEST(old, new), status = 'active', last_event_at = GREATEST(...) WHERE store_subscriptions.player_id =
      EXCLUDED.player_id RETURNING`; no row → 409 (rolls back c). Then `firstClassUntil` = MAX(expires_at) over the
      player's `active` + `grace` subscriptions (the only write path), as a `change`.
   f. A residual 23505 maps to 409 (as `ugs-link.service.ts` does). Order under the lock: transactions, subscriptions,
      recompute.
4. After commit, Google: `acknowledge` (also on a replay, until P4's sweeper); a failure is logged.

Balance guard (P-C only): new rule "writes store_transactions or store_subscriptions" (Drizzle and raw SQL, like the TRIPS /
AWARDS rules), `PURCHASE_WRITERS = [src/purchases/purchase-grant.ts]`, stale-entry and seeded-violation tests.

## Tests

P-C: grant hints; replay (no version bump, nothing paid); concurrent same tx, same player (one grant); two players same tx
concurrently (one grant, one 409); token mismatch 409; absent token → first caller owns, then a second player 409;
invalid; transient (503, Retry-After, nothing written); revoked; unknown product → pending, then the product is added and a
resend grants; retired product still grants; demo product in production → pending; Pass sets `firstClassUntil`,
`progress.firstClassPass = true`, and a following Round pays +50% (R2); two renewals = one subscription row, two transaction
rows, expiry never moves back, one version bump per grant; two different Pass subscriptions → MAX; mirror enqueued at the new
version; account deletion cascades, a re-created account's token differs and the old receipt answers 409 (R4); `none` → 503;
config refuses `fake` in production and with a real project; fake parser with dotted ids; entitlements create-once race.
P-B: CRUD, version conflict, kind/demo immutable, audit rows, 403 for a player, retired and demo-in-production hidden, seed
idempotent and refused in production.

## Ownership

| Slice | Files |
|---|---|
| P-A | `docs/openapi.yaml`, `src/db/schema.ts`, `src/db/enums.ts`, `src/balance/ledger-kinds.ts`, `drizzle/0020_*` + meta, `src/config/config.module.ts`, `.env.example`, `src/app.module.ts`, `src/store/{store.module,catalog,demo-products}.ts`, `src/purchases/purchases.module.ts`, `test/store-helpers.ts`, `test/schema-parity.ts` (+ its tests), config tests |
| P-B | `src/store/*` except P-A's three files, `scripts/store-seed-demo.mjs`, `package.json` (script only), `test/store-products*.test.ts` |
| P-C | `src/purchases/*` except the module skeleton's registration, `test/purchases*.test.ts`, `test/balance-guard.test.ts` |
| Lead (integration) | drop `x-planned` marks, move codes into `src/common/errors.ts`, route counts in `test/api.test.ts`, `npm run contracts:write`, `docs/TASKS.md`, `docs/ARCHITECTURE.md` Purchases, README env table, reply to Unity |

## Wave P-D: staff read of purchases and entitlements (approved with changes, revised, 2026-11-04)

For the website admin's Phase 2 (`../docs/briefs/website-monetization-admin.md`). User order 2026-11-04: P-D first, then P-E
Miles packs (monetization U11, confirmed by the user here). Read-only; no migration, no balance write, no new error code. Reviews:
senior-lead and backend-expert, both "approve with changes"; every finding is folded in below. Default taken (reviewers'
recommendation, user may overrule): **staff do not see `commerceToken`** (the ownership key stays with its owner).

Both routes: `@Roles("admin")` + `@SkipClientVersion()`, as `store-admin.controller.ts`. The identity field is `principal`
(as `adminView` in `accounts.controller.ts`), never `playerId`.

### 1. `GET /v1/admin/store/purchases`

- Strict query (`z.strictObject`; unknown key, empty value or repeated key → 400 `invalid_request`):
  `player` (string <= 200, refined with `uidOfAccountPrincipal(value, config.firebaseProjectId) !== undefined`; another
  project's principal → 400), `productId` (`PRODUCT_ID_PATTERN`), `store` (`z.enum(STORES)`), `transactionRef` (Apple id
  pattern of `POST /v1/purchases`) and `orderId` (`^[A-Za-z0-9._:-]{1,128}$`) for exact lookup, `cursor`, `limit`
  (`^[0-9]{1,3}$`, then 1..100, default 50).
- Order `id DESC` (identity PK, insert order), keyset `id < lastId` — **the media list pattern** (`media.service.ts:66-147`),
  not `created_at`. Cursor = base64url(`sp1.<lastId>.<f>`), `f` = first 22 base64url chars of SHA-256 over the canonical JSON
  `[player, productId, store, transactionRef, orderId]` (nulls for absent). Decode, compare `f` with this request's filters,
  re-encode and refuse non-canonical spellings; anything else → 400 with the media message. Cursor pattern
  `^[A-Za-z0-9_-]{1,100}$`, same bound in openapi.
- A well-formed but unknown player or product → 200 `{ purchases: [] }` (never 404; reveals nothing). A deleted player's rows are
  gone (R4); `store_claims` is never exposed. Limit, documented: a row whose transaction commits after a page passed its id
  appears on a fresh traversal.
- Response `{ purchases: [StaffStorePurchase], nextCursor: string | null }`. `StaffStorePurchase = { id, store, principal,
  productId, kind, environment, transactionId | null (Apple only, as stored), orderId | null, tokenFingerprint | null (Google
  only: first 12 hex of sha256 of the purchase token; the raw token is never returned), originalFingerprint | null (same rule
  for `original_ref`; Apple returns `originalTransactionId` as stored instead), purchasedAt, grant, createdAt }`.
- `grant` is a tagged union with a discriminator: `{ type: "hints", hints }` | `{ type: "first_class_pass", until }`. Documented as
  **open**: P-E adds `{ type: "miles", miles }` (with a `granted_miles` column and the kind CHECK change in 0021) and a new `kind`
  value; consumers must show an unknown type or kind raw and never fail.

### 2. `GET /v1/admin/store/players/{principal}/entitlements`

- `@Param("principal", AccountPrincipalPipe)` (moved to a small shared module if importing it from the controller is awkward);
  empty strict query.
- A separate service method (never `EntitlementsService.get`, which creates the token row): one
  `withTransaction(fn, { isolationLevel: "repeatable read", accessMode: "read only" })` (the `READ_SNAPSHOT` of
  `content-admin.service.ts`). In order: player (missing → 404 `player_not_found`), subscriptions ordered by `expires_at DESC,
  original_ref`, `evaluatedAt = databaseNow(tx)`, `firstClassPass = hasFirstClassPass(player.firstClassUntil, evaluatedAt)`,
  `productId` of the current Pass by the same rule as `/v1/me/entitlements`.
- Response `{ principal, firstClassPass, firstClassUntil, productId | null, evaluatedAt, hasStoreAccount, subscriptions: [{ store,
  originalTransactionId | null (Apple), originalFingerprint | null (Google), productId, status (full enum), expiresAt,
  lastEventAt, createdAt }] }`. No `commerceToken`.

### 3. Store product title (website finding)

`PUT /v1/admin/store/products/{productId}`: `title` is trimmed, then must be 1..100 characters with no control characters
(U+0000-U+001F, U+007F-U+009F) → else 400 `invalid_request`. Documented in openapi.

### Contract and tests

openapi **0.21.0**, both operations built (no `x-planned`), `additionalProperties: false` on `StaffStorePurchase`,
`StaffStorePurchaseList`, `StaffEntitlements`, `StaffStoreSubscription`; `id` integer >= 1; nullable strings as above;
`grant` `oneOf` + `discriminator` on `type`. `test/openapi.e2e.test.ts`: real-response validation for both routes next to the
existing "admin routes: staff responses validate against the spec" case (a hint-pack row, a Pass row, a 400 cursor, a 404), and
the strictness `rejects(...)` cases (extra field; a `grant` with both shapes). `test/api.test.ts` count 59 → 61 (58 guarded, 38
admin).

Tests (`test/store-purchases-admin.e2e.test.ts`): paging with `limit=1` asserts the exact id sequence over several pages; a cursor
replayed under each other filter set → 400; an edited (non-canonical) cursor → 400; repeated keys and empty values → 400; another
project's principal → 400; unknown principal → 200 empty; exact lookup by `transactionRef` and by `orderId`; a deleted player's
rows absent and no tombstone fields anywhere; Google rows never contain the raw token; entitlements: 404 unknown, a player with
no store account (`hasStoreAccount: false`, `store_accounts` count unchanged), expired vs active subscriptions,
`setTestDatabaseClockSkew` flips `firstClassPass` while `firstClassUntil` stays; 401, 403 for a player and for an admin without
a verified email, on both routes; title trimming and control-character refusal.

### Ownership and integration

| Who | Files |
|---|---|
| Implementer | `src/store/store-purchases-admin.controller.ts`, `src/store/store-purchases-admin.service.ts`, `src/store/store.module.ts`, `src/store/store-admin.controller.ts` + `store-catalog.service.ts` (title rule only), a shared principal pipe module if needed (and its import in `accounts.controller.ts`), `docs/openapi.yaml`, `test/api.test.ts`, `test/openapi.e2e.test.ts`, `test/store-purchases-admin.e2e.test.ts`, `test/store-products.e2e.test.ts` (title tests) |
| Lead | `npm run contracts:write`, `docs/TASKS.md`, `docs/ARCHITECTURE.md` Purchases (staff read), the website brief's Phase 2 updated to API 0.21.0 with the real shapes, then the message to the website session |

Verification: `npm run typecheck`, `npm test`, `npm run test:e2e` from PowerShell (uppercase `H:`), one full run.

## Wave P-E: Miles packs (built 2026-11-05; approved with changes, revised)

User ruling monetization U11 (Unity MONETIZATION_PLAN numbering, not the 10-29 contract answer U11; 2026-11-04, "both"; confirmed again 2026-11-05, "Yes, sell Miles packs"): Miles packs are store products too.
This **reverses R1's "No Miles are sold"**; R1's catalog list otherwise stands. Source: `../docs/briefs/commerce.md` update item 1
and Unity `Contracts/products.v1.json` (kind `miles_pack`, `aa.miles.5000` = 5,000 Miles, `aa.miles.25000` = 25,000 Miles). The
file wins over the brief's `milesPack` spelling. The ids and amounts are **placeholders** (no client prices, final ids Unity Q4,
amounts CQ7): both rows are `demo`. Reviews: senior-lead, backend-expert, game-domain-expert, all "approve with changes"; every
finding is folded in below.

Vocabulary across repos: **Miles pack** = a store product (`miles_pack`) that grants Miles. **Miles hint pack** =
`/v1/shop/miles-hint-pack`, which spends Miles on hints. Never "Miles pack" for the second.

### Schema: migration `0021_store_miles_packs` (0020 is pushed and immutable)

Generated with `npm run db:generate -- --name store_miles_packs`; a second `db:generate` reports no changes. drizzle-kit emits a
changed CHECK as DROP + ADD (as in 0009, 0019, 0020); existing rows have NULL in both new columns and pass every new arm.

- `store_products.miles integer` NULL; kind CHECK adds `'miles_pack'`; `store_products_kind_rule_check` becomes three arms:
  `hint_pack` (hints NOT NULL 1..1000, miles NULL, period NULL), `miles_pack` (miles NOT NULL 1..1,000,000, hints NULL, period
  NULL), `first_class_pass` (period NOT NULL, hints NULL, miles NULL). Explicit `IS NOT NULL` on every range.
- `store_transactions.granted_miles integer` NULL, CHECK `store_transactions_granted_miles_check` (`IS NULL OR > 0`); kind CHECK
  adds `'miles_pack'`; the kind rule gains a `miles_pack` arm (granted_miles NOT NULL, granted_hints NULL, granted_until NULL,
  original_ref NULL), and the two existing arms add `granted_miles IS NULL`.
- `miles_ledger_kind_check` adds `'store_purchase'`; `MILES_LEDGER_KINDS` gains it, with a one-line comment per Miles kind giving
  its direction (`round_award` credit, `hint_pack` debit = the Miles hint pack, `store_purchase` credit).
- `STORE_PRODUCT_KINDS` gains `miles_pack`. `test/schema-parity.ts` and `test/balance-guard.test.ts` need no edits beyond what
  the enum arrays drive (both kind CHECKs, both rule CHECKs and the Miles ledger are already mapped; no new writer).

### Grant

- `PurchasesService.grant` and `claimTransaction` switch on `product.kind` exhaustively (`never` default) instead of `isPass`.
  The Pass pre-check stays ahead of the ownership and claim steps.
- **Consumable guard (new):** a `hint_pack` or `miles_pack` product whose verified transaction has an `expiresAt` is a
  catalog mistake (as built after code review: an `originalRef` alone does not count, because Apple gives consumables an
  `originalTransactionId` too; P2 tests that an Apple consumable with `originalTransactionId == transactionId` grants) (a subscription id marked consumable; every renewal would pay again): log an error, return
  `pending`, write nothing. Mirrors the Pass guard.
- `claimTransaction`'s `miles_pack` arm snapshots `granted_miles = product.miles` under the lock (throw if `product.miles` is
  null, like the hints guard). `grant` reads `claim.row.grantedMiles` (one source for fresh and replayed) and posts
  `{ account: "miles", kind: "store_purchase", ref: "<store>:<transactionRef>", delta }` through `PlayerBalance.update`. Same
  claim / replay / tombstone / rollback path; no subscription. A replay posts nothing (and the ledger's UNIQUE (player, kind,
  ref) is a second guard).
- **A store Miles grant changes `players.miles` only.** It never touches Status Points, Certified or Active Rank, Module ranks,
  `trip_counters.miles_earned`, any Trip counter or Field Award evaluation (SP is earned only by play:
  `../docs/points-progression.md:16-19`; SP purchases are P5, blocked on IAP-2/3). ASSUMPTION: bought Miles do not count
  toward Coast to Coast / Globe Trotter ("lifetime Miles earned"); a client question, below.
- **No First Class +50% on bought Miles.** The perk applies to "all base earnings and set bonuses"
  (`../docs/points-progression.md:52`, U12), which lives only in `scoreRound` (`src/rules/scoring.ts:63-67`); a store grant is
  neither. ASSUMPTION test; a client confirmation, below.
- The fake verifier needs no change. A Google Miles purchase is a consumable like a hint pack: acknowledged after commit and
  fingerprinted in the staff view.
- Overflow: `players.miles` is int4. `PlayerBalance.update` computes `miles + delta` in SQL, so past 2^31-1 Postgres raises
  22003 (integer out of range) before any CHECK: a 500, the whole transaction rolls back (no transaction row, no tombstone), and
  the app keeps the purchase pending (a 500 is "keep pending, resend"; the client-action table gains that row). Not fixed here
  (same for earned Miles); one e2e test proves nothing is written.

### Catalog and seed

- `src/store/store-admin.controller.ts`: the zod PUT body adds `miles: z.number().int().min(1).max(1_000_000).optional()` (out of
  range is 400, like `hints`); the "Expected { ... }" message lists `miles?`.
- `src/store/store-catalog.service.ts`: `ListedProduct`, `AdminProduct`, `ProductWrite` gain `miles`; pairing: `miles_pack`
  needs `miles` and neither `hints` nor `passPeriod`; `hint_pack` and `first_class_pass` refuse `miles` (422 `content_invalid`);
  written as a switch on kind. `miles` goes into the insert, the create audit detail, the edit diff and the update `.set`.
  `adminView` returns `miles` (null when absent); `listedView` includes it only when non-null.
- `DEMO_PRODUCTS` adds `aa.miles.5000` (5,000, title "5,000 Miles") and `aa.miles.25000` (25,000, "25,000 Miles"), `demo: true`,
  `active`. `seedDemoCatalog` is insert-if-missing, so an existing database gains them at the next `npm run store:seed-demo`.
  `scripts/store-seed-demo.mjs` comment and `test/store-helpers.ts` seed type follow.
- `src/store/store-purchases-admin.service.ts`: `grantOf` gains `case "miles_pack": { type: "miles", miles }`; `tokenFingerprint`
  (line 140, today `kind === "hint_pack"`) becomes an exhaustive `isConsumable(kind)` (hint and Miles packs true, Pass false).

### Contract: API **0.22.0**

- `Changelog 0.22.0` block in `info.description`: Miles packs sold (reverses "No Miles are sold"), the game-facing enum change,
  `grantedMiles`, staff `grant.type: "miles"`.
- `StoreProductKind` adds `miles_pack` (closed for the game, hence the minor bump). `miles` (1..1,000,000) on `StoreProduct`
  (present for `miles_pack` only), `AdminStoreProduct` (`[integer, null]`) and `AdminStoreProductRequest`. `hints` /
  `passPeriod` descriptions say "absent / null for any other kind"; the request description gives the three-way pairing.
- `StorePurchase.grantedMiles: [integer, null]`, `minimum: 1`, required; `grantedHints` / `grantedUntil` "null for any other
  kind".
- `StaffStoreGrant` `oneOf` adds `{ type: "miles", miles }` (`additionalProperties: false`, `required: [type, miles]`, `miles`
  integer >= 1); `StaffStorePurchase.kind` and `tokenFingerprint` descriptions name Miles packs.
- The `POST /v1/purchases` client-action table gains "500: keep pending, resend".
- `contracts/` unaffected (catalog and dealer only); confirmed with `npm run contracts:write`.

### Tests

- Unit (`test/purchases.test.ts`, `test/store-catalog.test.ts`): three-way pairing; `DEMO_PRODUCTS` carries the two rows with
  the brief's amounts.
- e2e `test/purchases.e2e.test.ts`: a fake `aa.miles.5000` purchase grants +5,000 Miles exactly once (Miles ledger kind
  `store_purchase`, ref `<store>:<ref>`), `storePurchase.grantedMiles` 5000; replay 200 `replayed: true`, no new ledger row, no
  version bump; another player 409; a deleted owner's receipt 409 (tombstone); a catalog edit of `miles` after the grant leaves
  `granted_miles`; a fake reference **with an expiry** against `aa.miles.5000` is `pending` with nothing written;
  ASSUMPTION: a Pass holder gets exactly +5,000 (no +50%); ASSUMPTION: Status Points, ranks, `trip_counters.miles_earned` and
  Field Awards are unchanged by a Miles purchase; Miles near 2^31 → 500 and no store row, tombstone or ledger row.
- e2e `test/store-schema.e2e.test.ts`: six demo rows; products refuse miles on a hint pack, miles with a pass period, NULL miles on
  a miles pack, 0 and 1,000,001; transactions refuse a miles pack with NULL granted_miles, with granted_until, with original_ref,
  a Pass with granted_miles, granted_miles with granted_hints, `granted_miles` 0 and -1; `miles_ledger` accepts `store_purchase`.
- e2e `test/store-products.e2e.test.ts`: create and edit a `miles_pack`; every pairing refusal; out-of-range `miles` 400; `kind`
  stays immutable; game list shows `miles` only on Miles packs.
- e2e `test/store-purchases-admin.e2e.test.ts`: a Miles row's `grant` is `{ type: "miles", miles: 5000 }` and a Google Miles row
  has a `tokenFingerprint`.
- `test/openapi.e2e.test.ts`: a real Miles purchase response, product lists and staff row validate; `rejects("StaffStoreGrant",
  { type: "miles", miles: 5, hints: 5 })`.

### Open for later (not P-E)

- **Miles-pack refunds** (P4). **User ruling R5 (2026-11-05):** "the refund will not take place if the Miles had already been
  spent." Read as: a store refund of a Miles pack takes back only Miles the player still holds, at most the pack amount
  (`miles_ledger` kind for the reversal, debit `min(granted_miles, players.miles)`), so the balance never goes below 0 and
  spent Miles (including Miles turned into hints) are never taken. The store refunds the money regardless; the backend only
  decides the clawback.

### Client questions (sent to the Unity session for `CLIENT_CONTENT_IMPORT.md` "Purchases")

CQ7 mirrored (Miles pack amounts 5,000 / 25,000 are placeholders; prices; Get More placement; note 5,000 equals the Miles hint
pack's 5,000-Mile price); do bought Miles count toward Coast to Coast / Globe Trotter (backend: no); does the First Class +50%
apply to bought Miles (backend: no); a refunded Miles pack (clamp at 0, or keep).

### Ownership

| Who | Files |
|---|---|
| Implementer | `src/db/schema.ts`, `src/db/enums.ts`, `src/balance/ledger-kinds.ts`, `drizzle/0021_store_miles_packs.sql` + meta (generated), `src/store/` (catalog, demo-products, store-admin.controller, store-catalog.service, store-purchases-admin.service), `src/purchases/purchase-grant.ts`, `src/purchases/purchases.service.ts`, `src/purchases/purchases.controller.ts` (response mapping), `scripts/store-seed-demo.mjs` (comment), `docs/openapi.yaml`, the tests above, `test/store-helpers.ts` |
| Lead | `npm run contracts:write`, `docs/TASKS.md`, `docs/ARCHITECTURE.md` Purchases (Miles kind; drop the stale "Later `miles_ledger`" bullet), README (kind list, purchases section), then messages: Unity (0.22.0, kind, `grantedMiles`, exact Miles with no multiplier, the vocabulary split, the brief's `milesPack` spelling, the client questions), the website (re-vendor; `miles_pack` in the catalog desk; `grant.type: "miles"`), and the root session (record "Miles are sold" in PROJECT_STATE settled rulings) |

One implementer (the slices share schema and grant code). Verification: `npm run typecheck`, `npm test`, `npm run test:e2e`
from PowerShell, one full run.

## Wave P2-P3: Apple and Google verifiers (approved with changes, revised, 2026-11-05)

User 2026-11-05: "create the app store connect and sandbox setup and proceed; the service account and pub sub topic will be set
in a few minutes." The console steps are the owner's (`docs/setup/store-credentials.md`); this wave builds both adapters behind
the existing `StoreVerifier` port so they run as soon as the values arrive. No route, schema or migration change; contract
description edits only (0.22.1). Notifications, refunds (R5) and the acknowledge sweeper stay in P4 (public HTTPS URL).
Research 2026-11-05 (researcher, primary sources). Reviews: senior-lead, backend-expert, devops-expert, all "approve with
changes"; every finding is folded in below.

### The rule this wave is built around

`invalid` (422) makes the app **finish** the store transaction: if the player paid, they lose it. So **`invalid` only when the
store itself says the purchase is bad** (the token or transaction does not exist in either place we can look, it was cancelled,
or the product differs from what the app claimed). Every failure that can be ours (credentials, package or bundle setting, root
certificate, clock, OCSP, network, an unexpected shape, a catalog mistake) is `transient` (503, the app keeps it pending) plus an
error log naming the setting. A forged token getting `transient` only makes the forger's own client retry.

Sandbox and test purchases **grant in production**, as decided by the user on 2026-10-27 (ARCHITECTURE "Purchases"); every row
records `environment`. No switch. Family Sharing is off for the Pass (D7).

### Slice P2-0 (lead, first): port, config, composite

- Port (`src/purchases/store-verifier.ts`): `verify(reference, context, signal)` with `context = { kind: StoreProductKind }`
  (the catalog kind; the service reads the product before verifying, outside any transaction, with no lock, and keeps the
  in-transaction re-read: `kind` is immutable after create). An unknown or unsellable product answers `pending` **before any store
  call, for both stores**, returning the player's live view (read without lock + `withLiveStreak`). `VerifiedTransaction` gains
  `acknowledged: boolean | null` (Google's verify-time state; null for Apple and the fake) and `storeToken: string | null` (the
  Google purchase token that acknowledge uses; never `originalRef`). Comments updated: Google `originalRef` = this purchase token
  (P4 decides linked-token chains). Fake and none adapters updated.
- Config (`src/config/config.module.ts`): `STORE_VERIFIER=none|fake|stores`.
  - Apple set, all or none: `APPLE_BUNDLE_ID`, `APPLE_IAP_KEY_ID` (10 upper-case letters or digits), `APPLE_IAP_ISSUER_ID` (UUID),
    `APPLE_APP_APPLE_ID` (positive integer; the production verifier needs it in every APP_ENV), and exactly one of
    `APPLE_IAP_KEY_FILE` (path) or `APPLE_IAP_KEY` (PEM with `\n` escapes, as `DATABASE_CA_CERT`).
  - Google set, all or none: `GOOGLE_PLAY_PACKAGE_NAME` (Android package syntax) and exactly one of
    `GOOGLE_PLAY_SERVICE_ACCOUNT_FILE` or `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`.
  - `stores` needs at least one store set. Any `APPLE_IAP_*` / `APPLE_APP_*` / `GOOGLE_PLAY_*` setting with another
    `STORE_VERIFIER` is a config error (the Bunny stray-settings rule). `stores` with a `demo-` project is refused unless
    `APP_ENV=test` (the UGS rule shape). Production also needs `STORE_ENABLED=apple,google` (any non-empty subset) matching the
    configured stores, so a forgotten store fails at start instead of leaving purchases pending.
  - Keys load at start: the `.p8` imports as an ES256 PKCS#8 key; the JSON has `type: service_account`, `client_email`,
    `private_key_id` and a `private_key` that imports as RS256. A key path inside the repo working directory is refused. Every
    read, parse and import error is rethrown as `Invalid environment configuration: <SETTING>` with **no cause and no file
    content** (V8 `JSON.parse` messages quote input). One start-up line names the enabled stores, the Apple Key ID and the
    Google service-account email; never paths or contents.
- Composite (`src/purchases/stores-verifier.ts`): dispatches on `reference.store`; a store not configured → `transient` + one
  error log per minute. `src/purchases/purchases.module.ts` wiring. `vitest.e2e.config.ts` strips `APPLE_*`, `GOOGLE_PLAY_*`,
  `STORE_VERIFIER` and `STORE_ENABLED` from the loaded `.env` (as it strips `UGS_*`), so tests never read real keys.
- Ignore files: `.gitignore` and `.dockerignore` add `*.p8`, `AuthKey_*`, `/secrets/` and `*-[0-9a-f][0-9a-f][0-9a-f]*.json`-style
  Google key names (`<project>-<12 hex>.json`); `.env.example` lists every key, empty.
- Adapters never throw to the service: they return results. Logs from the purchase path carry only store, environment, HTTP
  status, Apple error code or Google `error.errors[0].reason`, productId, outcome, latency and a 12-hex hash of the transaction id
  or token. Never the access token, a signed JWT, the OAuth response, request URLs or headers. The service's two
  `error.message` log sites (`purchases.service.ts:86`, `:210`) log the error class and a fixed text instead.

### Apple adapter (P2, implementer A): `src/purchases/apple-store-verifier.ts`

- Library `@apple/app-store-server-library` **3.1.0** (2026-05-06; CJS, Node >= 22). Prove the named ESM import on the built
  output (`nest build`, then `node dist/main.js` loads the adapter), not only under vitest; run `npm run typecheck` right after
  install (the library pulls `@types/node` 25 against our pinned 24).
- Cancellation: the library's `node-fetch` calls take no signal and time out at 30 s. Subclass `AppStoreServerAPIClient` and
  override its protected fetch method to use global `fetch` with the caller's signal (check the 3.1.0 source, not main), and race
  every library call against the signal: an abort is `transient` at once.
- `verify`: `getTransactionInfo(transactionId)` on **production first, then sandbox on `TRANSACTION_ID_NOT_FOUND` (4040010)**;
  decode `signedTransactionInfo` with the `SignedDataVerifier` of the environment that answered. Only PRODUCTION and SANDBOX
  verifiers are ever built (LOCAL_TESTING and XCODE skip signature checks). `enableOnlineChecks: true` in production code
  (OCSP; `RETRYABLE_VERIFICATION_FAILURE` is transient), injectable for tests.
- Not found in both environments: if the client sent `jws` and it verifies with the real `SignedDataVerifier` (Apple chain) for
  the same `transactionId`, answer `transient` (Apple's API can lag a fresh purchase); otherwise `invalid`. The grant still comes
  only from the API answer.
- Root certificates: `certs/apple/AppleRootCA-G3.cer` (DER, from apple.com/certificateauthority), plus any other root the 3.1.0
  docs name. `certs/apple/README.md` records file, SHA-256, source, a second source the hash was checked against, date and
  expiry; a unit test hashes each file against the README. The folder resolves from the module location (`new
  URL("../../certs/apple/", import.meta.url)`), and the `Dockerfile` runtime stage copies `certs/`.
- After decoding: `transactionId` must equal the one asked (else `invalid`); `productId` must equal the reference's (else
  `invalid`, as today). `bundleId` ≠ config → `transient` + log (our setting). `type`: verify the library's enum strings;
  auto-renewable subscription → `originalRef = originalTransactionId`, `expiresAt = expiresDate`; consumable → both null;
  non-consumable / non-renewing → `transient` + log (catalog mismatch). `accountToken = appAccountToken ?? null`, `purchasedAt =
  purchaseDate`, `revoked = revocationDate !== undefined`, `environment` from the payload, `orderId = null`, `acknowledged =
  null`, `storeToken = null`. An expired Pass renewal is `valid` (the grant's `MAX` makes it harmless).
- Errors: every `VerificationException` → `transient` + log with its status; `APIException` 4000006 (invalid id) → `invalid`;
  401 / 403 → `transient` + log naming the key settings; 429, 5xx, any `*_RETRYABLE` code, network, abort → `transient`;
  `retryAfter` is in **seconds** → `retryAfterMs = retryAfter * 1000`.
- `acknowledge`: Apple has no server finish step → `ok`.

### Google adapter (P3, implementer B): `src/purchases/google-store-verifier.ts`

- No new dependency: global `fetch` to `https://androidpublisher.googleapis.com/androidpublisher/v3`, with an OAuth access token
  from a service-account JWT (RS256 via **jose**; header `kid = private_key_id`; `iat` 30 s in the past, `exp = iat + 3600`)
  exchanged at the fixed `https://oauth2.googleapis.com/token` (never the key file's `token_uri`), scope
  `https://www.googleapis.com/auth/androidpublisher`. Verify the flow against the current Google OAuth docs.
- Token cache: single-flight (one in-flight promise shared by concurrent callers), never caches a failure, refreshes 60 s before
  expiry, the exchange runs under its own 5 s timeout (each caller races its own signal), and a 401 from androidpublisher drops
  the cached token. Any exchange failure → `transient` + log.
- Endpoint from `context.kind`: consumables → `purchases.productsv2.getproductpurchasev2`, Pass → `purchases.subscriptionsv2.get`.
  On 404 / 400 from the chosen endpoint, ask **the other one once**: a 200 there is mapped from that shape and the existing
  catalog guards answer `pending` with an error log. `invalid` only when **both** endpoints answer 404 / 410 with a token-level
  `reason` (recorded as fixtures; ASSUMPTION test until the first real sandbox call confirms the strings). Any other 400, 401, 403
  (permissions take up to a day), 429, 5xx, network or abort → `transient` + log naming `GOOGLE_PLAY_PACKAGE_NAME` where relevant.
- One-time mapping: `purchaseStateContext.purchaseState` `PURCHASED` → valid, `PENDING` → `transient`, `CANCELLED` → `invalid`.
  Exactly one line item with the reference's `productId` and `quantity` 1, else `transient` + log (never one pack for N paid;
  multi-quantity stays off in Play Console). Parse `productLineItem` / `productLineItems` defensively. `transactionRef =
  purchaseToken`, `storeToken = purchaseToken`, `orderId` (may be absent), `accountToken = obfuscatedExternalAccountId ?? null`,
  `purchasedAt = purchaseCompletionTime` (absent while PURCHASED → `transient`), `environment = testPurchaseContext ? "sandbox" :
  "production"`, `revoked = refundableQuantity === 0` (verify against a refunded sandbox purchase), `acknowledged =
  acknowledgementState === "ACKNOWLEDGED"`, `originalRef = null`, `expiresAt = null`.
- Subscription mapping (`SUBSCRIPTION_STATE_*` strings): `ACTIVE`, `IN_GRACE_PERIOD`, `CANCELED`, `EXPIRED`, `ON_HOLD`, `PAUSED` →
  `valid` with the line item's `expiryTime` (a past expiry grants nothing now: the grant's `MAX` / `GREATEST` keeps it harmless,
  and it records ownership, as Apple does); `PENDING`, `PENDING_PURCHASE_CANCELED`, `UNSPECIFIED` and any unknown state →
  `transient` + log. The line item for the reference's product: `transactionRef = orderId = lineItems[].latestSuccessfulOrderId`
  (absent → `transient` + log; never the token, which would turn every renewal into a replay); `originalRef = storeToken =
  purchaseToken`; `accountToken = externalAccountIdentifiers.obfuscatedExternalAccountId ?? null`; `purchasedAt = startTime`
  (stored for audit only; the expiry drives the Pass); `environment = testPurchase ? "sandbox" : "production"`; `acknowledged`
  from `acknowledgementState`. `linkedPurchaseToken` is logged (hashed) and left for P4; until then a downgrade can over-grant up
  to the old expiry (documented).
- `acknowledge` after commit (D3: the backend acknowledges, the client consumes consumables): skip when `acknowledged` is true;
  one-time `purchases.products.acknowledge`, subscription `purchases.subscriptions.acknowledge`, both on `storeToken`.
- Acknowledge safety without a sweeper (revised after Unity's answer, 2026-11-05): the answer stays **200 granted**. Unity IAP
  5.x confirms after a 200: `consumeAsync` for consumables, `acknowledgePurchase` for subscriptions (Unity pins the product
  types in M1a), and an unconfirmed purchase comes back at the next store init and is resent (a replay, which acknowledges
  again). The one gap is a player who never reopens the app within 3 days, so a `transient` acknowledge is retried in the
  background, in process, a bounded number of times (3 attempts at about 10 s, 60 s and 5 min, never after shutdown starts);
  P4's durable sweeper replaces it.

### Contract 0.22.1 (descriptions only)

`POST /v1/purchases`: a hint or Miles
pack bought in a quantity other than 1 stays pending; sandbox purchases grant and are recorded `sandbox`. `.env` keys documented in
README, not in the contract.

### Tests (no network)

- Adapters take an injectable `fetch` (Google) or client / verifier factory (Apple). jsrsasign pinned exactly as a
  devDependency (not imported transitively) generates root, intermediate and leaf with Apple's marker OIDs
  (1.2.840.113635.100.6.2.1, 1.2.840.113635.100.6.11.1; confirm in the 3.1.0 source), validity covering `signedDate`; tests run
  the real `SignedDataVerifier` in SANDBOX / PRODUCTION with online checks off.
- Apple: fallback production → sandbox; not-found in both with and without a valid `jws`; every exception and API code above;
  bundle, product and transaction mismatches; revoked; consumable, Pass, other types; `retryAfter` seconds; abort; a foreign
  root → `transient`; cert hashes match the README.
- Google: fixtures from the official reference for both shapes and every state; the other-endpoint retry both ways (Pass id
  marked consumable and the reverse → `pending` through the real service); every HTTP status and reason; quantity; missing
  order id or completion time; token cache (two parallel calls → one exchange, a failed exchange retried, a 401 invalidates);
  acknowledge skip; the background acknowledge retry (bounded, stops at shutdown); another player sending the same subscription token after a
  renewal → 409.
- Config: every rule above on both sides, including a corrupt key file whose bytes never appear in the error.
- e2e: `STORE_VERIFIER=stores` (APP_ENV=test) with neither store set → 503 for both; the composite with a stubbed Google fetch
  grants through the real service.
- **Not proven by this wave:** a real store call. The first real sandbox purchase needs the owner's keys, a device build and a
  backend the device can reach with a real Firebase project; where that runs is a user decision (below).

### Monitoring (log-only until a host exists)

Structured events `purchase.verify` (store, environment, outcome and reason, Apple code or Google reason, latency, sandbox
fallback used), `purchase.acknowledge` (outcome) and `google.token.exchange` (failures). Alerts once hosted: any 401 / 403 from a
store, transient share above a threshold over 15 minutes, a Google purchase unacknowledged after 24 h, sandbox grants in
production beyond App Review.

### Open for the user

- Where the first real sandbox purchase runs: a local backend with the real Firebase project (an exception to "local uses only
  `demo-airplane-games`") on a LAN address the device reaches, or wait for hosting.
- ~~Store product ids~~ **Decided (user, 2026-11-06):** the current ids are final: `aa.hints.5`, `aa.hints.15`, `aa.miles.5000`,
  `aa.miles.25000`, `aa.firstclass.monthly`, `aa.firstclass.yearly` (this answers Unity Q4 for the backend; Unity to be told).
  Their catalog rows are still `demo: true` and must be flipped to live once the store products exist.
- ~~Play and Pub/Sub project~~ **Decided (user, 2026-11-06):** a separate Cloud project, `airplane-games-9fe1e`; service account
  `airplane-games-play-ac@airplane-games-9fe1e.iam.gserviceaccount.com`. Owner setup status in `docs/setup/store-credentials.md`.

### Ownership

| Who | Files |
|---|---|
| Lead, slice P2-0 (first) | `src/purchases/store-verifier.ts`, `fake-store-verifier.ts`, `none-store-verifier.ts`, `stores-verifier.ts`, `purchases.module.ts`, `purchases.service.ts`, `src/config/config.module.ts`, `test/config.test.ts`, `vitest.e2e.config.ts`, `.gitignore`, `.dockerignore`, `.env.example`, `Dockerfile` |
| Implementer A (Apple, after P2-0) | `src/purchases/apple-store-verifier.ts`, `certs/apple/*`, `test/apple-store-verifier.test.ts`, `package.json` + lockfile (`@apple/app-store-server-library` 3.1.0, devDependency jsrsasign, both exact) |
| Implementer B (Google, after P2-0) | `src/purchases/google-store-verifier.ts`, `test/google-store-verifier.test.ts`, `test/fixtures/google-play/*` |
| Lead (integration) | the e2e cases, the service's background acknowledge retry, `docs/openapi.yaml` 0.22.1, README, ARCHITECTURE, TASKS, `docs/setup/store-credentials.md`, messages to Unity |

Verification: `npm run typecheck`, `npm test`, `npm run test:e2e` from PowerShell, one full run; `nest build` + start with Apple
configured from a throwaway test key proves the import.

## Wave P-K: store credential check and going live with the keys (approved with changes, revised 2026-11-06)

Reviewed by devops-expert ("approve with changes"; all required changes folded in). User decisions 2026-11-06: product ids final;
Play project `airplane-games-9fe1e`; the first real sandbox purchase runs on the **dev server** (`dev.api.playairplanegames.com`,
APP_ENV=production, real Firebase project, settings in `/etc/aviation-arcade/backend-dev.env`, keys in `/etc/aviation-arcade/secrets/`);
the six Play products exist; iOS on dev may see live rows while Apple is unconfigured (iOS purchases stay pending, 503); keep a
local key copy in `Backend/secrets/`, locked down. Google first; Apple not started.

**K0. Adapter reason strings (tiny fix).** `TOKEN_LEVEL_REASONS` in `src/purchases/google-store-verifier.ts:44-49` names two strings
absent from Google's reference (`subscriptionPurchaseNoLongerAvailable`, `purchaseTokenDoesNotMatchProductId`). Replace them with
the documented ones (`subscriptionNoLongerAvailable` 410, `purchaseTokenMismatch` 400) per
developers.google.com/android-publisher/api-ref/rest/v3/purchases.subscriptionsv2 (fetched 2026-11-06), keep the rule "invalid only
when both endpoints say token-level", and update the ASSUMPTION test. Fails safe either way.

**K1. `scripts/stores-check.mjs`** (`npm run stores:check` locally; on the server run without a build, see K4).
- Store settings parsed by a new exported, side-effect-free `parseStoresEnv(env)` in `src/config/` that does the same trim and
  empty-to-undefined preprocessing as `loadConfig`, then `parseStoresConfig` + `importStoreKeys`: the server's own rules. The script
  exports `run(env, fetchImpl)`; `process.loadEnvFile(".env")` runs only in the entry point, never under tests.
- Refuses to run as root (`process.getuid?.() === 0`): a pass as root does not prove the app user can read the 0640 key.
- Locally it needs a real `FIREBASE_PROJECT_ID` passed inline for the check only (the store group is refused with a `demo-`
  project); `APP_ENV=test` as a workaround is refused by the script.
- **Google**, one line per step, explicit table (not the adapter's set):
  - token exchange: 200 = ok; anything else = **fail** with `error` / `error_description`.
  - access proof: `GET .../applications/{pkg}/oneTimeProducts` and `.../subscriptions` (Play Developer API monetization list
    reads). 200 = **pass**: Play access and the package are proven; also report whether each of the six catalog ids exists with the
    right type (one-time vs subscription; base plan active) and list missing or mistyped ids. 401/403 = **fail** with Google's
    reason (API not enabled, Play invite missing or not yet active). 404 `applicationNotFound` = **fail** (package). If listing is
    not permitted, print "Play access not proven by this check".
  - token probe: `productsv2` and `subscriptionsv2` for a made-up token. 400 `invalidValue`, 404 `notFound`, 410
    `purchaseTokenNoLongerValid` = **pass** (auth and API work, token unknown); 401/403 = **fail**; anything else = **inconclusive**
    (exit 1, reason printed).
- **Apple** (when configured): Get Transaction Info for a made-up **numeric** transaction id on production and sandbox, through the
  adapter's own client factory (named in the code; `SignalingAppStoreServerAPIClient` is not exported). 4040010 = **pass**; 4000006 =
  "auth ok, use a numeric id"; 401 (no body) = **fail** "JWT rejected (key, Key ID, Issuer ID or bundle id)". Does not exercise
  `APPLE_APP_APPLE_ID`, the root certificates or OCSP: the first real sandbox purchase does.
- Prints statuses, reason strings and product ids only: never a token, key, key contents, key path contents or JWT. Exit 0 only if
  every configured store passes; nothing configured = exit 1, "no request was sent".
- Tests (unit, fetch fake): pass, every fail and inconclusive mode, the missing/mistyped product report, root refusal, nothing printed
  that looks like a key or token, and **read-only proven**: the only calls are `POST https://oauth2.googleapis.com/token`, `GET`s to
  `androidpublisher.googleapis.com` and Apple `GET`s; no acknowledge, no DB module imported, no Pub/Sub.

**K2. Local key folder, hardened.** Allow a key file inside the repo only when all hold: its realpath is under the lexical
`realpath(repoRoot()) + sep + "secrets"`; `realpathSync(<repo>/secrets)` equals that path (the folder is not a symlink or junction);
`lstat` says it is a directory; and `APP_ENV !== "production"` (server keys live only in `/etc/aviation-arcade/secrets/`). Every
other rule of `readKeyFile` is unchanged, so a symlink inside `secrets/` pointing back into the repo stays refused. Tests: the
allowed case, `secrets` as a symlink/junction to `src/`, a symlink inside `secrets/` to a repo file, production refusal; ignore
behaviour: `git check-ignore -q secrets/probe.json` succeeds even with a nested `secrets/.gitignore` containing `!*`, and
`.dockerignore` has an exact `secrets` line with no later `!secrets`. **Owner, not this session:** add a deny rule so agents cannot
read `secrets/` (for example `permissions.deny: ["Read(./secrets/**)"]` in the user's Claude settings) and check whether the E:
backup clone copies the working tree (it would then hold a second copy of the key).

**K3. Catalog rows on dev (operator, after K4 passes; prod untouched).**
1. `GET /v1/admin/store/products` on dev: confirm none of the six ids exists (dev runs APP_ENV=production, so no demo rows can have
   been seeded). If one exists, stop and plan a fix; a demo row's id can never become live (`store-catalog.service.ts:132-157`).
2. Six `PUT /v1/admin/store/products/:productId` creates (no `version`, `demo: false`) with `kind` and `hints` / `miles` /
   `passPeriod` from `src/store/demo-products.ts`. Rollback: `POST /v1/admin/store/products/:productId/retire`.
3. Prod: no rows and `STORE_VERIFIER=none` stay as they are (a live row with `none` would leave paid purchases pending).

**K4. Server rollout (operator steps with the owner's sign-off; recorded in the setup guide).**
0. Prerequisites: the dev app is registered in pm2 (`server/README.md:136-145`), and `backend-deploy.sh dev` has deployed a commit
   containing P2-P3 and P-K.
1. Key: `install -o root -g aviation -m 0640 <uploaded tmp> /etc/aviation-arcade/secrets/google-play.json`, then `shred -u` the
   temp copy.
2. Check before editing anything, variables inline (they take priority over `--env-file`), as the app user, no build:
   `sudo runuser -u aviation -- env STORE_VERIFIER=stores STORE_ENABLED=google GOOGLE_PLAY_PACKAGE_NAME=com.airplane.games
   GOOGLE_PLAY_SERVICE_ACCOUNT_FILE=/etc/aviation-arcade/secrets/google-play.json node --env-file=/etc/aviation-arcade/backend-dev.env
   scripts/stores-check.mjs` from `/var/www/dev.api.playairplanegames.com`.
3. Back up the env file (`install -o root -g aviation -m 0640`), set the four lines in `backend-dev.env`, `apm2 restart
   aviation-backend-dev --update-env`, check readiness and the start-up line naming `google`; delete the backup once healthy.
   Never `export` store variables in the shell that runs pm2 (`--update-env` would copy them into the app).
4. Rollback: restore the backup, or set `STORE_VERIFIER=none` **and** comment out every `GOOGLE_PLAY_*` and `STORE_ENABLED` line
   (stray store settings stop the backend from booting, `config.module.ts:522-526`), then restart.
5. Rotation: new key in `airplane-games-9fe1e`, install, check, restart, delete the old key id in Cloud IAM, update the local
   `secrets/` copy.
6. Done when, after the first sandbox purchase: `purchase.verify outcome=valid environment=sandbox` (corrected 2026-12-17; paths now as in `docs/setup/store-credentials.md` "Hosted dev") and
   `purchase.acknowledge outcome=ok` in `apm2 logs`, the row in `GET /v1/admin/store/purchases`, and the order acknowledged in Play
   Console. (pm2 has no logrotate configured in `server/`; flagged to the server owner.)

Apple is added the same way later (`STORE_ENABLED=apple,google`, the `.p8` at `/etc/aviation-arcade/secrets/apple-iap.p8`).
Not in P-K: notifications (P4 needs the public HTTPS push endpoint), the acknowledge sweeper, refunds.

## Wave P-G: one Google subscription with two base plans (DROPPED 2026-11-06, kept for the record)

**Dropped (user, 2026-11-06).** Unity IAP 5.4.4 cannot buy a chosen base plan: its Google `LaunchBillingFlow` takes the first
subscription offer ("We currently only support 1 base plan", package source `Runtime/Stores/Android/GooglePlay/AAR/Models/BillingClient.cs`,
checked by the Unity session), so `aa.firstclass` with two base plans cannot be sold correctly. Ruling: Play gets two subscriptions
`aa.firstclass.monthly` and `aa.firstclass.yearly`, one auto-renewing base plan each, matching iOS and the catalog; `aa.firstclass` is
deactivated and never sold (its id stays used). No backend change. The draft below is not built.

User decision (2026-11-06): Google Play has **one** subscription `aa.firstclass` with two auto-renewing base plans `monthly` (P1M)
and `yearly` (P1Y), both ACTIVE; Google ids are permanent and the user keeps it. Apple has no base plans: iOS keeps two products
`aa.firstclass.monthly` and `aa.firstclass.yearly`. The four one-time ids are the same on both stores.

### What the code assumes today

- One id for both stores: `store_products.product_id` is the PK ("the same id in the App Store and Google Play",
  `src/db/schema.ts:1066-1074`); `store_transactions.product_id` and `store_subscriptions.product_id` FK to it.
- Lookup by the client's id before any store call (`src/store/catalog.ts:14-17`, `purchases.service.ts:85-88`); verified product must
  equal the body's, else 422 (`:101`); grant re-reads by `transaction.productId` (`:141`).
- The grant already stores the catalog id (`purchase-grant.ts:57, :113`).
- Google adapter keeps the line item whose `productId === reference.productId` (`google-store-verifier.ts:209-211`); `offerDetails.basePlanId`
  is not read; ⚠️ the subscription acknowledge uses `transaction.productId` in its path (`:109-114`), so `VerifiedTransaction.productId`
  must stay the **Google** id.
- `stores-check` expects the six catalog ids, Pass ids as Play subscriptions (`stores-check.ts:44-45, 195-220`).
- Setup guide `docs/setup/store-credentials.md:62` still says to create Play subscriptions `aa.firstclass.monthly` / `.yearly`.

### Decisions (recommended)

**D1. Catalog: a nullable Google mapping on the existing Pass rows.** Catalog id stays the PK and is the Apple id. Columns
`google_product_id text NULL`, `google_base_plan_id text NULL`; rule CHECK: both null, or `kind = 'first_class_pass'` and both set;
pattern CHECKs (product: the catalog pattern; base plan `^[a-z0-9][a-z0-9-]{0,62}$`, verify against Play's rules);
`UNIQUE (google_product_id, google_base_plan_id)` (`store_products_google_plan`). Effective Google identity: consumable = its own id,
no base plan; mapped Pass = the mapping; unmapped Pass = not sold on Google. **Set once**: null → value allowed by an edit; changing
or clearing is 422 (renewals keep resolving; a past transaction's Google id stays derivable). Rejected: per-store rows (changes the PK
two FKs, entitlements, staff filters and audit use); a consumable override (ids are equal today).

**D2. Android sends the Google product id the purchase carries** (`aa.firstclass` for the Pass; one-time ids unchanged). No body
schema change, no base plan in the body: an unfinished purchase replayed at store init does not carry its base plan (⚠️ verify against
the current Billing Library reference), and the server trusts only the verified answer. `PurchasesService.submit`:
1. Candidates (`findStoreCandidates(db, store, productId)`): Apple = row with that `product_id`; Google = rows whose effective Google id
   equals it. Sellable only; none → pending before any store call.
2. Mixed kinds among candidates (staff error; Play forbids a shared id) → pending + error log.
3. Verify with `{ kind }`, reference unchanged; `transaction.productId` stays the store id (acknowledge path).
4. `transaction.productId !== reference.productId` → 422 (unchanged).
5. Match the row whose effective identity equals (`transaction.productId`, `transaction.basePlanId`); none (unknown base plan, unmapped
   Pass, base plan on a consumable) → **200 pending**, nothing written or acknowledged, error log naming the base plan.
6. Grant with the matched row's catalog id (re-read by catalog id under the lock; kind guards unchanged).
Effects: on Google the catalog id `aa.firstclass.monthly` is pending before any store call; Apple unchanged. ⚠️ A Google Pass on a base
plan with no row stays unacknowledged and Google refunds it after 3 days (today's rule for unknown products): staff create the row before
activating a new base plan.

**D3. `GET /v1/store/products` gains `google: { productId, basePlanId? }`** when sold on Google (consumables: same id; mapped Passes:
`aa.firstclass` + base plan; absent for an unmapped Pass). The Apple id is always `productId`.

**D4. Period and expiry.** Period from the row (selected by the verified base plan); expiry from the store's `lineItems[].expiryTime` as
today. ASSUMPTION test: a renewal on one token whose base plan changed grants under the row its base plan maps to; the subscription row
keeps its first `product_id`; `first_class_until` = MAX. ⚠️ Unity must not offer monthly↔yearly switching before P4.

**D5. Migration `0025_store_google_base_plans`** (generated; second generate no changes) plus a hand-appended backfill for demo rows only
(`... WHERE product_id = 'aa.firstclass.monthly' AND demo AND google_product_id IS NULL`, likewise yearly; dev and prod have no demo rows).
Rule CHECK in `RULE_CHECKS`. Admin PUT strict body adds `googleSubscription: { productId, basePlanId }` optional: 400 on pattern; 422 on a
consumable; create omitted = null; edit omitted = keep; value → other value 422; duplicate pair 422 (pre-check + residual 23505 on
`store_products_google_plan`). Audit: create detail and edit diff carry `googleSubscription`; no new action. Views: `AdminStoreProduct`
gains `googleSubscription | null`; `StoreProduct` gains `google`; staff purchases and entitlements unchanged (catalog id). **openapi 0.27.0**
with a changelog (`google`, `googleSubscription`, the `StoreProductId` and `StorePurchaseGoogleRequest.productId` wording, the new pending
case, catalog ids in responses). No new route or error code.

**D6. stores-check:** expected Google ids derived through the effective identity: the four one-time products, and subscription
`aa.firstclass` with base plans `monthly` and `yearly` each ACTIVE (WARN on a missing or non-ACTIVE plan, wrong type, optional billing
period ≠ `passPeriod`). WARNs keep exit 0.

**D7. Unity** (brief below). **D8. Dev catalog (K3):** the two Pass PUTs add `googleSubscription`; `DEMO_PRODUCTS` gains the mappings.

### Slices and ownership

| Slice | Files |
|---|---|
| G1 schema + catalog (first) | `src/db/schema.ts`, `drizzle/0025_*`, `src/store/catalog.ts`, `demo-products.ts`, `store-admin.controller.ts`, `store-catalog.service.ts`, `test/store-helpers.ts`, `test/schema-parity.ts`, store catalog / schema / products tests |
| G2 purchase path (after G1) | `src/purchases/store-verifier.ts` (`basePlanId` on `VerifiedTransaction`), `google-store-verifier.ts` (read `offerDetails.basePlanId`; missing on a subscription → transient), Apple/none (null), `fake-store-verifier.ts` (optional `~<basePlanId>`), `purchases.service.ts`, purchases and adapter tests, Google fixtures |
| G3 stores-check (after G1, parallel with G2) | `src/purchases/stores-check.ts`, its test |
| Lead | openapi 0.27.0 + parity test, setup guide, ARCHITECTURE, TASKS, README, messages to Unity and the website |

### Tests (summary)

Schema refusals and the unique pair; catalog create/edit/set-once/duplicate/consumable refusal; listed `google`; adapter parses
`basePlanId` (ASSUMPTION: `offerDetails.basePlanId` is the field, confirmed by the first sandbox purchase), missing base plan transient,
acknowledge path uses `aa.firstclass`; purchases (fake): Google `aa.firstclass~monthly` grants `aa.firstclass.monthly` (and yearly),
unknown base plan pending with nothing written, Google catalog id pending without a verifier call, Apple unchanged, unmapped Pass pending,
mixed kinds pending; renewal-with-changed-plan ASSUMPTION; stores-check plan cases.

### Not built

Per-store rows; consumable override; Apple mapping column; base plan in the POST body; Google ids on transactions or staff views; a
platform query; plan changes, linked tokens, deferred replacement (P4).

### ⚠️ Open points for the gate

- Unity IAP 5.4.4 must be able to buy a chosen base plan (offer token) of one subscription; if not, Android Pass purchase is blocked
  client-side regardless of this wave. Unity to confirm first.
- New base-plan mismatch is 200 pending, while a Google line-item mismatch stays 503 transient.
- `storePurchase.productId` (catalog id) differs from the id Android sent for the Pass.
- The website's catalog desk must learn `googleSubscription` to create Passes (edits keep working).

### Brief for Unity (API 0.27.0)

1. Google: the Pass is one subscription `aa.firstclass` with base plans `monthly` and `yearly`; iOS keeps `aa.firstclass.monthly` /
   `.yearly`; hints and Miles keep one id.
2. `GET /v1/store/products` gives `google: { productId, basePlanId? }`; absent = not on Android. iOS buys `productId`; Android buys
   `google.productId` with the offer of `google.basePlanId`. Please confirm IAP 5.x can buy a chosen base plan.
3. `POST /v1/purchases` on Google: `productId` = the id the Play purchase carries (`aa.firstclass`), never `aa.firstclass.monthly`.
4. `storePurchase.productId` and entitlements `productId` are always the catalog id.
5. New pending case: a base plan the catalog does not know.
6. No in-app monthly↔yearly switching before P4.


## Next waves

P-E Miles packs (monetization U11, built) → P2 Apple adapter (`@apple/app-store-server-library`, sandbox key) → P3 Google adapter (+ acknowledge sweeper) → P4 ASSN v2 /
RTDN, refunds (hint clawback clamped at 0, D6; Miles-pack clawback of unspent Miles only, R5), grace/expiry, Get Notification History → ads + Pass hint grants (brief) →
P5 SP boosts → final store ids replace the demo rows.
