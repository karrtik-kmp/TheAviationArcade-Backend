# Options: a photographer's submissions on `DELETE /v1/me` (NFR-07, photo-submission-v2 Q5)

Status: **B chosen by the user 2026-12-17; plan below ("Plan B"), awaiting the gate.** Options note from wave 12-19, 2026-12-16. Not legal advice; the legal points
below are questions for Josh and whoever advises him on privacy.

## What happens today (main `2bb984c`)

`DELETE /v1/me` (`src/players/players.service.ts` `deletePlayer`) clears the emails kept on role rows, blanks the text
of the member's forum appeals, and deletes the `players` row, which cascades every player-keyed table (progress,
ledgers, trips, collections, forum comments, leaderboard entry and so on). It returns 204 and is idempotent. The app
deletes the Firebase account itself.

It does **not** touch anything photographic, because media is keyed by the `owner` principal with no foreign key to
`players`:

| Data | Where | After deletion today |
|---|---|---|
| Unpublished submissions (`unverified`, incl. declined / changes requested) | `media_items`, `media_versions` | stay, still owned by the principal, still in the staff review queue |
| Published photos | same, `state = published` | stay live: Plane of the Day, gallery, game decks (`content_release_items` pin a `(media_id, version)` and freeze `credit`) |
| Private submission data: `fullName`, `instagramHandle`, `instagramDisplayConsent`, airport, public name and link, aircraft fields | `media_submissions` | stay |
| Credit name, title, description | `media_versions` (`credit_name` is frozen on a published version by CHECK) | stay |
| Image bytes | Bunny Storage, private | stay |
| Consent records: rights statement (`v1_own`, `v1_authorised`, `v2_agreement_2026-12-01`), who and when | `media_versions.rights_statement / rights_stated_by / rights_stated_at`, `media_upload_keys.submission_sha256` | stay |
| Audit trail | `admin_audit` (append-only; holds principals, `changed` flags and consent from/to, never a name or handle, D9) | stays |
| Role rows | `account_roles` (emails cleared) | stay |

So NFR-07 ("full names and Instagram handles … erasable") is met only by hand: the owner or an admin can blank the
fields by `PATCH` (D9). After deletion the owner can no longer do it.

Relevant terms (client brief `docs/briefs/backend-photo-submission-v2.md`): under the 2026-12-01 agreement the
photographer keeps copyright and grants a worldwide, non-exclusive, royalty-free, **perpetual** licence, and the
agreement promises the email is never shown publicly. v1 photos were licensed under narrower v1 statements.

## Options

### A. Keep everything (document today's behaviour)

No code. The privacy policy says photo submissions are kept after account deletion, and erasure is on request to
staff (admin `PATCH`).
- Unpublished: kept in the queue. Published: unchanged. Bytes, consent, audit: kept.
- Legal: likely the weakest position for personal data (name, handle) once the person has asked to delete their
  account; it relies on a manual request path. Does not meet NFR-07 "erasable" by itself.

### B. Erase the person, keep licensed published photos (recommended)

In the same `DELETE /v1/me`, after the existing steps, for every media item the principal owns:
- **Unpublished** (`unverified`): withdraw, delete its bytes from Bunny, and blank its submission data. Nothing was
  ever licensed for public use, and staff can no longer reach the photographer to fix it.
- **Published**: stays published under the licence already granted (perpetual for v2; v1 per its statement). The
  private submission fields (`fullName`, `instagramHandle`, airport, public name and link) are blanked and
  `instagramDisplayConsent` set to false, so nothing personal beyond the credit is kept. **Credit**: kept as the
  photographer chose it (the agreement's attribution), unless the client decides otherwise (question C-1 below).
  Published PotD entries, gallery and game releases are untouched.
- **Bytes** of published photos: kept (they are what is licensed). Old unpublished versions of a published item:
  bytes deleted.
- **Consent records**: kept (statement code, principal, time). They are the proof of the licence that lets the
  published photo stay, and hold no name.
- **Audit**: one new `admin_audit` row per account (`account_media_erasure`, counts only); existing rows unchanged
  (they hold no names).
- Order: Bunny deletes happen after the database commit and are retried; a failed delete leaves an orphan blob only,
  never a published hole. No migration expected (blanking uses existing nullable columns; a v2 item with no
  `fullName` already refuses republication, D9). One new audit action value.
- Legal: personal data erased; the licensed work kept, which the perpetual licence appears to allow. Needs Josh's
  confirmation for v1 photos and for keeping the credit.

### C. Erase everything the photographer submitted

As B for unpublished items, and also withdraw every published photo and delete all bytes.
- Removes PotD entries and gallery photos from public view; game releases that pin those versions need a new release
  (a withdrawn photo drops out of the public reads at once; releases pin by version, so they would need rebuilding).
- Consent records kept for the audit only; credit and submission data blanked.
- Legal: the most conservative for privacy; gives up content the client holds a perpetual licence to, and changes
  past Plane of the Day pages. Highest effort (release rebuild, PotD gaps).

### D. Let the photographer choose at deletion

The app and website ask: "keep my published photos (credited / uncredited)" or "remove them too"; the server applies B
or C. Needs UI in two clients, a request body on `DELETE /v1/me` (today it has none, and the App Store path must keep
working for outdated apps with no body, so the default would still be B), and client-approved copy.

## Recommendation

**B**, with the credit question answered by the client. It meets NFR-07 automatically (names and handles are erased
with the account), keeps what the client is licensed to use, needs no migration, and leaves the App Store deletion
path unchanged. D can be added later on top of B if the client wants the choice.

## Questions for the user / Josh

- **C-1** Published photos after deletion: keep the photographer's chosen credit, or show no credit (and what wording,
  client-supplied)?
- **C-2** v1 photos (narrower statements): treat like v2 (keep published) or withdraw them?
- **C-3** Website-only photographers: does the website's account deletion call `DELETE /v1/me`? If not, B never runs
  for them.
- **C-4** Retention: any period the client must keep unpublished submissions or consent records (e.g. for a dispute)?
- **C-5** Privacy policy wording that matches the chosen option (client-supplied).

## User answers (2026-12-17)

- Option **B**.
- **C-1** keep the photographer's chosen credit.
- **C-2** v1 photos are treated like v2: a published v1 photo stays published.
- **C-3** (checked in the website repo, read-only): the website has **no account deletion**. Its only `DELETE` is the session
  sign-out (`lib/firebase-client.ts:152`). B therefore runs only for accounts deleted through the app. A website-only
  photographer cannot delete their account at all today. That is a website gap, reported to the coordinator.
- **C-4** unpublished submissions are **kept, hidden, for a retention period**, then erased. The number of days is Josh's
  to give. Until it is given, nothing is erased (see R-1).
- **C-5** the privacy-policy wording stays the client's.

## Plan B (wave NFR-07), after the gate

Gate (2026-12-17): senior-lead and backend-expert both **approve with changes**, folded in below. User answers to the gate
questions (2026-12-17):
- **Q-1** On published photos, keep `airport` (photo metadata, like the aircraft fields). Erase `public_name` and `public_link`.
- **G-1** During retention, staff may **view** held items, read-only. Owners lose all access.
- **G-3** A once-published, withdrawn item of a deleted account **cannot be republished**.
- **Linked draft** A never-published held item that a content item links to keeps its current draft and blob (hidden) until
  staff unlink it. Then the next sweep finishes the erasure.

### Corrections to the options note

- Migration **0052**: two new tables and the `admin_audit_action_check` swap (as in 0047). Identifier S2 moves to **0053**. Its
  notes in `server-dealt-identifier.md` and TASKS are updated in the same commit.
- Published version rows are frozen (0027 trigger). Their `title`, `description`, `attribution_text`, `source_url` and
  `credit_name` stay; the credit is kept by choice (C-1). Only `media_submissions` holds private fields.
- A v2 unpublished version cannot be blanked in place (its CHECK needs title, credit and licence). It goes only by deleting the
  row, after its `media_upload_keys`.
- Photo bytes are content-addressed (`content/photos/<sha256>.<ext>`) and may be shared. A key is deleted only when no row
  needs it.

### Words

- **Held item:** an item with a `media_erasures` row. Its owner's account was deleted.
- **Kept item:** a held item that is published.

### Step 1, at deletion (`MediaErasure.onAccountDeleted`, called in `PlayersService.deletePlayer` before `balance.erase`)

The step is one transaction and idempotent.
- **Skip the demo principal** (`isDemoPrincipal`). Otherwise signing in as the shared demo account and deleting it would erase demo media.
- Take `pg_advisory_xact_lock(hashtextextended('media-cap:<principal>', 0))`, the lock `create()` already takes. Then lock
  the owned items `FOR UPDATE ORDER BY id`.
- **Every owned item:** blank `media_submissions`:
  - `full_name`, `instagram_handle`, `public_name`, `public_link` → null;
  - `instagram_display_consent` → false;
  - `airport` and the aircraft fields stay.
  Each update uses `IS DISTINCT FROM` predicates, so a repeat changes nothing.
- **Published items:** set `draft_version = published_version` and clear the review columns, so a pending draft leaves the review
  queue. Bump `revision` and `updated_*` (`updated_by` = the principal). They stay published with their credit.
- **Unverified items:** set `state = 'withdrawn'`, clear the review columns, and bump.
- **Withdrawn items:** keep the state; clear the review columns and bump.
- Insert `media_erasures (media_id PK, requested_at)` with `ON CONFLICT DO NOTHING`.
- One `admin_audit` row `account_media_erasure` (actor and target = the principal), with detail
  `{ phase: "requested", items: ["med-…"], published, hidden }`. The row is written **only if a row was inserted or changed**,
  so an account with no media, or a second `DELETE`, writes nothing.
- A concurrent staff publish, review or edit hits the revision fence and gets 409. It never overwrites the erasure.

### Guards on held items (in `MediaService`, checked under the item lock)

- **Staff:**
  - `publish`, `review`, `edit`, `addVersion` and `setRights` answer **409 `version_conflict`** with "This photo belongs to a
    deleted account." This includes republishing a withdrawn held item (G-3).
  - `withdraw` stays allowed, so staff can take a kept photo down.
  - `list` and `get` still show held items read-only (G-1), with a signed preview as today.
  - `?pending=true` and the review queue exclude held items.
- **Owner (the same principal, if the Firebase delete failed or the token is still live):** `list` excludes held items, and
  `get` and every write answer **404**, as if the photos were not theirs.
- **Uploads after deletion:** `create()`, under the `media-cap:` lock it already takes, answers **404 `not_found`** when the
  principal owns any held item. A `players` row check was rejected: the website uploads without ever calling `PUT /v1/me`
  (it calls it only for the forum, `website/lib/forum.ts:297`). `shortcut:` a deleted account that owned no photos can still
  upload within the up-to-an-hour life of its ID token. That new item is not held. Upgrade to revocation checks
  (`checkRevoked`) or a deleted-principal table if this is ever seen.
### Step 2, after the retention period (hourly sweep)

- `MediaErasureWorker` is its own worker, copying `ContactWorker`'s timer, single flight and jitter. It is registered in
  `MediaModule`. Its lease comes from `claimSweep` / `finishSweep` (`store_sweep_state`, job `media_erasure`).
- Due rows: `erased_at IS NULL AND requested_at + retention <= now()`, in batches of 50, well inside the lease.
- Each item gets its own transaction:
  - Lock the item `FOR UPDATE` and re-check `erased_at IS NULL`. Per-row correctness does not depend on the lease.
  - Delete every version with `published_at IS NULL`, except the one rule below, deleting its `media_upload_keys` first.
  - If no version is left: delete the item's `media_submissions` row and the item, unless something references the item
    (`content_items`, `marketplace_products`, editorial, `media_imports`). **Rule:** a referenced item with no published
    version keeps its current draft row and blob (linked draft). Its `erased_at` stays null, so a later sweep finishes
    once staff have unlinked it.
  - Otherwise, set `draft_version` to the highest remaining version and bump.
  - Queue each deleted version's blob key in `media_blob_deletions`.
  - Set `erased_at` when finished.
- An FK or other error fails only that item; it is logged and the batch continues.
- One audit row per run that erased something: `account_media_erasure`, actor `system:media_erasure`, target
  `media_erasure`, detail `{ phase: "erased", items: ["med-…"], versions: ["med-…/v3"] }`. Version numbers can be reused after a
  delete, so the deleted ones are listed.

### Step 3, blob deletes (same worker, after the commit)

- `media_blob_deletions (key PK, due_at, attempts, last_error ≤ 500 chars)`, at most 100 per run.
- Just before each Bunny delete, re-check that no `media_versions` or `media_imports` row has the sha. If one does, drop the
  queue row: the bytes are shared.
- `BlobStore.delete` is idempotent (404 is fine). On `StorageUnavailableError` or `StorageRequestError`, back off
  exponentially with `attempts`. At the cap (10), keep the row with `due_at` pushed 30 days ahead and log an ERROR. A row is never dropped silently.
- `shortcut:` there is no lock between an upload's `put` and its row insert. If the same bytes are uploaded within the
  milliseconds of a delete, the new row points at a deleted blob. Re-uploading the same bytes repairs it (same key, idempotent
  `put`). Upgrade to a tombstone and lock if this is ever seen.
- A deleted blob may still be served from the CDN until its signed link expires.

### Config

`MEDIA_ERASURE_RETENTION_DAYS`: optional integer, 0 to 3650.
- **Unset: the sweep holds and erases nothing.** It logs once at start: `media erasure: MEDIA_ERASURE_RETENTION_DAYS not set;
  held submissions are kept`.
- 0 means the next sweep.
- The blob queue drains on every run (a backed-off row must not wait for a new erasure), at most 100 deletes per run and inside the lease.
- The root `server/backend.env.example` line goes through the coordinator.

### Contract

There is no shape change. The descriptions change:
- `deleteAccount` gets the behaviour above.
- The media create route gets its new 404 for a deleted account.
- The staff media routes get the 409 "deleted account".

The version is the next free minor at commit time (0.66.0 today). `contracts:write` regenerates.

### Slices and ownership

- **S1, implementer A:**
  - migration 0052 (generated by `db:generate`, then the CHECK swap added by hand like 0047), `src/db/schema.ts`, `src/db/enums.ts`;
  - new `src/content/media/media-erasure.ts`, `src/players/players.service.ts` (and its module wiring);
  - the guards in `src/content/media/media.service.ts`;
  - fixing the false comments: `schema.ts` ~427 "never deleted" and ~698, and `get()` "Versions are only ever added";
  - tests: `test/account-media-erasure.e2e.test.ts`.
- **S2, implementer B (after S1):**
  - new `src/content/media/media-erasure-worker.ts`, `src/config/config.module.ts` and `src/content/media/media.module.ts`;
  - tests: `test/media-erasure-sweep.e2e.test.ts`, and the config unit test in the existing config test file.
- **S3, me:** `docs/openapi.yaml`, `contracts:write`, TASKS, the S2 renumbering notes, and the message to the coordinator
  (env line, the R-1 client question, the C-3 website gap).
- **Verification for every slice:**
  - `npm run typecheck`;
  - `npm test`;
  - the slice's e2e files from PowerShell (`H:`);
  - `npm run db:generate` reports no changes;
  - the schema-parity test.
- Full checks before the commit: unit, the whole e2e suite, build, `contracts:write` with no diff.

### Tests (each fails if its behaviour breaks)

**S1:**
- `DELETE /v1/me` across these items:
  - published v1;
  - published v2 with a pending v3;
  - unverified v2;
  - declined;
  - changes_requested on a pending draft;
  - a pre-0019 version without a rights statement;
  - an imported item;
  - a withdrawn once-published item.
- After it:
  - the submissions are blanked except the airport;
  - published items keep their credit and still serve a public read;
  - the pending v3 leaves `?pending=true`;
  - unverified items are hidden from the queue and the cap.
- Audit and idempotency:
  - exactly one audit row;
  - a second `DELETE` adds nothing;
  - an account with no media writes no audit row.
- Demo principal: unchanged.
- Each staff guard answers 409, and `withdraw` still works.
- Staff `get` works and owner `get` is 404.
- An upload after `DELETE` by a principal that owns held items gets 404.
- A concurrent staff publish against `DELETE` gets 409 or happens first, never a mix.

**S2:**
- Retention unset: nothing is erased.
- Retention 0:
  - unpublished versions are deleted and `draft_version` is repaired;
  - admin list, `get` and a public read stay 200;
  - a wholly unpublished item is deleted;
  - a linked draft is kept, then erased after unlinking;
  - an imported item is kept;
  - blob keys are queued and published bytes never are.
- Blob queue:
  - a shared sha is not deleted;
  - a 404 is fine;
  - unavailable backs off;
  - at the cap the row is parked;
  - the lease stops a second worker.

### Still open

- **R-1** The retention number is Josh's. Until it is set, hosted dev and production hold deleted photographers' unpublished
  submissions, hidden. This is logged in TASKS. The client question goes to Unity `CLIENT_CONTENT_IMPORT.md` through the
  coordinator.
- **C-3** The website has no account deletion (a website task).
- **C-5** The privacy-policy wording is the client's.
