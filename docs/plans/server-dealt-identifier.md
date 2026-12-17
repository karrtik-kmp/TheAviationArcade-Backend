# Plan: server-dealt Aircraft Identifier (M-ID), release store for every choice module (API: next free minor / migration 0054)

Status: **gated 2026-12-10** (senior-lead, backend-expert, game-domain-expert: all approve with changes). **Only S1 and the S4 doc rows are built now; §0 G-rules override the rest.** Base main 99b54b7 (API 0.53.0, migration 0047).
This wave takes **migration 0054 and the next free API minor at commit time** (renumbered 2026-12-17: 0052 went to NFR-07 account erasure; earlier, 2026-12-11: 0048 went to M-MX matching, 0049 to T47; renumbered again 2026-12-14: 0050 is T51 marketplace staff edit; again 2026-12-16: 0051 went to T58 leaderboards).
Same shape as [server-dealt-trips](server-dealt-trips.md) and [community-forum](community-forum.md). Design: [releases-and-dealing](../design/releases-and-dealing.md) §4, §5, §6, §7, §9 (rows M-ID, R1).
Root rule (`../../CLAUDE.md`): **use only client-supplied content. Never invent families, names or credits.**

## 0. Gate result 2026-12-10 (binding; overrides everything below)

**Build now: S1 only, plus the doc rows.** S1 is a refactor with no behaviour change, no migration and no API version.
**Deferred until Josh answers** G-FAM, G-CRED and U-6: S2 (Identifier adapter, D-4, D-5, D-7, migration 0054 and the `capped` deal rule), S3 (importer) and S5 (delivery).
Vocabulary: a backend Round = a Unity Flight; a backend Trip = a Unity Flight Segment (ADR-0007).

S1 rules:
- **G1 Military byte-identical.** S1 is committed before anything else starts.
  - The guards must all pass: `military-releases.e2e`, `military-dealt-trips.e2e`, the pinned `release-content-version` test, `contracts.test.ts`, `openapi.e2e`, and `contracts/` unchanged (`npm run contracts:write`, no diff).
  - Pin with tests that Military still passes exactly `"capped-distinct-answer"` to `dealTripWithPolicy`. `RELEASE_DEAL_RULE`, `releaseCoverage` and `ActiveRelease.dealRule` keep the same values for Military.
- **G2 Module table.** `RELEASE_MODULE` becomes a table, `RELEASE_MODULES`, holding Military only.
  - Every `ReleaseStore` helper (pointer, release, frozenItems, wasActivated, state, mediaFacts) and every rule function takes `module` as a required parameter, with no default.
  - A source-scan test fails if `RELEASE_MODULE` appears in `src/**` outside the table.
- **G3 Identity guard (backend-expert blocker 1).** Trip replay (`trips.service.ts` ~147) and Round close (`rounds.service.ts` ~290) test "module is in `RELEASE_MODULES`" and key on the stored deck, never on the delivery list or config.
  - Only the Trip open path and the manifest test the delivery list (`DEAL_FROM_RELEASES`).
  - Test: a dealt Military Trip's Round still closes server-checked after the delivery list is emptied.
- **G4 Readiness per module.** Military keeps `prep_stage` readiness unchanged. No other module is in the table in S1, so no other rule is written yet.
- **G5 Docs.** Record the 2026-11-18 Identifier sheet (269 rows) and Airport Spotter sheet (115 rows) in `docs/TASKS.md` as **candidates, not imported, superseding unconfirmed (U-6)**. Also record the ATC/Call Sign masters (Nov 15) as delivered, which makes the Q-U9 note for them stale.

Carry-over for S2 when unblocked:
- Activation refuses a frozen card key that is null or outside the commercial catalog. Prefer refusing at upload.
- `FrozenItem` gains `cardKey`.
- An Identifier dealt Round skips `checkFlightFacts`' catalog check and stores the Card key in `rounds.aircraft_key`.
- `dealtFlightRefusal` gets an explicit per-module branch.
- Migration 0054 adds a `(module, deal_rule)` pair CHECK.
- The importer keeps all five wrong answers and deals four.
- Ids come from the stem, not the row position (`ASSUMPTION: id scheme`), agreed with Unity first.
- Add a per-rank count check after the photo dedupe, and say whether the one-question-per-photo UNIQUE can be relaxed.
- No family prefix table in `src/` until Josh confirms every row.
- Send a message to Unity about the optional `aircraftKey`.

Client questions go to Josh through the Unity session's `CLIENT_CONTENT_IMPORT.md`:
- the family column, including MD-83, ERJ-175/E175LR, CRJ-900LR, Cessna 208B and Q21;
- whether the 11-18 sheets supersede the earlier ones;
- the 16 missing photo files and the 2 unused ones;
- the `Category` column;
- the credit and licence (Q8/Q11);
- ID-3 and ID-4 re-asked against the 11-18 sheet;
- U-3, six options, if OI-13 does not settle it.

## 0b. Original proposal (superseded where §0 differs) (binding once the gate has run; until then this is a proposal)

Read this first. It says what may be built now and what may not.

**Built now (unblocked, dark: nothing reaches a player):**
- **S1** the release store, rules, controller, active-release read, Trip open and Round close stop being Military-only (a per-module table).
- **S2** the Identifier adapter, migration 0054 (the `capped` deal rule), and the dealt Identifier Round path.
- **S4** contract and tests.

**Not built until a gate is answered (each is a hard stop; evidence in §2):**
- **G-FAM family source.** No Identifier item may carry a Card key until the family mapping is supplied or confirmed by the client (§2.2).
- **G-CARD catalog.** The backend's commercial Card catalog is not the client's 23 families, and the CRJ700/CRJ900 question (Q21) is open (§2.2). Its change is a rules change mirrored with Unity and has its own plan.
- **G-CRED credit and licence.** Not resolved (§2.3). Releases and a dealt Flight carry `credit: null` and the photos stay unpublishable in production.
- **U-1 id scheme** for the rows of the 2026-11-18 sheet (S3, importer).

**Delivery stays off.** `DEAL_FROM_RELEASES_MODULES` (`src/config/config.module.ts:160`) stays `["aircraft-identifier-military"]` in this wave. `identifier` joins it only in S5, a separate commit, after G-FAM, G-CARD, G-CRED and R1 are all closed and the user signs off. Until then staff can upload and read Identifier releases, and nothing deals from them.

**P1** T43 (forum, 0047) is committed and `db:generate` is clean before S2 starts. Shared hot files: `openapi.yaml`, `schema.ts`, `enums.ts`, the journal, `api.test.ts`, `openapi.e2e`, `release-rules.ts`.

## 1. Scope

**In**
- Generalise the Military-only release machinery to a module table, with Military byte-identical (its golden fixtures and e2e are the guard).
- `identifier` as the second releasable module: upload, activate, restore, list, over the existing admin routes.
- Migration 0054: widen the release `deal_rule` CHECK with `capped` (dealer v2, no key; `src/rules/dealer.ts:43-56` already maps `identifier: "capped"`).
- A dealt Identifier Round path that never trusts the client's family and never writes `content_items`.
- The I3 importer widened for the 2026-11-18 client sheet, for the fields it has (S3, behind U-1).

**Out (named, so nobody adds them)**
- Airport Spotter (M-AS). It reuses S1 later; its blockers are in the report, not built here.
- Tail, ATC, Call Sign (M-TL, M-MX). Build nothing from demo packs.
- The Card catalog change, the R1 gate (its own slice S5, gated), and any `src/rules/` change. `contracts/dealer.v2.json` is unchanged.
- Six-option Flights (§2.4, U-3). Four options only.
- Photo upload, the website desk migration (C1/D-2), and any Bunny work.

## 2. Rulings and sources (what is answered, and by whom)

### 2.1 What the client delivered for Identifier (checked on the files)
- `docs/Airplane Games/Airplane Games/Airplane Identifier v1.xlsx` (17 KB, 2026-11-18): header `Level, Correct Answer, Wrong Answer 1..5, file, Category`; **269 question rows**, 61 distinct correct answers, 233 distinct photo stems (**70 rows share a photo**), levels Trainee 58, First Officer 56, Check Airman 56, Captain 54, Chief Pilot 45.
- `docs/Airplane Games/Airplane Games/Airplane Identifier/`: 220 photos. Of 269 rows, 253 name a file that exists; 16 do not (for example `ai-a23/jpg`, `AI_A380_111526_1`); 2 photos are unused.
- This sheet is **not recorded** in `docs/content-sources.md` (it still describes the 241-row Google Sheet and the 31-row 2026-09-28 sheet) or in `PROJECT_STATE.md` §5. No importer has seen it. The importer (`src/content/modules/aircraft-identifier.ts`) was built for the 2026-09-28 shape.

### 2.2 Family source: NOT resolved (G-FAM, G-CARD)
- The client's **family list** is answered: `Clipper_Cards_Master/master_inventory.csv` lists 23 Commercial families (one per card) and 25 Military; Unity records it as the answer to C14/J2 (`CLIENT_CONTENT_IMPORT.md:261-266`). **That is a list of cards, not a mapping.** The CSV columns are Aircraft, Card filename, Collection, Source photo, Photographer, Framing note, Audit change. There is no column that says which sheet answer belongs to which card.
- The Identifier sheet has **no family column**. Its `Category` column is filled on 12 rows only, with `Widebody, twin-engine jet`; that is a class, not a family.
- By eye, all 61 correct answers fall under one of the 23 family names by prefix (for example `Boeing 787-9 Dreamliner` under Boeing 787, `Airbus A321neo` under Airbus A321). **That reading is ours, not the client's.** The doubtful rows: `McDonnell Douglas MD-83` (MD-80?), `Embraer ERJ-175` and `E175LR` (E175?), `Bombardier CRJ-900LR` (CRJ900?), `Cessna 208B Grand Caravan`. `client-answers-2026-11-25.md` §2.1 item 5 already asked "MD-83 as its own family?"; no answer is recorded.
- The backend's catalog `SEED_COMMERCIAL_CARD_KEYS` (`src/rules/aircraft-tags.ts:133`) is Unity's list, not the client's. Per `plans/client-answers-2026-11-25.md` §2: cards with **no backend family**: ERJ-140, Dash 8, MD-80, MD-11, DC-3, Cessna 208 Caravan; **CRJ700 and CRJ900 are two cards and the backend has one `CRJ`**; backend families with **no card**: 707, 727, A220, A300, A310, A318, DC-8. That plan says changing the key set "needs a plan of its own".
- **Q21 (CRJ700/CRJ900 one family or two) is open** (`CLIENT_CONTENT_IMPORT.md:338`).
- **Consequence.** Any Card key frozen into a release item today would be a family we chose. This plan therefore freezes `null` and refuses to activate such a release (D-4). Dealt Identifier Rounds earn no Card until G-FAM and G-CARD close, so **delivery must not be switched on before then** (it would be a regression against client mode, where the client sends the family).

### 2.3 Credit and licence: NOT resolved (G-CRED)
- The sheet has no photographer or licence column. `master_inventory.csv` `Photographer` is empty for all 23 Commercial cards (`client-answers-2026-11-25.md` §2.1 item 6).
- Open client questions: Q8 / ID-2 (licence and credit for the Identifier photos), Q11 (credits for the 30 cards) in `CLIENT_CONTENT_IMPORT.md:182,332`. Unity's own file assumes "Josh M (@iamjoshmark)" and marks it "Client to confirm" (`:9-10`); the backend does not copy that assumption.
- Effect here: a release item's `credit` is the photo's `credit_name`, null allowed (`content_release_items.credit`, `schema.ts` credit CHECK). A null credit is a legal release and shows no credit line. A production publish still needs a licence name; only the dev waiver (`DEV_DEMO_WAIVER`, dev databases) bypasses it. So S1 and S2 can be built and tested, and nothing can be delivered in production.

### 2.4 Other content facts that bound the design
- **Six options.** 100 of 269 rows carry Wrong Answer 4 and 5 (Check Airman 55, Chief Pilot 44, First Officer 1). The dealer, `choice.v1` (`options` x4, A-D) and `rowToDealItem` (`src/content/deal-items.ts:21`, exactly three wrong answers) are four-slot. The ruling OI-13 (2026-12-01) says higher ranks get "more choices and less time". Whether and when the server deals six is not ruled (design §10, "6 options at Check Airman in the profile but not in rounds"). **Default: four options; the importer stores Wrong Answer 1-3 and warns per row that 4 and 5 were not stored. This drops client content from the stored item; it is a loud, reversible limit, and U-3 asks.**
- **Rows that Unity's leave-out rule would drop** (empty cell, correct answer repeated, two equal wrong answers; `aircraft-identifier.ts:leaveOutReason`): 3 on Wrong 1-3; 4 if all five wrong columns are counted. The client's open question ID-3 covers them.
- **Spelling** ("Boing", "Boeinng", "McDonell", a trailing space): the importer corrects only `\bBoing\b` (Unity's logged fix) and trims. The others are not corrected (client question ID-4).
- **Two questions on one photo cannot be in one release**: `readinessErrors` (`release-rules.ts:166`) refuses a shared photo hash, and `content_release_items_photo` is UNIQUE. With 70 shared rows, at most 233 items can be chosen per release. Staff choose which; the dealer already deals distinct photos in a Trip.
- **Preparation is Military-only.** `prep_stage` is written only for Military (`content-item-edit.service.ts:177`), so `readinessErrors` (`release-rules.ts:170`, demands `prepStage === "approved"`) would refuse every Identifier item. A per-module readiness rule is part of S1 (D-3).
- **Card key fallback is wrong for Identifier.** `releaseCardKey` (`release-rules.ts:229`) falls back to `militaryCardKey(answer)`, which would freeze `mil:boeing 787-9` on a commercial item. It must be per module (D-4).

## 3. Design

### 3.1 Decisions

| # | Decision | Why |
|---|---|---|
| D-1 | A table `RELEASE_MODULES: Record<ModuleId, ReleaseModuleSpec>` in `src/content/releases/release-modules.ts` replaces the constant `RELEASE_MODULE` (used in six source files). A spec holds `{ module, dealRule, flightKind: "choice", readiness(row, media), cardKey(row), preparation: boolean }`. Two entries: Military (as today) and Identifier. | The design (§4.1) already calls this the module contract. One table, not an interface hierarchy. |
| D-2 | `ReleaseStore` takes `module` per call (`list`, `upload`, `activate`, `restore`). The lock keys are already per module (`content-release:<module>`, `lockContentModule`). `militaryOnly()` in `releases.controller.ts:13` becomes `releasableOnly()`, 404 for a module not in the table. | The tables are already keyed by module (`content_releases` PK `(module, version)`). |
| D-3 | Readiness is per module. Military: unchanged. Identifier: `status = approved`, a linked, published, non-demo photo, no shared photo hash; **no `prep_stage`**. `ownRankCounts` follows the same split. | §2.4. |
| D-4 | `cardKey(row)` is per module. Military: unchanged (`row.cardKey`, else the answer's Military key). Identifier: **`row.cardKey` only, else `null`, never derived**. **An Identifier release with any `null` card key is refused at activation (`activationGuardErrors`), not at upload.** A release can be uploaded and read, never made live. | Never invent a family (root rule). Upload stays possible, so staff can rehearse. |
| D-5 | The deal rule `capped` is stored on an Identifier release. `isDeliverableDealRule` becomes per module; `dealReleaseDeck` takes the policy from the active release's `deal_rule` (`src/trips/release-deck.ts:62,80`). A release whose stored rule is not the module's current rule is not delivered (same as F1 for `nearest-ranks`). | `DEAL_POLICY` (`dealer.ts:52-56`) is the one source; the build fails if a table entry and `DEAL_POLICY` disagree (as `release-store.ts:54-55` does today). |
| D-6 | `contentVersion` is computed the same way (`r<v>-<12 hex>`, recipe v1). The recipe hashes the header, which carries `module` and `dealRule`, so an Identifier version never equals a Military one. **Military's recipe and pinned value must not change** (`test/release-content-version.test.ts`). | F7. |
| D-7 | Dealt Identifier Round identity. `readDealtFlight` runs for any module in the table. On a dealt Identifier Round the client's `aircraftKey` is **optional and ignored for the key**: the Card key is the deck's `cardKey`, which D-4 guarantees is non-null for an active release. `checkFlightFacts` is called with `aircraftKey = dealt.cardKey` (a catalog key by construction, R1), so **`src/rules/flight-facts.ts` is not changed** and `rules-sync` is not triggered. A present client `aircraftKey` that differs from `dealt.cardKey` is 400 (as F9, with the family instead of the item id). `dealtFlightRefusal` (`rounds/dealt-identity.ts:35`) gets a module argument for the comparison. | Smallest change; no Unity-mirrored rule moves. |
| D-8 | Delivery gate unchanged: `DEAL_FROM_RELEASES_MODULES` stays Military-only here. `trips.service.ts:147,168`, `content-documents.service.ts:86-88` and `rounds.service.ts:290` test "module is in the delivery list" instead of `=== RELEASE_MODULE`. With the list unchanged the Identifier path is dead code on the wire, and its tests call the functions directly. | §0. |

### 3.2 Routes (no new route)
`GET/POST /v1/admin/content/{module}/releases`, `.../{version}/activate`, `.../restore` already take `{module}`. They answer 404 today for anything but Military. After S1 they answer for `identifier`. `docs/openapi.yaml` widens the module enum on those paths and adds the Identifier refusal messages. No player route changes.

### 3.3 Importer (S3, behind U-1)
`aircraft-identifier.ts` today: ids from the file stem, shape `^ai-a<N>(-k)?$` (`IDENTIFIER_ID`), exactly 3 wrong answers, extension required, header on row 3.

The 2026-11-18 sheet breaks three of these:
- Only 33 of 269 file stems match `ai-a<N>`. The rest are `AI_737_111326_16`-style names with no extension.
- 100 rows have 5 wrong answers.
- 70 rows share a photo.

Proposed (U-1, needs a ruling):
- The first 31 rows keep `ai-a<N>`, so the dev database and Unity's `identifier_questions.json` ids hold.
- Every other row takes its **file stem** as the id, lower-cased with `_` replaced by `-` (`ai-737-111326-16`), and `-k` for the k-th question on a photo.
- The regex widens to match. No other id scheme is invented.

Everything else in the importer is unchanged: the two logged Unity fixes, the leave-out rule, warnings for missing extensions.

New warnings: `Wrong Answer 4/5 not stored` per row; `photo file not in the delivery` is **not** checked, because the backend holds no photo folder.

### 3.4 Migration 0054 (generated; `db:generate` must report no changes afterwards)
- `content_releases_deal_rule_check` becomes `IN ('nearest-ranks','capped-distinct-answer','capped')`.
- `RELEASE_DEAL_RULES` in `src/db/enums.ts:117` gains `capped`. `test/schema-parity*` and `test/migration-0054.e2e.test.ts` follow.
- No data change. No change to `trip_decks`: `choice.v1` already carries `cardKey` and `itemId` as strings.

## 4. Contract and API version (next free minor)
Additive. Changelog entry: the release routes answer for `identifier`; a release's `dealRule` may be `capped`; nothing is delivered (manifest `modules[].contentVersion` for Identifier stays null while `DEAL_FROM_RELEASES` lacks it). `contracts/dealer.v2.json` and `contracts/trip-open.choice.v1.json` regenerate with **no diff** (the guard).

## 5. Tests

**Unit**
- `release-modules`: the table matches `DEAL_POLICY`; Military's spec equals today's behaviour.
- `release-rules` (extended): Identifier readiness (no prep stage needed; a shared photo hash refused; retired refused); Military unchanged; `releaseCardKey` Identifier never returns a `mil:` key.
- `release-content-version`: Military pinned value unchanged; an Identifier release gets a different version for the same rows.
- `release-deck`: `capped` deals what `dealTripWithPolicy("capped", …)` deals; `repeat` flags; a `capped-distinct-answer` release is not dealt by `capped`.
- `rounds-dealt-identity` (extended): Identifier with `aircraftKey` omitted, equal to `cardKey`, different (400); the picks path derives facts as for Military (same `deriveChoiceFacts`).
- `importer-identifier-1118`: the real file when present (skipped otherwise, like the Military test): row counts, the 100 five-wrong-answer rows warn, ids follow U-1, the 31 first ids equal the 09-28 import.

**ASSUMPTION tests** (the name starts `ASSUMPTION:`; each is a decision of ours, not a client fact)
- `ASSUMPTION: an Identifier release with a null card key cannot be activated` (D-4).
- `ASSUMPTION: only Wrong Answer 1-3 are stored; 4 and 5 are dropped with a warning` (§2.4, U-3).
- `ASSUMPTION: two questions on one photo cannot share a release` (the existing rule, now stated for Identifier).
- `ASSUMPTION: a dealt Identifier Round takes its Card key from the deck, never from the client` (D-7).
- `ASSUMPTION: the family of an answer is never derived by the backend` (no code path from an answer string to a commercial key).

**e2e `test/identifier-releases.e2e.test.ts`** (fixture items with a `FIXTURE-` family set directly in the database; no client family is used)
- Upload, list, activate, restore for `identifier`; 404 for an unreleasable module; Military routes unchanged.
- Activate refused with a null card key (422 `content_invalid`, nothing written); allowed with keys.
- With `DEAL_FROM_RELEASES` unset or Military-only, an active Identifier release gives client mode and `modules[].contentVersion` null.
- A Round on a Trip dealt by a unit-level call (the delivery list is Military-only): Card key from the deck, nothing written to `content_items`.
- `military-dealt-trips.e2e` and `military-releases.e2e` stay green unchanged. `test/migration-0054.e2e.test.ts`. `test/contracts.test.ts` unchanged.

**Guards:** `api.test.ts` route count unchanged (no new route); `openapi.e2e` parity for the widened enum; `schema-parity` for the CHECK; a source-scan test that `ReleaseStore` is still the only writer of the three release tables.

## 6. Slices and file ownership

| Slice | Owner | Files (exclusive) | After |
|---|---|---|---|
| S1 generalise (no behaviour change for Military) | Sonnet | new `src/content/releases/release-modules.ts`; `release-rules.ts`, `release-store.ts`, `releases.controller.ts`; `src/trips/{active-release,release-deck,trips.service}.ts`; `src/rounds/{rounds.service,dealt-identity}.ts`; `src/content/documents/content-documents.service.ts`; `src/config/config.module.ts` (type only); their unit tests | P1 |
| S2 Identifier adapter + 0054 | Sonnet | `schema.ts`, `enums.ts`, `drizzle/0054_*`, `release-modules.ts` (Identifier entry), `release-deck.ts` (policy), `test/migration-0054.e2e`, `test/schema-parity*` | S1 |
| S3 importer for the 11-18 sheet | Sonnet | `src/content/modules/aircraft-identifier.ts`, `test/importer-identifier-1118`, an identifier fixture | S1, **U-1** |
| S4 contract, e2e, docs | Sonnet + Haiku (mechanical rows) | `docs/openapi.yaml`, version constant, `test/identifier-releases.e2e`, `test/api.test.ts`, `test/openapi.e2e`; the lead writes the design §5/§7/§9 rows, `TASKS.md` (5.Q row, Decisions), `docs/content-sources.md` (the 11-18 sheet, which is missing there) | S2 |
| S5 enable delivery (**gated, separate commit**) | Sonnet | `DEAL_FROM_RELEASES_MODULES`, R1 (`commercialCardKeysInForce`, `completeRound`, design §6), the family source, the card catalog change | **G-FAM, G-CARD, G-CRED, user sign-off** |

`openapi.e2e` parity is red between S1 and S4 only if S1 edits `openapi.yaml`; it does not (S4 owns it).

## 7. Risks
- **R1 Military regression.** S1 touches the hot path of the one delivered module. Guard: `military-dealt-trips.e2e`, `military-releases.e2e`, the golden `trip-open.choice.v1.json`, `dealer.v2.json` byte-identical, `release-content-version` pinned value.
- **R2 Dead code.** With delivery off, the Identifier path runs only in tests. Mitigation: S5 is a one-line list change plus R1, and its own e2e on a real Trip.
- **R3 A family invented later.** The pressure will be to derive the key from the answer text. The ASSUMPTION test and D-4 make that a failing test, not a judgement call.
- **R4 Six-option content dropped on import.** 100 rows lose two wrong answers. Mitigation: a warning per row, U-3, and the stored sheet stays in `docs/`.
- **R5 Catalog drift.** Our 23 families differ from the client's 23. S5 cannot start until G-CARD has its own plan and is mirrored with Unity.
- **R6 Shared photos.** 70 rows share a photo; a release holds at most one question per photo. Staff pick; the importer keeps all.
- **R7 Credit.** Null credit in a Flight is legal, but Unity shows a line only if one exists; do not default it.
- **R8 Migration numbering.** Renumber if the order changes.
- **R9 Not checked by the planner:** `content-item-edit.service.ts` (whether `card_key` can be set for an Identifier item by any route), `content-documents.service.ts` beyond lines 80-95, the website desk reading `identifier` items, Unity's handling of an Identifier `flights[]`.

## 8. Questions for the user (defaults taken)

- **U-1 Id scheme** for rows 32 onward of the 2026-11-18 sheet. Default: file stem, lower-cased, `_` to `-`, `-k` for repeats (§3.3). Needed before S3. Unity must agree, since it joins on ids.
- **U-2 Family source** (G-FAM). Options: (A) ask Josh for a family column on the sheet (best: it is client-supplied); (B) the backend ships a prefix table over the client's 23 families, written by us and **confirmed by Josh in writing**, with the doubtful rows (MD-83, ERJ-175, CRJ-900LR, Cessna 208B) asked first. Default: A. Until answered, S5 does not start.
- **U-3 Six options.** Default: four, importer warns. Alternative: widen `choice.v1`, the dealer and the picks rules to six at Check Airman and Chief Pilot; that is a Unity-mirrored change with its own plan.
- **U-4 Credit and licence** (Q8, Q11). Default: `credit: null`; no production publish. Needs the client.
- **U-5 Card catalog** (Q21 and the 14-family mismatch). Default: no change; its own plan with Unity.
- **U-6 Triage of the 2026-11-18 deliveries.** The Identifier sheet (269 rows) and the Airport Spotter sheet (115 rows, 114 photos) are in the client folder and in no repo doc. Confirm they supersede the 31-row and 45-row imports before anything is imported over the dev database.

### Critical Files for Implementation
- /h/Work/TheAviationArcade/Backend/src/content/releases/release-rules.ts
- /h/Work/TheAviationArcade/Backend/src/content/releases/release-store.ts
- /h/Work/TheAviationArcade/Backend/src/trips/release-deck.ts
- /h/Work/TheAviationArcade/Backend/src/rounds/rounds.service.ts
- /h/Work/TheAviationArcade/Backend/src/content/modules/aircraft-identifier.ts
