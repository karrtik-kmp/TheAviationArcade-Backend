# Client answers of 2026-11-25 and the 27–30 Nov deliveries: Backend plan

Source: `../../../docs/briefs/client-answers-2026-11-25.md` (§2.1, §5 "Backend"), read with the later final-scope rulings already in
`docs/TASKS.md` "Final scope (2026-12-01)" (questionnaire Q1–Q19). This plan builds **Wave A only** (the wrong Military photo). Items 2–7
are recorded as tasks and client questions; the user picks what to build next.

## Wave A — `mil-a7` shows a C-17 (urgent, client-facing)

**Fact.** In `Military Airplane Identifier v1.xlsx` the Rockwell B-1B Lancer row (`mil-a7`, Chief Pilot) names photo
`MA_B1b_102326_1.jpg`. That file is a USAF C-17 (the client's own Clipper Card inventory uses it as the source photo of the
"Boeing C-17 Globemaster III" card). The C-17 row (`mil-a5`) names `MA_globemaster_102326_1.jpg`, which was never delivered.
Josh is asked for a real B-1B photo (questionnaire Q10) and to confirm re-pointing `mil-a5` (brief §4 item 7).

**Why retiring, not unlinking.** The dealer keys a Military item by its `sourceFile` (`rowToDealItem`, `photoKey`), not by the
linked media item, and Unity holds the photos itself. An unlinked but approved `mil-a7` is still dealt with the C-17 photo. Only
`status = retired` takes it out of dealing (`trip-deck.ts`), the Card catalog (`document-store.ts:203`) and release uploads.

### A1. A content hold list — new `src/content/content-holds.ts`

```ts
export type ContentHold = { module: ModuleId; id: string; sourceFile: string; reason: string };
export const CONTENT_HOLDS: readonly ContentHold[] = [
  { module: "aircraft-identifier-military", id: "mil-a7", sourceFile: "MA_B1b_102326_1.jpg",
    reason: "the photo shows a C-17, not a B-1B Lancer (client brief 2026-11-25 §2.1-1); held until the client sends a B-1B photo (Q10)" },
];
export function heldItem(module: string, id: string, data: unknown): ContentHold | undefined;
```

A hold matches on **module + id + the item's current `sourceFile`** (trimmed, NFC, case-insensitive, as `matchPhoto` compares). So the
hold releases itself when a new client sheet points `mil-a7` at a different file, and it never catches `mil-a5` if Josh later moves
the C-17 file there. No answer, rank, threshold or text is added or changed: the list only names a client row and a client file.

### A2. The demo seed honours holds — `src/content/demo-seed.ts`

1. **Content step.** A dry-run row that is an update whose *only* diff is `status retired → approved` for a held item is not counted as
   a change **when `created === 0`**, so a re-run is not refused because the item was retired. When `created > 0` and such a held
   reactivation is pending, the module is **refused** ("new rows, and held mil-a7 would come back; import in the Admin"): the seed never
   confirms a plan that overwrites a retire. Any other diff still refuses the module as today.
2. **Retire after the content step, whatever its outcome unless it failed** (done, unchanged, replay, or refused for other diffs; so a
   run that crashed between apply and retire is healed by the next run). For each held item stored `approved`: read the **newest**
   `content_retire` / `content_restore` audit row for `(target = module, detail->>'id' = id)` ordered by `id desc`; if it is a restore,
   leave the item (note: "staff restored this held item; left alone"); otherwise retire it through `ContentItemEditService.setStatus`
   (versioned, audited as `content_retire`, actor = the operator). A version conflict is reported `refused` and **never retried**. When
   the item was prepared, add a note that staff preparation is now stale. Dry run reports `would retire` (for a held planned create:
   `would retire after create`). This is the one place the seed changes stored content; it only ever takes a held item **out**.
   Known window: on a fresh database the import creates `mil-a7` approved and the next statement retires it (two transactions). Dev
   demo seed only; accepted.

**Limit (not fixed in Wave A):** the hold binds the demo seed only. An Admin client-sheet import of the Military sheet that still lists
`mil-a7` re-approves it (`import-plan.ts` reactivate). Until Q10 is answered, staff must retire it again or check the diff. Enforcing
holds in the importer is a follow-up (TASKS). Unity holds its own copy of the Military content; the root session is told to brief Unity
to exclude `mil-a7` too.
3. **Never link a held item.** Held items are dropped from `state.items` (stored and planned), with a note line naming the reason.
   The file itself is still uploaded as an unverified, unpublished photo (it is a real client photo; it may become `mil-a5`'s), and is
   then reported "no question".
4. `mil-a5` is not touched: its sheet file is still missing and stays unlinked.

### A3. Tests

- `test/demo-seed.test.ts`, block "content holds" (unit; kept in an already-included file because `vitest.config.ts` belongs to the
  concurrent session): matches `mil-a7` with its file (case/space variants); releases when the file changes; never
  matches `mil-a5` or another module; ids and files exist in the client sheet (read via the existing sheet reader if the docs folder is
  present, else skipped like the existing client-file test).
- `test/demo-seed.e2e.test.ts` (synthetic folders): a held row is retired and unlinked on first apply; a second apply is "unchanged",
  not refused, and the item stays retired; a staff restore is left alone; a dry run writes nothing and says "would retire".
- The client-files test (`… loads 31 + 31 questions, 66 photos and the links`) is updated: 29 Military links (31 rows; `mil-a5`'s file
  was never delivered; `mil-a7` held), `mil-a7` retired.

### A4. Hosted dev: PARKED (user ruling 2026-12-01: keep `mil-a7` on dev as is and ask Josh whether the photo is genuinely a B-1B)

The steps below are kept for when Josh answers Q10 and the user signs off.

Dev has `mil-a7` approved and linked (seed 2026-11-23). Steps are in the session report and in `docs/TASKS.md` once signed off:
read the item's version from `GET …/items` right before → `POST /v1/admin/content/aircraft-identifier-military/items/mil-a7/retire`
`{ "version": n }` with an admin token (on 409: re-read and ask, no loop) → `GET …/items` shows it retired. No release check is
needed: the release read has no item ids, releases are recorded-not-delivered, and activation already refuses a retired item
(`release-rules.ts`). The C-17 photo's media item stays published (it is a correct photo of a C-17, with its credit); nothing is
withdrawn. A dev seed run before Wave A is deployed would refuse Military (the reactivation diff): harmless.

No contract or `openapi.yaml` change, no migration, no `contracts/` regeneration.

## Recorded, not built (items 2–7)

### 2. Clipper Cards (`Clipper_Cards_Master/`, 2026-11-28)

Counted from `master_inventory.csv`: **48 cards, 23 Commercial, 25 Military** (the brief says 49 / 26; the folder has 48 PNGs).

- **Military groups by family** (in effect C14/J2). Today the key is `mil:` + normalised answer text (A14), frozen at import, so the
  three C-130 answers are three Cards, and `F-35A` ≠ the card "F-35 Lightning II". The card names are the family list:
  C-130 + C-130J + HC-130J → "Lockheed C-130 Hercules"; F/A-18E/F → "Boeing F/A-18 Super Hornet"; F-35A → "…F-35 Lightning II";
  Mirage IIIE → "Dassault Mirage III"; MiG-29UB Fulcrum-B → "Mikoyan MiG-29 Fulcrum"; FT-7BGI → "Chengdu FT-7"; C-47 Skytrain →
  "Douglas C-47 Skytrain"; "Warthog A-10 Thunderbolt II" → "Fairchild A-10 Thunderbolt II"; TBF / TBM → "Grumman TBF Avenger".
  B-1B has no card; UH-60 has a card and no question. Changing the key is a rules change mirrored with Unity (`aircraft-tags.ts`,
  `clipper-cards.ts`, frozen `card_key` on stored items) and needs a plan of its own.
- **Commercial family table vs the 23 cards** (`SEED_COMMERCIAL_CARD_KEYS`): cards with **no backend family**: ERJ-140, Dash 8,
  MD-80, MD-11, DC-3, Cessna 208 Caravan; **CRJ700 and CRJ900 are two cards, the backend has one `CRJ`**; backend families with **no
  card**: 707, 727, A220, A300, A310, A318, DC-8. The families come from Unity's `identifier_questions.json`; fix together with Unity.
- **Reachability, earnable today** (Cards come from answered questions; J3: Military counts; Military by family as the card names
  imply). The 31 Commercial questions use 9 families (737, 757, 767, 777, 787, A320, A330, A380, E175), so about **33** Cards are
  earnable (9 + 24 Military): Curator of the Skies (25) ✓; Fleet Admiral (50) short by ~17; Executive Platinum (100) out; Great Rivalry
  3 Airbus vs 8 Boeing; Heavy Metal 4 of 5; Regional 1 of 5 (all 48 cards hold only 4 regional jets; the Dash 8 is a turboprop);
  Rotorhead 2 (AW139, AS332); Quad-Engine Royalty A380 + C-17, and the C-17 depends on `mil-a5`, whose photo was never delivered.
  Counting all 48 cards: Fleet Admiral short by 2, Great Rivalry 7 Airbus, Rotorhead 3. Thresholds unchanged; asked of Josh
  (more Commercial questions for the 14 carded types with none? does a turboprop count for Regional? a UH-60 question?).
- "Boeing F/A-18 Super Hornet" and "Sikorsky UH-60 Black Hawk" are already provisional keys in `aircraft-tags.ts`. The C-130 /
  C-130J / HC-130J grouping is implied by the card name, not a client ruling: confirm (C14/J2).
- Photographer credit is empty for all 23 Commercial cards and for 5 Military ones (Typhoon, Wirraway, T-28, UH-60, TBF; the brief
  says 7). Q11.

### 3. Liveries (OI-12) — TASKS "Final scope" item 8

Bought with Miles and kept; free while the Pass is active and removed when it lapses. Two sources on one entitlement: `miles_purchase`
(permanent, a Miles spend ledger kind, not a bought-Miles pack) and `pass` (derived from `first_class_until`, never stored as owned).
Effective = owned OR Pass active. A Miles purchase made while the Pass covers the livery is still kept (ASSUMPTION test when built).
Revoked active theme falls back to Chartroom (brief assumption; Unity's side). **No Miles price (Q3): build waits; never invent one.**

### 4. Member downloads (OI-17 decided) — MG-FCP-05 / AD-FCP-02

Josh's own photos only. Shape (proposed, not reviewed; waits on Q6): `download_collections` (aircraft type label, e.g. "737"; status; order) → `download_items`
(collection, media item, variant `desktop` | `phone`, width, height). Staff-owned media (owner = an admin), never photographer
submissions. Member gate = Pass active. Waits on the collections themselves (Q6).

### 5. SH-11 shapes

- **Aviation Community**: TASKS "Final scope" item 11 already plans it as a site-only CMS document like `faq`, seven fixed categories
  (Plane Spotting, Simulators, Mobile Games, Travel Forums, Aviation Events, Travel Sites, Airplane Information). Entries wait on Q17.
- **Marketplace**: affiliate links only, no checkout. If the data lives in the backend, the same CMS-document route is the cheapest
  fit: categories (§1.1 of the brief, 11 preliminary, with sub-categories) + products (image, description, information, outbound
  affiliate URL, "Check it out"). Travel Credit Cards stays unbuilt until Josh has a programme and its wording. Products wait on Q16.

### 6. FAQ

The text is `../../../docs/flight-manual.md` (95 questions). It becomes the `faq` document (6.9, built) when the website loads it on dev;
Josh edits it himself (admin). Backend work: none. Placeholders and the email address wait on Josh (brief §2.4).

### 7. OI-34

The Flight Manual says ATC Match matches five airports with five codes. TASKS already records OI-34 as **decided 2026-12-01: 5 pairs per
round** (final scope); the Flight Manual is supporting evidence, logged in TASKS item 9.
