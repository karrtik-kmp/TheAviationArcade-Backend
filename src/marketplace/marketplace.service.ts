import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { and, asc, count, desc, eq, ilike, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { ApiError } from "../common/errors.js";
import { canonicalJson } from "../content/import-plan.js";
import { formatMediaId } from "../content/item-media-id.js";
import { readFirstSheet, SpreadsheetError } from "../content/xlsx.js";
import { databaseNow } from "../database/clock.js";
import { rootCause } from "../database/database-errors.js";
import { DatabaseService } from "../database/database.module.js";
import type { Database, Tx } from "../database/database.module.js";
import { adminAudit, marketplaceCategories, marketplaceProducts, mediaItems } from "../db/schema.js";
import { bookshopParts, checkCategoryName, checkProductText, parseBookshopLink, parseBookshopSheet, productSlug, slugify } from "./bookshop-import.js";
import type { BookshopRow, RowIssue } from "./bookshop-import.js";

type Reader = Database | Tx;
type CategoryRow = typeof marketplaceCategories.$inferSelect;
type ProductRow = typeof marketplaceProducts.$inferSelect;
type Outcome<T> = { ok: true; value: T } | { ok: false; error: ApiError };

/** Fields an import may change. `published`, `featured` and the image are staff decisions and never touched by an import. */
const IMPORT_FIELDS = ["title", "author", "category", "affiliateUrl", "description"] as const;
type ImportField = (typeof IMPORT_FIELDS)[number];

const IMPORT_LOCK = sql`SELECT pg_advisory_xact_lock(hashtextextended('marketplace-import', 0))`;

export type ImportReport = {
  planHash: string;
  counts: { rows: number; added: number; changed: number; unchanged: number; rejected: number; notInSheet: number };
  /** Every Bookshop affiliate id the valid rows use; more than one usually means a pasted link from someone else's account. */
  affiliateIds: string[];
  categoriesAdded: { category: string; subcategory: string }[];
  added: { row: number; isbn: string; title: string }[];
  changed: { row: number; isbn: string; title: string; fields: ImportField[] }[];
  rejected: RowIssue[];
  /** Information only, NOT in the plan hash: the import keeps the stored category name, so a staff rename is never overwritten. */
  categoryNamesKept: { category: string; subcategory: string | null; stored: string; sheet: string }[];
  /** Information only, NOT in the plan hash: a new category whose name equals an existing sibling's ignoring case. */
  categoryNameClashes: { category: string; subcategory: string | null; existingSlug: string }[];
  /** A subset of `changed`: staff work a confirm would overwrite (the sheet wins, M5). IN the plan hash basis. */
  staffOverwrites: { row: number; isbn: string; title: string; fields: ImportField[]; reasons: ("staff_created" | "staff_link")[] }[];
};

type Planned = {
  report: ImportReport;
  rows: BookshopRow[];
  changedIds: Map<string, number>; // isbn -> product id
};

const key = (category: string, subcategory: string) => `${slugify(category)}/${slugify(subcategory)}`;

/** Diff the parsed sheet against the stored products. Pure apart from its inputs. */
function plan(rows: BookshopRow[], rejected: RowIssue[], categories: CategoryRow[], products: ProductRow[]): Planned {
  const top = new Map(categories.filter((c) => c.parentId === null).map((c) => [c.id, c]));
  const pathById = new Map<number, string>();
  for (const c of categories) {
    const parent = c.parentId === null ? undefined : top.get(c.parentId);
    if (parent) pathById.set(c.id, `${parent.slug}/${c.slug}`);
  }
  const known = new Set(pathById.values());
  const topBySlug = new Map([...top.values()].map((c) => [c.slug, c]));
  const subByPath = new Map(categories.filter((c) => pathById.has(c.id)).map((c) => [pathById.get(c.id) as string, c]));
  const byIsbn = new Map(products.filter((p) => p.isbn !== null).map((p) => [p.isbn as string, p]));

  const categoriesAdded: ImportReport["categoriesAdded"] = [];
  const added: ImportReport["added"] = [];
  const changed: ImportReport["changed"] = [];
  const categoryNamesKept: ImportReport["categoryNamesKept"] = [];
  const categoryNameClashes: ImportReport["categoryNameClashes"] = [];
  const staffOverwrites: ImportReport["staffOverwrites"] = [];
  const reported = new Set<string>();
  const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const changedIds = new Map<string, number>();
  const basis: unknown[] = [];
  for (const row of rows) {
    const path = key(row.category, row.subcategory);
    const topStored = topBySlug.get(slugify(row.category));
    if (topStored && topStored.name !== row.category && !reported.has(`k:${topStored.slug}`)) {
      reported.add(`k:${topStored.slug}`);
      categoryNamesKept.push({ category: topStored.name, subcategory: null, stored: topStored.name, sheet: row.category });
    }
    const subStored = subByPath.get(path);
    if (topStored && subStored && subStored.name !== row.subcategory && !reported.has(`k:${path}`)) {
      reported.add(`k:${path}`);
      categoryNamesKept.push({ category: topStored.name, subcategory: subStored.name, stored: subStored.name, sheet: row.subcategory });
    }
    if (!topStored && !reported.has(`c:${slugify(row.category)}`)) {
      reported.add(`c:${slugify(row.category)}`);
      const twin = [...top.values()].find((c) => sameName(c.name, row.category));
      if (twin) categoryNameClashes.push({ category: row.category, subcategory: null, existingSlug: twin.slug });
    }
    if (!known.has(path)) {
      known.add(path);
      categoriesAdded.push({ category: row.category, subcategory: row.subcategory });
      if (topStored && !reported.has(`c:${path}`)) {
        reported.add(`c:${path}`);
        const twin = categories.find((c) => c.parentId === topStored.id && sameName(c.name, row.subcategory));
        if (twin) categoryNameClashes.push({ category: row.category, subcategory: row.subcategory, existingSlug: twin.slug });
      }
    }
    const stored = byIsbn.get(row.isbn);
    if (!stored) {
      added.push({ row: row.row, isbn: row.isbn, title: row.title });
      basis.push({ add: row });
      continue;
    }
    const fields = IMPORT_FIELDS.filter((field) =>
      field === "category" ? pathById.get(stored.categoryId) !== path : stored[field] !== row[field],
    );
    if (fields.length > 0) {
      changed.push({ row: row.row, isbn: row.isbn, title: row.title, fields });
      changedIds.set(row.isbn, stored.id);
      const reasons: ImportReport["staffOverwrites"][number]["reasons"] = [];
      if (stored.sourceRow === null) reasons.push("staff_created");
      if (stored.linkByStaff && fields.includes("affiliateUrl")) reasons.push("staff_link");
      if (reasons.length > 0) staffOverwrites.push({ row: row.row, isbn: row.isbn, title: row.title, fields, reasons });
      // The stored version is part of the basis: a write between dry run and confirm makes the confirm stale.
      basis.push({ change: row, id: stored.id, version: stored.version });
    }
  }
  const inSheet = new Set(rows.map((r) => r.isbn));
  const report: ImportReport = {
    planHash: createHash("sha256").update(canonicalJson({ kind: "marketplace-import", categoriesAdded, basis, staffOverwrites })).digest("hex"),
    counts: {
      rows: rows.length + rejected.length,
      added: added.length,
      changed: changed.length,
      unchanged: rows.length - added.length - changed.length,
      rejected: rejected.length,
      notInSheet: products.filter((p) => p.isbn !== null && !inSheet.has(p.isbn)).length,
    },
    affiliateIds: [...new Set(rows.map((r) => bookshopParts(r.affiliateUrl)?.affiliateId ?? ""))].sort(),
    categoriesAdded,
    added,
    changed,
    rejected,
    categoryNamesKept,
    categoryNameClashes,
    staffOverwrites,
  };
  return { report, rows, changedIds };
}

export type PublicProduct = {
  id: number;
  slug: string;
  title: string;
  author: string;
  category: { slug: string; name: string };
  subcategory: { slug: string; name: string };
  retailer: string;
  affiliateUrl: string;
  isbn: string | null;
  bookshop: { affiliateId: string; isbn: string } | null;
  description: string;
  imageMediaId: string | null;
  featured: boolean;
};
export type AdminProduct = Omit<PublicProduct, "imageMediaId"> & {
  imageMediaId: string | null;
  /** False when the linked image is not published (withdrawn or still in review): the public read then shows no image. */
  imageLive: boolean;
  published: boolean;
  version: number;
  sourceRow: number | null;
  /** True while the stored link was set by a staff edit; a re-import that rewrites the link clears it. */
  linkByStaff: boolean;
  createdAt: string;
  updatedAt: string;
};

export type ProductEdit = {
  version: number;
  published?: boolean | undefined;
  featured?: boolean | undefined;
  imageMediaId?: number | null | undefined;
  affiliateUrl?: string | undefined;
};
export type ProductCreate = { title: string; author: string; subcategoryId: number; description: string; affiliateUrl: string };
export type CategoryView = { id: number; parentId: number | null; slug: string; name: string; version: number };

/** The unique indexes a staff write can race on, by constraint name (23505 backstop). */
const UNIQUE_CLASH: Record<string, string> = {
  marketplace_categories_top_slug: "A category with that slug already exists.",
  marketplace_categories_sub_slug: "A subcategory with that slug already exists in that category.",
  marketplace_products_isbn: "A product with that ISBN already exists.",
  marketplace_products_slug: "A product with that slug already exists.",
};

const invalid = (message: string) => ({ ok: false as const, error: new ApiError(422, "content_invalid", `${message} Nothing was written.`) });
const toCategory = (c: CategoryRow): CategoryView => ({ id: c.id, parentId: c.parentId, slug: c.slug, name: c.name, version: c.version });

@Injectable()
export class MarketplaceService {
  constructor(private readonly database: DatabaseService) {}

  private async planFrom(db: Reader, bytes: Uint8Array): Promise<Planned> {
    let parsed: ReturnType<typeof parseBookshopSheet>;
    try {
      parsed = parseBookshopSheet(await readFirstSheet(bytes));
    } catch (error) {
      // File-level problems (not an xlsx, too big, no header row) are 400, as in the content import.
      if (error instanceof SpreadsheetError) throw new ApiError(400, "invalid_request", error.message);
      throw error;
    }
    const [categories, products] = await Promise.all([db.select().from(marketplaceCategories), db.select().from(marketplaceProducts)]);
    return plan(parsed.rows, parsed.issues, categories, products);
  }

  async dryRunImport(bytes: Uint8Array): Promise<ImportReport & { dryRun: true }> {
    return { dryRun: true, ...(await this.planFrom(this.database.db, bytes)).report };
  }

  /**
   * Writes the plan. Anything to write needs `confirm` = the planHash of a dry run (missing: 422 import_invalid; stale: 409 plan_changed).
   * One transaction under an advisory lock, so two imports serialise instead of colliding on the unique indexes.
   */
  async applyImport(bytes: Uint8Array, fileName: string, principal: string, confirm: string | undefined): Promise<ImportReport & { applied: boolean }> {
    const early = await this.planFrom(this.database.db, bytes); // parse errors and a missing confirm fail before any lock
    const refusal = this.refusal(early.report, confirm);
    if (refusal) throw refusal;
    if (early.report.counts.added + early.report.counts.changed === 0) return { applied: false, ...early.report };

    const outcome = await this.database.withTransaction(async (tx): Promise<Outcome<ImportReport>> => {
      await tx.execute(IMPORT_LOCK);
      const planned = await this.planFrom(tx, bytes);
      const late = this.refusal(planned.report, confirm);
      if (late) return { ok: false, error: late };
      const now = await databaseNow(tx);
      const categoryIds = await this.ensureCategories(tx, planned.rows, principal, now);
      const added = new Set(planned.report.added.map((a) => a.isbn));
      for (const row of planned.rows) {
        const values = {
          title: row.title,
          author: row.author,
          categoryId: categoryIds.get(key(row.category, row.subcategory)) as number,
          affiliateUrl: row.affiliateUrl,
          description: row.description,
          sourceRow: row.row,
          updatedAt: now,
          updatedBy: principal,
        };
        if (added.has(row.isbn)) {
          await tx.insert(marketplaceProducts).values({
            ...values,
            slug: productSlug(row.title, row.isbn),
            retailer: "bookshop",
            isbn: row.isbn,
            createdAt: now,
            createdBy: principal,
          });
        } else {
          const id = planned.changedIds.get(row.isbn);
          if (id !== undefined) {
            await tx.update(marketplaceProducts).set({ ...values, linkByStaff: false, version: sql`${marketplaceProducts.version} + 1` }).where(eq(marketplaceProducts.id, id));
          }
        }
      }
      await tx.insert(adminAudit).values({
        actor: principal,
        action: "marketplace_import",
        target: "bookshop",
        detail: { fileName, planHash: planned.report.planHash, counts: planned.report.counts, categoriesAdded: planned.report.categoriesAdded.length },
        createdAt: now,
      });
      return { ok: true, value: planned.report };
    });
    if (!outcome.ok) throw outcome.error;
    return { applied: true, ...outcome.value };
  }

  private refusal(report: ImportReport, confirm: string | undefined): ApiError | undefined {
    const writes = report.counts.added + report.counts.changed;
    if (confirm === undefined) {
      if (writes === 0) return undefined;
      return new ApiError(
        422,
        "import_invalid",
        `This import would add ${report.counts.added} and change ${report.counts.changed} product(s). Run it with ?dryRun=true first, review the report, then repeat it with ?confirm=<planHash> from that dry run. Nothing was imported.`,
      );
    }
    if (confirm !== report.planHash) {
      return new ApiError(409, "plan_changed", "The products or the sheet changed since the dry run, so the confirmed plan no longer applies. Run a new dry run and review it. Nothing was imported.");
    }
    return undefined;
  }

  /** Find or create every category and subcategory the rows use; new ones are appended in sheet order. Returns path -> subcategory id. */
  private async ensureCategories(tx: Tx, rows: BookshopRow[], principal: string, now: Date): Promise<Map<string, number>> {
    const all = await tx.select().from(marketplaceCategories);
    const topBySlug = new Map(all.filter((c) => c.parentId === null).map((c) => [c.slug, c]));
    const subByPath = new Map<string, number>();
    for (const c of all) {
      const parent = all.find((p) => p.id === c.parentId && p.parentId === null);
      if (parent) subByPath.set(`${parent.slug}/${c.slug}`, c.id);
    }
    const nextOrder = (parentId: number | null) => Math.max(-1, ...all.filter((c) => c.parentId === parentId).map((c) => c.sortOrder)) + 1;
    for (const row of rows) {
      const path = key(row.category, row.subcategory);
      if (subByPath.has(path)) continue;
      let parent = topBySlug.get(slugify(row.category));
      if (!parent) {
        [parent] = await tx
          .insert(marketplaceCategories)
          .values({ parentId: null, slug: slugify(row.category), name: row.category, sortOrder: nextOrder(null), createdAt: now, createdBy: principal })
          .returning();
        all.push(parent as CategoryRow);
        topBySlug.set((parent as CategoryRow).slug, parent as CategoryRow);
      }
      const parentId = (parent as CategoryRow).id;
      const [sub] = await tx
        .insert(marketplaceCategories)
        .values({ parentId, slug: slugify(row.subcategory), name: row.subcategory, sortOrder: nextOrder(parentId), createdAt: now, createdBy: principal })
        .returning();
      all.push(sub as CategoryRow);
      subByPath.set(path, (sub as CategoryRow).id);
    }
    return subByPath;
  }

  // ---- reads ----

  private async categoryTree(onlyPublished: boolean) {
    const categories = await this.database.db.select().from(marketplaceCategories).orderBy(asc(marketplaceCategories.sortOrder), asc(marketplaceCategories.id));
    const counts = await this.database.db
      .select({ categoryId: marketplaceProducts.categoryId, published: marketplaceProducts.published, n: count() })
      .from(marketplaceProducts)
      .groupBy(marketplaceProducts.categoryId, marketplaceProducts.published);
    const tally = (id: number, published: boolean) => counts.filter((c) => c.categoryId === id && (!published || c.published)).reduce((n, c) => n + c.n, 0);
    return categories
      .filter((c) => c.parentId === null)
      .map((top) => {
        const subcategories = categories
          .filter((c) => c.parentId === top.id)
          .map((sub) => ({ id: sub.id, slug: sub.slug, name: sub.name, version: sub.version, published: tally(sub.id, true), total: tally(sub.id, false) }))
          .filter((sub) => !onlyPublished || sub.published > 0);
        return {
          id: top.id,
          slug: top.slug,
          name: top.name,
          version: top.version,
          published: subcategories.reduce((n, s) => n + s.published, 0),
          total: subcategories.reduce((n, s) => n + s.total, 0),
          subcategories,
        };
      })
      .filter((top) => !onlyPublished || top.published > 0);
  }

  async adminCategories() {
    return { categories: await this.categoryTree(false) };
  }

  async publicCategories() {
    const tree = await this.categoryTree(true);
    return {
      categories: tree.map((top) => ({
        slug: top.slug,
        name: top.name,
        count: top.published,
        subcategories: top.subcategories.map((s) => ({ slug: s.slug, name: s.name, count: s.published })),
      })),
    };
  }

  /** Products with their category names and whether their image is published. */
  private productQuery() {
    const parent = sql`parent`;
    return this.database.db
      .select({
        product: marketplaceProducts,
        subSlug: marketplaceCategories.slug,
        subName: marketplaceCategories.name,
        topSlug: sql<string>`${parent}.slug`,
        topName: sql<string>`${parent}.name`,
        imageLive: sql<boolean>`coalesce(${mediaItems.state} = 'published', false)`,
      })
      .from(marketplaceProducts)
      .innerJoin(marketplaceCategories, eq(marketplaceCategories.id, marketplaceProducts.categoryId))
      .innerJoin(sql`marketplace_categories AS parent`, sql`${parent}.id = ${marketplaceCategories.parentId}`)
      .leftJoin(mediaItems, eq(mediaItems.id, marketplaceProducts.imageMediaId));
  }

  /** `q`: every whitespace-separated word must appear (case-insensitive, literal) in the title, author or description. */
  async publicProducts(q: string | undefined, category: string | undefined, subcategory: string | undefined, page: number, pageSize: number) {
    // shortcut: ILIKE scans every published row (56 today); add pg_trgm or unaccent if the catalogue grows to thousands.
    const words = (q ?? "").split(/\s+/).filter(Boolean).map((w) => `%${w.replace(/[\\%_]/g, "\\$&")}%`);
    const where = and(
      eq(marketplaceProducts.published, true),
      category === undefined ? undefined : sql`parent.slug = ${category}`,
      subcategory === undefined ? undefined : eq(marketplaceCategories.slug, subcategory),
      ...words.map((w) => or(ilike(marketplaceProducts.title, w), ilike(marketplaceProducts.author, w), ilike(marketplaceProducts.description, w))),
    );
    const rows = await this.productQuery()
      .where(where)
      .orderBy(desc(marketplaceProducts.featured), asc(marketplaceProducts.title), asc(marketplaceProducts.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    const [total] = await this.database.db
      .select({ n: count() })
      .from(marketplaceProducts)
      .innerJoin(marketplaceCategories, eq(marketplaceCategories.id, marketplaceProducts.categoryId))
      .innerJoin(sql`marketplace_categories AS parent`, sql`parent.id = ${marketplaceCategories.parentId}`)
      .where(where);
    return { products: rows.map(toPublic), page, pageSize, total: total?.n ?? 0 };
  }

  async publicProduct(idOrSlug: string): Promise<PublicProduct> {
    const match = /^[1-9][0-9]{0,14}$/.test(idOrSlug) ? eq(marketplaceProducts.id, Number(idOrSlug)) : eq(marketplaceProducts.slug, idOrSlug);
    const [row] = await this.productQuery().where(and(match, eq(marketplaceProducts.published, true)));
    if (!row) throw new ApiError(404, "not_found", "No such product.");
    return toPublic(row);
  }

  async adminProducts(categoryId: number | undefined, page: number, pageSize: number) {
    const where = categoryId === undefined ? undefined : eq(marketplaceProducts.categoryId, categoryId);
    const rows = await this.productQuery()
      .where(where)
      .orderBy(asc(sql`parent.sort_order`), asc(marketplaceCategories.sortOrder), asc(marketplaceProducts.title), asc(marketplaceProducts.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    const [total] = await this.database.db.select({ n: count() }).from(marketplaceProducts).where(where);
    return { products: rows.map(toAdmin), page, pageSize, total: total?.n ?? 0 };
  }

  // ---- bulk publish (operator command scripts/marketplace-publish.mjs) ----

  /**
   * Publish (or unpublish) every product of a category, optionally one subcategory, or of all categories when `category` is
   * undefined. Only products not already in that state change: each gets version + 1 and its own `marketplace_edit` audit row, as a
   * PATCH would. `apply: false` reports and writes nothing. An unknown slug is 404 `not_found`.
   */
  async bulkSetPublished(
    filter: { category?: string | undefined; subcategory?: string | undefined },
    published: boolean,
    actor: string,
    apply: boolean,
  ): Promise<{ matched: number; changed: { id: number; title: string }[] }> {
    return this.database.withTransaction(async (tx) => {
      await tx.execute(IMPORT_LOCK); // an import updates rows in sheet order, this in id order: serialise them
      const categories = await tx.select().from(marketplaceCategories);
      const tops = categories.filter((c) => c.parentId === null && (filter.category === undefined || c.slug === filter.category));
      if (filter.category !== undefined && tops.length === 0) throw new ApiError(404, "not_found", `No category "${filter.category}".`);
      const subs = categories.filter(
        (c) => tops.some((t) => t.id === c.parentId) && (filter.subcategory === undefined || c.slug === filter.subcategory),
      );
      if (filter.subcategory !== undefined && subs.length === 0) {
        throw new ApiError(404, "not_found", `No subcategory "${filter.subcategory}" under "${filter.category}".`);
      }
      const subIds = subs.map((c) => c.id);
      if (subIds.length === 0) return { matched: 0, changed: [] };
      const inScope = inArray(marketplaceProducts.categoryId, subIds);
      const [matched] = await tx.select({ n: count() }).from(marketplaceProducts).where(inScope);
      const rows = await tx
        .select({ id: marketplaceProducts.id, title: marketplaceProducts.title, version: marketplaceProducts.version })
        .from(marketplaceProducts)
        .where(and(inScope, eq(marketplaceProducts.published, !published)))
        .orderBy(asc(marketplaceProducts.id))
        .for("update");
      if (apply && rows.length > 0) {
        const now = await databaseNow(tx);
        await tx
          .update(marketplaceProducts)
          .set({ published, version: sql`${marketplaceProducts.version} + 1`, updatedAt: now, updatedBy: actor })
          .where(inArray(marketplaceProducts.id, rows.map((r) => r.id)));
        await tx.insert(adminAudit).values(
          rows.map((r) => ({
            actor,
            action: "marketplace_edit" as const,
            target: `mkt-${r.id}`,
            detail: { productId: r.id, fromVersion: r.version, version: r.version + 1, diff: [{ field: "published", from: !published, to: published }] },
            createdAt: now,
          })),
        );
      }
      return { matched: matched?.n ?? 0, changed: rows.map(({ id, title }) => ({ id, title })) };
    });
  }

  // ---- staff edit ----

  /** 23505 on a staff write's unique index (a race the checks missed) is 409 `already_exists`; anything else is rethrown. */
  private async uniqueGuard<T>(run: () => Promise<T>, existingByIsbn?: string): Promise<T> {
    try {
      return await run();
    } catch (error) {
      const cause = rootCause(error) as { code?: unknown; constraint?: unknown } | null;
      const message = cause?.code === "23505" && typeof cause.constraint === "string" ? UNIQUE_CLASH[cause.constraint] : undefined;
      if (message) {
        // Product create: name the winner of the race so the Admin can open it (re-read after the failed transaction).
        const [winner] = existingByIsbn === undefined ? [] : await this.database.db.select({ id: marketplaceProducts.id }).from(marketplaceProducts).where(eq(marketplaceProducts.isbn, existingByIsbn));
        throw new ApiError(409, "already_exists", `${message}${winner ? ` It is product ${winner.id}.` : ""} Nothing was written.`, {}, winner ? { existingId: Number(winner.id) } : {});
      }
      throw error;
    }
  }

  /** A sibling with the slug, or the same name ignoring case (`exceptId`: the row being renamed). */
  private async siblingClash(tx: Tx, parentId: number | null, slug: string, name: string, exceptId?: number): Promise<CategoryRow | undefined> {
    const siblings = await tx
      .select()
      .from(marketplaceCategories)
      .where(and(parentId === null ? isNull(marketplaceCategories.parentId) : eq(marketplaceCategories.parentId, parentId), exceptId === undefined ? undefined : ne(marketplaceCategories.id, exceptId)));
    return siblings.find((c) => c.slug === slug || c.name.toLowerCase() === name.toLowerCase());
  }

  private clash(what: string, other: CategoryRow) {
    return { ok: false as const, error: new ApiError(409, "already_exists", `${what} clashes with the existing "${other.name}" (slug ${other.slug}). Nothing was written.`) };
  }

  /** Staff create of a category (no parent) or subcategory (a top-level parent). The slug is set once from the name. */
  async createCategory(body: { name: string; parentId?: number | null | undefined }, principal: string): Promise<CategoryView> {
    const checked = checkCategoryName(body.name);
    if (!checked.ok) throw new ApiError(422, "content_invalid", `${checked.message} Nothing was written.`);
    const name = checked.value;
    const slug = slugify(name);
    const parentId = body.parentId ?? null;
    return this.uniqueGuard(async () => {
      const outcome = await this.database.withTransaction(async (tx): Promise<Outcome<CategoryRow>> => {
        await tx.execute(IMPORT_LOCK);
        if (parentId !== null) {
          const [parent] = await tx.select().from(marketplaceCategories).where(eq(marketplaceCategories.id, parentId));
          if (!parent || parent.parentId !== null) return invalid("parentId must name a top-level category (two levels only).");
        }
        const clash = await this.siblingClash(tx, parentId, slug, name);
        if (clash) return this.clash(`The name "${name}"`, clash);
        const siblings = await tx
          .select({ sortOrder: marketplaceCategories.sortOrder })
          .from(marketplaceCategories)
          .where(parentId === null ? isNull(marketplaceCategories.parentId) : eq(marketplaceCategories.parentId, parentId));
        const now = await databaseNow(tx);
        const [row] = await tx
          .insert(marketplaceCategories)
          .values({ parentId, slug, name, sortOrder: Math.max(-1, ...siblings.map((c) => c.sortOrder)) + 1, createdAt: now, createdBy: principal })
          .returning();
        await tx.insert(adminAudit).values({
          actor: principal,
          action: "marketplace_edit",
          target: `mkt-category-${row!.id}`,
          detail: { categoryId: row!.id, parentId, version: 1, created: true, diff: [{ field: "name", from: null, to: name }] },
          createdAt: now,
        });
        return { ok: true, value: row! };
      });
      if (!outcome.ok) throw outcome.error;
      return toCategory(outcome.value);
    });
  }

  /** Staff rename: the name only, the slug stays. Same name writes nothing; a case-only change is a rename. */
  async renameCategory(id: number, body: { version: number; name: string }, principal: string): Promise<CategoryView> {
    const checked = checkCategoryName(body.name);
    if (!checked.ok) throw new ApiError(422, "content_invalid", `${checked.message} Nothing was changed.`);
    const name = checked.value;
    return this.uniqueGuard(async () => {
      const outcome = await this.database.withTransaction(async (tx): Promise<Outcome<CategoryRow>> => {
        await tx.execute(IMPORT_LOCK);
        const [stored] = await tx.select().from(marketplaceCategories).where(eq(marketplaceCategories.id, id)).for("update");
        if (!stored) return { ok: false, error: new ApiError(404, "not_found", "No such category.") };
        if (stored.version !== body.version) {
          return { ok: false, error: new ApiError(409, "version_conflict", `The category is at version ${stored.version}, not ${body.version}. Reload it and apply the change again. Nothing was changed.`) };
        }
        if (stored.name === name) return { ok: true, value: stored };
        const clash = await this.siblingClash(tx, stored.parentId, slugify(name), name, id);
        if (clash) return this.clash(`The name "${name}"`, clash);
        const now = await databaseNow(tx);
        const [row] = await tx
          .update(marketplaceCategories)
          .set({ name, version: stored.version + 1, updatedAt: now, updatedBy: principal })
          .where(eq(marketplaceCategories.id, id))
          .returning();
        await tx.insert(adminAudit).values({
          actor: principal,
          action: "marketplace_edit",
          target: `mkt-category-${id}`,
          detail: { categoryId: id, fromVersion: stored.version, version: stored.version + 1, diff: [{ field: "name", from: stored.name, to: name }] },
          createdAt: now,
        });
        return { ok: true, value: row! };
      });
      if (!outcome.ok) throw outcome.error;
      return toCategory(outcome.value);
    });
  }

  /** Staff create of one Bookshop product with the import's checks: unpublished, not featured, no sheet row. */
  async createProduct(body: ProductCreate, principal: string): Promise<AdminProduct> {
    const text = checkProductText({ title: body.title, author: body.author, link: body.affiliateUrl, description: body.description });
    if (!text.ok) throw new ApiError(422, "content_invalid", `${text.message} Nothing was written.`);
    const link = parseBookshopLink(text.value.link);
    if (!link.ok) throw new ApiError(422, "content_invalid", `${link.message} Nothing was written.`);
    const { title, author, description } = text.value;
    const { isbn, url } = link.value;
    const slug = productSlug(title, isbn);
    const id = await this.uniqueGuard(async () => {
      const outcome = await this.database.withTransaction(async (tx): Promise<Outcome<number>> => {
        await tx.execute(IMPORT_LOCK);
        const [sub] = await tx.select().from(marketplaceCategories).where(eq(marketplaceCategories.id, body.subcategoryId));
        if (!sub || sub.parentId === null) return invalid("subcategoryId must name a subcategory.");
        const [existing] = await tx
          .select({ id: marketplaceProducts.id })
          .from(marketplaceProducts)
          .where(or(eq(marketplaceProducts.isbn, isbn), eq(marketplaceProducts.slug, slug)));
        // Every slug ends in "-<isbn>", so a slug clash is always the same ISBN.
        if (existing) return { ok: false, error: new ApiError(409, "already_exists", `ISBN ${isbn} is already stored as product ${existing.id}. Nothing was written.`, {}, { existingId: Number(existing.id) }) };
        const now = await databaseNow(tx);
        const [row] = await tx
          .insert(marketplaceProducts)
          .values({ slug, title, author, categoryId: sub.id, retailer: "bookshop", affiliateUrl: url, isbn, description, createdAt: now, updatedAt: now, createdBy: principal, updatedBy: principal })
          .returning({ id: marketplaceProducts.id });
        await tx.insert(adminAudit).values({
          actor: principal,
          action: "marketplace_edit",
          target: `mkt-${row!.id}`,
          detail: {
            productId: row!.id,
            version: 1,
            created: true,
            diff: [
              { field: "title", from: null, to: title },
              { field: "author", from: null, to: author },
              { field: "categoryId", from: null, to: sub.id },
              { field: "affiliateUrl", from: null, to: url },
            ],
          },
          createdAt: now,
        });
        return { ok: true, value: row!.id };
      });
      if (!outcome.ok) throw outcome.error;
      return outcome.value;
    }, isbn);
    const [row] = await this.productQuery().where(eq(marketplaceProducts.id, id));
    return toAdmin(row as ProductQueryRow);
  }

  /**
   * Publish/unpublish, feature, relink (same ISBN, T51) or clear the override image. Title and description are the client's and change only by re-import (M5).
   * The row is locked FOR UPDATE: unknown 404, stale version 409 version_conflict, an image that is not a published media item 422.
   * A change that changes nothing writes nothing.
   */
  async edit(id: number, change: ProductEdit, principal: string): Promise<AdminProduct> {
    let link: { affiliateId: string; isbn: string; url: string } | undefined;
    if (change.affiliateUrl !== undefined) {
      const parsed = parseBookshopLink(change.affiliateUrl.trim());
      if (!parsed.ok) throw new ApiError(422, "content_invalid", `${parsed.message} Nothing was changed.`);
      link = parsed.value;
    }
    const outcome = await this.database.withTransaction(async (tx): Promise<Outcome<boolean>> => {
      const [stored] = await tx.select().from(marketplaceProducts).where(eq(marketplaceProducts.id, id)).for("update");
      if (!stored) return { ok: false, error: new ApiError(404, "not_found", "No such product.") };
      if (stored.version !== change.version) {
        return { ok: false, error: new ApiError(409, "version_conflict", `The product is at version ${stored.version}, not ${change.version}. Reload it and apply the change again. Nothing was changed.`) };
      }
      if (change.imageMediaId !== undefined && change.imageMediaId !== null && change.imageMediaId !== stored.imageMediaId) {
        const [media] = await tx.select({ state: mediaItems.state }).from(mediaItems).where(eq(mediaItems.id, change.imageMediaId));
        if (media?.state !== "published") {
          return { ok: false, error: new ApiError(422, "content_invalid", `med-${change.imageMediaId} is not a published image. Publish it in the media desk first. Nothing was changed.`) };
        }
      }
      if (link && link.isbn !== stored.isbn) {
        return { ok: false, error: new ApiError(422, "content_invalid", "The link must be for the same book (the stored ISBN). Nothing was changed.") };
      }
      const diff: { field: string; from: unknown; to: unknown }[] = [];
      for (const field of ["published", "featured", "imageMediaId"] as const) {
        if (change[field] !== undefined && change[field] !== stored[field]) diff.push({ field, from: stored[field], to: change[field] });
      }
      const linkChanged = link !== undefined && link.url !== stored.affiliateUrl;
      if (linkChanged) diff.push({ field: "affiliateUrl", from: stored.affiliateUrl, to: link!.url });
      if (diff.length === 0) return { ok: true, value: false };
      const now = await databaseNow(tx);
      await tx
        .update(marketplaceProducts)
        .set({
          ...Object.fromEntries(diff.map((d) => [d.field, d.to])),
          ...(linkChanged ? { linkByStaff: true } : {}),
          version: stored.version + 1,
          updatedAt: now,
          updatedBy: principal,
        })
        .where(eq(marketplaceProducts.id, id));
      await tx.insert(adminAudit).values({
        actor: principal,
        action: "marketplace_edit",
        target: `mkt-${id}`,
        detail: {
          productId: id,
          fromVersion: stored.version,
          version: stored.version + 1,
          diff,
          ...(linkChanged ? { affiliateId: { from: bookshopParts(stored.affiliateUrl)?.affiliateId ?? null, to: link!.affiliateId } } : {}),
        },
        createdAt: now,
      });
      return { ok: true, value: true };
    });
    if (!outcome.ok) throw outcome.error;
    const [row] = await this.productQuery().where(eq(marketplaceProducts.id, id));
    return toAdmin(row as ProductQueryRow);
  }
}

type ProductQueryRow = { product: ProductRow; subSlug: string; subName: string; topSlug: string; topName: string; imageLive: boolean };

function toPublic(row: ProductQueryRow): PublicProduct {
  const p = row.product;
  return {
    id: p.id,
    slug: p.slug,
    title: p.title,
    author: p.author,
    category: { slug: row.topSlug, name: row.topName },
    subcategory: { slug: row.subSlug, name: row.subName },
    retailer: p.retailer,
    affiliateUrl: p.affiliateUrl,
    isbn: p.isbn,
    bookshop: p.retailer === "bookshop" ? bookshopParts(p.affiliateUrl) : null,
    description: p.description,
    // A withdrawn or unreviewed image is never shown publicly, even while still linked.
    imageMediaId: row.imageLive ? formatMediaId(p.imageMediaId) : null,
    featured: p.featured,
  };
}

function toAdmin(row: ProductQueryRow): AdminProduct {
  const p = row.product;
  return {
    ...toPublic(row),
    imageMediaId: formatMediaId(p.imageMediaId),
    imageLive: row.imageLive,
    published: p.published,
    version: p.version,
    sourceRow: p.sourceRow,
    linkByStaff: p.linkByStaff,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}
