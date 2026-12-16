# Options: a photographer's submissions on `DELETE /v1/me` (NFR-07, photo-submission-v2 Q5)

Status: **options note, no code until the user picks** (wave 12-19, 2026-12-16). Not legal advice; the legal points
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
