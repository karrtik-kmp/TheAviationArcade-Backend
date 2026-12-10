# Brief: backend contract 0.53.0 (community forum) for the Website (T44) and Admin (T45)

**From:** the Backend session, 2026-12-10  ·  **For:** the Website session (WB-COM-01, T44) and the Admin session (AD-COM-01, T45)  ·
**Source of truth:** `Backend/docs/openapi.yaml` 0.53.0 and `Backend/docs/plans/community-forum.md` (§3.13 and §0 are the answers; where they differ, the yaml wins)  ·
**Migration:** 0047  ·  **Status:** built in the Backend, not deployed. The switch `FORUM_PARTICIPATION` is **off** everywhere. Backend commit: not yet made when this brief was written.

## What 0.53.0 adds

Additive. No existing route or schema changes. Two shared values grow: `Error.code` and `AuditEvent.action` (`forum_action`).

- Public reads (anyone, cacheable): categories, a category's topics, one topic, and a topic's comments.
- Member writes and reads (bearer token): standing, the viewer's own data on a topic, post a comment, delete own comment, like, report, appeal.
- Staff routes (admin): categories, topics (including hidden ones), the first-comment queue, the grouped report queue, approve, remove, restore, lock, unlock, hide, unhide, members, suspend, ban, lift, appeals, the action log and a summary.

The contract has 35 paths and 38 operations, all tagged `forum`. Forum routes are not version gated.

## Vendor first

1. Copy `Backend/docs/openapi.yaml` (0.53.0) into your repo **byte for byte**, to the same path the 0.52.0 copy uses. For the Website that is `website/contracts/openapi.yaml`. Do not hand-edit it. Do not reformat it.
2. Check the copy with a byte comparison (for example `fc.exe` or `cmp`) against the Backend file.
3. The `contracts/*.json` files do not change in this wave. Only `openapi.yaml` is vendored.
4. Parse the copy with a strict parser. The forum uses `additionalProperties: false` on every object, so unknown fields are a bug in your parser, not an extra field to ignore.

## Route list

Public (`security: []`, no token):

| Method and path | Notes |
|---|---|
| `GET /v1/public/forum/categories` | `{ participationOpen, categories[] }` |
| `GET /v1/public/forum/categories/{c}/topics` | `limit`, `cursor`; `nextCursor` |
| `GET /v1/public/forum/categories/{c}/topics/{t}` | One topic, with its admin `body` and `participationOpen` |
| `GET /v1/public/forum/categories/{c}/topics/{t}/comments` | `limit`, `cursor` or `around=<commentId>` (not both) |

Member (bearer token only; `Cache-Control: no-store`):

| Method and path | Notes |
|---|---|
| `GET /v1/me/forum/standing` | Participation, sanction and appeal state, removals, appeals (B-8) |
| `GET /v1/me/forum/topics/{topicId}/viewer?commentIds=` | Live participation, pending, recent, mine, liked (B-2); up to 50 ids |
| `POST /v1/me/forum/topics/{topicId}/comments` | `{ body }`; 201 with `comment.state` `visible` or `pending` |
| `DELETE /v1/me/forum/comments/{commentId}` | Own comment. 204 (also on a repeat). A comment an admin removed is 409 `forum_state_conflict` (`removed_cannot_delete`). Not gated by the switch, the email rule or a sanction |
| `PUT /v1/me/forum/comments/{commentId}/like` | 200 `{ liked, likeCount }`, idempotent |
| `DELETE /v1/me/forum/comments/{commentId}/like` | 200 `{ liked, likeCount }`, idempotent |
| `POST /v1/me/forum/comments/{commentId}/reports` | `{ reason, note? }`; 201 first time, 200 repeat |
| `POST /v1/me/forum/appeals` | `{ sanctionId, body }` or `{ commentId, body }`, exactly one |

Admin (`admin` role, verified email; session cookie of at most 24 h accepted; `Cache-Control: no-store`):

| Method and path | Notes |
|---|---|
| `GET`, `POST /v1/admin/forum/categories` | List; create (`position` optional) |
| `PATCH /v1/admin/forum/categories/{id}` | Name and position; `updatedAt` for the stale check |
| `GET`, `POST /v1/admin/forum/topics` | Paged, filtered list incl. hidden; create (`categoryId`, `slug`, `title`, `body`) |
| `PATCH /v1/admin/forum/topics/{id}` | Title and body; `updatedAt` for the stale check |
| `GET /v1/admin/forum/topics/{id}/comments` | Every state of the thread |
| `POST /v1/admin/forum/topics/{id}/lock`, `/unlock` | Reason required |
| `POST /v1/admin/forum/topics/{id}/hide`, `/unhide` | Reason required |
| `GET /v1/admin/forum/summary` | `{ pendingComments, openReports, openAppeals }` |
| `GET /v1/admin/forum/queue/comments` | First comments waiting, oldest first |
| `POST /v1/admin/forum/comments/{id}/approve` | No reason |
| `POST /v1/admin/forum/comments/{id}/remove` | Reason required; from pending (a rejection) or visible |
| `POST /v1/admin/forum/comments/{id}/restore` | Reason required |
| `GET /v1/admin/forum/reports` | One row per reported comment; `status` defaults to `open` |
| `GET /v1/admin/forum/comments/{id}/reports` | The individual reports, with reporters (staff only) |
| `POST /v1/admin/forum/comments/{id}/reports/dismiss` | Reason required; dismisses every open report of the comment |
| `GET /v1/admin/forum/members/{principal}` | Callsign, standing, sanctions, last 20 comments, appeals |
| `POST /v1/admin/forum/members/{principal}/suspend` | `{ endsAt, reason }` |
| `POST /v1/admin/forum/members/{principal}/ban` | `{ reason }` |
| `POST /v1/admin/forum/sanctions/{id}/lift` | Reason required |
| `GET /v1/admin/forum/appeals` | `status` defaults to `open` |
| `POST /v1/admin/forum/appeals/{id}/decide` | `{ decision: "accept" or "reject", reason }` |
| `GET /v1/admin/forum/actions` | The action log, newest first |

Every staff state route answers the full updated object, not a bare 204.

## B-1 to B-8: the answers as built

These are the answers from plan §3.13, with the user's rulings of 2026-12-10 (plan §0) applied, and checked against `openapi.yaml`.

**B-1. The launch gate.** `FORUM_PARTICIPATION=on|off`, default `off`, set on the server. Clients read `participationOpen` from the public categories and topic reads, and live from the standing and viewer reads.
- While off: reads work. Staff routes work, so admins can set up topics and work the queue first.
- While off, members get 403 `forum_closed` on comment, like and report.
- **Admins may still post and like while it is off** (user ruling U-3). The plan's older text said admins are blocked too; the yaml does not block them. Follow the yaml.
- Delete-own and appeals still work while off.
- Turning it on hosted is the owner's decision. Website and Admin should not expect it on before a date they are told.

**B-2. Public read versus the viewer's own data.** Public reads never show pending comments, are identical for everyone, and are cacheable. The viewer's own state comes from `GET /v1/me/forum/topics/{topicId}/viewer?commentIds=` (up to 50 ids). It returns `participationOpen` (live), `canParticipate`, `blockedBy`, `commentsNeedApproval`, `pending`, `recent` (the viewer's own visible comments on this topic from the last 10 minutes), `mine` and `liked` (of the requested ids), and `truncated`. Without `commentIds`, `mine` and `liked` cover the newest 200, and `truncated` says if more exist.

**B-3. Error codes.** The envelope is `{ "extra": { ... }, "error": { code, message, requestId } }`. Read `body.extra.reason`, `body.extra.sanction`, `body.extra.rule`, `body.extra.max`, `body.extra.bucket` and `body.extra.retryAfterSeconds`. The `extra` object is a sibling of `error`, never inside it.

| Case | Status | `error.code` | `extra` |
|---|---|---|---|
| Not signed in | 401 | `unauthorized` | |
| Guest (anonymous) | 403 | `account_required` | |
| Participation closed | 403 | `forum_closed` | |
| Demo account | 403 | `forbidden` | |
| Email not verified | 403 | `email_not_verified` | |
| No Callsign, or no player row | 403 | `callsign_required` | |
| Suspended | 403 | `forum_suspended` | `sanction` |
| Banned | 403 | `forum_banned` | `sanction` |
| Topic locked | 409 | `topic_locked` | |
| Rate limited | 429 | `rate_limited` | `bucket` (`hour` or `day`), `retryAfterSeconds`; header `Retry-After` |
| A second post while one waits | 409 | `comment_pending` | |
| Text rule broken | 422 | `forum_text_invalid` | `rule`, `max` |
| Wrong state for the action | 409 | `forum_state_conflict` | `reason` (closed list below) |
| Unknown or hidden topic, comment not visible | 404 | `not_found` | |
| Blank or too long moderation reason | 422 | `reason_required` / `reason_invalid` | |

A first comment from a member with no approved comment yet is **not an error**: 201 with `comment.state` `pending`.

`extra.reason` values: `not_pending`, `not_visible`, `not_removed`, `already_decided`, `own_comment`, `already_appealed`, `not_appealable`, `sanction_exists`, `not_active`, `removed_cannot_delete`.

`extra.rule` values: `empty`, `too_long`, `bad_characters`, `invalid_unicode`.

Gate order for a member write: 401, guest, `forum_closed`, demo account, `email_not_verified`, `callsign_required`, banned, suspended, then the body checks (400 `invalid_request`, then 422 `forum_text_invalid`), the topic (404), the rate limit (429), and the transaction (409).

`blockedBy` values: `closed`, `demo`, `email_not_verified`, `callsign_required`, `suspended`, `banned`, or `null` when the member can post. If a ban and a suspension both apply, the ban is the one that shows.

**B-4. Limits and report reasons.** All limits count code points after Unicode NFC, and the schemas carry them as `maxLength`:
- Comment: 1 to 2,000.
- Appeal: 1 to 1,000.
- Report note: 0 to 500 (optional).
- Moderation reason: 1 to 500, trimmed.
- Topic title: 3 to 120.
- Topic body: 1 to 20,000.
- Category name: up to 80.

Report reasons are an enum: `spam`, `abuse`, `off_topic`, `inappropriate`, `other`. **These are our wording, not client copy, and are PROVISIONAL until Josh confirms or renames them** (user ruling U-4, 2026-12-10). The website maps each value to a label. Do not hard-code the labels as final.

**B-5. A member with no Callsign.** Cannot comment, like or report: 403 `callsign_required`. There is no fallback name. The public name is the Callsign, joined live from the player record on every read, so a changed Callsign renames old comments.

**B-6. Removed comments and appeals.** A removed comment that was shown before stays in the thread as a placeholder: `{ id, state: "removed", publishedAt }`, with no text, author or reason. Pending comments, deleted comments and comments removed before they were shown are left out. Removals are appealable, as well as sanctions, one appeal per target, ever. A rejection is final. The author reads the removal reason in `standing.removedComments`.

**B-7. Paging.** Keyset cursors. `limit` defaults to 20 and maxes at 50. `nextCursor` is `null` on the last page. Topics are ordered by newest activity first. Comments are ordered oldest first by when they became visible. `around=<commentId>` returns the page that holds a visible comment or a placeholder (a permalink). `around` with `cursor` is 400. There are no page numbers. The guarantee is no duplicates and no skips for rows untouched while paging. It is not a snapshot.

**B-8. Appeal status and standing.** `GET /v1/me/forum/standing` returns `participationOpen`, `emailVerified`, `callsign`, `canParticipate`, `blockedBy`, `commentsNeedApproval`, `sanction` (with its `appeal`, or `null`), `pendingComment`, `removedComments` (newest 20, each with its `appeal`) and `appeals` (newest 20). Appeals carry `target` (`sanction` or `removal`), `targetId`, `status` (`open`, `accepted`, `rejected`), `createdAt`, `decidedAt` and `decisionReason`. A guest gets 403 `account_required`.

## Client rules (both repos)

1. **Render every text field as text.** Comments, titles, bodies, reasons, notes and appeals are plain text. Never use `innerHTML`, never parse Markdown, never auto-link. Paragraphs come from blank lines. The backend stores text as typed and never escapes it, so a client that sets `innerHTML` is exposed.
2. **`forum_closed` beats a cached `participationOpen`.** Treat the error as the truth. Refresh the category or topic read and the standing read, then show the closed state.
3. **Force-refresh the Firebase ID token after the member verifies their email.** The verified claim is in the token, so the old token still says unverified.
4. **Lengths are code points after NFC.** Count with the same rule before you send, or you will see 422 `forum_text_invalid` with `extra.max`. Do not count UTF-16 units. Normalise to NFC first.
5. **Cursors are opaque.** Pass back exactly what the API gave you, and do not parse, build or change them. The pattern is `^[A-Za-z0-9_-]+$`, up to 512 characters. Anything else is 400 `invalid_request`.
6. **The envelope is `{ extra, error }`.** Switch on `error.code`, then read `extra` fields only for the codes that carry them.
7. **Rate limits.** On a 429, show "try again in N minutes" from `extra.retryAfterSeconds`. A 409 `topic_locked` or `comment_pending` also uses one unit of the hourly budget.
8. **No promise of email or push.** There are no notices by email or push. Members read `standing` for sanctions, removals and appeal decisions. The website must not say otherwise.
9. **Public responses carry Callsigns only.** Never show or ask for a principal, email or account id.
10. **Public reads are cacheable.** Expect up to about 90 seconds of stale removals in shared caches.

## Website open item (T44)

- **Does the account page call `PUT /v1/me` before a Callsign claim?** A member with no player record gets 403 `callsign_required` on every write. The claim (`POST /v1/callsigns/claim`) needs the player record, which `PUT /v1/me` creates. The Backend does not decide this for the website. Please confirm the account page does it for website-only members, and tell the Backend session if it does not.

## Things the Admin (T45) must know

- Staff `reason` text is shown to the affected member word for word, and it is kept after that member deletes their account. Tell staff not to put internal notes in a reason. The reason field needs that warning.
- Edits carry the `updatedAt` the admin loaded. A stale one is 409 `version_conflict`, and nothing is written. Lock, unlock, hide and unhide do not change `updatedAt`.
- Approving a comment on a locked or hidden topic is allowed.
- Restoring a comment on a hidden topic keeps it out of the public thread, because the topic itself is 404.
- Two staff deciding one comment: the second gets 409 `forum_state_conflict` with `extra.reason` `not_pending` (a comment that another admin or the author already decided). Two staff deciding one appeal: `already_decided`.
- A moderation action writes one `forum_moderation_actions` row and one `admin_audit` row (`forum_action`, principal only, no text).

## Notes for the Backend's own tests

- Tests for this contract live in the Backend (`test/forum-*`, `test/openapi.e2e.test.ts`). The Website and Admin own their own checks against the vendored copy.
- The Backend's route, code and enum parity test fails if `openapi.yaml` and the code drift. Keep the vendored copy identical to it.
