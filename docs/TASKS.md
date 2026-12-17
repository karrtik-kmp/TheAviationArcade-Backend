# Backend task board

Done so far:

| Job | State | Evidence |
|---|---|---|
| First slice on Cloudflare Worker (Hono + D1) | Superseded | 2026-10-27: replaced by the Node platform |
| Architecture baseline vs nodeDemo | Done | [ARCHITECTURE.md](ARCHITECTURE.md) |
| Re-platform to NestJS + PostgreSQL (Drizzle, Docker Compose) | Done (local) | Commit 80fbaa7 |
| NestJS review fixes | Done (local) | Commit fd52d3e |

## Final scope (2026-12-01)

Source: Final scope, user 2026-12-01 (`../docs/briefs/scope-final-2026-12-01.md`, sections "Shared (all repos)" and "Backend"); rulings in
`../../docs/PROJECT_STATE.md` §3 (rows dated 12-01) and `../../docs/SRS.md` §9 (open issues closed); what only Josh can supply is
`../../docs/questionnaire-2026-12-01.md` Q1-Q19. This section sets scope, not order; each item follows the normal plan and review gates. Nothing
below is built yet unless the State column says so. Rows elsewhere in this file that the rulings settle are marked "(2026-12-01)".

**Shared rules that bind this repo** (brief, "Shared"):

- Names: "Plane of the Day" everywhere; "Tail Identifier"; the eighth game is finally **Military Aircraft Identifier** (the working-title
  caveat is gone). Contact address `atc@playairplanegames.com`. The wire id stays `aircraft-identifier-military` (the brief does not rename it).
- "Daily" rules use the **player's local date**. Plane of the Day takes the app's IANA time zone. The member's daily hint and the
  rewarded-ad hint cap take the app's `localDate` + `utcOffsetMinutes`, as Trips do (D6, 2026-12-02; OI-32).
- Dealing: "up to 6 from your own rank, the rest from lower ranks, never higher" is a **hard cap**, Military included (OI-33, C13).
- ATC Match and Call Sign Match: **5 pairs per round at every rank** (Josh 2026-12-17, relayed by the coordinator: "If 5 fits on a
  page, lets stick with 5 per round"; this ends the 12-02 reversal to 5 / 10 / 15). Call Sign Match stays **5**.
- **No Status Point boosts** (OI-24; the proposal's item is overridden). P5 is dropped from every plan below.
- Not at launch: avatars, profile borders, prestige titles (OI-15); "Type Ratings" (OI-14); website ads.

**Backend tasks from the brief** (brief item numbers in the first column):

| Brief # | Job | State | Notes |
|---|---|---|---|
| 1 | Dev deploy of 0.32.0 / 0.33.0 | **Stale, nothing to plan** | Hosted dev already runs API 0.35.0 (0.34.0 on 2026-11-26, 0.35.0 on 2026-11-30; see the verification log). Not re-planned. Follow-up kept: see "Military check on dev" below |
| 1b | Run the Military check on dev and tell Unity | **Not done** (checked 2026-12-01) | No verification-log entry records a Military `POST /v1/trips` on dev: the 0.32 runbook step 7 ([plans/dev-deploy-0.32.md](plans/dev-deploy-0.32.md)) needs a player's Firebase ID token that only the user can obtain, and neither the 0.34.0 nor the 0.35.0 deploy entry mentions it. MG-MOD-08 still says "confirm with a Trip call". Dev has the 31 approved Military items (demo seed 2026-11-23) and all 30 Military photos published, so it can be answered with `PUT /v1/me` then `POST /v1/trips` for `aircraft-identifier-military`. Then tell Unity the result (or that it waits for S5). Needs the user (token) |
| 2 | Refuse edits to client answers on `PATCH /v1/admin/content/{module}/items/{id}`; corrections come through a sheet import (B4, OI-10; audit 2026-12-08 finding 3, brief `../../docs/briefs/audit-2026-12-08-backend.md` A) | **Done (local) 2026-12-08, API 0.40.0; not pushed, not deployed** | **Decided:** every `data` field of all four content modules is client content (Identifier and Airport Spotter `answer`, `wrong`, `sourceFile`; Military the same plus `photographer`; Code Search `letters`, `targets`), so a `data` that differs from the stored payload (after the module's own trimming/case rules) is 422 new code **`client_answer_not_editable`**, nothing written (no bump, no audit row). **The admin-export upload follows the same rule (user ruling 2026-12-08):** a versioned export row whose payload differs is a row error (`client_answer_not_editable: ...`), so the import is 422 `import_invalid`; export rows may still change the rank or add new ids. Staff keep: `rank` on this route (the stored `data` may be sent back with it), retire, restore, the media link and the Military preparation. A malformed `data` stays 422 `import_invalid`. The sheet re-import still corrects answers (test "an item whose answer staff changed before 0.40.0 is restored..."). Tests that used answer edits as fixtures now use rank edits or a direct-SQL legacy edit. Admin must stop sending answer edits (Admin brief item 2). Verification: see the verification log, 2026-12-08 |
| 3 | Local date for the member's daily hint and the rewarded-ad hint cap (B6, OI-32) | **Done:** the member daily hint (T31, API 0.51.0) and the rewarded-ad cap (T32, API 0.52.0, migration 0046; off by default, not deployed) | The Plane of the Day read already takes `timeZone=<IANA>` (MG-POD-02). Both hint rules are now built (T31 member hint, T32 rewarded-ad cap). **Settled by D6 (2026-12-02):** the hint days take `localDate` + `utcOffsetMinutes`, as the Trip routes do (5.E, `local_date_mismatch`). Plane of the Day keeps its IANA zone. **Built (T31, API 0.51.0):** the member daily hint takes `localDate` + `utcOffsetMinutes` (`POST /v1/me/daily-hint` and Trip open, 422 `local_date_mismatch`). The rewarded-ad cap is built (T32, API 0.52.0) |
| 4 | Dealer hard cap of 6 own-rank; Military on the same rule, never higher (B7, OI-33). **D5 (2026-12-02):** where a game has fewer than 10 questions at the player's rank and below (Trainee: Military 5, Airport Spotter 4), the Trip **repeats questions** to fill 10 Flights, in every environment, until Josh sends more (Q10, Q12). This replaces the 12-01 dev-only switch (user, 2026-12-02). One contract version carries the hard cap, D5 and the `mil-a7` drop: **`dealer.v2.json`**, which replaces `dealer.v1.json` (plan [dealer-v2](plans/dealer-v2.md); rulings P1-P5) | **Built locally 2026-12-02, API 0.37.0, migration 0035; not deployed.** Unity ported it in `5619c04` (dealer.v2 vendored from `0a1c1e3`, all 189 cases green, 11-24 Military sheet re-imported); Backend's Unity-bundle test passes against its 32 rows (2026-12-07) | `src/rules/dealer.ts`, `src/rules/dealer-fixture.ts`, `contracts/dealer.v1.json` change together with Unity (shared parity test). ⚠️ Contradicts today's code and tests: Military uses `nearest-ranks` (higher ranks allowed, nearest first) with an ASSUMPTION test "no own-rank cap of 6 for Military" (B3, 5.G). Re-run `tripCoverage` and the release coverage check (5.S W3) afterwards, since coverage was computed with the nearest-ranks policy. Rows MG-MOD-R2 |
| 4b | Re-import Military from the **11-24 client sheet, now canonical** (user ruling 2026-12-02, via root): `../docs/Airplane Games/Airplane Games/Military Airplane Identifier v1.xlsx`, 33 rows, replacing the 10-26 file (31 rows). The C-17 (`mil-a5`) gets its photo; two new rows, the Black Hawk (First Officer) and the C-130 (Trainee); Military Trainee goes from 5 to 7 questions, so its Trip repeats 3 of them. The B-1B (`mil-a7`) stays out until a real photo arrives. `mil-a1`…`mil-a31` keep their ids | **2026-12-17 update (local, API 0.67.0, migration 0053; plan [snapshot-2026-12-17-import](plans/snapshot-2026-12-17-import.md)):** the 12-17 snapshot importer is built: Military reads the 12-17 sheet (the 11-24 layout still reads as aliases), ids are pinned (`mil-a1`…`a33` stable, `mil-a7` retires, the C-17 is `mil-a5`, new rows `mil-a34`+), 3 to 5 wrong answers, the dealer draws 3; the hosted-dev runbook is in the plan, nothing is run on dev yet. Earlier: contract pool done (`military-v2` in `dealer.v2.json`, 2026-12-02); the content re-import is not started. Ids agreed with Unity 2026-12-02 (Unity `59b07af`) | **Ids:** rows 1-31 of the 11-24 sheet match the 10-26 sheet exactly, so `mil-a1`…`mil-a31` are unchanged; `mil-a32` = Sikorsky UH-60 Black Hawk (First Officer), `mil-a33` = Lockheed C-130 Hercules (Trainee), numbered by sheet row as Unity's importer does. `mil-a5` (C-17) comes back on `MA_B1b_102326_1.jpg`. The dealt pool goes from 29 to 32 rows (Trainee 5 to 7). Unity re-imports in its dealer.v2 port wave. **Clipper Cards:** the backend `clipper-cards` document is derived from content at publish, keyed by the normalised answer. Once imported and published, `mil-a33` joins the Lockheed C-130 Hercules Card beside `mil-a12`, and `mil-a32` makes a new Black Hawk Card; nothing is hand-edited. Unit tests pin this, and that the two C-130 questions grant one Card. Still open (J2, Josh Q10/C14): whether C-130J Super Hercules (`mil-a18`) and HC-130J Combat King II (`mil-a16`) belong to the C-130 Card; today each is its own Card. **User rulings 2026-12-02 (plan [military-reimport-11-24](plans/military-reimport-11-24.md)):**
- The importer accepts a blank file name on a held-out row: it is left out with a warning, and its id is reserved.
- Military client sheets keep matching by file name (10-28 reaffirmed; the gate's position-identity proposal was declined).
- Hosted dev keeps `mil-a7` approved as is (12-01 reaffirmed). So **the 11-24 sheet is not imported into hosted dev**: under file matching its C-17 row would overwrite `mil-a7`.
- B-1B Cards already held are kept if `mil-a7` is ever retired.

In an empty module the importer numbers Military rows as Unity does, so a fresh database gets the `military-v2` ids. The B-1B's later return on a new file name will need a manual step or a new ruling. The new C-130 shares `mil-a12`'s answer; the distinct-answer rule keeps them apart within a Trip, and coverage counts them as one distinct answer. Changes the frozen `military-v1` pool in `contracts/dealer.v2.json` (29 rows today), so Unity's parity test changes with it: a new pool in the same contract version, agreed with Unity first. Also the demo seed and dev content (a staff sheet import on dev). Q10 is trimmed to match |
| 5 | Economy: Pleasure Cruise cap, then +50%, then streak bonus; bought Miles get no +50% and do not count toward Coast to Coast / Globe Trotter (MP-1, MP-2); refunded Miles pack claws back what is left, never below 0 (MP-3); perfect-Trip bonus +1,000 SP / +1,000 Miles per game at Trip completion, broken by a hint (OI-30); drop P5 | Partly built; the order and the perfect-Trip bonus **Done (local) 2026-12-08, T30, API 0.48.0, migration 0043, plan [perfect-trip-bonus](plans/perfect-trip-bonus.md)**; refund clawback not built | Already in place: no +50% on bought Miles and bought Miles never touch SP, ranks, Trip counters or Field Awards (P-E ASSUMPTION tests); the cap applies before the Pass multiplier (`scoring.ts`, ASSUMPTION 2). Built in T30: the order (cap, +50%, then streak bonus) is pinned in `src/rules/scoring.ts` with named tests, and the perfect-Trip bonus has its Trip-completion write, `trip_bonus` ledger kind and `perfectTripBonus` result. To do: confirm MP-2 against the Coast to Coast / Globe Trotter metrics; refund clawback (R5, with P4 notifications, not built); the Unity port and its results data for Unity item 5. P5 dropped (below) |
| 6 | Stripe (B1, OI-21): Checkout + Billing under Josh's account; verify webhook signatures; grant into the same entitlements table as store subscriptions; same price as the stores | **Design now; build waits for prices** (waits on Josh, Q1) | New route and webhook receiver beside the store ones; one Pass window per principal (`first_class_until`) as MG-FCP-12. The 7-day trial is stores only. Needs Josh's Stripe account details (not a questionnaire item) |
| 7a | Staff grants (B5, OI-25): rank and Pass changes only as ledger grants with a reason and audit; Pass grants carry an end date | **Done (local) 2026-12-08, API 0.43.0 / migration 0038; not deployed, plan [staff-grants](plans/staff-grants.md)** (was: Not started) | Replaces the blocked AD-USR-02 / AD-USR-05 manual grants: no route today. Nothing edited in place. The plan adds two staff-only append-only grant routes, each with a reason, an audit row and a version bump: a rank grant credits Status Points up to the threshold, and a Pass grant takes an absolute end date. Revocation is out of scope; future refund/webhook work must keep the GREATEST(subscriptions, grants) rule for first_class_until. |
| 7b | Economy settings: a read-only view for the Admin (B3, OI-09) | **Done (local) 2026-12-08, API 0.42.0; not deployed** (T9): `GET /v1/admin/economy`, admin only, `economy.v1` built from the `src/rules` constants (`src/admin/economy-view.ts`) | Values stay in `src/rules`; expose a read of the numbers (AD-PRG-01...05, AD-FCP-05). Versioned editable settings are later |
| 8 | Liveries: an entitlement bought with Miles (kept) plus Pass-granted (removed on lapse) | Not started (waits on Josh, Q3 for the price) | Atlantic, Pacific, Continental; Chartroom is the default and always free. Needs a catalog kind or entitlement table, a Miles ledger spend kind (a spend, not a bought-Miles pack) and the Pass grant that lapses with `first_class_until`. Unity item 4 |
| 9 | Matching-kind importer for the ATC Match and Call Sign Match masters. Call Sign: 5 pairs. ATC: 5 / 10 / 15 pairs by rank, shown a page of 5 at a time (OI-34 reversed 2026-12-02; the sizes were already agreed with the client) | Not started | The ATC master is built from 5-pair rounds, so the plan must define how a 10- or 15-pair board is built from it (for example 2 or 3 rounds of the player's rank, no repeated airport on a board), and send that rule to Unity before building. Client files `ATC_Match_Master_V2.xlsx` (6,000 rounds) and `Call_Sign_Match_Master.xlsx` (3,750 rounds); a `DEAL_POLICY` entry (none today: `DealNotSupportedError`) for 5 pairs. Rows MG-MOD-05, 06 |
| 10 | Plane of the Day: archive = entries past their date (B9); optional "airport where taken" field (B10, OI-29); optional public photographer name-link set by the photographer (B10, OI-28); staff edit only the entry's credit text (B8, OI-26); gate the Instagram handle on display consent | **Done (local) 2026-12-08, API 0.41.0 / migration 0037; not deployed, plan [plane-of-the-day-gallery](plans/plane-of-the-day-gallery.md)** | A paged archive route (SH-14, WB-GAL-01) with search by aircraft, airport and the photographer's name-link; schema change for the airport and name-link fields (submission and Admin); the public `instagram` is staff-typed today and not gated by `instagramDisplayConsent` (NFR-07, WB-HOM-05). The Admin desk edits the credit text only. The plan adds the optional airport field, the photographer's public name-link, the credit-only staff lock, the past-date archive and the consent-gated handle (migration 0037, API 0.41.0). |
| 11 | "Aviation Community" as a site-only CMS document, like `faq` (B11). **D1 (2026-12-02):** each entry carries a staff-set `featured` flag in the document shape | **Done (local) 2026-12-08, API 0.45.0 / migration 0040; not deployed.** Plan [aviation-community](plans/aviation-community.md). Ships empty; content waits on Josh (Q17). | A second site-only document name outside the game manifest, staff PATCH, publish, public read and dev to live export / import, following 6.9 (migration to widen the name CHECKs, as 0032 did) |
| 12 | Plane of the Day gallery public reads for the website (website request, 12-01; none is in the contract yet): an archive read with paging; search by aircraft, by the airport where taken, and by the photographer's name-link; a by-id read for the detail page | **Done (local) 2026-12-08, API 0.41.0 / migration 0037; not deployed, plan [plane-of-the-day-gallery](plans/plane-of-the-day-gallery.md)** | Belongs with items 10 (fields, archive meaning) above. Today the public read caps at 100 features with no cursor and has no by-id route (WB-GAL-01, 03, 04, 05, 07, 08, 09; SH-14). Needs a contract change (`x-planned` first), search over the new airport and name-link fields. The plan adds the archive read (keyset paging, search by aircraft, airport and photographer name) and the by-id read, with contract 0.41.0 and `pg_trgm`. |
| U6 | Awards rulings the Unity brief assigns to the backend (J3, J7, J9, J10, J11) | Not started | J3 Military cards count toward the card awards; J7 turboprops out of Quad-Engine Royalty (the criteria text lists the A400M); J9 Plane of the Day does not count toward day streaks; J10 Coast to Coast / Globe Trotter count Miles from completed Trips; J11 Study mode earns nothing. J3 and J10 already have ASSUMPTION tests: turn them into rulings and fix the J7 tag and text via a `field-awards` / `aircraft-tags` publish. Design doc open questions J1-J11 in [design/trips-awards-logbook.md](design/trips-awards-logbook.md) |
| U8 | Leaderboards: Status Points, per rank, Callsign shown (OI-16) | **Done (local) 2026-12-15, T58, API 0.65.0 (contract 0.64.0), migration 0051, plan [leaderboards](plans/leaderboards.md); not deployed** | `GET /v1/public/leaderboards/status-points` (`?rank=`) and `GET /v1/me/leaderboard`, from a snapshot rebuilt every 5 minutes. Unity and the website consume them from the contract |
| W3 / D2 | Contact form (D2, 2026-12-02; replaces "Resend from the website", 12-01): the website posts to a **backend route**. The backend validates, rate-limits per IP, **sends over SMTP with Josh's account** to `atc@playairplanegames.com`, and logs each message in Postgres (name, email, subject, message, send status, time), **kept 12 months** | **Done (local) 2026-12-08, API 0.44.0 / migration 0039; not deployed; the hosted send waits on Q15. Plan [contact-form](plans/contact-form.md)** (was: Not started; design now, the hosted send waits on Josh (Q15, SMTP details)) | New public route (strict body, per-IP bucket), a mailer (library to be checked against current docs), a new table plus a retention job, and a migration. SMTP host, user and password go in server env only (a key-folder file, as with the other secrets). No Admin inbox view at launch. Message bodies are personal data: never logged, deleted with the 12-month retention. The row is stored first, then sent inline and retried by a worker; 202 while SMTP is unset; kept 12 months; bodies are never logged |
| Shared | Names sweep: "Plane of the Day", "Tail Identifier", "Military Aircraft Identifier" in `docs/openapi.yaml`, README, ARCHITECTURE and this file | Partly done | This file is updated (2026-12-01). The code already uses `plane-of-the-day`; the other docs and the contract descriptions were not checked in this pass |

**Waits on Josh (questionnaire Part A):**

| Q | What | Backend task it unblocks |
|---|---|---|
| Q1 | First Class Pass prices, monthly and yearly (same in the stores and on the website) | Stripe build (brief 6); final catalog rows (K3) |
| Q3 | Livery price in Miles (one price) | Liveries (brief 8) |
| Q4 | Miles packs: confirm 5,000 and 25,000 Miles and their prices | Catalog rows `aa.miles.5000` / `aa.miles.25000` (CQ7); K3 |
| Q5 | Hint pack prices (5 and 15 hints) | Catalog rows. ⚠️ Unity's `products.v1.json` already has 5 hints $0.99 and 15 hints $2.49 (IAP-1) and the Pass at $2.99 / $24.99, while Q1 and Q5 ask Josh for prices: treat those as placeholders until he answers |
| Q6 | Wallpaper collections and photos | MG-FCP-05, AD-FCP-02 (OI-17): download tables and member gate |
| Q7 | Tail Identifier answers for the 50 tail photos | MG-MOD-03: importer (no answer sheet yet) **2026-12-17 update (local, API 0.67.0, migration 0053; plan [snapshot-2026-12-17-import](plans/snapshot-2026-12-17-import.md)):** the Tail Identifier importer is built from the 12-17 sheet (`ti-a<N>`; photo-less rows skipped with a warning), so Q7 is answered by the snapshot. |
| Q8 | Aircraft Identifier rows 37-244: photos, licence and credit, repeated wrong answers, spellings, rows 64/65 | MG-MOD-02 (ID-1...ID-5) |
| Q9 | Runway Identifier sheet: header row, "Check Airman", photos for 124 rows (11-04 sheet: no header row, 200 "Check Pilot", 120 rows with a photo name) | 5.P (rulings 2026-12-15; contract 0.61.0) |
| Q10 | Military (trimmed 2026-12-02, after the 11-24 sheet was ruled canonical): a real B-1B photo; 3 or more extra Trainee questions; the two name fixes (C-47 Skytrain, A-10) | Military coverage (brief 4b); until the B-1B photo arrives `mil-a7` stays out |
| Q11 | Photo credits for 4 Military photos and 30 Clipper Cards | The four Military photos still unpublished-credit on dev (med-12, med-26, med-27, med-30; see 2026-11-23 log); Clipper Card credits |
| Q12 | Airport Spotter: row 10, row 38, row 44, more airports | 5.O (MG-MOD-01) |
| Q13 | Code Search: are the 421 airports verified | 6.7 content; MG-MOD-07 |
| Q15 | atc@playairplanegames.com mailbox exists, and the SMTP details for Josh's account | Contact form send (W3 / D2) |
| Q16 | Marketplace starter products (about 10) | Delivered 2026-12-04 (56 Bookshop books); the data sits in backend tables (user ruling 12-04): AD-MKT, SH-11, built locally as 6.11 |
| Q17 | Aviation Community entries for the seven categories | Aviation Community document (brief 11) |
| Q18 | Store listing dates (Google Play internal test, App Store) | Final store product ids (K3); download links are the website's |
| Q19 | Marketplace Discounts: when a partner offers one | AD-FCP-04, WB-FCP-08 (perk stays "coming soon") |

Not backend work and not tagged here: Q2 (Pass benefits text), Q14 (Tail banner).

**Dropped or deferred by the rulings:** P5 Status Point boosts (OI-24) is dropped, with IAP-2 and IAP-3 closed; "Type Ratings" (OI-14);
avatars, profile borders, prestige titles and cosmetic spend (OI-15); website ads. See the SRS rows below, marked (2026-12-01).

**Contradictions between the brief and this file** (flagged inline with ⚠️ where they sit): (1) brief item 1 is stale (dev is at 0.35.0);
(2) the Military dealer is `nearest-ranks` with no own-rank cap and an ASSUMPTION test saying so, against the hard cap that never goes higher;
(3) hints and "daily" use an IANA zone in the brief, `localDate` + `utcOffsetMinutes` in the Trip routes (**resolved by D6, 2026-12-02**: hints
use `localDate` + `utcOffsetMinutes`, Plane of the Day keeps IANA); (4) Pass and pack prices exist as
Unity placeholders while Josh is asked for them (Q1, Q5); (5) the brief gives no new Military wire id, so `aircraft-identifier-military` stays.

## Roadmap (phases, agreed order 2026-10-27)

### Phase 1 — Ready for the app (no outside blockers) — done (local, uncommitted)

| # | Job | State | Scope |
|---|---|---|---|
| 1.1 | Production basics | Done (local) | `GET /v1/health/ready` (DB probe); shutdown drain deadline, keepAlive/headers timeouts; `TRUST_PROXY`; optional Postgres SSL; Dockerfile + `.dockerignore` (excludes `.env*`); ignore service-account JSON |
| 1.2 | Rate limiting | Done (local) | `@nestjs/throttler`, keyed by principal (IP on public routes); 429 `rate_limited` + `Retry-After`. Store shared across instances in Postgres since A4 (2026-11-03, Phase 6 row 6.2) |
| 1.3 | Client version gate | Done (local) | `X-Client-Version` integer vs optional `MIN_CLIENT_BUILD` → 426 `client_update_required`; off while unset (build scheme undecided) |
| 1.4 | Account deletion | Done (local) | `DELETE /v1/me` under the player lock; Rounds cascade. Firebase account deletion stays in the app (Firebase SDK) |
| 1.5 | API contract | Done (local) | `docs/openapi.yaml` + parity test (every route, status and error code). After 1.1–1.4 |

### Phase 2 — Unity client integration

Unblocked on policy: Unity ADR-0006 was Accepted 2026-10-27 (D1–D7; BLK-10 decided) and CON-03 makes this
repo's `docs/openapi.yaml` the app's account contract. Build number decided: `X-Client-Version` = Android
`versionCode` = iOS `buildNumber`, one increasing integer. Tokens: `FirebaseUser.TokenAsync`; on 401 refresh
once, then re-authenticate. Policies that touch the backend: sign-in required before any scored Round, no
Anonymous Auth (D1); no demo-progress import, accounts start from `PUT /v1/me` 201 (D2); deletion = re-auth,
`DELETE /v1/me` (204, 426-exempt), then `FirebaseUser.DeleteAsync()` (D3); a signed-out player's open Round
just expires (30 min); iOS offers email/password only for v1 (D5). Unity has uncommitted `UnityHttpApiClient`
work reading `error.code`, `Retry-After` and `requestId`, and adding PUT/DELETE. App side still: sign in,
`PUT /v1/me`, issue/submit Rounds, show the server's award, retry safely on replay. Device testing needs a
reachable server (LAN or tunnel first; hosting is Phase 6).

Backend side is ready for real tokens from `airplane-games-9fe1e` (README, "Commands"; ruling 2026-11-16: it replaces
`airplane-games-auth-20261022`, which is retired; the app registrations below belong to the old project, and the new
project's own are the Unity session's to record). Registered 2026-10-27 (user sign-off) in the old project: Android `1:657564884414:android:f166e2432061335ef2adef`
and iOS `1:657564884414:ios:741c0e926d1b0fb5f2adef`, both `com.airplane.games`. Config files are in
`H:\Work\TheAviationArcade\firebase-apps\` (outside every repo). Missing, all outside this repo: the
Android signing key's SHA-1/SHA-256 (then re-download `google-services.json`), Apple Team ID, Firebase Unity SDK, sign-in
screens, `Authorization`/`X-Client-Version` headers in `UnityHttpApiClient`, and a per-build base URL.

Module IDs on the wire are the Unity `ModuleRegistry` BackendIds. Unity split Commercial/Military on
2026-10-23 (`bd67f06`) and sends `aircraft-identifier-military`; the backend accepted only
`military-identifier` until migration 0002 (2026-10-28). The website catalog still keys it `military-identifier`.

### Phase 3 — Economy completion

| # | Job | State | Notes |
|---|---|---|---|
| 3.1 | Miles ledger [MG-PRG-01, SH-02] | Done (local) | `miles_ledger`, UNIQUE(player, kind, ref); Round awards and hint-pack debits written as entries; backfilled from completed Rounds (migration 0003) |
| 3.2 | Spending (hints, skips) [MG-PRG-02/03, SH-02] | Partial (local) | Server hint bank: 5 starter hints, `POST /v1/rounds/:id/hint` (1 per Round, idempotent), `POST /v1/shop/miles-hint-pack` 5,000 Miles → 10 hints (CF-53), `hint_ledger`. Numbers from Unity `HintBank`/`MilesHintPack`. Not built: Trip/7-day hint grants (need a server Trip concept), skips (no price anywhere) |
| 3.3 | Flight Segment set bonuses [MG-ECO-06, MG-PRG-07/08] | **Done (local) 2026-12-08, T30, API 0.48.0, migration 0043, plan [perfect-trip-bonus](plans/perfect-trip-bonus.md)** (was: ruled 2026-12-01 (OI-30), not built) | Perfect-Trip bonus +1,000 SP / +1,000 Miles per perfect Trip, broken by a hint, shown on the results screen as `perfectTripBonus`. Build: "Final scope" item 5. Standard Manifest +250 is unruled and not built |
| 3.4 | Rule rulings | Blocked | Josh: per-Module/rank minimum Round time (the app still owes the timer table; 3 s floor stays). Hint vs streak: the app now agrees with the server (a hinted Round is Standard and breaks the streak, Unity `9576a63`); the ruling itself is still Josh's |
| 3.5 | Field Awards | Not started | Client source is now `../docs/Field Awards #1.xlsx` (2026-10-28, 28 rows; supersedes `Draft_for_FieldAwards v2.xlsx`: Go Around is redefined as a full green Trip after a non-full one, Quad-Engine Royalty lists military types). Awards pay no Miles or Status Points. Use exactly the client's rows; the backend owns the catalog and progress (C12, 2026-10-28), delivered to Unity as data |

Deploy note for migration 0003: apply it with no old-image instance serving (stop the world). An old
image would create players without starter hints and bank Rounds without ledger rows, and nothing would
reconcile them. Irrelevant while local-only; matters for the first hosted deploy.

### Phase 4 — Purchases

Needs App Store Connect / Play Console access and credentials. First Class Pass subscriptions,
consumables, ~~Status Point boosts~~ (dropped, OI-24, 2026-12-01; the boost refund rule below is moot), Apple ASSN v2 and
Google RTDN. Design in ARCHITECTURE.md; port and slice in `../docs/briefs/backend.md` S8.
SRS: MG-FCP-01/03, MG-IAP-01..06, SH-05, SH-07, NFR-08, MG-ADS-07 (see "SRS requirements (2026-11-26)"). P5 (SP boosts) is **dropped** (OI-24 decided out, 2026-12-01) and is not planned. P4 (notifications, refunds, acknowledge sweeper) is **built locally** (T33-T35, merged to main 2026-12-09 at 6cfb981; see "Store lifecycle (T33-T35)" below): not deployed, not proven against Apple or Google. Pass hint grants are built (T31, API 0.51.0). The rewarded-ad hint is built (T32, API 0.52.0) and off by default.

**Wave P built 2026-11-04 (API 0.20.0, migration 0020).** Verified on the final tree (PowerShell, H:): typecheck clean,
`npm test` 36 files / 777 passed, `npm run test:e2e` 36 files / 989 passed (one full run, nothing else running). Independent
review: "ship after fixes"; all findings fixed (major: `store_claims` tombstones so a tokenless receipt cannot be granted again
after its owner's account is deleted; residual 23505 maps to 409 only for the store constraints; a Pass/kind mismatch answers
`pending`; the fake verifier needs a `demo-` project in every environment; Google token capped at 1024; seed tests made
non-vacuous plus a production-refusal script test; tighter kind CHECKs). Not proven: any real store (no Apple/Google adapter yet),
`store:seed-demo` against the dev database, a Unity client call.
**Wave P plan:** plan [plans/purchases.md](plans/purchases.md), reviewed (senior-lead,
backend-expert, game-domain-expert). Staff-editable catalog seeded with the client's catalog under placeholder store ids
(`demo`), `POST /v1/purchases`, `GET /v1/me/entitlements`, fake store verifier (local/test only), contract from
`../docs/briefs/commerce.md`. User rulings 2026-11-04: R1 demo plans now, editable; R2 First Class +50% stays ON (Unity
to align); R3 adopt the commerce brief incl. "no account token → first verified caller owns"; R4 account deletion is
final. Website admin brief: `../docs/briefs/website-monetization-admin.md` (catalog desk on the built admin routes;
website Phase 1 done, website `8389a73`). **P-D built 2026-11-04 (API 0.21.0, no migration):** `GET
/v1/admin/store/purchases` (id-keyset cursor bound to the filters, exact lookup by Apple transaction id / Google token / order
id) and `GET /v1/admin/store/players/{principal}/entitlements` (READ ONLY snapshot); Google tokens only as 12-hex
fingerprints, no `commerceToken` in staff views (fake-store refs masked too); product titles trimmed, no control characters,
1..100 code points (a legacy title with surrounding spaces, saved unchanged, now counts as an edit). Reviews: senior-lead,
backend-expert (plan), code-reviewer ("ship after fixes", all fixed). Verified: typecheck clean, `npm test` 777, `npm run
test:e2e` 37 files / 1013. **P-E built 2026-11-05 (API 0.22.0, migration `0021_store_miles_packs`; user ruling monetization U11 "Yes,
sell Miles packs", reversing R1's "No Miles are sold"):** kind `miles_pack` (`miles` 1..1,000,000; demo rows `aa.miles.5000`,
`aa.miles.25000`, placeholders, CQ7), `granted_miles` snapshot, Miles ledger kind `store_purchase`, `StorePurchase.grantedMiles`,
staff `grant.type: "miles"`; consumable guard (a hint or Miles pack whose verified transaction has an expiry stays
`pending`); staff fingerprint for every Google consumable. ASSUMPTION tests: no First Class +50% on bought Miles; bought Miles
never touch Status Points, ranks, Trip counters or Field Awards. P4 refunds (user ruling R5, 2026-11-05): a refunded Miles pack takes back only unspent
Miles, never below 0. Reviews: senior-lead, backend-expert, game-domain-expert (plan, all "approve with changes"), code-reviewer (diff, "ship after fixes": staff list text, a spec/code kind-enum test, the consumable guard narrowed to the expiry because Apple gives consumables an original id; all fixed).
Verified: typecheck clean; `npm test` 781; `npm run test:e2e` 37 files / 1032; second `db:generate` no changes; `contracts/` unchanged. **P2-P3 built 2026-11-05 (API 0.22.1, descriptions only; no migration):** `STORE_VERIFIER=stores` with an
Apple adapter (`@apple/app-store-server-library` 3.1.0, production then sandbox on 4040010, JWS checked against the committed Apple
Root CA G3, SHA-256 63343abf…3e9179 cross-checked with support.apple.com/105116; library HTTP through `fetch` with the caller's signal)
and a Google adapter (plain `fetch`, jose service-account token, single-flight cache, productsv2 / subscriptionsv2 by catalog kind
with one retry on the other endpoint). `invalid` only when the store says so; every possibly-ours failure is 503. Keys by file or
inline value, checked at start, never logged; ignore files cover `*.p8` and Google key names. Google acknowledge after commit with a
bounded, de-duplicated background retry (Unity confirmed its finish also acknowledges subscriptions). Owner guide
`docs/setup/store-credentials.md`. Reviews: senior-lead, backend-expert, devops-expert (plan), code-reviewer ("ship after fixes",
all fixed: Apple bundle-id typo no longer 422, contract text, repo-path check, retry de-duplication). Verified: typecheck clean;
`npm test` 39 files / 911; `npm run test:e2e` 38 files / 1045; `nest build` ok; the named CJS import proven on built output;
`contracts/` unchanged. **Not proven:** any real Apple or Google call (needs the owner's keys, a device build and a backend the
device reaches). ASSUMPTIONs to confirm on the first sandbox calls: Google token-level error reasons; `refundableQuantity` absent on
a refunded purchase. Open user decisions: final product ids (permanent in both stores), Play Cloud project, where the first sandbox
purchase runs. Next waves: P4 notifications, refunds (R5), grace, acknowledge sweeper → ads and Pass hint grants → ~~P5 Status Point
boosts~~ (dropped 2026-12-01) → final store ids.
**P-K K0-K2 built 2026-11-06 (no API change, no migration):** `npm run stores:check` (`scripts/stores-check.mjs` over
`src/purchases/stores-check.ts`): read-only live check of the configured stores with the server's own config rules
(`parseStoresEnv`). Google: token exchange, list one-time products and subscriptions (proves Play access and the package, reports
missing / mistyped / inactive catalog ids as WARN), probe a made-up token on productsv2 and subscriptionsv2; Apple: Get Transaction
Info for a made-up numeric id on production and sandbox through the adapter's own client. Prints statuses and reasons only
(long token-like runs redacted); refuses root, `APP_ENV=test`, a missing or odd `APP_ENV`; warns when `STORE_VERIFIER` in the
environment is not `stores`. K0: Google reason strings corrected against the API reference (still fail-safe). K2: a key file may
sit in the repo's own `secrets/` folder (exact name, not a symlink or junction, never in production). Reviews: devops-expert (plan,
"approve with changes"), code-reviewer ("ship after fixes", all fixed). Verified: typecheck clean; `npm test` 45 files / 1098;
`npm run test:e2e` 43 files / 1190 on a fresh database; `nest build` ok; `contracts/` unchanged. Not run yet: the live check
(owner sign-off). K3 (live catalog rows on dev) and K4 (dev-server rollout) are operator steps.
**Apple production 401 fallback (2026-11-06):** the live check showed Apple production answering 401 to a JWT that sandbox
accepts (app never released; Apple staff, developer.apple.com/forums/thread/806452: production APIs stay locked until a production
release). The verifier now asks sandbox after a production 401/403 (warn), a refused production plus sandbox not-found is transient
with an ERROR line (`production_unverifiable`), never invalid; `stores:check` reports it as WARN when sandbox proves the key. Live:
Google token + order reads ok (made-up token 400 `invalid`, recorded as an ASSUMPTION), product lists 204 until the AAB and products
exist; Apple sandbox 4040010 (key, Key ID `9XXJXK6ZC3`, Issuer ID and bundle id proven). Code review "ship after fixes" (all fixed).
Verified: typecheck clean; `npm test` 45 files / 1116; `npm run test:e2e` 43 files / 1190 on a fresh database; `nest build` ok.

**Client and owner questions (asked 2026-11-04; mirror into Unity `docs/implementation/CLIENT_CONTENT_IMPORT.md`):**

- **IAP-1 product catalog — settled on the Unity side** (CF-33, BLK-13, `Contracts/products.v1.json`): 5 hints
  $0.99, 15 hints $2.49, Pass monthly $2.99, yearly $24.99; no Miles sold (superseded: U11 / API 0.22.0, migration 0021, sells Miles packs; see below). Still open: final store ids (Unity Q4),
  free trial (BLK-17: answered 2026-12-01, 7 days, stores only, set in the store configuration; the website has none), Family Sharing (Unity default D7 = off). (Corrected 2026-11-04; the first version of this list
  wrongly treated the whole catalog as missing.)
- **IAP-2 "used" boost.** (Closed 2026-12-01: boosts are out, OI-24; IAP-3 likewise.) Refunds reverse only an unused boost (ruling 2026-10-27). Is a boost "used" when
  bought, when the player applies it, or when its SP certify a new rank?
- **IAP-3 bought SP.** Do purchased Status Points count toward rank promotion exactly like earned SP
  (`points-progression.md` Q5)? Can a boost skip a rank?
- **IAP-4 First Class multiplier.** (Settled 2026-12-01: order is Pleasure Cruise cap, then +50%, then the streak bonus; see "Final scope" item 5.) Built (local) 2026-12-08, T30, API 0.48.0, migration 0043, plan [perfect-trip-bonus](plans/perfect-trip-bonus.md); user answer 2026-12-08 (Q4) confirms the order, so streak Miles get no +50%. User ruling 2026-11-04 (R2): the +50% stays on. Still for Josh (Unity CQ1): does +50% stack with the Perfect Streak Miles bonus (Q2), and does it apply
  before or after the Pleasure Cruise 10 SP/Miles cap (Q4)?
- **IAP-5 First Class hints — settled on the Unity side:** +1 hint per day, banked, no expiry (BLK-14 / CF-30); a
  bonus hint every 2 Trips with the Pass, every 4 for everyone (BLK-24, closed). The deck's "3 free daily hints" is
  superseded. Built with the ads / Pass-grant wave (commerce brief U7). Built (local) 2026-12-09, T31.
- **IAP-6 lapse and refund.** On a First Class refund or lapse, are Miles already earned under +50% kept? (Design
  assumption: kept; only future Rounds lose the multiplier.)
- **Owner (user) inputs:** App Store Connect API key (.p8, Key ID, Issuer ID), Team ID, the app's Apple ID;
  Play service account with Android Publisher access and an RTDN Pub/Sub topic; a public HTTPS URL for store
  notifications (the dev tunnel is enough for sandbox only).
- **LevelPlay (T32):** a LevelPlay app per environment with its private key, the callback URL template set in the dashboard, the key file on the host (mode 600, outside the repo), the nginx path-only log for `/v1/ads/levelplay/reward`, then `LEVELPLAY_REWARDS=on` on dev after sign-off and a recorded Test-button call; prod separately.

### Store lifecycle (T33-T35), built locally, not deployed

Plan [docs/plans/store-lifecycle.md](plans/store-lifecycle.md); its "Gate amendments" section overrides the body. Branch `claude/store-refunds-t33-t35-297785`
(worktree), from `main` a1f0f06 (API 0.46.0, migration 0041). Provisional numbers: API 0.50.0, migration `0044_store_lifecycle` (renumbered at the rebase onto main 4f3c1a8)
(drizzle-kit numbering; regenerated on rebase, never hand-renumbered), route count +2. Local only: not pushed, not deployed, no cloud calls made.

Built: `POST /v1/store/notifications/apple` (App Store Server Notifications v2; JWS verified by the library; hourly catch-up of failed
notifications) and `POST /v1/store/notifications/google` (Pub/Sub push, OIDC checked before the body; Play re-read before any change; hourly
voided-purchases backstop). One lifecycle core (`src/store/lifecycle/`) applies every event inside one `PlayerBalance.update`. Tables:
`store_refunds` (append-only), `store_notifications` (id de-duplication, pruned after 90 days), `store_ack_queue` (Google acknowledge,
durable; replaces the in-memory retry chain), `store_sweep_state` (hourly leases by DB time). Ledger kind `store_refund` (Miles and hint
ledgers); audit action `store_refund`. Worker `store-lifecycle-worker.ts`: acknowledge sweep every 60 s; hourly Apple catch-up, Google
voided sweep, notification retention. Kill switch `STORE_NOTIFICATIONS=off`: both routes 503 and the hourly jobs are skipped; the acknowledge
sweep stays on.

| Check | Command | Result |
|---|---|---|
| OpenAPI and API docs (this docs pass) | `npx vitest run --config vitest.e2e.config.ts test/openapi.e2e.test.ts test/api-docs.e2e.test.ts` (PowerShell) | 2 files, 77/77 passed |
| Typecheck | `npm run typecheck` | Clean, after the rebase onto main 4f3c1a8 (2026-12-09) |
| Unit tests | `npm test` | 75 files, 1738 passed, 11 skipped |
| E2E | `npm run test:e2e` | Own DB `airplane_games_s8_test`: 98 of 99 files pass, 2013 tests passed, 7 skipped. The one failing file, `field-awards-import.e2e.test.ts`, cannot find the client's `Field Awards #1.xlsx` from inside a worktree (path depth), not a code failure. One earlier full run had a single flaky failure in the Apple catch-up test (passes alone and in the rerun; cause not found) and one in the ack-queue two-worker test (a foreign due row in the shared DB; the test now parks foreign rows) |
| Build | `npm run build` | Clean |
| Migration | `npm run db:generate` | `0044_store_lifecycle` (hand edits: backfill, append-only triggers); a second run says No schema changes |
| Contracts | `npm run contracts:write` | No diff in `contracts/` |

**Not proven here:** the real Apple JWS chain against Apple's live roots and sandbox; real Pub/Sub delivery to the push endpoint; a real
refund or voided purchase from Play; hosted dev. Only the signed fixtures and the fake clients run in tests.

**Adopted from the GetSetBook comparison** (2026-12-08, read-only review of a reference store receiver): ordering columns (`period_expires_at`,
`state_as_of`; stale check on the period expiry, tie-break on event time); Play re-read errors split (400/404/410 gone = ignored and 200;
401/403/429/5xx/timeout = 503, no id recorded); a bad Pub/Sub body after OIDC passes is 200 and logged, never 4xx; a cheap `messageId`
pre-check before the Play call; token shape check and URL encoding; max-expiry line item; `outcome` and `event_at` on `store_notifications`;
an unknown young reference for any state event is 503 (retry), id not recorded; voids acted on only for `refundType` 1 or when Play confirms
(`refundableQuantity` 0 or `CANCELLED`); signed-fixture Apple test with the real verifier and a generated test chain.

**Not adopted:** byte-pinned root certificates and a hand-rolled chain check (the library's check is equivalent); offline-only verification
(online checks stay, failures are 503 so Apple retries); pure derive-from-records for REFUND, REVOKE and REFUND_REVERSED (the type stays
authoritative, consumable refunds need it); a parking table for unmatched events (the 1 h 503-retry rule replaces it); JSONB payload snapshots
(PII); re-keying chains from `linkedPurchaseToken`; mapping unknown Play states to `on_hold`.

**Open rulings and questions (for the user / Josh):**
1. Hint pack clawback `min(granted_hints, held)`: inferred from the purchases plan line 739, not ruled. Confirm.
2. `REFUND_REVERSED` on a consumable: not re-credited (conservative). A re-credit needs a ruling.
3. Pub/Sub project: default `airplane-games-9fe1e`, the user's call.
4. Whether production takes Apple sandbox notifications (the sandbox URL points at `dev.api` unless the user chooses prod).
5. Whether a Play license-tester (`testPurchase`) token may hold a Pass in production. Open.
6. `CONSUMPTION_REQUEST` (Apple asks for consumption data) and Google's chargeback review (`pendingRefundReviewNotification`) are ignored. Product decision.
7. The kill switch: built as `STORE_NOTIFICATIONS` (`on` default, `off`); confirm this is the setting wanted.

**Cloud steps for the user (not done here; dev first, then prod; verify each against current store docs on the day):**
- Apple: App Store Connect, App, App Information, App Store Server Notifications, version 2. Production URL
  `https://api.playairplanegames.com/api/v1/store/notifications/apple`; Sandbox URL `https://dev.api.playairplanegames.com/api/v1/store/notifications/apple`
  (or prod, per open ruling 4). Then Request a Test Notification.
- Google, Pub/Sub: enable the Pub/Sub API in the chosen project; create a topic; grant
  `google-play-developer-notifications@system.gserviceaccount.com` the Pub/Sub Publisher role on it; create a role-less push service account;
  grant the Pub/Sub service agent Service Account Token Creator on that account; create a push subscription to
  `https://dev.api.playairplanegames.com/api/v1/store/notifications/google` with OIDC authentication (that account; the audience string you
  choose), ack deadline 30-60 s, an exponential retry policy, and a dead-letter topic.
- Google, Play Console: Monetization setup, Real-time developer notifications: the topic (confirm the current menu name on the day); send a
  test notification. Give the service account the server uses for the Play API the "View financial data" and "Manage orders" permissions
  (voided purchases, refunds).
- Host: set `GOOGLE_PUBSUB_AUDIENCE` and `GOOGLE_PUBSUB_PUSH_SERVICE_ACCOUNT` (the push account's email; both or neither, with the Play
  settings), `TRUST_PROXY=1`, restart. Not secrets.

**Rollback:** `STORE_NOTIFICATIONS=off` (both routes 503, hourly jobs stop); clear the Apple URLs in App Store Connect; pause the Pub/Sub
subscription (Pub/Sub keeps messages 7 days; de-duplication makes a replay safe). The migration is additive, but after the in-memory retry
chain is removed, rolling back to the old code strands `store_ack_queue` rows, and Google refunds an unacknowledged purchase after 3 days.
Drain or inspect the queue before any rollback.

### Phase 5 — Content

| # | Job | State | Notes |
|---|---|---|---|
| 5.0 | Admin content store foundation [AD-CNT-08, SH-10] | Done (local, uncommitted) | Staff-only API (was `STAFF_EMAILS` + verified email; now role-based, ADR-0002): import xlsx → `content_items`, list, export, `GET /v1/admin/me`. Military mapping from the client's sheet (31 rows → `mil-a1`…`mil-a31`, approved, source `client_sheet`). Idempotent by file sha256, all-or-nothing, unzip-bomb guard. Import semantics ruled 2026-10-28 (Q1-Q9 below): client sheets are authoritative with stable ids (matched by `file`), retire missing rows, field diffs and a `planHash` confirm before any overwrite/retire (409 `plan_changed`); admin exports keep versioned edits. `BlobStore` (Bunny S3 with SigV4 / memory / none), migrations 0004 (`content_imports`, `content_items`, `admin_audit`) and 0005 (`retired` status and count). Real Bunny never contacted |
| 5.1 | UGS progress mirror [SH-09] | Done; proven on `development` 2026-11-02 (18/18), not on `production` or from a game sign-in | Decision 2026-10-28 (see Design rules). `PUT /v1/me/ugs-link` (server-side link proof via UGS Player Auth admin, strict body, 400/403/404/409/503 mapping), migration 0006 (`ugs_links`, `ugs_mirror_outbox`, `ugs_mirror_deletions`), `enqueueMirror` called inside every progress-changing transaction (Round result, hint spend, hint pack, Active Rank, player create) with a test per write path, in-process worker (SKIP LOCKED lease, token bucket `UGS_MIRROR_MAX_PER_MIN`, 429 pause, per-row backoff), account-deletion cleanup via `ugs_mirror_deletions`. UGS reached only through an injected fetcher; tests stub it. **Proven on `development` 2026-11-02 (`ugs:check --live`, 18/18, see the verification log):** token claims, `externalId` = Firebase uid, link, copy after the link and after a banked Round. Service account roles: Cloud Save Editor + Authentication Viewer; Player Auth admin API enabled. **Open:** a sign-in from the game itself, and the same setup on `production`. Follow-up (with releases): content via CCD/Remote Config with a Bunny backup |
| 5.C | Trips / Field Awards / Clipper Cards / Logbook / content manifest contracts (C5, C12; contract rounds 1 and 2) | **Designed, not built** (2026-10-29, uncommitted) | Design: [design/trips-awards-logbook.md](design/trips-awards-logbook.md) (lifecycle, server vs client facts, all 28 Field Awards on the Unity code ids, data model 0009–0011, PlayerBalance steps, manifest/ETag, admin publish path, UGS copy proposal, open questions U1–U14 / J1–J11 / A1–A12, slices T1–T6). Contract: `x-planned` operations in `openapi.yaml` (`POST /v1/trips`, `POST /v1/trips/{tripId}/complete`, `.../abandon`, `GET /v1/me/logbook`, `GET /v1/content/manifest`, `GET /v1/content/documents/{name}/{version}`), planned changes to the Round issue/result routes (`x-planned-change`), planned error codes (`x-planned-enum`). The parity test skips planned operations for "route exists" and asserts each answers 404 `not_found` today. Built change: the result route documents `Idempotency-Key` as accepted and ignored (contract round 2). No `src/` change, no migration. Next: user answers U1–U14, then T1 |
| 5.D | Slice T1 of 5.C: pure Trip / Field Award / Clipper Card rules (`docs/design/trips-awards-logbook.md` section 13) [MG-ACH-02, MG-PRG-09] | **Done (local, uncommitted)** 2026-10-29 | Pure TypeScript in `src/rules/`, no route, no migration, no `bankRound` change (per-segment Perfect Streak = `nextTripStreak` from `OPENING_TRIP_STREAK`; T2 passes the segment streak as `state.perfectStreak`). `trips.ts` (day log + 7-day hint, Trip hint +1 per 4, `applyCompletedTrip`/`withTrip` counters, Go Around, Red-Eye window, local date from instant + offset), `clipper-cards.ts` (commercial family key, Military key = NFC/collapse/trim/lower-case answer text, `recordSighting`), `aircraft-tags.ts` (Unity table seeded provisional, keyed by Card key), `field-award-catalog.ts` (28 awards on the Unity code ids, sheet text verbatim, `provisional` on the eight tag awards), `field-awards.ts` (metrics, `evaluateFieldAwards`, `nearlyThere`). Tests `test/trips.test.ts`, `test/field-awards.test.ts` (101) with Unity-aligned names and `ASSUMPTION` tests A1-A3, A10, A12-A20 and J1/J3/J10. Independent review done 2026-10-29 and fixed (see the verification log). New assumptions A13-A20 and client question J12 are in the design doc. Next: T2 (segments and Rounds, migration 0009) |
| 5.E | Slice T2 of 5.C: Flight Segments (Unity Trips) and Rounds inside them (`docs/design/trips-awards-logbook.md`, "T2 as built") [SH-03, MG-PRG-07/09] | **Done (local, uncommitted)** 2026-10-29, awaiting independent review | **BREAKING contract change Unity must adopt (API 0.4.0):** `POST /v1/rounds` takes `{ tripId }` instead of `{ module }`; `POST /v1/rounds/:id/result` requires `aircraftKey`, `answerMs`, `attempts`; `IssuedRound` gains `tripId`, `flightNumber`; the result response gains `hintGrants` and `trip`. Old bodies are 400 `invalid_request`. New: `POST /v1/trips` (required `Idempotency-Key`, 201 / 200 replay, 422 `local_date_mismatch`, 409 `trip_full`) and `POST /v1/trips/:id/abandon`. Migration `0009_trips_and_segments` (generated; `trips`, `player_counters`, `rounds` + 8 columns, `content_items.card_key`, `hint_ledger_kind_check` + `trip_grant`, `day_streak_grant`; 0000-0008 untouched; a second `db:generate` reports no changes). `src/trips/` (service, controller, `trip-store.ts` shared with `RoundsService`), `src/rules/flight-facts.ts` (pure module rules for the Flight facts: commercial key gate against `SEED_COMMERCIAL_CARD_KEYS`, attempts >= errorCount, answerMs <= server elapsed + 2 s), `localDateMatches` in `rules/trips.ts`. D-3: the stored streak is the open segment's, reset at open / abandon / expiry (version bumped only when it was not 0). Day streak in `player_counters`, +1 hint `day_streak_grant` (ref = local date) on every 7th consecutive local day, replay-stable via `rounds.day_streak_grant`. Expiry 30 minutes after the last activity, lazy. Military `aircraftKey` = content item id; its Card key is frozen on the item (`content_items.card_key`, set by the importer on create or at first use). **Interim:** a full open segment blocks `POST /v1/trips` with 409 `trip_full` until T3's `complete` exists. Balance guard extended (`TRIP_WRITERS`). Tests: `test/trips.e2e.test.ts` (53), `test/trip-segments.test.ts` (16 unit), contract and schema-parity updates; existing `api`, `ugs`, `ugs-pacing`, `openapi` e2e adapted (see the verification log). Next: independent review, then T3 (complete) |
| 5.F | Slice T3 of 5.C: complete a Flight Segment (`docs/design/trips-awards-logbook.md`, "T3 as built") [SH-03, MG-PRG-07, MG-PRF-06, MG-ACH-02] | **Done (local, uncommitted)** 2026-10-29, awaiting independent review | **Contract change (API 0.5.0): a new route and one behaviour change.** `POST /v1/trips/:id/complete` (no body) returns `{ trip, fieldAwards, clipperCards, hintGrants, replayed, progress }`; new error code `trip_incomplete` (409, fewer than 10 banked). **Behaviour change Unity must know:** `POST /v1/trips` no longer returns 409 `trip_full` (0.4.0 did); a full open segment is completed first (same transaction), then the new one opens (the app reads that segment's lists by calling `complete`, a replay). Migration `0010_trip_completion` (generated; `player_clipper_cards`, `player_field_awards`; 0000-0009 untouched; second `db:generate`: no changes). `src/trips/trip-completion.ts`, `catalog-in-force.ts` (code constant until T4), `counters-store.ts`; `TripsService.completeTrip`. One transaction via `PlayerBalance.update`: outcome, counters (Go Around, Red-Eye), Cards, all 28 awards, `trip_grant` (+1 per 4th completed segment, ref = tripId), Perfect Streak to 0, `republish` + `mirrorNow`; version bumps only when a hint posts or the streak was not 0 (U2). Replay reads the lists back from the tables (identical, pays nothing). Balance guard: new `AWARD_WRITERS` rule, `trip-completion.ts` in `TRIP_WRITERS`. Tests: 19 new in `test/trips.e2e.test.ts` (incomplete, replay, nothing paid twice, concurrent, race with open, Go Around sequence, 4th-segment grant, Red-Eye, Cards, Military, errors, re-derivation, cascade, CHECKs), 1 in `ugs-pacing.e2e` (`mirrorNow` pulls the write forward), 1 in `openapi.e2e`, guard and parity tests. Open choices C1-C4 and assumptions A21-A24 are in the design doc. Next: independent review, then B3 |
| 5.G | Slice B3: Trip dealer `src/rules/dealer.ts` (brief `../docs/briefs/cross-repo-catalog-dealer.md`, Refresh 2026-10-29) [MG-MOD-R1/R2] | **Done (local, uncommitted)** 2026-10-29, awaiting independent review | Pure port of both Unity dealers with the same RNG (FNV-1a 32 + xorshift32, Fisher-Yates from the end, `Next(n)=u32%n`, Unity's RNG consumption order). `dealTrip(moduleId, pool, rank, seed)`, `tripCoverage(moduleId, pool)` (per rank, capped at 10), `dealAnswerKey` (port of `MilitaryContent.NormalizeAnswer`, exact on U+0000-U+01C4 only; not the Card key), `dealAnswerKeyIsPortable` (content guard for that range), `dealablePool` (drops blank photos; `dealTrip` deals the pool as given, like Unity; `tripCoverage` counts only `dealablePool`), `wrong.length === 3` enforced, `DEAL_POLICY` (`identifier` lower-ranks, `aircraft-identifier-military` nearest-ranks), `dealTripWithPolicy` for B4's fixture. A Module without a policy throws `DealNotSupportedError` (ASSUMPTION). No route, no contract file, no migration. Tests `test/dealer.test.ts` |
| 5.H | Slice B4: publish `contracts/dealer.v1.json` (brief `../docs/briefs/cross-repo-catalog-dealer.md`, Refresh 2026-10-29) [MG-MOD-R1/R2] | **Done (local, uncommitted)** 2026-10-29, awaiting independent review | Golden Trip decks for the consumers: format `dealer.v1`, rng, Trip constants, `modulePolicy` (from `DEAL_POLICY`), 6 pools, 89 cases, coverage of `military-v1` under both policies. 293,247 bytes. Source `src/rules/dealer-fixture.ts` (under `src/` so `nest build` compiles it for `scripts/write-contracts.mjs`; `test/dealer-cases.ts` re-exports it). No route, no migration. XU2 is the authority for Unity; the C# cross-check below is extra evidence |
| 5.I | Slice B5: staff Trip-coverage route over the content store (brief `../docs/briefs/cross-repo-catalog-dealer.md`, B5 and Refresh 2026-10-29) | **Done (local, uncommitted)** 2026-11-02, awaiting independent review | **API 0.8.0, staff-only, no change for the game.** `POST /v1/admin/content/:module/trip-coverage`, strict body `{ itemIds?: string[] }` (absent body = `{}`; at most 2000 ids, each 1-64 chars), 200 `{ module, policy, flightsPerTrip, ranks: [{ rank, dealable }] }` in RANKS order, computed by B3's `tripCoverage` over APPROVED `content_items` in natural id order (`ContentService.tripCoverage`; pure row mapping in `src/content/deal-items.ts`, photo = `data.sourceFile`, trimmed NFC; blank = not dealable via `dealablePool`). Unmapped module: 404 `not_found`. New error code `unknown_item_ids` (422; an id not stored for the module in any status; a known non-approved id is just not counted). Same class-level staff guard. No migration, no `dealer.ts` change, sample-trip route not built. **Choices not settled by the brief (for review):** (1) a repeated id counts once (not 400); the 2000 limit applies to the raw array. (2) A module with a mapping but no `DEAL_POLICY` is 404 `not_found`, matching `DealNotSupportedError`'s "the server does not deal it"; unreachable today (only Military has a mapping and it has a policy). (3) Ids are capped at 64 chars because the global JSON limit is 16 KB, which 2000 ids would exceed: `app.setup.ts` parametrises the xlsx pre-auth reader (`staffBodyReader`) and mounts a 160 KB `express.json` on this path the same way, so the body is read only after the token is verified as staff; no or malformed Bearer falls through to the global 16 KB parser (413 above it), junk token 401, non-staff 403. (4) The 422 message names up to 10 unknown ids; no structured field. (5) Order of checks: auth, size (413), body validation (400, then 415 for a non-empty non-JSON body, since its itemIds would otherwise be ignored), then the module 404 (documented in openapi). (6) `rowToDealItem` drops a malformed approved row (bad rank, wrong not 3 non-empty strings, non-string answer or sourceFile) and the service logs a warning with the count; no response field. `test/api.test.ts` route count 18 to 19; `test/deal-items.test.ts` (unit, in `vitest.config.ts`) |
| 5.J | Slice T4 of 5.C: content documents and the pull manifest (`docs/design/trips-awards-logbook.md`, "T4 as built") [SH-04, MG-MOD-R3] | **Done (local, uncommitted)** 2026-11-02, awaiting independent review | **API 0.9.0: two routes built, nothing else changes for the game.** `GET /v1/content/manifest` (Unity `ManifestWire`/`ModuleWire` + `documents[]`; `enabled` always true, `contentVersion`/`assetBundleUrl` null; `version` = `m-` + 16 hex of a hash over the sorted (name, version, sha256) list and the module entries, so identical on every instance and restart; strong ETag, 304 on `If-None-Match`, `Cache-Control: no-cache`; `generatedAtUtc` = newest document `created_at`, not the request time) and `GET /v1/content/documents/{name}/{version}` (ETag = sha256, `private, max-age=31536000, immutable`, 304; unknown name/version/malformed version 404). Signed-in only (U11), under the version gate and the rate limiter. Migration `0011_content_documents` (generated; the immutability trigger is hand-appended to the file). **Bytes:** canonical JSON rebuilt from jsonb (`src/content/documents/canonical.ts`: UTF-8, keys sorted at every depth, no whitespace, integers only), digest and length stored at insert and re-checked at every read (mismatch = 500, never served). **Seed (decision, replaces "one migration-time import"):** `seedContentDocuments`, idempotent, one transaction under an advisory lock, runs at every start and after each successful content import; a name with any row is never touched, inserts are ON CONFLICT DO NOTHING; `field-awards` v1 and `aircraft-tags` v1 come from the code constants whenever missing (golden digest test); `clipper-cards` v1 is sealed only when Military items exist, so a fresh database gets it at the first import and an existing one at the first start. `catalogInForce(tx)` reads the highest valid `field-awards` / `aircraft-tags`; recorded `catalog_version` = the field-awards version applied; a bad newest row is skipped with an error log. Document-body validators (strict zod + 28 ids once, metric = id's own metric, integer targets) guard it. Tests: `test/content-documents.test.ts` (31, unit), `test/content-documents.e2e.test.ts` (33, e2e), one in `openapi.e2e`, parity lists, route count 19 to 21. **Review fixes 2026-11-02:** seeds are per-name savepoints and an over-limit Military item is skipped (counts in the row `note`); one "in force" selection (`documentInForce`, memoised per (name, version, sha256), walks to an older row only on failure) serves both the manifest and `catalogInForce`; no valid document yet is a retryable 503 `service_unavailable`; the manifest never fails because a seed failed. **T6 must remember:** a clipper-cards v1 sealed from a small or trial set stays incomplete until a publish; Card consumers need a fallback for a key not in the document; clients verify `sha256` against the manifest. Choices not settled by the spec are listed in the design doc (nine, none a user ruling). Next: independent review, then T5 (Logbook) |
| 5.K | Slice T5 of 5.C: the Pilot Logbook (`docs/design/trips-awards-logbook.md`, "T5 as built") [MG-PRF-04/06, MG-ACH-03/05, MG-LDB-03] | **Done (local, uncommitted)** 2026-11-02, awaiting independent review | **API 0.10.0: one route built, `x-planned` gone, nothing else changes for the game (no Progress or UGS-copy change, U1 untouched).** `GET /v1/me/logbook`: `recentTrips` (20 newest completed), `daily`, `lifetime`, `counters`, every Clipper Card, and all 28 Field Awards = catalog in force x stored earned rows. One REPEATABLE READ, READ ONLY transaction: no lock, no write, nothing bumped; `earned`/`earnedAt` come only from `player_field_awards` (a raised target reads earned with `current < target`; a lowered one reads unearned until the next completion, ASSUMPTION test). **Freshness (user ruling 2026-10-29 (1)):** migration `0012_logbook_version` (generated; `players.logbook_version integer NOT NULL DEFAULT 1`, CHECK >= 1) bumped by `PlayerBalance.update` through the new `Step.logbook` flag, inside the same single UPDATE (or a lone UPDATE touching neither `version` nor `updated_at` and enqueuing nothing), so a completion that pays no hint and resets no streak raises `logbook_version` and not `players.version`. Bumps: a banked Round (the daily log moves), a first-time `complete`, the lazy completion inside `POST /v1/trips`. No bump: replays and concurrent completes, abandon (any kind), open, issue, hint, refused result, shop, Active Rank, link, reads. **ETag** `"lb-"` + 32 hex of SHA-256 over `[format, player id, created_at, logbook_version, field-awards version in force, aircraft-tags version in force]`, so a publish changes it with no player write, and a deleted-and-recreated account or another player never shares a tag; no response field depends on the clock (tested). `If-None-Match` exact/weak/list/`*` gives 304; `Cache-Control: private, no-cache` (200 and 304; errors stay `no-store`). 404 `player_not_found` before `PUT /v1/me`; 503 via `catalogInForce` while unseeded (returned, not thrown, so the pooled connection survives); 426/429 from the shared guards. Size: 20 Trips, 28 awards, one record per Card held (bounded by content: 23 commercial + the Military answers, about 8 KB today, document cap 5,000). Cards come from stored rows only, so a key no `clipper-cards` document names still appears. `DatabaseService.withTransaction` takes an optional transaction config. Tests: `test/logbook.e2e.test.ts` (26: 401/404/503/426/429, the empty shape, no-write/no-lock, tag per write incl. the Progress-only writes, no-hint completion, lazy completion, concurrent completes, cross-player and recreated-account tags, catalog publishes and an invalid newest row, raised/lowered targets, unknown Card key, 20-row bound, a seeded history re-derived with the pure rules and SQL aggregates, concurrent-snapshot coherence, schema), `test/logbook.test.ts` (unit: builders, ETag inputs, the read path writes and locks nothing), one in `openapi.e2e` (real response, 304 headers, strict schema), a balance-guard case, route count 21 to 22. Choices not settled by the spec are listed in the design doc (eleven, none a user ruling). **Wave-review fixes (2026-11-02):** the "consistent snapshot" e2e is deterministic (a read before, each completion gated on a fresh read and overlapped with reads, reads until 3 Trips are seen; 10/10 runs green); the Logbook sends `Vary: Authorization`; `ifNoneMatchHits` moved to `src/common/http-cache.ts`. Next: independent review of T5 and T6 together |
| 5.L | Slice T6 of 5.C: admin edit and publish of the documents (`docs/design/trips-awards-logbook.md`, "T6 as built") | **Done (local, uncommitted)** 2026-11-02, awaiting independent review with T5 (one wave) | **API 0.11.0: five staff-only routes, no change for the game's own calls.** `GET /v1/admin/content/documents`, `GET` and `PATCH /v1/admin/content/documents/{name}/draft`, `POST .../draft/discard`, `POST .../publish` (same guards as `ContentController`: `@StaffOnly`, `@SkipClientVersion`; actor = the verified principal only). Migration `0013_content_drafts_and_publish` (generated; `content_drafts`, and `admin_audit_action_check` + `content_publish`; TS list, schema literal and S5 parity updated; second `db:generate`: no changes). **Draft = a mutable overlay** on the version in force (Field Award `title`/`criteria`/`target`/`hidden`; Card `name`; a Card's tag list), one row per name with a revision (`draftVersion`, no row = 0); published rows stay immutable. Edit, discard and publish of a name run under a per-name advisory lock; a stale `draftVersion` is 409 `version_conflict` and nothing changes. **Publish** (one transaction): the T4 validators run on the preview first (422 `content_invalid`; an unchanged draft is 409 `nothing_to_publish`), then the next version is inserted through `document-store.ts`, exactly one `content_publish` audit row is written (principal, changes, digest, note) and the draft is reset. `clipper-cards` is rebuilt from the approved Military content at publish time, so a v1 sealed from a small set catches up with one publish. Proven: an edit is invisible to players until publish; a publish changes the manifest version, `catalogInForce` and the Logbook ETag with no player write; later completions record the new `catalog_version`; earned awards never un-earn; old completions replay unchanged; concurrent edits and publishes (one winner, one row, one audit row; no lost edit); a rejected publish writes nothing; another process's memo stays correct. Tests: `test/content-publish.e2e.test.ts` (45), `test/content-publish.test.ts` (21, unit), one in `openapi.e2e` (real responses validate), route count 22 to 27. The `x-planned` loop in the parity test is still vacuous (nothing is planned); kept on purpose and labelled as such. New error codes: `version_conflict`, `nothing_to_publish`, `content_invalid`. **Follow-ups, not built:** Remote Config pointer and kill switches; re-importing a later Field Awards sheet through plan, confirm and apply; website admin screens (they must call these routes with the staff member's token and `X-Client: web`, and handle 409 by re-reading the draft); Unity must pull the new documents through the manifest and apply `catalogVersion`/targets (an earned award can read `earned: true` with `current < target`); moving the commercial `aircraftKey` gate to the `clipper-cards` document. **Wave-review fixes (2026-11-02):** removing a client-supplied tag needs `acknowledgeClientTagRemoval` (recorded in the change and the audit row); the draft keeps every editor and discarder in its `history` (no schema change) and a publish copies `editors` and `history` into the audit `detail`; a `clipper-cards` publish that removes a Card needs `acknowledgeCardRemoval` (422 `content_invalid` otherwise, recorded in the audit row); a publish takes the seed lock (a publish racing the seed wrote a duplicate of v1); `list` and `GET draft` read one snapshot; `seedContentDocuments` no longer reports a name that was not inserted. Choices not settled by the spec (twelve, none a user ruling) are in the design doc. Next: independent review of T5 and T6 together |
| 5.M | Slice A1: staff edit, retire and restore of content items [AD-CNT-01 (OI-10)] | **Done** 2026-11-03 (wave A) | `PATCH /v1/admin/content/:module/items/:id` (strict `{ version, rank?, data? }`, shared `validatePayload` with the importer, field diff, 409 `version_conflict`, natural key kept non-blank and unique via `planImport`), `POST .../retire` and `.../restore` (restore allowed by the user ruling of 2026-11-03). One transaction under the module advisory lock shared with import apply (busy 409 `import_in_progress`); refusals returned, not thrown. Audit actions `content_edit`, `content_retire`, `content_restore` (migration `0015_content_item_edit_audit`). `card_key` never changes on an edit; a legacy NULL key is frozen from the pre-edit answer. Review fixes: a client sheet replays only when no staff write followed its receipt (database-clock stamps read after the module lock, compared in SQL at microsecond precision), so re-uploading the sheet restores the client's data |
| 5.N | Slice A2: re-import a Field Awards sheet into the `field-awards` draft [AD-CNT-08, MG-ACH-02] | **Done** 2026-11-03 (wave A) | `POST /v1/admin/content/documents/field-awards/imports` (`?dryRun=true` / `?confirm=<planHash>`; same 5 MB body reader and unzip guards as content imports; upload kept in the BlobStore at `imports/field-awards/<sha256>.xlsx`). Rows match awards by catalog name (never guessed); title, criteria, target and `thresholdCell` copied verbatim; writes go through the draft path (history entry `import` + file sha256). Review fixes: the import (only) advances `thresholdCell`; a changed cell that is not one whole number is a **warning** that writes the cell, keeps the target and flags `targetNeedsRuling`; every expected refusal in the content-admin service keeps its pooled connection (`ExpectedRollback`) |
| 5.O | Slice I1: Airport Spotter importer [MG-MOD-01] | **Done** 2026-11-03 (wave A) | Mapping `src/content/modules/airport-spotter.ts`: 45 questions (Trainee 4, First Officer 15, Captain 10, Check Airman 14, Chief Pilot 2), ids `apt-a<N>`, natural key = corrected file name, payload `{ answer, wrong[3], sourceFile }`, codes upper-cased three-letter IATA. Unity's seven corrections (user ruling 2026-11-03) are a data-driven table guarded on row, correct airport and original value, each reported as a warning. Matches Unity's `airport_questions.json` on all 45 rows. No deal policy yet (trip-coverage 404), no Card key. The delivered sheet is 13 MB (embedded photos) and exceeds the 5 MB upload cap: re-save without photos, or raise the cap (open) |
| 5.P | Slice I2: Runway Identifier importer [MG-MOD-04] | **Done (local) 2026-12-15, not deployed: importer API 0.62.0 (3cc2438), staff airport list with pinned OurAirports names API 0.63.0 (contract a074866 as 0.61.0)** | User rulings 2026-12-15: key = airport code; exact duplicate rows collapse with a warning, differing duplicates are all row errors; photo-less rows are skipped with a warning; "Check Pilot" maps to Check Airman with a warning; airport names may come from the pinned OurAirports file. Measured on the 11-04 sheet (the ruled source): 421 rows, 120 import, 0 duplicate codes, 200 "Check Pilot"; the ruling's counts (499 rows, 33 differing duplicates, about 22 importable) were the 10-28 sheet it replaced. ASSUMPTION: a file name of only X is a placeholder. No Runway deal policy (Q-U11 open), no migration. Plan: `docs/plans/runway-importer-airport-names.md` (T56) |
| 5.Q | Releases, photos, server dealing and answer checks for all eight modules | **Designed, not built** (2026-11-03) | [design/releases-and-dealing.md](design/releases-and-dealing.md): Bunny-backed snapshots and photos (built against the memory fake until sign-off), dealing from Postgres rows, one Flight per Round with its answer, per-module plan and transfer order, slices R0–R4, P1–P2, M-*. Waves B1–B5. Image storage and delivery decided in [adr/ADR-0001](adr/ADR-0001-image-storage-and-delivery.md). Open: Q-U9, Q-U10, Q-U11 |
| 5.R | Media pipeline and CDN delivery (Backend ADR-0001) [SH-08, AD-POD-01/07, WB-SUB-02] | **Planned, approved** (2026-11-03); **API 0.18.0** 2026-11-04: guest read `GET /v1/public/media`; **API 0.19.0** 2026-11-04: rights statement v1 on upload, owner-only file uploads and `PUT .../rights`, publish needs a v1 statement, staff-only description, migration 0019 (incl. `media_imports`) (plan `docs/plans/media-rights-and-public.md` Waves P and R; **T10 live Bunny done** 2026-11-04; **Wave I built** 2026-11-04: `npm run media:import` imports website D1 proposals (dry run by default; `--yes` only with `BLOB_STORE=bunny`; not yet run against a real store); **API 0.17.0** 2026-11-04 (from the website's media plan review): `creditRequired` changes are admin-only on licence edit (bug fix; the contract always said so) and `GET /v1/admin/media?pending=true` lists published items with a draft ahead; **Phase 0 done** (R-a, R-b, R-c) and **T0-T7 and R-d done** 2026-11-03, reviewed and pushed (API 0.16.0: every media route built, incl. signed 24 h links and `GET /v1/media`); **T8 docs done** 2026-11-03 (README env table, ARCHITECTURE "File storage", design doc §2 cross-references); next T10 live Bunny setup (needs user sign-off), then Wave B T9 (`ImageRef` on dealt Trips and Rounds) and releases freezing media versions | **R-a:** migration `0016_account_roles` (`account_roles`, PK (principal, role) = the guard's lookup index; five `role_*` audit actions; `ACCOUNT_ROLES`/`ROLE_STATES` + S5 parity), `src/auth/roles.ts` (`@Roles`, `RolesGuard`, `RolesService`, `@CallerRoles`), every `@StaffOnly` route now `@Roles("admin")` (incl. the pre-auth upload readers, `roleBodyReader`), `STAFF_EMAILS` and `src/auth/staff.ts` removed, `GET /v1/admin/me` adds `roles` (still admin-only). Tests seed roles with `test/roles-helpers.ts`; new `test/roles.test.ts` (unit) and `test/roles.e2e.test.ts`. [plans/media-pipeline.md](plans/media-pipeline.md): Phase 0 roles (R-a `account_roles` + guard, migration 0016; R-b registration and decisions; R-c `roles:grant`), then T0 contract (`x-planned`), T1 sniffer + CDN signer, T2 migration 0017, T3 upload, T4 versions/licence/publish, T5 staff read with preview links, T6 item link, T7 website batch read, T8 docs, T10 live Bunny setup (sign-off). Checkpoints A–C, each reviewed, committed and pushed |
| 5.S | Website content endpoints (leave D1): W1 editorial desks + Plane of the Day public read, W3 Military preparation + releases, W4 audit read [SH-14, SH-10, MG-POD-02/09/11, WB-HOM-02/03/04, AD-POD-02, AD-SUB-05, MG-MOD-08] | **W1 built** 2026-11-05 (API 0.23.0, migration 0022); **W3 commit 1 (preparation) built** 2026-11-05 (API 0.24.0, migration 0023); **W3 commit 2 (releases) built** 2026-11-05 (API 0.25.0, migration 0024); **W4 (audit read) built** 2026-11-05 (API 0.26.0, no migration). All waves done | [plans/website-content.md](plans/website-content.md), reviewed by senior-lead, backend-expert, game-domain-expert. User rulings WC-1 (no per-use usage offers: published = every use), WC-2 (D1 desk records recreated, not migrated; W2 id map dropped; replaces C1 for desk records), WC-3 (client photos uploaded by a staff photographer account, `v1_authorised`, Unsplash License), WC-4 (audit desk stays). **W1:** `editorial_items` (kinds `identifier`, `plane-of-the-day`; not a Module, `MODULE_IDS` stays 8), `GET/POST/PUT /v1/admin/editorial/{kind}/items` (admin, CAS, audit `editorial_create`/`editorial_save`, no row on an unchanged save), `GET /v1/public/plane-of-the-day?timeZone=` (no token; offset zones refused, clamped to the UTC+14 date; public credit = the media version's licence credit). Desk question fields are never dealt (source-scan test). Code review "ship after fixes" (contract wording, test name, two cleanups; fixed). Verified: typecheck clean; `npm test` 41 files / 979; `npm run test:e2e` 40 files / 1103 on a fresh database; `nest build` ok; second `db:generate` no changes; `contracts/` unchanged. Not verified: real Bunny links, real Firebase tokens. **W3 commit 1:** `PUT /v1/admin/content/aircraft-identifier-military/items/:id/preparation` (strict stage + evidence + mediaId; no answers or hints stored), `prep_stage`/`prep_evidence`/`prep_version` on `content_items`, audit `content_prepare`; media guard (published, not demo-owned) from `rights_checked` on this route and on `PUT .../media`; `preparation { stage, evidence, stale }` on every item. Stale = any later import, edit, relink, retire or restore; a stale package below approved re-confirms on an unchanged save (`reconfirmed: true`); a stale approved package must step back to Previewed (code review finding, fixed). Code review "ship after fixes" (all fixed). Verified: typecheck clean; `npm test` 42 files / 1009; `npm run test:e2e` 41 files / 1128 on a fresh database; `nest build` ok; `db:generate` no changes; `contracts/` unchanged. **W3 commit 2:** `GET/POST /v1/admin/content/aircraft-identifier-military/releases`, `POST .../releases/:version/activate`, `POST .../releases/restore`; tables `content_releases`, `content_release_items`, `content_release_activations` (insert-only / append-only triggers incl. TRUNCATE, by hand in 0024; single writer `release-store.ts`). Staff choose `itemIds` (R-3); upload needs every item approved and current with a published, non-demo photo, no shared photo hash (also a UNIQUE backstop), coverage by the nearest-ranks dealer in the transaction (C13 open); card keys frozen on the release row only. Activate only if no chosen item was retired/changed and every photo is still published at its frozen version and hash; restore pops the history. Audit `release_create`/`release_activate`/`release_restore`; 409 `release_in_progress`, `nothing_to_publish`. **Recorded, not delivered**: R3 must not honour activations made before delivery is enabled (design note). Known limit: the 16 KB body caps an upload at ~600 ids (Military has 31). Code review "ship" (four minor fixes applied). Verified: typecheck clean; `npm test` 43 files / 1047; `npm run test:e2e` 42 files / 1178 on a fresh database; `nest build` ok; `db:generate` no changes; `contracts/` unchanged. **W4:** `GET /v1/admin/audit` (admin only, no query, newest 50 by id; `entity` = target, `actor` = the stored principal, never an email or name). Two projections: `media_import.rightsEvidence` and a photographer's `media_edit.note` become lengths (ASSUMPTION tests; the note projection was chosen on review, reversible); other detail passes through, and the contract says who typed each free-text field. Leak test seeds one row per audit action (fixtures mirror the writers, they don't run them) and scans keys and values; the response is validated against the openapi schema. Code review "ship after fixes" (all fixed). Verified: typecheck clean; `npm test` 43 files / 1047; `npm run test:e2e` 43 files / 1190 on a fresh database; `nest build` ok; `contracts/` unchanged |
| 5.2+ | Follow-ups (not started) | — | Website admin integration; first `bunny:check` against the real zone (needs sign-off and the zone password). Releases, photos, answer checks and the other modules' importers moved to 5.Q |

Field Awards: since C12 (2026-10-28) the backend owns the catalog and progress; built after the Trips
contract (see Decisions). The contract is designed (5.C); 3.2's Trip/7-day hint grants and 3.5 are slices T2–T3 there.

#### Deepening brief (`../docs/briefs/backend.md`)

| # | Job | State | Notes |
|---|---|---|---|
| S1 | Active Rank 404 race fix | Done (committed b1ca340) | |
| S2 | `PlayerBalance` core | Done (local, uncommitted, not independently reviewed) | `src/balance/` (`player-balance.ts`, `balance.module.ts`, `ledger-kinds.ts`). `RoundsService` (issue, complete, hint), `ShopService` and `PlayersService.setActiveRank` go through `PlayerBalance.update`; none of them import `players`, the ledgers or `enqueueMirror` for those writes any more. D-1 applied: an Active Rank change bumps `version` and enqueues (same value = no-op); `version` added to `Progress` (openapi, `progressView`). A completed Round keeps its unconditional bump, even when it pays nothing. No new ledger kind, no schema change, no migration. Still direct: `ensurePlayer`, `deletePlayer`, `UgsLinkService` (S3) |
| S3 | Player lifecycle and UGS link through `PlayerBalance` | Done (local, uncommitted, not independently reviewed) | `PlayerBalance.open` (ensurePlayer; INSERT ... ON CONFLICT DO NOTHING, only the creator writes the starter ledger row and enqueues at version 1), `erase` (deletePlayer; lock first, records the UGS deletion row, uses the request clock, idempotent) and `linkUgs` (link / re-link / stale-holder move; the network proof stays outside the transaction). D-1 for links: a FIRST link enqueues at the current version with no bump; a re-link to a DIFFERENT UGS player bumps `version` and enqueues; re-linking the SAME UGS player changes nothing (shortcut kept, no admin call); a stale-holder move bumps the caller, not the old holder. `src/ugs/outbox.ts` moved to `src/balance/mirror-outbox.ts` (`enqueueMirror`, `queueMirrorDeletion`, `cancelMirrorDeletion`, `dropMirror`), private to the module. `test/balance-guard.test.ts` (unit): no file outside `src/balance/` locks `players` FOR UPDATE, calls the helpers or inserts into the mirror queue/ledgers, and no test imports the module; multiline regex over comment-stripped source, with the checker proven on seeded violations. `ugs.e2e` keeps the hint-spend and hint-pack replay tests (replay leaves outbox generation and version unchanged); the rolled-back enqueue test moved to `player-balance.e2e`. Review fixes: the guard also covers interpolated/quoted/qualified raw SQL tables, direct writes to players/ugs_links/ledgers, `.for(` with any argument, dynamic/ext-less imports of mirror-outbox, `;` inside literals, table imports (allowlist: mirror worker) and table aliasing; the opposite stale-holder test now uses a real lock barrier. No schema change, no migration |
| S4 | Pure `bankRound`; Pleasure Cruise and First Class rules into `src/rules` | Done (local, uncommitted, not independently reviewed) | `src/rules/banking.ts` (`bankRound(state, input, now)`), `first-class.ts` (`hasFirstClassPass(firstClassUntil, now)`, strictly after now), `isPleasureCruise` in `ranks.ts`; `completeRound`, `issueRound` and `progressView` use them. No behaviour change; `completeRound` still bumps unconditionally (D-1). Perfect Streak unchanged (D-3 hooks in at `bankRound`). Unit tests in `test/rules.test.ts` |
| S5 | Schema CHECK parity test | Done (local, uncommitted, not independently reviewed) | Test, no migration (derivation was rejected: it would rewrite the CHECK text and force a drop/re-add migration). `test/schema-parity.test.ts` (unit, in `vitest.config.ts`) renders every `schema.ts` check with `PgDialect` and asserts set equality (plus no duplicates) with `MODULE_IDS`, `RANKS`, `MILES_LEDGER_KINDS`, `HINT_LEDGER_KINDS` and the new `src/db/enums.ts` lists (round status/completion, content status/source, admin audit action; typed onto the columns with `$type<>()`, and `isStatus` uses the list). An enumerated CHECK without a TS list also fails. `test/schema-parity.e2e.test.ts` does the same against `pg_get_constraintdef` on the migrated `airplane_games_test`. Helper and expectations in `test/schema-parity.ts`; the comparison is proven on seeded mismatches. A new ledger kind (S8) or module now needs the TS list, the `schema.ts` literal and a generated migration. No migration, no behaviour change |
| S6 | `MirrorQueue` split of the mirror worker | Done (local, uncommitted; independently reviewed) | `src/ugs/mirror-queue.ts`: `MirrorQueue` interface (`op`, `claim`, `process`, `release`, `fail`, `drop`, `backlog`), exported `Claimed`, and two Postgres adapters, `ProgressWriteQueue` (outbox) and `CopyDeletionQueue` (deletions); the shared lease SQL is one helper over typed table/column handles (no `sql.identifier` strings). `MirrorWorker` keeps policy only and loops over `[deletions, writes]`; the once-log key is `${op}:${key}`; `TickSummary` unchanged; constructor unchanged plus an optional queues override (`UGS_MIRROR_QUEUES`). Pause, token and pause-until sit behind three private methods (`isPaused`, `takeToken`, `pause`), the S7 hook. Test double `test/in-memory-mirror-queue.ts` + new `test/mirror-worker.test.ts` (unit, in `vitest.config.ts`). The Postgres adapters live in `src/ugs` (they only update/delete rows); `balance-guard` allowlist entry moved from `mirror-worker.ts` to `mirror-queue.ts`. No behaviour, schema or migration change; `ugs.e2e` gains one priority test (1-token budget, one due deletion + one due write: only the deletion is processed). Independent review: a pure refactor, no behaviour findings; the findings were test-double fidelity (re-add keeps due_at/claim/attempts; a generation change under our claim makes the row due now; deletion generation 0), the untested production priority order (now `defaultMirrorQueues`, unit- and e2e-tested) and a `process` doc that implied row isolation; all fixed. Deliberate deviation from the plan: `release/fail/drop` take the `Claimed` row, not `(key, …)`, so they match only our own claim. Follow-up (pre-existing, not fixed here): a fetch aborted at shutdown is counted as a transient failure (row gets an attempt and a backoff) instead of being released without an attempt |
| S7 | Shared UGS budget (D-4) and per-player write interval (C3) | Done (local, uncommitted; independently reviewed, findings fixed 2026-10-29, see the review-fix paragraph at the end of this row) | Migration `0008_ugs_budget_and_pace` (generated; `drizzle-kit generate` against the S6 schema first reported no changes, so 0008 holds only: `ugs_budget` (name PK, `tokens` double with CHECK >= 0, `refilled_at`, `paused_until`), `ugs_mirror_pace` (player_id PK -> players ON DELETE CASCADE, `ugs_player_id`, `last_mirrored_at`) and that FK; 0000-0007 untouched). **D-4:** `src/ugs/budget.ts` `UgsBudget` { reserve, refund, pause, isPaused } with `PostgresUgsBudget` (row `cloud_save_admin`; `reserve` = short transaction, SELECT FOR UPDATE, pure `refillTokens` shared with `TokenBucket`, UPDATE; `refund` and `pause` single atomic statements; pause only ever extends via GREATEST) and `InMemoryUgsBudget`; link proofs use their own row `player_auth_admin` (`UGS_PROOF_BUDGET` replaces `UGS_PROOF_BUCKET`); the 5/hour per principal stays in memory per instance (documented). The worker reserves up to 20 before claiming, claims at most that many, refunds unspent tokens in a `finally`; 429 and 401/403 call `budget.pause`, so every instance stops. The three private methods from S6 are gone. **C3:** `UGS_MIRROR_MIN_INTERVAL_SEC` (default 300, 0-3600, 0 disables; optional like `UGS_MIRROR_MAX_PER_MIN`, so not one of the five required, but setting it alone fails the all-or-none rule so a stray knob cannot silently leave the mirror off). The durable `last_mirrored_at` is in `ugs_mirror_pace`, not a column on `ugs_links` or a kept outbox row: `ugs_links` is written only by `PlayerBalance` (balance guard) and the worker must record the time, a kept row would break backlog/lag and the one-row-per-player coalescing, and the stored `ugs_player_id` makes "first write after a link / re-link / move" fall out without any reset code. `enqueueMirror` (still private to `src/balance`, guard allowlist unchanged) takes `{ minIntervalSec, dueNow }`: new row due = GREATEST(now, last + interval), existing row keeps its due_at; `ProgressWriteQueue` records the pace row before removing the outbox row and re-queues a changed-while-writing row at now + interval; deletions never use it. The Trip-end hook is `Step.mirrorNow` / `enqueueMirror({ dueNow })` (due now, pulls a waiting unclaimed row with attempts 0 forward); nothing sets it yet and no Trips are built. `mirrorDueAt()` in mirror-policy is the spec of the SQL and an e2e test pins them. Tests: shared contract `test/ugs-budget-contract.ts` run on both adapters; `test/ugs-pacing.e2e.test.ts` (two workers on one row never exceed the burst, with a separate-buckets control that writes 20; 429 and 401 on one instance pause the other; refund; interval cases; dueNow); unit tests in `ugs.test.ts` and `mirror-worker.test.ts`; the in-memory queue double models the interval. Existing `ugs.e2e.test.ts` runs with interval 0 and a fresh budget row per test. Fix found by the tests: a stale write finishing after its player was deleted must not violate the pace FK (insert is conditional on the live link, 23503 ignored) **Review fixes (2026-10-29, independent review; 0008 regenerated, still uncommitted):** (1) re-link while a row waits: the enqueue conflict takes `LEAST(existing due_at, EXCLUDED.due_at)` for an unclaimed row with attempts 0 (EXCLUDED derives from the pace row of the CURRENT link, so a same-link Round still coalesces); this subsumes the old `dueNow` branch. (2) "Changed while writing" reset (`ProgressWriteQueue.resetChanged`) is due now when `urgent` or interval 0, else GREATEST(now, last + interval) from the pace row of the CURRENT link, now when none (re-link/move during the write). An urgent enqueue on a claimed row is persisted in the new `ugs_mirror_outbox.urgent boolean NOT NULL DEFAULT false` column: `due_at` is the lease while claimed (moving it would drop the in-flight write's protection and the lease-expiry crash recovery), so a flag is the sound carrier; reset, release and fail clear it. 0008 therefore also has `ALTER TABLE ugs_mirror_outbox ADD COLUMN urgent`. (3) `PostgresUgsBudget` uses database time (`clock_timestamp()`) for refill and pause (`pause(untilMs, nowMs)` keeps only the duration; option `time: "database" | "caller"`, default database; `UgsWorkerOptions.budgetTime` lets tests with explicit clocks use the caller's); `refillTokens` clamps a stored refill time more than 5 min ahead of now. (4) The worker skips `reserve` when backlog is 0 and reserves min(backlog, 20); a refund that throws is logged and does not mask the original error. (5) Pause survival and the `UPDATE ugs_budget SET paused_until = NULL WHERE name = 'cloud_save_admin'` reset documented in README and ARCHITECTURE. Nits: `pause()` no longer calls `new Date()`; `Step.mirrorNow` documented as applying only when the step enqueues; balance guard rule "writes ugs_mirror_pace" (allowed only in src/balance and `src/ugs/mirror-queue.ts` via `PACE_WRITERS`, with seeded tests and a stale-entry check); "never delayed" wording corrected. Not done: refunding the link-proof token on a failed attempt, because nothing can fail between `reserve` and the admin call (the call is the next statement; an `unavailable` answer means the call was made) |

### Phase 6 — Hosting and launch

| # | Job | State | Notes |
|---|---|---|---|
| 6.1 | Database clock for Round timing across instances (slice A3) | **Done** 2026-11-03 (wave A) | Every player write path reads one `clock_timestamp()` instant after the player lock (`src/database/clock.ts`; `PlayerBalance.update` exposes it as `locked.now`) and uses it for every judgement and stored timestamp; controllers no longer pass `new Date()`. Test-only skew seam refused when `APP_ENV` or `NODE_ENV` is production. Review fix: the UGS mirror queues claim, lease and back off on the database clock, one reading per statement (index-friendly) |
| 6.2 | Shared rate-limit store (slice A4) | **Done** 2026-11-03 (wave A) | Postgres `@nestjs/throttler` storage (`src/platform/pg-throttler-storage.ts`, migration `0014_rate_limit_hits`: table + `rate_limit_increment`, an exact port of the 6.7.1 sliding window on the database clock; sha256 keys). `RATE_LIMIT_STORE=postgres` (default) or `memory`. Own pool (`RATE_LIMIT_POOL_MAX`, default 3) with short timeouts; per-key serialisation and a local "refused until" cache; fail-open to the in-memory store on a database failure, warning every 5 min while degraded, readiness detail `rateLimit: "degraded"` (still 200); budgeted cleanup. 429 shape unchanged |
| 6.3 | Hosted dev deploy: migrations check (2026-11-17, `dev.api.playairplanegames.com`, root on the server) | **Verified by hand** | The deploy's `==> Database migrations (drizzle-kit migrate)` step printed only the three config lines (`No config path…`, `Reading config file…`, `Using 'pg' driver…`) and looked cut off. It was not a failure: drizzle-kit 0.31.11 draws its success line with a spinner that prints nothing when stdout is not a TTY. Re-run by hand in the app dir with the deploy's own `DATABASE_URL` (`sslmode=verify-full&sslrootcert=/etc/aviation-arcade/pg-ca.crt`, from `server/lib.sh`): `pg` connect + `select 1` OK, `drizzle-kit migrate` exit 0 (twice). **Trap when testing by hand:** `PG_CA_CERT` is not in the env file (it comes from `server/lib.sh`), so it expands empty; and `pg` / `drizzle-kit` resolve only from the app dir. **Rule:** judge the migrate step by its exit code and by `select count(*) from drizzle.__drizzle_migrations`, never by the missing success line. Applied-migration count on the server: 27 = the 27 files `0000`-`0026` (all applied). Not yet recorded here: the `/v1/health/ready` result and pm2 state after that deploy. Suggested change in `server/backend-deploy.sh` (not this repo; sent as a note): print the exit code and the applied-migration count after the migrate step |

Still open: choose host + managed Postgres (needs sign-off), SSL/pool sizing, backups/PITR, monitoring,
deploy runbook.

### Phase 7 — Community

Leaderboards and the Callsign/game-identity contract (needs the shared-identity ruling; consider
verified email for ranked play).

SRS: MG-LDB-01/02/05, SH-12 (blocked by OI-16); forum storage SH-13, WB-COM-01, AD-COM-01 (Backlog, OI-04 decided in scope).

### Schema hardening wave (2026-11-24)

| # | Job | State | Notes |
|---|---|---|---|
| 6.4 | Timestamps, append-only triggers, UGS link history, first-import receipt history (migration 0027) | **Done (local)** 2026-11-24; on hosted dev (in place before the 0.33.0 deploy, 2026-11-26), not prod | Plan [plans/schema-hardening.md](plans/schema-hardening.md): plan-review gate (senior-lead, backend, game-domain, devops: all approve with changes, folded in), user approval, S1-S7, independent code review (ship after fixes; 7 fixes applied: `clearEmails` under the role lock in a transaction, C4 backfill matched on `detail.role`, C3 backfill time and actor from one event with the first publish, C2 `created_import_id` exact for version-1 rows, seed-demo on the database clock, cleanup-helper error handling, docs). Verification on a freshly created test database (all 28 migrations from zero): `tsc --noEmit` clean; `npx vitest run` 49 files, 1211/1211; `npx vitest run --config vitest.e2e.config.ts` 54 files, 1330/1330 (new: `migration-0027`, `schema-hardening-content`/`-media`/`-accounts` e2e, `no-trigger-disable` unit). drizzle-kit generate against the snapshot: no changes. Deploy: see the 0027 note below (needs sign-off). |

Deploy note for migration 0027: like 0003, deploy it with `backend-deploy.sh --stop-first`, after a `pg_dump -Fc` backup of the
target database, and only with the user's sign-off. Without it, old code keeps serving between migrate and restart and fails
inserts on the new NOT NULL columns. After a successful migrate an old build cannot run; dev rolls back with `pg_restore`. Manual
cleanup on a hosted database now needs `DISABLE TRIGGER` (also sign-off).

### Photo submission v2 wave (2026-11-25)

| # | Job | State | Notes |
|---|---|---|---|
| 6.5 | Photo submission v2: statement `v2_agreement_2026-12-01`, `X-Submission`, `media_submissions`, `title` per version (migration 0028, API 0.29.0) [WB-SUB-02/04/05/06, AD-SUB-04, NFR-07] | **Done (local)** 2026-11-25; on hosted dev (in place before the 0.33.0 deploy, 2026-11-26), not prod | Plan [plans/photo-submission-v2.md](plans/photo-submission-v2.md) (plan gate: senior-lead and backend-expert, approve with changes, folded in). Slice A: code and tests. Slice B: contract, docs, and the notice [../docs/briefs/website-photo-submission-v2-contract.md](../../docs/briefs/website-photo-submission-v2-contract.md). Requests additive; responses breaking for strict staff-media readers (`MediaVersion.title`, `MediaItem.submission`). Deploy order: website and Admin vendor 0.29.0 first, then dev, with the user's sign-off. Independent review: ship after fixes (one missing D6 replay test, stale audit fixture, doc wording), all fixed. Verification 2026-11-25, PowerShell in `H:\Work\TheAviationArcade\Backend`, Postgres up: `npm run typecheck` clean; `npm test` 50 files / 1232 tests passed; `npm run test:e2e` 56 files / 1371 passed (incl. media-submission-v2, migration-0028 on a seeded 0027 database, openapi and schema parity); `npm run build` OK; `npm run db:generate` no changes; `npm run contracts:write` no diff. Local only: no hosted database touched. |

### Photo review feedback wave (2026-11-25)

| # | Job | State | Notes |
|---|---|---|---|
| 6.6 | Photo review feedback: `POST /v1/admin/media/{mediaId}/review` (`changes_requested` / `declined` / `null`), `MediaItem.review`, `GET /v1/admin/media?review=`, error `media_declined`, audit `media_review` (migration 0029, API 0.30.0) [AD-SUB-02/03] | **Done (local)** 2026-11-25; on hosted dev (in place before the 0.33.0 deploy, 2026-11-26), not prod | Plan [plans/media-review-feedback.md](plans/media-review-feedback.md) (plan gate: senior-lead and backend-expert, approve with changes, folded in; user ruling "use defaults": owner sees the reason verbatim, only the current reason kept, no email, backend + website + Admin to dev together). Slice A: code and tests. Slice B: contract, docs and the notice [../docs/briefs/website-media-review-contract.md](../../docs/briefs/website-media-review-contract.md). Requests additive; responses breaking for strict staff-media readers (`MediaItem.review`) and strict error parsers (`media_declined`). Deploy: website and Admin vendor 0.30.0, then backend (0028 + 0029) and both clients to dev in one window, with the user's sign-off. Independent review: ship after fixes (withdrawn-item and version docs, one missing test, cursor message, audit reviewedVersion on withdraw), all fixed. Verification 2026-11-25, PowerShell in `H:\Work\TheAviationArcade\Backend`, Postgres up: `npm run typecheck` clean; `npm test` 50 files / 1232 passed; `npm run test:e2e` 58 files / 1402 passed (incl. media-review, migration-0029 on a seeded 0028 database, openapi and schema parity); `npm run build` OK; `npm run db:generate` no changes; `npm run contracts:write` no diff. Local only. |

### Code Search on the server (M-CS, 2026-11-25)

| # | Job | State | Notes |
|---|---|---|---|
| 6.7 | Code Search dealt from items (dev): `code-search` content module (one item = one board of the client's master pack), port of Unity `WordGridPuzzleValidator` + `CodeSearchLadder`, deal rule `grid-draw.v1` (`contracts/grid.v1.json`), `trip_decks` (migration 0030), `codeSearchBoards` on `POST /v1/trips` behind `DEAL_FROM_ITEMS=code-search`, `npm run demo:seed-code-search` (API 0.31.0) [MG-MOD-07, AD-CNT-07] | **Done (local)** 2026-11-25; migration 0030 on hosted dev (0.33.0 deploy, 2026-11-26), not prod; `DEAL_FROM_ITEMS=code-search` and the seed have not been run on hosted dev | Plan [plans/code-search.md](plans/code-search.md) (plan gate: senior-lead, backend-expert, game-domain-expert, approve with changes, folded in as §G). User ruling R-6 (2026-11-25, "All ten at Trip open"), an exception to R-1. Source: Unity `c18a93c` `code_search_master.json` (3,740 boards, read-only). `dealer.v1.json` unchanged (Unity parity test). Independent review: ship after fixes (a concurrent-open race in the board cache, two caches, `trip_decks` direct DELETE/TRUNCATE, memo reset in test helpers, nits), all fixed. Verification 2026-11-25, PowerShell in `H:\Work\TheAviationArcade\Backend`: `npm run typecheck` clean; `npm test` 56 files / 1358 passed (all 3,740 real boards validate through the port); `npm run test:e2e` 63 files / 1437 passed on a fresh database migrated from 0000 (incl. migration-0030, code-search content, seed, trips and flow, openapi, schema parity; an earlier run on that database had 9 failures in one file that the cut-off log does not name, while Docker Desktop was going down; the rerun after restarting it was green); `npm run db:generate` no changes; `npm run contracts:write` regenerated `grid.v1.json` only; CLI dry run on a fresh migrated local database: "would create 3740 boards" (748/742/750/750/750). Unity follow-ups: a `/v1/trips` client that decodes `codeSearchBoards`, `grid-draw.v1` parity, mocks at Active Rank (plan §G). |

### Matching on the server (M-MX, 2026-12-10)

| # | Job | State | Notes |
|---|---|---|---|
| 6.8 | ATC Match and Call Sign Match dealt from items (dev). Two content modules, `atc-match` and `call-sign-match`, import the client masters as delivered: one item is one 5-pair round. `matching.v1` decks (migration 0048) deal own-rank rounds with `grid-draw.v1` at Trip open, behind `DEAL_FROM_ITEMS`. Root `matchingBoards` on `POST /v1/trips`. Import cap is 7,000 rows. API 0.54.0. [MG-MOD-05, MG-MOD-06] | **Done (local)** 2026-12-10; on hosted dev (0.54.0, deployed and both masters imported 2026-12-10, `DEAL_FROM_ITEMS` off), not prod | Plan [plans/server-dealt-matching.md](plans/server-dealt-matching.md) §0a. Hosted dev import 12-10: `atc-match` 6,000 created, `call-sign-match` 3,750 created (see the verification log). Delivery stays off until all of these (typed-mode blocker removed: N3, Josh 2026-12-17, "No typing. Choosing from options at every rank", both games; Unity ATC uses line-draw at Check Airman and Chief Pilot, 86cdd57): J-4 for Call Sign (its Check Airman and Chief Pilot clocks; ATC clocks final 2026-12-17: 35/30/25/20/20 s Trainee to Chief Pilot, tunable by app update after playtests; J-1 answered 2026-12-17: 5 pairs at every rank); the `matches` tap-order fact (pinned in §0a, cap 300); Unity's `matchingBoards` mapper. User ruling 12-10: the masters may be imported into hosted dev after local verification. |
| 6.8.1 | `matches` tap-order fact for ATC Match and Call Sign Match. `POST /v1/rounds/{id}/result` takes `matches: [{left, right, hint?: true}]` (pair ids, time order, max 300). On a Round whose Trip holds a `matching.v1` deck it is required; the server derives `finished`, `errorCount`, `attempts` (errors + finished), `usedHint` and refuses a body that disagrees. 64 KB JSON limit on that route. API 0.55.0. [MG-MOD-05, MG-MOD-06] | **Done (local)** 2026-12-11, not deployed | Plan [plans/matches-fact.md](plans/matches-fact.md) (gate 12-10: senior-lead, backend-expert, game-domain-expert, approve with changes, folded in). Enforced by the stored deck, not the switch: an open dealt Trip stays checked if `DEAL_FROM_ITEMS` is unset. Every refusal keeps the Round open. Unlike `picks` (log only), disagreement is refused (pinned §0a). Switch-on for matching still waits on the Call Sign clocks at Check Airman and Chief Pilot (J-4) and the user's sign-off (J-1 answered and typed mode dropped by N3, Josh 2026-12-17). Unity: `matchingBoards` mapper 02285c1 and the `matches` slice d42d83e are committed against 0.57.1 (12-11), untested live while the switch is off. 0.57.1 (4894109) accepts `usedHint: false` for a spent hint with no hint element (Unity review: the hint route has no idempotency key). |
| 6.8.2 | Airport Spotter dealt from items, slice A1 (deal and open). `DEAL_FROM_ITEMS` accepts `airport-spotter`; at Trip open the server deals dealer.v2 `capped-per-airport` (P2, P3, P5, D5; Trainee 3/2/3/2) over approved items with a linked, published photo, stores a `choice.v1` deck and returns root `flights` with `trip.release: null`. Replay reads the stored deck. No migration. [MG-MOD-01] | **Done (local)** 2026-12-11, not deployed: A1 (5714f00) and A2 (openapi 0.57.0, `contracts/trip-open.airport.v1.json`) | Plan [plans/server-dealt-airport-spotter.md](plans/server-dealt-airport-spotter.md) (gate 12-10: senior-lead, backend-expert, game-domain-expert; user answers 12-10: demo-owned photos dealt only under `DEV_DEMO_WAIVER`, a photo with no credit is dealt with `credit: null`, the 45 photos are linked on hosted dev). One-statement pool read; `photoKey` = published sha256; `compareIds` order. Labels are bare IATA codes; Unity builds Trainee names from its bundled pack (Q-U10 open). The 11-18 sheet is not imported (U-6). |
| 6.8.3 | Airport Spotter answer check (a `picks`-style derivation for dealt Airport Flights) | **Backlog**; blocks Airport production switch-on (user ruling 12-10) | Also waits on Unity's Airport `flights` mapper (Unity, 12-10: Airport ignores `flights` today). |

### Plane of the Day placement and aircraft fields (T47, 2026-12-11)

| # | Job | State | Notes |
|---|---|---|---|
| T47 | Optional `manufacturer`, `model`, `variant` on a photo submission and on the PotD entry (entry values are staff overrides: null follows the submission), staff `featured` and `galleryOrder`, new staff `PATCH /v1/admin/editorial/{kind}/items/{id}` (version fenced, audited `editorial_save`), public reads carry the effective fields and `featured`, recent list ordered `gallery_order NULLS LAST` then date. [AD-POD-05/08, AD-GAL-02/03, SH-14] | **Done** 2026-12-11, on hosted dev (0.60.0 seen 2026-12-15): contract c1fba5d (planned, 0.56.0), build API 0.58.0, migration 0049 | Plan [plans/potd-aircraft-featured-order.md](plans/potd-aircraft-featured-order.md) (gate 12-11: senior-lead, backend-expert, approve with changes). User answer 12-11 (Q5): the entry follows the submission; staff override per field, null drops the override; staff cannot force a field blank while the submission has one. `contracts:write`: no diff (the fixtures don't cover openapi). Identifier S2 renumbered to migration 0050 (now 0054: 0053 is the Identifier purge command (S8 of the 12-17 import), 0050 is T51, 0051 is T58 leaderboards, 0052 is NFR-07). Consumers: Admin T48b, Website T49, Unity T50 (after the build). Build review: ship after one fix (a regression test for the nested-select fix: a submission with no airport now shows its public name, link and consented handle on public reads; before, drizzle read it as "no submission"). Also changed: `test/editorial-gallery` EXPLAIN smoke sets `enable_bitmapscan = off` (wider rows flipped the planner on a near-empty table; the archive query is untouched). |

### Marketplace staff create, rename and link edit (T51, 2026-12-14)

| # | Job | State | Notes |
|---|---|---|---|
| T51 | Staff `POST /v1/admin/marketplace/categories` (category or subcategory, slug set once), `PATCH .../categories/{id}` (rename, version fenced, slug stays), `POST .../products` (one Bookshop product, import checks, unpublished), `affiliateUrl` on `PATCH .../products/{id}` (same ISBN only, sets `link_by_staff`); import report gains `categoryNamesKept`, `categoryNameClashes`, `staffOverwrites`; new error code `already_exists`. [AD-MKT-01/02/05] | Done 2026-12-14, on hosted dev (0.60.0 seen 2026-12-15): contract 50cccc9 (planned, 0.59.0), build API 0.60.0, migration 0050. Added on Admin's request: `existingId` on the product-create 409. Release note: an import dry run taken before the deploy is 409 `plan_changed` after it. Untested: the 23505 backstop re-read of `existingId` (the advisory lock makes the pre-check win in every test) | Plan [plans/marketplace-staff-edit.md](plans/marketplace-staff-edit.md) (gate 12-14: senior-lead, backend-expert, approve with changes). Ruling M7 (user, 2026-12-14) lifts M5 for exactly these three staff actions; title and description still change only by re-import. Consumers: Admin T52 and Website T53 (after the build). Identifier S2 moves to migration 0051 (now 0052: 0051 is T58 leaderboards). |

### Self-serve photographer wave (2026-11-26)

| # | Job | State | Notes |
|---|---|---|---|
| 6.8 | Photo submission with no approval: `POST /v1/me/roles/photographer` self-activates for a verified account, photographer approve/reject routes removed, audit `role_self_activate`, migration 0031 activates pending requests that kept their email, 20 photos waiting for review per non-admin account (429 `submission_limit`, `MEDIA_PENDING_CAP_PER_ACCOUNT`) (API 0.32.0) [WB-SUB-01/08/09, AD-USR-06, AD-SUB-01] | **Done (local)** 2026-11-26; on hosted dev (0.33.0 deploy, 2026-11-26), not prod | User ruling 2026-11-26 ("just register on the site, no special request/approval process"); answers: keep verified email, only a block stops an account, activate pending, cap 20, new-account block evasion accepted for now. Plan [plans/self-serve-photographer.md](plans/self-serve-photographer.md) (plan gate: senior-lead and backend-expert, approve with changes, folded in). ADR-0002 follow-up 2026-11-26 narrows "a client-chosen role never grants privileges" (server-issued photographer at one route; admin never self-issued). Slice A: roles, migration, tests. Slice B: the cap. Slice C: contract, docs, brief [../docs/briefs/self-serve-photographer.md](../../docs/briefs/self-serve-photographer.md) (website + Admin), ruling row in `../docs/PROJECT_STATE.md`. BREAKING for the website/Admin role desk (approve/reject now 404); additive 429 for uploads. Independent review: ship after fixes (the cap's in-transaction refusal destroyed the pooled connection, now an `ExpectedRollback`; stale approve/reject text in openapi, README and ADR; README env row; a weak upload test; a lost statement breakpoint in 0031), all fixed. Verification 2026-11-26, PowerShell in `H:\Work\TheAviationArcade\Backend`, Postgres up: `npm run typecheck` clean; `npm test` 56 files / 1361 passed; `npm run test:e2e` 65 files / 1451 passed (incl. migration-0031, media-cap, role-requests, role-block-email, openapi, schema parity); `npm run db:generate` no changes; `npm run contracts:write` no diff; `npm run build` OK. Deploy (backend 0031 + website/Admin changes to dev together) needs the user's sign-off. |

### Marketplace wave (2026-12-04)

| # | Job | State | Notes |
|---|---|---|---|
| 6.11 | Marketplace tables, Bookshop sheet importer, staff desk routes and public reads (brief `../../docs/briefs/marketplace-bookshop-2026-12-04.md` M1-M6; SH-11, AD-MKT-01..05, WB-MKT reads). `marketplace_categories` (two levels) and `marketplace_products` (ISBN unique, slug fixed at insert, plain text, override image, published/featured, version fence), migration 0036 (+ audit actions `marketplace_import`, `marketplace_edit`); `POST /v1/admin/marketplace/imports` (dry run + confirm planHash, advisory lock, upsert by ISBN, report added/changed/rejected/notInSheet/affiliateIds); `GET .../categories`, `GET .../products`, `PATCH .../products/{id}`; public `GET /v1/public/marketplace/categories`, `.../products`, `.../products/{idOrSlug}` (API 0.38.0) | **Done (local)** 2026-12-04; committed on `main` 2026-12-05 (user), not pushed, not deployed; nothing imported into dev or hosted databases | Plan [plans/marketplace.md](plans/marketplace.md); senior-lead + backend-expert approved with changes (all taken), code-reviewer ship after fixes (SpreadsheetError 400, all-digit title slug, admin pageSize doc; all fixed; category rename with the same slug is documented as unsupported). The sheet's `<script>` Image cell is only read for `data-sku` and never stored; markup and control characters are refused in every stored cell. Real sheet (copied to `test/fixtures/bookshop-aviation-2026-12-04.xlsx`) on the test DB: 56 rows, 56 added, 0 rejected, affiliate id 3052 only, Kids 48 / Coloring Books 5 / Middle Grade 2 / Sticker Book 1. User ruling 2026-12-04: a foreign affiliate id is reported in `affiliateIds`, never a reason to reject the row. Verification 2026-12-04, `H:\Work\TheAviationArcade\Backend`, Postgres up: `npm run typecheck` clean; `npm test` 62 files / 1571 passed; `npm run test:e2e` 77 files / 1633 passed, 2 failed with connection errors (faq ECONNRESET, rate-limit-store pool timeout), both pass on re-run (65/65) and passed in the run before; `npm run build` OK; `npm run db:generate` no changes. |
| 6.12 | `npm run marketplace:import -- --file <xlsx> [--yes]`: operator command around the same `MarketplaceService` (dry run by default; `--yes` applies the printed plan; actor `operator:<os user>`) | **Done (local)** 2026-12-05; committed on `main`, not pushed | User request 2026-12-05. Verified: dry run on the local dev database (56 new, nothing written); `--yes` on the local test database (56 added, one audit row by `operator:PC`; a re-run writes nothing; a non-xlsx file exits 3), rows removed afterwards; typecheck and build OK. README section "Importing the Marketplace Bookshop sheet". |
| 6.13 | `npm run marketplace:publish -- (--all \| --category <slug> [--subcategory <slug>]) [--unpublish] [--yes]`: bulk publish/unpublish via `MarketplaceService.bulkSetPublished` (dry run by default; per-product version bump and `marketplace_edit` audit row) | **Done (local)** 2026-12-05; committed on `main`, not pushed | User request 2026-12-05 (dev demo; brief: dev may publish for Josh's demo). Verified on the local test database: no scope exits 2; dry run writes nothing; `--all --yes` published 56, a re-run writes nothing; unknown category exits 3; `--unpublish` of kids took down 48; rows removed afterwards. `test/marketplace.e2e.test.ts` 10/10 (new bulk case); typecheck and build OK. |
| 6.14 | Marketplace search for the website (WB-MKT): `GET /v1/public/marketplace/products` takes optional `q` (trimmed, ≤ 100 chars; every whitespace-separated word must appear case-insensitively in title, author or description; `%` `_` `\` literal; no accent folding, `unaccent` is not installed) and `category` becomes optional; `subcategory` without `category` stays 400 (API 0.39.0, no migration) | **Done (local)** 2026-12-07, committed on `main`, not pushed, not deployed | Asked by the website session to replace its in-memory filter. ILIKE scans the published rows (56 today); revisit with `pg_trgm` if the catalogue reaches thousands. Verification: see the commit (typecheck, `npm test`, `npm run test:e2e`). |

### FAQ CMS wave (2026-11-26)

| # | Job | State | Notes |
|---|---|---|---|
| 6.9 | FAQ as a site content document: `faq` (`faq.v1`) in `content_documents`/`content_drafts` outside the game manifest, staff PATCH by operations (1 to 25, all or nothing), publish needs one entry, public `GET /v1/public/faq` (ETag, 304, 404 before the first publish), dev to live copy by `GET .../faq/export` and `POST .../faq/import` (own 3 MB body limit, plan F10), migration 0032 widens the name CHECKs (API 0.33.0) [WB-FAQ-01, -02, -04, -05] | **Done (local)** 2026-11-26; on hosted dev (0.33.0 deploy, 2026-11-26), not prod; nothing published yet | Client request (Josh, 2026-11-26). Plan [plans/faq-cms.md](plans/faq-cms.md) (approved; cross-repo plan `../website/docs/briefs/faq-cms-plan.md`). Slice A code and tests; Slice B contract, docs and brief [../docs/briefs/website-faq-contract.md](../../docs/briefs/website-faq-contract.md) (website + Admin). Additive for the game. Open for the user: who edits (Admin only for now) and the public rate-limit position (plan F9). Independent review: ship after fixes (no-op PATCH and import 400/422 wording, export 404 headers, `anyDocument` counted faq rows, position bounds, U+2028/U+2029 and bidi controls, demo-account and parser-scope tests, openapi FAQ coverage), all fixed. Verification 2026-11-26, PowerShell in `H:\Work\TheAviationArcade\Backend`, Postgres up: `npm run typecheck` clean; `npm test` 57 files / 1390 passed; `npm run test:e2e` 67 files / 1498 passed (incl. faq, migration-0032 on a seeded 0031 database, openapi and schema parity); `npm run build` OK; `npm run db:generate` no changes; `npm run contracts:write` no diff. Local only; not deployed. |

### Guests and Callsigns wave (2026-11-26)

| # | Job | State | Notes |
|---|---|---|---|
| 6.10 | Firebase Anonymous guests as players (`FIREBASE_ANONYMOUS_PLAYERS`; a token naming `anonymous` with an `email`/`google.com` identity is a linked account whatever the flag), `players.anonymous_since` cleared on the first account `PUT /v1/me`, per-IP guest creation limit (`GUEST_CREATE_PER_IP_PER_HOUR`, IPv6 /64, needs `TRUST_PROXY` in production), 403 `account_required` on purchases, the Miles shop and the photographer role; server-stored Callsigns (`GET /v1/callsigns/{value}/availability`, `POST /v1/callsigns/claim`, `profile` on `PUT /v1/me`), migration 0033 (API 0.34.0) [MG-PRF-02, OI-07, OI-16 in part] | **Done (local)** 2026-11-26, on `main` (`8a8e867`); **on hosted dev** (0.34.0 deploy, 2026-11-26), not prod | User rulings 2026-11-26 (Unity ADR-0006 amendment). Brief from the Unity S4/S5 orchestrator. Plan [plans/guest-callsign.md](plans/guest-callsign.md) (plan gate: senior-lead and backend-expert, approve with changes, folded in). ASSUMPTIONs (tests named so): 20 new guests per IP per hour; the Miles hint pack counts as buying; reserved Callsigns (staff names, PILOT, GUEST); first claim and first change free, then 30 days. UGS (`PUT /v1/me/ugs-link`) unchanged: the external id is the Firebase uid, which the link keeps (inferred from the UGS OIDC docs, not tested live). Verification in the verification log. |

### Client answers 2026-11-25 wave (2026-12-01)

Plan [plans/client-answers-2026-11-25.md](plans/client-answers-2026-11-25.md) (brief `../../docs/briefs/client-answers-2026-11-25.md`
§2.1, §5). Plan gate: senior-lead, game-domain-expert, backend-expert (approve with changes, folded in). Wave A only is built.

| # | Job | State | Notes |
|---|---|---|---|
| CA-A | Hold Military `mil-a7` (Rockwell B-1B Lancer): its client photo `MA_B1b_102326_1.jpg` is a C-17 | **Done (local, code and seed)** 2026-12-01. **Hosted dev kept as is by the user's choice (2026-12-01):** `mil-a7` stays approved there until Josh answers Q10 (user: keep it on dev and ask Josh about the photo's authenticity). The dev retire steps (plan A4) are parked | `src/content/content-holds.ts` (`CONTENT_HOLDS`, `heldItem`: module + id + current `sourceFile`, so it releases itself when a new sheet names a B-1B photo and never catches `mil-a5`). The dev demo seed retires a held item (versioned, `content_retire` by the operator, newest staff retire/restore audit row decides, 409 = refused, never retried), never links it, still uploads its file, ignores the held reactivation diff on re-run, and refuses the module when new rows would bring it back. Retire (not unlink) because dealing keys on `sourceFile`. `mil-a5` untouched until Josh confirms (Q10). ⚠️ **Limit:** an Admin import of the Military sheet that still lists `mil-a7` re-approves it; retire it again until Q10 is answered. Enforcing holds in the importer is follow-up CA-A2. Unity told via the root session to exclude `mil-a7` too **2026-12-17 update (local, API 0.67.0, migration 0053; plan [snapshot-2026-12-17-import](plans/snapshot-2026-12-17-import.md)):** the `mil-a7` hold entry is deleted (the pinned-id import retires `mil-a7`; the hold mechanism stays, with a synthetic test); a new hold (file or answer TXL) keeps Airport Spotter row 267 (TXL) out of play in the dev demo seed only (U-3): after the Airport Spotter import on dev, staff retire that item by hand (admin import and dealing ignore holds). |
| CA-A2 | Enforce `CONTENT_HOLDS` in the Admin client-sheet import (a held row stays retired) | Not started; decide with the user | Only needed if a Military sheet import happens before Josh sends the B-1B photo |
| CA-2 | Clipper Cards 2026-11-28: 48 cards (23 Commercial, 25 Military; the brief says 49/26) | **Recorded** (plan item 2) | Commercial table vs cards: no family for ERJ-140, Dash 8, MD-80, MD-11, DC-3, Cessna 208; CRJ700 + CRJ900 vs one `CRJ`; families with no card 707, 727, A220, A300, A310, A318, DC-8 (fix with Unity). Military cards group by family (C14/J2, implied by card names; confirm before changing the frozen `mil:` keys). Earnable today about 33 Cards: Fleet Admiral, Heavy Metal, Regional, Great Rivalry and Rotorhead unreachable; thresholds unchanged, asked of Josh (Q10 and new questions in the plan) |
| CA-3..7 | Liveries, member downloads, Aviation Community, marketplace, FAQ, OI-34 | **Recorded** (plan items 3-7) | Already in "Final scope" items 8, 9, 11 and Q3, Q6, Q16, Q17; the plan adds the download-collection shape (proposed, waits on Q6) and the marketplace shape (affiliate links only). OI-34 is decided (5 pairs); the Flight Manual agrees |

### Wave B content candidates (2026-12-10, plan [server-dealt-identifier](plans/server-dealt-identifier.md) G5)

- The 2026-11-18 Identifier sheet (`Airplane Identifier v1.xlsx`, 269 rows) and the Airport Spotter sheet (115 rows) are **candidates, not imported**. Whether they supersede the earlier imports (31-row Identifier, 45-row Airport Spotter) is **unconfirmed (U-6)**; nothing is imported over the dev database until Josh confirms.
- `ATC_Match_Master_V2.xlsx` and `Call_Sign_Match_Master.xlsx` (2026-11-15) are **delivered**, so the Q-U9 "missing" note for ATC and Call Sign (task 5.Q) is stale. M-MX (Match-Up) stays blocked on the matching format and Josh's timers.

### Follow-ups (2026-11-04)

- **`not_owner` error code** (website request): 403 for a non-owner admin on owner-only media routes, apart from
  `forbidden` (missing or lapsed role). Ship with the next contract change.
- **Guest image read behind the website's shared egress IP.** Signed-in calls are limited per principal; only the public
  tier is per IP, and every guest arrives from the website Worker's Cloudflare egress. Current choice: the website caches
  ImageRefs until near `expiresAt` and `RATE_LIMIT_PUBLIC_PER_MIN` is sized at hosting. A trusted website key that forwards
  the visitor IP would be a website secret, which the 2026-11-04 ruling excluded, and Cloudflare egress IPs are shared by all
  Workers, so they cannot identify the website. Revisit with the user before the public read gets a consumer.
  **Update 2026-11-26:** the FAQ read (`GET /v1/public/faq`) is a second consumer; position proposed in
  [plans/faq-cms.md](plans/faq-cms.md) F9 (keep the per-IP tier, no website secret, size `RATE_LIMIT_PUBLIC_PER_MIN` at hosting with
  the guest media read). **Settled: user ruling 2026-11-26 ("Yes, keep it").** No code change.
- **Dev tunnel** (`d8mfz914`, anonymous, user-hosted) serves the local backend to the deployed dev site; delete it after
  testing. The backend runs from the E: clone's build with this folder's `.env`.

## SRS requirements (2026-11-26)

Source: `../../docs/SRS.md` v0.1 and the brief `../../docs/briefs/srs-task-update.md`. Rows here are the **B** (Backend) requirements and
the server side of shared ones (G/A/W parts belong to those repos). States are checked against `src/`, `docs/openapi.yaml` (API 0.32.0),
`drizzle/` (0000-0031) and the rows above, not the SRS Status column. **Done** = built in this repo (local unless noted; the hosted dev
server runs only what the 6.3 deploys shipped). **Blocked by OI-xx** = waits for that open issue; nothing is built and no rule changes.
**Backlog** = no order, no work started in this pass. The SRS IDs are also added in square brackets to the existing rows above (3.1, 3.2,
3.3, 5.x, 6.x, Phase 4 and 7).

**Update 2026-11-27:** checked again against the SRS as edited after the first pass (FAQ ruling) and against API 0.34.0 and
`drizzle/` 0000-0033 (6.9, 6.10, both on hosted dev). Added AD-FAQ-01, AD-FAQ-02, SH-15, NFR-06 and NFR-09; split the FAQ out of
the website Backlog row and out of SH-11. All 142 B-owned SRS IDs now have a row. Where the SRS is behind this repo (guests under
§2.4, MG-PRF-02 and OI-07; the §6 deploy note at 0.30.0 and other "not on dev" notes; SH-15 and AD-FAQ "planned"; OI-30; OI-16) the
root SRS has to change, not this table: brief [../docs/briefs/srs-backend-corrections.md](../../docs/briefs/srs-backend-corrections.md)
(2026-11-27). MG-PRG-07/08, MG-MOD-08 and SH-03/04/07 were already corrected in the SRS; "SRS says …" notes on those rows below
are history.

### 3.1 Player profile (MG-PRF)

| SRS ID | Requirement (server side) | State | Evidence / next |
|---|---|---|---|
| MG-PRF-01 | Profile after sign-in | Done | `PUT /v1/me` handshake (201 first call, then 200), principal from a verified token; Phase 2. App sign-in is G |
| MG-PRF-02 | Guest users | Done, API 0.34.0; on hosted dev, flag not yet verified with a guest token | User rulings 2026-11-26 reverse OI-07 / Unity ADR-0006 D1: Firebase Anonymous guests are players behind `FIREBASE_ANONYMOUS_PLAYERS` (6.10). The SRS row and OI-07 still say out of scope (no guests); the root SRS has to follow the ruling |
| MG-PRF-03 | Avatar and profile customization | **Not at launch** (OI-15, 2026-12-01) | No avatar catalog supplied; no profile field in `players` |
| MG-PRF-04 | Statistics and career overview | Done (route) | `GET /v1/me/logbook` (5.K, API 0.10.0). SRS says planned; the app only has to call it |
| MG-PRF-05 | Rank, SP, progress to next rank | Done | `GET /v1/me/progress` (`nextRank`, `src/players/progress-view.ts:43`) |
| MG-PRF-06 | Awards and badges earned | Done | 28 Field Awards on the Unity code ids, evaluated on Trip completion (5.F), listed by the Logbook (5.K). Server evaluation is built, not planned |
| MG-PRF-07 | Pass status | Done | `GET /v1/me/entitlements` (API 0.20.0: `firstClassPass`, `firstClassUntil`, `productId`) |
| MG-PRF-08 | Which membership benefits are active | Backlog | Entitlements expose the Pass only; a benefit list needs AD-FCP-01 first |

### 3.2 Plane of the Day (MG-POD) (renamed from "Picture of the Day", 2026-12-01)

| SRS ID | Requirement (server side) | State | Evidence / next |
|---|---|---|---|
| MG-POD-02 | At most once per day | Done (server read); shown-once state is client-side | `GET /v1/public/plane-of-the-day?timeZone=<IANA>` derives `day` from the viewer's zone (default UTC), so the local-date rule of OI-32 (decided 2026-12-01) is satisfied for this read. SRS says the HTTP path is UTC only; it is not |
| MG-POD-03 | High-resolution image | Done | `PublicFeature.image` (`ImageRef`, signed URL); the resolution is the photo's |
| MG-POD-04 | Make, model, variant, description | Partial | `aircraft` is one text field, plus `title` and `description` (`editorial-rules.ts`, openapi `PublicFeature`). Make / model / variant need new editorial fields, a migration and submission fields (see WB-SUB-03). Backlog. Needs a field ruling (plan D10, 2026-12-08). |
| MG-POD-05 | Photographer name | **Done (local) 2026-12-08, API 0.41.0 / migration 0037; not deployed, plan [plane-of-the-day-gallery](plans/plane-of-the-day-gallery.md)** | `PublicFeature.photographer` (staff-typed) and `image.licence.credit` (the one public credit). Two sources: OI-26 (decided 2026-12-01: staff edit only the entry's credit text; "Final scope" item 10) The plan makes `PublicFeature.photographer` the submission's public name (or blank), never the staff-typed text. |
| MG-POD-06 | Social link when provided | **Done (local) 2026-12-08, API 0.41.0 / migration 0037; not deployed, plan [plane-of-the-day-gallery](plans/plane-of-the-day-gallery.md)** | `PublicFeature.instagram` (staff-typed handle or https link); not linked to the submission's `instagramDisplayConsent`. Decision needed (see WB-HOM-05) The plan serves `PublicFeature.instagram` only while the submission's `instagramDisplayConsent` is true. |
| MG-POD-09 | Last 5 featured images | Done (no new route needed) | The public read returns up to 100 features dated on or before the viewer's day, newest first; the app takes five. A smaller read is Backlog only if Unity asks |
| MG-POD-10 | Link to the website archive | Backlog | Needs the archive read (SH-14, WB-GAL-01) |
| MG-POD-11 | Scheduled publication | Done | Editorial desks with `scheduled` / `published` + date (5.S W1, API 0.23.0); the read applies the date |
| MG-POD-12 | Sponsored Picture of the Day | Backlog | Needs the sponsor model (MG-ADS-04/05); no sponsors supplied |

### 3.3 Game modules (MG-MOD), server side

| SRS ID | Requirement (server side) | State | Evidence / next |
|---|---|---|---|
| MG-MOD-01 | Airport Spotter content | Partial | Importer done (5.O: 45 questions, `apt-a<N>`). Dealt from items behind `DEAL_FROM_ITEMS` (6.8.2, dealer.v2 `capped-per-airport`), local only; answer check (6.8.3) and Unity's mapper before switch-on |
| MG-MOD-02 | Aircraft Identifier content | Partial | Importer `src/content/modules/aircraft-identifier.ts`; dealt by `lower-ranks`. Waits for client answers to ID-1...ID-5 (missing photos, 6-choice rows) (waits on Josh, Q8) |
| MG-MOD-03 | Tail Identifier | Backlog (waits on Josh, Q7; re-confirmed 2026-12-11, not built: no client answer sheet) | No importer; no answer sheet (client): airline, 3 wrong answers and rank for the 50 tail photos **2026-12-17 update (local, API 0.67.0, migration 0053; plan [snapshot-2026-12-17-import](plans/snapshot-2026-12-17-import.md)):** importer built (import and export 200; still not dealt: no deal policy). |
| MG-MOD-04 | Runway Identifier | Done (local) 2026-12-15, not deployed: importer API 0.62.0 (3cc2438), staff airport list with pinned OurAirports names API 0.63.0 (contract a074866 as 0.61.0) | 5.P: importer on the generic content routes plus staff `GET /v1/admin/airports` (pinned OurAirports names); 11-04 sheet: 421 rows, 120 import; plan `docs/plans/runway-importer-airport-names.md`; no deal policy yet (Q-U11) |
| MG-MOD-05, 06 | ATC Match, Call Sign Match | Backlog; **5 pairs per round decided** (OI-34, 2026-12-01), importer is "Final scope" item 9 | A matching-kind importer and a deal rule; no `DEAL_POLICY` entry, so `DealNotSupportedError` today. Client masters (6,000 and 3,750 rounds) not imported |
| MG-MOD-07 | Code Search | Done (local), not on hosted dev | 6.7 (API 0.31.0, migration 0030, 3,740 boards). SRS says it deals on dev: `DEAL_FROM_ITEMS=code-search` and the seed have not run on hosted dev |
| MG-MOD-08 | Military Aircraft Identifier (final name, 2026-12-01) | Partial; Military check on dev not yet run ("Final scope" 1b); re-import of the canonical 33-row 11-24 sheet not done (brief 4b); content gaps wait on Josh, Q10 and Q11 | Importer and 31 rows (5.0); dealer v2 `capped-distinct-answer` (0.37.0, replaces `nearest-ranks`), W3 preparation and releases (5.S). The SRS statement that `/v1` refuses Military does not match the code: the module id is accepted (`MODULE_IDS`) and Military facts are checked (`rounds.service.ts:290`); confirm with a Trip call before the app wires it |
| MG-MOD-R1 | Ten questions, no repeat | Done | `dealer.v1` golden decks (5.G, 5.H) |
| MG-MOD-R2 | Six own-rank, rest lower | Partial; **ruled 2026-12-01 (OI-33): hard cap of 6, never higher, Military too**; not built ("Final scope" item 4) | The port follows Unity's policy as it was; the port, `contracts/dealer.v1.json` and Unity change together. ⚠️ Military `nearest-ranks` can deal higher ranks today |
| MG-MOD-R3 | "Coming Soon" until validated | Partial | Releases and the pull manifest (5.J, 5.S W3) gate Military; the other modules have no release gate yet (5.Q) |

### 3.4 Progression (MG-PRG)

| SRS ID | Requirement | State | Evidence / next |
|---|---|---|---|
| MG-PRG-01 | Miles earned in play | Done | 3.1 `miles_ledger` |
| MG-PRG-02 | Spend Miles on hints | Done (server) | 3.2: `POST /v1/shop/miles-hint-pack` (5,000 Miles for 10 hints), `POST /v1/rounds/:id/hint` |
| MG-PRG-03 | Spend Miles on skips | Backlog | No skip price anywhere (3.2); client question |
| MG-PRG-04, 05 | Miles on cosmetics and themes | Cosmetics not at launch (OI-15); themes = the liveries, bought with Miles ("Final scope" item 8, waits on Josh, Q3) | No catalog or prices; no ledger kind |
| MG-PRG-06 | SP accumulate, never spent | Done | Rules and ledgers: no SP debit path exists |
| MG-PRG-07 | Trip completion reward | Partial; perfect-Trip bonus **Done (local) 2026-12-08, T30, API 0.48.0, migration 0043, plan [perfect-trip-bonus](plans/perfect-trip-bonus.md)** | `POST /v1/trips/:id/complete` returns Field Awards, Clipper Cards, the Trip hint (5.F) and `perfectTripBonus` (T30). Other set bonuses wait on 3.3. SRS says Built |
| MG-PRG-08 | Perfect Manifest +1,000 SP / +1,000 Miles | **Done (local) 2026-12-08, T30, API 0.48.0, migration 0043, plan [perfect-trip-bonus](plans/perfect-trip-bonus.md)** (was: ruled 2026-12-01 (OI-30), not built; "Final scope" item 5) | Built in `src/trips/trip-completion.ts` with the pure rule `perfectTripBonus` in `src/rules/trips.ts`: any Module, no limit, broken by a hint, an error or an unfinished Flight (user answers 2026-12-08, Q1-Q2). The per-Round 50 SP/Miles Perfect Completion is unchanged. Not ported to Unity. SRS says Built |
| MG-PRG-09 | Streak rewards, per-Trip Perfect Streak | Done | +5 Miles per Round, cap 25 (`scoring.ts:14-15`); per-Trip streak D-3 (5.D, 5.E) |
| MG-PRG-10 | Rank ladder | Done | `src/rules/ranks.ts`, thresholds 0 / 10k / 50k / 100k / 400k |
| MG-PRG-11 | Pleasure Cruise | Done (server) | `PUT /v1/me/active-rank`, `isPleasureCruise`; the app sets and sends it |
| MG-PRG-12 | Reduced Pleasure Cruise rewards | Done | `PLEASURE_CRUISE_CAP = 10`; the cap applies before the Pass multiplier (ASSUMPTION 2, `scoring.ts:6`); points-progression Q4 stays open with the client |

### 3.5 Achievements and Logbook (MG-ACH), server side

| SRS ID | Requirement | State | Evidence / next |
|---|---|---|---|
| MG-ACH-01 | Type Ratings | **Dropped for launch** (OI-14, 2026-12-01; Endorsement = Field Award) | Nothing built |
| MG-ACH-02 | Logbook Endorsements = Field Awards | Done | 28-award catalog `src/rules/field-award-catalog.ts`, evaluation in 5.F, sheet re-import 5.N. "Flawless Dispatch" is not built (needs the Perfect Manifest, MG-PRG-08) |
| MG-ACH-03 | Badges | Done (server) | Awards in the Logbook response (5.K) |
| MG-ACH-04 | Milestone rewards (Miles, SP) | Backlog | The 28 client rows carry no Miles / SP values and there is no award-reward ledger kind (`ledger-kinds.ts`); needs client values first |
| MG-ACH-05 | Career statistics | Done (route) | `GET /v1/me/logbook` (5.K) |
| MG-ACH-06 | "Infinite" module levels | Decided 2026-12-01 (OI-13): endless Trips at Chief Pilot; mostly client-side, check that the server allows unlimited Trips at Chief Pilot | Was undefined against the five-rank ladder |

### 3.6 In-game economy (MG-ECO)

| SRS ID | Requirement | State | Evidence / next |
|---|---|---|---|
| MG-ECO-01...05 | Scoring, speed bonus, accuracy, streak, Pass +50% | Done | `src/rules/scoring.ts` (speed +20, Perfect 50 vs Standard 30, streak Miles, `FIRST_CLASS_MULTIPLIER 1.5`). The spec has no separate "accuracy bonus"; MG-ECO-03 is the Perfect vs Standard completion award |
| MG-ECO-06 | Trip bonuses | **Done (local) 2026-12-08, T30, API 0.48.0, migration 0043, plan [perfect-trip-bonus](plans/perfect-trip-bonus.md)** (was: blocked on client rulings, 3.3) | Perfect-Trip bonus only: any Module; a hint breaks it (user answers 2026-12-08). Standard Manifest unruled, not built |

### 3.7 First Class Pass (MG-FCP), server side

| SRS ID | Requirement | State | Evidence / next |
|---|---|---|---|
| MG-FCP-01 | Buy the Pass in the app | Partial | `POST /v1/purchases` with Apple and Google verifiers (P2/P3, API 0.22.1, `STORE_VERIFIER=stores`); entitlements set `first_class_until`. Not proven with a real device purchase; store notifications, refunds and the acknowledge sweeper are built locally (T33-T35, not deployed; see MG-IAP-06) |
| MG-FCP-02 | Web-bought Pass honoured in the app | Decided 2026-12-01 (OI-21): Stripe; design now, build waits on Josh, Q1 ("Final scope" item 6) | No web purchase route; not built |
| MG-FCP-03 | Daily free hints for members | **Done (local) 2026-12-09, T31, API 0.51.0, migration 0045, plan [member-hints](plans/member-hints.md)** (was: Backlog (Phase 4 "ads and Pass hint grants"); "site day" = the player's local date (OI-32, 2026-12-01; "Final scope" item 3)) | +1 hint per local day for Pass members via `POST /v1/me/daily-hint` (Home load) and on Trip open; Trip hint every 2 Trips for members, 4 for others; ledger kind `member_day_grant`. Not deployed. (was: Not built: hint ledger kinds are `starter, hint_pack, round_spend, trip_grant, day_streak_grant, store_purchase`; `TRIPS_PER_HINT = 4` for everyone (`src/rules/trips.ts:18`). Needs a migration (new kind), the "site day" definition (U7) and the Trip grant every 2 Trips for members) |
| MG-FCP-04 | Fewer ads | Done (server read) | Nothing server-side beyond `firstClassPass` in entitlements; the client decides banners and interstitials |
| MG-FCP-05 | Wallpaper downloads | Backlog, blocked by OI-17 (waits on Josh, Q6) | Needs SH-11 download tables, Bunny delivery, a member gate |
| MG-FCP-06 | +50% reward multiplier | Done | `scoring.ts:63-66` |
| MG-FCP-07 | Exclusive UI themes | Decided (OI-12, 2026-12-01): Atlantic, Pacific, Continental are free while the Pass is active, removed on lapse; Chartroom default; not built ("Final scope" item 8, price waits on Josh, Q3) | |
| MG-FCP-08 | Premium airline skins | Out of scope (OI-12) | |
| MG-FCP-09, 11 | Exclusive badges, prestige titles | Not at launch (OI-15, 2026-12-01) | Needs an entitlement-gated catalog from the client (none supplied) |
| MG-FCP-10 | Premium profile borders | Not at launch (OI-15, 2026-12-01) | No server work known |
| MG-FCP-12 | Same membership in app and website | Partial | One `first_class_until` per principal, read by `GET /v1/me/entitlements`; web purchases: Stripe, waits on Josh, Q1 (OI-21 decided 2026-12-01) |
| MG-FCP-13 | Future membership tiers | Backlog | Today: one Pass window on `players` plus catalog kinds; a tier model is a schema design (SH-11) |

### 3.8 In-app purchases (MG-IAP)

| SRS ID | Requirement | State | Evidence / next |
|---|---|---|---|
| MG-IAP-01, 03 | Miles packs, currency packs | Done | Catalog kinds hint pack, Miles pack, Pass (P-E, API 0.22.0, migration 0021); rows are `demo` placeholders until final ids replace them (K3, operator step) |
| MG-IAP-02 | Status Point boosts | **Out of scope** (OI-24, 2026-12-01; overrides the proposal) | P5 dropped; no boost kind in the catalog or ledgers. IAP-2/IAP-3 closed |
| MG-IAP-04 | No paywall on core content | Done (by absence) | No route gates play on a purchase |
| MG-IAP-05 | Bought Miles never touch SP, rank, awards; no Pass multiplier | Done | P-E ASSUMPTION tests |
| MG-IAP-06 | Refunds | Built locally (T33-T35, branch `claude/store-refunds-t33-t35-297785`, not deployed; API 0.50.0 and migration 0044); SP-boost part dropped (OI-24) | Miles-pack clawback `min(granted, held)`, never below 0 (MP-3, applied). Hint packs use the same rule (inferred from the purchases plan, open ruling). A reversed consumable refund is not re-credited. Not proven: Apple sandbox and real JWS chain, real Pub/Sub delivery; needs the user's cloud steps (see "Store lifecycle (T33-T35)") |
| SH-05 (part) | Apple ASSN v2 and Google RTDN receivers, acknowledge sweeper, refund / revoke after grant | Built locally (T33-T35), not deployed | Routes `POST /v1/store/notifications/{apple,google}`; needs the owner's store and Pub/Sub setup (see "Store lifecycle (T33-T35)") |

### 3.9 Advertising (MG-ADS), server side

| SRS ID | Requirement | State | Evidence / next |
|---|---|---|---|
| MG-ADS-01...03, 06 | Ad categories, banners, interstitials, fewer ads for members | No backend work | Client-side (G); membership read exists (MG-FCP-04) |
| MG-ADS-04, 05 | Module and Picture of the Day sponsors | Backlog | Sponsor model, Admin route and public read; no sponsors supplied |
| MG-ADS-07 | Rewarded ad grants one hint (LevelPlay S2S) | **Done (local) 2026-12-09, T32, API 0.52.0, migration 0046, plan [rewarded-ad-hint](plans/rewarded-ad-hint.md)**, not deployed and off by default (`LEVELPLAY_REWARDS`) | LevelPlay S2S callback `GET /v1/ads/levelplay/reward` (MD5 signature), +1 hint per rewarded ad, 2 per local day plus at most 4 in any 24h, `GET /v1/me/ad-rewards` for "N left today", signed-in accounts only (guests get `commerceToken` null). (was: Backlog (Phase 4 "ads"); Not built, no route in openapi. Needs a callback route with the LevelPlay signature check, a new hint ledger kind, dedupe per event id, 2 per site day, and `commerceToken` as the ad user id (entitlements doc). Waits for the LevelPlay account and a public HTTPS URL) |

### 3.10-3.11 Themes, leaderboards, statistics

| SRS ID | Requirement | State | Evidence / next |
|---|---|---|---|
| MG-THM-03 | Premium themes by Pass or Miles | Decided (OI-12): see MG-FCP-07 and "Final scope" item 8; price waits on Josh, Q3 | A catalog kind and an unlock ledger; nothing built |
| MG-LDB-01, 02 | Global and rank leaderboards | **Done (local) 2026-12-15, T58, API 0.65.0 (contract 0.64.0), migration 0051, plan [leaderboards](plans/leaderboards.md); not deployed** | Ruling OI-16: Status Points, per rank, Callsign shown. Excludes no-Callsign, demo and blocked accounts (ASSUMPTION: a forum ban does not hide a player) |
| MG-LDB-05 | Achievement showcase | Backlog | Not in T58 |
| MG-LDB-03, 04 | Player statistics, career progress | Done (routes) | `GET /v1/me/logbook`, `GET /v1/me/progress` |
| SH-12 | Leaderboard storage and reads | **Done (local) 2026-12-15, T58, API 0.65.0 (contract 0.64.0), migration 0051, plan [leaderboards](plans/leaderboards.md); not deployed** | `leaderboard_entries` + `leaderboard_state` |

### 4 Admin panel (AD-*), server side

| SRS ID | Requirement | State | Evidence / next |
|---|---|---|---|
| AD-POD-01 | Upload images | Done | `POST /v1/admin/media` (5.R) |
| AD-POD-02 | Schedule by date | Done | Editorial items `scheduled` + date (5.S W1) |
| AD-POD-03, 04, 05 | Photographer details, social links, aircraft info | **Done (local) 2026-12-08, API 0.41.0 / migration 0037; not deployed, plan [plane-of-the-day-gallery](plans/plane-of-the-day-gallery.md)** | Editorial `photographer`, `instagram`, `aircraft` are single staff-typed texts; the submission has its own owner-set name and handle (API 0.29.0). Make / model / variant, more links need a schema change. OI-26 decided 2026-12-01: staff edit only the entry's credit text; the photographer's profile stays theirs; plus an optional public name-link (OI-28) and "airport where taken" (OI-29): "Final scope" item 10. The plan lets the photographer set a public name and link, lets the owner or an admin set the airport, and limits staff edits to the credit text. |
| AD-POD-06 | Preview a scheduled entry | No backend work expected | Staff can already read items and media |
| AD-POD-07 | Publish and unpublish | Done | `POST /v1/admin/media/{id}/publish`, `.../withdraw`, editorial status; publishing needs a rights statement |
| AD-POD-08, AD-GAL-02 | Gallery order | Backlog | An order field and route; the public archive read must honour it |
| AD-GAL-01 | Archived images | **Done (local) 2026-12-08, API 0.41.0 / migration 0037; not deployed, plan [plane-of-the-day-gallery](plans/plane-of-the-day-gallery.md)** | Not withdrawn media. The plan defines the archive as entries whose date is before the viewer's day, served by the paged archive read. |
| AD-GAL-03 | Featured flag | Backlog | No flag in the editorial schema |
| AD-SUB-01...05 | Review, decide, status, rights view, feature as PotD | Done | 6.5 (API 0.29.0), 6.6 (`POST /v1/admin/media/{id}/review`, 0.30.0), editorial `mediaId` link (5.S). On hosted dev since before 0.33.0 (2026-11-26) |
| AD-CNT-01 | Manage questions | Partial; **decided 2026-12-01 (OI-10): the backend refuses edits to client answers**, corrections come through a sheet import; **built locally 2026-12-08 (API 0.40.0), not deployed** ("Final scope" item 2) | `PATCH /v1/admin/content/{module}/items/{id}` (5.M) now refuses any change to `data` with 422 `client_answer_not_editable`; rank, retire, restore, media link and Military preparation stay editable. See brief item 2 above |
| AD-CNT-02, 04, 05, 06 | Airport, call sign, tail, runway databases | Backlog | Wait for client data and importers (5.P, 5.Q, OI-34) |
| AD-CNT-03 | Aircraft database | Partial | `src/rules/aircraft-tags.ts` (provisional) |
| AD-CNT-07 | Code Search data | Done (local) | 6.7; `npm run demo:seed-code-search` |
| AD-CNT-08 | xlsx import / export | Done (backend) | `POST /v1/admin/content/{module}/imports`, `GET .../export` (5.0), Field Awards re-import (5.N) |
| AD-PRG-01...05 | Admin-editable economy | **Read-only view at launch** (OI-09, 2026-12-01); the read is "Final scope" item 7b: `GET /v1/admin/economy`, done (local) 2026-12-08, API 0.42.0 | Rules stay in `src/rules` per `points-progression.md`; later: versioned settings that never re-rank players |
| AD-FCP-01, 03, 06 | Benefits, exclusive content, tiers | Backlog | SH-11 |
| AD-FCP-02 | Premium downloads | Backlog, blocked by OI-17 | |
| AD-FCP-04 | Partner discounts | Backlog, blocked by OI-18 (waits on Josh, Q19) | |
| AD-FCP-05 | In-app benefit configuration | Read-only at launch (OI-09, 2026-12-01); OI-11 is settled | Multiplier and hints stay code |
| AD-MKT-01...07 | Marketplace desk | Backend reads built locally 2026-12-04 (6.11, API 0.38.0): Bookshop books only; the Admin desk itself is the Admin repo's | SH-11 decided 2026-12-04 (products in backend tables, user ruling) and built locally (6.11) |
| AD-USR-01 | Find and view players | Done (local) 2026-12-08, T14 | `GET /v1/admin/players?q=` (Callsign prefix or exact principal, keyset cursor) and `GET /v1/admin/players/{principal}/awards` (Clipper Cards and Field Awards, same loader as the Logbook), API 0.47.0, migration 0042, plan [player-search](plans/player-search.md). Also by principal: `GET /v1/admin/store/players/{principal}/entitlements`, purchases list. The Admin page itself is T15 |
| AD-USR-02 | Manage a rank | **Done (local) 2026-12-08, API 0.43.0 / migration 0038; not deployed, plan [staff-grants](plans/staff-grants.md)** (was: Backlog; decided 2026-12-01 (OI-25): logged grants with a reason and audit, nothing edited in place; not built ("Final scope" item 7a)) | Ledger entry with a reason only; no route. The plan adds the staff rank grant route `POST /v1/admin/players/{principal}/grants/rank`, append-only with a reason and an audit row |
| AD-USR-03 | Monitor achievements | Backlog | A staff read of a player's awards |
| AD-USR-04 | Statistics dashboard | Backlog, blocked by OI-22 (metrics) | |
| AD-USR-05 | Manage memberships | **Done (local) 2026-12-08, API 0.43.0 / migration 0038; not deployed, plan [staff-grants](plans/staff-grants.md)** (was: Partial; manual grants decided (OI-25): reason, audit and an end date on Pass grants; not built ("Final scope" item 7a)) | Read-only snapshot (P-D, API 0.21.0). The plan adds the staff Pass grant route `POST /v1/admin/players/{principal}/grants/pass` with an absolute end date that never shortens a paid window |
| AD-USR-06 | Staff role and photo-submission controls | Done (backend) | API 0.32.0: grant / revoke admin, revoke / block / unblock photographer; approve / reject removed. `GET /v1/admin/role-requests` stays (admin and blocked lists). The Admin still has to drop its screens |
| AD-FAQ-01 | Edit and publish the FAQ | Done (backend), on hosted dev | 6.9 (API 0.33.0, migration 0032): staff `PATCH` by operations on the `faq` draft, publish needs one entry; one `content_publish` audit row per publish carries who edited the draft. Who edits: Josh with full `admin` (ruling 2026-11-26). Nothing published yet; the Admin desk is A |
| AD-FAQ-02 | Copy the FAQ from dev to live | Done (backend), on hosted dev | 6.9: `GET /v1/admin/content/documents/faq/export` on dev, `POST .../faq/import` into the live draft (3 MB body limit, plan F10), then publish on live. Live is never edited from dev (OI-19 FAQ half). Not walked end to end: there is no live backend yet |
| AD-COM-01 | Forum moderation | Backlog | SH-13; OI-04 decided in scope |
| (new) Aviation Community desk | Staff edit and publish the "Aviation Community" document, dev to live copy | Not started (content waits on Josh, Q17) | B11 / "Final scope" item 11; same shape as AD-FAQ-01, AD-FAQ-02. No SRS ID quoted in the sources |

### 5 Website, server side

| SRS ID | Requirement | State | Evidence / next |
|---|---|---|---|
| WB-HOM-02, 03, 04 | Featured Picture of the Day, aircraft, photographer | Done (backend) | `GET /v1/public/plane-of-the-day` (5.S, API 0.23.0). SRS says planned; the website needs the hosted URL and its own cache (per-IP budget, 429 handling) |
| WB-HOM-05, WB-GAL-06 | Photographer social link | **Done (local) 2026-12-08, API 0.41.0 / migration 0037; not deployed, plan [plane-of-the-day-gallery](plans/plane-of-the-day-gallery.md)** | The public read already returns `instagram` (staff-typed). Gating it on the submission's `instagramDisplayConsent` needs a rule: use the submitter's handle only with consent. Backlog. The plan gates the public `instagram` on the submission's `instagramDisplayConsent`. |
| WB-GAL-01 | Complete archive | **Done (local) 2026-12-08, API 0.41.0 / migration 0037; not deployed, plan [plane-of-the-day-gallery](plans/plane-of-the-day-gallery.md)** | The public read caps at 100 with no cursor (`PlaneOfTheDay.features maxItems 100`); needs a paged archive route (SH-14) The plan adds a paged archive read over past entries (keyset cursor, 1-48 per page). |
| WB-GAL-02 | Recent featured | Done (same read) | |
| WB-GAL-03, 04, 05 | Detail page | **Done (local) 2026-12-08, API 0.41.0 / migration 0037; not deployed, plan [plane-of-the-day-gallery](plans/plane-of-the-day-gallery.md)** | The openapi states there is no by-id route; add one on the public read. The plan adds the by-id read `GET /v1/public/plane-of-the-day/{id}`, which answers 404 for entries not yet due. |
| WB-GAL-07 | Search by aircraft | **Done (local) 2026-12-08, API 0.41.0 / migration 0037; not deployed, plan [plane-of-the-day-gallery](plans/plane-of-the-day-gallery.md)** | Search on the archive route. The plan adds a case-insensitive contains-search by aircraft on the archive route (`pg_trgm`). |
| WB-GAL-08 | Search by location | **Done (local) 2026-12-08, API 0.41.0 / migration 0037; not deployed, plan [plane-of-the-day-gallery](plans/plane-of-the-day-gallery.md)** | No location field in schema or submission. The plan adds an exact airport (ICAO/IATA) filter on the archive route, using the new optional field. |
| WB-GAL-09 | Search by photographer | **Done (local) 2026-12-08, API 0.41.0 / migration 0037; not deployed, plan [plane-of-the-day-gallery](plans/plane-of-the-day-gallery.md)** | No public photographer key. The plan adds a contains-search by the photographer's public name on the archive route, using the optional name-link. |
| WB-SUB-01 | Self-serve registration | Done (local, not deployed) | `POST /v1/me/roles/photographer` activates at once for a verified email, audit `role_self_activate` (6.8, API 0.32.0, migration 0031) |
| WB-SUB-02 | Photo upload | Done | 5.R, 6.5 |
| WB-SUB-03 | Aircraft information with the submission | Partial | Title and description only; make / model / variant need a submission schema change (MG-POD-04) |
| WB-SUB-04, 05, 06 | Profile, Instagram + consent, rights acknowledgement | Done | 6.5 (`X-Submission`, statement `v2_agreement_2026-12-01`) |
| WB-SUB-08 | 20 photos waiting per account | Done (local) | 429 `submission_limit`, `MEDIA_PENDING_CAP_PER_ACCOUNT` default 20, admins exempt (6.8, openapi 0.32.0 changelog) |
| WB-SUB-09 | Blocked and unverified accounts | Done (local) | Blocked photographer row: 403 `forbidden`, no detail; unverified email: 403 (`openapi.yaml` `/v1/me/roles/photographer`) |
| WB-AUT-04, 05 | Shared auth, verified email | Done (backend) | Same Firebase project and principal format; photographer and admin guards need a verified email |
| WB-FCP-02 | Web subscription purchase | Decided (OI-21, 2026-12-01): Stripe Checkout + Billing; waits on Josh, Q1 ("Final scope" item 6) | No route yet |
| WB-FCP-03, 04 | Member dashboard, membership status | Done (read) | `GET /v1/me/entitlements`. The website must vendor the contract and decide the 426 policy for web callers (`X-Client-Version`; the gate is off while `MIN_CLIENT_BUILD` is unset) |
| WB-FCP-05, 10 | Exclusive content, future tiers | Backlog | SH-11 |
| WB-FCP-06, 07 | Wallpaper and photo pack downloads | Backlog, blocked by OI-17 | |
| WB-FCP-08 | Partner discounts | Backlog, blocked by OI-18 (waits on Josh, Q19) | |
| WB-FCP-09 | Membership synced with the app | See MG-FCP-12 | |
| WB-FAQ-01, 02, 04, 05 | FAQ, search, account support, subscription information | Done (backend), on hosted dev | 6.9: public `GET /v1/public/faq` (ETag, 304, 404 before the first publish) returns the published `faq` document; search runs on the website over that document. Account support and subscription answers are entries in it; a private support or recovery workflow is not backend work. Text from the client (website CQ-1, CQ-5) |
| WB-FAQ-03 | Gameplay guides | Done (backend storage); waits for client text | Guides fit as a category of question / answer entries in `faq.v1`; a long-form guide format with sections or images is not modelled. Change only if the client's guides need it (website CQ-5) |
| WB-MKT, WB-PTR, WB-CON | Marketplace, partners, contact | Marketplace: decided 2026-12-04 (backend tables) and the reads built locally (6.11, API 0.38.0); the website pages are the website repo's. Partners: backlog, only if OI-19 puts the data in the backend. Contact: mail in the backend only if OI-19 puts it there; contact mail via Resend, sender side (website or Backend) **open, owner undecided** (2026-12-01, not planned here; Q15) | SH-11; contact mail also needs the client's SMTP service and a spam rule (WB-CON-05) |
| WB-COM-01 | Community forum | Backlog | SH-13 (Phase 7); OI-04 decided in scope |

### 6 Shared (SH) and non-functional (NFR)

| SRS ID | Requirement | State | Evidence / next |
|---|---|---|---|
| SH-01 | One account per principal | Done | `src/accounts`, `players` |
| SH-02 | Ledgered Miles, SP, hints, entitlements | Done | `miles_ledger`, `hint_ledger` (3.1, 3.2), `PlayerBalance.update` |
| SH-03 | Server-issued Trips | Done | `POST /v1/trips`, `/complete`, `/abandon` (5.E, 5.F); SRS says in progress |
| SH-04 | Content manifest | Done | `GET /v1/content/manifest`, `GET /v1/content/documents/{name}/{version}` (5.J, API 0.9.0); SRS says planned |
| SH-05 | Receipt checks and store notifications | Partial | Verification built (P2/P3); notifications, refunds and the sweeper built locally (T33-T35, not deployed), see MG-IAP-06 |
| SH-06 | Web purchase of the Pass | Decided (OI-21): Stripe webhooks into the shared entitlements table; waits on Josh, Q1 | |
| SH-07 | Entitlement read | Done | `GET /v1/me/entitlements` (0.20.0); SRS says planned |
| SH-08 | Bunny media, published-only anonymous reads | Done | 5.R (`GET /v1/public/media`, ADR-0001) |
| SH-09 | Read-only UGS progress copy | Done | 5.1; proven on UGS `development` 2026-11-02, not `production` |
| SH-10 | Audit of every staff write | Done | `GET /v1/admin/audit` (5.S W4), audit rows per write |
| SH-11 | Tables for products, partners, tiers, downloads, contact | Backlog (depends on OI-02 decided, OI-17, OI-18, OI-19) | The FAQ is no longer part of it: it is the `faq` content document (SH-15) |
| SH-12 | Leaderboards | **Done (local) 2026-12-15, T58, API 0.65.0 (contract 0.64.0), migration 0051, plan [leaderboards](plans/leaderboards.md); not deployed** | |
| SH-13 | Forum storage | **Done (code) 2026-12-10, T43, API 0.53.0, migration 0047, plan [community-forum](plans/community-forum.md); not deployed, `FORUM_PARTICIPATION` stays `off`** | Storage (eight `forum_*` tables, four seeded categories), public reads, member writes and staff moderation routes, all in `src/forum`. The launch gate is the env switch, so members cannot post until the owner signs off. Website (WB-COM-01) and Admin (AD-COM-01) build against the vendored contract (brief `../docs/briefs/forum-contract-0.53.0.md`). Phase 7 |
| SH-14 | Public Picture of the Day reads | **Done (local) 2026-12-08, API 0.41.0 / migration 0037; not deployed, plan [plane-of-the-day-gallery](plans/plane-of-the-day-gallery.md)** | Today's entry built; the archive with paging, search and a consented handle is Backlog. The plan adds the paged archive, search, by-id and the consent-gated handle to the public Plane of the Day reads. |
| SH-15 | Site-only `faq` document: staff writes, public read, outside the game manifest | Done, on hosted dev | 6.9 (API 0.33.0, migration 0032). Stored in `content_documents` / `content_drafts`, left out of `GET /v1/content/manifest`. SRS says planned and queued behind the deploy; it is deployed to dev (0.33.0, then 0.34.0), not prod |
| NFR-06 | Security rules; no secrets committed | Done (standing rule) | Principal from a verified token only, roles from `account_roles`, strict request schemas, `.env*` ignored except `.env.example` (CLAUDE.md). Rules, not a deliverable; reviewed per wave |
| NFR-09 | Hostinger hosting, dev and prod separated | Partial | Hosted dev (`dev.api.`) runs API 0.54.0 (2026-12-10) with its own database; Bunny is split by environment (dev and local share `airplanegames-dev`, prod gets another zone; Decisions 2026-11-23). No prod backend yet; `api.` waits for the user's sign-off (`../server/`) |
| NFR-07 | Photographer privacy and erasure | **Done (local) 2026-12-08, API 0.41.0 / migration 0037; not deployed, plan [plane-of-the-day-gallery](plans/plane-of-the-day-gallery.md)** | Handle and full name are owner-private; `instagramDisplayConsent` stored (6.5); owner or admin can erase by PATCH. `DELETE /v1/me` (option B, user 2026-12-17; slice S1 2026-12-17, API 0.66.0 / migration 0052, plan [account-deletion-photographer-data](plans/account-deletion-photographer-data.md)): private submission data erased on every owned photo, published photos kept with their credit, unpublished photos held (hidden, read-only for staff, `account_deleted` 409, owner 404). S2 (2026-12-17, no API or migration change): an hourly `MediaErasureWorker` deletes the unpublished versions of held photos after `MEDIA_ERASURE_RETENTION_DAYS` (the number is Josh's, R-1; unset = nothing erased), keeps a draft still linked to content until it is unlinked, and deletes their files through a retried, never-dropped queue. Not built: a dedicated erase route; website account deletion (C-3, website). The public read's `instagram` is staff-typed and not gated by consent. The plan gates the public Instagram handle on `instagramDisplayConsent`, so an unconsented handle is never served. |
| NFR-08 | Idempotent purchase grants, transient errors stay pending | Done (client-driven retry) | One grant per store transaction (store claims, tombstones, wave P); a transient store failure is 503 / `pending`; Google acknowledge retry is background and bounded. The durable sweeper is P4 |

## Decisions

- 2026-10-27: backend runs as a separate Node server (NestJS + PostgreSQL), not on Cloudflare.
- 2026-10-27: runs locally only for now; no hosting yet.
- 2026-10-27: sandbox (TestFlight / App Review) purchases grant real rewards in production.
- 2026-10-27: a refunded Status Point boost is reversed only if unused.
- 2026-10-27: file/blob storage is Bunny Storage (S3 API), as on the website; private by default.
  See ARCHITECTURE.md "File storage".
- 2026-10-27: Chief Pilot is certified at 400,000 SP (user ruling; matches the Unity app).
- 2026-10-28: module IDs on the wire are exactly the Unity `ModuleRegistry` BackendIds (Military =
  `aircraft-identifier-military`, migration 0002). Final Military name is **Military Aircraft Identifier** (ruling 2026-12-01; the working-title caveat is gone); the wire id stays `aircraft-identifier-military`.
- 2026-10-28 (user): Backend Postgres is the source of truth for admin content; a staff-only admin API
  (import xlsx → items, export xlsx, list). Website admin and Unity consume it later.
- 2026-10-28 (user): staff = token `email_verified === true` AND lowercased `email` in server-only
  `STAFF_EMAILS` (the website's rule). Never a client-supplied role. **Superseded 2026-11-03 by role-based access
  ([ADR-0002](adr/ADR-0002-role-based-access.md)); `STAFF_EMAILS` is retired.** The "never a client-supplied role" part stands.
- 2026-10-28 (user): Bunny Storage shares the website zone `aviation-arcade-website` (Frankfurt, `de`) under key
  prefix `backend/`. Built against an in-memory fake; the real zone is probed only with explicit sign-off.
  **Superseded 2026-11-23 (user):** zones are split by environment, see the 2026-11-23 entry below.
- 2026-10-28 (user): client-sheet rows import as `approved` (source `client_sheet`, file sha256 recorded). No
  player-facing content route, no release in this slice.
- 2026-10-28 (user), 5.0 import semantics. A **client sheet** is an upload without an `Id` column; an **admin
  export** has one.
  - Q1 stable ids: into an empty module ids are row order (`mil-a1`…); into a non-empty one rows match stored items by
    the trimmed `file` value (exact), unmatched rows get `mil-a<max suffix + 1>` in sheet order; a missing or
    repeated file name is a row error (never guessed), into an EMPTY module too (user ruling 2026-10-28, so later
    sheets can always match by file name). Re-importing the original sheet is all `unchanged`.
  - Q2 the client sheet is authoritative: a matched row with different data is an update (version + 1, source
    `client_sheet`); the dry run shows `{ field, from, to }` per updated row.
  - Q3 rows missing from a client sheet are retired (`status = retired`, version + 1, listed in the plan); a retired
    item that reappears returns to `approved`; admin-export imports never retire. Items list/export carry status
    (export has a `Status` column, ignored on import). Migration 0005 (0004 left untouched).
  - Confirm before overwrite: dry run returns `planHash`; a client-sheet apply that updates or retires needs
    `?confirm=<planHash>` (missing 422 `import_invalid`; changed data 409 new code `plan_changed`). Creates-only and
    admin-export applies need none.
  - Q4 gaps (empty Photographer/file) import as `approved` with warnings. Q5 the website reaches the backend
    server-to-server through its Worker: no CORS. Q6 Military is the only importer. Q7 original uploads are kept
    forever in Bunny. Q8 identical bytes replay first. Q9 source is `client_sheet` for client-sheet creates/updates,
    `admin` for admin-export ones.
- 2026-10-27: backend Postgres owns all progress; no UGS Economy. (The "UGS keeps no copy" half was reversed on
  2026-10-28, next entry.)
- 2026-10-28 (user), 5.1 UGS mirror: UGS is the game's first support path and reads progress (later content) from UGS
  first; the backend server is the authority and backup. Postgres stays the only writer and computes every award; UGS
  gets a one-way, server-written, player-read-only Cloud Save mirror (Protected `progress`). The game never writes
  progress to UGS; the backend never reads it back. Reverses the 2026-10-27 "UGS keeps no copy" ruling. See
  ARCHITECTURE.md "Unity Gaming Services".
- 2026-10-28 (user): a client-sheet import into an EMPTY module must also have unique, non-blank trimmed `file` names
  (row error otherwise), same as the non-empty case, so later sheets can always match by file name. The real client
  sheet (31 rows) still imports 31 items.
- 2026-10-28: an admin edit of a retired item leaves it retired (only a client sheet listing it again returns it to
  `approved`).
- 2026-10-28 (user, cross-repo rulings via `../docs/PROJECT_STATE.md` §3): C1 backend Postgres owns editorial
  content and the website desks become clients of the staff admin API (server-to-server through the Worker with
  the staff member's own token); releases (5.2+) are built here. C3 the game shows the UGS copy first, then
  checks the server; a higher server `version` wins on screen and the copy is re-queued. C4 the backend verifies
  store receipts itself (Phase 4 as designed; no Cloud Code in the purchase path). C5 the backend owns the
  `/v1/trips` contract. C8 vocabulary: backend Round = one Flight, Flight Segment = Trip (Unity ADR-0007). C12
  the backend records first and Unity receives as data: content, the Field Award catalog text and thresholds,
  aircraft tags, Field Award progress, Go Around (from server Trips) and Logbook history. **This reverses
  "Unity owns the Field Award catalog"** (3.5 and the Phase 5 note). PROJECT_STATE §4 row C10 said the
  opposite; the docs session marked it resolved by C12 on 2026-10-29.
- 2026-10-29 (user), order after the 5.0/5.1 review and commits: C8 line in CLAUDE.md, then the deepening
  brief `../docs/briefs/backend.md` S1–S7 (the per-player UGS write interval folds into S6/S7), then the Trips,
  Field Award, Logbook and admin-update delivery contracts on top of PlayerBalance, then the catalog/dealer
  slices B1–B5 (`../docs/briefs/cross-repo-catalog-dealer.md`). S8 waits for Phase 4.
- 2026-10-29 (user), superseding the strict "then B1–B5" above: interleave, one slice at a time, each reviewed and
  committed before the next: T2 → B1 → B2 → T3 → B3 → B4 → B5 → T4 → T5 → T6, then releases and server dealing.
  B1–B2 go first because they unblock the website and Unity consumers. B5 comes after T2, which changes
  `content.service.ts`. The B slices follow the brief's "Refresh 2026-10-29" section.
- 2026-10-29 (user), after the T3 review:
  - (1) **Logbook freshness uses its own `logbookVersion`**, which T5 builds. It rises whenever Trips, Cards or Field Awards change and is served as the Logbook ETag. `players.version` keeps its U2 meaning, so a completion that pays no hint and resets no streak does not bump it.
  - (2) **Lazy completion of full segments is accepted.** A full segment is completed at the next `POST /v1/trips` or `complete`, with no background job and no completion on expiry.
- 2026-10-29 (user), on the website's question relayed by the docs session: **web callers send `X-Client: web`.**
  - The client version gate skips a request whose `X-Client` is exactly `web` (trimmed, any case).
  - The app keeps sending `X-Client-Version`, and a missing build number still counts as outdated (426).
  - It is a compatibility label, not a credential: the Firebase token is verified as usual.
  - The website's server-side calls (W6 `GET /v1/me/progress`) must send it.
- 2026-10-29 (user) D-1: an Active Rank change and a UGS re-link bump `players.version`, and `GET /v1/me/progress`
  exposes `version` (needed for C3). D-4: cross-instance UGS budget is a shared Postgres row (S7); link-proof
  calls get their own row. D-5: the module catalog originates in Unity `ModuleRegistry`; the backend mirrors it.
  D-3 (relayed by the docs session as a user ruling, recorded in `../docs/PROJECT_STATE.md` §3): the Perfect
  Streak counts per Trip (Unity's 2026-09-03 ruling); the backend's lifetime counter changes to per Trip before the
  server Trip work (B5). D-2: game content for Military, Aircraft Identifier and Plane of the Day moves to this admin
  store (photographer submissions stay in website D1), so the website will need admin endpoints for those modules.
- 2026-10-29 (user): this session owns the Backend repo (one session per repo); other backend sessions are read-only.
- 2026-10-29 (user), contract round 1 for Trips / Field Awards / admin delivery (C5, C12): (1) **server-issued
  Trip**: `POST /v1/trips` opens one (module, localDate, utcOffsetMinutes, contentVersion), every Round belongs to an
  open Trip, `POST /v1/trips/:id/complete` after the 10th Flight returns the Trip outcome, Field Awards earned and
  Clipper Cards, idempotent; per-Trip Perfect Streak (D-3), Go Around and Trip hint grants hang off it (ADR-0008 §2).
  (2) Field Award **ids are the Unity code ids** (`Achievements.cs`) so earned progress survives; titles, criteria
  and thresholds come exactly from `Field Awards #1.xlsx` (10 of 28 ids differ from the sheet snapshot). (3) Admin
  updates reach the app by **pull manifest**: `GET /v1/content/manifest` (versions + hashes) and versioned data
  documents, pulled by Unity's existing HttpContentManifestService; Remote Config stays kill switch / pointer only;
  CCD/Bunny for large files with releases. (4) A Trip **deals at Active Rank** (Pleasure Cruise plays that rank's
  questions; Unity's mock, which deals at Certified, changes).
- 2026-10-29 (user), contract round 2: (1) **Logbook** = `GET /v1/me/logbook` derived from stored Trips/Flights:
  recent Flights (last 20), daily log, lifetime totals, Clipper Card records, Field Awards earned; no new client
  writes. (2) **Server answer checks come later**, with the dealer slices B1–B5 and releases; Trips v1 records
  client-reported Flight facts. (The website's BACKEND_SYNC_PLAN.md claims a 10-28 answer-check ruling that
  PROJECT_STATE does not record; flagged to the docs session.) (3) **Trip hint grants mirror Unity HintBank**
  (+1 per 4 Trips, +1 per 7-day streak) as new hint_ledger kinds with a CHECK migration; unruled details are
  `ASSUMPTION:` tests. (4) **Clipper Cards for commercial and Military** aircraft. Because the client's Military sheet
  has no families (use only client-supplied content), a Military Card is keyed by the client's answer text,
  normalised (trim, case-fold, collapse spaces), so repeated rows (Typhoon ×3) share one Card and variants stay
  separate until the client supplies a family mapping (client question). Commercial Cards keep Unity's families.
  The Unity app's undocumented `Idempotency-Key` on the Round result route is documented as accepted and ignored
  (the Round id already makes it idempotent).
- 2026-10-29 (user), contract design questions U1–U14 (`docs/design/trips-awards-logbook.md` §12): all take the
  recommended answer. Notably U8: Unity's aircraft tag table (authored by us, not the client) is seeded marked
  `provisional` and the tag awards count it until the client's attribute grid arrives (client question J5); U2:
  earning a Field Award does not bump `players.version`; U11: manifest and documents require sign-in; U12: a
  mismatched `localDate` is 422; U14: `POST /v1/trips` takes a required `Idempotency-Key` (contract updated).
  Josh's J1–J11 stay open.
- 2026-10-29 (T2, implementer's choices, for review): (1) **POST /v1/rounds and the result route changed shape (API 0.4.0)**:
  Unity must send `{ tripId }` and the Flight facts; the old bodies are 400. Recorded in README, `openapi.yaml` and the design
  doc. (2) **Interim for a full segment**: `POST /v1/trips` answers 409 `trip_full` while the open segment has ten banked
  Rounds, because completing it is T3; abandoning would lose its Cards, counters and awards. T3 turns this into
  complete-then-open. (3) `trip_expired` is also a result-route 410 (a live Round whose segment ran out first). (4) An expired
  segment is closed at its expiry (`closed_at = expires_at`), which is how `trip_expired` is told from `trip_closed`.
  (5) `GET /v1/me/progress` reads `perfectStreak` as 0 when no live segment holds the stored streak (U13 with lazy expiry).
  (6) The Military Card key is frozen on `content_items.card_key` (importer on create, first use for older rows).
  (7) The Idempotency-Key replay is answered before the localDate check. None of these is a user ruling yet.
- 2026-10-29 (T2 review fixes): a Round's own expiry now decides before the segment status, so a retried result stays
  `round_expired` (and `trip_expired` is defensive only); a hint needs a live segment; every Progress view (routes and the UGS
  mirror) uses `withLiveStreak`; a reused Idempotency-Key with another module is 422 `idempotency_key_reused` (this compared the module
  only; commit eccc0c7 widened it to four fields and the user ruled it on 2026-11-02, see Decisions). The Military
  `card_key` stays a runtime freeze (importer on create, first use for older rows); the alternative is a backfill migration that
  fills `card_key` for existing rows once. Spec ambiguities are `ASSUMPTION:` tests (A2, A6, A8, A9, the interim `trip_full`
  block, defensive `trip_expired`, the runtime freeze).
- 2026-10-29 (T3, implementer's choices, for review; none is a user ruling yet): (1) `complete` is idempotent by reading its answer back
  from the tables (Cards by `first_trip_id`, awards by `trip_id`, the Trip hint from the ledger), so a replay can never differ from the
  first answer. (2) `POST /v1/trips` completes a full open segment in its own transaction and does not return that segment's lists
  (C1: the app calls `complete`, a replay). (3) A partial, expired segment answers `complete` with 410 `trip_expired` (A21). (4) The
  summary `localDate` is the completion day (A22). (5) Cards are listed by key, awards in catalog order (A23). (6) The two new tables
  have no foreign key to `trips` (C4). (7) The catalog and tag table come from code constants through `catalogInForce()` until T4; the
  recorded `catalog_version` is 1.
- 2026-10-29 (user, from the S3 review): the UGS copy names its owner. Snapshot `schemaVersion` 2 adds `uid` (the
  Firebase uid); the game uses a copy only when `uid` is the signed-in user, and compares `version` only between copies
  of one owner. Reason: after a link move or an erase + re-link, the UGS item can hold the previous owner's copy (with
  a higher version) until the worker rewrites it.
- 2026-11-02 (user): **D-1 amended: the game orders copies by `(version, evaluatedAt)`.** `version` orders stored changes;
  `evaluatedAt` orders time-derived changes such as lazy Trip expiry at one version. Consequences, all ruled or directed
  the same day: (a) the UGS copy is `schemaVersion` 3 with `evaluatedAt` required (no real copy of an earlier schema was
  ever written, UGS has never been contacted, so there is no legacy-copy rule); (b) `evaluatedAt` comes from the database
  clock, never a process clock (the S7 `ugs_budget` precedent: instances' clocks can disagree), and the same instant
  judges lazy Trip expiry; (c) API 0.7.0.
- 2026-11-02 (user): **U14 narrowed.** The same Idempotency-Key replays only when module, localDate, utcOffsetMinutes and
  contentVersion all equal the stored opening (`flightCount` is fixed at 10); otherwise 422 `idempotency_key_reused`. The
  comparison precedes date freshness, so an unchanged retry still replays after midnight.
- 2026-11-02 (user): **the "one slice at a time, no parallel worktree" ruling of 2026-10-29 is removed.** Slices may run in
  parallel in separate worktrees. The T2 → … → T6 order in that entry now only records dependencies, not a queue. One
  session per repo still holds; parallel slices are subagents of this session.
- 2026-11-02 (user): **slices are grouped into waves.** One independent review covers a whole wave of edits, then it is
  committed, instead of one review and commit per slice (set for T5 and T6). Keep separate commits per slice when the
  wave's diff splits cleanly.
- 2026-10-29 (implementer's choices in eccc0c7, NOT user rulings; the commit came from Codex outside the project workflow and
  was independently reviewed afterwards): (1) completed-Flight result replays pass the player through `withLiveStreak`, so an
  expired Trip reads 0 in both `progress` and `trip`; (2) a replayed result's `progress` is current, not byte-identical to
  the first answer; (3) `evaluatedAt` was added to Progress and the UGS copy, optional on old copies (superseded by the two
  user rulings above: required, database clock, schemaVersion 3); (4) lazy expiry stays read-only: no write-on-read;
  (5) the changed-body message of `idempotency_key_reused`. The ordering and the four-field key rule it proposed are now ruled.

- 2026-11-02 (T5, implementer's choices, for review; none is a user ruling): (1) `logbook_version` is a column on `players`, bumped by `PlayerBalance.update` (`Step.logbook`), not a separate table. (2) Abandon does not bump: the Logbook shows completed segments and counters only, so an abandon changes nothing it returns (the ruling's "Trips ... change" read as "what the Logbook returns"). (3) A banked Round does bump: `daily` is in the response. (4) `Cache-Control: private, no-cache` rather than the manifest's `no-cache`. (5) The ETag folds in the player id and `created_at` so a recreated account (counter back at 1) never reuses a tag. (6) `earned` is the stored fact, so a lowered target reads unearned until the next completion. (7) Cards come from stored rows only and carry the contract's five fields, with no display name and no join to `clipper-cards`; there is no row cap, the bound is the content. (8) `recentTrips[].localDate` is the completion day.
- 2026-11-02 (T6, implementer's choices, for review; none is a user ruling): (1) a draft is a mutable overlay in `content_drafts` (one row per document name, revision-checked), not a copy of the document, so it never goes stale against a newer version; (2) the editors' version check is `draftVersion` in the body (stale = 409 `version_conflict`), per document, not per field or award; (3) three new error codes: `version_conflict`, `nothing_to_publish`, `content_invalid`; (4) a publish of an unchanged draft is the defined refusal 409 `nothing_to_publish`; (5) `clipper-cards` is always rebuilt from the approved Military content at publish time (only names are edited), and a staff-edited name outranks the published name, which outranks the content's; (6) a tag a staff member adds is `provisional`, an existing tag keeps its source (ASSUMPTION); (7) `thresholdCell` is not editable and can disagree with an edited `target`; (8) U10 is met by recorded title/criteria edits (the audit row holds old and new text); (9) the audit row's `createdAt` is the process clock like `content_import`, the document's `created_at` the database clock.

- 2026-11-03 (user): **admin restore of a retired content item is allowed** (amends 2026-10-28 "only a client sheet returns it to approved"). A staff restore, like an edit or retire, ends the replay of the latest client sheet.
- 2026-11-03 (user): **importers apply Unity's corrections.** Airport Spotter applies exactly the corrections Unity's importer applies, each as a warning and only while the sheet still holds the original value. Runway Identifier follows Unity where Unity decided (only the `,jpg` typo); its other blockers wait for rulings.
- 2026-11-03 (user), Wave B: (1) reveal **one Flight at a time** with its correct answer (consistency checks, not anti-cheat) and **plan every module onto the backend** as its content transfers; (2) **release packages and images go to Bunny** (memory fake until sign-off); (3) **Military requires server-dealt Trips** from its first release (no deployed build), a **rollback does not cancel open Trips**, **staff choose the items** of a release. See `docs/design/releases-and-dealing.md` §R.
- 2026-11-03 (user), image delivery (Backend ADR-0001, accepted): game images live in the shared zone at `backend/content/photos/<sha256>.<ext>` and are described by a backend media table (path, hash, size, type, dimensions, version, licence fields incl. a credit-required flag; never a URL); staff upload through the backend; upload stores, publish makes live; delivered by a Bunny pull zone with zone-wide token auth, one HS256 signature per file, 24 h links and device cache, no IP binding, key only in the backend env; an Edge Rule blocks everything outside `/backend/content/photos/`; Trip open sends all ten links, each Round issue re-sends its own; the website reads image records from the backend; Plane of the Day is the next slice on top. Live Bunny changes still need sign-off and `bunny:check`.
- 2026-11-03 (user), **role-based access (Backend ADR-0002, accepted; supersedes the 2026-10-28 `STAFF_EMAILS` staff rule)**: privileges come only from the backend `account_roles` table keyed by principal; one Firebase identity (signed in through Unity Auth `oidc-firebase`) holds a set of roles; `player` at signup, `photographer` by request + admin approval, `admin` only by grant or the audited one-time `roles:grant` command; guards read roles per request; photographer/admin need a verified email; photographers manage only their own uploads, admins publish, withdraw, link and decide roles. Media publish needs a licence name and, when `creditRequired`, a credit (source URL optional). The media contract is approved as proposed.
- 2026-11-03 (user, after the plan gate for R-b/R-c/T0/T2): a published image and its credit stay live until an admin publishes a change (draft vs published version, licence per version); a photographer request records the verified email for admins only (cleared by `DELETE /v1/me`); `player` is informational and not revocable in this wave; roles and audit rows survive `DELETE /v1/me`; self-revoke allowed while another admin remains; `roles:grant` only `admin`, only with zero active admins, `--yes`. Plan gate: `senior-lead` and `backend-expert` approved with changes, applied in `docs/plans/media-pipeline.md` and ADR-0002.
- 2026-11-03 (user): **no git worktrees or side branches**; work on `main` and push to `origin` after each verified piece. (Wave A was built in worktrees on the E: clone during the H: disk episode, then integrated and pushed.)
- 2026-11-03 (R-a, implementer's choices, for review; none is a user ruling): (1) `GET /v1/admin/me` stays admin-only (who could call it before = staff = now admins); a photographer gets 403 there; `staff: true` is kept and `roles` added (required in the schema, always present). (2) Several roles in `@Roles(a, b)` are any-of; `admin` satisfies `photographer` but not `player`. (3) "Verified email" = `email_verified === true` AND a non-empty email claim (a token with the flag but no email is refused, as before). (4) The guard's index is the primary key (principal, role); no separate index. (5) `requested_at` defaults to the database's `now()`; R-b writes should stamp with `databaseClock()`. No CHECK ties `decided_at`/`decided_by` to the state, so R-b's `player` issue at signup is not constrained yet. (6) The 403 message is "Requires the admin role." (was "Staff only."). (7) A leftover `STAFF_EMAILS` in an environment is silently ignored (zod strips unknown keys), not a startup error. (8) `src/auth/staff.ts` and `test/staff.test.ts` deleted.
- 2026-11-03 (wave A, implementer's choices, for review; none is a user ruling): A1 payload faults are 422 `import_invalid` (no new code), `data` is a full replacement, validation precedes the version check; A2 matches rows by award name, lists only changed awards, the sheet wins over earlier draft edits, an unreadable changed cell (fractions, zero, out of range too) is a warning with `targetNeedsRuling`; A3 removes `now` from service and PlayerBalance signatures, `clock_timestamp()` truncated to ms for player paths; A4 sliding-window parity incl. `hit_expiries timestamptz[]`, fail-open, the local refusal cache only for `blockDuration` 0; I1 ids `apt-a<N>` (Unity's are `airport-apt-<iata>-<n>`; join on the corrected file name), codes upper-cased on write, airport names and photographer not stored.

- 2026-11-16 (user, relayed by the website session; plan [plans/dev-licence-waiver.md](plans/dev-licence-waiver.md)):
  **dev-demo waivers, dev database only, one switch `DEV_DEMO_WAIVER=dev-demo`.** (1) "Every image is already there for now
  you can skip licenses like unsplash or client side. there are two folders for now": a photo with no licence name may be
  published; it keeps `licence_name` NULL and is stamped `licence_waiver = 'dev-demo'`. The client's "Unsplash License" on the
  Military photos is kept (supplied content, WC-3; "skip" read as "not required", the default until the user says otherwise).
  (2) "Skip it on dev": a Plane of the Day item may be scheduled or published with an empty factual source (it stays `""`;
  a non-https source is still refused). (3) "No credit on dev": the seed loads the 4 Military photos whose sheet row has no
  photographer with `creditRequired = false`, never a name. Each is recorded in the audit (`licenceWaived`,
  `factualSourceWaived`, `creditWaived`). The server refuses to start with the switch unless the database name ends `_dev`
  (never `_prod`; the test suite with a `demo-` project excepted). Production rules are unchanged; when Josh answers, the
  switch is removed (README "Dev-demo waiver").
- 2026-11-16 (user, brief `../website/docs/briefs/backend-firebase-project-and-demo-seed.md`): `airplane-games-9fe1e` replaces
  the retired `airplane-games-auth-20261022`; the demo seed loads only the client's files (Military, the 2026-09-28 Identifier
  and Plane of the Day delivery) as drafts for the user to approve; photographers are granted by uid, never by email.
- 2026-11-19 (user, brief `../docs/briefs/backend-verify-email-on-grant.md`; ADR-0002 follow-up): granting `admin` (API and
  `roles:grant`) marks the Firebase account's email verified, by uid of the configured project, before the grant is written;
  Firebase refusing or unreachable = nothing written. A typed email at grant must match the account's sign-in email
  (case-insensitive; 409 `account_email_mismatch`), narrowing R-d for this one check. Access: a service-account key per backend
  (`FIREBASE_ADMIN_SERVICE_ACCOUNT_FILE`, Firebase Authentication Admin role); the demo project uses the Auth Emulator. API 0.28.0.
  Same day: this work goes on `main` and is pushed (repo rule), not a side branch.
- 2026-11-23 (user): **Bunny zones are split by environment.** Local development and the hosted dev backend share the
  storage zone `airplanegames-dev` (pull zone `airplanegames-dev.b-cdn.net`); production uses a different storage zone
  (name not yet recorded). Prefix `backend/` in each. Replaces the 2026-10-28 shared website zone for the backend, and
  ends the "dev shares Bunny with prod" gap noted in `../server/README.md`.
- 2026-12-08 (user, plan [plane-of-the-day-gallery](plans/plane-of-the-day-gallery.md)): R1 archive search is "contains" on `pg_trgm` (migration 0037 creates the extension). R2 the photographer's public name-link is a public name plus URL, set only by the photographer; an admin may only clear it. R3 "credit text" (B8) is the staff-only `data.credit`; the public credit stays the licence credit. R4 the airport is an ICAO or IATA code only, `^[A-Z]{3,4}$`, upper-cased on input.
- 2026-12-08 (user, plan [staff-grants](plans/staff-grants.md)): G1 a rank grant credits Status Points up to the target rank's threshold (rank stays derived; Unity and `src/rules/` untouched). G2 a Pass grant takes an absolute `endsAt`, which must be after now and after a future `first_class_until`, so a grant never shortens a paid window and a replay cannot stack. G3 there is no maximum horizon on `endsAt`. G4 guests may get rank grants but not Pass grants: a guest Pass target is 409 `grant_target_guest`.
- 2026-12-08 (user, plan [contact-form](plans/contact-form.md)): C1 the honeypot is an optional `website` field that must be absent or empty; a filled one answers 202 `queued` and writes nothing (the website form hides it). C2 an invalid body is 422 `contact_invalid` with `fields[]` (field names only, never values); malformed JSON stays 400 and an oversize body 413, both `invalid_request`. C3 limits are 5 per IP per hour and 200 global per hour (`CONTACT_PER_IP_PER_HOUR`, `CONTACT_GLOBAL_PER_HOUR`), on top of the public tier. Mailer `nodemailer` 10.6.1, pinned exactly, with no `@types/nodemailer` (ships its own types).
- 2026-12-08 Aviation Community (T26): category ids are the client's seven (CQ-3, SRS 5.7); no cap on `featured`; links https only (user rulings A1-A3).
- 2026-12-08 Wave B (server-dealt Trips): user ruling WB-5 "Whole deck at open": `POST /v1/trips` returns all ten dealt Flights and their answers for every module, as R-6 does for Code Search; the one-Flight-per-Round reveal (R-1) is withdrawn. Delivery is behind `DEAL_FROM_RELEASES`, dev only until Unity ships the server deck path (U-1). Plan [server-dealt-trips](plans/server-dealt-trips.md).
- 2026-12-08 Staff player search (T14): defaults Q1-Q4 of plan [player-search](plans/player-search.md) taken as written (Callsign prefix match only; no bare-uid search in `q`; no read audit; awards read returns Clipper Cards and Field Awards only, no recent Trips or counters).
- 2026-12-08 (user, plan [perfect-trip-bonus](plans/perfect-trip-bonus.md), T30): Q1 every perfect Trip pays, in any Module, with no limit. Q2 a perfect Trip is 10 Flights finished, 0 errors, no hint (paid or claimed); speed is not required. Q3 the Pleasure Cruise cap is not applied to the Trip bonus (1,000 SP / 1,000 Miles, or 1,500 with the First Class Pass). Q4 the ruled order stands: Pleasure Cruise cap, then +50%, then the streak Miles, so a Pleasure Cruise Round pays 10 plus its streak Miles and streak Miles get no +50%.
- 2026-12-08 (plan [perfect-trip-bonus](plans/perfect-trip-bonus.md) decisions, not client-sourced; `ASSUMPTION:` tests): Q5 bonus Miles do not count toward Coast to Coast / Globe Trotter (`milesEarned` stays Rounds-only). Q6 there is no `promotion` field; clients read rank from `progress`.
- 2026-12-08 (T30): the 12-01 order ruling answers `points-progression.md` open questions 2 (does the +50% stack with the streak Miles bonus) and 4 (does the Pleasure Cruise cap apply before or after the Pass multiplier). Recorded here, not in the client Markdown.
- 2026-12-08 (rules-sync divergence, T30): Backend scoring order (cap, then ×1.5, then streak Miles) and the perfect-Trip bonus are ahead of Unity until Unity ports (Unity `ScoreCalculator` still adds streak Miles before the cap and multiplier, and has no perfect-Trip logic). The server is authoritative; the client's prediction differs until ported, and the in-process mock pays the bonus too.
- 2026-12-09 S-picks (plan [dealt-picks](plans/dealt-picks.md), API 0.49.0): picks are option ids; derived facts win (mismatch logged, not refused); `DEALT_PICKS_REQUIRED` stays off until Unity ships, and flipping it on hosted dev or prod needs the user's sign-off. Bounds confirmed from Unity code 2026-12-08 (G1).
- 2026-12-09 T31 (plan [member-hints](plans/member-hints.md), API 0.51.0): user answers: the member daily hint is paid on any day the app opens (Home calls `POST /v1/me/daily-hint`; Trip open also pays), with no back-fill for days the app is never opened. The monotonic date guard is kept (a westbound traveller can lose a day). The Trip cadence uses the Pass at the 10th Flight's bank time (T30 G2): a natural lapse after it keeps cadence 2, and a refund that clears the Pass gives 4.
- 2026-12-09 T32 (plan [rewarded-ad-hint](plans/rewarded-ad-hint.md), API 0.52.0): user answers: rewarded-ad hints for signed-in accounts only (guests get `commerceToken: null`); the ad day follows the phone's offset (last Trip's offset when they differ by more than 15 min, else UTC) with a hard backstop of 4 in any 24h; a backend switch `LEVELPLAY_REWARDS` default off (503 while off; LevelPlay retries about 8 days); separate LevelPlay keys and callback URLs per environment and a path-only nginx log for the callback. Unconfirmed until the dashboard Test call: the timestamp zone (assumed UTC), parameter names, retry re-signing.

- 2026-12-10: ATC Match and Call Sign Match deal from items through the `DEAL_FROM_ITEMS` dev switch, not the release store (plan server-dealt-matching §0a G13). This gives up staged release, activation and rollback for these modules. A matching module never turns on `contentVersion` or the 409 flow while the switch is its only path. Settle this before delivery is enabled in production.
- 2026-12-10: the xlsx import row cap is raised globally from 5,000 to 7,000, because the ATC master has 6,001 rows. The zip-bomb bounds stay the 25 MB unpack cap and the entry cap.

## Open questions for Josh

See README "Open questions". Also: Apple's App Store guidelines generally require Sign in with Apple
when Google sign-in is offered. Resolved 2026-11-27 (user: "let it finish Apple"): the backend accepts `apple.com` tokens as accounts.
Open: account deletion must revoke the Apple token (App Store guideline 5.1.1(v)). Not done by the backend; decide whether the
Unity client revokes (Firebase `revokeAccessToken` with the authorization code) before `DELETE /v1/me`, or the backend does.
Open: Backend `CLAUDE.md`, the root `CLAUDE.md` and `website/AGENTS.md` still list only email/password and Google as providers.
Open (staff grants, plan [staff-grants](plans/staff-grants.md)): does a staff Status Points grant fit the "competence" framing (points-progression open question 5)?
Open (staff grants, plan [staff-grants](plans/staff-grants.md) B11): should a granted rank show the rank-up screen in the game?
Open (perfect-trip-bonus, plan [perfect-trip-bonus](plans/perfect-trip-bonus.md)): Standard Manifest +250 SP / +250 Miles (`points-progression.md:43`) has no ruling and is not built.
Open (perfect-trip-bonus): the "Flawless Dispatch" Logbook Endorsement is not in `../docs/Field Awards #1.xlsx` and is not built; it waits on the Perfect Manifest (MG-PRG-08).
- BLK-14 says the daily First Class hint is "added automatically at midnight". We pay it on the first app open of each local day, and a day without an open pays nothing. Confirm.
- Do guests (not signed in) get rewarded-ad hints? Built as no (user ruling 2026-12-09); confirm with the client.

## Verification log

- 2026-12-17 (local, snapshot import wave 12-20, API 0.67.0, migration 0053; S0-S8 integration): typecheck clean; unit 91 files / 1960 passed; full e2e 125 files / 2401 passed (after the review fixes: Military ids reserved through `pinnedIds`, TXL hold also by answer, approved-first pairing, purge refuses on release items and dealt decks only); build OK; `contracts:write` diff only the S0b dealer additions (`dealer.v2.json`, `contracts/README.md`); `db:generate` no changes. Real 12-17 files (`test/snapshot-2026-12-17.test.ts`): kept rows Identifier 923, Military 194, Airport Spotter 352, Tail 401, Runway 500; no `Id` header; each sheet planned twice into an empty module, the second plan all unchanged. Kept counts differ from the plan: Airport Spotter 352 (rows 110 and 111 both import, U-2), Identifier 923 (rows 589 and 591 keep 4 wrong answers). Identifier families: 37 in the sheet, 23 seeded Card keys; 22 of the 37 families have no seeded key by model name (information only). Local only; nothing run on hosted dev.
- 2026-12-17 (local, NFR-07 S2 retention sweep, no API/migration change): typecheck clean; unit 89 files / 1910; full e2e 122 files / 2387 passed; `db:generate` no changes. Code review: ship; folded in a 60-min lease with a 45-min run deadline, a warn on every failed file delete, a `shortcut:` note on the per-run audit row, and tests for a content-linked draft and a failing item not stopping the batch. Not tested: the editorial, marketplace and release reference paths (SQL names checked by review); a real Bunny delete.
- 2026-12-17 (local, NFR-07 S1, API 0.66.0, migration 0052): typecheck clean; unit 89 files / 1907; full e2e 121 files / 2376 passed, no unhandled errors; build OK; `contracts:write` no diff; `db:generate` no changes. Gate: senior-lead and backend-expert approve with changes (folded in); code review: fix then ship (FK dropped from `media_erasures`, held checks added to content-item link, media import and admin uploads, tests added). `vitest.e2e.config.ts` now strips `SMTP_*` from a developer `.env` (a local `.env` with SMTP settings stopped every e2e suite from booting).
- 2026-12-16 (local, main 2bb984c, after T58): full e2e 120 files / 2363 passed, plus 1 unhandled error (`57P01 terminating connection due to administrator command`, attributed to `migration-0029.e2e`); that file and 0028 re-run alone: 2/2 passed, no error. Earlier full runs had no such error: treated as intermittent (a connection closed by the server mid-run), no code change. NFR-07 options note: `docs/plans/account-deletion-photographer-data.md` (no code until the user picks).
- 2026-12-15 (local, worktree branch `claude/leaderboards-2a007f`, API 0.65.0, migration 0051, T58: Status Points leaderboards): typecheck clean; unit 89 files / 1894 passed (13 skipped); e2e on a separate database (`airplane_games_leaderboards_test`) 120 files / 2333 passed, 1 file failed only because `test/field-awards-import.e2e.test.ts` looks for the client xlsx by a relative path that misses from a worktree folder; after the review fixes, leaderboards, openapi, api and session-cookie suites 4 files / 175 passed; build OK; `contracts:write` no diff (contracts/ renders src/rules only); `db:generate` no changes. Plan gate: backend-expert approve with changes (keyset on SP + rebuild Callsign, no FK, CASE from RANK_THRESHOLDS, state row, timeout), applied. Code review: ship (tie-paging test, one read-only snapshot per read, stale names), applied. Not run: EXPLAIN on a large table.
- 2026-12-15 (local, API 0.63.0, T56 slice 2: pinned OurAirports names + `GET /v1/admin/airports`): `airports.csv` downloaded once with the user's go-ahead (commit b529623d, 12,748,669 bytes, sha256 0499dbd8...6c3d75; not committed); pin = 8,798 airports, 915,500 bytes. typecheck clean; unit 88 files / 1905 passed; e2e 119 files / 2353 passed; build OK and `dist/content/airports/ourairports-iata.json` present; `contracts:write` no diff; `db:generate` no changes. Code review: ship after fixes (the unit test file was missing from vitest.config.ts include; boot error path via fileURLToPath), applied.
- 2026-12-15 (local, API 0.62.0, T56 slice 1: Runway Identifier importer): typecheck clean; unit 87 files / 1896 passed; e2e 118 files / 2350 passed; build OK; `contracts:write` no diff; `db:generate` no changes. The real 11-04 sheet parses to 120 items, 0 errors, 301 skip and 26 "Check Pilot" warnings (the warning sits on kept rows only). Code review: ship after fixes (header sniff needs "level" in column L; file name gets the plain-text and 200 limit; tests for the unchanged payload save, media_id and kept-row warnings), all applied. Airport list (slice 2) waits on the OurAirports download.
- 2026-12-14 (local, API 0.60.0, migration 0050, T51 build): typecheck clean; unit 86 files / 1879 passed; full e2e 117 files / 2344 tests: 2267 passed in the full run, the 77 failures were all in five role/admin-grant files (`fetch failed` to the auth emulator while a reviewer's e2e run overlapped) and those five files re-run alone gave 95/95; build OK; `contracts:write` no diff; `db:generate` no changes. Code review: ship (one message finding not applicable: a product slug ends in its ISBN, so a slug clash is the same ISBN; comment added).
- 2026-12-14 (local, API 0.58.1, contract fix found by Website): `MediaEditRequest` `anyOf` and its "at least one of" text now list `manufacturer`, `model`, `variant` (the server already accepted an aircraft-only media PATCH since 0.58.0, test `media-gallery-fields.e2e`). `openapi.e2e`, `api-docs.e2e`, `media-gallery-fields.e2e`: 98 passed; `contracts:write` no diff.
- 2026-12-11 (local, `matches` fact 6.8.1, API 0.55.0, and Airport Spotter A1 6.8.2; one tree, PowerShell in `H:\Work\TheAviationArcade\Backend`, Postgres up).
  - Code review: `matches` ship (minor test fixes applied: reason strings asserted per refusal, a misnamed test); A1 ship after one fix (the "cap beats own-rank 6" test now proves the deal equals `dealTripWithPolicy` on the precedence and step-relax pools; P2/P3 stay pinned in dealer.test).
  - `npm run typecheck` clean; `npm test` 86 files / 1865 passed; `npm run test:e2e` 113 files, 2267 passed / 1 failed (`trips.e2e` answerMs 9001 timing on a 16-minute run), the file alone 100/100; `npm run build` OK; `contracts:write` no diff; `db:generate` no changes.
- 2026-12-10 (hosted dev, deploy to API 0.54.0 `ea2f30c` and the M-MX master import, user sign-off; the user ran both, reported by the root session).
  - Health 200; served `/api/docs/openapi.yaml` says `version: 0.54.0`.
  - Import under ruling 12-10 (d), root `tasks/import-matching-masters.ps1`: dry run, then apply through `POST /v1/admin/content/{module}/imports` with an admin token.
  - `atc-match`: `ATC_Match_Master_V2.xlsx` (sha256 `1758972…6f9360`), 6,000 created, 0 updated, 0 unchanged, 0 retired; import id `427447b8-ebf2-428c-8552-7d5cda38648a`, 11:55:13 UTC.
  - `call-sign-match`: `Call_Sign_Match_Master.xlsx` (sha256 `5104ff6…e730f`), 3,750 created, 0 updated, 0 unchanged, 0 retired; import id `e045d939-d7b7-43a0-9cb9-e5590c18a318`, 11:55:22 UTC.
  - Receipts: root `tasks/import-atc-match-20261210-1725.json` and `tasks/import-call-sign-match-20261210-1725.json`.
  - `DEAL_FROM_ITEMS` stays off on dev; nothing changes for players. Switch-on waits on Josh J-1 and J-4, typed mode at Check Airman and Chief Pilot, the `matches` fact and Unity's `matchingBoards` mapper.
- 2026-12-10 (local, T42 M-MX: ATC Match and Call Sign Match dealt from items, API 0.54.0, migration 0048; plan [server-dealt-matching](plans/server-dealt-matching.md) §0a).
  - Gate: senior-lead, backend-expert and game-domain-expert all approved with changes (G1-G13). User answers 12-10 are in the plan.
  - Slices M1 (importer), M2 (deal, open and replay) and M3 (contract and e2e).
  - Code review approved with five minor items. All five were fixed: a fixture line ending, stale comments, the openapi id wording, a redundant `>>> 0`, and a pinned literal seed.
  - Run from PowerShell:
    - `npm run typecheck` is clean.
    - `npm test`: 84 files, 1841 passed. The real client masters validate: ATC 6,000 rounds at 750/2000/1500/750/1000 per rank, and Call Sign 3,750 rounds at 750 per rank, all with 0 issues.
    - `npm run db:generate` reports no changes.
    - `npm run contracts:write` adds only `trip-open.matching.v1.json`. The other contracts are byte-identical.
    - `npm run test:e2e`: 111 files, 2231 passed on the third run.
  - The first full run failed 4 tests. Three were stale probes that used `atc-match` as an unmapped module; they now use `runway-identifier`. The fourth was media-versions, which passes on its own (timing).
  - The second full run failed 8 tests in member-hints. Root cause: when the T31 planner assertion `max(ref) served by hint_ledger_idempotency` failed, it skipped `ROLLBACK` and returned an open transaction to the pool, so later tests timed out with 503s. On a tiny table the planner flips between two player-leading indexes. The fix accepts either index and rolls back in `finally`. The file now passes 44/44 on its own.
  - Timing: a 6,000-row full-update re-import takes 4.9 s locally, and the first apply 0.9 s.
  - Unity's T32 client side is committed as `20f631a` (EditMode 2871/2871, PlayMode 179/180 with 1 skip). The LevelPlay SDK is not in yet. Its `GET /v1/me/ad-rewards?localDate&utcOffsetMinutes` matches our strict query.
- 2026-12-10 T31 live run (Unity Editor against the local Backend, local test account; the Pass was set by a direct dev-DB write):
  - Home load paid `member_day_grant` +1.
  - Trip 1 paid no `trip_grant`; Trip 2 paid `trip_grant` +1.
  - Hints went 5 -> 6 -> 7, matching the client.

- 2026-12-10 (local, T42 S1: release store keyed by a module table, plan [server-dealt-identifier](plans/server-dealt-identifier.md) §0; no migration, no API change).
  Full run from PowerShell:
  - `npm run typecheck`: clean.
  - `npm test`: 81 files, 1810/1810 (adds release-modules).
  - `npm run db:generate`: "No schema changes".
  - `npm run contracts:write`: no diff.
  - `npm run test:e2e`: 108 files, 2199/2199. The new test closes a dealt Military Round server-checked after the delivery list is emptied.

  Gate: senior-lead, backend-expert, game-domain-expert, all approve with changes. Only S1 is built; S2, S3 and S5 wait on Josh (T42-1..9 in Unity CLIENT_CONTENT_IMPORT.md).
  Code-reviewer: ship.

- 2026-12-10 (local, T43 community forum, plan [community-forum](plans/community-forum.md), API 0.53.0, migration 0047).
  Full run from PowerShell:
  - `npm run typecheck`: clean.
  - `npm test`: 81 files, 1810/1810.
  - `npm run db:generate`: "No schema changes".
  - `npm run test:e2e`: 108 files, 2198/2198. Includes forum-public, forum-member, forum-races, forum-admin, migration-0047 and openapi parity.

  Gate: senior-lead, backend-expert and frontend-expert approved with changes (G1-G14).
  User answers 2026-12-10:
  - U-1: keep sanction, action and audit rows after erasure.
  - U-2: standing read only, no email.
  - U-3: admins may post while closed.
  - U-4: five provisional report reasons.

  Code-reviewer: ship after fixes, and all were applied:
  - approve locks the topic before the comment, with a race test;
  - an appeal needs a player row;
  - like and report 404 on hidden topics;
  - report locks the comment FOR SHARE;
  - U+061C refused.

  Contract brief for Website/Admin: [forum-contract-0.53.0](briefs/forum-contract-0.53.0.md).

  Not verified / known gaps:
  - a signed-in walk on the local server;
  - a shared-cache check of 304/404 Cache-Control;
  - an appeal inserted between the erasure hook and the player delete keeps its body, a tiny window;
  - the race tests can pass without hitting the interleaving.

  `FORUM_PARTICIPATION` stays off; turning it on hosted needs user sign-off.
- 2026-12-10 (live, T31 member hints, Unity Editor vs local Backend). uid t31n1796879670, Pass set by direct dev-DB write:
  - Home load paid member_day_grant +1 (ref 2026-12-10);
  - Trip 1 paid no trip_grant; Trip 2 paid trip_grant +1;
  - hints 5->6->7, matching the client.

  Earlier, uid t31m1796813844 on 0.51.0:
  - the non-member daily hint paid [];
  - the member paid;
  - a same-day reload paid nothing.

- 2026-12-10 (local, T32 rewarded-ad hint, plan [rewarded-ad-hint](plans/rewarded-ad-hint.md), API 0.52.0, migration 0046).
  Full run from PowerShell:
  - `npm run typecheck`: clean.
  - `npm test`: 76 files, 1787/1787.
  - `npm run build`: clean.
  - `npm run db:generate`: "No schema changes".
  - `contracts/`: unchanged.
  - `npm run test:e2e`: 103 files, 2126/2126.

  Gate: senior-lead, backend-expert, game-domain-expert, devops-expert, all approve with changes. User answers 2026-12-09 (U-A..U-D).
  Code-reviewer: ship after fixes, and all 5 were applied.

  Separate test-only fix in the same run: 6 store tests (apple-notifications, store-lifecycle) failed on main too after a Docker
  restart. They seeded `state_as_of` with the DB clock and sent the event at the host clock, which was a few ms behind, so the
  correct "stale" rule ignored it. The seeds now backdate `state_as_of` and `last_event_at` by 1 minute in 4 store test files.

  Not verified:
  - real LevelPlay callbacks (timestamp zone, parameter names, retry re-signing), until a dashboard Test call;
  - migration 0046 on hosted dev;
  - `LEVELPLAY_REWARDS` stays off.

- 2026-12-09 (local, T31 member hints, plan [member-hints](plans/member-hints.md), API 0.51.0, migration 0045). Full run from
  PowerShell:
  - `npm run typecheck`: clean.
  - `npm test`: 75 files, 1763/1763.
  - `npm run build`: clean.
  - `npm run db:generate`: "No schema changes".
  - `contracts/`: unchanged.
  - `npm run test:e2e`: 101 files, 2089/2089.

  Plan gate: senior-lead, backend-expert, game-domain-expert, all approve with fixes (G1-G10). User answers 2026-12-09: the daily hint
  on any app-open day; the monotonic date guard is kept. Code-reviewer: ship. Not verified: a Unity build calling
  `POST /v1/me/daily-hint`; migration 0045 on hosted dev.

- 2026-12-09 (local, S-picks, plan [dealt-picks](plans/dealt-picks.md), API 0.49.0, no migration). Full run from PowerShell, cwd
  `H:\Work\TheAviationArcade\Backend`:
  - `npm run typecheck`: clean.
  - `npm test`: 74 files, 1727/1727.
  - `npm run build`: clean.
  - `npm run db:generate`: "No schema changes".
  - `npm run contracts:write`: `contracts/` unchanged.
  - `npm run test:e2e`: 94 files, 1891/1892. The one failure was the pre-existing planner smoke test
    `editorial-gallery.e2e` "the keyset page of a no-search query uses editorial_items_kind_date". It failed alone too: stale
    statistics, with an estimate of 1 row after inserting 300. Fixed by `ANALYZE editorial_items` after the insert (separate commit),
    then the file passed 3 runs in a row, 52/52.

  Plan gate: senior-lead, backend-expert, game-domain-expert (G1-G9); bounds confirmed from Unity code 2026-12-08. Code-reviewer: ship.
  Its minor fix (a precise unknown-id assertion) was applied, and `dealt-picks.test.ts` passed when rerun. `DEALT_PICKS_REQUIRED` stays
  off. Not verified: a Unity build sending `picks` against this server.

- 2026-12-09 (local, T30 bonus order and perfect-Trip bonus, plan [perfect-trip-bonus](plans/perfect-trip-bonus.md), API 0.48.0,
  migration 0043). Full run from PowerShell, cwd `H:\Work\TheAviationArcade\Backend` (Docker Desktop restarted first; Postgres had
  stopped):
  - `npm run typecheck`: clean.
  - `npm test`: 73 files, 1722/1722.
  - `npm run build`: clean.
  - `npm run db:generate`: "No schema changes".
  - `npm run contracts:write`: `contracts/` unchanged.
  - `npm run test:e2e`: 94 files, 1885/1885.

  Plan gate: senior-lead, backend-expert, game-domain-expert (G1-G10); user answers Q1-Q4 on 2026-12-08. Code-reviewer: ship after
  fixes. Applied after the run: a `shortcut:` comment and the `ASSUMPTION (Q5)` test label (no logic change); typecheck clean and `trips.e2e` 100/100 rerun.
  Known limit: `players` keeps only `first_class_until`, so a Pass bought after the 10th Round but before `/complete` pays 1,500.
  Unity has not ported the order or the bonus yet (rules-sync divergence, server authoritative).

- 2026-12-08 (local, staff player search T14, plan [player-search](plans/player-search.md), API 0.47.0, migration 0042).
  Full run from PowerShell, cwd `H:\Work\TheAviationArcade\Backend`:
  - `npm run typecheck`: clean.
  - `npm test`: 73 files, 1710/1710.
  - `npm run build`: clean.
  - `npm run db:generate`: "No schema changes".
  - `npm run contracts:write`: `contracts/` unchanged.
  - `npm run test:e2e`: 93 files, 1874/1874. The review's added tests (openapi real-response checks for both routes, demo 403 and
    session-cookie 200 on awards) were rerun alone: `openapi`, `player-awards`, `player-search` e2e, 79/79.

  Plan gate: senior-lead and backend-expert (G1-G8). Logbook suites stayed green right after the `loadLogbook` extraction.
  Code-reviewer: ship with fixes (the added tests above). Not added: a 503 `unavailable` test for the awards route (same code path as
  the Logbook's, which is tested). Route count 97. For T15: search shares the per-principal auth rate bucket, so the Admin type-ahead
  must debounce (G8).

- 2026-12-08 (local, Wave B server-dealt Trips, plan [server-dealt-trips](plans/server-dealt-trips.md), API 0.46.0, migration 0041).
  Full run from PowerShell, cwd `H:\Work\TheAviationArcade\Backend`:
  - `npm run typecheck`: clean.
  - `npm test`: 72 files, 1678/1678.
  - `npm run build`: clean.
  - `npm run db:generate`: "No schema changes".
  - `npm run contracts:write`: only the new `contracts/trip-open.choice.v1.json` (release r1-0f576045e8e5).
  - `npm run test:e2e`: 90 files, 1838/1838.

  Plan gate: senior-lead, backend-expert, game-domain-expert (fixes P1-P2, F1-F17 in the plan's §0). Implementation fix: a
  `nearest-ranks` release is refused for delivery (client mode), not mapped to `capped`. Code-reviewer: ship. Added after review:
  a guard that a dealt Trip's stored contentVersion parses as `r<version>-`. Accepted: one extra `trip_decks` read per Military
  Round. Not verified: a Unity client against the server deck (U-1), hosted dev.

- 2026-12-08 (local, Aviation Community T26, plan [aviation-community](plans/aviation-community.md), API 0.45.0, migration 0040).
  The implementer ran:
  - `npm run typecheck`: clean.
  - `npm test`: 66 files, 1645/1645. This ran before a final typecheck fix in an e2e file.
  - `npm run build`: clean.
  - `npm run db:generate`, second run: "No schema changes".
  - `npm run contracts:write`: `contracts/` unchanged.
  - `npm run test:e2e`: 88 files, 1815/1815.

  Plan gate: backend-expert (approve with changes G1-G8; plain branches, not an adapter table). Code-reviewer: ship. Its two missing
  header asserts were added, and `community.e2e` was re-run at 29/29. Accepted: the move reporting matches the FAQ's.

- 2026-12-08 (**hosted dev deploy of API 0.44.0, user ran it; checks from outside only**). Closes Final scope T1. Reported by the
  design-docs session, not re-run from here:
  - `docs/openapi.yaml` reports 0.44.0;
  - the Plane of the Day archive answers 200, which suggests 0037 (pg_trgm) applied;
  - `/v1/admin/economy` and the grant POST answer 401;
  - an empty `POST /v1/public/contact` answers 422 `contact_invalid`;
  - the marketplace lists the books.

  Not checked: any signed-in route, and whether migrations 0037-0039 applied cleanly (not read from the server's migration table). T4 (the
  Military Trip check on dev) waits on a token from the user.

- 2026-12-08 (local, contact form T23 / W3 D2, plan [contact-form](plans/contact-form.md), API 0.44.0, migration 0039, nodemailer
  10.6.1): `npm run typecheck` clean; `npm test` 1632/1632; `npm run contracts:write` left `contracts/` unchanged; `npm run db:generate`
  "No schema changes"; `npm run build` clean; `npm run test:e2e` 86 files, 1782/1782. After the review doc edits, `openapi.e2e` 42/42.
  Plan gate: senior-lead and backend-expert (insert-as-leased claim, integer `attempts` fence). Code-reviewer: ship after fixes. Its two
  majors were resolved as documentation: a global-cap refusal still counts in the IP bucket (accepted, K5), and `requireTLS` stays strict
  in every environment (`docs/setup/smtp.md`). Minors not done: a log line for rows that gave up (operator query documented instead),
  tracking in-flight inline sends on shutdown, an injectable inline timeout, a port default per security mode, a stricter email regex.
  Real SMTP never contacted.

- 2026-12-08 (local, staff grants T11 + T12, plan [staff-grants](plans/staff-grants.md), API 0.43.0, migration 0038): `npm run typecheck`
  clean; `npm test` 64 files 1595/1595; `npm run db:generate` "No schema changes"; `npm run contracts:write` left `contracts/` unchanged;
  `npm run build` clean; `npm run test:e2e` 84 files, 1744/1746 on the first run. Both failures were the `session-cookie.e2e` pinned
  Admin-prefix list, which lacked `/v1/admin/economy` (T9, committed without a full e2e run) and `/v1/admin/players/` (this wave); after
  adding both (admin-session-refresh P1: everything under /v1/admin except /v1/admin/me) the file is 29/29. Full suite not re-run.
  Plan gate: senior-lead, backend-expert, game-domain-expert (approve with changes, amendments B1-B11). Code-reviewer: ship; its NUL-in-reason
  minor fixed (422 `reason_invalid`, unit case); the ignored-query-parameter minor left as is.

- 2026-12-08 (local, T9 / Final scope 7b, API 0.42.0): `GET /v1/admin/economy` (admin only, strict empty query, no-store) returns
  `economy.v1` built from the `src/rules` constants (no copied literals). `npm run typecheck` clean; `npm test` 1592/1592 (the new
  `economy-view.test.ts` registered in `vitest.config.ts` after review); `test/admin-economy.e2e`, `openapi.e2e`, `api.test` 129/129
  (route guard 89) then `admin-economy.e2e` 2/2 after the sentinel asserts; `npm run build` clean; `contracts:write` left `contracts/`
  unchanged. Code-reviewer: ship after fixes (unit test not registered; e2e compared the view with itself); both fixed. Full e2e not re-run.

- 2026-12-08 (local, Plane of the Day gallery, plan [plane-of-the-day-gallery](plans/plane-of-the-day-gallery.md), API 0.41.0, migration 0037), `H:\Work\TheAviationArcade\Backend`, Postgres 18.4 (compose):
  - `npm run typecheck` clean; `npm test` 62 files, 1591/1591; `npm run test:e2e` 80 files, 1711/1712 on the first run (the only failure was the
    `api.test.ts` route-count guard, now 88 routes with the archive 200 and by-id `:id` 400), then `test/api.test.ts` 87/87 after the fix;
    `npm run build` clean; `npm run db:generate` "No schema changes"; `npm run contracts:write` left `contracts/` unchanged.
  - New e2e: `migration-0037` (pg_trgm, three indexes, CHECKs), `media-gallery-fields`, `editorial-gallery` (52 tests: B9 boundary, cursor,
    search, consent gate, filters, by-id, ETag/304, staff lock, EXPLAIN smoke), the openapi 0.41.0 gallery describe.
  - Plan gate: senior-lead, backend-expert, devops-expert (approve with fixes, folded in as A1-A15). Independent code-reviewer: ship after
    fixes; its major (EXPLAIN test drops indexes in a rolled-back transaction) needs no change because `fileParallelism: false`.
    Minor cleanups left: the double id check in `editorial-public.controller.ts`, `as SQL` casts and a dead null check in `editorial.service.ts`,
    `safeHttpUrl` accepting `http:///path` and private hosts (never fetched; rendered as a link only).
  - Not deployed (T1 on hold). Before dev: the website and Admin widen their parsers; dev-deploy-0.41 runbook with the pg_trgm pre-flight (A15).

- 2026-12-08 (local, audit 2026-12-08 findings 3 and 4, brief `../../docs/briefs/audit-2026-12-08-backend.md`), `H:\Work\TheAviationArcade\Backend`, Postgres up:
  - A (API 0.40.0): `PATCH /v1/admin/content/{module}/items/{id}` refuses any change to `data` with 422 `client_answer_not_editable`;
    the row, its version and the audit log stay unchanged (e2e, Military five fields with and without a rank; Identifier, Airport
    Spotter, Code Search one case each). A rank change still works; the sheet re-import still restores a legacy staff answer edit.
  - B: confirmed, no limiter change. With `TRUST_PROXY=1` (as `server/backend.env.example`), a loopback request carrying
    `X-Forwarded-For` is limited under that address: new e2e in `test/platform.e2e.test.ts` (two visitors and the bare peer each have
    their own bucket). `/v1/internal/*` still refuses any forwarded header (`test/admin-refresh-internal.e2e.test.ts`, unchanged).
  - `npm run typecheck` clean; `npm test` 62 files / 1571 passed; `npm run test:e2e` 77 files / 1637 passed; `npm run contracts:write`
    (includes `nest build`) OK, `contracts/` unchanged. Independent code review: ship.
  - Follow-up the same day (user ruling): an edited admin export may no longer change answers either. `planImport` makes a versioned
    `admin_export` row with a different payload a row error (`CLIENT_CONTENT_ONLY`); unit tests in `test/import-plan.test.ts` and
    `test/content-item-edit.test.ts`; e2e export round-trips in `content`, `airport-spotter` and `identifier-content` now edit the
    Level and pin the refusal of an answer cell. typecheck clean; `npm test` 62 / 1572 passed; `npm run test:e2e` 77 / 1637 passed;
    `contracts:write` (build) OK, `contracts/` unchanged. Still allowed: new ids in an export (staff-typed rows with no client sheet behind them); kept on purpose (user ruling 2026-12-08).

- 2026-12-02 (local, brief 4b; plan [military-reimport-11-24](plans/military-reimport-11-24.md); user rulings the same day):
  - A Military client-sheet row with answers but no `file` is left out with a warning (Unity number in the text, no `id`).
  - Into an empty module, Military rows are created as Unity's `mil-a<P>`. The real 11-24 sheet imports as delivered into an empty
    module with exactly the `military-v2` ids, and no `mil-a7`.
  - With stored items, file-name matching is unchanged. An ASSUMPTION test pins why hosted dev must not import the 11-24 sheet:
    the C-17 would update `mil-a7`, and `mil-a5` would be retired.
  - Admin exports and the other modules are unchanged, and `planHash` is unchanged. No contract or schema change; openapi, README
    and ARCHITECTURE describe the rule.
  - Process: plan gate (senior-lead, backend-expert, game-domain-expert). The position-identity proposal went to the user, who
    declined it. Independent review: ship after fixes, all applied.
  - `npm run typecheck`: clean.
  - `npx vitest run`: 1552/1552.
  - e2e on a private database: content, military-preparation, military-releases, demo-seed, airport-spotter and
    identifier-content, 203/203. The implementer's earlier 14-file e2e run was 371/371.
  - `npm run contracts:write`: no change.

- 2026-12-02 (local, contract only; brief 4b): `contracts/dealer.v2.json` replaces the pool `military-v1` (29 rows) with
  `military-v2` (32 rows), frozen from the canonical 11-24 sheet in sheet order: `mil-a5` (C-17) back, `mil-a32` (Black Hawk,
  First Officer) and `mil-a33` (C-130, Trainee) added, `mil-a7` still out. The algorithm and the other pools are byte-identical.
  Coverage: Trainee 10 Flights, 7 distinct, constraint held; every other rank 10/10. Ids agreed with Unity, and Unity's bundle is
  in sheet order. Unity vendors dealer.v2 with military-v2 once.
  - `npm run typecheck`: clean.
  - `npx vitest run`: 1536 passed, 1 skipped (reviewer run, before two review fixes).
  - `test/dealer.test.ts`: 79/79. A new sheet-parity test covers every field. The Unity-bundle test checks today's 29 rows (without
    a5/a32/a33) until Unity re-imports, then all 32.
  - The `content.e2e` real-sheet test passes against local Postgres; the whole file passed 70/70 earlier.
  - `npm run contracts:write` is stable.
  - The independent review approved it; its two hardening fixes are applied.
  - **Found:** the importer rejects the 11-24 sheet as delivered (422 `import_invalid`): the `mil-a7` row has an empty file name. The
    e2e test fills that one cell. Decide this in the 4b re-import.

- 2026-12-02 (local, dealer contract v2, API 0.37.0; plan [dealer-v2](plans/dealer-v2.md)). Rulings implemented:
  - the hard cap (OI-33): never higher, for Identifier, Military and Airport Spotter;
  - D5: repeats in every environment;
  - the Airport Spotter cap, at most 2 per airport, relaxed only when needed;
  - repeats count as normal Flights;
  - `mil-a7` out of the frozen pool;
  - the user's P1-P5: the own rank tops up past 6; the airport and answer limits win over the 6; the limit relaxes one step at a time;
    a repeat may sit next to its original; repeats are spread least-shown first.

  Process: a plan gate (senior-lead, backend-expert, game-domain-expert: all "approve with changes", folded in); Unity confirmed the
  shape ports; slices A (dealer and contract) and B (coverage route, release gate, migration 0035, OpenAPI).

  Code review: "ship after fixes". All fixed:
  - the step 3 stop rule, which a literal port could loop on;
  - a vacuous test;
  - the real-sheet test now retires `mil-a5` too;
  - a P3 contract pool;
  - a typed release deal rule;
  - doc nits.

  Results:
  - `npm run typecheck`: clean.
  - `npx vitest run`: 61 files / 1536 tests.
  - e2e on a private database, the files touched (`content`, `military-releases`, `migration-0035`, `airport-spotter`, `identifier-content`,
    `content-items-edit`, `code-search-content`, `code-search-seed`, `trips`, `openapi`, `schema-parity`): all passed (implementers'
    and reviewer's runs; last run 10 files / 290 tests).
  - All 24 v1 Identifier decks are reproduced exactly (frozen fixture).
  - The Military parity test against Unity's 29-row bundle passes, so the known `mil-a7` failure is gone.
  - Coverage on the real pools: Military Trainee 5 distinct (each dealt twice); Airport Spotter Trainee 4 distinct (3/2/3/2, 5 LAX +
    5 DFW); Airport Spotter First Officer 10 with the cap relaxed (no airport above 3); everything else 10 distinct.

  The full e2e suite was not run (this machine's load makes it flaky; see 2026-12-01).
  **Not deployed:** migration 0035 and the coverage route change wait for the next dev deploy and its sign-off.
  **Found in review**, sent to root for the user: a newer 33-row client Military sheet (`docs/Airplane Games/Airplane Games/Military
  Airplane Identifier v1.xlsx`, 2026-11-24) that no repo has imported.

- 2026-12-02 (hosted dev, API 0.36.0; user sign-off relayed by the starting session: "Yes, deploy to dev"; runbook
  [dev-deploy-0.36](plans/dev-deploy-0.36.md), pinned to `ff56752`). The user ran the server steps. The design-docs session put the
  nginx rule `location ~* ^/api/v1/internal(/|$) { return 404; }` live on `dev.api.` and `api.` and checked it from outside
  (nginx's HTML 404).
  Public checks (this session):
  - `/api/docs/openapi.yaml` is `version: 0.36.0`, and the served spec has no internal path and no `internalKey` (only the intro
    text names the routes);
  - `/api/v1/health` 200 and `/api/v1/health/ready` 200 `{"status":"ready"}`;
  - `POST` to `/api/v1/internal/admin-refresh/rotate`, `/api/v1/Internal/...`, `/api//v1/internal/...` and
    `.../families/<uuid>/revoke` all 404, with and without an unsigned token and `X-Internal-Key`;
  - `GET /v1/me/roles` with an unsigned token 401;
  - `POST /v1/me/admin-refresh-families` with no cookie 401.

  **Not yet recorded:**
  - the server-side results: the backup, the key file mode, 35 migrations, `/v1/health/ready` on loopback, and the loopback checks
    (404, 404, 204);
  - a real Admin cookie and a refresh round trip (runbook step 5, by the Admin on dev).

  Production not touched.
- 2026-12-01 (local, API 0.36.0: Admin session cookies with a 24 h cap by authority, and the Admin refresh-token store; plan
  [admin-session-refresh](plans/admin-session-refresh.md), briefs `../docs/briefs/backend-session-cookie-credential.md` item 3
  and `../docs/briefs/backend-admin-refresh-tokens.md`). Plan gate approved with changes, folded in. User rulings: internal
  routes by shared secret, the staff photographer-desk regression accepted, blocked and demo accounts refused at register.
  Built in three slices: cap and allowlist; refresh store and migration 0034; contract and docs. Independent code review:
  "ship after fixes". Its two should-fix items and six nits were all fixed:
  - the production internal mount is now tested, with an oversized forwarded body answering 404, not 413;
  - the hosted API docs hide the `internal` routes;
  - eviction counts only live families;
  - one shared 24 h constant;
  - wording, a vacuous check and unscoped test deletes fixed.
  `yaml` moved to `dependencies`: deploys prune dev dependencies, and the docs filter needs it at runtime.

  Results:
  - `npm run typecheck`: clean.
  - `npx vitest run`: 1509/1510. The one failure is the known `dealer.test` military-v1 (`mil-a7`), left for the dealer contract wave.
  - The wave's e2e files (`admin-refresh`, `admin-refresh-internal`, `api-docs`, `openapi`, `session-cap`, `session-cookie`,
    `migration-0034`): 156/156.
  - Full `npm run test:e2e` on a private database: 1546/1623 passed, 18 failed, 59 skipped. Every failure is a 30 s timeout or a
    503 from the 5 s pool connect in lock and concurrency tests (`trips`, `editorial`, `api.test`, `schema-hardening-media`,
    migration tests). Re-run, a different set failed; run alone, some passed.
  - The same four files at the previous commit (`a302aa5`, exported to a scratch folder, own database) also failed 4/212 the same
    way. So this load flakiness predates the wave. Another project's Postgres container was busy on the machine.
  - No clean full e2e pass was obtained.

  Not done:
  - hosted dev (runbook [dev-deploy-0.36](plans/dev-deploy-0.36.md), needs the user's sign-off, the key file and the nginx deny);
  - a real Admin cookie and refresh round trip.
- 2026-12-01 (user ruling, no code): the short Trainee decks (Military Trainee 5 questions, Airport Spotter Trainee 4) are
  playable on **dev only**, behind a dev-only server switch (default off). Production keeps those ranks locked until the user
  rules. Built in the dealer contract wave; the contract gives each deck's size and whether it is playable.

- 2026-12-01 (docs only): user ruling recorded: hosted dev keeps `mil-a7` as is until Josh answers Q10; Q10 reworded to ask
  directly whether `MA_B1b_102326_1.jpg` is genuinely a B-1B. No code, no test, no dev change.

- 2026-12-01 (local, CA-A `mil-a7` hold): `npm run typecheck` clean; `npx vitest run test/demo-seed.test.ts` 33/33 (incl. the "content
  holds" block and the real-sheet check, which ran); `npm run test:e2e -- test/demo-seed.e2e.test.ts` 39/39 on the local database, incl.
  the real client files (31 + 31 questions, 66 photos, **29** Military links: `mil-a5` has no delivered file, `mil-a7` held and
  retired). A first e2e run failed 18 tests on lock timeouts because another session's full e2e suite was using the same test database;
  re-run alone, all passed. The full `npm test` / `npm run test:e2e` suites were not run (the shared checkout carries another session's
  uncommitted work). Hosted dev not touched. Code review: ship after fixes (test gaps, all fixed).

- 2026-12-01 (docs only): this file updated to the final scope (user 2026-12-01, `../docs/briefs/scope-final-2026-12-01.md`): new
  "Final scope (2026-12-01)" section, SRS rows and Phase 3/4 notes marked. No code, no tests, no deploy run. Checked for a Military
  `POST /v1/trips` on hosted dev: none recorded in this log (see "Final scope" 1b).

- 2026-11-30 (hosted dev, API 0.35.0, user sign-off 2026-11-27: "Yes, I'll run it"; runbook
  [dev-deploy-0.35](plans/dev-deploy-0.35.md), pinned to `d224124`). Public checks (this session): `/api/v1/health` 200,
  `/api/v1/health/ready` 200 `{"status":"ready"}`, `/api/docs/openapi.yaml` `version: 0.35.0`, `GET /v1/me/roles` and
  `GET /v1/me/progress` with no token 401, an unsigned session-cookie-shaped token on `GET /v1/me/roles` 401,
  `GET /v1/public/plane-of-the-day` 200. **Not yet recorded:** the server-side results of runbook steps 1 and 3 (admin key
  present, 34 migrations, a clean start log). A real session cookie has not been tried on dev yet.
- 2026-11-27 (local, Firebase session cookies, API 0.35.0; plan [session-cookies](plans/session-cookies.md), brief
  `../docs/briefs/backend-session-cookie-credential.md`, website plan D2/D3/S1). Plan gate: senior-lead and backend-expert,
  both "approve with changes", folded in. Built in four slices (verifier, revocation, wiring, contract); independent code review
  "ship after fixes", six fixes applied (handler-only allowlist read, three tests that passed vacuously, one shared
  rate-limit mark). Results: `npm run typecheck` clean; `npx vitest run` 60 files / 1485 tests; `npm run test:e2e` 71 files /
  1548 tests (run by the implementer after the fixes; `session-cookie.e2e` and `openapi.e2e` re-run here, 59 tests). Not
  verified: a real cookie from `airplane-games-9fe1e` (claims, `kid`, the X.509 key map) and a real `accounts:lookup`
  `validSince`; whether dev.api has `FIREBASE_ADMIN_SERVICE_ACCOUNT_FILE` set (without it session cookies answer 503 there).
  Not deployed.
- 2026-11-27 (local, Apple sign-in): `apple.com` accepted as an account provider and as a linking identity (`src/auth/firebase.ts`).
  `npx vitest run test/firebase.test.ts test/guests.test.ts` and `npm run typecheck` pass (independent code review: ship after
  fixes, applied). Not verified on real Apple tokens; the linked-identity key is an ASSUMPTION test (plan G1 dev check).
- 2026-11-26 (hosted dev, deploy to API 0.34.0, user sign-off; the user ran
  [dev-deploy-0.34](plans/dev-deploy-0.34.md) on the server as root, pinned to `8a8e867`, with `FIREBASE_ANONYMOUS_PLAYERS=true`
  added to the dev env file first). Dev was 0.33.0 before. Public checks (this session, no token):
  - `/api/v1/health` 200 and `/api/v1/health/ready` 200 `{"status":"ready"}`;
  - `/api/docs/openapi.yaml` `version: 0.34.0`;
  - `GET /v1/callsigns/ABCD/availability` and `POST /v1/callsigns/claim` with no token: 401 `unauthorized` (404 before);
  - `PUT /v1/me` with no token, and with an unsigned token: 401;
  - `GET /v1/public/plane-of-the-day` 200.

  Whether the flag is on is not visible without a guest token, so that is unverified; if it is on, the healthy start shows the
  `TRUST_PROXY` start-up rule passed. **Not yet recorded:**
  - the server-side numbers of runbook steps 1 and 5 (migrations 33 → 34, the backup file);
  - the Firebase console Anonymous provider;
  - a real guest token's `PUT /v1/me` (201, `profile.guest: true`) and the claims before and after a link (step 8, plan G1
    ASSUMPTION).

- 2026-11-26 (local, guests and Callsigns wave 6.10, API 0.34.0, branch `claude/determined-murdock-2cfda7` in a worktree as the
  Unity orchestrator's brief asked). Run in PowerShell in the worktree, Postgres up (docker compose, port 5433), the worktree's
  `node_modules` a junction to the main checkout's:
  - `npm run typecheck` clean.
  - `npm test`: 58 files, 1401 passed.
  - `npm run test:e2e`: 69 of 70 files, 1489 passed. The 70th, `field-awards-import`, cannot find the client sheet from the
    worktree's depth; it passed on its own (23 tests) with the sheet copied to `docs/` for the run and removed afterwards. The
    e2e run covers `guests`, `callsigns`, `migration-0033` (over a database seeded at 0032), `openapi` parity, `api`
    (route count 75) and schema parity.
  - `npm run build` OK. `npm run db:generate`: no changes. `npm run contracts:write`: no diff.
  - Plan gate: senior-lead and backend-expert, approve with changes. Independent review: ship after fixes, all fixed:
    - typecheck errors in two e2e tests;
    - a taken Callsign used to destroy the pooled connection, and is now read first and rolled back as an ExpectedRollback;
    - a unit test of the conflict mapping;
    - the `identities.email` ASSUMPTION is in the deploy note.
  - Not verified:
    - real Firebase Anonymous or linked tokens (only emulator-shaped tokens);
    - UGS with an anonymous token;
    - hosted dev.

- 2026-11-26 (hosted dev, deploy to API 0.33.0, user sign-off; run by the user as root on the server, plan
  [dev-deploy-0.32](plans/dev-deploy-0.32.md) taken with its "plain deploy" option, so `main` incl. 0.33.0 / migration 0032):
  dev was 0.30.0 before. The user reports the `pg_dump -Fc` backup of `airplane_games_dev` (step 2) was taken under
  `/var/backups/aviation-arcade/` before the deploy. Public checks (this session, no token): `GET /api/v1/health` 200
  `{"ok":true}`; `/api/docs/openapi.yaml` `version: 0.33.0`; `POST .../v1/admin/accounts/x/roles/photographer/approve` 404
  `No such endpoint.` (removed in 0.32.0); `POST /v1/me/roles/photographer` with no token 401; `GET /v1/public/faq` 404 "The FAQ
  has not been published yet." (0.33.0 route live, nothing published); `GET /v1/public/plane-of-the-day` 200 (no features
  today). **Not yet recorded:** the server-side numbers of plan steps 1 and 4 (migration count before/after, expected 30 → 33;
  `role_self_activate` audit count; photographer states; `/v1/health/ready`; pm2 log) and the browser smoke test (step 6).
  Not part of this deploy: `DEAL_FROM_ITEMS=code-search`, the Code Search seed, production.

- 2026-11-23 (hosted dev, user): `DEV_DEMO_WAIVER=dev-demo` set in the dev backend `envVar/.env` only (exact line, count 1)
  and `pm2 restart aviation-backend-dev --update-env`. The out log shows the Config warning "DEV_DEMO_WAIVER=dev-demo is ON
  …" at 13:21 UTC (pid 212107); pm2 `online`, 0 unstable restarts; `/api/v1/health/ready` → `{"status":"ready"}`. The
  `ERR_MODULE_NOT_FOUND dist/main.js` line in the pm2 error log is stale (file last written 2026-11-17, a deploy window).
  The dev Admin still disables Publish without a licence name (no waiver support), so the 36 Identifier and Plane of the
  Day photos are not yet published.

- 2026-11-23 (hosted dev, user ruling the same day): the 4 Military photos with no photographer in the client's sheet
  (med-12, med-26, med-27, med-30) had "A credit is required" unticked in the dev Admin (licence "Unsplash License" kept;
  audit note "No photographer in the client's sheet; credit not required (user, 2026-11-23, dev)") and were published with
  "no credit required" frozen. All 30 Military photos (med-1…med-30) are now published on dev; the 36 Identifier and Plane of
  the Day photos are still drafts (see the entry below).

- 2026-11-23 (hosted dev, publishing the seeded photos in the dev Admin, user sign-off; signed in as the user's admin): published
  26 of the 30 Military photos (med-1…med-11, med-13…med-25, med-28, med-29), each with the sheet's "Unsplash License" and
  photographer credit as shown in the Admin's confirm step. Not published: (a) the 4 Military photos the sheet gives no
  photographer (med-12 CAC1, med-26 T28 #2, med-27 TBF, med-30 Typhoon 102426): `creditRequired` is true, so the seed ran
  without `DEV_DEMO_WAIVER` (the waiver would have loaded them with `creditRequired` false), and no credit is invented;
  (b) the 36 Identifier and Plane of the Day photos (med-31…med-66), which have no licence name: the Admin disables Publish
  without one and has no waiver support (no `waiver` / `dev-demo` in `website/lib` or `app` at 974f563). Publishing them
  needs `DEV_DEMO_WAIVER=dev-demo` on the dev backend and the Admin to allow a waived publish, or a licence name from the
  client. Plane of the Day drafts not created (none of their photos is published), so the seed was not re-run. A burst of
  Admin requests got one "service is busy" answer (rate limit); continuing after a pause was fine.

- 2026-11-23 (hosted dev, demo seed E4 `demo:seed-content`, user sign-off; run by the user as the app user on the server with
  the dev `envVar/.env` and `NODE_EXTRA_CA_CERTS`): client folders copied to `/var/lib/aviation-arcade/seed/{docs,delivery}`
  (root:aviation, read-only for the app). Target printed: `airplane_games_dev`, `APP_ENV=production`, `airplane-games-9fe1e`,
  blob store `bunny` (zone `airplanegames-dev`). Owner = the user's admin account; no photographers granted. Dry run: 129 would,
  5 waiting, 31 notes, 0 refused, 0 failed. First `--yes` refused (exit 2) because `DEMO_ACCOUNT_UID` was unset; the user created
  a new demo login in `airplane-games-9fe1e` (no role; distinct from the owner) and set it in the dev backend env. Second
  `--yes`: 127 done, 1 failed (`ai/ai-a24.jpg`: "File storage is unavailable", a transient Bunny error; its link skipped), exit 4.
  Re-run: 2 done (that photo, med-66, and its link), 127 unchanged, 0 failed, exit 0. Result on dev: Military 31 and Identifier 31
  questions, 66 `unverified` photos (med-1…med-66), 61 links, 5 Plane of the Day entries waiting for their photos to be published.
  Nothing published. Not verified: the photos in the Admin, a signed CDN link from dev, the demo login on the dev website.

- 2026-11-23 (hosted dev, Bunny storage, user sign-off; run by the user as root on the server): from
  `/var/www/dev.api.playairplanegames.com/html`, `sudo runuser -u aviation -- node --env-file=../envVar/.env
  scripts/bunny-check.mjs` printed `Bunny storage check passed: upload, exact-byte download and deletion.` So the dev
  backend's own `envVar/.env` reaches the dev zone `airplanegames-dev` (the zone local development also uses) with a
  working read-write password (probe object under `backend/setup-checks/`, deleted). Not verified: the CDN side from dev
  (a signed photo link through `BUNNY_CDN_HOST`), an upload through the hosted API, the prod backend and its own zone.

- 2026-11-19 (API 0.28.0, an admin grant verifies the email; ADR-0002 follow-up; plan gate senior-lead + backend-expert, researcher fact-check of Identity Toolkit and the emulator, one independent review and its three minor fixes): `npm run typecheck` clean; `npm test` 1209 passed (48 files; new `test/firebase-accounts.test.ts`, config cases); `npm run test:e2e` 1294 passed (50 files; new `test/admin-grant-email.e2e.test.ts`: unverified → verified, already verified, no email, typed-email mismatch, unknown uid 404, disabled 409, Firebase unreachable 503, a state refusal leaves Firebase untouched, the pre-check/lock race; `roles:grant` exit codes 2/3/1). Against the real Firebase Auth Emulator (firebase-tools 15.35.0 via npx, port 9199), started and stopped by the e2e global setup (proven with none running beforehand). `npm run contracts:write` unchanged. Not verified: the real Identity Toolkit API with a service-account key (no key exists yet; the service-account path is unit-tested against a fake fetch), the Admin UI, any hosted backend.

- 2026-11-04 (incident and fix: demo account never holds staff roles, after one independent review and its fixes): an operator ran `roles:grant` on the website's shared demo account (`DEMO_ACCOUNT_UID`), making it admin in the local dev database. Containment: the tunnelled backend was stopped at once; the row was revoked by the operator in one transaction under the role lock with a `role_revoke` audit row (revision 2); the user then granted their own uid. Fix: optional `DEMO_ACCOUNT_UID` (full-principal match with the configured project, as the website does): the guard (incl. the pre-body upload check) drops photographer/admin for it; grant, approve and photographer request refuse it (403); it never counts toward "an active admin exists" (last-admin guard, `roles:grant` recovery); `roles:grant` refuses it before connecting, echoes the full principal and notes when the setting is unset; `media:import` refuses it (`demo_account`). `npm run typecheck` clean; `npm test` 752 passed; `npm run test:e2e` 909 passed (33 files; new `test/demo-account.e2e.test.ts`). Operator rule: set `DEMO_ACCOUNT_UID` in every environment where the demo account exists.

- 2026-11-04 (plan T10, live Bunny, user sign-off): the user created pull zone `aviation-arcade-media` (origin: storage zone `aviation-arcade-website`), advanced token auth, a Block Request Edge Rule for any URL outside `*/backend/content/photos/*` and a cache rule (edge about 1 year, browser 86400 s); settings only in the local `.env` (`BUNNY_CDN_HOST` must be the bare host). `npm run bunny:check` passed (upload, exact-byte download, delete). A one-off script (not in the repo) uploaded a fresh PNG through the backend's store and probed the CDN: signed link 200 with exact bytes and `cache-control: public, max-age=86400`; unsigned 403; tampered token 403; expired 403; a correctly signed link outside the photo folder 403 (Edge Rule). Test files deleted. The first run found the folder rule inverted (fixed by the user) and the browser cache at 30 days (rule added).

- 2026-11-04 (Wave I follow-up, user ruling via the website: keep D1 `title`, `factualSource`, `rightsEvidence`; lead review): `npm run typecheck` clean; `npm test` 748 passed; all 8 media e2e files 208 passed (`test/media-import.e2e.test.ts` 36). Title (160) and facts source (600) become labelled description lines with whitespace runs collapsed; rights evidence (2400) is kept verbatim in the `media_import` audit detail, not the description; over a limit refuses that entry. Plan wording fixed: the manifest's `own` is not the D1 spelling (`owner`), the website's export maps it; whole-run refusals listed. No API change.

- 2026-11-04 (Wave I, D1 import command, after one independent review and its fixes; no API change): `npm run typecheck` clean; `npm run build` ok; `npm test` 748 passed (34 files); `npm run test:e2e` 884 passed in 31 files, plus `test/roles-grant.e2e.test.ts` 14 passed after the isolation fix below (new `test/media-import.e2e.test.ts`, 32 tests: dry run writes nothing, apply, re-run, a forced claim race that runs the lost-claim path, role revoked or blocked mid-run, path/symlink/size/sha/type/date/description/credit refusals, CLI spawns incl. `--yes` refused with the memory and none stores, and an imported item published end to end after the owner's v1 statement and a licence). Review fixes: the user-ruled audit note restored; blank credit treated as absent; `FOR SHARE` on the in-transaction role re-check; bundle files opened with `O_NOFOLLOW` where available and read with a cap. Admin owners are accepted (`holds()`, ADR-0002), recorded in the plan. Test isolation: the developer `.env` now holds live Bunny settings (T10), so `vitest.e2e.config.ts` strips `BUNNY_*`, `BLOB_STORE` and `TRUST_PROXY` and forces the memory store, and the `roles:grant` CLI tests run the script from the temp directory so it cannot read `.env`. No Bunny contact.

- 2026-11-04 (API 0.19.0, Wave R, after one independent review and its fixes): `npm run typecheck` clean; `npm run db:generate` no changes (0019 has a hand-appended `NOT VALID` on the re-added publishable CHECK, with a SQL comment); `npm run contracts:write` unchanged; `npm test` 748 passed (34 files); `npm run test:e2e` 859 passed (31 files; new `test/media-rights.e2e.test.ts`, `test/migration-0019.e2e.test.ts`; the clock fix 9ab0565 makes content-documents pass at night). The reviewer re-ran drizzle-kit against a scratch copy, matched the 0019 snapshot chain and checked `convalidated = f` on the test database. Review fixes: leading and trailing control characters in a description are now refused, not trimmed away; a test for the eligible case (older published version, newer draft without a statement); test upload helpers no longer force the rights header; openapi wording. Deviation accepted: the publishable CHECK adds `rights_statement IS NOT NULL` (NULL IN (...) would pass a CHECK). Local only; no Bunny contact.

- 2026-11-04 (API 0.18.0, Wave P, after the plan gate (senior-lead, backend-expert) and one independent review): `npm run typecheck` clean; `npm run contracts:write` unchanged; `npm test` 748 passed (34 files); `npm run test:e2e` 826 of 830 passed (29 files; new `test/media-guest.e2e.test.ts`, 16 tests). Failures: the 3 clock-dependent `content-documents` tests (run at about 04:00 UTC, see the 0.17.0 entry) and `media-read` "is strict", whose hand-forged cursor was by chance the canonical cursor of another id (cursors are unsigned by design); that test now checks unparseable and non-canonical cursors and passes (16/16). Review fixes: 503 on the guest route, auth and version-gate exemption wording in openapi and README. Local only; no Bunny contact.

- 2026-11-04 (API 0.17.0, after one independent review; tiny change, no plan gate): `npm run typecheck` clean; `npm run contracts:write` unchanged; `npm test` 748 passed (34 files); `npm run test:e2e` 811 of 814 passed (28 files). New tests in `test/media-versions.e2e.test.ts` (photographer 403 on a `creditRequired` change, stored value a no-op, 404/409 before 403) and `test/media-read.e2e.test.ts` (`?pending=true` set, owner scoping, paging, cursor binding, bad values); four existing tests that had a photographer turn credit off now use an admin. The 3 failures are in `test/content-documents.e2e.test.ts` (`catalogInForce` tests) and are unrelated: they expect no `red-eye-special` award, which is due for a Trip completed 22:00-05:00 local time, and the run was at 03:45 UTC. Clock-dependent test, open follow-up: pin the Trip's completion time in those tests. Local only; no Bunny contact.

- 2026-11-03 (wave T5-T7, after one independent review): fresh test databases; `npm run typecheck` clean; `npm run db:generate` no changes; `npm run contracts:write` unchanged; `npm test` 748 passed (34 files); `npm run test:e2e` 809 passed (28 files; new `test/media-read.e2e.test.ts`, `test/media-public.e2e.test.ts`, link tests in `test/content-items-edit.e2e.test.ts`). The reviewer re-derived Bunny's official token vector (`SecurityKey`, `/300kb.jpg`, 1598024587) with node crypto: it matches `computeCdnToken`. Accepted gap: no test captures logger output to prove the CDN key is never logged (no code path logs config or the key; config errors name variables only). Lead rulings: CDN host and key required in production (so `roles:grant` in production needs them too); no default host until T10; `BUNNY_STORAGE_PREFIX` must stay `backend/` while a CDN is set; any existing media item may be linked to a content item (readers only ever see published versions); the list cursor is opaque but unsigned (grants nothing). Local only; no Bunny contact.

- 2026-11-03 (wave R-d + T4, after one independent review and its fixes): fresh test databases; `npm run typecheck` clean; `npm run db:generate` no changes; `npm test` 742 passed (34 files; `test/typed-email.test.ts` registered, it was not running); `npm run test:e2e` 764 passed (26 files). New: `test/role-block-email.e2e.test.ts`, `test/media-versions.e2e.test.ts` (deterministic lock-queued races via `pg_locks`, including the in-transaction idempotency re-check), `test/migration-0018.e2e.test.ts` (0018 applied over rows seeded at 0017 in every role state). The `[Unhandled] integer out of range` log line is the deliberate overflow test at `test/api.test.ts:863`. Decisions: republish keeps a version's first `published_at`; an edit of a once-published (withdrawn) draft makes version + 1. Local only; MemoryBlobStore; no Bunny contact.

- 2026-11-03 (T3 media upload, after the review fixes): fresh test databases; `npm run typecheck` clean; `npm run db:generate` no changes; `npm test` 738 passed (33 files); `npm run test:e2e` 694 passed (23 files; 29 in `test/media.e2e.test.ts`, including a deterministic lost-race test held by an open pg transaction, a pool-leak check, rate limit before the body, exact-path mount, and database-clock timestamps). Against `MemoryBlobStore` only; no real Bunny contact. ASSUMPTION pinned by a test: a new version starts with `creditRequired = true`.

- 2026-11-03 (R-c `roles:grant` + T0 media contract, after the review fixes): fresh test databases; `npm run typecheck` clean; `npm run db:generate` no changes; `npm test` 738 passed (33 files); `npm run test:e2e` 665 passed (22 files), run twice, both clean. R-c: the script loads the server's own `loadConfig` (production TLS rules, no ssl options in `DATABASE_URL`), prints safe error fields and the parsed host only, refuses unless no active admin exists (checked under the role lock). T0: 9 `x-planned` media operations; PATCH requires `licence` and makes a new draft version when draft == published; the idempotency key is checked before the `revision` fence. Local only; no real Bunny or cloud contact.

- 2026-11-03 (flaky e2e, root cause): `content-items-edit.e2e` "lazy card_key freeze ... still replays" failed once in a full run. Cause: `test/fixtures.ts` `xlsx()` (write-excel-file) stamps the zip with the current time, so the same rows built across a second boundary hash differently and an intended replay became a new import (reproduced deterministically with a 2.1 s pause). Fix (test-only): `xlsx()` memoises by row content (equal rows give byte-identical files, copies returned) and the file reuses its `beforeEach` sheet. After: unit 738/738, e2e 653/653 on a fresh database. R-b + T2 (commits 4786489, 8a759c9): typecheck clean, `db:generate` no changes, unit 738, e2e 653 on fresh databases; reviewed by code-reviewer, findings fixed.

- 2026-11-03 (R-a roles guard, local, before review): `npm run typecheck` clean; `npm test` 699 passed (32 files; includes the concurrently added image-sniff/cdn-signer unit tests); `npm run test:e2e` against a fresh `airplane_games_ra_test` 607 passed (19 files), twice; second `db:generate`: no changes. Not proven: a real (non-emulator) token, the website's calls, any deployed database.

- 2026-11-03 (wave A: A1 item edit/retire/restore, A2 Field Awards sheet import, A3 database clock, A4 shared rate limits, I1 Airport Spotter importer; two independent reviews, all findings fixed): built in worktrees on the E: clone during the H: disk episode, integrated, then pushed. Final run on a freshly migrated `airplane_games_wavea_test`: typecheck clean, `db:generate` reports no schema changes, unit 650/650, e2e 595/595 (119 s), e2e repeated 595/595. Baseline before the wave: 588 unit / 508 e2e. Migrations 0014 (`rate_limit_hits` + `rate_limit_increment`) and 0015 (audit actions) were edited only before any commit (applied only to throwaway test databases, all dropped); the dev database never ran them. The real Airport Spotter sheet and the Unity pack cross-check ran (not skipped). Not verified: the 13 MB Airport Spotter sheet through the HTTP route (exceeds the 5 MB cap; tests use a copy re-saved without photos); any hosted or multi-host deployment of the shared limiter (two Nest apps on one database in e2e only).

- 2026-11-02 (UGS wave: token environment check, demo guard, script fixes; independent review done): a UGS setting with a `demo-` `FIREBASE_PROJECT_ID` is now refused at startup (not for `APP_ENV=test`, whose values are fake). **Found while adding it:** `vitest.e2e.config.ts` loaded `.env`, so e2e runs had the real UGS service account beside the demo project, and the worker autostarts with the real fetcher (2 s tick). The config now deletes every `UGS_*` from `.env`. Whether an earlier run sent anything to real UGS `development` is not known: the test database shows 0 attempts on its queued rows and no pace rows, which is not proof (nothing is logged for a success). Review also fixed: `stop()` in `ugs:check` throws, so the Trip cleanup runs; script diagnostics and stale UNVERIFIED wording. `upid:` in `aud` is reported, not enforced. Not done: Cloud Save delete, `production`, game sign-in. From PowerShell in `H:\Work\TheAviationArcade\Backend`: typecheck and build clean, `npm test` 588/588, `npm run test:e2e` 508/508, `ugs:check` dry run OK, the `stop()` path exercised with a missing token file (no request sent).

- 2026-11-02 (`ugs:check --live`, final run by the user against `development`, output pasted): 18/18. Sign-in through `oidc-firebase`, token verified, Player Auth admin,
  `providerId`, `externalId`, `PUT /v1/me` 201, `PUT /v1/me/ugs-link` 201, Cloud Save copy at version 1 after the link and version 2 after one banked Round, both with
  schemaVersion 3, the owner's uid and `evaluatedAt`. This confirms the Cloud Save read shape. Not proven: a sign-in from the game (the script exchanged the token itself), `production`,
  load or rate limits. The test user now has one player, one link and one abandoned Trip in the dev database.

- 2026-11-02 (`ugs:check --live`, second and third runs, by the user, after fixing the 403 on the dashboard): Player Auth admin answers; `providerId` =
  `oidc-firebase`; `externalId` = Firebase uid; `aud` has `idd`, `envName`, `envId`, `upid` entries and names `UGS_ENVIRONMENT_ID`. Both UNVERIFIED items are settled
  for one player from an exchanged token. Stopped at `PUT /v1/me` because no backend was running, so the link and copy steps are unproven. **Fix:** `verifyUgsToken` now
  requires an environment (from `aud` or top-level `envId`); none is 400 "no environment claim". Typecheck clean; `test/ugs.test.ts` 40/40. E2e and the full suite not run (shared test database, T6 session active).

- 2026-11-02 (`ugs:check --live`, first real UGS contact, run by the user against `development`, output pasted): the Firebase token was accepted by
  `oidc-firebase` (HTTP 200) and the UGS token passed `verifyUgsToken`. Claims seen: aud, exp, iat, idd, iss, jti, nbf, project_id, sign_in_provider, sub,
  token_type, version; `project_id` equals `UGS_PROJECT_ID`; `upid` and `envId` absent. So the project half of UNVERIFIED item 1 holds, but **the
  `envId` check in `verifyUgsToken` never fires on this token: the environment is not enforced at the top-level claim** (the script now reports whether `aud` names it).
  Player Auth admin answered 403, so UNVERIFIED item 2, the link and the Cloud Save copy are all still unproven. Exchanged token, so no game sign-in is proven.

- 2026-11-02 (T5+T6 wave review fixes, implementer's run): from PowerShell in `H:\Work\TheAviationArcade\Backend`. Changes: client-tag removal acknowledgement; draft `history` (editors and discards) copied into the
  publish audit `detail`, no schema change (0013 untouched); `acknowledgeCardRemoval` on a `clipper-cards` publish; publish takes the seed lock; `seedContentDocuments` reports only real inserts;
  `list`/`GET draft` in one REPEATABLE READ snapshot; `ifNoneMatchHits` to `src/common/http-cache.ts`; `Vary: Authorization` on the Logbook; the Logbook "consistent snapshot" e2e rewritten to be deterministic;
  openapi (still 0.11.0, unpublished), README-free, design doc, TASKS rows 5.K and 5.L. New tests: unit (5 in `content-publish.test.ts`), e2e (editors and discards, client-tag acknowledgement x3, publish over an invalid
  newest row, a clipper-cards publish leaving the Logbook ETag unchanged, a publish racing the seed x6 rounds, Card-removal acknowledgement). The race test found a real defect (a publish racing the seed wrote a duplicate of
  v1 as v2), fixed with the seed lock. Results: `npm run typecheck` clean; `npm test` 25 files, 587/587; `npm run db:migrate` up to date; `npm run test:e2e` 13 files, 508/508; `npm run build` clean;
  `npm run db:generate` "No schema changes, nothing to migrate"; `npm run contracts:write` no git diff. `test/logbook.e2e.test.ts` run alone 10 times: 10/10 green (26 tests each). No independent review yet.
- 2026-11-02 (5.1 UGS smoke check prepared, NOT run against UGS): `scripts/ugs-check.mjs`, `npm run ugs:check`. Without `--live` it checks the settings
  and prints the plan; `--live` needs the owner's sign-off, all `UGS_*` values and a Firebase token file. `.env.example` carries the project, environment
  and provider values, commented out. Role facts re-checked in the Unity docs: Player Auth admin needs the API enabled and scope `player_auth.users.get`;
  no page names the role for that scope. Results: `nest build` clean; `node --check` clean; with no settings, and with `--live` and no token file, it exits 1
  with "No request was sent"; with fake settings it prints the plan and exits 0. Unproven: every live step, including the Cloud Save read's `results[]` shape
  (taken from sibling endpoints) and whether the external-token call needs an Authorization header (the doc's sample shows one; sent without).

- 2026-11-02 (T6 admin edit and publish, API 0.11.0, implementer's run, before review): from PowerShell in `H:\Work\TheAviationArcade\Backend` (uppercase H), Postgres up.
  Changes: migration `0013_content_drafts_and_publish` (generated; `db:generate` run twice, the second "No schema changes, nothing to migrate"); `content_drafts`
  table, `content_publish` audit action (`ADMIN_AUDIT_ACTIONS`, `schema.ts`, `test/schema-parity.ts`); `src/content/documents/{drafts,draft-store,content-admin.service,content-admin.controller}.ts`;
  `nextDocumentVersion` in `document-store.ts`; `MAX_TARGET` exported; three error codes; openapi 0.11.0 (five routes, schemas, `VersionConflict` and `InvalidDraft` responses,
  `Error` enum); README, design doc ("T6 as built"), this file; `vitest.config.ts` (+ the unit file); `api.test.ts` route count 22 to 27; the parity test's x-planned test relabelled
  (it checks nothing while nothing is planned). Results: `npm run typecheck` clean; `npm test` 25 files, 582/582 (21 new in `test/content-publish.test.ts`); `npm run db:migrate`
  applied 0013; `npm run test:e2e` 13 files, 501/501 (45 new in `test/content-publish.e2e.test.ts`, one new in `openapi.e2e`); `npm run build` clean; `npm run contracts:write`
  rewrote both files with no git diff. Found by the tests: zod 4's `z.record(z.enum(...))` is exhaustive (every award id required), fixed with `z.partialRecord`; the contract
  schema for the draft with `body` cannot be an `allOf` of a closed object (written out instead). One earlier full e2e run had a failure in T5's
  `logbook.e2e.test.ts` "under concurrent completions ... one tag always names one body" (`expected 1 to be >= 2`, a timing-dependent distinct-tag count); it passed on rerun alone
  and in the final full run, and T6 touches nothing it reads; flagged for the T5/T6 review. Not run: nothing against a cloud; no independent review yet.
- 2026-11-02 (T5 Logbook, API 0.10.0, implementer's run, before review): from PowerShell in `H:\Work\TheAviationArcade\Backend` (Postgres up). Changes:
  migration `0012_logbook_version`; `Step.logbook` in `PlayerBalance`; `logbook: true` on the Round result, `complete` and the lazy completion in
  `POST /v1/trips`; `src/logbook/` (builders, service, controller, module); `CatalogInForce.tagsVersion`; `withTransaction(fn, config?)`;
  openapi 0.10.0 (x-planned removed, `PrivateNoCache`, `If-None-Match`/304 on the route); README, design doc, this file; test fixtures that build
  a `PlayerRow` gained `logbookVersion`. Results: `npm run typecheck` clean; `npm test` 24 files, 561/561; `npm run db:migrate` applied 0012;
  `npm run test:e2e` 12 files, 455/455 (26 in the new `logbook.e2e.test.ts`; the "integer out of range" Nest log line in that run comes from an
  older negative test, not from T5); `npm run build` clean; `npm run db:generate` (second run) "No schema changes, nothing to migrate";
  `npm run contracts:write` no git diff. No independent review yet. The first draft of the Logbook e2e failed on three assertions that expected no
  `ETag` on an error (Express adds a weak tag to every JSON body); fixed to assert that no Logbook tag is present.
- 2026-11-02 (T4 review fixes, implementer's run): from PowerShell in `H:\Work\TheAviationArcade\Backend`. Changes: per-name seed savepoints and skipped
  over-limit Military items (counts in the row note); one memoised "in force" selection (`documentInForce`) for the manifest and `catalogInForce`,
  walking to an older row only on failure; no valid document = retryable 503 `service_unavailable`; the manifest lists what exists and seeds
  only when the table is empty; the re-derivation test reads the catalog at the recorded `catalog_version`; openapi 503 text on `complete` and
  `POST /v1/trips`; docs. Results: `npm run typecheck` clean; `npm test` 23 files, 549/549; `npm run db:migrate` applied, no change to 0011;
  `npm run test:e2e` 11 files, 428/428 (6 new in `content-documents.e2e.test.ts`: over-limit items, only-oversize, savepoint isolation via a failing
  CHECK, empty table at manifest time, bad newest row agreeing in manifest and catalog, memoisation counter; the 503 test replaced the old
  throw test); `npm run build` clean; `npm run db:generate` "No schema changes, nothing to migrate"; `npm run contracts:write` no git diff. No
  independent review of these fixes.

- 2026-11-02 (T4 content documents and manifest, API 0.9.0, implementer's run, before review): from PowerShell in
  `H:\Work\TheAviationArcade\Backend` (uppercase H), Postgres on 5433 up. `npm run db:generate -- --name content_documents` produced
  `0011_content_documents` (trigger appended by hand; a second `db:generate`: "No schema changes, nothing to migrate");
  `npm run typecheck` clean; `npm test` 23 files, 549/549 (new `test/content-documents.test.ts`, 31); `npm run db:migrate` applied 0011 to the dev
  database, then "up to date"; `npm run test:e2e` 11 files, 422/422 (new `test/content-documents.e2e.test.ts`, 33, uses throwaway databases
  `airplane_games_seed_*_test` for fresh vs existing, concurrent seeds, two instances booting at once, and a fresh app whose first import seals
  clipper-cards v1); `npm run build` clean; `npm run contracts:write` rewrote both files with no git diff. Existing tests changed: `api.test.ts`
  (unauthenticated route count 19 to 21 and two path samples), `openapi.e2e` (+1 test: real manifest and documents validate against the spec),
  `schema-parity.ts` (+1 list), `trips.e2e` (one re-derivation test calls `catalogInForce(db)`), `vitest.config.ts` (+ the unit file). The replay and
  re-derivation tests are otherwise unchanged and green. First e2e run found one real defect: the platform test that starts the app on a dead
  database failed because the boot seed was fatal; the seed is now non-fatal with a background retry. Mutation check: removing the key sort from canonical.ts failed 5 unit tests (sorting, jsonb independence, escaping, digest, golden); restored, all green. Not run: nothing
  against a real cloud; no independent review yet. Unproven: behaviour when two instances with different clocks seed (the seed uses only the database
  clock and a lock, no process time).

- 2026-11-02 (B5 Trip-coverage route, API 0.8.0, implementer's run, before review): from PowerShell in
  `H:\Work\TheAviationArcade\Backend` (uppercase H), Postgres up. `npm run typecheck` clean; `npm test` 22 files, 518/518 (new `test/deal-items.test.ts`);
  `npm run test:e2e` 10 files, 388/388 (14 "trip coverage" tests and a 5-test "auth before the trip-coverage body" suite in
  `content.e2e.test.ts`, plus the staff-gate 401/403 loop covers the route; one early run failed only on `api.test.ts` route count
  18, bumped to 19, then green); `npm run build` clean;
  `npm run db:generate`: "No schema changes, nothing to migrate"; `npm run contracts:write` rewrote both files with no git diff.
  Coverage numbers are asserted against `contracts/dealer.v1.json` (military-v1, nearest-ranks entry) for the 31-row fixture sheet and,
  when `../docs/Military Airplane Identifier v1.xlsx` exists, the client's real sheet: all five ranks 10 (they agree). The lower-ranks
  entry (trainee 5) cannot be reached through the route, which always uses the module's own policy. The openapi parity test covers the
  new route and `unknown_item_ids` (it passed). Review fixes: pre-auth body read (junk token 401 and non-staff 403 before the body, no
  token over 16 KB 413, staff up to 160 KB, 413 above), 415 for a non-JSON body. Mutation check: removing `.sort(compareIds)` from
  `ContentService.tripCoverage` made the order test ("one photo, two answer keys", rows rewritten newest-first so a scan returns reverse
  id order; id order gives 3 at every rank, reverse gives 2) fail, the only failure; restored, all green. Not run: nothing against a real cloud; no independent review yet.

- 2026-11-02 (API 0.7.0, user rulings of the day): UGS copy `schemaVersion` 3 with `evaluatedAt` required; the legacy
  "pre-0.6.0 copy" wording and its test are gone (no real copy was ever written; nothing in `src/` reads `schemaVersion`
  from stored rows, it is only written). `evaluatedAt` is the database clock: `withLiveStreak(db, player)` now returns a
  `LivePlayer` and does one query per response (stamp `date_trunc('milliseconds', clock_timestamp())` and the open-segment
  expiry test in one statement), so stamp and judgement are one instant. `progressView(LivePlayer)` and
  `mirrorSnapshot(LivePlayer)` are pure and take the stamp from the row. The mirror worker calls `withLiveStreak` for each row
  (by code; the tick's `now` is no longer used for views). Its test proves the stamp is database time (bracketed by database
  time, and different from the synthetic tick time); it does not exercise two rows. All six Round/Trip writes (`issueRound`,
  `completeRound`, `spendHint`, `openTrip`, `completeTrip`, `abandonTrip`) read `databaseNow(tx)` once after the player lock
  (one extra query each) and use it for every expiry, floor and `issued_at` comparison. A write's `trip` block is judged at that
  instant; its `progress` block is stamped by `withLiveStreak` after COMMIT, a few ms later, so if `expires_at` falls between the two
  the same response can show the segment live in `trip` and `perfectStreak` 0 in `progress` (display-only; order by
  `(version, evaluatedAt)` still holds; found by the independent review 2026-11-02, left as is). Not covered: the process `now` still stamps `PlayerBalance` row timestamps (`updatedAt`, ledger, outbox). Tests: a process
  clock an hour behind cannot extend an expired segment (`issueRound` gives `trip_expired`), and `completeRound`/`spendHint`
  with a process clock 10 s ahead (too_fast still applies) or behind (banks). Residual race (display-only, the server scores from
  the stored streak): the window runs from `databaseNow(tx)` to COMMIT in an issue; if the old expiry falls inside it, a read
  in that window sees 0 and a later one non-zero at one version. Also a read's snapshot precedes its `clock_timestamp()`, so a
  stale read can be stamped later than a fresher read and 0 could win at one version until the next read or banked Round. Closure
  available, not taken: a margin `version` bump on issues in the last seconds. No migration. Verification (PowerShell, cwd `H:\Work\TheAviationArcade\Backend`): typecheck clean;
  `npm test` 21 files, 502/502; `npm run db:migrate` up to date; `npm run test:e2e` 10 files, 369/369; `npm run build` clean;
  `npm run contracts:write` no diff; `npm run db:generate` "No schema changes". Independent review 2026-11-02: no blocking
  defect; removed an unused local in `GET /v1/me/progress` and corrected the wording above. Unproven: no test runs two rows through
  one mirror tick.

- 2026-10-29 (API/interface review fixes, API 0.6.0): completed-Flight replays now pass the returned player through
  withLiveStreak, so an expired Trip reports zero in both progress and trip. Progress and new UGS snapshots add
  evaluatedAt: version orders stored changes; evaluation time orders time-derived views at equal versions. Reads
  stay read-only (the optional-field and legacy-copy wording of this entry is superseded: 0.7.0 makes evaluatedAt required
  and database-clocked, see Decisions 2026-11-02). Trip opening compares all mutable request fields with the stored
  intent (module, localDate, utcOffsetMinutes, contentVersion; flightCount is fixed at ten); changed-body reuse is
  422 idempotency_key_reused before date freshness, and identical retries still work across midnight. New
  test/api-interface-review.e2e.test.ts: 8 cases, including each changed field, concurrent conflicting payloads,
  expired result replay, cross-API/UGS evaluation ordering and First Class expiry. Six initial regression cases
  failed before the fixes. Mutation: removing the contentVersion comparison failed its regression (200 vs 422);
  the implementation was restored byte for byte. Verification from this folder: npm test 21 files, 502/502;
  npm run test:e2e 10 files, 367/367; npm run typecheck and npm run build clean; git diff --check clean. The first
  full e2e pass exposed an old strict UGS field-list assertion; updated it to assert the worker's exact evaluatedAt,
  then reran the full suite green. No migration or cloud call. Consumers retain the original Trip-open body with its key;
  README, OpenAPI and architecture/design notes document the contract. Test counts above are eccc0c7's own (Codex), not
  re-run by the 2026-11-02 session until its entry below.

- 2026-10-29 (T3 complete, implementer's run, before review): from PowerShell in `H:\Work\TheAviationArcade\Backend` (uppercase H),
  Postgres on 5433 up. `npm run db:generate` produced `0010_trip_completion` with only T3's DDL (renamed with `--name`; a second run:
  "No schema changes"); `npm run typecheck` clean; `npm test` 20 files, 443/443; `npm run db:migrate` applied 0010 to the dev database;
  `npm run test:e2e` 9 files, 358/358 (after review fixes: A21-A24 named tests, live-streak replay, linked complete-then-open, fuller re-derivation); `npm run build` clean. Existing tests changed: `trips.e2e` (the three interim `trip_full` tests now
  assert complete-then-open, the full-segment refusals and a late `complete`; the "completed segment is 410" test completes for real),
  `api.test.ts` (unauthenticated route count 17 -> 18; its by-hand closing of a full segment stays, with a new comment),
  `balance-guard` (new rule, allowlist and tests), `schema-parity.ts` (two new CHECK lists), `openapi.e2e` (a complete flow validated
  against the spec). Re-derivation: stored counters, Cards and earned awards equal the rebuild from stored Rounds and segments. No
  cloud call. Local only.

- 2026-10-29 (B4 dealer.v1.json, implementer's run, before review): new `src/rules/dealer-fixture.ts` (frozen pools, case list, `renderDealerJson()`), `test/dealer-cases.ts` (re-export), `contracts/dealer.v1.json` (generated), `scripts/write-contracts.mjs` writes both files, `test/contracts.test.ts` stale check for both (message names `npm run contracts:write`), `contracts/README.md`, 5 tests in `test/dealer.test.ts`. Pools: `military-v1` = the 30 rows of Unity `Resources/ClientContent/military_questions.json` in file order (photoKey = the row's `photoId`, which `PickMilitaryQuestions` dedupes on; level enum names mapped through `RANK_CATALOG`; a test compares it to that file when present on this machine), `identifier-v1` = the 31 commercial rows of `identifier_questions.json` (29 distinct photos), synthetic `thin-trainee`, `duplicate-answers`, `duplicate-photos`, `too-small`. Cases (89): military-v1 every rank x 3 seeds x both policies (30) + empty and non-ASCII seeds at trainee x both policies (4), identifier-v1 lower-ranks every rank x 3 seeds (15), each synthetic pool x both policies x every rank, seed trip-1 (40). Asserted: no blank photoKey, every string passes `dealAnswerKeyIsPortable`, every case replays through `dealTripWithPolicy`. Expected decks come from the dealer, not by hand. Cross-check (scratchpad only, not in the repo): all 89 cases through a verbatim C# copy of Unity's `BuildDeck`/`BuildMilitaryDeck`/`Fnv1a`/`DeckRandom`/`NormalizeAnswer` on .NET 10 and on Unity 6000.5.8f1 Mono: 0 mismatches on each. Verification (PowerShell, cwd `H:\Work\TheAviationArcade\Backend`): `npm run typecheck` clean; `npm test` 21 files / 502 tests; `npm run test:e2e` 9 files / 359 tests; `npm run build` clean; `npm run contracts:write` leaves `catalog.v1.json` unchanged; `npm run db:generate` no schema changes. Local only; Unity's own EditMode run (XU2) not done.

- 2026-10-29 (B3 Trip dealer, implementer's run, before review): new `src/rules/dealer.ts` and `test/dealer.test.ts` (41 tests, added to
  `vitest.config.ts`). Ported by method name from Unity `InProcessMockBackend.cs` (PickQuestions, BuildDeck, Fnv1a, DeckRandom),
  `.Military.cs` (PickMilitaryQuestions, BuildMilitaryDeck) and `MilitaryContent.NormalizeAnswer`. Interpretations: (1) `dealAnswerKey` works per
  UTF-16 unit like C# `char`: astral letters/digits are dropped, `toLowerCase` per unit (no final sigma), U+0130 left unchanged because .NET
  invariant casing keeps it (dotnet/runtime `pal_casing.c`), NFC and NFD differ; Unicode-table versions of Node and .NET/Unity may differ for new
  characters (B4 fixture and Unity's parity test are the check). (2) `dealTrip` deals blank photo keys like Unity; callers use `dealablePool` (as Unity's importer drops them), and `tripCoverage` does. (3) Unsupported Module: `DealNotSupportedError` (ASSUMPTION). (4) `tripCoverage` deals with a fixed seed; the count varies by seed only
  when photo keys collide. (5) The dealer does not sort the pool: callers pass natural id order (`compareIds` lives in `content/`, not `rules/`).
  Named ASSUMPTION tests: higher ranks nearest first with ties to the lower rank, no own-rank cap of 6 for Military, photo-less rows not dealt,
  commercial rule dedupes photos only. Goldens (4 decks) were produced by a separate Python port of the Unity code and match. Equal Card key
  implies equal deal key is asserted on the client's 31 Military rows (skipped when `../docs` is absent). Verification (PowerShell, cwd
  `H:\Work\TheAviationArcade\Backend`): `npm run typecheck` clean; `npm test` 21 files / 486 tests; `npm run test:e2e` 9 files / 359 tests;
  `npm run build` clean; `npm run db:generate` no schema changes. Local only; Unity not run (U2 is the cross-repo authority).

- 2026-10-29 (B2 publish contracts/catalog.v1.json, implementer's run, before review): `renderCatalogJson()` added to `src/rules/catalog.ts` (pure; derived from `RANKS`, `RANK_THRESHOLDS`, `RANK_CATALOG`, `MODULE_CATALOG`, `modulesInTicketOrder()` and the trip constants; `format: 'catalog.v1'`, 2-space, LF, trailing newline). `npm run contracts:write` = `nest build && node scripts/write-contracts.mjs` (bunny-check pattern, no new dependency) writes `contracts/catalog.v1.json`; `contracts/README.md` states the guarantee and versioning (additive only in v1; rename/removal/reorder = `catalog.v2`); `.gitattributes` pins `contracts/*.json` to LF because `core.autocrlf=true` here would otherwise break the byte comparison and consumers' verbatim copies. New `test/contracts.test.ts` (6 tests, added to the `vitest.config.ts` include list): byte-for-byte stale check whose message names `npm run contracts:write`, format stability, unique ids/unity names/slugs, ranks lowest first with trainee 0 and strictly ascending, tickets 1..8 in order, trip 10/6. Seeded drift (400000 -> 200000 in the file) failed the stale test with the message, then restored. From PowerShell in `H:\Work\TheAviationArcade\Backend`, Postgres up: `npm run typecheck` clean; `npm test` 20 files, 440/440; `npm run db:migrate` applied cleanly; `npm run test:e2e` 9 files, 331/331; `npm run build` clean; `npm run db:generate` "No schema changes". No migration, no cloud call. Local only; not committed.

- 2026-10-29 (B1 catalog module, implementer's run): new `src/rules/catalog.ts` (pure): `RANK_CATALOG` (`{unity,name}` per Rank) and
  `MODULE_CATALOG` (`{unity,slug,ticket}` per ModuleId), typed `Record<Rank|ModuleId,...>` so a missing key fails typecheck; re-exports
  `FLIGHTS_PER_TRIP`, adds `MAX_FLIGHTS_AT_OWN_RANK = 6`, `rankDisplayName`, `rankFromDisplayName` (trim, collapse whitespace, case-insensitive;
  miss = `undefined`, as `LEVELS.find` was) and `modulesInTicketOrder`. `RANKS`/`MODULE_IDS` literals untouched. `military.ts` `LEVELS` removed,
  now uses the catalog. `test/catalog.test.ts` (8 tests) added to `vitest.config.ts`. Names and slugs checked against Unity `ModuleRegistry.cs`
  and `FlightRankExtensions.DisplayName` (read only): no differences from the brief. From PowerShell in `H:\Work\TheAviationArcade\Backend`:
  `npm run typecheck` clean; `npm test` 19 files, 434/434 (was 426; +8); `npm run db:migrate` OK; `npm run test:e2e` 9 files, 331/331;
  `npm run build` clean; `npm run db:generate` "No schema changes". `military-mapping.test.ts` unchanged and green. Not committed.

- 2026-10-29 (T2 segments and Rounds, implementer's run, before review): from PowerShell in `H:\Work\TheAviationArcade\Backend`, `docker compose up -d`.
  `npm run db:generate` produced `0009_trips_and_segments` with only T2's DDL (a second run: "No schema changes"); `npm run typecheck` clean;
  `npm test` 18 files, 426/426 (was 407; +16 in `trip-segments.test.ts`, +3 in the balance guard for the new writes rule);
  `npm run db:migrate` applied 0009 to the dev database; `npm run test:e2e` 9 files, 319/319 (was 8 files, 266; +`trips.e2e.test.ts` 53, the
  openapi parity file now serves the two Trip operations, the live-schema parity test covers the new CHECK lists); `npm run build` clean.
  Existing tests changed (assertions kept, setup adapted): `api.test.ts` helper `startRound` now opens a Flight Segment (kept per player and
  module, so Rounds of one test share it and the streak accumulates; a full segment is closed by SQL because completion is T3) and issues with
  `{ tripId }`, `PERFECT_FAST` gained the Flight facts, the "perfect streak" test sends `attempts: 3` with `errorCount: 2` (new rule
  attempts >= errorCount), the module-rejection test now rejects bad modules at `POST /v1/trips` (and the old `{ module }` Round body),
  the unauthenticated-route count is 17 (two Trip routes), "every ModuleId" banks with module-correct facts (a Military item is seeded);
  `ugs.e2e`/`ugs-pacing.e2e` `bankRound` helpers issue through the shared segment helper (`test/trip-helpers.ts`) and send facts;
  `openapi.e2e` replaces the `RoundResultRequest`/`StartRoundRequest` cases with the new schemas, opens a segment first and validates
  `FlightSegmentEnvelope`/`FlightSegmentAbandoned`; `schema-parity.ts` lists the new CHECKs. No cloud call. Local only.

- 2026-10-29 (T1 review fixes): independent review findings H1, M1-M5, L1-L5 and nits fixed in `src/rules/` and the design doc. Go Around "green" kept as any correct Flight but every Go Around test is now `ASSUMPTION A18` (J12 asked) plus a test that 10 hinted correct Flights after a non-full Trip earn it; `Boeing F/A-18 Super Hornet` is not a client correct answer (wrong option in mil-a4) so the sheet has 27 distinct correct answers (verified against the real xlsx with openpyxl and by a vitest that parses it), the spelling moved to the pre-tagged group; Card key normalisation strips Cf characters, folds dashes, treats NEL as whitespace, collapses spaces around `/`; Military keys are `mil:`-prefixed and frozen on the item at first import (design 3.5, A14, A20); `cardKeyFor(module, value, catalog)` returns card / no_card / unknown_aircraft and a commercial key outside the seeded catalog is a 400 `invalid_request` rule for T2/T3 (design 3.2); `effectiveTarget` clamps targets to integers >= 1 and `nearlyThere` never divides by 0; the snapshot test uses `it.skipIf`; unruled readings (Miles completed-only J10, Red-Eye end A19, A10) are `ASSUMPTION` tests; A2 and A13-completed-only are labelled placeholders for the T2/T3 e2e. From PowerShell in `H:\Work\TheAviationArcade\Backend`, `docker compose up -d`: `npm run typecheck` clean; `npm test` 17 files, 407/407 (was 395); `npm run test:e2e` 8 files, 266/266; `npm run build` clean. No migration, no cloud call. Local only.

- 2026-10-29 (T1 pure rules): from PowerShell in `H:\Work\TheAviationArcade\Backend`, `docker compose up -d` (Postgres running).
  `npm run typecheck` clean; `npm test` 17 files, 395/395 (was 15 files, 306: +89 in `trips.test.ts` and `field-awards.test.ts`; first run had one wrong expectation in my own history scenario, fixed);
  `npm run test:e2e` 8 files, 266/266 (unchanged); `npm run build` clean. No migration, no cloud call, no change to built routes. The catalog test also compares title, criteria,
  threshold cell and hidden flag with the Unity snapshot `field-awards.json` when that file exists on the machine. Local only.

- 2026-10-29 (5.C contracts, design only): from PowerShell in `H:\Work\TheAviationArcade\Backend`, `docker compose up -d` (Postgres running).
  `npm run typecheck` clean; `npm test` 15 files, 306/306; `npm run test:e2e` 8 files, 266/266 (`openapi.e2e.test.ts` 9 → 15: planned operations not
  registered and 404 `not_found`, planned-only codes = `x-planned-enum`, planned request bodies strict, manifest keeps Unity's `ManifestWire`/`ModuleWire`
  fields, 28 Field Award ids, planned response samples; the result route accepts and ignores `Idempotency-Key`); `npm run build` clean. Mutation checks:
  removing `x-planned` from `GET /v1/me/logbook` failed the route-parity test; removing `local_date_mismatch` from `x-planned-enum` failed the
  planned-codes test (both restored). No `src/` change, no migration, nothing committed. Local only.

- 2026-10-29 (S7, shared UGS budget and write interval; D-4, C3): from PowerShell in `H:\Work\TheAviationArcade\Backend` with Postgres up.
  Before editing `schema.ts`, `drizzle-kit generate` reported "No schema changes"; after, it generated `0008_ugs_budget_and_pace` with only the two
  tables, the CHECK and the FK; a second `drizzle-kit generate` afterwards: "No schema changes". `npm run typecheck` clean; `npm test` 15 files, 296/296;
  `npm run db:migrate` applied 0008 to the dev database; `npm run test:e2e` 8 files, 250/250 (new `ugs-pacing.e2e.test.ts` 20 tests, incl. the Postgres run of the
  budget contract); `npm run build` clean. Mutation check: pointing worker B at a different budget row in the shared-budget test failed it with
  "expected 20 to be 10" (restored). The one "integer out of range" error line in the e2e output is `api.test.ts`'s deliberate overflow test, as before.
  Local only: no cloud calls, nothing contacts UGS.
- 2026-10-29 (S7 independent-review fixes): from PowerShell in `H:\Work\TheAviationArcade\Backend`. 0008 regenerated: rolled back in `airplane_games` and
  `airplane_games_test` (dropped `ugs_mirror_pace` and `ugs_budget`, deleted the `drizzle.__drizzle_migrations` row for 0008 in both), deleted the old
  0008 file and snapshot, restored the journal, edited `schema.ts` (`ugs_mirror_outbox.urgent`), `npm run db:generate -- --name ugs_budget_and_pace`
  (same tag, two tables + FK + `ADD COLUMN "urgent" boolean DEFAULT false NOT NULL`), `npm run db:migrate` applied it to dev; the test DB migrates in global setup;
  a second `db:generate`: "No schema changes". `npm run typecheck` clean; `npm test` 15 files, 306/306; `npm run test:e2e` 8 files, 260/260 (`ugs-pacing.e2e.test.ts`
  30 tests: re-link while waiting, re-link during write, urgent during write, plain change during write, database-time budget x4, idle tick); `npm run build` clean.
  Mutation check: replacing `LEAST(...)` with the old `due_at` in the enqueue conflict failed the re-link test and the dueNow test (restored). Local only.

- 2026-10-29 (S5 schema parity): typecheck clean; `npm test` 251/251 (14 files, incl. 7 new parity tests); `npm run test:e2e` 229/229 (7 files, incl. the live `pg_get_constraintdef` check); `npm run build` clean. Seeded mismatch: removing 'round_spend' from `hint_ledger_kind_check` in `schema.ts` failed the unit test with a diff naming the constraint and the missing value (restored afterwards). The first e2e run found Postgres stores a one-value IN as `= 'x'::text` (admin_audit), not `= ANY`; the filter now covers both. Local only.

- 2026-10-29 (S4, pure `bankRound`): from PowerShell in `H:\Work\TheAviationArcade\Backend` with Postgres up:
  `npm run typecheck` clean; `npm test` 13 files, 244/244 (`rules.test.ts` 23 → 37 tests: isPleasureCruise,
  hasFirstClassPass, bankRound branches; the rest of the +26 since the S3 log came with S3's review fixes and the uid
  change); `npm run test:e2e` 6 files, 228/228, unchanged tests; `npm run build` clean. Independent Opus review: pure
  refactor, a differential run of HEAD vs new over 241,920 input combinations (rank boundaries, streaks, pass expiry
  at ±1 ms, hints paid/claimed, time fractions, Pleasure Cruise) found 0 differences; fixed its nits (test title,
  `ASSUMPTION:` prefix on two server rulings not in points-progression.md). Local only.
- 2026-10-29 (S3, PlayerBalance owns player lifecycle and the UGS link): from PowerShell in
  `H:\Work\TheAviationArcade\Backend` with Postgres up: `npm run typecheck` clean; `npm test` 13 files, 218/218;
  `npm run test:e2e` 6 files, 226/226 (new: open() under 6 concurrent calls = one starter row, erase() linked / unlinked /
  missing, linkUgs first / different / same / stale-holder / held / no_player / opposite moves in parallel, rollback of the
  enqueue); `npm run build` clean. Changed ugs.e2e expectations: a re-link to a different UGS player now bumps `version`
  by one and enqueues at it; a stale-holder move bumps the caller to 2 and leaves the holder. Not independently
  reviewed. Local only, no UGS or cloud call.
- 2026-10-29 (S2 independent review + fixes): Opus review found one regression — a refused spend (the
  `InsufficientBalance` sentinel) made `withTransaction` destroy a healthy pooled connection, so a client tapping a
  spend with no funds churned the pool. Fixed with `ExpectedRollback` (connection kept after a successful ROLLBACK),
  proved by a pool test that fails without the fix (0 vs 1 connection). Also: funds checked before any ledger insert
  (a refusal can't be masked by a UNIQUE violation), exhaustive outcome mapping in setActiveRank, a test that profile +
  balance in one step bump the version once. My run: typecheck clean, `npm test` 211/211, `npm run test:e2e` 218/218,
  `npm run build` OK. Local only.
- 2026-10-29 (S2 `PlayerBalance`, implementer's run, before the review): from PowerShell at
  `H:\Work\TheAviationArcade\Backend`: `npm run typecheck` clean, `npm test` 211/211 (12 files), `npm run test:e2e`
  216/216 (6 files; was 202, +12 `test/player-balance.e2e.test.ts` at the `PlayerBalance` interface, +2 in
  `api.test.ts`: progress `version` and Active Rank bump, an unfinished Round bumps the version once), `npm run build`
  OK. `ugs.e2e` 'Active Rank change' test rewritten from "version kept" to "bumps and enqueues". openapi parity test
  green with `Progress.version`. No schema.ts change beyond a comment, so no `db:generate`, no migration. Local only.

- 2026-10-29 (5.1 independent review + fixes): Opus review (read-only) found no missing enqueue and a sound
  single-instance design; fixed: Player Auth budget exhaustion by one player (shortcut for the recorded link, 5/h per
  principal, 12/min process-wide), copy surviving deletion/re-link with several instances (deletion due after lease +
  timeout), generation ABA after lease expiry (sequence generation + `claim_id`, migration 0007, lease 260 s), stale
  link holder blocking forever (link moves when UGS no longer lists the holder), config all-or-none, credentials
  401/403 global pause, capped 4xx retries, backlog logging, Retry-After decimals, response bodies cancelled. Deferred
  by plan: shared cross-instance budget (S7), per-player write interval (S6/S7), `version` bump on Active Rank (D-1).
- 2026-10-29 (5.0 independent review + fixes): Opus review (read-only) reproduced a 2.7 KB xlsx (one cell at
  `XFD1048576`) OOM-killing node, because `read-excel-file` densifies sparse sheets past the zip-bomb guard. Fixed with a
  cell-reference scan before parsing (tests at XFD1048576 / ZZ100000, < 3 s, < 100 MB). Also fixed: admin exports could
  blank or duplicate natural keys; 5 MB body read before auth; a dry run that the apply silently replayed (replay now
  only for the module's latest import); Bunny refusals as 500; ids past the `mil-aNNNNNN` range; imports parking pooled
  connections on the advisory lock (now try-lock, 409 `import_in_progress`). My run after both fix rounds: typecheck
  clean, `npm test` 211/211, `npm run db:migrate` applied 0007, `npm run test:e2e` 201/201, `npm run build` OK. Local only;
  UGS and Bunny never contacted.

- 2026-10-28 (5.0 import semantics follow-up, Q1-Q9 + confirm-before-overwrite, implementer's run, not yet independently
  reviewed): from PowerShell at `H:\Work\TheAviationArcade\Backend`: `npm run typecheck` clean, `npm test` 167/167
  (11 files), `npm run db:migrate` applied 0005 to local Postgres, `npm run test:e2e` 152/152 (4 files),
  `npm run build` OK. New coverage: first import, re-import unchanged, row inserted mid-sheet keeps ids, changed answer
  -> diff + confirm required, stale/foreign confirm -> 409 `plan_changed`, retire + reappear, admin export never retires
  and ignores `Status`, duplicate/missing file name errors, replay before confirm. The real client file re-planned
  against its own first import is 31 unchanged (unit test, skipped if `../docs` is absent). Not verified: real Bunny,
  a real staff token, behaviour on a database that already holds production-size content.

- 2026-10-28 (5.0 Admin content store, implementer's run, before independent review): `npm run typecheck`
  clean, `npm test` 149/149 (11 files), `npm run db:migrate` applied 0004 to local Postgres, `npm run test:e2e`
  140/140 (4 files), `npm run build` OK. Real client file `../docs/Military Airplane Identifier v1.xlsx` parses
  to 31 items (`mil-a1`..`mil-a31`, `mil-a5` = Boeing C-17), rows 35-36 skipped with a warning. A 60 MB-inflating
  zip fixture is refused in well under 5 s. Library pins: `read-excel-file` 9.3.12 (not 9.3.10: its CHANGELOG
  lists 9.3.12 as a fix for a crash on valid xlsx files whose `<sheetData/>` is not near the start of the sheet
  XML; 9.3.11 was an incorrectly published release; 9.3.13 is 1 day old), `write-excel-file` 4.1.1,
  `aws4fetch` 1.0.20, `fflate` 0.8.3 (what `read-excel-file` resolves), `express` 5.2.1 (what Nest resolves;
  made a direct pin for the route-scoped raw parser). Not verified: any request to the real Bunny zone (never
  contacted; `npm run bunny:check` not run), a real signed-in staff token (emulator tokens only), Excel/LibreOffice
  opening the exported file by eye, a populated production-size sheet (5,000 rows). Local only.

- 2026-10-28 (3.1 Miles ledger + hint bank): implemented by a Sonnet subagent; independent Opus review found
  no double debit/credit, race or leak (lock order player→round everywhere; replay checked before funds;
  keys scoped per player; backfill verified on a populated scratch DB: miles 300/300, hints 5/5). Fixed from
  the review: the hint route accepted any body (now strict, 400 in the contract); an openapi test set Miles
  without a ledger row. Logged: stop-the-world deploy for 0003, starter re-grant after deletion (ASSUMPTION
  test, question 7), 409-then-reuse of a key buys later (documented: new key per attempt). My run:
  typecheck clean, `npm test` 94/94, `npm run db:migrate` applied 0003, `npm run test:e2e` 108/108,
  `npm run build` OK. Vitest must run from an uppercase `H:` cwd (PowerShell); Git Bash `h:` fails to find
  the runner. Local only.

- 2026-10-28 (Military module ID): `npm run typecheck` clean, `npm test` 91/91, `npm run db:migrate`
  applied 0002 to local Postgres, `npm run test:e2e` 77/77 (new: a Round issued and banked for every module
  ID; the old `military-identifier` is 400). Migration generated by drizzle-kit plus a hand-added `UPDATE` of
  old rows between the drop and re-add of the check. Local only.

- 2026-11-17 (local API docs): Swagger UI for `docs/openapi.yaml` at `/docs`, local only (`API_DOCS`; default on for
  `APP_ENV=local` + loopback `HOST`, refused with `true` in production). `src/platform/api-docs.ts` is an `app.use` middleware
  (no Nest route, not throttled, logged as "(unmatched)") answering six exact GET/HEAD paths; `swagger-ui-dist` 5.34.1 is a
  devDependency resolved only when docs are on; `scarfSettings.enabled=false` in package.json. API 0.27.2 (first server `/`).
  Verification: `npm run typecheck` clean, `npm test` 1194/1194 (47 files), `npm run test:e2e` 1277/1277 (49 files; new
  `test/api-docs.e2e.test.ts` 26 tests), `npm run build` OK. `npm audit`: 8 (6 moderate, 2 high), the same 8 without the change
  (none from swagger-ui-dist). Lead, after the review fixes (README wording, IPv6 log URL, spec path via `repoRoot()`, 0.27.2
  changelog): typecheck clean, `config.test.ts` 77/77, `api-docs.e2e` + `openapi.e2e` 51/51, build OK; `node dist/main.js` with
  the local `.env` served all six paths (200, right types, global CSP unchanged, `/docs/index.html` 404 envelope); the bundle's
  only `new Function` is webpack's globalThis fallback. NOT done: a real-browser render and an authorized "Try it out" (the
  browser extension was not connected).

- 2026-11-17 (API docs on dev, user ruling; API 0.27.3): Swagger UI is also served on the hosted dev backend at
  `https://dev.api.playairplanegames.com/api/docs/`, OPEN (no password). Gate in `loadConfig`: `API_DOCS=true` with
  `APP_ENV=production` is refused unless `devDatabaseRefusal(databaseNameOf(DATABASE_URL), true) === null` (the `DEV_DEMO_WAIVER`
  helper: name ends `_dev`, never `_prod`/none) AND `HOST` is loopback; the error names the variable only; default unchanged
  (unset = off in production); no test-suite exemption. `swagger-ui-dist` 5.34.1 moved to `dependencies` (survives
  `npm prune --omit=dev`; lockfile entries lost `"dev": true`; `scarfSettings` kept). The page is at `/docs/` only: `/docs` is a
  302 with relative `Location: docs/` (resolves to `/api/docs/` behind the proxy), all page references and `init.js`'s
  `url: "openapi.yaml"` are relative, `servers[0].url` is `..`. Unthrottled by ruling (static buffers). `main.ts` logs `/docs/`,
  or the dev-database note in production. Dev note: dev shares the Firebase project with production, so a pasted token is a real
  account token acting on dev data. Verification: `npm run typecheck` clean, `npm test` 1197/1197 (47 files), `npm run test:e2e` 1281/1281 (49 files), `npm run build` OK (all from PowerShell). Not verified: a real browser render, a live dev deploy or the nginx prefix (only URL resolution is asserted in tests).
  OPEN (post-deploy smoke, not done): add `API_DOCS=true` to the dev `.env`, redeploy, open `/api/docs/`, Try it out
  `GET /v1/health`: the request URL must be `https://dev.api.playairplanegames.com/api/v1/health` and the answer 200.

- 2026-11-16 (dev-demo waiver; plan [plans/dev-licence-waiver.md](plans/dev-licence-waiver.md), rulings in Decisions): API 0.27.1
  (descriptions only: a published version, ImageRef or Plane of the Day feature may carry `licenceName: null`; no field added,
  `contracts/` unchanged), migration `0026_dev_demo_waiver` (column `media_versions.licence_waiver`, its two CHECKs, the
  publishable CHECK re-added NOT VALID with "licence or waiver"; it runs on prod too, where only the startup guard keeps waived
  rows out). Shared guard `src/config/dev-database.ts` (config loader and seed). Gate: senior-lead, backend-expert (both
  "approve with changes", folded into §G); code-reviewer "ship after fixes" (fixed: the seed's credit note no longer claims a
  waiver for an already uploaded photo; `DEV_DEMO_WAIVER` dropped from the e2e environment). Verified on a fresh
  `airplane_games_waiver2_test`: typecheck clean, `npm test` 47 files / 1189, `npm run test:e2e` 48 files / 1250 (before the two
  review fixes; after them `demo-seed` + `dev-demo-waiver` e2e 41/41), `db:generate` no changes. Not verified: the dev server
  with the switch on, the Admin's own pre-checks (website side). 2026-11-17 follow-up review (approve; nits fixed): the plan's
  "Putting the rule back" / "Still open" sections brought up to §G, `publishErrors`' waiver parameter renamed (it shadowed the
  Identifier answer list); typecheck clean, `editorial-rules` 43/43. Still to re-run: the full e2e suite after the review fixes.

- 2026-11-16 (wave E4: Aircraft Identifier import I3, operator photographer grant, dev demo seed; plan
  [plans/demo-seed.md](plans/demo-seed.md), brief `../website/docs/briefs/backend-firebase-project-and-demo-seed.md`): API
  0.27.0, migration `0025_demo_seed_import_source`. **I3:** module `identifier` importable on the existing content routes;
  planner `keyIsId` mode (ids from the sheet: corrected file stem `ai-a<N>`, `-<k>` for the k-th kept question on one photo);
  Unity's two fix kinds and its leave-out rule reproduced, so the client's 2026-09-28 sheet gives Unity's 31 ids (cross-checked
  against `identifier_questions.json`). **S3:** `RoleStore.grantPhotographer`, operator only, from no row or `pending` only
  (ADR-0002 follow-up 2026-11-16). **S4:** `npm run demo:seed-content` (dry run by default, `--yes` applies): roles, Military and
  Identifier sheets through `ContentService`, 66 photos as `unverified` drafts under the staff photographer with an operator
  writer (`media_imports` source `demo-seed`, credit and licence set at insert), links, Plane of the Day drafts only once their
  photo is published. Refuses a `demo-` project, a `_prod` database, `APP_ENV=production` unless the database ends `_dev`, `--yes`
  without Bunny or with `DEMO_ACCOUNT_UID` unset, the demo account, another project's principal. Never overwrites a staff change
  (a module whose stored content differs is refused; links, credits and preparations staff touched are left alone). Gate:
  senior-lead, backend-expert, game-domain-expert ("approve with changes", all folded into plan §G); code-reviewer "ship after
  fixes" (all fixed: no photo upload after a failed content step, Military credit from the sheet, preparation guard, a nameless
  database refused, blank Identifier file name refused, shared `findClaim`). Verified on a fresh `airplane_games_wave_e4_test`:
  typecheck clean, `npm test` 47 files / 1179, `npm run test:e2e` 46 files / 1236 (real client files ran, not skipped);
  `db:generate` no changes; CLI dry run on the real folders exit 0 (2 roles, 31 Military creates, 66 photos, 61 links, 5 Plane of
  the Day waiting). **Not verified:** any run on the dev database or Bunny (user sign-off; plan §G run paths), the website desks
  reading `identifier` items, a real sign-in from the new project. Open (user/client): licence of the Identifier and Plane of the
  Day photos, a factual source per Plane of the Day entry, two questions on one photo cannot share a release (M-ID prerequisite).

- 2026-11-16 (Firebase project switch, ruling 2026-11-16): `airplane-games-9fe1e` replaces the retired
  `airplane-games-auth-20261022` in `.env.example`, `CLAUDE.md`, README (configuration table, first-admin step) and
  `docs/setup/store-credentials.md`. Tests that used the old id as "a real project" now use the new one; `role-accounts` and
  `role-requests` keep the old id as "another project", and a new `firebase.test.ts` case shows a token from the old project is
  refused. Old principals are left as they are (never re-keyed). Verified: unit 195/195 for the five touched files, e2e 57/57
  (`store-products`, `role-requests`); `node dist/main.js` with `FIREBASE_PROJECT_ID=airplane-games-9fe1e`,
  `ALLOW_EMULATOR_TOKENS=false`: `/v1/health/ready` 200, a garbage token and an unsigned `alg:none` token for the new project both
  401. Not verified: a real signed-in token from the new project (needs an account there), the UGS `oidc-firebase` provider change
  and `ugs:check --live` (the user's dashboard step), the dev server's env file.

- 2026-10-27 (real Firebase project, local): `node dist/main.js` with
  `FIREBASE_PROJECT_ID=airplane-games-auth-20261022`, `ALLOW_EMULATOR_TOKENS=false`: boots, `/ready` 200,
  securetoken JWKS reachable (200), garbage token 401, unsigned `alg:none` token for that project 401. Not
  verified: a real signed-in token (needs an account in the cloud project). No code change.

- 2026-10-27 (Phase 1): implemented by subagents, independent Opus review (3 real defects: shutdown hung
  on keep-alive sockets; `DATABASE_URL` could bypass the SSL rules; readiness flipped as the listener
  closed; plus 9 smaller items), all fixed and re-tested. My run: typecheck and `nest build` clean,
  `npm test` 91/91, `npm run test:e2e` 76/76 (api, platform, openapi parity), `docker build` OK, no
  secrets or `.env` staged. Drift check: renaming a route or a rank in `docs/openapi.yaml` fails the
  parity test. Not verified: TLS Postgres handshake, a real load balancer, SIGTERM to a live container
  with a request in flight (tested through `drain()`), production timing defaults. Local only.

- 2026-10-27 (review fixes): typecheck and `nest build` clean; `npm test` 70/70; `npm run test:e2e`
  47/47 (incl. deterministic player-lock tests via a second connection, concurrent `PUT /v1/me` → one
  201, issue/result storm, 413/415, Bearer variants, every route 401 without a token). Implementer
  verified `APP_ENV=production` refuses emulator tokens and demo projects. Local only.

- 2026-10-27 (NestJS + Postgres): in the repo after a clean `npm ci` — typecheck clean, `nest build`
  clean, `npm test` 42/42 (rules + tokens), `npm run test:e2e` 28/28 against Postgres 18.4 in Docker
  (all ported API tests + request-id, malformed JSON, unknown route; 3× concurrent same-Round submit over
  real sockets → exactly one banked). Implementer smoke test of `node dist/main.js`: health 200, no token
  401, `PUT /v1/me` 201, too-fast 429 + `Retry-After`, banked 70/70 after 3 s, replay true. Local only.

- 2026-10-27 (Worker slice, superseded): typecheck clean; 66/66 tests in workerd against local D1;
  `wrangler dev` smoke test passed. Local evidence only; nothing deployed.
