import { createHash } from "node:crypto";
import { Controller, Get, Param, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { z } from "zod";
import { Public } from "../../auth/public.decorator.js";
import { ApiError } from "../../common/errors.js";
import { ifNoneMatchHits } from "../../common/http-cache.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { SkipClientVersion } from "../../platform/client-version.js";
import { ARCHIVE_QUERY_MESSAGE, archiveQuery, byIdParam, byIdQuery } from "./editorial-archive.js";
import type { ArchiveQuery, ByIdQuery } from "./editorial-archive.js";
import { parseEditorialId } from "./editorial-rules.js";
import { EditorialService } from "./editorial.service.js";

// `timeZone` is the only key; a repeated one (an array) or any other key is a 400. The zone itself is checked by the service.
const planeQuery = z.strictObject({ timeZone: z.string().max(200).optional() });
type PlaneQuery = z.infer<typeof planeQuery>;

/** The archive and by-id reads: cacheable for a minute (D11). Errors keep the global no-store. */
export const GALLERY_CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=300";

/** 200 with a strong sha256 ETag, or 304 when `If-None-Match` hits it. */
function sendCacheable(req: Request, res: Response, body: unknown): void {
  const text = JSON.stringify(body);
  const etag = `"${createHash("sha256").update(text).digest("hex")}"`;
  res.setHeader("Cache-Control", GALLERY_CACHE_CONTROL);
  res.setHeader("ETag", etag);
  if (ifNoneMatchHits(req.header("if-none-match"), etag)) {
    res.status(304).end();
    return;
  }
  res.status(200).type("application/json").send(text);
}

/**
 * Anonymous Plane of the Day read for the public website (docs/plans/website-content.md §1.2, §1.4), the second guest route
 * after `GET /v1/public/media`. Public, so it is rate limited per IP (the website's server is one IP for every guest, so it
 * caches this response on its server and never calls per visitor) and an Authorization header is ignored. A guest has no app
 * build, so the client version gate is skipped. Never use `@Principal()` here (it throws on public routes).
 */
@Public()
@SkipClientVersion()
@Controller("v1/public/plane-of-the-day")
export class EditorialPublicController {
  constructor(private readonly editorial: EditorialService) {}

  @Get()
  async planeOfTheDay(@Query(new ZodValidationPipe(planeQuery, "Expected an optional ?timeZone=<IANA zone> and nothing else.")) query: PlaneQuery) {
    return this.editorial.planeOfTheDay(query.timeZone);
  }

  /** Declared before `:id`, so "archive" is never read as an id. */
  @Get("archive")
  async archive(@Req() req: Request, @Res() res: Response, @Query(new ZodValidationPipe(archiveQuery, ARCHIVE_QUERY_MESSAGE)) query: ArchiveQuery): Promise<void> {
    sendCacheable(req, res, await this.editorial.archive(query));
  }

  @Get(":id")
  async byId(
    @Req() req: Request,
    @Res() res: Response,
    @Param("id", new ZodValidationPipe(byIdParam, "id must look like ed-12.")) id: string,
    @Query(new ZodValidationPipe(byIdQuery, "Expected an optional ?timeZone=<IANA zone> and nothing else.")) query: ByIdQuery,
  ): Promise<void> {
    const itemId = parseEditorialId(id);
    if (itemId === undefined) throw new ApiError(400, "invalid_request", "id must look like ed-12.");
    sendCacheable(req, res, await this.editorial.byId(itemId, query.timeZone));
  }
}
