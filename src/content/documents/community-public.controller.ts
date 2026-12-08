import { Controller, Get, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { z } from "zod";
import { Public } from "../../auth/public.decorator.js";
import { ApiError } from "../../common/errors.js";
import { ifNoneMatchHits } from "../../common/http-cache.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { DatabaseService } from "../../database/database.module.js";
import { SkipClientVersion } from "../../platform/client-version.js";
import { documentInForce } from "./document-store.js";
import { FAQ_CACHE_CONTROL } from "./faq-public.controller.js";

// Only `featured=true` is a query; a repeat, an empty value, `featured[x]` or any other key is a 400 (plan G6).
const communityQuery = z.strictObject({ featured: z.literal("true").optional() });

/**
 * Anonymous Aviation Community read for the public website (docs/plans/aviation-community.md C6), the twin of `GET /v1/public/faq`: a
 * site document outside the manifest, public tier, Authorization ignored, no client version. `?featured=true` keeps list order and has
 * its own ETag, so a validator of one representation never answers for the other.
 */
@Public()
@SkipClientVersion()
@Controller("v1/public/aviation-community")
export class CommunityPublicController {
  constructor(private readonly database: DatabaseService) {}

  @Get()
  async community(
    @Query(new ZodValidationPipe(communityQuery, "Expected nothing or ?featured=true.")) query: z.infer<typeof communityQuery>,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const found = await documentInForce(this.database.db, "aviation-community");
    if (!found) throw new ApiError(404, "not_found", "The Aviation Community has not been published yet.");
    const featured = query.featured === "true";
    const etag = `"${found.meta.sha256}${featured ? "-featured" : ""}"`;
    res.setHeader("Cache-Control", FAQ_CACHE_CONTROL);
    res.setHeader("ETag", etag);
    if (ifNoneMatchHits(req.header("if-none-match"), etag)) {
      res.status(304).end();
      return;
    }
    const { format, version, entries } = found.value;
    res.status(200).json({ format, version, publishedAt: found.meta.createdAt.toISOString(), entries: featured ? entries.filter((e) => e.featured) : entries });
  }
}
