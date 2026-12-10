# Plan: T43 community forum storage and routes (SH-13 and the AD-COM-01 staff routes; API 0.53.0, migration 0047)

Status: **gated 2026-12-10, revised (§0)** (senior-lead, backend-expert, code-reviewer; a security-minded look at text handling and the member write path).
Base: main 1037683 (T32 committed: API 0.52.0, migration 0046 `drizzle/0046_rewarded_ad_hint.sql`). This wave is **API 0.53.0, migration 0047**; renumber only if something else lands first.
Owner: B. Consumers: Website T44 (WB-COM-01) and Admin T45 (AD-COM-01) build against the contract this wave vendors.
Same shape as [rewarded-ad-hint](rewarded-ad-hint.md) and [member-hints](member-hints.md). Brief: `../../docs/briefs/community-forum.md`.
Website questions: `../../website/docs/COMMUNITY_FORUM_PLAN.md` §8 (read only; answered in §3.13).

## 0. Gate fixes and user answers (binding; they override §1-§11 where they differ)

Gated 2026-12-10 by the coordinator's review. Base is now main 1037683 (T32 committed: API 0.52.0, migration 0046), so this wave stays **API 0.53.0, migration 0047**.
User answers recorded below (U-1..U-4). B-1..B-8 and §11 item 20 go to the Website session, not the user.

- **G1 (contract first, slices):** `docs/openapi.yaml`, the error enum, the schemas, version strings and `contracts/` get **one owner, slice S1b**, running in parallel with S1. S1 creates
  `src/forum/forum.module.ts` with every controller and service stubbed (routes registered, bodies throw `not implemented`) plus the `src/app.module.ts` line. S1b commits with those skeletons so
  OpenAPI parity (`test/openapi.e2e.test.ts`) is green from the first commit. S2-S4 then edit only their own files, never `forum.module.ts` or `openapi.yaml`.
- **G2 (one transition helper):** `src/forum/forum-comment-state.ts` (S1, unit-tested) holds the allowed-transition table and `transitionComment(tx, id, from, apply)`: lock the comment row
  `FOR UPDATE`, check the state is in `from`, then write. Every comment transition, member or admin (post's own insert aside), goes through it. Likes are one statement,
  `INSERT INTO forum_likes SELECT ... FROM forum_comments WHERE id = $1 AND state = 'visible' ON CONFLICT DO NOTHING`. Tests: parallel author-delete vs admin-remove, and approve vs author-delete, each with exactly one winner and one `forum_state_conflict` loser (or the 204 no-op for a repeated delete).
- **G3 (no `comment_count` column):** dropped. Counts are computed per page: `count(*) FILTER (WHERE state = 'visible') ... GROUP BY topic_id` over the page's topic ids, backed by a partial index `(topic_id) WHERE state = 'visible'`.
  `last_activity_at` stays a column and **can be stale-high after an erasure** (a member's comment that carried it is gone); it only orders the list. The drift caveat and the reconciliation test are removed.
- **G4 (text rules):** replaces §3.6 (the section below is already rewritten): ZWNJ U+200C, ZWJ U+200D and VS16 U+FE0F are allowed; the spoofing, invisible and noncharacter sets are refused; invisible-only text counts as empty;
  order is `isWellFormed`, NFC, checks, code-point count; 422 `forum_text_invalid` carries `extra.rule` and `extra.max`; OpenAPI schemas carry `maxLength` (code points after NFC).
- **G5 (author delete and reports):** an author delete moves every open report on that comment to `dismissed` with the system reason `comment deleted by its author`, `decided_by = 'system:forum'`, and writes one action row (`report_dismiss`, actor `system:forum`), all in the delete transaction. Test.
- **G6 (races):** the post transaction takes the topic `FOR SHARE` (an admin lock updates the topic and so waits; no comment can land after a lock commits) and takes the member's sanction advisory lock **shared**, then re-reads the sanction
  with the DB clock inside the transaction. Test ban vs post. A foreign-key violation (SQLSTATE 23503) on a member insert (comment, like, report, appeal), meaning the player was erased mid-flight, maps to 403 `account_required` (no player) or 404 `not_found` (target gone), never 500. Test post vs erase.
- **G7 (sanction serialisation):** every sanction write (suspend, ban, lift, an appeal accept that lifts) first takes `pg_advisory_xact_lock(hashtext('forum_sanction:' || member_id))`. Test two parallel suspends: exactly one wins, the other 409.
- **G8 (cursors and ids):** comments order by a new `visible_seq bigint` from a sequence assigned when the comment first becomes visible (exact, no millisecond ties); topics and other time keys carry a microsecond-exact DB text key compared with `::timestamptz`;
  admin queues order by `id`. The guarantee is **no duplicates and no skips for rows untouched while paging**; a row that commits late with an earlier key can be missed by a reader already past it. Ids are **JSON integers**, `bigint` mode `"number"` (safe below 2^53; a test asserts the identity sequences never come near it). Test: rows sharing a millisecond.
- **G9 (trust, appeals, log):** partial index `(author_id) WHERE approved_at IS NOT NULL` for the trusted check. An erased member who comes back **starts untrusted** (their approved comment is gone). `forum_moderation_actions.detail` keys are enforced by a CHECK (allowed keys only).
  **Appeals of sanctions survive erasure:** `forum_appeals.member_id` has no FK; a hook in `PlayersService.deletePlayer` (before `balance.erase`, idempotent) blanks the body and stamps `erased_at`, so a returning member cannot appeal the same ban twice (UNIQUE `sanction_id` stays). Appeals of removals die with the comment (cascade). This replaces the "no hook" claim of §3.12.
- **G10 (edge cases):** approving a pending comment on a locked or hidden topic is allowed; restoring a comment on a hidden topic leaves it absent from public reads (the topic is 404); a restored rejected comment does not make the member trusted (`approved_at` stays NULL); lock, unlock, hide and unhide do **not** bump `updated_at` (only edits do, which is what `updatedAt` fences); every admin state route returns the full updated object.
- **G11 (frontend contract):** §3.13 B-2, B-3, B-8 and §3.11 are rewritten: the viewer read, `standing`, `?around=`, `extra.reason`, the error envelope, 429 extras, the sanction object with `startsAt`, the named shapes, and the documented client rules.
- **G12 (Admin):** §3.8 is rewritten: grouped report queue, filters, `GET /v1/admin/forum/summary`, a paged and filtered admin topic list including hidden topics, an admin thread read across every state, and topic status and `locked` on queue rows.
- **G13 (limits, HTTP, gate order):** rate limit is counted **before** the transaction (decided: `ThrottlerStorage` only offers increment-and-check, so count-after-commit would need a second read path; the cost is that a 409 `topic_locked` or `comment_pending` refusal burns one unit; documented, 422 and gate refusals do not). `sendCacheable` moves from `editorial-public.controller.ts` into `src/common/http-cache.ts` and both controllers use it. 304 and 404 responses on public forum reads keep a short `Cache-Control`. Gate order is stated: `forum_closed` comes before `email_not_verified`. The demo account uses `demoAccountError()` as `role-store.ts` does (S1 checks its message; if it names roles, add a forum variant with the same 403 `forbidden`).
- **G14 (migration):** the `admin_audit_action_check` is rebased on the list as of 0046 (read from the live schema, not from memory), plus `forum_action`; `forum_moderation_actions` gets `append_only_refuse` row triggers and a TRUNCATE trigger and is added to `FROZEN_TRIGGERS`; the comments thread index matches the cursor (`(topic_id, visible_seq)`).
- **Envelope note (differs from the review's wording):** the live API puts extra fields as **top-level siblings of `error`** (`{ ...extra, error: { code, message, requestId } }`, `src/common/api-exception.filter.ts`). Changing that would touch every route, so the forum puts all its extras in one sibling object: `{ "extra": { ... }, "error": { code, message, requestId } }`, read as `body.extra.reason`, `body.extra.sanction`. Confirm in the gate; moving it into `error` would be a shared-filter change.
- **User answers 2026-12-10 (binding):** U-1 **keep** sanction, action and audit rows, including staff reason text, after account erasure (a ban survives deletion; the privacy policy should mention retained reason text). U-2 notices live on the **standing read only**, no email. U-3 the env gate stays, and **admins may post and like while it is closed** (`forum_closed` applies to members only; staff rehearse and seed). U-4 ship the five report reasons `spam, abuse, off_topic, inappropriate, other`, marked as our wording for Josh to confirm.
- **Envelope (decided):** keep the live sibling shape `{ "extra": { ... }, "error": { ... } }`; no shared-filter change.

## 1. Scope

In:
- Storage (SH-13): categories, topics, comments, likes, reports, sanctions, appeals, an append-only moderation action log (migration 0047).
- Public reads, paged by cursor: categories, a category's topics, one topic, a topic's comments. No token, cacheable.
- Member routes (verified account, a Callsign, not suspended or banned): post a comment, delete own, like and unlike, report, appeal; plus two authed reads:
  the viewer's standing and the viewer's own data on a topic.
- Staff routes (admin only, AD-COM-01): categories and topics (create, edit, hide, lock), the first-comment approval queue, the report queue, remove and
  restore a comment, suspend, ban and lift, appeal decisions, a read of the action log. Each with a reason where §3.9 says so, each audited.
- Rate limits per account, text-only storage and validation, the launch gate (§3.13 B-1), API 0.53.0 OpenAPI and regenerated `contracts/`, tests.

Out (brief and website plan): photos in comments (F-3), editing comments (F-1), reactions other than "like" (F-5), share (client-only copy link, F-6),
direct messages, anonymous posting, reputation, a moderator role (none at launch: admin only), email or push notices to members (§11 Q-notify),
forum search, a guidelines page (F-9, needs client copy), anything in the Website or Admin repos, any hosting step. Forum content never enters the
media, photo-submission or game pipeline: no forum table references `media_*`, and no media route reads a forum table.

## 2. Rulings and sources

| Claim | Source | Status |
|---|---|---|
| Forum built for launch; backend storage and routes first, then Website and Admin in parallel against the vendored contract; new migration and API minor version | "Yes, build it" 2026-12-09, `../../docs/PROJECT_STATE.md:115`; brief "Repos" | user ruling |
| Stays in scope (OI-04); SH-13 storage "topics, comments, reactions, reports, moderation actions"; AD-COM-01 moderation list; WB-COM-01 not in the proposal | `../../docs/PROJECT_STATE.md:97`; `../../docs/SRS.md:412,553,577,630` | user ruling / spec |
| Categories at launch (client names, this order): Aircraft Identification, Aviation Photography, Game Feedback & Help, Announcements | brief "What the sources fix", from `website/docs/APPROVED_WEBSITE_DIRECTION.md` | client-approved; §3.2 seeds exactly these four names, no descriptions |
| Read: anyone. Topics: admins create or edit; admins lock. Members: verified account (Google and Apple count as verified) like, share, comment. No DMs, no anonymous posting, no reputation | brief | fixed, do not change |
| First comment waits for an admin; later comments publish at once, subject to posting limits and moderation | brief | fixed |
| Moderation (admins): report queue, removals, topic locks, suspensions, bans, private appeals; every action recorded; the affected member gets a reason | brief | fixed |
| Public participation waits until an admin owns the queue and report review: "a launch gate, not code" | brief | fixed; §3.13 B-1 builds the switch |
| Forum photos are not game contributions and never enter the media pipeline | brief | fixed; text only at launch (F-3) |
| Identity: principal from a verified Firebase token only; public name = Callsign; roles from `account_roles`, admin only (no moderator role at launch) | brief; `CLAUDE.md` "Rules that must not be broken"; ADR-0002 | fixed |
| Root CLAUDE.md: the forum is "planned, not built"; "Don't invent forum links, store links or release dates" | root `../CLAUDE.md:70-74` | binds docs and messages: no invented category descriptions, guideline text or forum URLs |
| Staff routes: `@Roles("admin")` + `@SessionCookieAllowed()` + `@SkipClientVersion()`, actor from `@Principal()`; admin also needs a verified email (`src/auth/roles.ts`) | code | fact |
| `@AccountRequired()` refuses a Firebase Anonymous guest (403 `account_required`); `req.emailVerified` and `req.anonymous` come from the verified token only (`src/auth/account-required.ts`, `src/auth/firebase-auth.guard.ts:51`) | code | fact |
| Callsign is `players.callsign` (unique, `^[A-Z0-9]{3,16}$`, staff-like names reserved); it needs a `players` row (`PUT /v1/me`) then `POST /v1/callsigns/claim` (`src/players/callsign.service.ts`) | code | fact |
| Audit pattern: a staff write inserts an `admin_audit` row in the same transaction, principal only; table append-only (`append_only_refuse`, migration 0027); `src/admin/grants/pass-grant.service.ts`; reason rule `reasonOf` in `src/admin/grants/grant-schemas.ts` (trimmed, 1-500 code points, no NUL; 422 `reason_required` / `reason_invalid`) | code | fact |
| Account deletion `DELETE /v1/me` = `PlayerBalance.erase`: `DELETE FROM players`, player-owned rows cascade; role and audit rows stay (`src/players/players.service.ts:82`, ADR-0002) | code | fact |
| Rate limiting: a shared sliding window per principal and per IP; named hourly buckets on the throttler storage with 429 `rate_limited` + `Retry-After` (`src/contact/contact-limit.ts`, `src/platform/rate-limit.ts`) | code | fact |
| Keyset paging: opaque base64url JSON cursor decoded strictly before any SQL, row comparison, `limit` with a max (`src/content/editorial/editorial-archive.ts`) | code | fact |
| Public reads: `@Public()` `@SkipClientVersion()`, `public, max-age=60, stale-while-revalidate=300`, sha256 ETag, 304 (`src/content/editorial/editorial-public.controller.ts`) | code | fact |
| **Name collision:** `CommunityPublicController` (`src/content/documents/community-public.controller.ts`, `GET /v1/public/aviation-community`) is the "Aviation Community" **partner directory** (a site document), unrelated to the forum | code; `docs/plans/aviation-community.md` | fact. The new module is `src/forum`; routes under `/v1/public/forum`, `/v1/me/forum`, `/v1/admin/forum`; tests are `test/forum-*` (`test/community.e2e.test.ts` already belongs to the directory) |
| **Not ruled anywhere I found** (brief, SRS, PROJECT_STATE, website plan): report reasons, text limits, appeals on removals, pending-comment mechanics, erasure of forum data, the gate mechanism and who flips it, the rate-limit numbers | grep | ASSUMPTION, §11 |

## 3. Design

### 3.1 Module and routes

New module `src/forum` (registered in `src/app.module.ts`), three controllers over one service layer:

- `ForumPublicController` `@Public() @SkipClientVersion()`, `GET /v1/public/forum/...`. Never `@Principal()` there (it throws on public routes).
- `ForumMemberController` `@SkipClientVersion() @AccountRequired()`, `/v1/me/forum/...`. Bearer token only (no `@SessionCookieAllowed`: the website calls with the member's bearer).
- `ForumAdminController` `@Roles("admin") @SkipClientVersion()`, `/v1/admin/forum/...`, each handler `@SessionCookieAllowed()` like the grant routes.

The forum never locks `players` and never writes a ledger, so it stays outside `PlayerBalance` (`test/balance-guard.test.ts` is unaffected). It only reads
`players.callsign` and relies on `ON DELETE CASCADE` for erasure (§3.12). Ids are integers; `{c}` is a category slug, `{t}` a topic slug.

| Method and path | Who | Notes |
|---|---|---|
| `GET /v1/public/forum/categories` | anyone | `{ participationOpen, categories[] }` |
| `GET /v1/public/forum/categories/{c}/topics?limit&cursor` | anyone | topics by last activity; hidden ones left out |
| `GET /v1/public/forum/categories/{c}/topics/{t}` | anyone | the topic and its admin text |
| `GET /v1/public/forum/categories/{c}/topics/{t}/comments?limit&cursor` or `?around=<commentId>` | anyone | oldest first; visible comments and removed placeholders; `around` for permalinks |
| `GET /v1/me/forum/standing` | account | participation state, sanction, removals, appeals (B-2, B-8) |
| `GET /v1/me/forum/topics/{topicId}/viewer?commentIds=` | account | live participation, pending, recent own comments, own and liked ids (B-2) |
| `POST /v1/me/forum/topics/{topicId}/comments` | member | `{ body }` -> 201 |
| `DELETE /v1/me/forum/comments/{commentId}` | author | idempotent 204 |
| `PUT` and `DELETE /v1/me/forum/comments/{commentId}/like` | member | idempotent, 200 `{ liked, likeCount }` |
| `POST /v1/me/forum/comments/{commentId}/reports` | member | `{ reason, note? }`, 201 first time, 200 repeat |
| `POST /v1/me/forum/appeals` | the affected member | `{ sanctionId, body }` or `{ commentId, body }` |
| `GET`, `POST`, `PATCH /v1/admin/forum/categories[/{id}]` | admin | create; edit name and position |
| `GET`, `POST`, `PATCH /v1/admin/forum/topics[/{id}]` | admin | paged and filtered list incl. hidden; create; edit; hide and unhide (reason) |
| `GET /v1/admin/forum/topics/{id}/comments?state` | admin | the thread in every state |
| `GET /v1/admin/forum/summary` | admin | `{ pendingComments, openReports, openAppeals }` |
| `GET /v1/admin/forum/comments/{id}/reports` | admin | the individual reports of one comment, with reporters |
| `POST /v1/admin/forum/topics/{id}/lock`, `/unlock` | admin | reason required |
| `GET /v1/admin/forum/queue/comments?cursor` | admin | pending first comments, oldest first |
| `POST /v1/admin/forum/comments/{id}/approve` | admin | pending -> visible |
| `POST /v1/admin/forum/comments/{id}/remove` | admin | reason; from pending (reject) or visible |
| `POST /v1/admin/forum/comments/{id}/restore` | admin | reason; removed -> visible |
| `GET /v1/admin/forum/reports?status&reason&categoryId&topicId&cursor` | admin | grouped by comment, default `open` |
| `POST /v1/admin/forum/comments/{id}/reports/dismiss` | admin | reason; dismisses every open report of the comment |
| `GET /v1/admin/forum/members/{principal}` | admin | Callsign, standing, sanction history, recent comments, appeals |
| `POST /v1/admin/forum/members/{principal}/suspend`, `/ban` | admin | suspend `{ endsAt, reason }`; ban `{ reason }` |
| `POST /v1/admin/forum/sanctions/{id}/lift` | admin | reason |
| `GET /v1/admin/forum/appeals?status&cursor` | admin | default `open` |
| `POST /v1/admin/forum/appeals/{id}/decide` | admin | `{ decision: "accept" or "reject", reason }` |
| `GET /v1/admin/forum/actions?member&kind&actor&commentId&cursor` | admin | the action log, newest first |

`{principal}` uses the existing `AccountPrincipalPipe`. Staff find a member by Callsign through the existing admin player search (`src/admin/players`); the forum adds no search.

### 3.2 Tables (migration 0047)

All timestamps come from the database clock (`src/database/clock.ts`), never the process clock. Names `forum_*`.

- `forum_categories`: `id` identity PK, `slug` UNIQUE (`^[a-z0-9]+(-[a-z0-9]+)*$`, 3-60), `name` (1-80), `position` int, `created_at`, `updated_at`.
  **Seeded by the migration with exactly the four client names** (slugs `aircraft-identification`, `aviation-photography`, `game-feedback-help`,
  `announcements`; positions 1-4), no descriptions (none supplied). Staff can add or rename through the admin route. No delete route.
- `forum_topics`: `id` identity PK, `category_id` FK (restrict), `slug` (same pattern; UNIQUE with `category_id`; **immutable** so shared links stay stable),
  `title` (3-120 code points), `body` (admin text, 1-20,000), `status` `'published' | 'hidden'`, `locked_at` and `locked_by` (both or neither, CHECK),
  `last_activity_at` NOT NULL (= `created_at` until a comment becomes visible; can be stale-high after an erasure; there is **no `comment_count` column**, counts are computed per page, §3.11), `created_by`, `created_at`,
  `updated_at`. The category never changes. Index `(category_id, last_activity_at DESC, id DESC) WHERE status = 'published'`.
- `forum_comments`: `id` bigint identity PK (JSON integer, drizzle `mode: "number"`), `topic_id` FK (restrict), `author_id` text NOT NULL **FK `players` ON DELETE CASCADE**, `body`,
  `state` `'pending' | 'visible' | 'removed' | 'deleted'` (CHECK), `created_at`, `visible_at` (NULL until first shown) and `visible_seq` bigint (from sequence `forum_visible_seq`, assigned when the comment first becomes visible; it orders the thread and the cursor),
  `approved_by` and `approved_at` (set only by an admin approval), `removed_by`, `removed_at`, `removal_reason` (all three exactly when `state = 'removed'`, CHECK),
  `deleted_at`. CHECKs: `char_length(body) <= 2000`; `state = 'deleted'` has `body = ''`; `state = 'visible'` has `visible_at`.
  Indexes: `(topic_id, visible_seq) WHERE visible_seq IS NOT NULL AND state IN ('visible','removed')` (the thread read, matches the cursor); `(topic_id) WHERE state = 'visible'` (page counts); `(author_id) WHERE approved_at IS NOT NULL` (the trusted check);
  **UNIQUE `(author_id) WHERE state = 'pending'`** (one waiting comment per member, enforced by the database, so no advisory lock);
  `(created_at, id) WHERE state = 'pending'` (the queue); `(author_id, created_at DESC)`.
- `forum_likes`: PK `(comment_id, member_id)`; `comment_id` FK comments CASCADE; `member_id` text **FK `players` CASCADE**; `created_at`; index `(member_id, comment_id)`.
- `forum_reports`: `id` identity PK, `comment_id` FK comments CASCADE, `reporter_id` text NULL **FK `players` ON DELETE SET NULL** (the report outlives an erased reporter),
  `reason` CHECK in the §3.13 B-4 enum, `note` NULL (<= 500), `status` `'open' | 'dismissed' | 'actioned'`, `created_at`, `decided_by`, `decided_at`,
  `decision_reason` (all three exactly when not open, CHECK). UNIQUE `(comment_id, reporter_id)`. Index `(created_at, id) WHERE status = 'open'`.
- `forum_sanctions`: `id` identity PK, `member_id` text NOT NULL (**no FK**, like `account_roles`: erasing game data never lifts a sanction),
  `kind` `'suspension' | 'ban'`, `reason` (1-500), `starts_at`, `ends_at` (CHECK `(kind = 'ban') = (ends_at IS NULL)` and `ends_at > starts_at`), `issued_by`,
  `lifted_at`, `lifted_by`, `lift_reason` (all or none, CHECK). **UNIQUE `(member_id) WHERE kind = 'ban' AND lifted_at IS NULL`**. Active = `lifted_at IS NULL AND
  (ends_at IS NULL OR ends_at > now)`, computed at read time; there is no expiry job. Index `(member_id, id DESC)`.
- `forum_appeals`: `id` identity PK, `member_id` text (**no FK**: appeals of sanctions survive erasure, §3.12), `erased_at` NULL (CHECK `body <> '' OR erased_at IS NOT NULL`), `sanction_id` FK sanctions NULL, `comment_id` FK comments CASCADE NULL (CHECK: exactly one),
  `body` (1-1000), `status` `'open' | 'accepted' | 'rejected'`, `created_at`, `decided_by`, `decided_at`, `decision_reason` (all three exactly when not open, CHECK).
  **UNIQUE `(sanction_id)` and UNIQUE `(comment_id)`: one appeal per target, ever** (a rejected appeal is final; ASSUMPTION F-12). Index `(created_at, id) WHERE status = 'open'`.
- `forum_moderation_actions`: **append-only** (§3.9). `id` bigint identity PK, `actor`, `kind` (CHECK list in §3.9), `reason` NULL, `member_id` NULL (the affected member, **no FK**),
  `comment_id`, `topic_id`, `sanction_id`, `appeal_id`, `report_id` (plain bigints, **no FKs**, so no cascade can touch the log), `detail` jsonb NOT NULL (allowed keys only, enforced by a CHECK; ids and counts, never comment text),
  `created_at`. CHECK: the reason-required kinds have a non-blank reason. Indexes `(member_id, id DESC)`.
- `admin_audit_action_check` widened with one value, `forum_action` (drop and re-add the CHECK as 0021/0043/0044 did; `ADMIN_AUDIT_ACTIONS` in `src/db/enums.ts`).

### 3.3 State machines

**Comment** (`forum_comments.state`):

```
 post by a trusted member ----------------------------> visible (visible_at = now)
 post by a member with no approved comment yet -------> pending
 pending --approve (admin)---------> visible   (approved_by/at, visible_at = now)
 pending --remove (admin, reason)--> removed   (never shown: visible_at stays NULL; the member sees the reason)
 pending --author delete-----------> deleted
 visible --remove (admin, reason)--> removed   (a placeholder stays in the public thread)
 visible --author delete-----------> deleted   (body wiped; left out of the thread)
 removed --restore (admin, reason, or an accepted appeal)--> visible (visible_at = coalesce(visible_at, now))
 author delete of a removed comment: 409 forum_state_conflict (the evidence stays); of a deleted one: 204 no-op
```

- "Trusted" = the member has at least one comment with `approved_at IS NOT NULL`. It stays true after later removals (sanctions are the tool for a bad actor).
  A first comment that was removed or deleted without approval leaves the member untrusted: the next comment is pending again.
- While a comment of theirs is pending, a new post is **409 `comment_pending`** (the partial unique index; the service maps the unique violation).
- Becoming visible (post by a trusted member, approve, restore of a never-shown comment) assigns `visible_seq` and bumps the topic's `last_activity_at`, in the same transaction. Counts are never stored (§3.11).
- **Every comment transition goes through `transitionComment`** (G2): `FOR UPDATE` on the comment, state check, write. Edge cases (G10): approve on a locked or hidden topic is allowed; a restore on a hidden topic stays hidden from public reads; a restored rejected comment does not make the member trusted.

**Sanction:** issued -> active until `ends_at` (a ban never ends) -> lifted by an admin or by an accepted appeal. Never edited otherwise. A suspension may not overlap another
unlifted, unexpired suspension (409 `forum_state_conflict`); a ban over a suspension is allowed and wins; a second unlifted ban is refused by the unique index (409). Standing = ban if
any active ban, else suspension if any active suspension (the one ending last), else ok.

**Appeal:** `open -> accepted | rejected`, decided once by an admin with a reason.
- On an author delete of a comment, its open reports move to `dismissed` (system reason, same transaction, action row; G5).
- Targets: an **active** sanction of the caller, or a comment of the caller in state `removed` (B-6: removals are appealable).
- Accept on a sanction lifts it (`lifted_by` = the deciding admin, `lift_reason` = the decision reason); accept on a removal restores the comment. Both in the decision transaction.
  Reject changes nothing else.
- A target that stopped qualifying when the appeal is decided (suspension expired, ban lifted, comment already restored): the decision is recorded, no side effect (action `detail` says `noop`).

**Report:** `open -> dismissed` (admin, reason) or `actioned` (an admin removed the comment: every open report of that comment becomes `actioned` in the removal transaction,
`decision_reason` = the removal reason), or `dismissed` by the system when the author deletes the comment (G5). Only a `visible` comment can be reported (else 404 `not_found`: members never see other ids).

### 3.4 Who can do what

| Action | No token | Guest (anonymous) | Not verified | Verified, no Callsign | Member, ok standing | Suspended | Banned | Admin |
|---|---|---|---|---|---|---|---|---|
| Public reads | yes | yes | yes | yes | yes | yes | yes | yes |
| `GET /me/forum/*` | 401 | 403 `account_required` | yes | yes | yes | yes | yes | yes |
| Comment, like, report | 401 | 403 `account_required` | 403 `email_not_verified` | 403 `callsign_required` | yes | 403 `forum_suspended` | 403 `forum_banned` | as a member |
| Delete own comment, appeal | 401 | 403 | n/a | n/a | yes | yes | yes | yes |
| Any `/v1/admin/forum/*` | 401 | 403 `forbidden` | 403 | 403 | 403 | 403 | 403 | yes |

- The shared demo account is view-only: any member write is 403 `forbidden` (`isDemoPrincipal`). The photographer role is irrelevant: it grants nothing here.
- "Verified" = `req.emailVerified === true` from the verified token; Google and Apple sign-ins arrive verified. The server never trusts a client claim.
- An admin is sanctionable like anyone (their admin routes are unaffected). Whether staff comments carry a badge is not in the brief: none (§11 Q-badge).

### 3.5 Member write pipeline (the order is part of the contract)

For `POST .../comments` (likes and reports run the same prefix up to step 6):

1. Global guards: 401, the per-principal bucket, `@AccountRequired` (guest -> 403 `account_required`).
2. Participation switch off -> 403 `forum_closed`. **This comes before `email_not_verified`**, so a client in the closed state never prompts for verification. Comments, likes and reports are gated; delete-own and appeals are not. `forum_closed` is authoritative over any cached `participationOpen`.
3. Demo account -> 403 `forbidden` via `demoAccountError()` (G13).
4. `emailVerified !== true` -> 403 `email_not_verified`. The token carries the claim, so after verifying the client must force-refresh its ID token.
5. No `players` row or no Callsign -> 403 `callsign_required`.
6. Standing from the database clock: active ban -> 403 `forum_banned`; active suspension -> 403 `forum_suspended`; both carry `extra.sanction = { id, kind, reason, startsAt, endsAt }`. (Re-read inside the transaction at step 10.)
7. Body shape (strict zod) -> 400 `invalid_request`; text rules (§3.6) -> 422 `forum_text_invalid` with `extra.rule` and `extra.max`. Not counted against the rate limit.
8. Topic by id exists and is `published`, else 404 `not_found`.
9. Forum rate limit (§3.10): counted here, before the transaction (G13) -> 429 `rate_limited` with `Retry-After`, `extra.bucket` and `extra.retryAfterSeconds`.
10. One transaction: `pg_advisory_xact_lock_shared(hashtext('forum_sanction:' || member))`, re-read the sanction with the DB clock (a ban or suspension that committed since step 6 wins); read the topic `FOR SHARE`; locked -> 409 `topic_locked`; trusted?
    (`EXISTS` on the partial index of approved comments) decides `visible` (assign `visible_seq`, bump `last_activity_at`) or `pending`; insert; a unique violation on the pending index -> 409 `comment_pending`; a 23503 -> 403 `account_required` (G6).
11. 201 `{ comment }` with `state: "visible" | "pending"`. A pending comment is returned to its author only.

### 3.6 Text only: validation, sanitising, storage

One pure module `src/forum/forum-text.ts` serves comments, appeals, report notes, topic titles and bodies; moderation reasons reuse `reasonOf` (exported from `grant-schemas.ts`, no behaviour change).

**Order:** (1) JSON string, `isWellFormed()` (Node >= 22.13, the engine floor) else `invalid_unicode` (Postgres would answer 500 on a lone surrogate); (2) NFC; (3) `\r\n` and `\r` -> `\n`, each tab -> one space, trim, runs of 3 or more `\n` -> 2;
(4) the character checks; (5) empty check; (6) the code-point count against the field's maximum (counted after NFC, so the contract says "code points after NFC").

- **Allowed on purpose:** U+200C (ZWNJ, needed for Persian), U+200D (ZWJ, emoji sequences), U+FE0F (emoji variation selector).
- **Refused (`bad_characters`):** NUL and other C0/C1 controls except `\n`; U+200B, U+200E, U+200F, U+202A-U+202E, U+2060-U+2064, U+2066-U+2069, U+FEFF, U+2028, U+2029, U+00AD, U+180E, U+FFF9-U+FFFB,
  U+E0000-U+E007F, and the noncharacters (U+FDD0-U+FDEF and U+xxFFFE / U+xxFFFF in every plane). These enable spoofed or hidden text.
- **Invisible-only is empty:** after removing whitespace, U+200C, U+200D, U+FE0F, U+2800 (braille blank), U+3164 and U+115F (Hangul fillers), nothing is left -> `empty`.
- 422 `forum_text_invalid` carries `extra.rule` in `empty | too_long | bad_characters | invalid_unicode` and `extra.max` (the field's limit, for every rule). The OpenAPI string schemas carry `maxLength`; the contract states lengths count code points after NFC.
- **No HTML handling at all:** text is stored verbatim as typed after the rules above, never stripped, decoded, escaped or converted. `<script>` is just characters. The contract says every text field is plain text: clients render it as text
  (paragraphs on blank lines, no Markdown, no auto-linking, F-8). The API returns only `application/json` with `nosniff`; no field is ever served as `text/html`. Rejecting `<` or `&` would break honest aircraft talk.
- URLs are plain text and **not blocked** by the backend (first-comment approval and reports are the control; ASSUMPTION F-8b).
- Limits: §3.13 B-4. Callsigns are shown as stored (already `[A-Z0-9]{3,16}`).
- Tests: an emoji ZWJ sequence round-trips byte for byte; Persian text with ZWNJ is accepted; each refused code point, each `extra.rule`, invisible-only text, a lone surrogate, a decomposed accent normalised to NFC before counting.

### 3.7 Likes, reports, appeals

- **Like** is idempotent by construction: `PUT` = `INSERT ... ON CONFLICT DO NOTHING`, `DELETE` = delete where present; both answer 200 `{ liked, likeCount }` whichever came first, so a double
  tap or a retry is harmless. Only a `visible` comment can be liked (else 404). A member may like their own comment, and likes and reports work on a locked topic (ASSUMPTIONs F-5b, F-5c).
  Unlike is gated with the other writes (a suspended member cannot touch likes either).
- **Report:** reason from the enum plus an optional note; a member cannot report their own comment (409 `forum_state_conflict`); one report per member per comment (a repeat returns 200 with
  the existing one, no second row). (Likes are the single INSERT ... SELECT of G2.) A reporter name never reaches the author or the public.
- **Appeal:** §3.3. Body 1-1000. The caller must own the target (else 404). 409 `forum_state_conflict` when the target does not qualify or already has an appeal. Needs a `players` row (the member exists).

### 3.8 Moderation queue and staff routes (for the Admin, T45)

- **Summary** `GET /v1/admin/forum/summary` -> `{ pendingComments, openReports, openAppeals }` (counts for the desk's badges).
- **Approval queue** `GET /v1/admin/forum/queue/comments?limit&cursor&categoryId&topicId`: pending comments oldest first (by `id`), each `{ id, topic { id, slug, title, status, locked, category }, author { principal, callsign }, body,
  createdAt, memberHistory { approvedComments, removedComments, activeSanction } }`. Approving on a locked or hidden topic is allowed (G10). An action on a comment that is no longer pending is 409 `forum_state_conflict` (`extra.reason = "not_pending"`).
- **Report queue** `GET /v1/admin/forum/reports?status=open&limit&cursor&categoryId&topicId&reason`: **grouped by comment**, `{ comment { id, state, body, author, topic { id, slug, title, status, locked, category } }, reportCount, reasons[] (distinct, with counts),
  firstReportedAt }`, ordered by `firstReportedAt` then comment id. Dismissing is per comment (every open report of it, one reason, one action row each) or removing the comment (which actions them all). Reporter principals are in a separate staff-only
  `GET .../comments/{id}/reports` read. `status=open` is the default; the other values show dismissed and actioned groups.
- **Thread read for staff** `GET /v1/admin/forum/topics/{id}/comments?limit&cursor&state` shows every comment of a topic in every state (pending, visible, removed, deleted metadata without body) with author principal and Callsign, so staff see context around a report.
- **Topic list** `GET /v1/admin/forum/topics?limit&cursor&categoryId&status&locked` is paged and filtered and **includes hidden topics** (the public list does not). Order `(id DESC)`.
- **Members:** `GET .../members/{principal}` returns Callsign, standing, every sanction (newest first), the last 20 comments with state and the member's appeals. Suspend takes `{ endsAt, reason }` (`endsAt` ISO-8601 with offset, in the future;
  reuse 422 `end_date_required` / `end_date_not_future`); ban takes `{ reason }`; lift takes `{ reason }`. Sanctioning a principal with no `players` row is allowed. All sanction writes take the advisory lock (G7).
- **Appeals:** `GET .../appeals?status=open&limit&cursor` shows the body, the target (the sanction, or the removed comment with its removal reason) and the member's Callsign. Decide takes `{ decision, reason }`.
- **Action log:** `GET /v1/admin/forum/actions?limit&cursor&member&kind&actor&commentId`, newest first.
- **Topics and categories:** create and edit are editorial, not moderation (no reason); hide, unhide, lock and unlock need a reason. Edits carry the `updatedAt` the admin loaded; a stale one is 409 `version_conflict` (existing code), nothing written.
  Only edits bump `updated_at`; lock, unlock, hide and unhide do not (G10), so a lock never makes an admin's open edit form stale. Topic create takes `categoryId`, `slug`, `title`, `body`; category and slug cannot change afterwards.
- **Every admin state route returns the full updated object** (comment, topic, sanction, appeal, report group), not a bare 204.
- Every state-changing route runs in one transaction: comment transitions through `transitionComment` (G2), the change, the action row and the `admin_audit` row. A refusal changes nothing.

### 3.9 Audit trail

Two records per staff action, one transaction, same pattern as `pass_grant`:

1. `forum_moderation_actions` (the forum's own; system actions such as the author-delete dismissal use actor `system:forum`; append-only; its member-facing subset feeds `standing`): `append_only_refuse` triggers for UPDATE, DELETE and TRUNCATE, added by hand at
   the end of the migration as in 0027 (no player FK, so no cascade exception is needed). Kinds: `category_create`, `category_edit`, `topic_create`, `topic_edit`, `topic_hide`,
   `topic_unhide`, `topic_lock`, `topic_unlock`, `comment_approve`, `comment_remove`, `comment_restore`, `report_dismiss`, `sanction_suspend`, `sanction_ban`, `sanction_lift`,
   `appeal_accept`, `appeal_reject`. **A non-blank reason is required (CHECK) for every kind except the create, edit and approve kinds.** The reason is member-facing, so staff write it for the member.
2. One `admin_audit` row: `action = 'forum_action'`, `target` = the member principal or `forum:<kind>:<id>`, `detail = { actionId, kind, reasonLength }`, so the existing audit read shows forum
   activity beside every other staff action. No comment text, no email, principal only.

A member's own writes (post, delete, like, report, appeal) are rows in their own tables with timestamps, not staff actions. "What happened to me" is `GET /v1/me/forum/standing`.
No private staff note is stored (§11 Q-note).

### 3.10 Rate limits (F-2) and settings

Every route already sits under the shared per-principal bucket (authed) or per-IP bucket (public). The forum adds named buckets on the throttler storage, built like `ContactLimit`, keyed by principal:

| Bucket | Default | Env |
|---|---|---|
| comments per hour | 6 | `FORUM_COMMENTS_PER_HOUR` |
| comments per day | 30 | `FORUM_COMMENTS_PER_DAY` |
| reports per hour | 20 | `FORUM_REPORTS_PER_HOUR` |
| likes per hour | 300 | `FORUM_LIKES_PER_HOUR` |

Over any of them: 429 `rate_limited` with `Retry-After`, `extra.bucket` (`hour` or `day`) and `extra.retryAfterSeconds` (the website shows "try again in N minutes"). Counted before the transaction (G13): a 409 `topic_locked` or `comment_pending` refusal burns one unit; 422 and gate refusals do not. Appeals need no bucket (one per target, ever). Staff routes use only the shared bucket.
The numbers are conservative guesses, ASSUMPTION F-2: strict bounded ints in `src/config/config.module.ts`, changeable by env without code, in the README env table.

### 3.11 Reads, paging and caching

- **Cursor paging (G8):** opaque base64url JSON, decoded strictly (exact keys, safe ints, a text key matching a strict timestamp pattern) before any SQL; `limit` default 20, max 50; response `nextCursor: string | null`.
  Comments: order `visible_seq ASC`, cursor `{ s }`, index `(topic_id, visible_seq) WHERE visible_seq IS NOT NULL AND state IN ('visible','removed')`. Topics: `(last_activity_at DESC, id DESC)`, cursor `{ a, i }` where `a` is the DB text form
  (`last_activity_at::text`, microsecond exact) compared as `(last_activity_at, id) < ($a::timestamptz, $i)`. Admin lists order by `id`. A bad cursor, repeated key or unknown key is 400 `invalid_request` (strict zod, as `archiveQuery`).
  Guarantee: **no duplicates and no skips for rows untouched while paging**; it is not a snapshot. New `src/forum/forum-cursor.ts`; the editorial code is not edited. Test: rows sharing a millisecond.
- **Permalinks:** the comments read takes `?around=<commentId>`: it returns the page that contains that comment (a window of `limit` rows starting at the page boundary containing it, with `nextCursor` and a `prevCursor`). Placeholders resolve too. An id that is
  not visible or removed-after-shown (pending, deleted, never shown, another topic) -> 404 `not_found`. Mutually exclusive with `cursor` (400 if both).
- **What the public read returns:** a hidden topic is 404; `visible` comments as full objects; `removed` comments that were shown before as placeholders (no body, author or reason); **pending, deleted and never-shown removed comments are absent**.
  Placeholders are **not counted** in `commentCount` or `likeCount`. Counts are computed per page (G3). Likes: one grouped count over the page's ids.
- **Shapes (named in OpenAPI):**
  - `ForumCategory { id, slug, name, position, topicCount, lastActivityAt | null }` (published topics only).
  - `ForumTopic { id, slug, categorySlug, title, body (detail read only), locked, commentCount, lastActivityAt, createdAt, participationOpen (detail read) }`.
  - `ForumComment { id, state: "visible" | "pending", body, callsign, publishedAt | null, likeCount }`. **Only the Callsign: never a principal, email or account id.** A future staff badge would be an additive `author.staff` field, not a change to these.
  - `ForumCommentPlaceholder { id, state: "removed", publishedAt }`.
  Integers are JSON numbers (ids, counts, seq).
- **Caching:** public reads send a sha256 ETag, 304, and `Cache-Control: public, max-age=60, stale-while-revalidate=300` for categories, topics and one topic (the editorial constant) and **`public, max-age=30, stale-while-revalidate=60` for comments**.
  `sendCacheable` moves from `editorial-public.controller.ts` into `src/common/http-cache.ts` and both controllers use the one copy (S1 owns that edit; editorial tests must stay green). A 304 repeats `Cache-Control` and `ETag`; a 404 on a public forum read
  sends `Cache-Control: public, max-age=30` through `ApiError` headers (test it survives the global filter). A removal can stay in a shared cache about 90 seconds (plus the website's 60 s). Every `/v1/me/forum` read and every write is `private, no-store`.
- The public envelope carries `participationOpen` on the categories and topic reads. **`forum_closed` on a write is authoritative over a cached `participationOpen`**; the client treats the error as the truth and refreshes.

### 3.12 Account erasure (`DELETE /v1/me`)

`players` delete cascades by foreign key for member-owned rows; one small hook handles the appeals (G9). `PlayerBalance.erase` itself is unchanged.
- **Deleted by cascade:** the member's comments in every state (removed ones too), their likes, their appeals of removals (with the comment).
- **Kept, reporter blanked:** reports they filed (`reporter_id` -> NULL).
- **Kept, blanked by the hook:** their appeals of sanctions (`body = ''`, `erased_at` set) so the UNIQUE `sanction_id` still stops a second appeal after the member returns. The hook (`ForumErasure.blankAppeals(principal)`, idempotent) runs in `PlayersService.deletePlayer` before `balance.erase`; if the erase then fails, a retry is harmless.
- **Kept:** sanctions, moderation actions and `admin_audit` rows: principal text and the staff-written reason, no email (like `account_roles` and the audit table, ADR-0002). A ban survives deletion: a later `PUT /v1/me` with the same Firebase uid is still banned. Open user question U-1.
  The log holds ids and counts only, never comment text.
- **Returning member** starts untrusted (their approved comment is gone) and has no comments; `last_activity_at` of topics can read stale-high (G3).
- A member with no `players` row cannot comment (no Callsign), so no comment, like or report can exist for a principal without one; a race with erase is the 23503 mapping of G6.

### 3.13 Contract answers B-1..B-8 (for Website T44 and Admin T45)

**Error envelope (all routes).** `{ "extra": { ... }, "error": { "code", "message", "requestId" } }`; `extra` is present only where this plan names fields, read as `body.extra.reason`, `body.extra.sanction` (see the envelope note in §0). Closed enum `extra.reason` accompanies every `forum_state_conflict`:
`not_pending`, `not_visible`, `not_removed`, `already_decided`, `own_comment`, `already_appealed`, `not_appealable`, `sanction_exists`, `not_active`, `removed_cannot_delete`. The sanction object is `{ id, kind, reason, startsAt, endsAt | null }`.

**B-1, where the launch gate lives and how a client reads it.** A backend environment switch `FORUM_PARTICIPATION=on|off`, **default `off`** (pattern `LEVELPLAY_REWARDS`; strict enum, anything else fails at startup). Clients read `participationOpen: boolean` in the public categories and
topic-detail responses, and live in `GET /v1/me/forum/standing` and `.../viewer`. Off: reading works, staff routes work (admins can set up topics and work the queue before opening), and comment, like and report answer 403 `forum_closed` for everyone, admins included (U-3);
delete-own and appeals still work. `forum_closed` is authoritative over a cached `participationOpen`. Turning it on in hosted dev or prod is a hosting change that needs the user's explicit sign-off, which is the point (the brief's "an admin owns the queue" gate). Not an admin-flippable row (§11 Q-gate).

**B-2, public read versus the viewer's own data.** Yes. The public topic and comments reads never include a pending comment, are identical for every visitor and are cacheable. A separate authed `no-store` read, `GET /v1/me/forum/topics/{topicId}/viewer?commentIds=1,2,3` (up to 50 ids, the page the client shows), returns:
`{ topicId, participationOpen (live), canParticipate, blockedBy, commentsNeedApproval, pending: Comment | null (only if it is on this topic), recent: Comment[] (the viewer's own visible comments on this topic from the last 10 minutes, so a fresh post shows before the public cache turns over),
mine: number[] (of the requested ids, the viewer's own visible comments), liked: number[] (of the requested ids, the ones the viewer liked) }`. Without `commentIds`, `mine` and `liked` cover the newest 200 and the response carries `truncated: true` when more exist.
`commentsNeedApproval` is true when the member has no approved comment yet (their next post will be pending).

**B-3, error codes.** New codes join `ERROR_CODES` and the OpenAPI enum. `blockedBy` values: `null | "closed" | "demo" | "email_not_verified" | "callsign_required" | "suspended" | "banned"`.

| Case | Status | Code | `extra` |
|---|---|---|---|
| Not signed in | 401 | `unauthorized` (existing) | |
| Guest (anonymous) | 403 | `account_required` (existing) | |
| Participation closed | 403 | `forum_closed` (new) | |
| Demo account | 403 | `forbidden` (existing) | |
| Email not verified | 403 | `email_not_verified` (new) | |
| No Callsign, or no player row | 403 | `callsign_required` (new) | |
| Suspended | 403 | `forum_suspended` (new) | `sanction` |
| Banned | 403 | `forum_banned` (new) | `sanction` |
| Topic locked | 409 | `topic_locked` (new) | |
| Rate limited | 429 | `rate_limited` (existing) | `bucket: "hour" | "day"`, `retryAfterSeconds`; header `Retry-After` |
| First comment pending | not an error: 201 with `comment.state = "pending"`. A second post while one waits: 409 | `comment_pending` (new) | |
| Text rule broken | 422 | `forum_text_invalid` (new) | `rule`, `max` |
| Wrong state for the action | 409 | `forum_state_conflict` (new) | `reason` (closed enum above) |
| Unknown or hidden topic; comment not visible | 404 | `not_found` (existing) | |

Client rules: after the member verifies their email the client **force-refreshes the Firebase ID token** (the claim is in the token); gate order is in §3.5 (`forum_closed` before `email_not_verified`).

**B-4, limits and report reasons.** Comment 1-2,000; appeal 1-1,000; report note 0-500; moderation reason 1-500 (the existing `reasonOf`); topic title 3-120; topic body 1-20,000; **all counted in code points after NFC** (§3.6) and given as `maxLength` in the schemas.
Report reasons are an enum in the contract, built at the default (U-4, ours not client copy): `spam`, `abuse`, `off_topic`, `inappropriate`, `other`. The website maps them to labels.

**B-5, a member with no Callsign.** Cannot comment, like or report: 403 `callsign_required`. The public name is the Callsign, joined live from `players.callsign` on every read (a later change renames old comments; erasure deletes them). No fallback name ("Pilot" is a reserved placeholder; a guessable name invites impersonation).

**B-6, removed comments and appeals.** A removed comment that was shown before stays in the thread as a **placeholder** (no text, author or reason; links and anchors keep working; not counted). A rejected pending comment and an author-deleted comment are left out. **Removals are appealable as well as sanctions**
(one appeal per target). The author reads the removal reason in `standing.removedComments`.

**B-7, paging.** Cursor (keyset): `?limit=` (default 20, max 50) and `?cursor=` (opaque); response carries `nextCursor`, `null` on the last page. Topics newest activity first; comments oldest first by when they became visible; `?around=<commentId>` for permalinks (§3.11). No page numbers, no totals except `commentCount`/`topicCount`.
The guarantee is no duplicates and no skips for untouched rows, not a snapshot.

**B-8, appeal status read.** `GET /v1/me/forum/standing` returns `{ participationOpen, emailVerified, callsign, canParticipate, blockedBy, commentsNeedApproval, sanction: { id, kind, reason, startsAt, endsAt, appeal } | null, pendingComment,
removedComments: [{ id, topicId, topicSlug, categorySlug, removedAt, reason, appeal }] (newest 20), appeals: [{ id, target: "sanction" | "removal", targetId, status, createdAt, decidedAt, decisionReason }] (newest 20) }`.
`appeal` is the same appeal object or null. A guest gets 403 `account_required`. `POST /v1/me/forum/appeals` answers the created appeal in the same shape. A staff badge, if ever wanted, arrives as an additive `author.staff` (§11 Q-badge).

## 4. Contract and API version

API **0.53.0**, additive (no existing route or schema changes). `docs/openapi.yaml`: changelog 0.53.0 (read-first: new routes, new error codes, the switch, placeholder and pending semantics, "plain text only"),
every route of §3.1 and §3.8 (written by S1b, G1) with strict request schemas and `maxLength` (`additionalProperties: false`), new schemas (`ForumCategory`, `ForumTopic`, `ForumComment`, `ForumCommentPlaceholder`, `ForumStanding`, `ForumAppeal`, `ForumSanction`,
admin views), new error codes in the shared enum, `security: []` on the four public routes. Version strings in `test/api.test.ts` and `test/session-cookie.e2e.test.ts`; `npm run contracts:write` regenerates
`contracts/` (never hand-edit); Website and Admin vendor it verbatim (`test/openapi.e2e.test.ts` fails on drift of routes, codes and enums). `docs/ARCHITECTURE.md` gains a "Community forum" section (module, what it
stores, what it deliberately does not). New env: `FORUM_PARTICIPATION`, `FORUM_COMMENTS_PER_HOUR`, `FORUM_COMMENTS_PER_DAY`, `FORUM_REPORTS_PER_HOUR`, `FORUM_LIKES_PER_HOUR` in `.env.example` and the README table.

## 5. Migration 0047

`drizzle/0047_community_forum.sql` via `npm run db:generate`, then hand edits at the end (pattern of 0011, 0024, 0027):
- create the eight `forum_*` tables with the constraints and indexes of §3.2, a sequence `forum_visible_seq`;
- seed the four categories (`INSERT ... ON CONFLICT (slug) DO NOTHING`);
- drop and re-add `admin_audit_action_check`, **rebased on the list as of 0046** (copy the live CHECK from `drizzle/0046_*.sql` and `src/db/schema.ts`, not an older migration; T32 may have added values), plus `forum_action`; update `ADMIN_AUDIT_ACTIONS` to match;
- `forum_moderation_actions`: `append_only_refuse` BEFORE UPDATE OR DELETE row trigger and a BEFORE TRUNCATE statement trigger, and `forum_moderation_actions: "forum_moderation_actions_append_only"` added to `FROZEN_TRIGGERS` in `test/frozen-cleanup.ts`;
  a CHECK on `detail` allowing only the keys `{ kind-specific ids, count, noop, previousStatus, endsAt, reasonLength }` (`detail - ARRAY[...] = '{}'::jsonb`);
- review the SQL by eye; update `src/db/schema.ts` (ids as `bigint({ mode: "number" })`) and `src/db/enums.ts`; `test/schema-parity.ts` compares the CHECK literals with the TS enums (comment states, topic status, report reasons and status, sanction kinds, appeal status, action kinds, admin audit actions).
- Rollback: before the first comment, a clean drop of the tables plus narrowing the CHECK; afterwards it destroys member content, so **rollback after launch is the switch** (`FORUM_PARTICIPATION=off`), not the migration.
- Apply on a fresh DB and on a DB at 0046.

## 6. Code (file ownership by slice)

- `src/forum/forum.module.ts` (S1 creates it with every controller and service stubbed; registered in `src/app.module.ts`): `forum-public.controller.ts`, `forum-member.controller.ts`, `forum-admin.controller.ts`.
- Pure helpers (S1): `forum-text.ts` (§3.6), `forum-cursor.ts`, `forum-standing.ts`, `forum-schemas.ts` (zod bodies and queries), `forum-limit.ts` (buckets in the `ContactLimit` shape), `forum-comment-state.ts` (G2), `forum-actions.ts` (the one function that writes an action row plus its `admin_audit` row), `forum-erasure.ts` (G9 hook).
- Services: `forum-read.service.ts` (S2), `forum-member.service.ts` (S3), `forum-admin.service.ts` (S4).
- Shared files (S1): `src/db/schema.ts`, `src/db/enums.ts`, `drizzle/0047_*`, `src/common/errors.ts` (new codes: `email_not_verified`, `callsign_required`, `forum_closed`, `forum_suspended`, `forum_banned`, `topic_locked`, `comment_pending`, `forum_text_invalid`, `forum_state_conflict`),
  `src/config/config.module.ts` (the five env vars, `AppConfig.forum`), `src/admin/grants/grant-schemas.ts` (export `reasonOf`), `src/common/http-cache.ts` (`sendCacheable`) and `src/content/editorial/editorial-public.controller.ts` (use it), `src/players/players.service.ts` (call the erasure hook).
- Contract (S1b only): `docs/openapi.yaml`, `contracts/`, version strings in `test/api.test.ts` and `test/session-cookie.e2e.test.ts`, `test/openapi.e2e.test.ts` expectations.
- Docs (S6): `.env.example`, `README.md`, `docs/ARCHITECTURE.md`, `docs/TASKS.md`.

## 7. Tests

Files named `test/forum-*`. Fixtures: the existing token helpers (verified, unverified, anonymous, admin, demo) and `setTestDatabaseClockSkew` for sanction expiry (set in `beforeEach`, reset in `afterEach`).

**Rules unit (`forum-text.test.ts`, `forum-standing.test.ts`, `forum-cursor.test.ts`):** NFC and newline normalisation; each refused class (NUL, C1, bidi override, zero-width, lone surrogate, empty after trim,
over the limit by code points, an emoji counts as one); `<script>` and `&amp;` stored byte for byte; standing from rows (none, active suspension, expired, lifted, ban over suspension, ban lifted); cursor round trip and every
malformed form. **`ASSUMPTION:` rows:** `ASSUMPTION: a member may not edit a comment (F-1)`; `ASSUMPTION: a member may delete their own comment (F-1)`; `ASSUMPTION: only like exists as a reaction (F-5)`;
`ASSUMPTION: posting limits are 6 an hour and 30 a day (F-2)`; `ASSUMPTION: a suspension ends at an admin-chosen date and a ban has none (F-4)`; `ASSUMPTION: URLs in comments are plain text and not blocked (F-8)`;
`ASSUMPTION: a member approved once stays trusted after a removal`; `ASSUMPTION: one appeal per target, ever`; `ASSUMPTION: removals are appealable`; `ASSUMPTION: likes and reports work on a locked topic`;
`ASSUMPTION: the report reasons are spam, abuse, off_topic, inappropriate, other`; `ASSUMPTION: a Callsign is required to participate`; `ASSUMPTION: a sanction blocks writes only, not existing comments`.

**E2E (`forum.e2e.test.ts`, split per area if long):**
- Public reads: the four seeded names in order; topic list by activity, paged by cursor with no duplicate and no skipped untouched row when rows are inserted between pages; comments oldest first by `visible_seq`; **a pending comment never
  appears** (nor in counts); removed -> placeholder with no body or author; deleted and rejected left out; hidden topic 404; unknown slug 404; ETag and 304; the `Cache-Control` values; `Authorization` ignored; no email or principal in any body.
- First comment: untrusted member -> `pending`, invisible publicly, shown by `viewer`; second post -> 409 `comment_pending`; admin approves -> visible, `visible_at` and `visible_seq` set, `last_activity_at` bumped, **the next comment is visible at once**;
  first comment removed unapproved -> the next one is pending again; two concurrent first posts -> exactly one row (the other 409).
- Gate order (§3.5): guest, unverified, no Callsign, banned, suspended, closed switch, locked topic, rate limited; each its own code and writes nothing. A Google-style verified token passes. Demo account 403.
- Sanctions: `endsAt` passes through clock skew -> posting works again with no job; a lifted one works at once; a ban has no end; ban over suspension; a second ban 409; a banned member can still delete own comments, read `standing` and appeal.
- Likes: `PUT` twice = one row and 200 both times; `DELETE` twice; 50 parallel `PUT`s -> count 1; a like on a pending, removed, deleted or unknown comment -> 404; counts in the public read.
- Reports: a duplicate by one member = one row, 200; own comment 409; bad reason 400; open -> dismissed with reason; removing a comment -> its open reports `actioned`.
- Appeals: on an active sanction and on a removal; a second appeal on the same target 409; someone else's target 404; accept lifts the sanction or restores the comment in one transaction with an action row; reject changes nothing;
  a moot target is decided with `noop`; `standing` shows status and decision reason.
- Staff routes: 401, 403 for a non-admin, 401 for an admin session cookie older than 24 h (ADR-0002); table-driven over the route list; reasons required (422 `reason_required` / `reason_invalid`) for every kind in §3.9;
  every action writes exactly one `forum_moderation_actions` row and one `admin_audit` row (`forum_action`); a stale `updatedAt` -> 409 `version_conflict`; two admins deciding one comment -> the second 409.
- Locks: a comment racing a lock (parallel) never lands after the lock commits; lock needs a reason; unlock restores posting.
- Text: HTML and script strings round trip unchanged and come back only as JSON strings; control and bidi characters 422; each limit at the maximum and one over.
- Erasure: `DELETE /v1/me` removes the member's comments, likes and removal-appeals, blanks the reporter on their reports and the body of their sanction appeals, keeps sanctions, actions and audit rows, and a re-created player with the same uid is still banned;
  no `forum_*` row of the erased member holds their text.
- Counts: `commentCount` per page equals the visible rows after post, approve, remove, restore, delete and erasure; placeholders are not counted.
- Races (G2, G6, G7), each with exactly one winner: parallel author-delete vs admin-remove; approve vs author-delete; two parallel suspends; ban vs post (the post either precedes the ban or gets 403, never lands after it commits); post vs lock; post vs erase (403 or 404, never 500; same for like, report, appeal).
- Author delete dismisses the comment's open reports with the system reason and one action row, in the same transaction (G5).
- Cursor: rows sharing a millisecond are neither repeated nor skipped; topics keyset with equal `last_activity_at`; `?around=` returns the page containing a visible comment and a placeholder, 404 for pending, deleted or another topic's comment; `around` with `cursor` is 400.
- Viewer and standing: `participationOpen` live, `blockedBy` incl. `demo`, `commentsNeedApproval`, `pending` only for this topic, `recent` within 10 minutes, `mine` and `liked` scoped by `commentIds`, `truncated` without them.
- Errors: each `forum_state_conflict` has its `extra.reason`; 429 carries `extra.bucket` and `extra.retryAfterSeconds`; `forum_text_invalid` carries `extra.rule` and `extra.max`; the sanction object has `startsAt`; the envelope is `body.extra.*`.
- Admin: summary counts; grouped reports with `reportCount`, `reasons`, `firstReportedAt`; each filter; the admin topic list includes hidden topics; the staff thread read shows every state; queue rows carry topic `status` and `locked`; lock and hide do not bump `updatedAt`; every state route returns the full object; approve on a locked or hidden topic works; restore on a hidden topic stays absent publicly; a restored rejected comment leaves the member untrusted.
- Trust and erasure: an erased member who returns is untrusted; a sanction appeal survives erasure blanked (`erased_at`), and a second appeal of the same ban is 409 `already_appealed`.
- HTTP: `sendCacheable` shared by editorial and forum (editorial tests unchanged); 304 and the public 404 keep `Cache-Control`.
- Text: an emoji ZWJ sequence round-trips; Persian text with ZWNJ is accepted; each refused set and each `extra.rule` (§3.6).
- Rate limits: the 7th comment in an hour -> 429 with `Retry-After`; the day bucket; per account (another member unaffected); a refused call does not use up the bucket.
- Switch: `FORUM_PARTICIPATION` strict enum at startup; off -> `forum_closed` on comment, like and report; delete-own, appeal and every read still work.
- `forum-migration.e2e.test.ts`: the CHECKs and unique indexes (one pending per member, one unlifted ban, one appeal per target, one report per member per comment); the action log refuses UPDATE, DELETE and TRUNCATE;
  `admin_audit` accepts `forum_action`; the four seeded categories; cascade on player delete; index use for the thread, the queue and the topic list after `ANALYZE` (as 16b1b15).
- OpenAPI parity (`test/openapi.e2e.test.ts`), `test/schema-parity.ts`, `test/balance-guard.test.ts` green and untouched, and a source scan that no `src/forum` file imports media code and no forum table references `media_*`.

## 8. Slices

- **S1 (Sonnet):** migration 0047, `src/db/schema.ts`, `src/db/enums.ts`, `src/common/errors.ts`, `src/config/config.module.ts`, all pure helpers of §6 (with their unit tests, including `forum-comment-state.ts`), `forum.module.ts` **with every controller and service stubbed** (routes registered, bodies throw `not implemented`),
  the `src/app.module.ts` line, the `sendCacheable` move, the `reasonOf` export, the erasure hook and its `players.service.ts` call, `test/schema-parity.ts`, `test/frozen-cleanup.ts`, the migration test. Gate: unit and migration tests green, editorial tests unchanged and green.
- **S1b (Sonnet, one owner, parallel with S1):** the contract: `docs/openapi.yaml` (every route of §3.1 and §3.8, strict request schemas with `additionalProperties: false`, `maxLength`, the named shapes of §3.11, `extra` shapes, the new error codes and enums, changelog 0.53.0), version strings, `npm run contracts:write`.
  **Committed together with the S1 skeletons** so `test/openapi.e2e.test.ts` parity (routes, codes, enums) is green from the first commit. Nobody else edits these files.
- **S2, S3, S4 (Sonnet, after S1 and S1b, in parallel):** each edits **only its own files**, replacing the stubs: S2 `forum-public.controller.ts`, `forum-read.service.ts` and the public tests; S3 `forum-member.controller.ts`, `forum-member.service.ts` and the member tests; S4 `forum-admin.controller.ts`, `forum-admin.service.ts` and the staff tests.
  None touches `forum.module.ts`, `openapi.yaml`, the schema or the helpers; a needed change goes back to S1 or S1b through the coordinator.
- **S6 (Haiku), docs only:** `docs/TASKS.md` (T43 row and verification entry), `docs/ARCHITECTURE.md`, README env rows, `.env.example`; the brief for Website and Admin carrying §3.13 and the vendoring note (we do not edit the other repos).
- **Independent code-reviewer** after S2-S4: text rules, pipeline order, the lock and transaction rules (G2, G6, G7), the erasure test. Integrate and verify myself.
- **User (U):** rule U-1..U-4 and the other §11 items; own the queue; sign off turning the switch on for dev and later prod. We take no cloud step.

## 9. Verification

`npm run typecheck`, the full suite, `npm run contracts:write` (the diff is only this change), the migration on a fresh DB and on a DB at 0046, and a signed-in walk on local Postgres: a verified member posts a first comment,
an admin approves it, the second comment appears at once, then report, remove, suspend, appeal, accept. Recorded in `docs/TASKS.md`. Nothing is deployed and the switch stays off.

## 10. Risks

- **Moderation capacity is the real launch risk, not code.** The switch exists so participation opens only once someone owns the queue. A queue nobody reads means a first comment never appears; nothing auto-approves, escalates or notifies (§11 Q-notify).
- **Stale cache after a removal:** about 90 seconds in shared caches plus the website's own 60 s. Fine for moderation; a legal takedown would need a purge, which is out of scope.
- **Text is stored verbatim; safety depends on clients rendering it as text.** The contract says so; a client that sets `innerHTML` would be exposed. Backend side: no field is served as HTML, `nosniff` is set.
- **Spoofing:** Callsigns exclude only the reserved staff-like names; lookalikes such as `ADM1N` pass. Staff comments carry no badge. Bidi and zero-width characters are refused.
- **One appeal per target, final:** harsh if an admin errs; an admin can still restore a comment or lift a sanction directly.
- **`last_activity_at` can be stale-high after an account erasure** (§3.12): it only orders the topic list; counts are computed and exact.
- **Spam from many verified accounts:** limits are per account and accounts are cheap. First-comment approval and reports are the real control; there is no IP limit on authed writes beyond the shared bucket.
- **Ban evasion:** a new Firebase account is a new member; nothing links accounts (and we must not try). Accepted.
- **Staff `reason` text reaches the member verbatim:** staff must not put internal notes in it (the Admin form should say so).
- **Contention:** the post transaction takes the topic `FOR SHARE` (shared, so posts do not block each other) and the bump of `last_activity_at` is a short row update; an admin lock waits for in-flight posts briefly.
- **Rate-limit burn:** a refused 409 post uses one unit of the hourly budget (G13).
- The seeded category slugs are ours; the names are the client's.

## 11. Open questions and assumptions (for the user)

Brief questions, each built at its default and marked `ASSUMPTION`:
1. **F-1 ASSUMPTION:** no editing of comments; a member may delete their own (state `deleted`, body wiped).
2. **F-2 ASSUMPTION:** 6 comments an hour and 30 a day per account, 20 reports an hour, 300 likes an hour, all env settings. Confirm the numbers.
3. **F-3 ASSUMPTION:** text only; no upload field exists anywhere. Photos later get their own rights flow.
4. **F-4 ASSUMPTION:** a suspension has an admin-picked end date; a ban has none and ends only by a lift or an accepted appeal.
5. **F-5 ASSUMPTION:** like only. Sub-assumptions: a member may like their own comment (F-5b); likes and reports work on a locked topic (F-5c).
6. **F-6:** share is the website's copy link; the backend gives each comment a stable integer id and each topic a stable pair of slugs. No backend work.
7. **F-7** (index topic pages): the backend sets no robots header; the Website decides. **F-8 ASSUMPTION:** URLs are plain text and **not blocked** by the backend (F-8b). **F-9:** no guidelines copy, none invented. **F-10:** the header menu is the Website's and the user's.

Other assumptions and open questions:
8. **U-3 / Q-gate ASSUMPTION:** the launch gate is the env switch `FORUM_PARTICIPATION` (default off), turned on with the user's sign-off. Alternative: an admin-flippable setting row (a mistaken click opens an unmoderated forum). Also U-3: may admins post while the gate is closed? Default no (`forum_closed` applies to everyone). Confirm, and say who owns the queue first.
9. **ASSUMPTION (Callsign):** a Callsign is required to participate, with no fallback name. The website sends members to claim one.
10. **ASSUMPTION (pending mechanics):** one pending comment at a time (409 `comment_pending`); a member is trusted after their first admin approval and stays trusted after later removals.
11. **ASSUMPTION F-12:** removals are appealable; one appeal per target, ever, and a rejection is final.
12. **U-4 / ASSUMPTION F-14:** the report reasons `spam`, `abuse`, `off_topic`, `inappropriate`, `other` are ours; the client may rename or add.
13. **U-1 / ASSUMPTION F-11 (erasure):** account deletion deletes the member's comments, likes and appeals; sanctions, actions and audit rows stay (principal text and the staff reason, no email), so a ban survives deletion. Confirm this is acceptable for privacy; the alternative deletes sanctions too (a banned member could then erase and return).
14. **ASSUMPTION F-13 (seed):** the four client category names are seeded by the migration with our slugs and no descriptions; the alternative is an empty forum and staff create them.
15. **Q-badge:** admins comment as ordinary members with no staff badge. Say if staff posts should be marked.
16. **U-2 / Q-notify:** no email or push to members for approvals, removals or appeal decisions at launch; they read `standing`. The website must not promise email.
17. **Q-note:** one staff reason per action, shown to the member; no private internal note. Add a staff-only note field if wanted.
18. (Resolved at the gate: counts are computed on read, G3.)
19. **Q-cache:** shared-cache lifetimes of 30 s (comments) and 60 s (lists). Shorter helps moderation, longer helps load.
20. **Open (Website session, not a user question):** the account page must call `PUT /v1/me` before a first Callsign claim; confirm it does for website-only members.
21. **ASSUMPTION (sanction scope):** a sanction blocks posting, liking and reporting only; existing comments stay visible unless an admin removes them.

### Critical Files for Implementation
- H:\Work\TheAviationArcade\Backend\src\db\schema.ts
- H:\Work\TheAviationArcade\Backend\src\common\errors.ts
- H:\Work\TheAviationArcade\Backend\src\admin\grants\pass-grant.service.ts
- H:\Work\TheAviationArcade\Backend\src\content\editorial\editorial-archive.ts
- H:\Work\TheAviationArcade\Backend\docs\openapi.yaml
