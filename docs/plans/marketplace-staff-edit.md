# Plan: Marketplace staff create, rename and link edit (T51, AD-MKT-01/02/05)

Source: pipeline Task 51 (`../../tasks/todo.md`), ruling **M7** (user, 2026-12-14) in `../../docs/briefs/marketplace-bookshop-2026-12-04.md`,
which lifts M5 for exactly three staff actions. M5 still stands for the title and description of existing products: they change only by
re-import. No retailer other than Bookshop (CQ-2). Base: `docs/plans/marketplace.md` (0.38.0, migration 0036).

Status: **built (local) 2026-12-14, API 0.60.0, migration 0050** (contract 50cccc9 as 0.59.0). Versions are the next free ones at commit time; expected: contract `x-planned` **API 0.59.0**, build **0.60.0** with **migration 0050**
(`test/migration-0050.e2e.test.ts`). Identifier S2 moves to 0051 (and its test to `migration-0051`): the contract commit repoints
`docs/plans/server-dealt-identifier.md`, `server-dealt-airport-spotter.md`, `server-dealt-matching.md` and `potd-aircraft-featured-order.md`.

## Routes (all `@Roles("admin")`, `@SkipClientVersion`, `@SessionCookieAllowed`, like the existing desk)

The demo account never holds `admin` (RolesGuard strips it), so it gets 403 like any non-admin. An e2e test proves that per route.

Check order: 400 structure (zod strict; ids positive ints as `productId` today) → 422 stateless values (the shared text and link
checks) → lock (below) → row FOR UPDATE where a row exists → 404 → 409 `version_conflict` → 422 database-dependent values (parent is
top-level, subcategory has a parent, link ISBN equals stored ISBN) → 409 `already_exists` → write and audit, one transaction. Parent and
subcategory checks need no row lock: `parent_id` never changes (no move or delete route).

1. **`POST /v1/admin/marketplace/categories`** `{ name, parentId? }` → 201 `MarketplaceCategory` `{ id, parentId, slug, name, version }`.
   - `name`: the import's category check (trim, 1..80, one line, no markup, no control characters, `slugify(name)` not empty).
   - No `parentId` (or null): a top-level category. A `parentId` must name a **top-level** row; a subcategory or unknown id is 422
     `content_invalid` ("two levels only").
   - `slug = slugify(name)`, set once, never changed. 409 `already_exists` when a sibling (another subcategory of the same parent; for a top-level create, another top-level category) has that
     slug or the same name ignoring case.
   - `sort_order` = last among its siblings + 1.
2. **`PATCH /v1/admin/marketplace/categories/{id}`** `{ version, name }` → 200 `MarketplaceCategory`.
   - Name only; the slug stays, so website links survive. Same name check. 409 `already_exists` when `slugify(name)` equals another
     sibling's slug or the name equals a sibling's name ignoring case (so a later sheet row with that name cannot make a look-alike
     category). The same name writes nothing (version unchanged); a case-only change is a rename.
3. **`POST /v1/admin/marketplace/products`** `{ title, author, subcategoryId, description, affiliateUrl }` → 201 `AdminMarketplaceProduct`.
   - Exactly the import's checks, shared code: limits, plain text, one line for title and author (the description keeps `\n` and `\t`,
     `\r\n` normalised as the sheet), Bookshop link shape, ISBN-13 checksum. The stored link is rebuilt from affiliate id and ISBN. No
     Image cell, so no `data-sku` cross-check.
   - `subcategoryId` must be a subcategory; unknown or top-level is 422.
   - `retailer` bookshop, `slug = productSlug(title, isbn)` set once, `published` false, `featured` false, `source_row` NULL, version 1.
   - ISBN (or slug) stored already is 409 `already_exists`, naming the existing product id. A retried create therefore answers 409.
4. **`PATCH /v1/admin/marketplace/products/{id}`** (built) gains `affiliateUrl?`.
   - Same link checks; the link's ISBN must equal the stored ISBN (422 "the same book only"; a NULL stored ISBN cannot occur for
     Bookshop, CHECK, and would also be 422). Stored rebuilt. A changed link sets `link_by_staff = true`.
   - Title, description or anything else in the body stays 400 (strict schema).
   - Affiliate ids are reported, never refused (ruling 2026-12-04 for the import, same here): the audit carries the old and new id.

Audit: one `marketplace_edit` row per write. Targets `mkt-<productId>` (as today) and `mkt-category-<id>`. `detail`: ids, versions and a
`diff` of `{ field, from, to }` as the existing PATCH; a link edit adds `affiliateId: { from, to }`; a create carries `created: true`.

## Locks

- Category create, category rename and product create take the import's advisory lock (`marketplace-import`) first: they insert or
  rename against the same unique indexes as the import's find-or-create. Order is always advisory lock, then rows. No timeout: a staff
  write waits for a running import (seconds); accepted.
- `PATCH products/{id}` takes no advisory lock: the row lock and version fence serialise it with an import, whose plan hash holds the
  stored version (unchanged behaviour for publish and feature).
- Fix in passing: `bulkSetPublished` takes the advisory lock too (today it locks rows in id order while an import updates them in sheet
  order: a possible deadlock).
- Unique-index backstop: a 23505 on `marketplace_categories_top_slug`, `_sub_slug`, `marketplace_products_isbn` or `_slug`, caught
  outside the transaction (`rootCause` pattern of `src/forum/forum-admin.service.ts`), maps to 409 `already_exists`; any other stays 500.

## Re-import (decided)

- **Category names: the import keeps the stored name** when the slug path matches (today's behaviour, unchanged), so a staff rename is
  never overwritten. The dry run lists each kept difference as `categoryNamesKept: [{ category, subcategory | null, stored, sheet }]`, and
  each new category whose name equals an existing sibling's name ignoring case as `categoryNameClashes: [{ category, subcategory | null,
  existingSlug }]`. Both are information only and are **not** in the plan hash (a rename between dry run and confirm changes no write).
- **Products: the sheet still wins** (M5). The dry run lists every staff change a confirm would overwrite as `staffOverwrites: [{ row,
  isbn, title, fields, reasons }]`, a subset of `changed`:
  - `reasons` holds `"staff_created"` when the stored product has `source_row` NULL (made by staff), and `"staff_link"` when
    `link_by_staff` is true and `affiliateUrl` is among the changed fields.
  - `staffOverwrites` is in the plan hash basis (it adds no writes; the changed rows and their versions already are).
- An import update sets `link_by_staff = false` (update branch only). An unchanged row is not written: its flag stays, harmless because
  `staff_link` is only reported when the link differs; a staff-created product identical to its sheet row keeps `source_row` NULL. Tests pin both.
- `counts` and the refusal rule are unchanged: a sheet that only differs in category names still returns `applied: false`.
- Release note: the hash basis changes shape, so a dry run taken before the deploy is 409 `plan_changed` after it.

## Data (migration 0050, drizzle-kit generated, `SET LOCAL lock_timeout = '5s'` hand edit as in 0036)

- `marketplace_categories`: `version int NOT NULL DEFAULT 1 CHECK >= 1`, `updated_at timestamptz NULL`, `updated_by text NULL CHECK length
  1..256`, CHECK `(updated_at IS NULL) = (updated_by IS NULL)` (NULL until the first rename).
- `marketplace_products`: `link_by_staff boolean NOT NULL DEFAULT false`.
- Constant defaults: metadata-only, no rewrite; additive, no rollback step. No index. Update the schema comment ("only the importer writes").

## Reads

- Admin category tree nodes gain `version`. `AdminMarketplaceProduct` gains `linkByStaff`. Named in the 0.59.0 contract so T52 can build.
- Public reads are unchanged in shape. A new category with no published product stays hidden; a renamed one shows its new name under the
  same slug.

## Code

- `src/marketplace/bookshop-import.ts`: extract pure `checkCategoryName`, `checkProductText` and `parseBookshopLink` (shape + checksum,
  returns `{ affiliateId, isbn, url }`), each giving a message or the value. `parseBookshopSheet` calls them with the same order and messages.
- `marketplace.service.ts`: `createCategory`, `renameCategory`, `createProduct`; `edit` takes `affiliateUrl`; `plan()` adds the three
  lists; import update clears the flag; `bulkSetPublished` takes the lock.
- `marketplace.controller.ts`: the three routes and strict bodies.
- `src/common/errors.ts` `ERROR_CODES` + openapi Error enum: `already_exists` (planned under `x-planned-enum` in 0.59.0). Nothing existing
  fits (`family_exists`, `callsign_taken` are domain codes). `contracts/` regenerated, never hand-edited.

## Tests

- Unit (`marketplace-import.test.ts`): the extracted checks; parser results and messages unchanged.
- e2e (new `test/marketplace-staff.e2e.test.ts`):
  - categories: create top and sub (also under a top that has products), third level 422, unknown parent 422, duplicate slug 409, name
    clash ignoring case 409, rename keeps slug and public links, rename to a sibling's slug or name 409, case-only rename, stale 409,
    same-name no-op; a new empty category stays publicly hidden; a renamed one shows its new name;
  - products: each bad input 422, unknown or top-level subcategory 422, ISBN from the import 409, starts unpublished, `notInSheet` and
    public reads still right;
  - link edit: other ISBN 422, same ISBN rebuilt and flagged, audit ids, `affiliateUrl` with `title` 400;
  - non-admin and demo 403 on all four; audit rows for `mkt-category-<id>` and products;
  - concurrency: two parallel creates of one slug or one ISBN give 201 and 409; a create waits while the import lock is held in another
    connection; a confirm after a staff create is 409 `plan_changed`;
  - re-import after a rename and a link edit: `categoryNamesKept`, `staff_link`; a staff-created ISBN in the sheet lists `staff_created`;
    confirm applies and clears the flag; flag kept and nothing listed when the sheet link equals the staff link.
- `test/migration-0050.e2e.test.ts`: defaults (existing rows version 1, flag false), CHECKs incl. the pairing; `db:generate` clean.

Not built: slug edit, moving a product, deleting or reordering categories, title/description edit (M5), other retailers (CQ-2), image
upload here (M6 path unchanged). For T52: show the slug before create, since it is permanent.

## Review gate (2026-12-14): senior-lead and backend-expert, both "approve with changes"; all taken above

Sibling name/slug clash on create and rename; check order split (stateless 422 before the lock, row-dependent after 404/409); advisory
lock only for the three inserts/renames, plus `bulkSetPublished`; 23505 backstop by constraint name; `reasons` array; flag lifecycle
pinned by tests; kept names and clashes outside the hash, `staffOverwrites` inside; pairing CHECK; `already_exists` in `ERROR_CODES`;
affiliate id from/to in the audit (reported, not refused, as the 12-04 ruling); version and migration numbers are next-free at commit.
