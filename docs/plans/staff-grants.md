# Plan: staff grants (rank T11, Pass T12), migration 0038, API 0.43.0

Status: **proposed, rulings in, awaiting the plan gate** (2026-12-08). Final scope item 7a; rows AD-USR-02 and AD-USR-05; OI-25, B5.
Two staff-only routes under `/v1/admin/players/{principal}/grants/`. Each is an append-only grant row with a required reason. Each runs in
`PlayerBalance.update`, bumps `players.version` and writes one `admin_audit` row naming the staff member. Nothing is edited in place.

## User rulings (2026-12-08)

- **G1 A rank grant credits Status Points up to the target rank's threshold** (Option A). Rank stays derived (`certifiedRankFor(sp)`).
  `src/rules/` and Unity are untouched.
- **G2 A Pass grant takes an absolute `endsAt`.** It must be after now and after the current `first_class_until` (when that is in the
  future), else 409. A grant can never shorten a paid window, and a replay cannot stack.
- **G3 There is no maximum horizon on `endsAt`.**
- **G4 Guests may get rank grants but not Pass grants.** A guest target for a Pass grant is 409 `account_required`.

## What the code says today

- **Rank is derived, never stored.** `players.status_points` holds the lifetime total. `certifiedRankFor` maps it through
  `RANK_THRESHOLDS`. `players.active_rank` is either null (follow Certified) or dialled down. No certification state exists.
- **Status Points have no ledger.** `rounds.sp_awarded` is the record. `PlayerBalance.update` accepts `change.statusPoints >= 0`.
- **Field Awards and Trip counters never read SP.** They come from `player_counters`, Cards and Rounds, so a grant earns neither.
- **`first_class_until` is derived.** Its only writer is `purchases.service.ts:204`: `recomputeFirstClassUntil()` = the max `expires_at`
  over active or grace store subscriptions. A grant written straight into the column would be erased by the next purchase.
- **Guards.** `test/balance-guard.test.ts` forbids writes to `players` and the ledgers outside `src/balance`. Admin per-principal routes
  use `AccountPrincipalPipe` (`src/store/store-purchases-admin.controller.ts`). Audit rows are written as in `role-store.ts`.

## Decisions

- **D1 Rank grant (G1).**
  - `delta = RANK_THRESHOLDS[target] - player.statusPoints`, so SP lands exactly on the threshold.
  - Rounds, counters, Cards, the day log, Logbook, `logbook_version` and `active_rank` are untouched.
  - No promotion event is made; the next Round computes `promotedFrom` from the SP it finds then.
  - A target at or below the current Certified Rank is 409 `rank_not_higher`: nothing is written and the version does not move. This is
    decided under the player lock.
  - `trainee` is not grantable.
- **D2 Table `rank_grants`, append-only.** Columns: `id`, `player_id` (FK, cascade), `from_rank`, `to_rank`, `sp_delta`, `reason`,
  `actor`, `created_at`. The writer is `src/balance/rank-grant.ts`, and the table goes in the balance guard's `PROTECTED` list.
- **D3 Pass grant (G2, G3).** `endsAt` is ISO-8601 with an offset, strictly after the database `now` and strictly after a future
  `first_class_until`.
- **D4 Table `pass_grants`, append-only.** Columns: `id`, `player_id` (FK, cascade), `ends_at`, `previous_until`, `reason`, `actor`,
  `created_at`.
  - `recomputeFirstClassUntil` (`src/purchases/purchase-grant.ts`) returns the greater of the subscription max and the max of
    `pass_grants.ends_at`, so a later purchase keeps the grant.
  - There is still one window per principal (MG-FCP-12), and `GET /v1/me/entitlements` is unchanged; `productId` is null when only a grant
    holds the window.
  - Revocation is out of scope: nothing is built for it, and it is noted in TASKS.
- **D5 No `Idempotency-Key`.** Both routes are idempotent by state: a replay is 409 (`rank_not_higher` / `pass_not_extended`).
- **D6 Reason and audit.**
  - `reason` is 1-500 characters after trim and lives in the grant row.
  - Audit `detail` holds ids, ranks, the SP delta, `endsAt` and `reasonLength`, never the reason text.
  - `actor` is the staff principal; `target` is the player.
- **D7 Errors.**
  - The body shape (unknown key, wrong type, bad rank id) is 400 `invalid_request`.
  - A missing or blank reason is 422 `reason_required`; a reason over 500 characters is 422 `reason_invalid`.
  - A missing `endsAt` is 422 `end_date_required`; a past one is 422 `end_date_not_future`. Missing fields are 422, not 400, per the T11/T12
    acceptance text.
- **D8** No "promoted" moment is surfaced to the game (the game reads the new rank from Progress).
- **D9 Cookie sessions.** Follow the existing convention for admin writes: if other admin POSTs carry `@SessionCookieAllowed()` (the
  Admin uses cookie sessions, plan admin-session-refresh), do the same; otherwise require a Bearer token. The gate checks which applies.

## Migration 0038 (`drizzle/0038_staff_grants.sql`, generated, then hand-edited)

- `rank_grants`:
  - CHECKs: `sp_delta > 0`, both ranks in the rank list, `to_rank` above `from_rank`, `length(reason)` between 1 and 500, `length(actor)`
    between 1 and 256.
  - Index on `(player_id, created_at)`.
- `pass_grants`:
  - CHECKs: `ends_at > created_at`, plus the same reason and actor CHECKs.
  - Index on `(player_id, ends_at)`.
- `admin_audit_action_check` is dropped and re-added with `rank_grant` and `pass_grant` appended. Copy the current list from `schema.ts`,
  as 0013 and 0015 do.
- Append-only triggers on both tables, following 0027 (and 0011 and 0024): UPDATE, TRUNCATE and DELETE are refused, except the player
  cascade.
- `src/db/enums.ts` (`ADMIN_AUDIT_ACTIONS`), `src/db/schema.ts` and the schema-parity lists change together.

## Routes (openapi 0.43.0)

All routes carry `@Roles("admin")`, `@SkipClientVersion()` and `@Param("principal", AccountPrincipalPipe)`. A missing token is 401; a
non-staff caller (a photographer included) is 403.

- `POST /v1/admin/players/{principal}/grants/rank`
  - Body: `{rank: "first-officer"|"captain"|"check-airman"|"chief-pilot", reason}`, strict.
  - 200: `{grantId, principal, fromRank, toRank, statusPointsGranted, statusPoints, version, createdAt}`.
  - Errors:
    - 400 `invalid_request`
    - 403 `forbidden`
    - 404 `player_not_found`
    - 409 `rank_not_higher`
    - 422 `reason_required` / `reason_invalid`
- `POST /v1/admin/players/{principal}/grants/pass`
  - Body: `{endsAt, reason}`, strict.
  - 200: `{grantId, principal, firstClassUntil, previousUntil, version, createdAt}`.
  - Errors:
    - 400 `invalid_request`
    - 403 `forbidden`
    - 404 `player_not_found`
    - 409 `pass_not_extended`
    - 409 `account_required`
    - 422 `end_date_required` / `end_date_not_future` / `reason_required` / `reason_invalid`

Transaction body for both routes, inside `PlayerBalance.update` (one `locked.tx`, `locked.now`):
1. Judge the request. A refusal returns no `change`, so nothing is written and the version does not move.
2. Insert the grant row.
3. Insert the audit row.
4. Return `change: {statusPoints: delta}` for a rank grant, or `{firstClassUntil: recompute}` for a Pass grant.

## Slices (no file in two slices)

- **S1 Schema and migration (sonnet), first.**
  - Files: `src/db/schema.ts`, `src/db/enums.ts`, `drizzle/0038_*` plus meta, `test/migration-0038.e2e.test.ts`, the schema-parity
    lists, the `PROTECTED` entry in `test/balance-guard.test.ts`, and `src/admin/grants/grant-schemas.ts` (the zod bodies and the reason
    rule).
  - e2e:
    - the CHECKs refuse a bad rank order, a zero delta and a long reason;
    - the triggers refuse UPDATE and DELETE;
    - the player cascade works;
    - an audit insert succeeds with each new action.
- **S2 Rank grant (sonnet), after S1, in parallel with S3.**
  - Files: `src/balance/rank-grant.ts`, `src/admin/grants/rank-grant.service.ts`, `src/admin/grants/rank-grant.controller.ts`,
    `test/rank-grant.e2e.test.ts`.
  - e2e:
    - Captain from 0 SP lands on exactly 50,000, with one grant row and one audit row naming the actor.
    - `version` is +1; `logbook_version`, Rounds, counters and Field Awards are unchanged; other players are unchanged.
    - A mirror outbox row is written, if `PlayerBalance` enqueues one.
    - Errors: 422 without a reason, 400 for an unknown key, 403 for a non-staff caller or a photographer, 401 without a token, 404 for
      an unknown player.
    - A grant at or below the current rank is 409, with no row and no version bump. A replay is 409.
    - A guest is allowed.
    - Concurrency: two grants in `Promise.all` give one 200 and one 409, one row, and exactly +1 version.
    - A grant racing a Round bank gives SP = the Round SP + the grant.
    - The next Round after a grant reports no false promotion.
- **S3 Pass grant (sonnet), after S1, in parallel with S2.**
  - Files: `src/admin/grants/pass-grant.service.ts`, `src/admin/grants/pass-grant.controller.ts`, `src/purchases/pass-grant.ts`, the
    `recomputeFirstClassUntil` edit in `src/purchases/purchase-grant.ts`, `test/pass-grant.e2e.test.ts`.
  - e2e:
    - A grant on a player with no Pass makes `/v1/me/entitlements` show it.
    - An audit row is written and `version` is +1.
    - A missing `endsAt` or reason is 422; a past `endsAt` is 422.
    - An `endsAt` before the paid end is 409, and the paid window is never cut. One beyond the paid end extends it.
    - A later store purchase keeps the grant; a longer paid purchase takes over.
    - A guest is 409 `account_required`; a non-staff caller is 403.
    - Concurrency: two grants race, the later end wins, with one version bump per commit.
    - `test/purchases.e2e.test.ts` stays green.
- **S4 Integration (sonnet), after S2 and S3.**
  - Files: `src/admin/admin.module.ts` or `src/app.module.ts` (the module wiring), `docs/openapi.yaml` 0.43.0 (paths, schemas,
    changelog), `test/openapi.e2e.test.ts` parity, and the `test/api.test.ts` route count (89 → 91, both 401 without a token).
- **S5 Docs (haiku), in parallel with S4.**
  - Files: the `docs/TASKS.md` rows (7a, AD-USR-02, AD-USR-05) set to in progress with this plan linked, plus the rulings in Decisions;
    a "Staff grants" paragraph in `docs/ARCHITECTURE.md`.

## Amendments after the plan gate (2026-12-08: senior-lead, backend-expert, game-domain-expert, all "approve with changes")

These override the sections above where they differ.

- **B1 Slices restructured.**
  - **S1 (sonnet) schema and codes:**
    - `src/db/schema.ts`, `src/db/enums.ts`, `drizzle/0038_*` plus meta, `test/migration-0038.e2e.test.ts`;
    - `test/schema-parity.ts` (`EXPECTED_ENUM_CHECKS`: the two rank CHECKs and `admin_audit_action_check`);
    - `test/balance-guard.test.ts` (`PROTECTED` gets `rankGrants`; see B6 for `pass_grants`);
    - `src/common/errors.ts` (the new codes);
    - the tests the enum breaks: `test/content-publish.test.ts:235` and `test/admin-audit.e2e.test.ts` (a `DETAILS` entry per new action);
    - `src/admin/grants/grant-schemas.ts`.
  - **S2 (sonnet), both grants plus wiring:**
    - one implementer owns `src/admin/grants/*` (a `grants.module.ts` registered in `src/app.module.ts`);
    - `src/balance/rank-grant.ts`, `src/purchases/pass-grant.ts`, the `recomputeFirstClassUntil` edit, and the stale comment at `src/balance/player-balance.ts:27`;
    - `test/rank-grant.e2e.test.ts`, `test/pass-grant.e2e.test.ts`;
    - the `test/api.test.ts` route count (89 → 91).
  - **S3 (sonnet) contract:** `docs/openapi.yaml` 0.43.0 (paths, schemas, the new codes, the `AuditEvent.action` enum, changelog) and `test/openapi.e2e.test.ts`. `openapi.e2e` is a known red until S3 lands.
  - **S4 (haiku) docs:**
    - the `docs/TASKS.md` rows (7a, AD-USR-02/05), with "revocation out of scope";
    - the rulings G1-G4 in Decisions;
    - the ARCHITECTURE "Staff grants" paragraph.
- **B2 Errors and codes.**
  - New codes: `rank_not_higher`, `pass_not_extended` and `grant_target_guest` (409, all three), plus `reason_required`, `reason_invalid`, `end_date_required` and `end_date_not_future` (422).
  - A guest Pass target is **409 `grant_target_guest`**, not `account_required`, which already means "the caller must link an account" (403). The G4 behaviour is unchanged.
  - Reuse the existing 422 mechanism, and return refusals as values inside the transaction, never as throws.
  - Precedence:
    1. 401
    2. 403
    3. 400 (shape)
    4. the field 422s that need no clock (reason, missing `endsAt`)
    5. inside the lock: 404 `player_not_found`, then 422 `end_date_not_future` (judged with `locked.now`), then the 409s
  - So an unknown player with a bad reason is 422 (tested).
- **B3 D9 closed.** Every admin write carries `@SessionCookieAllowed()`, so both POSTs do too. Add a cookie-session e2e test.
- **B4 Guest detection.** Use `locked.player.anonymousSince !== null`, never `@AccountRequired()` (that reads the caller's token).
  - A linked guest stays refused until it signs in again (`players.service.ts:52`); accepted.
  - e2e: an anonymous player gets 409; after `clearGuest`, 200.
- **B5 Triggers.**
  - Reuse 0027's functions: `BEFORE UPDATE OR DELETE ... EXECUTE FUNCTION append_only_player_rows()` and a `_no_truncate` trigger with `append_only_refuse()`, placed last in the migration.
  - e2e: grant both, `DELETE /v1/me` gives 200, and zero rows remain in both tables. `admin_audit` rows stay.
- **B6 `pass_grants` writes** happen only in `src/purchases/pass-grant.ts`, inside `update`'s `locked.tx`, next to the purchase-grant store tables. The table is not in the balance guard; only `players.first_class_until` is balance-guarded, and it still goes through `PlayerBalance.update`.
- **B7 Recompute.**
  - It returns `GREATEST(sub max, grant max)` in SQL, with both sides nullable. Nothing lowers `first_class_until` today: there are no RTDN, ASSN or Stripe paths, and `revoked` is refused first. Future refund or webhook work must keep the max (note in TASKS).
  - e2e:
    - a later purchase keeps the grant;
    - an older, past grant does not reopen a window;
    - `productId` is null when only a grant holds the window;
    - the paid subscription expires or is refunded while a grant is active, and the Pass stays.
- **B8 Rank-grant details.**
  - Check `rank_not_higher` with `sp >= threshold` first, so `delta > 0` always (a negative delta would be a 500).
  - Omit `logbook` on both routes, so `logbook_version` stays put.
  - The mirror outbox row is automatic; assert one exists at the new version.
- **B9 Race tests that cannot flake.**
  - Two rank grants: the same target and the same rank give one 200 and one 409.
  - Two Pass grants: each is 200 or 409, the final `first_class_until` is the max, and the version rose by the number of 200s.
  - A grant racing a Round bank over HTTP: target `chief-pilot` from low SP, so the grant is 200 in either order, and the final SP equals the Round SP plus `statusPointsGranted`.
- **B10 Domain tests and notes.**
  - A grant landing exactly on a threshold, followed by a Round that crosses the next threshold, has `promotedFrom` equal to the granted rank.
  - A Round banked under a granted Pass reports `firstClassPass: true` and the +50% award.
  - A Pass grant posts no Miles, Hints or SP.
  - The audit row never holds the reason text (assert on `JSON.stringify(detail)`).
- **B11 Known client behaviour (D8).** Unity `RankUpMoment` fires only at Trip end, from lifetime SP minus that Trip's SP (`RankUpMoment.cs:52-61`). So:
  - a grant between Trips shows no banner;
  - a grant landing during an open Trip can show a false rank-up at that Trip's end.
  Accepted. Note to Unity: a later "rank granted" moment. Questions to Josh through Unity's CLIENT_CONTENT_IMPORT: does a staff SP grant fit the "competence" framing (points-progression open question 5), and should a granted rank show the rank-up screen?
  Player copy says "Status Points", never "earned".

## Verification (integrator)

Run `npm run typecheck`, `npm test`, `npm run db:generate` (no changes), `npm run test:e2e` (full), `npm run build` and
`npm run contracts:write` (no diff), all from PowerShell. Then one `code-reviewer` pass over the wave, then commit and push.
