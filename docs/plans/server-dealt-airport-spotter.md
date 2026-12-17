# Server-dealt Airport Spotter (dealt from items, whole deck at open) — T42 M-AS

Status: **gate passed 2026-12-10** (senior-lead, backend-expert, game-domain-expert: approve with changes; §Gate below is binding and wins over the text above). User answers 2026-12-10 recorded in §User answers (binding, win over §Gate). Base main 874c1b4 (API 0.54.0, migration 0048). Asked for by the
coordinator 2026-12-10 (user: "Yes, send both"). Root rule: client content only. Vocabulary: backend Round = Unity Flight; backend Trip
(Flight Segment) = Unity Trip. Delivery stays behind `DEAL_FROM_ITEMS` (adds `airport-spotter`, unset everywhere). Nothing switched or
deployed. The 11-18 sheet (115 rows) is not imported (U-6 in TASKS); a later re-import only swaps content.

## 0. Findings

- **The dealer is built.** `capped-per-airport` is in `DEAL_POLICY` (`src/rules/dealer.ts:52-56`), pinned by `contracts/dealer.v2.json`;
  rules in [dealer-v2.md](dealer-v2.md): D5 (l.10) short pools repeat to 10 Flights everywhere; P2 (l.22) the per-airport cap beats the
  own-rank 6; P3 (l.24) the cap relaxes one step at a time (3 per airport, then 4); P5 (l.26) repeats least-shown first, Airport Trainee
  deals its 4 photos 3/2/3/2 (5 LAX + 5 DFW); steps 1-5 at l.60-73. Unity port: `BundledDecks.cs:139-157`, `DealerPicker.cs`. **This
  wave changes no rule**: `src/rules/**` and `contracts/dealer.v2.json` stay byte-identical.
- Nothing deals Airport from items yet (`trips.service.ts:221-231` handles Code Search and matching; `rounds.service.ts:290` and the
  replay at `trips.service.ts:151` key on `isReleaseModule`, Military only).
- The Airport payload has no photo: `{ answer, wrong[3], sourceFile }` (`airport-spotter.ts:101-140`). The photo is
  `content_items.media_id`, set by `PUT .../media` (`content.service.ts:176`). Whether the 45 photos are linked on hosted dev is unknown
  (U-1).
- Reusable: `choice.v1` is in `DECK_FORMATS` (`src/db/enums.ts:58`) and the CHECK (`schema.ts:233`); `ReleaseDeckFlight`,
  `readTripFlights`, `deckToFlights` (`trip-deck.ts:~165-216`) mint `ImageRef` links from a stored `(mediaId, mediaVersion)` and are not
  module-aware; the `Flight` wire shape (`openapi.yaml:~10177`) fits.
- Rounds unchanged (matching precedent): v1 facts, `aircraftKey` must be null for Airport (`src/rules/flight-facts.ts:62`). The
  `Flight.itemId` doc ("send it as `aircraftKey`") must say "send null" for Airport.

## 1. Decisions

| # | Decision | Why |
|---|---|---|
| D-1 | Reuse `choice.v1` and root `flights`. No new format, no migration (0052 is NFR-07 account erasure's, 0053 Identifier S2's; 0051 is T58 leaderboards'; 0050 is T51 marketplace staff edit's; 0049 is T47's). | Shape fits; CHECK allows it. |
| D-2 | New `src/trips/airport-deck.ts`: `dealsAirport`, `dealAirportDeck(tx, tripId, rank, now, …)`. Replay reuses `readTripFlights`. `release-deck.ts`, `active-release.ts`, `trip-deck.ts` not edited. | Mirrors `matching-deck.ts`. |
| D-3 | Pool: one read in the open transaction: approved `airport-spotter` items with a linked, published, non-demo photo (join `media_items` + published `media_versions`), mapped by `rowToDealItem`. Filter by photo, not rank (the dealer drops higher ranks). | A deck must be servable; repeats `readinessErrors` photo rules (`release-rules.ts:165-195`) without the Military prep gate. |
| D-4 | `photoKey` = the published version's `sha256`. | As Military (`release-deck.ts:75`); one photograph is never dealt twice under two items. |
| D-5 | `dealTripWithPolicy("capped-per-airport", pool, rank, tripId)`, pool in natural id order (`apt-a<N>`), seed = trip id. | `dealer.ts:304`; deterministic. |
| D-6 | Stored element = `ReleaseDeckFlight`, `cardKey: null`, `mediaId`, `mediaVersion` = published version at open, `credit` = `creditName`, `options[A..D]` labels = IATA code. | Pins the version; published versions are frozen. |
| D-7 | Empty or unservable pool = client mode, warn once per rank (not the Military 503). | Dev switch, not a release. |
| D-8 | No `contentVersion` flow, `trip.release = null`. | No release. |
| D-9 | `DEAL_FROM_ITEMS` accepts `airport-spotter`. Boot refuses it in production without `BUNNY_CDN_*`. | Same guard as WB-3. |

## 2. Wire (additive)

`POST /v1/trips` for `airport-spotter`, switch on, servable pool: `trip.mode = "dealt"`, `trip.release = null`, root `flights` ×10
`{ flightNumber, kind: "choice", itemId, cardKey: null, photo: ImageRef (24 h signed), credit, options[A-D {id,label}], correctIndex,
repeat }`. Labels are bare IATA codes; airport names stay on the client (Q-U10). No timers, no crop. Otherwise byte-identical; no new
route or error code. openapi next free minor at commit time: `flights`, `trip.mode`/`trip.release`, `Flight.itemId`/
`cardKey` text, changelog.

## 3. Replay

Replay reads the stored choice deck for `isReleaseModule(m) || m === "airport-spotter"`, keyed on the stored deck, never config.
`release` on replay = `isReleaseModule(m) ? {…} : null` (today `flights ? {…} : null` would misparse Airport). Same key = same deck with
fresh links even after the switch is off; new key = new deck. Key-reuse check, 200/201, abandon order and the single transaction
unchanged.

## 4. Out of scope / refused

`picks` on Airport stays 400; non-null `aircraftKey` stays 400. Unphotographed items are never dealt (not an error). Not built: release
store, Airport answer derivation, names, timers, photo-aware coverage, a re-import.

## 5. Tests

- Unit `test/airport-deck.test.ts`: deck = `dealTripWithPolicy` over the mapped pool; labels; stored key set; replay mapper = open mapper
  after a real jsonb round trip. Pinned on a synthetic 45-shaped pool (`test/dealer-cases.ts`): ASSUMPTION Trainee 3/2/3/2 with 5 LAX +
  5 DFW; FO relaxes to 3 per airport only; cap beats own-rank 6; never a higher rank. ASSUMPTION: unphotographed and demo-owned excluded;
  `photoKey` = sha256; `cardKey` null; empty pool = client mode.
- Config test: accepted/de-duplicated, unknown refused without echo, production without CDN refused, unset unchanged.
- e2e `test/airport-trips.e2e.test.ts`: switch on → 10 flights, dealt, release null, ajv against the spec; replay same deck fresh links;
  new key new deck; switch off → client mode; stored deck replays after switch off; no 409; retire/re-import between open and replay
  changes nothing; republish after open serves the pinned version; Round banks on v1 facts; `picks` 400; `aircraftKey` 400; Military,
  matching and Code Search byte-identical with `airport-spotter` in the list.
- Contract `contracts/trip-open.airport.v1.json` via `renderTripOpenAirportJson` (`trip-open-fixture.ts`, real `deckToFlights`,
  synthetic pool); `write-contracts.mjs`; `contracts.test.ts`; README section. Other contracts regenerate with no diff.
- Guards stay green: military-releases, military-dealt-trips, release-content-version, code-search-trips, matching-trips,
  airport-spotter, contracts, openapi, api, dealer.

## 6. Slices

| Slice | Files | After |
|---|---|---|
| A1 deal and open | `src/trips/airport-deck.ts`, `trips.service.ts` (open + replay), `config.module.ts`, `.env.example`, README env row, unit + config tests | gate + user answers |
| A2 contract, e2e, docs | `openapi.yaml`, `trip-open-fixture.ts`, `write-contracts.mjs`, contract file, contracts README, e2e, contracts/openapi/api tests; lead writes TASKS, releases-and-dealing §9, ARCHITECTURE | A1 |

## 7. Risks

R1 no linked photos → everything client mode (U-1). R2 Unity decoding `flights` with `release: null` (new combination). R3 a dealt
Airport Round is scored on client facts (same gap as matching). R4 partial photo links change the repeat spread. R5 shared
`trips.service.ts` (additive branch, byte-identity guards). R6 demo-owned photos excluded.

## 8. Open questions (user)

U-1 photos on hosted dev; U-2 demo-owned photos; U-3 names; U-4 credit; U-5 answer checks before delivery; U-6 production CDN guard;
U-7 Unity decode; U-8 numbering; U-9 coverage route; U-10 the 11-18 sheet. See the plan report for defaults; answers recorded below.

## Gate (2026-12-10, binding)

- **G1 Sequencing.** A1 (deal and open) may start now; it touches `trips.service.ts`, not the `matches` wave's files, and no
  `test/matching-*.e2e.test.ts`. A2 (openapi, contracts) waits until the `matches` wave is committed: API **the next free minor at commit time, rebased on whatever landed**,
  `contracts:write` after the rebase.
- **G2 One-statement pool.** One SQL statement joins `content_items` → `media_items` (on `media_id`) → `media_versions` (on `media_id`,
  `version = published_version`), filtered `module='airport-spotter'`, `status='approved'`, media published, owner not the demo principal.
  Never items then media in two reads (READ COMMITTED). The stored element pins `itemVersion`, `mediaId`, `mediaVersion`, and `credit` from
  `media_versions.credit_name` (release-store.ts:367), all from that row.
- **G3 Demo exclusion** via `isDemoPrincipal` (src/accounts/account-principal.ts:32) with `config.demoPrincipal` passed in from
  `trips.service.ts`; undefined excludes nothing (release-store.ts:375). Tested.
- **G4 photoKey.** `rowToDealItem` gives the NFC-trimmed `sourceFile`; overwrite with the published version's sha256 after mapping. Test:
  two items on the same bytes never both deal. Stricter than Unity's `PhotoId`; Unity parity tests are unaffected.
- **G5 Order.** Pool sorted with `compareIds` (trip-deck.ts:8, numeric on the `apt-a<N>` suffix, so `apt-a2` < `apt-a10`), pinned in the
  unit test and the contract sample.
- **G6 Replay.** Call `readTripFlights` for every existing Trip (undefined when no `choice.v1` deck); `release` =
  `isReleaseModule(module) && flights ? {…} : null` (fixes trips.service.ts:162 misparsing Airport's client `contentVersion`). Check the
  branch order against the matching replay (trips.service.ts:149-151). e2e: open and replay both give `release: null`; Military replay
  byte-identical; stored Airport deck replays after the switch is off; photo republished or withdrawn after open still replays (versions
  are trigger-frozen, 0027; FK-free pin is accepted).
- **G7 Fallback boundary.** Post-filter pool empty for the rank → client mode (warn once per rank). Short but non-empty → deal anyway
  with D5 repeats. e2e pins both. Dev results are P5-exact only when all 45 photos are linked (3 linked Trainee photos deal 4/3/3).
- **G8 Labels.** Options carry bare IATA codes. Unity builds the Trainee label `CODE · Name` from its bundled names
  (`AirportContent.Label`, BundledDecks.cs:147-148); the server never invents names (Q-U10 / T42-9 open). Stated in §2 and the
  `Flight.options` doc.
- **G9 Test names.** Trainee 3/2/3/2, FO relaxing to 3, cap beats own-rank 6, and Captain/Check Airman/Chief Pilot holding 2 are settled
  rulings (P2, P3, P5): dealer-style names, not `ASSUMPTION:`. `ASSUMPTION:` only for sha256 photoKey, demo exclusion, empty pool = client
  mode.
- **G10 Config.** `airport-spotter` added to `DealFromItemsModule` and `DEAL_FROM_ITEMS_MODULES` (config.module.ts:156-157, 648-650),
  comments at 102-103 and 307 fixed; the production CDN guard sits with the line-641 checks and never echoes values. No boot refusal for
  unlinked photos (warn only).
- **G11 Switch-on rule.** `DEAL_FROM_ITEMS` must not list `airport-spotter` in production until an Airport answer check (a `picks`-style
  derivation; the deck already has `correctIndex`) exists or the user accepts the gap. Named as a TASKS follow-up, not this wave.
- **G12 Contract sample** `trip-open.airport.v1.json` is kept only because Unity needs it for U-7 (`release: null`, code labels).
- **G13 Questions.** Coordination defaults, not user questions: names stay client-side (U-3); next free minor at commit time / no migration (U-8); coverage
  route unchanged (U-9); 11-18 sheet not imported (U-10); production CDN guard on (U-6). U-1 (photos linked on dev) is a fact to check.
  U-7 goes to Unity as a message.
## User answers (2026-12-10, binding; win over §Gate)

- **Answer check first.** Airport may not be switched on in production until a `picks`-style answer check exists (G11 confirmed). TASKS
  follow-up row, not this wave.
- **Demo-owned photos: allowed on dev.** Excluded unless `config.devDemoWaiver` (`DEV_DEMO_WAIVER=dev-demo`, dev databases only) is set; with
  the waiver, demo-owned photos are dealt. Replaces G3's unconditional exclusion. Tests cover both.
- **No credit: deal it.** A published photo with no `credit_name` is dealt with `credit: null` (G2's credit column may be null; the wire
  `credit` is nullable). Tested.
- **Photos on hosted dev: linked** (user, 12-10). U-1 closed; a dev check becomes possible once the switch is ever turned on (not this
  wave; no switch change).

## Unity answers (2026-12-10)

1. Unity reads dealt `flights` only for Military (`BackendGameSessionService.StartTripAsync` → `ServerMilitaryDeck.Map`); `release: null`
   breaks nothing, but Airport ignores `flights` and deals locally until a client mapper slice exists (queued after the matchingBoards
   mapper). Delivery precondition, with the answer check.
2. Trainee names come from the client's bundled Airport pack (`Resources/ClientContent/Arcade/airport_questions`, ASCII). A dealt code
   missing from the pack shows bare at Trainee (no crash). If the server pool outgrows the pack, Unity re-imports names or Q-U10 decides
   server names.
3. Confirmed: `aircraftKey: null`, v1 facts, no `picks`; production switch-on waits for the answer-check wave.
