# Plan: Wave B, server-dealt Trips (Military first), API 0.46.0 / migration 0041

Status: **approved with changes** (gate 2026-12-08: senior-lead, backend-expert and game-domain-expert, all approve with changes). **§0 overrides
anything below that it contradicts.**

**Inputs**
- The Unity brief `../../docs/briefs/wave-b-server-dealt-trips-2026-12-08.md`, re-read after Unity's update.
- `docs/design/releases-and-dealing.md`.
- `docs/plans/dealer-v2.md` and `docs/plans/code-search.md`.

**Numbering**
- Baseline: 0.44.0 / 0039.
- T26 takes 0.45.0 / 0040.
- This wave takes **0.46.0 / 0041**.
- T14 moves to 0.47.0 / 0042.

**Order** (user, through the design-docs session): T26, then Wave B, then T14.

## 0. Gate fixes (2026-12-08, binding)

**Preconditions**
- **P1** T26 is committed and pushed, and `db:generate` is clean, before M1b starts. The two waves share `openapi.yaml`, `schema.ts`,
  `enums.ts`, the journal, `api.test.ts` and `openapi.e2e`.
- **P2** Unity tolerance is verified: `UnityHttpApiClient.cs:29` sets `MissingMemberHandling.Ignore`, so the extra response fields are safe
  for 0.39.0.

**Dealing**
- **F1 `deal_rule` (as built in M1a).** Only `capped-distinct-answer` releases are delivered.
  - A release from before 0.37.0 keeps `nearest-ranks`, which no longer has a dealer. Such a release is not eligible
    (`isDeliverableDealRule`): the server stays in client mode, and staff re-upload the release to deliver it.
  - `dealReleaseDeck` throws on `nearest-ranks`.
  - e2e: an active `nearest-ranks` release gives client mode.
- **F2 No deck can be dealt.** Upload already checks coverage at every rank, so an empty deal is an invariant breach. Throw, which rolls back
  the whole transaction including the Trip insert, and answer 503. A Trip is never left without a deck, and the server never falls silently
  to client mode.
- **F3 Which release is active.**
  - Take the newest activation row per module first (`pointerOf`, by `sequence desc`). It counts only if **that row's** `created_at >=
    RELEASE_DELIVERY_SINCE`.
  - Consequences: a deactivate or rollback after `since` gives client mode. A restore made after `since` is a deliberate staff act, so it is
    honoured even if it points at an older release.
  - e2e cases: activate then deactivate gives client mode; activate A before `since`, activate B after, then restore, gives A.
- **F4 One eligibility function.** `readActiveRelease(db, since)` is the single function that both the manifest and `openTrip` call,
  behind the same switch.
  - The manifest recipe's `modules[].contentVersion` is the string or null, and `recipe.v` stays 1, so the bytes are identical with the
    switch off.
  - A client holding a stale manifest (`MANIFEST_CACHE_CONTROL`) gets 409 and refetches; that is the intended flow.
  - Test that the manifest version and ETag change on activate and restore, and stay unchanged with the switch off.
  - `generatedAtUtc` does not move on activation, which is harmless.
- **F5 One release object per request.** `openTrip` applies the check only when the module is Military and delivery is on. It passes the
  same release object from the check into the deal, with no re-read.
  - When the manifest value is null, the client sends "bundled" and gets client mode, because no eligible release exists.
  - A 0.39.0 client that sends "bundled" while a release is active gets 409 and cannot open a Military Trip. That is why delivery stays
    dev-only (U-1).

**Storage**
- **F6 Migration 0041.** Only widen the `trip_decks` format CHECK to include `choice.v1`. Drop the `release_version` and `content_version`
  columns: `trips.content_version` already holds the echoed value, which equals the active one on a dealt Trip.
  - Update `test/schema-parity.ts` and `migration-0030.e2e`.
  - The 0030 trigger is unaffected by the column change.
- **F7 `contentVersion` is computed, not snapshotted.** This departs from the R3 note's `content_release_snapshots`.
  - The memo is in-process only.
  - Release rows are insert-only, so a correction is a new release, and that gives a new version.
  - The recipe is pinned by a test.
  - Record the departure in the design §9 R3 row.
- **F8 Links.** Query `media_versions` by `(mediaId, version)` pairs, not by `inArray(mediaId)`.
  - Released versions are FK-pinned and never deleted.
  - Rule: blobs of released versions are never purged from Bunny.
  - Test a withdrawn media item: the replay still mints its link.

**Rounds and Cards**
- **F9 Identity on a dealt Round.** In `rounds.service.ts`:
  - substitute `aircraftKey = deck.itemId` **before** `checkFlightFacts`; a present, different `aircraftKey` is 400;
  - persist `rounds.aircraft_key` as the deck's `itemId`;
  - **skip `militaryKeyOf`** on a dealt Round (it writes `content_items`) and use `deck.cardKey`; null means no Card, with no fallback;
  - read `trip_decks` only for Military.
  - Tests:
    - a dealt Round writes nothing to `content_items`;
    - a client-mode Round and a dealt Round on the same item give the same Card key;
    - `mil-a33` (C-130) and `mil-a12` share an answer, so they give one Card.
- **F10 Where `cardKey` comes from.** It is the release item's frozen value: `mil:` plus the normalised answer (design §… line 305). Only the
  two Identifier modules carry Cards; Tail and ATC store null.
- **F11 The WB-6 bounds are ASSUMPTION tests.** `ASSUMPTION: choice Flight errorCount <= 3` and `ASSUMPTION: choice Flight attempts <= 4`.
  The basis is a 4-option Flight: 3 wrong taps plus the right one. Hints and second attempts do not add taps (`field-award-catalog.ts:61,74`).
  **Built (local) 2026-12-09, API 0.49.0 ([dealt-picks](dealt-picks.md) G1): a dealt Round with `picks` uses the derived bounds table; the two ASSUMPTION bounds above stay for v1-only bodies.**
  **Confirmed by Unity 2026-12-08** (`IdentifierRound.cs:157-175`, `OnlineIdentifierSession.cs:494-497`):
  - only distinct wrong picks count, and the third ends the Flight as a miss;
  - attempts = errorCount + (finished ? 1 : 0), so attempts ≤ 3 in practice.
  Keep the ≤ 4 bound; never set it below 3.
- **U-5 (user, 2026-12-08)** The local stack for Unity uploads the 32 client Military photos to the Bunny zone in `Backend/.env`, signed off
  by the user. Hosted dev is not touched.

**Config and contract**
- **F12 Config.**
  - Drop the "production without a CDN" refusal: `config.module.ts:529-531` already refuses that.
  - Follow `DEAL_FROM_ITEMS` (`:576-582`): value-free messages, allowed in every `APP_ENV`, de-duplicated.
  - `RELEASE_DELIVERY_SINCE` is an ISO instant, invalid values are refused, and it is required when the list is set.
  - The README and U-1 say that turning the switch on needs a fresh activation after sign-off (the R3 note).
- **F13 Vocabulary.** The contract, changelog and Unity reply state the mapping: a backend **Round** is a Unity **Flight**, and a backend
  **Flight Segment** is a **Trip** (ADR-0007). `flights[]` is the deck of the Trip's ten Rounds.
- **F14 The module table lists dealing slices, not the 8 modules.** Runway Identifier stays parked.

**Content (corrects WB-7)**
- **F15 The canonical sheet is the 11-24 file: 33 rows, 32 used.**
  - `mil-a7` (B-1B) is excluded until Josh sends a B-1B photo; the sheet shows a C-17 photo on it.
  - The set adds `mil-a32` (Black Hawk) and `mil-a33` (C-130). The C-17 has a photo.
  - Q10/C14 is the C-130J/HC-130J Card mapping only.
  - The photo count is 32.
  - Hosted dev stays on the 10-26 content (ruling 12-02), so any release built there must leave `mil-a7` out.
  - The Trainee pool is 7. Add a dealing case using the real pool counts.

**Process**
- **F16 Slices.**
  - `openapi.e2e` parity is red between M1b and M1d. The wave review and the full checks run after M1d.
  - M1e: the lead writes the WB-5 lines (R-1, R-7, §4.2); Haiku does the mechanical rows only.
- **F17 Messages to Unity.** Confirm the choice-Flight attempt cap (F11). Add the timer question (U-2) and the B-1B photo to
  `CLIENT_CONTENT_IMPORT.md`; Unity edits that file, not us.

## 1. Decisions

| # | Decision | Why |
|---|---|---|
| D-1 | **WB-5, user ruling 2026-12-08, "Whole deck at open".** `POST /v1/trips` returns all ten Flights and their answers for every module, as R-6 does for Code Search. R-1's one-Flight-per-Round reveal is withdrawn. This reverses the 2026-11-03 "one Flight revealed at a time" wording for Military. | User ruling. Unity's `CreateAsync` needs the whole deck. |
| D-2 | **`IssuedRound.flight` is never added.** It was never in the contract: `IssuedRound` (openapi.yaml ~7668, `rounds.service.ts:41-50`) keeps its 7 fields. No deprecation is needed and nothing fills it. | A second copy of the answer on the Round would be a second source of truth. |
| D-3 | **The deck is stored in `trip_decks`** (0030), with a new format `choice.v1`. `trips.deal_mode` is not added: a deck row means `dealt`. | Smallest change. The lock and Logbook paths and Code Search stay untouched. This supersedes the design's 0018 columns. |
| D-4 | **The release content comes from Postgres rows** (`content_release_items`, insert-only), never from Bunny. `contentVersion` is computed as `r<version>-` plus the first 12 hex characters of the sha256 of the canonical header and rows, memoised per (module, version). No snapshot table is added. | Design §1.2. The rows are immutable. |
| D-5 | **Delivery is gated.** `DEAL_FROM_RELEASES` is a comma list that accepts only `aircraft-identifier-military`; the default is empty. `RELEASE_DELIVERY_SINCE` is an ISO instant, required when the list is set. Only activations with `created_at >= since` count. | Design §3: R3 must not honour activations made before delivery. The pattern follows `DEAL_FROM_ITEMS`. |
| D-6 | **v1 facts are accepted on a dealt Military Round** (WB-6). `picks` and the strict check come in S-picks. This departs from design §4.3; the departure is recorded in the design doc. **Built (local) 2026-12-09, API 0.49.0 ([dealt-picks](dealt-picks.md)): `picks` and the derived check are in; v1-only bodies stay accepted until `DEALT_PICKS_REQUIRED` is on.** | See WB-6. |
| D-7 | Dealing uses the existing `dealTripWithPolicy` (`capped-distinct-answer`), with `trips.rank` and seed `tripId`. **`src/rules/` and `contracts/dealer.v2.json` are unchanged.** | No Unity parity work. |

## 2. Answers to WB-1 .. WB-7

**WB-1 Timers: none from the server for choice, photo-choice and matching Flights. Unity keeps its `TripProfiles` clocks.**
- There is no client ruling on timers (design §0, `releases-and-dealing.md:25`). Code Search has one (2026-11-19).
- `MIN_ROUND_MS` is provisional.
- An optional `durationSeconds` is reserved on photo-choice and matching Flights and stays omitted until Josh rules.
- Military and Identifier Flights have no duration field.

**WB-2 Photo form and credit: the full existing `ImageRef`, plus a flat `credit`.**
- `ImageRef` comes from `image-ref.ts`, the same object as `GET /v1/media`. The older `{sha256, url}` subset in §4.2 pre-dates it.
- `credit` is `content_release_items.credit`, frozen at the release's media version, or null.
- The deal builds the `ImageRef` for the frozen `(mediaId, mediaVersion)`, never for `publishedVersion`.

**WB-3 Null or expiring URLs**
- `url` is null with `reason: cdn_not_configured` only when no CDN is configured.
- Boot is refused when `DEAL_FROM_RELEASES` is set, `APP_ENV=production` and there is no `BUNNY_CDN_*`.
- Unity's release lane fails the Trip on a null URL. Dev lanes fall back to the bundled pack.
- Links last 24 h, and a Trip expires after 30 minutes idle.
- To get new links, replay `POST /v1/trips` with the same Idempotency-Key. The answer is 200 with the same stored deck and freshly minted links, since only `(mediaId, mediaVersion)` is stored. Unity caches by `sha256`.

**WB-4 `contentVersion`**
- The manifest's `modules[].contentVersion` for Military becomes the active, delivery-eligible release's `r<v>-<12hex>`, otherwise null (Unity then sends "bundled").
- The ETag stays strong, and the manifest version changes with the release.
- The check runs after the Idempotency replay and the `localDate` check, and before the previous Trip is abandoned:

| State | Client sends | Result |
|---|---|---|
| no eligible active release | anything | client mode (today's behaviour) |
| active | the active `contentVersion` | dealt |
| active | anything else ("bundled", stale) | 409 `content_version_mismatch` with `activeContentVersion`; nothing written |

- To retry, use `activeContentVersion` (or re-read the manifest) with a **new** Idempotency-Key. Replaying an old key still replays, so a rollback never changes an open Trip.

**WB-6 v1 facts on a dealt Round: accepted.**
- Unity sends only the 7 v1 facts, so a 400 would make the slice unusable.
- The server stops trusting the identity. On a dealt Round:
  - the Flight is read from the stored deck at `rounds.flightNumber`;
  - `aircraftKey` is optional, and must equal the deck's `itemId` when present (else 400);
  - the Card key is the deck's `cardKey`.
- `checkFlightFacts` is untouched.
- New ASSUMPTION checks for a choice Flight: `errorCount <= 3` and `attempts <= 4`.

**WB-7 Releasable content**
- A Military item is releasable when it is approved and current, with a published, non-demo photo whose sha256 no other chosen item shares (`release-rules.ts:172-186`, plus the UNIQUE backstop).
- Coverage: every rank must be dealable.
- The actual list comes from the staff upload dry run on a live database.
- Known gaps:
  - `mil-a5` (C-17) has no photo;
  - `mil-a7` waits on Q10 in hosted dev;
  - the 30 Military photos must be uploaded and linked, an ops step on the user.
- Airport Spotter is not releasable in this wave: the release store is Military-only and Q-U10 (names) is open.

## 3. Modules

| # | Module | Slice | Client content | Waits for |
|---|---|---|---|---|
| 1 | Military | **M1** | yes | the photos linked, and a release uploaded and activated |
| 2 | Identifier | M-ID | sheet yes, no family column | I3 importer, R1 Card gate, family source, credit |
| 3 | Airport Spotter | M-AS | yes (sheet and 45 photos) | Q-U10 names, a second-module release adapter, the 13 MB sheet vs the 5 MB cap |
| 4 | Tail | M-TL | **no** (demo pack only) | client content (Q-U9) |
| 5 | ATC / Call Sign Match | M-MX | **no** (OurAirports and FAA, not client) | client content, Josh timers |
| - | Code Search | shipped (R-6) | yes | only the answer check |

If Identifier stalls, Airport could go second. That is the user's call.

## 4. M1: Military

### 4.1 Contract (0.46.0; additive except one new 409)

- **`POST /v1/trips`, 200 and 201 (`OpenedTrip`)**
  - `trip` gains `mode: "client" | "dealt"` and `release: {version, contentVersion} | null`.
  - A new root `flights: Flight[10]` is present only for a `choice.v1` deck.
  - Code Search keeps `codeSearchBoards`, with `mode: "dealt"` and `release: null`.
- **`Flight` (kind `choice`)**
  - Fields: `{flightNumber 1..10, kind, itemId, cardKey|null, photo: ImageRef, credit|null, options [{id A..D, label}] x4, correctIndex 0..3,
    repeat}`.
  - `crop` and `durationSeconds` are reserved.
  - An `itemId` may repeat within a Trip (D5), so Unity keys by `flightNumber`.
- **New error `content_version_mismatch` (409)**, carrying `activeContentVersion`.
- **Manifest:** `modules[].contentVersion` is `string | null`.
- **Round routes:** `IssuedRound` and the result body are unchanged; `aircraftKey` is optional on a dealt Round.
- **Golden fixture:** `contracts/trip-open.choice.v1.json`, generated from a synthetic `FIXTURE-` pool with a fixed CDN host, key and `now`.
  It covers Trainee and Captain.
- A changelog entry, and a "planned" note for `picks`.

### 4.2 Unity 0.39.0 compatibility

- Requests are unchanged and the response changes are additive. Unity must ignore unknown fields; verify `BackendWireModels`.
- With the switch off (the default, and production until Unity ships), nothing changes.
- With the switch on and a release active, a 0.39.0 client that echoes the manifest value opens a dealt Trip but deals its bundled pack.
  Its `aircraftKey` mismatches, so the result is 400. That is why delivery stays dev-only (U-1).

### 4.3 Migration 0041 (generated)

- `trip_decks`:
  - the format CHECK becomes `IN ('grid.v1','choice.v1')`;
  - add `release_version integer NULL` and `content_version text NULL`;
  - a new CHECK: `choice.v1` needs both set, and `grid.v1` needs both null.
- `DECK_FORMATS` gains `choice.v1`.
- The stored element is `{itemId, itemVersion, cardKey, mediaId, mediaVersion, credit, options x4, correctIndex, repeat}`. No URLs are stored.
- A second `db:generate` must report no changes.

### 4.4 Code

- **`src/trips/release-deck.ts` (new)**
  - `releaseContentVersion(header, rows)`;
  - `dealReleaseDeck(rows, rank, tripId)`, which wraps `dealTripWithPolicy` and maps the options to A-D;
  - `readActiveRelease(tx, since)` (newest eligible activation, through `pointerOf`), memoised.
- **`src/trips/trip-deck.ts`**
  - `dealReleaseTripDeck(tx, tripId, rank, release, now)`;
  - `readTripFlights(tx, tripId, cdn, now)`, the single mapper for open and replay: one `inArray` media query, then `toImageRef`.
- **`trips.service.ts` `openTrip`**
  - The release check runs after `localDateMatches` and before `lockOpenTrip`.
  - A module switch deals after the Trip insert.
  - A replay reads the flights with fresh links.
  - `OpenTripOutcome` gains `flights`, `mode` and `release`.
- **`trips.controller.ts`:** maps the mismatch to 409 and adds `flights` to the body.
- **`rounds.service.ts`:** the dealt identity from the deck (WB-6), in the existing transaction, with the lock order unchanged.
- **Manifest:** fills `contentVersion`.
- **Config:** `DEAL_FROM_RELEASES` and `RELEASE_DELIVERY_SINCE`, with boot refusals for an unknown module, a missing or invalid since, and
  production without a CDN. Plus `.env.example` and the README.
- **Unchanged:** `src/rules/*`, `dealer.v2.json`, `checkFlightFacts`, Cards, awards, the Logbook and the UGS copy.

### 4.5 Tests

**Unit**
- `release-deck`:
  - deterministic, and equal to `dealTripWithPolicy`;
  - options A-D with exactly one correct;
  - D5 repeat flags;
  - Trainee draws 10 Flights from 5 items.
- `release-content-version`:
  - matches the format `^r[1-9][0-9]{0,8}-[0-9a-f]{12}$`;
  - stable, and changes with any row;
  - pinned to one known value.
- `trip-flights-wire`:
  - the open and replay mappers deep-equal after a jsonb round trip;
  - `ImageRef` with and without a CDN.
- `config-deal-releases`: the three boot refusals.
- `rounds-dealt-identity`:
  - `aircraftKey` omitted, equal or mismatched;
  - the ASSUMPTION bounds.
- Extend `manifest` and `contracts`: `dealer.v2.json` is byte-identical, and the new fixture regenerates with no diff.

**e2e: `test/military-dealt-trips.e2e.test.ts`**
- Setup: seed, upload and activate a release, with `since` set before the activation.
- Opening a Trip:
  - 201 with 10 Flights, `mode: "dealt"` and the release.
  - A replay is 200 with the same deck.
  - A new key gets a new deal.
  - 409 for "bundled" and for a stale release, with `activeContentVersion` and nothing written.
  - A reused key with a different `contentVersion` is 422 `idempotency_key_reused`.
  - With the switch off, client mode.
  - An activation older than `since` is ignored.
- After the Trip opens:
  - a rollback or restore leaves the deck unchanged;
  - a later media version does not change the Flight's `ImageRef` version.
- Rounds:
  - on a dealt Round, the Card key comes from the deck;
  - a mismatched `aircraftKey` is 400 and an omitted one is OK;
  - a client-mode Round is unchanged;
  - a repeat deck gives one Card.
- Without a CDN, `url` is null with a `reason`.
- `code-search-trips.e2e` stays green.

**Also**
- `test/migration-0041.e2e.test.ts`.
- Validate the open response against the openapi schema.

### 4.6 Guards

- `test/api.test.ts`: no new route, so the count stays at T26's number; update the comment.
- `openapi.e2e` parity covers the new schemas and the error.
- `schema-parity`: the widened format CHECK and the two new CHECKs.
- `rules-sync` runs only if `src/rules/` is touched.

### 4.7 Slices

| Slice | Owner | Files (exclusive) | After |
|---|---|---|---|
| M1a pure deal + version | Sonnet | `src/trips/release-deck.ts`, its two unit tests | - |
| M1b storage + Trip open | Sonnet | `schema.ts`, `enums.ts`, `drizzle/0041_*`, `src/trips/{trip-deck,trips.service,trips.controller,trip-store}.ts`, `config.module.ts`, `.env.example`, `errors.ts`, `test/migration-0041.e2e`, `test/trip-flights-wire`, `test/config-deal-releases`, `test/schema-parity*` | M1a |
| M1c Round identity + manifest | Sonnet | `src/rounds/rounds.service.ts`, `src/content/documents/manifest*.ts`, `test/rounds-dealt-identity`, `test/manifest` | M1b |
| M1d contract + e2e | Sonnet | `docs/openapi.yaml`, the version constant, `scripts/write-contracts.mjs`, `contracts/trip-open.choice.v1.json`, `contracts/README.md`, `test/military-dealt-trips.e2e`, `test/api.test.ts`, `test/openapi.e2e`, `test/contracts.test.ts` | M1b, M1c |
| M1e docs | Haiku | `docs/design/releases-and-dealing.md` (R-1 rewritten to WB-5 with a new R-7, §4.2 deal at open with `IssuedRound.flight` withdrawn, the §4.4 note, the §9 R4 row, the status line), `docs/ARCHITECTURE.md`, `docs/TASKS.md` (row and Decisions: WB-5), the README env table | M1d |

## 5. Follow-up slices

| Slice | Content | Needs |
|---|---|---|
| S-picks | `picks`, derived facts, then 400 for a v1-only body; `answer` on the result | Unity sending the tap order. **Built (local) 2026-12-09, API 0.49.0 ([dealt-picks](dealt-picks.md)); `answer` not built (redundant under R-7); v1-only bodies are still accepted until `DEALT_PICKS_REQUIRED` is on.** |
| M-ID | I3 importer, R1 Card gate, generalising the release store, the identifier adapter | family source, credit |
| M-AS | Airport adapter, `capped-per-airport`, names | Q-U10 |
| M-TL | Tail importer, `crop` | client content |
| M-MX | matching Flights and `matching.v1` | client content, timers |

## 6. For the user (defaults taken, each can be overridden)

- **U-1 Production rollout of `DEAL_FROM_RELEASES`.** Default: dev only, until Unity ships the server deck path to testers.
- **U-2 Timers (Josh).** Default: none from the server.
- **U-3 Airport names (Q-U10).** Default: ask Josh.
- **U-4 Tail, ATC and Call Sign.** Default: wait for client content, and build nothing from demo packs.

## 7. Risks

- **R1** A 0.39.0 client breaks once the switch is on. Mitigation: D-5 and U-1.
- **R2** Missing content. The slice can ship with nothing active, and the server then stays in client mode.
- **R3** Whole-deck delivery exposes ten answers, by ruling. Do not claim it closes the trust gap.
- **R4** The response grows by about 7 KB. That is fine.
- **R5** Migration numbering: renumber if the order changes.
- **R6** The grid and `choice.v1` formats share `trip_decks`. Code Search must stay byte-identical, and its e2e is the guard.
- **R7** The `contentVersion` recipe must be fixed. Version the recipe, and pin it in a test.
- **R8** Mint links with the transaction's `now`, never `new Date()`.
- **R9** A replay of an expired Trip returns the deck with fresh links. That is no leak.

Not checked by the planner:
- all of `release-store.ts`;
- the manifest service wiring;
- the `api.test.ts` count after T26;
- Unity's tolerance of unknown fields;
- the live releasable list.
