# Plan: Plane of the Day gallery (archive, by-id, airport, name-link, Instagram gate), API 0.41.0

Status: **proposed, rulings in, awaiting the plan gate** (2026-12-08). S3 (openapi 0.41.0 and parity tests) written 2026-12-08; code is the source of truth. Final scope items 10 and 12 (`docs/TASKS.md`).
Latest migration 0036, so this wave adds **0037**. openapi 0.40.0 goes to **0.41.0**.

SRS rows: WB-GAL-01, 03, 04, 05, 06 (consent gate via `instagram`), 07, 08, 09, SH-14, NFR-07, WB-HOM-05, OI-26, OI-28, OI-29, B8, B9, B10.
MG-POD-04 (make / model / variant) stays backlog: no ruling defines those fields (D10).

## User rulings (2026-12-08)

- **R1 Search is "contains", using `pg_trgm`** (Q1). The migration creates the extension. The hosted dev and live databases need it, so applying 0037 there needs the user's sign-off, as every migration does.
- **R2 The name-link is a public name plus a URL, stored per photo** (Q4, Q5). Only the photographer sets it. An admin may only clear it.
- **R3 B8 "credit text" means the staff-only `data.credit`** (Q3). The public credit stays the photo's licence credit.
- **R4 The airport is an ICAO or IATA code only** (Q2): `^[A-Z]{3,4}$`, upper-cased on input. Not free text.
- Q6 (existing entries show empty airport and name-link until filled) is accepted by default. Nothing is back-filled.

## Decisions

- **D1 Fields live on `media_submissions` (per photo).**
  - That table already holds the private fields the photographer owns. They can be erased and edited in place.
  - It already enforces "owner sets, admin only removes" (`media.service.ts` `edit`).
- **D2 The name-link is two columns: `public_name` (1-100, `text()` rules) and `public_link`.** Both are set or both are null (CHECK).
  - Link validation, in one shared `safeHttpUrl`:
    - at most 2048 characters, with no whitespace or control characters;
    - `new URL` parses it;
    - the protocol is exactly `http:` or `https:`;
    - no userinfo, and the host is not empty.
  - The value stored is `url.href`.
  - A non-owner admin who sets it gets 403 `forbidden`. A clear is allowed and audited with flags only, never the value.
  - The website renders the link with `rel="nofollow noopener noreferrer ugc"` (stated in the openapi).
- **D3 `airport` is on `media_submissions`.** It holds an ICAO/IATA code: input is trimmed and upper-cased, then must match `^[A-Z]{3,4}$` (R4). The CHECK is the same regex.
  - It is optional. The owner or an admin may set or clear it: it is a fact about the photo, not personal data.
  - It is public without consent.
- **D4 Where the fields are set.**
  - The `X-Submission` header and the `PUT .../rights` `submission` gain optional `airport`, `publicName` and `publicLink`. Name and link come together or not at all, else 400.
  - The `PATCH /v1/admin/media/{id}` body gains `airport: string|null` and `publicLink: {name,url}|null`.
  - The submission digest includes the new keys **only when they are set**, so the digests of pre-0.41 keys stay the same (pinned by a test).
  - `MediaItem.submission` gains `airport`, `publicName` and `publicLink`, always present.
- **D5 Instagram gate (NFR-07, WB-HOM-05).** `PublicFeature.instagram` is the submission's `@instagramHandle`, but only while `instagramDisplayConsent` is true. Otherwise it is `""`.
  - `PublicFeature.photographer` is the submission's `publicName`, or `""`.
  - The staff-typed `data.instagram` and `data.photographer` are never served again.
  - The shape does not change, so this is a minor bump. The value change goes in the changelog for the website.
- **D6 Staff edit only `data.credit` (B8, R3).**
  - An editorial PUT whose `data.photographer` or `data.instagram` differs from the stored value gets 422 `content_invalid`, with the message "set by the photographer".
  - Sending back the stored value or a blank is a no-op. A new entry stores blanks.
  - No migration blanks existing rows (that would destroy staff text). The values are simply not served.
- **D7 The archive is the entries with `date_key` strictly before the viewer's day (B9).**
  - The day is `viewerDay(zone, databaseNow)`, with the same IANA rules and the same 400s.
  - The filters are those of the existing read: kind potd; status scheduled or published; media published; not demo-owned; non-blank licence credit.
  - `GET /v1/public/plane-of-the-day` does not change.
- **D8 Keyset cursor on `(date_key desc, id desc)`.** `updated_at` can change, so the cursor does not use it.
  - The cursor is base64url of `{d,i}`, strict-parsed, at most 100 characters. Anything else is 400 `invalid_request`.
  - It is unsigned: it carries no privilege, and the day bound is re-applied on every page.
  - `limit` is 1-48, default 24. The query fetches limit+1 rows to know whether to send `nextCursor`, which is `string|null`.
- **D9 Search: three optional parameters, ANDed.**
  - `aircraft` and `photographer`: trimmed, **3-80** code points, no control characters. They match "contains", case-insensitive: `col ILIKE '%' || $q || '%'`, with `\`, `%` and `_` escaped. GIN `gin_trgm_ops` indexes serve them; trigram indexes need 3 characters, hence the minimum of 3.
  - `airport`: an exact match on the code (`^[A-Z]{3,4}$` after upper-casing), served by a btree.
  - Indexes in 0037:
    - `editorial_items (date_key DESC, id DESC) WHERE kind='plane-of-the-day' AND status IN ('scheduled','published')`;
    - `editorial_items USING gin ((data->>'aircraft') gin_trgm_ops) WHERE kind='plane-of-the-day'`;
    - `media_submissions USING gin (public_name gin_trgm_ops) WHERE public_name IS NOT NULL`;
    - `media_submissions (airport) WHERE airport IS NOT NULL`.
- **D10 MG-POD-04 stays backlog.** It needs a ruling on the fields.
- **D11 Caching for the new routes only.**
  - `Cache-Control: public, max-age=60, stale-while-revalidate=300` plus a strong ETag (sha256 of the body). `If-None-Match` answers 304 through `ifNoneMatchHits`.
  - Image links are signed with the database `now` floored to the hour, so a body stays stable within the hour.
  - Errors stay `no-store`. The existing route keeps no-store.
- **D12 By-id: `GET /v1/public/plane-of-the-day/{id}?timeZone=`.** It answers 404 unless the entry passes the same filters and has `date_key <= viewerDay`. Today's entry is included. A future entry never leaks.

## Migration 0037 (drizzle-kit generate, then hand-edit like 0031)

- First line `SET LOCAL lock_timeout = '5s'`.
- Then `CREATE EXTENSION IF NOT EXISTS pg_trgm`. pg_trgm is a trusted extension (PG13+); the gate confirms the hosted role may create it.
- `media_submissions` gains `airport text NULL`, `public_name text NULL` and `public_link text NULL`.
- CHECKs:
  - airport: `airport ~ '^[A-Z]{3,4}$'`;
  - public_name: length 1-100;
  - public_link: `~ '^https?://[^[:space:]]+$'` and length at most 2048;
  - the pair: `(public_name IS NULL) = (public_link IS NULL)`.
- The four indexes in D9. `admin_audit_action_check` does not change: the existing `media_edit` and `media_rights` actions carry new "changed" flags.
- `src/db/schema.ts` mirrors all of it. A second `db:generate` must report no changes.

## Routes and contract (openapi 0.41.0)

All new routes are `@Public() @SkipClientVersion()`, in the per-IP public tier, with a strict zod query: an unknown or repeated key is 400.

1. `GET /v1/public/plane-of-the-day/archive`
   - Query: `timeZone?`, `limit?`, `cursor?`, `aircraft?`, `airport?`, `photographer?`.
   - 200 `PlaneOfTheDayArchive {day, features: PublicFeature[] (max 48), nextCursor}`.
   - Also 304, 400, 429 and 503.
2. `GET /v1/public/plane-of-the-day/{id}`
   - `id` must match `^ed-[1-9][0-9]{0,14}$`. A malformed id is 400.
   - 200 `PublicFeature`, else 404 `not_found`, 429 or 503.
   - The controller declares `archive` before `:id`.
3. `PublicFeature` gains two required keys: `airport: string|null` and `photographerLink: {name,url}|null`. The `photographer` and `instagram` meanings change (D5). The "no by-id route" text is removed.
4. Media:
   - `SubmissionInput` and the PATCH body gain the D4 fields.
   - `MediaItem.submission` gains three keys.
   - New error cases: 403 when a non-owner sets `publicLink`; 400 for a bad URL or a bad airport code.
5. A changelog 0.41.0 entry tells the website and the Admin which parsers to widen. `contracts/` is regenerated by `npm run contracts:write`.

## Slices (no file in two slices)

- **S0 Schema and migration (sonnet), first.**
  - Files: `src/db/schema.ts`, `drizzle/0037_*.sql`, `drizzle/meta/*`, `test/gallery-schema.e2e.test.ts`.
  - The test checks that the CHECKs reject:
    - a `javascript:` link;
    - a name without a link;
    - airport `kl` and airport `KLAXX`.
  - It also checks that the four indexes and the pg_trgm extension exist.
- **S1 Submission fields (sonnet), after S0, in parallel with S2.**
  - Files: `src/content/media/media-submission.ts`, `media.controller.ts`, `media.service.ts`, `media-view.ts`, `test/media-submission.test.ts`, the new `test/media-gallery-fields.e2e.test.ts`.
  - Unit tests:
    - `safeHttpUrl` accepts and rejects the right inputs: refuses `javascript:`, `data:`, `ftp:`, `//x`, userinfo, a space, an empty host, 2049 characters, a control character.
    - The airport is upper-cased; `KLA1`, `K` and `KLAXX` are refused.
    - The digest of a pre-0.41 submission is unchanged.
  - E2E:
    - an upload with the new fields;
    - an owner PATCH that sets them, then clears them;
    - a non-owner admin set is 403; an admin clear is 200, and its audit row holds flags only;
    - a name without a link is 400;
    - a no-op PATCH leaves no revision.
- **S2 Public reads, Instagram gate, staff lock (sonnet), after S0, in parallel with S1.**
  - Files:
    - in `src/content/editorial/`: `editorial.service.ts`, `editorial-public.controller.ts`, `editorial-view.ts`, `editorial-rules.ts`, the new `editorial-archive.ts`, and `editorial-admin.controller.ts` only if needed;
    - tests: `test/editorial-helpers.ts`, `test/editorial.e2e.test.ts`, `test/editorial-rules.test.ts`, the new `test/editorial-gallery.e2e.test.ts`.
  - E2E:
    - **B9 boundary:** today is excluded and yesterday is included; `Pacific/Kiritimati` against UTC.
    - **Cursor:** 3 pages over 5 entries show no duplicates or gaps; an `updatedAt` bump between pages doesn't move an entry; a tampered cursor is 400.
    - **Limits:** each bad limit, and an unknown or repeated key, is 400.
    - **Search:** contains-search finds "747" in "Boeing 747"; it is case-insensitive; `%` and `_` are literal; parameters AND together; queries of 2 and of 81 characters are 400; airport `klax` matches `KLAX`; airport `KLA1` is 400; an empty result is `[]` with `nextCursor: null`.
    - **Index use:** an EXPLAIN smoke test with `enable_seqscan=off` shows the trigram and keyset indexes.
    - **Privacy:** the exact key sets; the consent gate serves `""` for an unconsented or revoked handle; staff-typed values never appear.
    - **Filters:** a withdrawn photo, a demo-owned photo, an entry with no credit, a draft or archived entry, and another kind are all absent.
    - **By-id:** happy path; a future entry is 404; a malformed id is 400.
    - **Cache:** ETag, 304, and the same ETag within the hour; errors are no-store.
    - **Staff lock:** a PUT that changes photographer or instagram is 422; a no-op is 200 with no version bump; credit still edits.
    - **Rate limit:** 429 with `Retry-After`.
    - **Regression:** the existing read is unchanged apart from the new keys.
- **S3 Contract and docs (haiku), in parallel.**
  - Files: `docs/openapi.yaml`, `test/openapi.e2e.test.ts` (parity fixtures), `docs/TASKS.md` rows (items 10 and 12; MG-POD-04/05/06, WB-GAL-*, WB-HOM-05, SH-14, AD-POD-03/04/05, AD-GAL-01).
  - S3 records no verification evidence and never touches `contracts/`.

Order: S0, then S1, S2 and S3 together, then integrate, then `contracts:write`, then `code-reviewer`, then commit and push.

## Verification (integrator)

1. `npm run typecheck`
2. `npm test`
3. `npm run test:e2e` (fresh DB)
4. `npm run build`
5. `npm run db:generate` (no changes)
6. `npm run contracts:write` (diff shows only 0.41.0 shapes)

Run the backend tests from PowerShell, not Git Bash.

## Amendments after the plan gate (2026-12-08: senior-lead, backend-expert, devops-expert, all "approve with fixes")

These override the sections above where they differ.

- **A1 Test ownership.**
  - S2 also owns `test/potd-public.e2e.test.ts`, which pins the key set and the staff-typed values. The `test/editorial-helpers.ts` default data drops `photographer` and `instagram`, which become blanks. S2 also fixes its importers `test/dev-demo-waiver.e2e.test.ts`, `test/military-preparation.e2e.test.ts` and `test/military-releases.e2e.test.ts`, plus any demo-seed fixture the D6 lock breaks.
  - S1 also owns `test/media-submission-v2.e2e.test.ts`: its whole-object `submission` `toEqual` gains the three keys. S1 also fixes `test/media-cap.e2e.test.ts` and `test/media-review.e2e.test.ts` if they break.
- **A2 Replace semantics.**
  - Upload, new version and `PUT .../rights` keep the existing "fully replaced" rule, so an omitted `airport` or `publicName`/`publicLink` is cleared. Tested.
  - An admin PATCH carries the stored values of the fields it does not send (it must not wipe the name-link when it sets the airport).
  - `publicLink: null` nulls both columns in one UPDATE.
  - Erasing a submission nulls all three.
  - The audit flags `airportChanged` and `publicLinkChanged` are added to the existing object (`media.service.ts` ~626).
  - The owner check runs inside the transaction that locks the media row.
- **A3 D6 blank.** A blank `photographer` or `instagram` clears the stored value and is allowed. Only a non-blank value that differs from the stored one is 422. The lock lives in the service, beside the no-op test. The message at `editorial-rules.ts` ~128 and the admin controller schema are updated if needed.
- **A4 S2 seeds `media_submissions` by direct SQL** in its own tests, so it does not depend on S1's routes. S2 only imports `mediaIdOf` from `media-view.ts`, which S1 owns but does not change.
- **A5 Contract slice order.**
  - The **openapi and parity fixtures run after S1 and S2 land, on sonnet** (S3).
  - **TASKS rows and the cross-repo briefs run on haiku** (S4), in parallel with S3.
- **A6 Ordering.**
  - The archive orders `(date_key desc, id desc)`; the existing read orders `date_key desc, updated_at desc, id desc`. The openapi says so.
  - The new keyset index is dropped if the existing `editorial_items_kind_date` index serves the archive query. S0 decides by EXPLAIN and notes the result.
- **A7 Search details.**
  - Escape `\` first, then `%` and `_`; tested.
  - A query needs at least 3 letters or digits, else 400.
  - The `aircraft` expression is one exported `sql` fragment in `editorial-archive.ts`, used by the query and mirrored in `schema.ts`.
  - The new queries write `kind` and `status` as SQL literals, so the partial-index predicate can be proven under prepared statements.
- **A8 EXPLAIN tests.**
  - The trigram plans are asserted with `SET LOCAL enable_indexscan=off` and matched by index name, for both the editorial and the `media_submissions` trigram indexes.
  - The keyset plan is asserted on a query with no search.
  - These are smoke checks only.
- **A9 Cursor validation before SQL.**
  - `d` must match `^\d{4}-\d{2}-\d{2}$` and pass a calendar round-trip, so `2026-02-30` is 400, not 500.
  - `i` is a safe integer of 1-15 digits.
  - Extra keys are refused.
  - The comparison is `(date_key, id) < ($d::date, $i)`.
- **A10 CHECKs.**
  - The link CHECK is `'^https?://[^[:space:][:cntrl:]]+$'`, with the length at most 2048 measured on the normalised `href` (app and DB).
  - A CHECK forbids control characters in `public_name`.
  - The userinfo and empty-host rules are app-only (noted).
  - A pair-CHECK violation maps to 400, never 500.
  - The `schema.ts` ~606 comment ("staff views only") is updated: `public_name`, `public_link` and `airport` are public, and `full_name` stays private.
- **A11 Digest.**
  - The new keys go in by conditional spread, never `?? null`.
  - A golden-hash test runs on a literal pre-0.41 submission.
  - Replaying an old key with the new fields is 422 `idempotency_key_reused`, as for any changed body (corrected after S1: the existing behaviour, not 409).
  - `MediaItem.submission` carries flat `publicName` and `publicLink` (URL string) keys, matching the header and rights shape. The PATCH body takes `publicLink: {name,url}|null`.
- **A12 Cache.**
  - The floored `now` is used for signing only. `day`, `viewerDay` and the filters keep the real database `now`.
  - The openapi says links last at least 23 hours.
  - The ETag test runs across an hour boundary.
- **A13 One filter builder and one consent expression** in `editorial-archive.ts`, used by the existing read, the archive and by-id, so the three reads cannot drift.
- **A14 Migration.**
  - The test file is named `test/migration-0037.e2e.test.ts`, not `gallery-schema`.
  - `CREATE EXTENSION` and the indexes run in the one migration transaction, with no `CONCURRENTLY`.
  - The GIN indexes are declared in `schema.ts` with `.using("gin", col.op("gin_trgm_ops"))`.
  - If drizzle-kit cannot round-trip the jsonb expression index, add a generated `aircraft_search` column and index that instead. Never leave an index SQL-only.
  - A second `db:generate` must be clean.
  - pg_trgm is trusted in PG18 (https://www.postgresql.org/docs/18/pgtrgm.html). The hosted app role is `NOSUPERUSER` but owns the database, so it may create it. The database must stay owned by the app role.
- **A15 Deploy order and rollback** (the next task, `dev-deploy-0.41`, not this wave).
  - The website and Admin widen their parsers first.
  - The Admin stops sending `photographer` and `instagram` on the Plane of the Day desk.
  - Pre-flight queries:
    - `pg_available_extensions` for pg_trgm;
    - `rolsuper` is false;
    - the database owner.
  - Post-deploy queries:
    - `pg_extension`;
    - the four indexes;
    - one EXPLAIN (a seq scan is normal at small row counts).
  - Rollback is forward-only: leave 0037 applied. The data rollback is the dump restore. `DROP EXTENSION` is not a rollback.
  - A brief to the server session: `server/postgres-setup.sh:13` "needs no extensions" becomes false.

## Cross-repo notes

- The website re-vendors 0.41.0, widens `PublicFeature` and `MediaItem.submission`, and renders the link with `rel="nofollow noopener noreferrer ugc"`.
- The Admin stops editing photographer and instagram on the Plane of the Day desk, and adds the airport and clear-link controls.
- Applying 0037 on hosted dev needs a backup and the user's sign-off; pg_trgm must be available in the server's Postgres.
