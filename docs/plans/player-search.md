# Plan: staff player search (T14), migration 0042, API 0.47.0

Status: **approved with changes** (backend-expert gate 2026-12-08; fixes G1-G8 below override D3, D4 and D7 where they differ). Source: `../../tasks/todo.md` Task 14, which feeds T15 (the Admin player page).
It starts after Wave B commits (API 0.46.0, migration 0041; a1f0f06).

Two staff-only read routes:
- `GET /v1/admin/players?q=`
- `GET /v1/admin/players/{principal}/awards`

Neither route writes anything or adds an audit row.

## User rulings

- **S1 No email search, and no email in any response.** `players` has no email column. Emails live in Firebase and `account_roles`, and
  nothing here reads them.

## Defaults taken for the open questions (2026-12-08)

The lead took the recommended defaults. Each one can be reversed later without a breaking change.

- **Q1 Search is prefix only.** "Contains" would add a later gin `gin_trgm_ops` index; the response would not change.
- **Q2 A bare Firebase uid is not accepted in `q`.**
- **Q3 These reads are not audited.** This matches the entitlements and purchases reads.
- **Q4 The awards read returns Clipper Cards and Field Awards only.** It does not carry recent Trips or counters.

## What the code says today

**Callsigns**
- `players.callsign` is a nullable column with the CHECK `^[A-Z0-9]{3,16}$` (0033), plus the unique btree `players_callsign_unique` on
  the default operator class.
- `normalizeCallsign` (`src/players/callsign-rules.ts`) trims the value, checks it is ASCII and upper-cases it.
- Deleting a player deletes the row, which frees the Callsign. A deleted player is 404 and never appears in a search.

**Principals**
- A principal is `firebase:<projectId>:<uid>`. `uidOfAccountPrincipal` and `requireAccountPrincipal`
  (`src/accounts/account-principal.ts`) check it.
- `AccountPrincipalPipe` applies that check to `@Param` and answers 400 otherwise.

**Guests and the demo account**
- A guest is an ordinary `players` row with `anonymous_since` set. A guest may hold a Callsign and has Logbook data.
- The demo account is an ordinary row and needs no special case for reads.

**Existing admin player routes**
- `src/admin/grants/*` is `@Controller("v1/admin/players")`, with class-level `@Roles("admin")` and `@SkipClientVersion()` and
  handler-level `@SessionCookieAllowed()`.
- `src/store/store-purchases-admin.controller.ts` answers 404 `player_not_found` and has the cursor-paged list pattern: a strict
  query, a digit-only `limit`, and an opaque cursor bound to a digest of the filters.

**The Logbook**
- `LogbookService.read` runs in one read-only REPEATABLE READ transaction, in this order:
  1. the player row;
  2. `catalogInForce`;
  3. the ETag short-circuit;
  4. the counters, Trips, Cards and awards;
  5. `buildLogbook`.
- The row mapping is written inline in the service.

**Audit:** the existing staff reads write nothing to `admin_audit`.

## Decisions

### D1 Search semantics: an exact principal, or a Callsign prefix

- `q` is trimmed.
- If `q` starts with `firebase:`, it must pass `uidOfAccountPrincipal` for the configured project; another project's principal is 400. That
  is a point lookup returning 0 or 1 rows, with `nextCursor` null. It is the only way to find a guest who has no Callsign.
- Otherwise `q` is upper-cased and must match `^[A-Z0-9]{3,16}$`, or it is 400. The search is then `callsign LIKE '<q>%'`.

### D2 `q` is at least 3 characters

That is the shortest valid Callsign. Anything shorter is 400.

### D3 Migration 0042

- Add `CREATE INDEX "players_callsign_prefix" ON "players" USING btree ("callsign" text_pattern_ops) WHERE "callsign" IS NOT NULL`.
- Add `SET LOCAL lock_timeout = '5s'` by hand.
- No `CONCURRENTLY`, because the migrator runs inside a transaction. A comment records the short SHARE lock this takes.
- Mirror the index in `src/db/schema.ts`. Make no data, column, CHECK or audit change.

### D4 Order and paging

- Results are ordered `callsign ASC`, which is a total order.
- The cursor is opaque: base64url of `pl1.<lastCallsign>.<digest of q>`, decoded with a check that it uses the canonical spelling, like
  `sp1`. A cursor replayed under a different `q` is 400.
- `limit` is a digit string, 1 to 100, default 25.
- A code comment notes that for `[A-Z0-9]` the default-collation order equals C order.

### D5 A strict query

- The schema is `z.strictObject({ q (1-200), cursor (^[A-Za-z0-9_-]{1,100}$, optional), limit (^[0-9]{1,3}$, optional) })`, through
  `ZodValidationPipe`.
- The pipe is built in the controller's constructor, because it needs the project id from the config.

### D6 Search rows carry exactly four fields

- The fields are `principal`, `callsign` (null when none), `anonymous` and `createdAt`.
- Miles, rank, Pass status and versions are left out of the rows.
- The response is `{ players, nextCursor }`.

### D7 The awards read uses one shared builder

- Extract the part of `LogbookService.read` that runs after the ETag check into `src/logbook/logbook-load.ts`, as `loadLogbook(tx, ...)`.
  The code moves; it is not copied.
- Add `LogbookService.readForStaff(principal)`: the same transaction and the same `catalogInForce`, with no ETag.
- 200 returns `{ principal, callsign, anonymous, logbookVersion, clipperCards, fieldAwards }`, unchanged from the Logbook types, and the
  OpenAPI `$ref`s the Logbook schemas.
- Errors:
  - 400: a bad principal, or any query parameter;
  - 401 / 403;
  - 404 `player_not_found`;
  - 503 when unavailable.
- It uses the global `no-store`.

### D8 Reads write no audit row

Both routes are still logged by the request logger.

### D9 Wiring

- A new `PlayersAdminController` on `v1/admin/players`, with `@Get()` and `@Get(":principal/awards")`.
- Both handlers carry `@SessionCookieAllowed()`.
- A new `PlayersAdminModule` imports `LogbookModule` (export `LogbookService` from it if needed) and is registered in `app.module.ts`.

## Gate fixes (2026-12-08, these override the decisions above)

- **G1 Use a C collation, not `text_pattern_ops`.** The local database is en_US.utf8.
  - Build one index: `("callsign" COLLATE "C") WHERE "callsign" IS NOT NULL`.
  - Write the query with `LIKE $q COLLATE "C"`, `callsign COLLATE "C" > $last` and `ORDER BY callsign COLLATE "C"`, so the order matches the
    index by construction. Drop the D4 collation remark.
  - The `EXPLAIN` test runs this exact query on a seeded table, with `enable_seqscan = off`.
- **G2 Express the index in Drizzle** (a `sql` expression with `.where(sql...)`), then run `db:generate` so the snapshot and the journal
  exist. Add only `lock_timeout` by hand. A second `db:generate` must report no changes, because schema-parity does not check indexes.
- **G3 Export the service.** Add `exports: [LogbookService]` to `src/logbook/logbook.module.ts`.
- **G4 The extraction.**
  - `loadLogbook(tx, player, catalog)` holds the post-ETag body, with identical `buildLogbook` inputs.
  - `readForStaff` reuses the try/catch that returns, rather than throws, the unavailable result.
  - Keep the `read` signature unchanged.
- **G5 The cursor.**
  - It must match `^pl1\.([A-Z0-9]{3,16})\.([A-Za-z0-9_-]{22})$`.
  - The digest is taken over the normalised `q`, so `ace` and `ACE` share cursors.
  - Keep the character pre-check and the check that the cursor re-encodes to the same string.
- **G6 More unit tests.**
  - A principal whose uid holds `:`, `/` or a control character is 400.
  - A principal from another project is 400.
  - A right-project principal for a player who doesn't exist is 200 with an empty list.
- **G7 More tests and limits.**
  - Validate `q` and `limit` in the handler, after the pipe; failures are 400 `invalid_request`.
  - A demo caller on both routes is 403.
  - A guest who holds a Callsign appears in a prefix search with `anonymous: true`.
- **G8 Known limit.** Admin search shares the per-principal auth rate bucket, so the Admin type-ahead must debounce. Tell T15.

## Routes (openapi 0.47.0)

- `GET /v1/admin/players?q=&cursor=&limit=` (`searchAdminPlayers`): 200 `AdminPlayerPage`; also 400, 401, 403, 429 and 503.
- `GET /v1/admin/players/{principal}/awards` (`getAdminPlayerAwards`): 200 `AdminPlayerAwards`; also 400, 401, 403, 404 `PlayerNotFound`,
  429 and 503.
- New schemas: `AdminPlayerRow`, `AdminPlayerPage` and `AdminPlayerAwards`.
- Add the changelog entry and set the version to 0.47.0.

## Guards to update

- **`test/api.test.ts`:** the route count is Wave B's final number plus 2. Add a comment line for 0.47.0.
- **`test/session-cookie.e2e.test.ts` `ADMIN_PREFIXES`:** change `"/v1/admin/players/"` to `"/v1/admin/players"`. The trailing-slash form
  does not cover the bare list path.
- **`test/session-cap.e2e.test.ts`:** add one search call.

## Tests

### Unit (`test/player-search.test.ts`, registered in `vitest.config.ts`)

- Normalisation:
  - `ace` becomes `ACE`, with surrounding spaces trimmed;
  - `AC` is refused (too short) and 17 characters are refused (too long);
  - `AB_C`, `AB C` and `ÄCE` are refused.
- Principals:
  - another project's principal is refused;
  - our own project's principal selects the exact lookup;
  - a bad uid is refused.
- The strict query: an unknown key, a repeated key, an empty `q`, a bad `limit` and a bad cursor are each refused.
- Cursors: one round-trips; a cursor made for another `q` is refused; a non-canonical spelling is refused.

### e2e: search (`test/player-search.e2e.test.ts`)

- Fixtures: `ACEPILOT`, `ACEHIGH`, `ACE` and `ZULU1`.
- `q=ace` returns the three ACE rows, in order.
- `q=acep` returns one row.
- Paging with `limit=2`: no duplicates and no gaps; a cursor used with a different `q` is 400.
- An exact principal finds a guest who has no Callsign.
- An unknown principal returns 200 with an empty list; another project's principal is 400.
- A deleted player is not found, and the freed Callsign belongs to its new owner.
- Each row has exactly the four keys, and no email appears anywhere.
- `q=a@b.co` is 400.
- The demo account can be found by its principal.

### e2e: awards (`test/player-awards.e2e.test.ts`)

- Admin `clipperCards` and `fieldAwards` deep-equal `GET /v1/me/logbook` for the same player, including a raised-target case.
- An empty player returns no Cards and 28 unearned awards.
- A guest works, and so does a player without a Callsign.
- Unknown or deleted is 404; a bad principal or any query is 400.
- The read writes nothing (versions and counts are unchanged), and it is idempotent.
- A catalog bump moves both views together.

### Auth, both routes

401 without a token; 403 for a player or a photographer; 200 for staff by Bearer token and by session cookie.

### Regression and migration

- The Logbook unit and e2e suites stay unchanged and green.
- `test/migration-0042.e2e.test.ts`: the index exists and is partial; `EXPLAIN` uses it with `enable_seqscan = off`; schema-parity passes.

## Slices

- **S1 (Sonnet), all of the code, in this order:**
  1. the migration and the schema index;
  2. the Logbook extraction, with the existing Logbook tests green before going on;
  3. search;
  4. awards;
  5. the guards and tests.
- **S2 (the same writer):** `docs/openapi.yaml` 0.47.0, then `contracts:write` with no diff and `openapi.e2e` green.
- **S3 (Haiku), docs:** the TASKS row and the rulings, and an ARCHITECTURE "Staff player search" paragraph.
- **Review:** `code-reviewer` on the diff, focused on two things: the Logbook extraction changes no byte of the player response, and no
  field leaks into the rows. Then the full checks, commit and push.
