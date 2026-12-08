# Store lifecycle: notifications, acknowledge sweeper, refunds (T33, T34, T35)

Branch `claude/store-refunds-t33-t35-297785`, from `main` a1f0f06 (API 0.46.0, migration 0041). SRS: MG-IAP-06, SH-05.
Research facts (Apple/Google docs, library versions): `side-session-notes/.../store-notifications-research.md`.

**Provisional numbers (rebase renumbers them):** API `0.4x.0 (provisional)`, migration `00NN_store_lifecycle`, route count +2 in
`test/api.test.ts`. `main` is building T14 (0.47.0, 0042), T30 and more; do not guess a number. The openapi changelog entry is one
self-contained block; store code lives in new files.

## Rulings in force (no new ruling needed)

- **MP-3 / R5 (2026-11-05, again 2026-12-01):** a refunded Miles pack takes back only the Miles still held, never below 0.
  Clawback = `min(granted_miles, players.miles)` read under the player lock. Spent Miles (including Miles turned into hints) are
  not taken. The store refunds the money regardless.
- **Hint pack refund:** purchases plan line 739 ("hint clawback clamped at 0, D6"): same `min(granted_hints, players.hints)` rule.
  Flagged to the user as an inference from that line, see Open rulings.
- **Pass refund / revoke:** revoke the chain's Pass time. Staff pass grants stay (`GREATEST(subscriptions, grants)`, staff-grants B7).
- No SP boosts (OI-24). Bought Miles never touched SP, so nothing else is reversed.

## Design

### Shared lifecycle core (new `src/store/lifecycle/`)

`store-lifecycle.service.ts` is the single place that applies a store event to a player. Both receivers, the catch-up sweeps and
tests call it. Input is a normalized event, never raw store JSON:

```
LifecycleEvent =
  | { kind: "subscription_state"; store; originalRef; status; expiresAt; eventAt }   // renew, grace, hold, expire
  | { kind: "refund"; store; transactionRef; originalRef: string|null; productKind?; eventAt; source }  // refund / revoke / voided
  | { kind: "refund_reversed"; store; originalRef; expiresAt; eventAt }
```

`apply(event)`: look up the owner (`store_subscriptions` by `(store, originalRef)`, or `store_transactions` by `(store, transactionRef)`);
unknown reference returns `unknown` (acknowledged 200, logged; the app's own `POST /v1/purchases` creates rows, a notification never
grants). Then ONE `PlayerBalance.update(principal, fn)` (player row locked first), inside which:

- `subscription_state`: update the chain row (new writer fn `applySubscriptionState` in `src/purchases/purchase-grant.ts`: the
  guard test allows only that file to write `store_*`), then `recomputeFirstClassUntil`, `change: { firstClassUntil }`. Rules: a
  `revoked` chain is sticky except for `refund_reversed`; `expires_at` never moves backwards on `active`/`grace` events (GREATEST,
  as `claimSubscription`); an expiry event whose `expiresAt` is earlier than the row's `expires_at` is stale and ignored (content
  ordering, no clock). `status` goes only to a value in the existing CHECK.
- `refund` of a Pass chain: status `revoked`, recompute (`expires_at` kept as history; recompute reads only `active|grace`).
- `refund` of a consumable (`miles_pack` / `hint_pack`): new writer `recordRefund` (below). Idempotent per `(store, transaction_ref)`.

### Refund record and clawback (T35)

New append-only table `store_refunds` (same 0027-style triggers: UPDATE/TRUNCATE refused, DELETE only by the `players` cascade):
`id`, `store`, `transaction_ref`, `player_id` FK cascade, `product_id`, `kind`, `granted` (int), `clawed` (int, 0 ≤ clawed ≤ granted),
`source` (`apple_notification | google_rtdn | google_voided | apple_catchup`), `refunded_at`, `created_at`; UNIQUE `(store, transaction_ref)`.
`shortfall = granted − clawed` is derivable (spent Miles; recorded for audit, not collected).

`recordRefund(tx, locked, …)`: insert into `store_refunds` ON CONFLICT DO NOTHING; a conflict is a replay and writes nothing. Else
`claw = min(granted, locked.player.miles)`; a posting `{account:"miles", kind:"store_refund", ref:"<store>:<ref>", delta:-claw}` through
`PlayerBalance.update` (zero is skipped by the module). The row and the posting commit in the same transaction. Hints: kind
`store_refund` on `hint_ledger`. Ledger CHECK lists, `ledger-kinds.ts` and `schema-parity` tests change together (migration).
Audit: `admin_audit` action `store_refund` (actor `store:<source>`, detail `{store, productKind, granted, clawed, shortfall}`; no token,
no ref). `admin_audit_action_check` is extended by the migration; `AdminAuditAction` type updated.

### T33 Apple (new `src/store/apple-notifications.ts`, `src/store/apple-notifications.controller.ts`)

- `POST /v1/store/notifications/apple`, `@Public()`, `@SkipClientVersion()`, strict body `{ signedPayload: string ≤ 65536 }`.
- Decoder port `AppleNotificationDecoder.decode(signedPayload): Promise<DecodedAppleNotification | null>`; default impl wraps
  `SignedDataVerifier.verifyAndDecodeNotification`, then `verifyAndDecodeTransaction` / `verifyAndDecodeRenewalInfo` on the nested JWS.
  Built from the same config and root certs as `AppleStoreVerifier` (export `defaultRootCertificates`; one verifier per environment,
  environment chosen by trying production then sandbox, as the verifier does). A bad signature or wrong bundle id is 400
  `invalid_request`, never retried by Apple. A decoder failure that is ours (certificate load, OCSP, network) is 503.
- Idempotency: table `store_notifications` (`store`, `notification_id`, `type`, `subtype`, `received_at`; UNIQUE `(store, notification_id)`,
  prune after 90 days by the worker). The id is inserted inside the SAME transaction as the effects (`apply` takes an optional
  `notificationId` the transaction writes first), so a crash leaves no id without its effect and a replay is a no-op. A notification for
  an unknown reference still records the id (it is not an error and must not be retried forever).
- Mapping (library enum names): `SUBSCRIBED`, `DID_RENEW`, `OFFER_REDEEMED`, `RENEWAL_EXTENDED`/`RENEWAL_EXTENSION` → state `active`, expires
  from `transactionInfo.expiresDate`; `DID_FAIL_TO_RENEW` + subtype `GRACE_PERIOD` → `grace` until `renewalInfo.gracePeriodExpiresDate`,
  without subtype → `billing_retry`; `GRACE_PERIOD_EXPIRED` → `billing_retry`; `EXPIRED` → `expired`; `REFUND` and `REVOKE` → refund event
  (Pass: revoke; consumable: clawback); `REFUND_REVERSED` → `refund_reversed` (Pass only: back to `active` with the transaction's
  expiry; a consumable reversal is logged and not re-credited, see Open rulings); `CONSUMPTION_REQUEST`, `REFUND_DECLINED`,
  `DID_CHANGE_RENEWAL_*`, `PRICE_INCREASE`, `TEST`, others → ignored and recorded. The product kind of a consumable refund comes from our
  own `store_transactions` row, never from the payload.
- Ownership check: the JWS `appAccountToken`, when present, must match the owner's commerce token (as `PurchasesService.grant` does);
  a mismatch is ignored and logged.
- **Catch-up:** `AppleCatchUp.run(since)` pages `getNotificationHistory` (window ≤ the last 7 days, `onlyFailures: true`, `paginationToken`
  until `hasMore` false), feeding every `signedPayload` through the same handler; idempotent by `notificationUUID`. Run hourly by the
  worker, per configured environment. Needs the existing API key.

### T34 Google (new `src/store/google-rtdn.ts`, `src/store/google-rtdn.controller.ts`, edits to `src/purchases/google-store-verifier.ts`)

- `POST /v1/store/notifications/google`, `@Public()`, `@SkipClientVersion()`. Push auth: `Authorization: Bearer <OIDC JWT>`, checked with
  `jose` `createRemoteJWKSet(https://www.googleapis.com/oauth2/v3/certs)` + `jwtVerify`: issuer `https://accounts.google.com`, audience =
  `GOOGLE_PUBSUB_AUDIENCE`, `email_verified === true`, `email === GOOGLE_PUBSUB_PUSH_SERVICE_ACCOUNT`. Failure is 401 (Pub/Sub retries and
  alerts; never process). Unset settings with `STORE_VERIFIER=stores` and Google configured: the route answers 503 and boot logs a warning
  (not a boot refusal, so a host can go live with purchases before RTDN is wired). Strict body `{message:{data,messageId,publishTime?,attributes?},subscription?}`.
- Dedup per `messageId` in `store_notifications` (same transaction rule as Apple). Decode base64 JSON; require `packageName` equal to config.
  `testNotification` → 200. RTDN is only a signal: **always re-read** the purchase.
- `subscriptionNotification` (types 1..13, 17..20 all → re-read `subscriptionsv2.get` by `purchaseToken`; the new `GoogleStoreVerifier.readSubscription`
  returns `{ state, expiresAt, acknowledged, linkedPurchaseToken, productId }`). Map: `ACTIVE`/`CANCELED` → `active` with the line-item expiry;
  `IN_GRACE_PERIOD` → `grace`; `ON_HOLD`/`PAUSED` → `on_hold`; `EXPIRED` → `expired`; `PENDING*` → ignore. A token with no `store_subscriptions` row is
  ignored (logged); a replaced chain (`linkedPurchaseToken` row found) has its old chain set `expired`, and the new token enters through the
  app's `POST /v1/purchases` (P4 linked-token decision recorded here: **no automatic chain creation from a notification**).
- `voidedPurchaseNotification` (`productType` 1 subscription, 2 one-time) → refund event: subscription → revoke chain by token; one-time →
  clawback by `transaction_ref = purchaseToken`. `oneTimeProductNotification` → ignored (grant is the app's job; the sweeper covers acknowledge).
- **Backstop:** hourly `purchases.voidedpurchases.list` (last 30 days max, `startTime` = last run − overlap, `maxResults`, `token` paging) feeding
  the same refund path, idempotent through `store_refunds` / the chain status.
- **Acknowledge sweeper (durable):** table `store_ack_queue` (`store` = google, `purchase_token`, `product_id`, `kind`, `subscription` bool,
  `created_at`, `next_attempt_at`, `attempts`; PK `(store, purchase_token)`; player-less, no PII; deleted on success and by retention).
  `claimTransaction`'s caller (the grant) inserts a row in the grant transaction when `store = google && acknowledged !== true`; the
  inline acknowledge after commit deletes it on success; the old in-memory retry chain in `PurchasesService` is **removed** (the
  sweeper replaces it, as its own comment says). The worker tick claims due rows with `FOR UPDATE SKIP LOCKED`, pushes `next_attempt_at`
  forward (backoff 1, 2, 5, 15 min, capped 15 min) in the claim, calls `verifier.acknowledge` outside any transaction, deletes on ok. A
  row older than 48 h logs at error level every attempt (Google auto-refunds an unacknowledged purchase after 3 days). A row whose
  purchase is gone (404/410 reason) is dropped with a warn.

### Worker (new `src/store/store-lifecycle-worker.ts`)

Copy the lifecycle of `ContactWorker`: `autoStart` off under `APP_ENV=test`, `DrainState`, jittered timer, `run()` callable by tests,
inflight awaited on destroy. Each tick: acknowledge sweep (every tick, 60 s); hourly: Apple history catch-up, Google voided sweep,
notification-id retention (90 days). A store without a configured adapter skips its parts. No cloud calls in tests (fake clients).

### Config / env (`src/config/config.module.ts`, `.env.example`)

New optional: `GOOGLE_PUBSUB_AUDIENCE`, `GOOGLE_PUBSUB_PUSH_SERVICE_ACCOUNT`. Apple needs none (key and root certs exist). `config.google`
gains `pubsub?: { audience; serviceAccount }`. Both given or neither.

### Contract (`docs/openapi.yaml`)

Replace the two `x-planned` stubs with built routes (server-to-server, `security: []`, responses 200 `{}`, 400, 401 (Google), 503). No
new app-facing fields. `contracts/` is regenerated and the diff reported. Changelog: one block.

### Tests

- Unit: mapping tables (every Apple type/subtype, every Google state), clawback maths (unspent, partly spent, fully spent, zero balance, hints),
  stale-expiry guard, revoked stickiness, idempotency, OIDC check with a locally generated key pair (`jose` + injected JWKS getter),
  sweeper claim/backoff with an injected clock/DB time, guard test additions (`store_refunds`, `store_notifications`, `store_ack_queue`
  writers allowed only in the named files), `schema-parity` for the new CHECKs.
- e2e (own test DB): signed fixtures use a fake decoder that accepts the unsigned fixture, so e2e proves routing, strict schema, idempotency,
  concurrency (two identical notifications in parallel apply once), refund of a spent and an unspent Miles pack (balance floor 0, ledger row,
  audit row, `players.version` +1, mirror enqueue), Pass refund keeping a staff grant, Google push with a locally signed OIDC token and a fake
  Play client, sweeper acknowledging after a failed inline attempt and after a simulated restart. **Not proven:** real Apple JWS chain
  verification (library) and real Pub/Sub delivery; both need the manual steps below.

## Slices and file ownership

| Slice | Owner files |
|---|---|
| S1 schema | `src/db/schema.ts`, `src/db/enums.ts`, `src/balance/ledger-kinds.ts`, `drizzle/00NN_store_lifecycle.sql` + meta (generated), `test/schema-parity*.ts`, `test/balance-guard.test.ts` |
| S2 core + refund | `src/purchases/purchase-grant.ts`, `src/store/lifecycle/*`, `src/purchases/purchases.service.ts` (queue row, retry chain removed), unit tests |
| S3 Apple | `src/store/apple-notifications*.ts`, `src/purchases/apple-store-verifier.ts` (export roots, history client), tests |
| S4 Google | `src/store/google-rtdn*.ts`, `src/purchases/google-store-verifier.ts`, config, tests |
| S5 worker + module + e2e | `src/store/store-lifecycle-worker.ts`, `src/store/store.module.ts` / `purchases.module.ts` wiring, `test/*.e2e.test.ts` |
| Docs (Haiku) | `docs/openapi.yaml` stubs to routes, `docs/TASKS.md` rows, `docs/ARCHITECTURE.md` purchases, README env list, `.env.example` |

S1 first (everything depends on it); S3 and S4 in parallel after S2.

## Cloud steps for the user (not done here)

Apple: App Store Connect → App → App Information → App Store Server Notifications: set the Production and Sandbox URL to
`https://<api host>/v1/store/notifications/apple`, version 2; send a test notification (Request a Test Notification API). Google: create the
Pub/Sub topic, grant `google-play-developer-notifications@system.gserviceaccount.com` publisher on it, create a **push** subscription to
`https://<api host>/v1/store/notifications/google` with OIDC authentication (a dedicated service account, the audience string), set
Play Console → Monetization setup → Real-time developer notifications to the topic, send a test notification; give the Play service account
the "View financial data" and "Manage orders" permissions (voided purchases, refunds). Set `GOOGLE_PUBSUB_AUDIENCE` and
`GOOGLE_PUBSUB_PUSH_SERVICE_ACCOUNT` on the host.

## Open rulings (flagged, not decided here)

1. Hint pack refund rule (clawback up to the held hints) is inferred from purchases-plan line 739; Josh/user to confirm.
2. `REFUND_REVERSED` on a consumable: not re-credited (conservative); a re-credit would need a ruling.
3. Partial spend after a refund of a Pass: nothing to claw; only Pass time is revoked.

## Gate amendments (binding; they override the text above where they differ)

Plan gate 2026-12-08: senior-lead, backend-expert, devops-expert (all Sonnet): approve with fixes. Research: `store-notifications-research.md` in the shared notes.

**Schema and numbering**
- S1 edits `schema.ts` / `ledger-kinds.ts` / types only and generates the migration with `npm run db:generate` (drizzle-kit numbers it); hand-appended
  triggers (0027 pattern: `append_only_player_rows`, `append_only_refuse`) go last. On the rebase the migration is **regenerated** against current `main`,
  never hand-renumbered; same for API version, route count (+2) and `contracts/`. The migration drops and re-adds `miles_ledger_kind_check`,
  `hint_ledger_kind_check`, `admin_audit_action_check` (all gain `store_refund`); `AdminAuditAction`, the openapi audit enum and `audit-read.ts` PROJECTIONS follow.
- New tables, all with store/kind/source CHECKs, `0 <= clawed <= granted`, indexes on `received_at` / `next_attempt_at`:
  `store_refunds` (append-only), `store_notifications` (idempotency, pruned 90 d), `store_ack_queue` (google only, `attempts >= 0`), `store_sweep_state`
  (`job`, `last_success_at`, `lease_until`; leases by DB time so several instances do not repeat hourly jobs).
- The audit row has `target = player principal`, is written in the same transaction, and never holds a token or ref.
- `balance-guard.test.ts`: add the new tables to the regex and allowlist with exact writer files (refund, notification-id, ack-queue inserts, sweep-state in
  `purchase-grant.ts`; the sweeper claim/delete in `src/store/store-ack-queue.ts`), plus raw-SQL and drizzle fixtures. Ledger postings still go through `PlayerBalance`.

**Events and ordering**
- Google voided/refund events are never trusted from the push: confirm against Play first (productsv2 `CANCELLED` / `refundableQuantity` 0, or subscriptionsv2 /
  the voided list entry) **before** the transaction; amounts and player come only from our rows. A failed re-read is 503 and records no id.
- A refund/revoke for a reference we have not seen and that has no `store_claims` tombstone is **not** recorded: 503 while the event is under 1 h old (the
  store retries), then 200; hourly catch-up can replay it. A tombstoned reference (deleted account) is dropped with 200.
- Pass chain revoke only if the refunded period's expiry (Apple `expiresDate`; Google order vs `latestSuccessfulOrderId`) is >= the row's `expires_at`; else log and ignore.
- Stale rule for **every** non-refund state event: ignore if its period expiry (transaction `expiresDate`, not the grace end) is strictly below `expires_at`.
  `revoked` is left only by an event or claim whose expiry is greater than `expires_at` (the app's claim obeys the same rule; test refund then resubscribe, refund then late
  old renewal) or by `refund_reversed` on a currently revoked row. Drop the "set old chain expired from linkedPurchaseToken" idea.
- Apple payload environment must equal the owner row's `environment`, else ignored. Apple ownership uses `appAccountToken` as in the grant.
- Zero clawback: write `store_refunds` and the audit row, but no `change`, so `players.version` does not move. Pass refund carries `change.firstClassUntil` only if it differs.
- Notification-id insert is the first write inside the `PlayerBalance.update` callback (0 rows = replay, no effect); on the no-owner path it is a standalone insert
  under the tombstone rule above; a test proves a throw after the insert leaves no id row.

**Apple**: own route reader `express.json({limit:"128kb"})` ahead of the global 16 kb parser (test ~40 KB; Google stays 16 kb, token checked before the body is read).
`INVALID_APP_IDENTIFIER` and retryable failures are 503 (ours); only a bad signature, chain or environment is 400. Cheap structural JWS check before verification.
Unknown types ack + log. Catch-up uses `onlyFailures`, 20 per page, window within 7 days (sandbox history is 30 days).
**Google**: `algorithms:["RS256"]`, small `clockTolerance`, issuers `https://accounts.google.com` and `accounts.google.com`, email compared exactly plus `email_verified`,
JWKS fetch failure is 503; the notification has no `subscriptionId` (product from our row); voided list uses `voidedTimeMillis`, `type=1` with orderId matching, no
`includeQuotaSuspended`, quota 30 per 30 s so page with a pause.

**Acknowledge queue**: add `acknowledgeToken({productId, token, subscription})` to the `StoreVerifier` port and the Fake, None and Stores verifiers. The queue insert (first
`next_attempt_at` ~2 min out, `ON CONFLICT DO NOTHING`) is in `purchase-grant.ts` inside the grant transaction, and **only then** is the in-memory retry chain removed (S5 rewrites
the tests that use `acknowledgeRetryDelaysMs` / `pendingAcknowledgeRetries`). Claim: one `UPDATE ... WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED)` with `attempts + 1` and a pushed
`next_attempt_at`; two-worker test. The token is never logged (12-hex hash only).

**Ops**: both routes get their own rate bucket (not the shared public one, not `/v1/internal`, not loopback-only); a global cap on concurrent Apple decodes. `STORE_NOTIFICATIONS`
(`on` default | `off`) makes the routes 503 and skips the catch-up parts; the ack sweeper stays on. The fake Apple decoder cannot be registered when `APP_ENV=production` or the Firebase project
is not `demo-`. `GOOGLE_PUBSUB_AUDIENCE` + `GOOGLE_PUBSUB_PUSH_SERVICE_ACCOUNT`: both or neither, only with `STORE_VERIFIER=stores`; not secrets. Worker: single-flight, each hourly part in its own
try/catch, every outbound call bounded under the process kill timeout, tick summary log (claimed/acked/failed/queue depth/oldest age), no tokens or payloads in logs, outcome logs
`{store,type,subtype,outcome,notificationIdHash,durationMs}`. Re-reads happen before the transaction. Needs `TRUST_PROXY=1` on the hosts.
`config.module.ts` and `.env.example` belong to the Google slice (S4) only; module wiring and `docs/TASKS.md` to S5 / the lead only.

**Cloud steps (replace the section above)**: URLs are `https://api.playairplanegames.com/api/v1/store/notifications/{apple,google}` and the `dev.api.` equivalents (nginx strips `/api`). Apple: Production URL
to prod, Sandbox URL to `dev.api` (or prod if prod should take sandbox: user's call); version 2; Request a Test Notification. Google: enable the Pub/Sub API (project choice: user's call, default `airplane-games-9fe1e`);
topic; publisher grant to `google-play-developer-notifications@system.gserviceaccount.com`; a role-less push service account; Pub/Sub service agent gets Service Account Token Creator on it; push
subscription with OIDC auth (that account + audience), ack deadline 30-60 s, exponential retry policy, dead-letter topic; Play Console RTDN topic (confirm the current menu name that day) and the Play service
account permissions; set the two env vars, `TRUST_PROXY=1`, restart; dev first, then prod. Verify the Apple and Google steps against current docs on the day.
Rollback: `STORE_NOTIFICATIONS=off`, clear Apple URLs, pause the subscription (Pub/Sub keeps messages 7 days; dedup makes replay safe); the migration is additive, but after removing the in-memory chain a rollback to old code strands `store_ack_queue` rows (Google refunds unacknowledged purchases at 3 days): drain or inspect first.
`server/README.md` change goes out as a brief, not an edit.

**Open rulings / user questions**: hint pack clawback rule; no re-credit on a reversed consumable refund; Pub/Sub project; whether prod takes Apple sandbox; kill-switch setting.
