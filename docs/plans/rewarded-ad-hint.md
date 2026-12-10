# Plan: T32 rewarded-ad hint, LevelPlay server-to-server callback (API 0.52.0, migration 0046)

Status: **plan, awaiting gate** (senior-lead, backend-expert, game-domain-expert). Base: main after T31 lands (API 0.51.0, migration 0045; T31 is still
uncommitted in the working tree as this is written). This wave is **API 0.52.0, migration 0046**; renumber only if something else lands first.
Owner B, plus U: the user supplies the LevelPlay account, app key, private key and public HTTPS URL. We take no cloud step.
Same shape as [member-hints](member-hints.md) and [dealt-picks](dealt-picks.md).

## 0. Gate fixes and user answers (binding; they override §1-§9 where they differ)

Gated 2026-12-09. Reviewers: senior-lead, backend-expert, game-domain-expert and devops-expert, all "approve with changes".
Base: main 7001bf7, so this wave is **API 0.52.0, migration 0046**.

**User answers (2026-12-09)**
- **U-A, guests:** signed-in accounts only; guests earn nothing.
  - There is no stored guest flag, and the callback carries no token. The guest check is made where the token is issued: `GET /v1/me/entitlements` gives a guest `commerceToken: null` and creates no `store_accounts` row for a guest. Guests cannot buy anyway (`@AccountRequired` on purchases).
  - So a guest's ad callback finds no account: it is recorded as an orphan and answered `:OK`.
  - Any token a guest already holds from before this change: when the callback resolves the token to a player, the server checks the Firebase account (the same check `@AccountRequired` uses, if one is available server-side). If that check is unavailable, the leftover tokens are accepted as a recorded `shortcut:`. Implementer: look at how `@AccountRequired` decides, and pick the simplest sound option.
  - `GET /v1/me/ad-rewards` is `@AccountRequired`, so a guest gets 403 `account_required` and Unity hides the offer.
  - Making `commerceToken` nullable on entitlements is a contract change: put it in the changelog and tell Unity.
- **U-B, ad day:** the D5 reading.
  - The day comes from the callback time plus `custom_utcOffsetMinutes`. If that differs from the last Trip's offset by more than `AD_OFFSET_TOLERANCE_MINUTES = 15`, the last Trip offset wins. With neither, UTC.
  - The 15 minutes is an engineering default, not "U12". It is named in `src/rules/ad-rewards.ts` and covered by an `ASSUMPTION:` test. A DST change or a time-zone move falls back to the last Trip's offset until the next Trip.
  - **Plus the hard backstop:** at most 4 granted in any rolling 24 hours (`AD_REWARDS_PER_24H = 4`), checked under the player lock, with the partial index `(player_id, event_time) WHERE outcome='granted'`.
  - `GET /v1/me/ad-rewards` reports `remaining = min(2 - used today, 4 - used in the last 24h)`.
  - Test: `An_offset_flip_cannot_exceed_4_in_24h`.
- **U-C, backend switch:** add `LEVELPLAY_REWARDS`, default off. While off, the callback answers 503, and LevelPlay retries it for about 8 days. Events older than that are lost: say so in the README and drop "loses nothing".
  - This is a backend ingest pause, not the D2 monetization switch. Unity's Remote Config flag still hides the UI. One line for this in §2.
  - It stays off until a hosted-dev Test-button call is recorded. That is a precondition for turning it on.
- **U-D, hosting:** separate LevelPlay private keys and callback URLs for dev and prod. The nginx callback location logs only the path (or `access_log off`). These are user steps in server/README.md. Do not edit the other repo; send a brief.

**Required fixes**
- **G1 (erasure):** `ad_reward_events.player_id REFERENCES players ON DELETE CASCADE` (not SET NULL), reusing `append_only_player_rows` unchanged.
  - Orphan rows (`player_id` NULL) are append-only through a plain UPDATE/DELETE-refusing trigger. No outcome↔NULL CHECK.
  - Test: erasing a player with granted and capped event rows succeeds.
- **G2 (key):** trim the key at config load. Refuse an empty key, one shorter than 16 characters, or one with whitespace or control characters inside.
  - Refuse to start with `LEVELPLAY_REWARDS=on` and no valid key.
  - Refuse to start in production with it on and `TRUST_PROXY` false.
  - Tests: a CRLF-terminated key still verifies; an empty key and a path inside the repo are refused.
  - README: rotation order (swap the file and restart, then change the dashboard).
- **G3 (signature):** checks run in this order (as built: rate limit, then switch, then shape, then signature; the list below is the older order):
  1. switch off → 503;
  2. per-IP rate limit, before any DB read, with a tighter bucket for failed signatures;
  3. strict shape, where a repeated key or a missing parameter → 400;
  4. the signature lower-cased must match `/^[0-9a-f]{32}$/`, else 401, so `timingSafeEqual` never sees unequal lengths;
  5. `md5(timestamp + eventId + appUserId + rewards + key)` over the decoded strings exactly as received, with `appUserId` taken before `normalizeAccountToken`;
  6. only then the lookup.

  Tests: a wrong-length signature gives 401, not 500; the hyphenated and unhyphenated `appUserId` forms each verify only against their own string. `custom_utcOffsetMinutes` is unsigned and untrusted (bounded by U-B's backstop): say so in §8.
- **G4 (timestamp zone):** one constant, plus `parseLevelPlayTimestamp` returning a UTC instant.
  - A timestamp more than 15 minutes ahead of the DB clock uses the DB `now` and logs `outcome=clock_ahead`. It is not a 400.
  - A malformed timestamp → 400.
- **G5 (flow under the player lock):**
  - (a) An existing `(network, event_id)` returns `:OK` with no change.
  - (b) Derive the day.
  - (c) Count for the day and for the rolling 24 hours.
  - (d) Insert the event row ONCE with its final outcome; `ON CONFLICT DO NOTHING` is only a backstop.
  - (e) Return a posting only when the outcome is granted. A capped, duplicate or orphan outcome makes no change, no version bump and no mirror enqueue (test the capped path).
  - `UpdateResult.kind === "no_player"` (erased mid-flight) is recorded as an orphan and answered `:OK`.
  - A unique violation is caught outside the transaction. Answer `:OK` only if a committed event row now exists (re-read it), else 503.
- **G6:** add the index `trips_player_opened (player_id, opened_at DESC)` in 0046, with schema parity. Read the last Trip offset only when needed, after dedupe.
- **G7 (responses):** success is exactly `${eventId}:OK` as `text/plain`, bypassing JSON serializers. Errors may go through `ApiExceptionFilter`.
  - Every non-200 makes LevelPlay retry. A wrong dashboard URL or key means a week of retries: put that in the runbook.
  - The visible 503-versus-401 difference is accepted.
- **G8 (logging):**
  - Controller errors are built from constants. No URL, query, token or signature reaches any log, including the unhandled-exception path: extend `The_secret_is_never_logged` with a forced DB failure.
  - One structured line per callback, `outcome=granted|capped|orphan|duplicate|bad_signature|malformed|disabled|clock_ahead|error` plus a 12-hex eventId fingerprint, never the player or token. Rate-limit the bad-signature line, in the "similar suppressed" pattern.
  - Warn when a callback takes over 300 ms.
  - The admin economy view shows event counts by outcome over the last 24h.
- **G9:** the latency test is informational only; drop the p95 assertion. S1b starts after S1a's golden-vector signature test passes. Use an independent code-reviewer.
- **G10 (docs):**
  - Migration 0046 cannot be reversed after the first grant; rollback is the switch.
  - Write the user rollout checklist:
    1. deploy with the switch off;
    2. create the key file outside the repo, mode 600, owned by the service user, one per environment;
    3. set the dashboard URL template and the key;
    4. switch on for dev, with sign-off;
    5. press Test (an orphan answered `:OK` counts as a pass) and record the raw callback;
    6. one device test;
    7. prod gets its own sign-off.
  - Fix the "D6" citations: use "PROJECT_STATE §3 12-02 ruling (hints use `localDate` + `utcOffsetMinutes`)".
  - SRS edits go as a message to the coordinator, not as edits to ../docs.
- **G11:** stacking tests with both the member day hint and the 7-day streak hint.
- **Unity message:**
  - Read `GET /v1/me/entitlements` first. Use `commerceToken` (32 hex, no hyphens) as the LevelPlay user id, never the Firebase uid. Set it before each show, and re-set it on an account switch.
  - Guests: `commerceToken` is null, so hide the offer.
  - Set `LevelPlay_Rewarded_Server_Params = ["utcOffsetMinutes=<int>"]` (SDK 8.11.0 or later).
  - Read `GET /v1/me/ad-rewards` for "N left today".
  - Refresh progress after the video, never credit locally, and set the dashboard reward amount to 1.

## 1. Scope

In: (a) a public `GET /v1/ads/levelplay/reward` that LevelPlay calls after a completed rewarded video: MD5 signature check, dedupe on the event id,
+1 hint per verified event, at most 2 per local day; (b) the `ad_reward` hint ledger kind and an `ad_reward_events` table (migration 0046);
(c) `GET /v1/me/ad-rewards`, the "left today" read; (d) env `LEVELPLAY_REWARDS` (default off) and `LEVELPLAY_PRIVATE_KEY_FILE`;
(e) OpenAPI 0.52.0, contracts, tests with signed fixtures.
Out: the LevelPlay account, app keys, dashboard URL and private key (user); Unity SDK work (user id, custom params, UI); other mediation networks (no AdMob
in v1, U1); virtual-item rewards; any Pass hint change (T31); sponsor models (MG-ADS-04/05); banners and interstitials (client only, U5).

## 2. Rulings and sources

| Claim | Source | Status |
|---|---|---|
| Rewarded video = +1 Co-Pilot Hint, **2 per site day**, Pass holders included; granted through a server-to-server callback; SDK LevelPlay 9.5.1, no AdMob mediation; needs a new hint ledger kind + migration | MG-ADS-07, `../docs/SRS.md:277` (CF-40, BLK-20, U1); architecture line `:95`, interface list `:590`; Unity `CLIENT_FEEDBACK_BACKLOG.md:207,1218,1266` ("lets go with 2", Pass holders keep it); Unity `MONETIZATION_PLAN.md:28,198` | user ruling (client answer, closed) |
| "Site day" = the player's local date; hints use the app's `localDate` + `utcOffsetMinutes` like Trips, not the IANA zone | OI-32 (2026-12-01, amended 12-02) `../docs/SRS.md:657`; D6 (2026-12-02) `../docs/PROJECT_STATE.md:106`; `docs/TASKS.md:24` and row 3 `:38` ("rewarded-ad hint cap not started (T32)") | user ruling |
| `commerceToken` (UUID, unique) is the LevelPlay `userId` as **32 hex without hyphens**; the Firebase uid never reaches an ad network | commerce brief D4 `../docs/briefs/commerce.md:44`; Unity `MONETIZATION_PLAN.md:40,207` | brief, user-approved |
| Day source for the S2S cap: client sends `custom_utcOffsetMinutes` through `LevelPlay_Rewarded_Server_Params`; the server derives `local_date` from the callback event timestamp plus that offset, range-checked; if it disagrees with the player's last Trip offset by more than the U12 tolerance, use the last Trip offset | commerce brief D5 `commerce.md:45`; Unity `MONETIZATION_PLAN.md:207` | brief, user-approved. Interplay with D6: §3.3, Q2 |
| Route and behaviour: `GET /v1/ads/levelplay/reward`; constant-time md5 of `timestamp+eventId+userId+rewards+privateKey`; exactly +1 from the server catalog, ignoring `[REWARDS]`; global `ad_reward_events UNIQUE(network, event_id)`; cap counted under the player lock; replies `"<eventId>:OK"` after commit, also for capped and orphan events (recorded as such); within 400 ms; `@Public`, gate and rate-limit exempt, `Cache-Control: no-store`; IP allow-list defence in depth only, behind `TRUST_PROXY` | commerce brief "Ads" `commerce.md:90`; Unity `MONETIZATION_PLAN.md:285` | brief, user-approved |
| `GET /v1/me/ad-rewards` takes `localDate` + `utcOffsetMinutes` with the U12 check of `POST /v1/trips` and returns the number left today | `commerce.md:91`; Unity `MONETIZATION_PLAN.md:286`; `PROJECT_STATE.md:187`; `member-hints.md` Q3 | brief, user-approved |
| Ledger kind named `ad_reward`; new writers join the guard allowlist | `commerce.md` Ledger bullet; Unity `INTEGRATION_SCENARIOS.md:199` | brief |
| Monetization hard-OFF in release until a release ruling; the switch never gates verification or webhooks | U3 `commerce.md:31-32`, D2 | user ruling; see §3.8, Q6 |
| Unity's backend test list: bad signature grants nothing; replayed eventId OK, no grant; third reward in a day OK, no grant; a day-late callback counts on its event day; an offset flip is bounded | Unity `MONETIZATION_PLAN.md:301-306`; scenarios J2/J3/J8 `INTEGRATION_SCENARIOS.md:177-183` | spec |
| Client shows "on its way" until the progress refresh lands and never credits itself; the row is hidden on an account switch (userId fixed per session) | Unity `INTEGRATION_SCENARIOS.md:177-183`; `MONETIZATION_PLAN.md:208-210` | spec |
| **Backend today:** `commerceToken` = `store_accounts.commerce_token` (uuid, unique, `defaultRandom`), created on the first `GET /v1/me/entitlements` (`src/purchases/entitlements.service.ts:29`, `src/db/schema.ts:1409`); compared lower-cased without hyphens (`normalizeAccountToken`, `src/purchases/store-verifier.ts:67`); the entitlements route has no `@AccountRequired`, so guests get one | code | fact |
| Hint ledger: UNIQUE `(player_id, kind, ref)` `hint_ledger_idempotency`, CHECK `delta <> 0`, kind CHECK literal (`src/db/schema.ts:355-371`), `src/balance/ledger-kinds.ts` | code | fact |
| **Not ruled anywhere I found** (SRS, PROJECT_STATE, commerce brief, TASKS, Unity docs): guests and ad rewards, enforcing the IP allow-list, behaviour with the switch off, the timestamp zone | grep | ASSUMPTION, §9 |

### LevelPlay's callback, checked against current official docs (fetched 2026-12-09)

Sources: S2S callback settings <https://docs.unity.com/en-us/grow/levelplay/platform/settings/server-to-server-callback> and event handlers
<https://docs.unity.com/en-us/grow/levelplay/platform/settings/event-handlers> (both show "last updated a year ago", no absolute date); Unity SDK additional
settings <https://docs.unity.com/en-us/grow/levelplay/sdk/unity/additional-settings> (custom params); SDK get started
<https://docs.unity.com/en-us/grow/levelplay/sdk/unity/get-started> (a unique user id is required for S2S); SDK 8.9 API reference
<https://docs.unity3d.com/Packages/com.unity.services.levelplay@8.9/api/Unity.Services.LevelPlay.LevelPlay.html> (`SetDynamicUserId`, seen via search only).

| Item | What the docs say | Confidence |
|---|---|---|
| Parameters | Dashboard placeholders `[USER_ID]` (mandatory, URL-encoded), `[REWARDS]` (int), `[EVENT_ID]` (alphanumeric, made by ironSource); optional `[ITEM_NAME]`, `[AUCTION_ID]`, `[AD_NETWORK]`, `[APP_KEY]`, `[PLACEMENT_NAME]`. The event-handlers page also lists `timestamp` (format `YYYYMMDDHHMM`) and `signature`. SDK page example: `?appUserId=[USER_ID]&rewards=[REWARDS]&eventId=[EVENT_ID]&itemName=[ITEM_NAME]&custom_key1=value1` | **Names conflict**: PHP sample reads `applicationUserId`, S2S page example uses `userid=`, SDK page `appUserId`. We write the URL template, so we choose `appUserId`. Whether `timestamp`/`signature` are appended without placeholders is **not stated**; confirm with the dashboard Test button |
| Signature | `md5([TIMESTAMP][EVENT_ID][USER_ID][REWARDS][PRIVATE_KEY])`, that order, no separators, `[USER_ID]` URL-decoded; key "optional but recommended" (we require it); sent as `signature` | confirmed on two pages; hex case not stated (lowercase assumed, compare case-insensitively) |
| Timestamp | `YYYYMMDDHHMM`, minute resolution | zone **not stated** (UTC assumed, Q3) |
| Method | not stated; all samples read query-string parameters | GET by inference (matches the brief) |
| Required reply | HTTP 200 and the string `<EVENT_ID>:OK` anywhere in the body (example `<xml><status>...:OK</status></xml>`); not "activated" until acknowledged | confirmed |
| Timing, retries | reply within **400 ms** or it is a timeout; 20 s replies go to a "slow callbacks queue"; **20 retries in 24 h, then 1 per day for 7 days**, until a valid 200 with `:OK` (the event-handlers page gives no schedule) | confirmed on the S2S page. Whether retries are re-signed is not stated (Q4) |
| IP allow-list | event-handlers page lists 79.125.5.179, 79.125.26.193, 79.125.117.130, 176.34.224.39, .41, .49, 34.194.180.125, 34.196.56.165, 34.196.251.81, 34.196.253.23, 54.88.253.218, 54.209.185.78; the S2S page has none | listed, possibly stale; not enforced (§3.1) |
| Custom params | client `LevelPlay.SetMetaData("LevelPlay_Rewarded_Server_Params", new[]{"key=value"})` (SDK 8.11.0 or later, updatable in-session, empty array resets); in the callback they arrive as `custom_<key>`, no placeholder | confirmed; length/charset for this parameter **not stated** (a separate segment feature says 5 params, alphanumeric, 32 chars), so we send a plain integer |
| User id | `Init(appKey, userId, adFormats)` and `SetDynamicUserId(string)` (changeable, used in S2S, call before showing); which wins is not stated | Unity client item (Q5). Unity repo has no LevelPlay code yet (grep of `Assets` for `SetDynamicUserId` and `LevelPlay_Rewarded_Server_Params`: no hits) |

Not confirmed: the zone of `timestamp`, retry re-signing, the live dashboard's parameter names, whether the Test call signs with the real key.

## 3. Design

### 3.1 Route, auth and secret

- **Path** `GET /v1/ads/levelplay/reward` (the brief's name; beside `/v1/store/notifications/*`, the other public server-to-server routes). Dashboard URL:
  `https://<public-host>/v1/ads/levelplay/reward?appUserId=[USER_ID]&rewards=[REWARDS]&eventId=[EVENT_ID]&itemName=[ITEM_NAME]`; LevelPlay adds `timestamp`,
  `signature` and `custom_*` (confirm with the Test button).
- `@Public()` and `@SkipClientVersion()` as `AppleNotificationsController`; OpenAPI `security: []`; `Cache-Control: no-store`; reply `text/plain`.
- **Own per-IP rate bucket** in `src/app.setup.ts`, copying `storeNotifyLimit` (`adCallbackLimit`, 600/min default, 429), before any lookup.
- **IP allow-list not enforced.** The signature is the control; the documented list is a year old and enforcing it needs `TRUST_PROXY` right. Optional
  later: `LEVELPLAY_ALLOWED_IPS`, log-only first (Q7).
- **Secret:** `LEVELPLAY_PRIVATE_KEY_FILE`, read with `readKeyFile` (`src/config/config.module.ts:796`, refuses a path inside the repo, like the SMTP and
  admin-refresh key files). No inline variant. Held only in the config object; never logged, never in an error or an OpenAPI example. Tests use a
  throw-away key file. `.env.example` names the variable only.
- **Never logged:** the signature, the key, the query string, the raw `appUserId`. Log outcome plus a 12-hex fingerprint of the eventId. Verify the request-log
  middleware does not print the query; a test scans captured logs for the fixture key, signature and token.
- **Verify (constant time):** read the params from `req.query` as strings (array, missing or over-long: 400). `md5(timestamp + eventId + appUserId + rewards + key)`
  over the **raw strings as received** (never parse `rewards` first), lowercase hex, `crypto.timingSafeEqual` on equal-length buffers. Bad, missing or
  non-hex signature: **401** `invalid_signature`; nothing read or written. MD5 is LevelPlay's choice, not ours.
- **Shape checks before the hash:** `eventId` `^[A-Za-z0-9_-]{1,64}$` (it is echoed in the reply), `appUserId` 32 hex or a UUID (`normalizeAccountToken`),
  `timestamp` `^\d{12}$`, `rewards` `^\d{1,6}$`; else 400 `invalid_request` (LevelPlay retries a finite number of times).

### 3.2 Reward rule and dedupe storage

+1 hint per event; `[REWARDS]` is signed and checked, never used as the amount. `AD_REWARD_HINTS_PER_DAY = 2` (MG-ADS-07) lives in a new pure
`src/rules/ad-rewards.ts` and feeds the admin economy view (T31 G8).

**Dedupe storage: a separate `ad_reward_events` table plus the ledger row** (not the ledger alone):

```
ad_reward_events
  id          PK
  network     text NOT NULL DEFAULT 'levelplay'
  event_id    text NOT NULL
  player_id   text NULL REFERENCES players ON DELETE SET NULL    -- null for an orphan
  local_date  date NULL                                          -- derived day (3.3); null for an orphan
  outcome     text NOT NULL CHECK (outcome IN ('granted','capped','orphan'))
  event_time  timestamptz NOT NULL                               -- from the callback timestamp
  received_at timestamptz NOT NULL DEFAULT now()
  UNIQUE (network, event_id);  INDEX (player_id, local_date) WHERE outcome = 'granted'
```

Why not the ledger alone (ref = eventId under `hint_ledger_idempotency`): the ledger forbids `delta = 0` and needs a player FK, so a capped or orphan
event cannot be recorded there, and without a record a retry of a capped event arriving after midnight would be counted on a new day and granted.
The event row is the callback's dedupe key (global across players); the ledger row (kind `ad_reward`, +1, **ref = eventId**) is the second backstop
(UNIQUE `(player_id, kind, ref)`) and keeps `hints = SUM(hint_ledger)`. `ON DELETE SET NULL` keeps the dedupe row when a player is erased
(account deletion is final, R4). Append-only triggers copied from 0027 (UPDATE and TRUNCATE refused; the SET NULL cascade must still work: write and test it).
No principal text or token in the table.

### 3.3 Which local day (the central unruled point)

The callback carries no `localDate`, so the 2/day cap needs a day source. Rulings: OI-32 (player's local date), D6 (app's `localDate` + `utcOffsetMinutes`
"as Trips do") and commerce brief **D5** (written for this transport). D6 cannot apply literally: no app request exists to check a `localDate` against the
DB clock (U12). So the plan follows D5 and uses D6's offset range:

1. `eventTime` = the callback `timestamp` read as UTC (Q3); refused (400) if later than DB now + 15 minutes; an earlier time is fine, so a day-late retry
   counts on its event day (Unity test list).
2. `claimedOffset` = `custom_utcOffsetMinutes`, an integer string in -720..840 (else treated as absent).
3. `lastTripOffset` = `utc_offset_minutes` of the player's latest `trips` row by `opened_at` (`src/db/schema.ts:149`), read under the player lock.
4. D5: use `claimedOffset`; **if it differs from `lastTripOffset` by more than 15 minutes, use `lastTripOffset`** ("U12 tolerance" read as 15 minutes, Q2). No
   claim: `lastTripOffset`. No Trip and no claim: **0 (UTC)** (ASSUMPTION, Q2).
5. `localDate` = the calendar date of `eventTime + offset`, stored on the event row.

A lying client can move its day boundary only within the offset it already reported to Trips. Rejected: a client-sent `localDate` custom param (nothing to
check it against; hyphens may break LevelPlay's custom-param charset); UTC only (ignores OI-32; kept as the no-information fallback). The stored day keeps the
cap and `GET /v1/me/ad-rewards` consistent for past events.

### 3.4 The transaction

One `PlayerBalance.update` (locks the player row first; a step with no change makes no version bump, as T31 G4):

```
verify signature (no DB)                              -> 401
player = store_accounts WHERE commerce_token = $1     -> none: INSERT event 'orphan' ON CONFLICT DO NOTHING; reply OK
PlayerBalance.update(player, tx =>
  derive offset, localDate (3.3)
  INSERT ad_reward_events ... ON CONFLICT (network,event_id) DO NOTHING RETURNING   -> no row: duplicate, no change
  count 'granted' rows for (player, localDate) >= 2 -> outcome 'capped', no change
  else outcome 'granted' + posting { hints, +1, kind 'ad_reward', ref eventId })
reply 200 "<eventId>:OK" after commit
```

The outcome is decided before the insert so the append-only row is written once. Parallel events for one player serialize on the player lock (the cap
holds; test with 6 parallel distinct events); the same event twice at once is stopped by the UNIQUE key. A ledger unique violation is treated as a
duplicate. Any DB or unexpected error: **503** `service_unavailable` with `Retry-After`, so LevelPlay retries and never gets `:OK` for something unrecorded.
All local SQL, no external call, so the 400 ms budget holds.

**Over the cap:** 200 `<eventId>:OK` (LevelPlay stops retrying), event recorded `capped`, no ledger row, no version bump (brief; Unity J3). **Duplicate:**
200 `:OK`, nothing written. **Unknown user:** 200 `:OK`, recorded `orphan` (brief; a token we do not know never becomes known on retry).

### 3.5 Ledger kind and migration 0046

- `HINT_LEDGER_KINDS` and the `hint_ledger_kind_check` literal gain `ad_reward` (credit, ref = LevelPlay eventId, one per event; T32). `npm run db:generate`:
  drop and re-add the CHECK (as 0021/0043/0044/0045) and create `ad_reward_events` with UNIQUE, CHECK, index and triggers; review the SQL by eye. Add the
  writer to the ledger guard allowlist (grep the guard test); `test/schema-parity.*`.
- Rollback: the CHECK narrows only while no `ad_reward` rows exist; the table drops freely.
- No `HintGrant` or `progress` change: the grant is not in any player request.

### 3.6 How the client learns the result

- `progress.hints` is the balance; the client refreshes progress after the video ("on its way" meanwhile, Unity's rule). No push.
- **New `GET /v1/me/ad-rewards?localDate=YYYY-MM-DD&utcOffsetMinutes=n`** (ruled in the brief; Unity J3, CQ5 "2 left today"): `200 { localDate, limit, used, remaining }`,
  `used` = `granted` rows for the player and that `local_date`, `limit` from the rule constant. Same `localDateMatches` check as `POST /v1/trips`, 422
  `local_date_mismatch` otherwise; strict query schema; a read (no lock, no version bump); `no-store`; guests allowed (Q1). Known edge: an event filed on another
  day by the offset override (§3.3) is not counted, so `remaining` can read 2 while the callback would refuse; the callback is the judge.

### 3.7 Guests

Guests (Firebase Anonymous, `FIREBASE_ANONYMOUS_PLAYERS`) cannot buy, but `GET /v1/me/entitlements` has no `@AccountRequired`, so a guest gets a
`commerceToken` and can be the LevelPlay user. **ASSUMPTION (Q1): guests may earn rewarded hints** (an ad is not a purchase; MG-ADS rows do not exclude
guests). The cap is per account, so a new guest account is a new allowance, the same exposure as the day streak. Excluding guests would need a stored guest flag;
not built.

### 3.8 Kill switch

`LEVELPLAY_REWARDS=on|off`, **default `off`** (pattern `STORE_NOTIFICATIONS` / `DEALT_PICKS_REQUIRED`; strict enum, anything else fails at startup). Off: the
callback answers **503** `service_unavailable` with `Retry-After: 60`, decodes and records nothing (LevelPlay retries for about 8 days, so a pause loses
nothing; events count on their event day). `GET /v1/me/ad-rewards` stays on. On without `LEVELPLAY_PRIVATE_KEY_FILE`: startup refuses (never an open route).
A key file given with the switch off is still validated at startup. Flipping it on hosted dev or prod is a hosting change needing the user's explicit
sign-off (Backend CLAUDE.md), stated in the README env row. U3/D2 say the monetization switch never gates verification or webhooks; that was written for
paid purchases, and a free hint is not one (Q6).

## 4. Code (file ownership by slice)

- `src/rules/ad-rewards.ts` (new, pure): `AD_REWARD_HINTS_PER_DAY = 2`, `AD_REWARD_HINTS_PER_EVENT = 1`, `resolveAdOffset`, `adLocalDate`, `parseLevelPlayTimestamp`,
  `adRewardOutcome(grantedToday)`.
- `src/ads/levelplay-signature.ts` (new): signature build and constant-time verify.
- `src/ads/ad-rewards.service.ts` (new): `receive(params)` (§3.4), `remaining(principal, localDate, offset)`.
- `src/ads/levelplay.controller.ts` (new, `@Public`, `@SkipClientVersion`), `src/ads/ad-rewards.controller.ts` (new, `GET /v1/me/ad-rewards`),
  `src/ads/ads.module.ts`, registered in `src/app.module.ts`.
- `src/config/config.module.ts`: the two env vars, `AppConfig.levelPlay { enabled, key }`, §3.8 rules. `.env.example`, README env table, `docs/ARCHITECTURE.md`.
- `src/app.setup.ts` and `src/platform/rate-limit.ts`: the per-IP bucket.
- `src/balance/ledger-kinds.ts`, `src/db/schema.ts` (CHECK literal, `adRewardEvents`), `drizzle/0046_*.sql` + meta.
- `src/admin/economy-view.ts`: `adRewardHintsPerDay` from the rule constant; `test/economy-view.test.ts`; the openapi schema has `additionalProperties:false`.
- `docs/openapi.yaml` 0.52.0: both operations, `AdRewardsStatus`, the `invalid_signature` code, changelog; version strings in `test/api.test.ts` and
  `test/session-cookie.e2e.test.ts`; `npm run contracts:write` (never hand-edit `contracts/`).

## 5. Tests

Names follow Unity's `MONETIZATION_PLAN.md:301-306`. Fixtures are signed with the production helper **and** checked against a hard-coded golden vector from an
independent `md5` of a fixed string, so a bug in the shared helper cannot hide.

**Rules unit (`test/ad-rewards.test.ts`):** golden signature vector (field order, no separator); swapping two fields changes it; `rewards` hashed as the
raw string (`"1"` vs `"01"`); `resolveAdOffset` table (claim within 15 min of the Trip offset, 16 min apart uses the Trip offset, none claimed, no Trip: 0,
out-of-range ignored); `adLocalDate` at offsets -720, 0, +330, +840 around midnight; timestamp parser (invalid month, 11 digits). `ASSUMPTION:` rows:
`ASSUMPTION: the callback timestamp is UTC`; `ASSUMPTION: no Trip and no offset counts the day in UTC`; `ASSUMPTION: 15 minutes is the offset tolerance`;
`ASSUMPTION: guests earn rewarded hints`.

**E2E (`test/ad-rewards.e2e.test.ts`; fixture key file; `LEVELPLAY_REWARDS=on`; `setTestDatabaseClockSkew` set in `beforeEach`, reset in `afterEach`):**
- `A_valid_signed_callback_grants_one_hint`: 200, body `<eventId>:OK`, hints +1, one `ad_reward` ledger row (ref = eventId), one `granted` event row, version +1.
- `A_bad_signature_is_401_and_grants_nothing`: wrong key, altered `rewards`, altered `eventId`, missing signature, non-hex signature; an uppercase valid
  signature is accepted. No event row, no ledger row, no version bump, no expected value in the body.
- `A_replayed_eventId_is_OK_with_no_grant`: sequential and 6 parallel identical calls: one grant, six `:OK`; a replay after midnight is still a no-op.
- `A_third_reward_in_a_day_is_OK_with_no_grant`: events 1-2 grant; 3 answers `:OK`, writes `capped`, no ledger row, no version bump; its retry next day stays
  capped. 6 parallel distinct events: exactly 2 grants.
- `A_Pass_holder_is_capped_at_two_too`; `A_reward_stacks_with_the_member_day_hint`.
- `A_day_late_callback_counts_on_its_event_day`.
- `The_local_day_changes_at_local_midnight`: offsets -720, 0, +330, +840 at 23:45 and 00:15 local; 2 grants, then 2 more after midnight.
- `An_offset_flip_is_bounded`: claim +840 with a Trip at -300 uses the Trip offset; a 15-minute difference keeps the claim; `900`, `abc`, `1.5`, a repeated key
  are ignored; no Trip and no claim: UTC.
- `An_unknown_user_is_OK_and_recorded_as_orphan`; a hyphenated UUID form of a real token maps to the same player; an orphan replay is a no-op;
  `A_deleted_player_stays_an_orphan_no_op` (event rows survive, `player_id` null).
- `Malformed_params_are_400`: bad `eventId` charset (`<script>`, 65 chars), bad `timestamp`, a timestamp over 15 minutes ahead, missing `appUserId`; nothing written,
  input never reflected.
- `The_switch_off_answers_503_and_writes_nothing`; startup refuses the switch on without a key, and a key file inside the repo.
- `The_secret_is_never_logged` (good, bad and failing calls; logs contain no key, signature or token).
- No Firebase token or client version needed; per-IP bucket 429; `Cache-Control: no-store`; only GET is routed.
- `GET /v1/me/ad-rewards`: 2, 1, 0 left as events land; 422 `local_date_mismatch`; 401 without a token; guest allowed; no version bump.
- `test/migration-0046.e2e.test.ts`: `ad_reward` accepted, unknown kind refused; UNIQUE `(network, event_id)`; outcome CHECK; UPDATE refused; SET NULL on player
  delete allowed; the partial index serves the cap query (`ANALYZE` first, as 16b1b15).
- Reconciliation: hints = SUM(hint_ledger) after grants, duplicates and capped events. OpenAPI parity, economy view, `schema-parity`, ledger guard allowlist.
- Latency smoke: 100 sequential callbacks, p95 under 100 ms locally (LevelPlay's budget is 400 ms).

## 6. Slices

- **S1 (Sonnet), after T31 is committed:** §4 and §5, migration 0046, regenerated `contracts/`. Owns `src/ads/*`, `src/rules/ad-rewards.ts`,
  `src/config/config.module.ts`, `src/app.setup.ts`, `src/platform/rate-limit.ts`, `src/app.module.ts`, `src/balance/ledger-kinds.ts`, `src/db/schema.ts`,
  `drizzle/0046_*`, `src/admin/economy-view.ts`, `docs/openapi.yaml`, `contracts/`, `.env.example`, the tests. Optional split: S1a rules + signature + unit tests;
  S1b the rest.
- **S2 (Haiku), docs only:** `docs/TASKS.md` (T32 row, row 3 `:38`, MG-ADS-07 row `:570`), `docs/ARCHITECTURE.md`, README env table, `../docs/SRS.md` MG-ADS-07,
  verification entry. **Unity message** with the release: built but **off**; client contract: `userId` = `commerceToken` as 32 hex (read
  `GET /v1/me/entitlements` first); `LevelPlay_Rewarded_Server_Params = ["utcOffsetMinutes=<int>"]`, refreshed when the zone changes; `GET /v1/me/ad-rewards`
  for "N left today"; refresh progress after the video; never credit locally.
- **User (U); we take no cloud step:** create the LevelPlay account and app; in the dashboard set the S2S URL template (§3.1) and the private key; put the key in a
  file on the host (`LEVELPLAY_PRIVATE_KEY_FILE`); press Test; then sign off the flip of `LEVELPLAY_REWARDS=on` on dev.

## 7. Verification

`npm run typecheck`, the full suite, `npm run contracts:write` (diff only for this change), migration on a fresh DB and on a DB at 0045, B-check against
Unity's test names, the signed-fixture e2e. **Manual (U):** the dashboard Test button against hosted dev with the switch on; record the raw callback (parameter
names, `timestamp` format and zone, whether `signature` and `timestamp` arrive without placeholders) in the verification log; then one rewarded video on a
device with a LevelPlay test unit.

## 8. Risks

- **Parameter names and timestamp semantics come from docs that disagree and are a year old.** The Test button is the proof. We read only `appUserId`,
  `rewards`, `eventId`, `timestamp`, `signature`, `custom_utcOffsetMinutes`; a rename touches only the controller's key map.
- **MD5, shared key, no nonce:** a captured URL can be replayed. Replays are harmless (dedupe); a captured never-processed URL could be sent early. Impact: one hint, bounded by the 2/day cap.
- **The day is approximate** (§3.3): a player can place the day boundary anywhere within the offset range they already use for Trips.
- **The cap is per account, guests included** (Q1).
- Retries after the switch is turned on can arrive up to 8 days after the event; they count on their event day, which may be full (capped, not an error).
- Contention on the player row with Round/Trip writes is possible but short; one local transaction.

## 9. Open questions and assumptions (for the user)

1. **ASSUMPTION (guests):** guests earn rewarded hints (they hold a `commerceToken`). Alternative: refuse them, which needs a guest flag.
2. **ASSUMPTION (local day):** D5 governs the callback (event timestamp + `custom_utcOffsetMinutes`; last Trip offset when they differ by more than 15 minutes;
   **UTC when neither exists**); D6's `localDate` + offset governs `GET /v1/me/ad-rewards`. "U12 tolerance" read as 15 minutes. Confirm, or rule UTC-only /
   last-Trip-offset-only.
3. **ASSUMPTION:** the callback `timestamp` (`YYYYMMDDHHMM`) is UTC; the docs do not say. Confirm with the Test call.
4. **Open (LevelPlay):** are retries re-signed with a new timestamp? Do `timestamp` and `signature` need template placeholders?
5. **Open (Unity):** `Init(userId)` vs `SetDynamicUserId` precedence; length/charset of `LevelPlay_Rewarded_Server_Params`; Unity has no LevelPlay code yet.
   Confirm it sends `userId` = 32-hex `commerceToken` and `utcOffsetMinutes=<int>`.
6. **ASSUMPTION (kill switch):** a backend switch, default off, answering 503 (LevelPlay retries) is acceptable although U3/D2 say monetization switches
   never gate webhooks. Confirm.
7. **ASSUMPTION:** the IP allow-list is not enforced (the documented list may be stale).
8. **ASSUMPTION:** private key by file only; the env var names are ours.
9. **ASSUMPTION:** over-cap and unknown-user events answer `:OK` and are recorded (brief); event rows are kept indefinitely.
10. **ASSUMPTION:** grants are always +1; `[REWARDS]` and `itemName` are signed but ignored (brief). Set the dashboard reward to 1.
11. **Open:** no Home "ads left" indicator beyond `GET /v1/me/ad-rewards`; no push when a grant lands (the client polls progress).

### Critical Files for Implementation
- H:\Work\TheAviationArcade\Backend\src\config\config.module.ts
- H:\Work\TheAviationArcade\Backend\src\db\schema.ts
- H:\Work\TheAviationArcade\Backend\src\trips\member-day-hint.ts
- H:\Work\TheAviationArcade\Backend\src\store\apple-notifications.controller.ts
- H:\Work\TheAviationArcade\Backend\docs\openapi.yaml
