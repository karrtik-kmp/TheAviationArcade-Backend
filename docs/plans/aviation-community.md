# Plan: Aviation Community site document (T26), migration 0040, API 0.45.0

Status: **approved with changes** (backend-expert gate 2026-12-08, fixes G1-G8 folded in below). Sources: TASKS Final scope item 11, B11, D1 (2026-12-02),
`../../tasks/todo.md` Task 26. It copies `docs/plans/faq-cms.md` (6.9).

**Hard gate:** start only after T23 (0039, API 0.44.0) is committed.

## Goal

A second site-only document, `aviation-community` (format `aviation-community.v1`), that behaves like `faq`:
- staff PATCH on the draft routes, then publish;
- an anonymous public read;
- dev-to-live export and import;
- outside the manifest, `catalogVersion` and the Logbook ETag.

Entries carry a category, name, description, links and a staff-set `featured` flag. The public read can filter on `featured`. It ships
empty: no seed, and the content waits on Josh (Q17).

## User rulings (2026-12-08)

- **A1 The category ids** are the client's seven (client-answers 2026-11-25 CQ-3, SRS 5.7): `plane-spotting`, `simulators`, `mobile-games`,
  `travel-forums`, `aviation-events`, `travel-sites`, `airplane-information`. The Admin and the website show the client's own labels.
- **A2 No cap on `featured`.** The website shows the first N in list order.
- **A3 Links are https only.** http is refused at edit time.
- Not asked, and defaulted from the brief: no image or logo, and no slug apart from `id` (additive later, as `.v2`). Editing is admin-only, as
  for the FAQ.

## Decisions

- **C1 Site document.**
  - `SITE_DOCUMENT_NAMES = ["faq", "aviation-community"]`. `STORED_DOCUMENT_NAMES`, the staff routes, the two CHECKs and schema-parity
    follow it.
  - The game-only lists (`CONTENT_DOCUMENT_NAMES`, `isDocumentName`, `buildManifest`, `catalogVersion`, the staff list) stay unchanged, so
    `GET /v1/content/documents/aviation-community/1` is 404.
- **C2 Shape: a flat list.** `{format, version, entries: [{id, category, name, description, links: [{label, url}], featured}]}`, with
  `strictObject` everywhere.

  | Field | Rule |
  |---|---|
  | `id` | `^[a-z0-9-]{1,64}$`, unique |
  | `category` | one of the seven (A1) |
  | `name` | 1-120, one line |
  | `description` | 1-1000; newline allowed; plain text, no HTML or Markdown |
  | `links` | 0-5, each `{label 1-60 one line, url}` |
  | `url` | `safeHttpUrl` (`src/content/media/media-submission.ts`) plus https only (A3), normalised length ≤ 500 |
  | `featured` | boolean, required on write |
  | entries | at most 200 |

  `name` and `description` reuse the FAQ text rule (F3): export `requestText`, `storedText` and `issues` from `faq.ts`.
- **C3 Order.** Array order is the editorial order; `moveEntry.position` is a 0-based index into the whole list.
- **C4 Operations.** 1-25 per PATCH, ordered, all or nothing. Bad shape is 400 `invalid_request`; a semantic error is 422 `content_invalid`
  with the op index.
  - `upsertEntry`: a new id appends; an existing id is replaced whole, and a category change is allowed.
  - `removeEntry {id}`.
  - `moveEntry {id, position}`.
- **C5 Draft and publish.**
  - The base is an implicit empty document (version 0). The draft keeps the whole working body in `content_drafts.edits` as
    `{community, history}`.
  - Publishing zero entries is 409 `nothing_to_publish`. An unchanged draft is 409.
- **C6 Public read: `GET /v1/public/aviation-community[?featured=true]`.**
  - `@Public() @SkipClientVersion()`, public tier.
  - 200 `{format, version, publishedAt, entries}`.
  - The query is strict: only `featured=true` is accepted, and anything else (or a repeat) is 400. `?featured=true` keeps list order.
  - 404 `not_found` before the first publish. A filtered empty result is 200 with `[]`.
  - `Cache-Control: no-cache` (`FAQ_CACHE_CONTROL`). The ETag is the stored sha256 for the full list and `"<sha256>-featured"` for the
    filtered one. `ifNoneMatchHits` gives 304. Errors are `no-store`. An invalid newest row falls back via `documentInForce`.
- **C7 Access.** Admin only; the demo account is 403. New admin routes carry `@SessionCookieAllowed()`, like the faq routes.
- **C8 Export and import, a copy of F10.**
  - `GET .../documents/aviation-community/export`: 404 before the first publish; the attachment is `aviation-community-v<n>.json`.
  - `POST .../aviation-community/import` with `{draftVersion, file}`:
    - the 3 MB route-scoped body reader in `app.setup.ts`;
    - it replaces the whole draft and writes a `content_import` audit row;
    - the file is `{kind: "aviation-community-export", format, sourceHost, sourceVersion, publishedAt, sha256, entries}`;
    - 422 on a wrong kind or format, a bad digest or invalid entries; 409 on a stale draft version.
- **C9 Errors.** Reuse existing codes only; no new one.
- **C10 Duplication: plain branches (gate G1).** No adapter table and no `site-documents.ts`. Copy `editFaq`, `exportFaq` and
  `importFaq` as `editCommunity`, `exportCommunity` and `importCommunity`, and add `name === "aviation-community"` lines in the
  switches: the `edit` dispatch, the publish empty check, `changesOf`, `loadEdits` and `preview`. The faq methods stay untouched.

## Migration 0040 (a copy of 0032)

1. `SET LOCAL lock_timeout = '5s'`.
2. Drop and re-add `content_documents_name_check` and `content_drafts_name_check` with `'aviation-community'` appended.
3. No data change.
4. New `test/migration-0040.e2e.test.ts`, a copy of migration-0032: seed at 0039, the rows stay byte-identical, the new name is accepted
   and an unknown name is refused.

## Contract (openapi 0.45.0, additive)

New routes:
- the public read (200, 304, 400, 404, 429);
- export and import (admin; 401 without a token).

Existing draft routes take the name through the `StoredDocumentName` enum, plus:
- the body `oneOf` and the PATCH `oneOf` gain the community shapes;
- new change kinds: `entry-added`, `entry-edited`, `entry-moved`, `entry-removed`.

New schemas: `AviationCommunityCategory`, `Link`, `Entry`, `Document`, `Operation`, `EditRequest`, `Public`, `Export` and `ImportRequest`
(each with the `AviationCommunity` prefix). Plus a changelog entry and the JSON-limit sentence.

## Every place `faq` is enumerated (each gets a twin or is confirmed shared)

| File | Place |
|---|---|
| `src/db/enums.ts` | `SITE_DOCUMENT_NAMES` |
| `src/db/schema.ts` | the two CHECK strings |
| `documents.ts` | `DOCUMENT_FORMAT` and the `validateDocument` switch |
| `document-store.ts` | `ParsedDocuments` and the `verify` switch |
| `drafts.ts` | `EDIT_REQUESTS`, `STORED_EDITS` and `DraftEdits` |
| `content-admin.service.ts` | edit, export, import, publish, changes, validation, preview |
| `content-admin.controller.ts` | `documentName`, the 400 message, export and import routes |
| `faq-public.controller.ts` | copied as `community-public.controller.ts` |
| `content.module.ts` | register the new controller |
| `src/app.setup.ts` | the import body reader |

Tests:
- `test/api.test.ts`: the route count goes 92 → 95, and the probe expects 404 for `/v1/public/aviation-community`.
- `test/openapi.e2e.test.ts`: a community block.
- `test/session-cookie.e2e.test.ts` (~247) and `test/session-cap.e2e.test.ts` (~197): the import path joins the list of role-protected body
  readers.
- `vitest.config.ts` include list: add `test/community.test.ts`.

## Gate fixes (2026-12-08)

- **G2 (a correctness bug if missed).** `content-admin.service.ts:546` returns 503 when a document is not published, unless it is
  `clipper-cards` or `faq`. Exclude `aviation-community` too, or every never-published community draft read gives 503.
- **G3 More enumeration places:**
  - the `Array<Change|FaqChange>` unions (`:74`, `:519`);
  - the controller's 400-message ternary (`~126`): community also says "operations";
  - `drafts.ts`: `community?` in `DraftEdits`, and `STORED_EDITS["aviation-community"] = z.strictObject({community: schema.optional(),
    history})`;
  - `loadEdits` re-runs `parseCommunityWorking`, because zod alone does not check unique ids or the 200 cap;
  - `drafts.ts:20` header: document the shape.
- **G4 The body reader.** Reuse `FAQ_IMPORT_LIMIT` and `readFaqImportJson`. Add `app.use(".../aviation-community/import",
  roleBodyReader(app, ["admin"], readFaqImportJson, true))` after `app.setup.ts:126`, and update its comments. Add a test that the
  largest valid export (serialised with `JSON.stringify`) imports.
- **G5 ETag test.** A full-list ETag sent to `?featured=true` is 200, and the reverse too. Set `ETag` and `Cache-Control` before the 304
  check, as `faq-public.controller.ts` does.
- **G6 Query parsing.** Use `@Query(new ZodValidationPipe(z.strictObject({featured: z.literal("true").optional()}), msg))`. Do not
  hand-parse. A repeated key, `featured[x]`, an empty value or an unknown key is 400.
- **G7 Tests.** In `test/api.test.ts:698`, the probe ternary maps the community path to 404. Extend the positional `[401,401]` arrays
  in session-cookie and session-cap. Register `test/community.test.ts` in `vitest.config.ts`.
- **G8 Migration.** Run `db:generate` first (it emits the CHECK pair, the snapshot and the journal), then add only `lock_timeout` by
  hand. The openapi change kinds `entry-*` are shared with faq: reuse them, don't duplicate them.

## Slices

- **A (sonnet), all of `src/`, `test/`, `drizzle/` and `docs/openapi.yaml` (G6 slicing: one writer for the contract too).** One writer, because the service and draft files are shared:
  - new `community.ts` (pure) and `community-public.controller.ts`;
  - the edits listed above;
  - tests: `test/community.test.ts`, `test/community.e2e.test.ts`, `test/migration-0040.e2e.test.ts`, plus the test edits above.
- **C (haiku), docs, after A.**
  - `docs/ARCHITECTURE.md`: a subsection beside "Site documents: the FAQ".
  - `docs/TASKS.md`: item 11 and the rulings.
  - A brief at `../docs/briefs/website-aviation-community-contract.md` is not written from here (another repo's folder). Send its content as a
    message to the design-docs session instead.

## e2e (`test/community.e2e.test.ts`, mirroring `faq.e2e.test.ts`)

- **Draft:**
  - empty base;
  - roles: 401, 403 for a player or a photographer, 403 for the demo account on every staff route;
  - an unknown name is 404.
- **PATCH:**
  - 400 for each bad shape: an unknown category, an http url, 6 links, an extra key, a missing `featured`;
  - text rules (CRLF, controls, NUL, lone surrogates, bidi controls; 1000 astral characters accepted);
  - 422 with the op index;
  - all or nothing;
  - 200 entries are accepted and the 201st is refused;
  - a category change by upsert;
  - stale 409;
  - two PATCHes race: one wins;
  - history;
  - a corrupted draft gives 422 and discard recovers.
- **Publish:**
  - zero entries 409;
  - version 1 is immutable, with its digest and an audit row carrying the change list;
  - unchanged 409;
  - v2;
  - stale 409.
- **Isolation:**
  - the manifest bytes, `catalogVersion` and the Logbook ETag are unchanged;
  - `/v1/content/documents/aviation-community/1` is 404;
  - the staff list is unchanged.
- **Public read:**
  - 404 and no-store before the first publish;
  - the 200 shape, ETag and no-cache;
  - 304;
  - `?featured=true`: filter, order, its own ETag;
  - each bad query is 400;
  - an empty filtered result;
  - a new ETag after a publish;
  - Authorization ignored, no client version needed;
  - fallback from an invalid row;
  - 429.
- **Export and import:**
  - 404 before publish;
  - the envelope, digest and headers;
  - a round trip;
  - an import replaces the draft;
  - an audit row;
  - 422 for each bad file;
  - 400 for a bad frame;
  - stale 409;
  - a 1 MB import is OK while the same size on PATCH is 413;
  - a large body is not read for a non-admin;
  - other routes stay at their own limits;
  - a path variant lets no non-admin through.
- **FAQ regression:** the existing `faq*.test.ts` and `faq.e2e.test.ts` pass unchanged.

## Review notes (2026-12-08)

- Code-reviewer: ship. Two missing header asserts were added: no-store on a 400, and no-cache on a 304.
- Accepted: moving one entry reports `entry-moved` for every entry whose index shifted. The FAQ reports moves the same way, by comparing
  indexes.

## Verification

Run, from PowerShell:
- `npm run typecheck`
- `npm test`
- the full `npm run test:e2e`
- `npm run build`
- `npm run db:generate` (no changes)
- `npm run contracts:write` (no diff)

Then one `code-reviewer` pass, commit and push. No hosting commands.
