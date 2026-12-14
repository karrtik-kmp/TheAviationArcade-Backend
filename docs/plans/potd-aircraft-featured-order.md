# T47: Plane of the Day aircraft fields, featured flag, gallery order

Status: **built (local) 2026-12-11, API 0.58.0, migration 0049; gate passed 2026-12-11** (senior-lead, backend-expert: approve with changes; §Gate below is binding and wins over the text above; §User answer wins over both: the entry fields are overrides, there is no copy at create). Root `tasks/todo.md` Task 47 (AD-POD-05/08, AD-GAL-02/03, SH-14),
assigned 12-11. Contract first (Phase C, `x-planned`), so Admin T48b and Website T49 can start; build second (Phase B). Unity T50 later.

## 0. Findings

1. No entry PATCH exists. Staff write is the whole-state `PUT /v1/admin/editorial/{kind}/items/{id}` (`editorial-admin.controller.ts:76`,
   `openapi.yaml:6188`; `FOR UPDATE` + version compare, 409 `version_conflict`, `editorial.service.ts:104-112`; no-change = 200
   `changed:false`, no bump, no audit; else one `editorial_save` audit row with field names). T47 adds a **narrow PATCH on the same path**;
   the PUT and the deployed Admin stay unchanged.
2. Entry staff text lives in strict jsonb `data` (ten required keys, `editorial-rules.ts:17-30`, `schema.ts:952`). New fields go in
   **columns** (adding `data` keys would break the deployed PUT; columns give CHECKs and an index). `data.aircraft` free text and its
   trigram search stay.
3. Photographer fields live on `media_submissions` (`schema.ts:636`) beside `airport`, `public_name`, `public_link`: written by the
   `X-Submission` header (upload, new version; `media-submission.ts:73-156`), `PUT .../rights`, and `PATCH /v1/admin/media/{id}`
   (`media.service.ts:500-660`), via `upsertSubmission` (`:1019-1060`).
4. T16: `photographer`/`instagram` blank on the entry, PUT 422 when set; public values read live from the submission. Unchanged.
5. T19: one `publicFilter` (`editorial-archive.ts:26`) bounds `date_key` for list, archive and by-id. Untouched.
6. The "recent" read is `GET /v1/public/plane-of-the-day` (non-paged, ≤100, `ORDER BY date_key DESC, updated_at DESC, id DESC`). The
   archive is a keyset cursor on `(date_key, id)` and keeps its order.
7. `npm run contracts:write` writes only the five fixtures (catalog, dealer, grid, trip-open choice/matching); T47 changes none, so it
   produces no diff. The T47 contract is `docs/openapi.yaml`.
8. Migration: **0049** for T47; Identifier S2 (unbuilt, gated on Josh) renumbers to **0050** (then **0051**, 2026-12-14: 0050 went to T51 marketplace staff edit), as the matching wave did once.
9. Audit reuses `editorial_save` with `fields` names (a new action would need a migration, enum and parity change).

## 1. Phase C: contract commit (no behaviour change)

After the 0.55.0 `matches` wave and Airport A1 are committed (openapi is shared).

- `info.version` → next minor (**0.56.0**), changelog "planned contract, no behaviour change; PATCH answers 404 until built".
  Build ships at the next minor after that; Airport A2 takes the next free minor at its commit (each wave takes the next minor in commit
  order).
- Conventions (precedent `ae64b6a`): planned fields on built schemas under `x-planned-properties` ("Planned (T47)."); planned changes on
  built operations under `x-planned-change: { note }`; the new operation `x-planned: true` + `x-planned-note` (parity test asserts it is
  unregistered and 404s, `test/openapi.e2e.test.ts:123-143`).
- `AircraftText`: string 1..100 code points, trimmed, no control characters, no lone surrogates, any Unicode (same rule as `publicName`).
  Blank is not a value; send null or omit.

| Where | Planned |
|---|---|
| `MediaSubmission`, `MediaItem.submission` | `manufacturer`, `model`, `variant`: AircraftText or null. Whole-submission replace stays (omitted clears on upload, new version, `PUT .../rights`). |
| `MediaSubmissionHeader`, upload / version / rights descriptions | `x-planned-change`: JSON gains the three optional keys. |
| `MediaEditRequest`, `editMedia` | the three keys, absent keeps, null clears; owner only; non-owner admin 403. |
| `EditorialItem` | `manufacturer`, `model`, `variant` (string/null), `featured` (boolean), `galleryOrder` (1..10000 or null). |
| `EditorialData`, `EditorialSaveRequest`, `EditorialCreateRequest` | unchanged; `saveEditorialItem` note: PUT never reads or writes the new columns. |
| `PublicFeature` | `manufacturer`, `model`, `variant` (nullable), `featured`. `galleryOrder` is not public. |
| `getPublicPlaneOfTheDay` | order becomes `gallery_order ASC NULLS LAST, date_key DESC, updated_at DESC, id DESC`; still ≤100, `no-store`. |
| archive, by-id | carry the new fields; order and cursor unchanged. |
| new `PATCH /v1/admin/editorial/{kind}/items/{id}` (`patchEditorialItem`) | admin only (bearer or session cookie). 200 `EditorialChange`, 400, 401, 403, 404, 409, 413, 422, 429, 503. |

`EditorialPatchRequest`: strict, `required: [version]`, at least one of the five fields. Absent keeps; null clears (text, `galleryOrder`);
`featured` boolean, not nullable. Strict body refuses `photographer`, `instagram`, `publicName`, `publicLink`, `airport`, `credit`,
`status`, `dateKey`, `data` (T16). Plane-of-the-day only (identifier = 422). Any status; no publish or photo rules re-run. 404 unknown id or
other kind; 409 stale version. No change = 200 `changed:false`, no bump, no audit; else version +1, `updated_at`/`updated_by`, one
`editorial_save` audit row (names only). Structure 400 first, then value errors 422 `content_invalid` with `errors[]` before the lock (a bad value is 422 even with a stale version), then lock / 404 / 409 / identifier 422 (as the contract).

Gate for Phase C: `contracts:write` no diff; openapi e2e green (PATCH unregistered, 404).

## 2. Phase B: build (migration 0049)

- The entry owns its copy; public reads serve entry columns. `create()` copies the three values from the submission (media row already
  locked `FOR SHARE`); later photographer edits don't flow into an existing entry. No backfill.
- Migration `0049`: `lock_timeout 5s`; `media_submissions` + `manufacturer`, `model`, `variant` text; `editorial_items` + the three text
  columns, `featured boolean NOT NULL DEFAULT false`, `gallery_order integer`. CHECKs: text `IS NULL OR (length 1..100 AND no cntrl)`;
  `gallery_order IS NULL OR 1..10000`; identifier rows keep defaults. Partial index
  `(gallery_order ASC NULLS LAST, date_key DESC, id DESC) WHERE kind='plane-of-the-day' AND status IN ('scheduled','published')`, kept only
  if EXPLAIN uses it. Parity `RULE_CHECKS` updated.
- **B1 submission side:** schema, migration, `media-submission.ts` (keys, digest includes them only when set so old digests stay
  identical), `media.controller.ts` edit body, `media.service.ts` (owner-only, declined: clear OK/set not, `upsertSubmission`, audit flag
  `aircraftChanged` without values), `media-view.ts`.
- **B2 entry side:** `editorial-rules.ts` `normaliseEditorialPatch`; controller `@Patch`; service `patch()` sharing the lock+fence helper
  with `save()`; `create()` copy; `planeOfTheDay()` order; views.
- **B3:** openapi flip (planned → built, next minor, changelog), TASKS, root todo.
- Tests: unit (normalise, digest pinned); e2e new `test/editorial-placement.e2e.test.ts` (set, 403 non-staff/demo, 409, no-op, null
  clears, identifier 422, T16 strict body, public fields and nulls, ordering with nulls last and ties, archive order unchanged, T19 future
  entry absent even with order/featured, copy at create); extend `test/media-gallery-fields.e2e.test.ts`; `migration-0049.e2e`; parity;
  openapi.

## 3. Open questions (defaults)

Q1 "today" ≠ `features[0]` once ordered (Website picks by date). Q2 1..100 any Unicode. Q3 `galleryOrder` not unique, ties by date.
Q4 `featured` not exclusive, label only, no effect on order. Q5 copy at create, no backfill. Q6 non-owner admin 403 on submission aircraft
fields. Q7 `galleryOrder` not public. Q8 search stays on `data.aircraft`. Q9 0049 for T47, S2 → 0051 (0050 until T51). Q10 PATCH bumps `updated_at`
(reordered entry rises in the desk list).

## Gate (2026-12-11, binding)

- **G1 Numbers.** Each wave takes the next minor in commit order; the real number is written at commit time. 0049 is T47's (taken
  only when Phase B lands); Identifier S2 becomes 0050 (now 0051). The Phase C commit repoints `server-dealt-airport-spotter.md` (D-1) and
  `server-dealt-matching.md` (lines 5, 72, 403) to S2 (0050 then, 0051 now).
- **G2 Phase C timing.** Commit the contract right after the `matches` wave and Airport A1 land (openapi is in the dirty tree). Run
  `contracts:write` and record "no diff" in TASKS.
- **G3 No partial index.** The read is ≤100 rows behind `publicFilter`'s media join; migration 0049 is columns and CHECKs only.
- **G4 Submission edits keep the fields.** `media.service.ts` `edit()` rebuilds `after` from six fields (:540-547) and `upsertSubmission`
  writes the whole row with `?? null` (:1034-1043): the three fields join `before`, `after`, the changed flags, the owner-only 403 rule,
  the declined-item clear-only rule, the `upsertSubmission` value type and `set`, and the callers at :352, :454, :909. Test: a non-aircraft
  edit (airport, publicName, admin privacy clear) leaves them set.
- **G5 Header and lengths.** Check `SUBMISSION_HEADER_MAX` (6144, media-submission.ts:114,123) headroom with three 100-character fields
  and update the `badHeader` text. Length counts code points in zod (as `text()`), matching Postgres `length()`; test an astral
  character at the boundary.
- **G6 Digest.** `submissionDigest` (:147-158) adds the three keys after `publicLink`, only when `!== undefined` (never on null). A pinned
  test proves a pre-T47 submission hashes as before, and an upload without the fields is idempotent against an old row.
- **G7 PATCH order.** Lock `FOR UPDATE` (as save(), editorial.service.ts:119), then kind (404), then version (409), then identifier 422.
  A shared `lockItem(tx, kind, id, version)` helper serves save() and patch(). Strict-body keys (T16) are 400 on PATCH (PUT gives 422).
  Tests: concurrent PATCH+PUT and PATCH+PATCH, the second gets 409. Tell T48b: after a PATCH, a stale PUT gets 409 (Admin reloads).
- **G8 Openapi marks.** `x-planned` + `x-planned-note` on the PATCH (parity: unregistered, 404); `x-planned-properties` /
  `x-planned-change` are prose conventions (openapi.yaml:717), not asserted. Add `kind` to `PLANNED_PATH_SAMPLES` (openapi.e2e:107).
- **G9 Copy race.** create() reads the submission while only the media row is `FOR SHARE`; a concurrent photographer edit is a benign race
  (stated, not locked). T16 split confirmed: photographer/instagram live from the submission, aircraft fields from the entry.
- **G10 Order SQL.** `sql\`${editorialItems.galleryOrder} ASC NULLS LAST\`` in `planeOfTheDay` (editorial.service.ts:201); archive (:213),
  `afterCursor` and `publicFilter` untouched. The PUT writes explicit columns (:149-157) and cannot clobber the new ones.
- **Defaults taken (no user question):** Q1 Website picks today by date; Q2 1..100 any Unicode; Q3 not unique, ties by date; Q4 featured
  is a label, not exclusive, no order effect; Q6 non-owner admin 403; Q7 galleryOrder not public; Q8 search on `data.aircraft`; Q9 0049 /
  S2 0051 (0050 until T51); Q10 PATCH bumps `updated_at`.
## User answer (2026-12-11, binding; wins over §0-§2 and §Gate)

**Q5: the entry follows the submission.** A photographer's later fix to make, model or variant reaches the entry. So the entry's
`manufacturer`, `model`, `variant` columns are **staff overrides**: null = follow the submission; a value = staff's text wins. Public reads
serve `COALESCE(entry.col, submission.col)` (the submission is already joined for `photographer`/`instagram`/`airport`). No copy at
create (drop G9's copy and the "no backfill" note: nothing to backfill). PATCH sets an override with a value and drops it with null
("follow the photographer again"). Limit: staff cannot force a field blank while the submission has a value (they override with the right
text instead); stated in the contract. `EditorialItem` (admin view) carries both the override and the submission value, so the desk can
show which is in effect: `manufacturer` etc. = override (nullable), plus read-only `submissionAircraft { manufacturer, model, variant }`.
`PublicFeature` carries only the effective values.