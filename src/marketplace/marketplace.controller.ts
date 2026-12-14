import { Body, Controller, Get, Headers, Param, Patch, Post, Query, Res } from "@nestjs/common";
import type { Response } from "express";
import { z } from "zod";
import { Principal } from "../auth/firebase-auth.guard.js";
import { Public } from "../auth/public.decorator.js";
import { Roles } from "../auth/roles.js";
import { SessionCookieAllowed } from "../auth/session-cookie.decorator.js";
import { ApiError } from "../common/errors.js";
import { ZodValidationPipe } from "../common/zod-validation.pipe.js";
import { importQuery, sanitiseFileName } from "../content/content.controller.js";
import type { ImportQuery } from "../content/content.controller.js";
import { MEDIA_ID_PATTERN } from "../content/item-media-id.js";
import { XLSX_MIME } from "../content/xlsx.js";
import { SkipClientVersion } from "../platform/client-version.js";
import { MarketplaceService } from "./marketplace.service.js";

const pageNumber = z.string().regex(/^[1-9][0-9]{0,3}$/).transform(Number);
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const publicListQuery = z
  .strictObject({
    q: z.string().trim().max(100).optional(),
    category: z.string().max(80).regex(SLUG).optional(),
    subcategory: z.string().max(80).regex(SLUG).optional(),
    page: pageNumber.optional().default(1),
    pageSize: pageNumber.pipe(z.number().max(60)).optional().default(24),
  })
  .refine((v) => v.subcategory === undefined || v.category !== undefined);
type PublicListQuery = z.infer<typeof publicListQuery>;

const adminListQuery = z.strictObject({
  categoryId: z.string().regex(/^[1-9][0-9]{0,14}$/).transform(Number).optional(),
  page: pageNumber.optional().default(1),
  pageSize: pageNumber.pipe(z.number().max(100)).optional().default(50),
});
type AdminListQuery = z.infer<typeof adminListQuery>;

const productEdit = z
  .strictObject({
    version: z.number().int().min(1),
    published: z.boolean().optional(),
    featured: z.boolean().optional(),
    imageMediaId: z.union([z.string().regex(MEDIA_ID_PATTERN).transform((id) => Number(MEDIA_ID_PATTERN.exec(id)![1])), z.null()]).optional(),
    affiliateUrl: z.string().min(1).max(2048).optional(),
  })
  .refine((v) => v.published !== undefined || v.featured !== undefined || v.imageMediaId !== undefined || v.affiliateUrl !== undefined);

const positiveInt = z.number().int().min(1).max(999_999_999_999_999);
const categoryCreate = z.strictObject({ name: z.string().min(1).max(80), parentId: positiveInt.nullable().optional() });
const categoryRename = z.strictObject({ version: z.number().int().min(1), name: z.string().min(1).max(80) });
const productCreate = z.strictObject({
  title: z.string().min(1).max(300),
  author: z.string().min(1).max(300),
  subcategoryId: positiveInt,
  description: z.string().min(1).max(10_000),
  affiliateUrl: z.string().min(1).max(2048),
});

const productId = (value: string): number => {
  if (!/^[1-9][0-9]{0,14}$/.test(value)) throw new ApiError(404, "not_found", "No such product.");
  return Number(value);
};

const categoryId = (value: string): number => {
  if (!/^[1-9][0-9]{0,14}$/.test(value)) throw new ApiError(404, "not_found", "No such category.");
  return Number(value);
};

/**
 * Staff Marketplace desk (docs/plans/marketplace.md): import the client's Bookshop sheet, list, publish/unpublish, feature and the
 * optional override image. Title and description are the client's text and change only by a re-import (brief M5). Same guard and
 * client-version exemption as the other staff routes.
 */
@Roles("admin")
@SkipClientVersion()
@Controller("v1/admin/marketplace")
export class MarketplaceAdminController {
  constructor(private readonly marketplace: MarketplaceService) {}

  /**
   * Raw xlsx body (5 MB, same unpack guards as the content import). dryRun=true reports only (200). Otherwise 201 with the products
   * written, or 200 `applied: false` when the sheet changes nothing. Anything to write needs ?confirm=<planHash> from a dry run.
   */
  @SessionCookieAllowed()
  @Post("imports")
  async import(
    @Principal() principal: string,
    @Query(new ZodValidationPipe(importQuery, "Expected ?dryRun=true|false and an optional ?confirm=<64 hex planHash>.")) query: ImportQuery,
    @Headers("x-file-name") fileName: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (!Buffer.isBuffer(body) || body.length === 0) {
      throw new ApiError(400, "invalid_request", `Expected the .xlsx file as the request body with Content-Type ${XLSX_MIME}.`);
    }
    if (query.dryRun === "true") {
      if (query.confirm !== undefined) throw new ApiError(400, "invalid_request", "confirm applies to a real import, not a dry run.");
      res.status(200);
      return this.marketplace.dryRunImport(body);
    }
    const result = await this.marketplace.applyImport(body, sanitiseFileName(fileName), principal, query.confirm);
    res.status(result.applied ? 201 : 200);
    return result;
  }

  @SessionCookieAllowed()
  @Get("categories")
  async categories() {
    return this.marketplace.adminCategories();
  }

  @SessionCookieAllowed()
  @Post("categories")
  async createCategory(
    @Principal() principal: string,
    @Body(new ZodValidationPipe(categoryCreate, "Expected { name, parentId?: <top-level category id> | null }.")) body: z.infer<typeof categoryCreate>,
  ) {
    return this.marketplace.createCategory(body, principal);
  }

  @SessionCookieAllowed()
  @Patch("categories/:id")
  async renameCategory(
    @Principal() principal: string,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(categoryRename, "Expected { version, name }.")) body: z.infer<typeof categoryRename>,
  ) {
    return this.marketplace.renameCategory(categoryId(id), body, principal);
  }

  @SessionCookieAllowed()
  @Post("products")
  async createProduct(
    @Principal() principal: string,
    @Body(new ZodValidationPipe(productCreate, "Expected { title, author, subcategoryId, description, affiliateUrl }.")) body: z.infer<typeof productCreate>,
  ) {
    return this.marketplace.createProduct(body, principal);
  }

  @SessionCookieAllowed()
  @Get("products")
  async products(@Query(new ZodValidationPipe(adminListQuery, "Expected optional ?categoryId=<id>&page=<1..9999>&pageSize=<1..100>.")) query: AdminListQuery) {
    return this.marketplace.adminProducts(query.categoryId, query.page, query.pageSize);
  }

  @SessionCookieAllowed()
  @Patch("products/:id")
  async edit(
    @Principal() principal: string,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(productEdit, "Expected { version, published?, featured?, imageMediaId?: med-<n> | null, affiliateUrl? } with at least one change.")) body: z.infer<typeof productEdit>,
  ) {
    return this.marketplace.edit(productId(id), body, principal);
  }
}

/**
 * Anonymous Marketplace reads for the public website, like `GET /v1/public/faq`: published products only, rate limited per IP (the
 * website's server caches them), no client version gate. Never use `@Principal()` here (it throws on public routes).
 */
@Public()
@SkipClientVersion()
@Controller("v1/public/marketplace")
export class MarketplacePublicController {
  constructor(private readonly marketplace: MarketplaceService) {}

  @Get("categories")
  async categories() {
    return this.marketplace.publicCategories();
  }

  @Get("products")
  async products(
    @Query(new ZodValidationPipe(publicListQuery, "Expected optional ?q=<text up to 100>&category=<slug>&subcategory=<slug, needs category>&page=<1..9999>&pageSize=<1..60>.")) query: PublicListQuery,
  ) {
    return this.marketplace.publicProducts(query.q, query.category, query.subcategory, query.page, query.pageSize);
  }

  @Get("products/:idOrSlug")
  async product(@Param("idOrSlug") idOrSlug: string) {
    if (idOrSlug.length > 100) throw new ApiError(404, "not_found", "No such product.");
    return this.marketplace.publicProduct(idOrSlug);
  }
}
