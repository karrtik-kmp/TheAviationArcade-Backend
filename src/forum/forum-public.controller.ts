import { Controller, Get, Param, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { Public } from "../auth/public.decorator.js";
import { sendCacheable } from "../common/http-cache.js";
import { ZodValidationPipe } from "../common/zod-validation.pipe.js";
import { SkipClientVersion } from "../platform/client-version.js";
import { commentsQuery, pageQuery, slugParam } from "./forum-schemas.js";
import type { CommentsQuery, PageQuery } from "./forum-schemas.js";
import { ForumReadService } from "./forum-read.service.js";
import { z } from "zod";

const SLUG = "Expected a lowercase slug.";
const PAGE = "Expected ?limit=1-50 and an opaque ?cursor= from the previous page, and nothing else.";
/** Categories, topics and one topic; comments change faster, so they live shorter (plan section 3.11). */
const LIST_CACHE = "public, max-age=60, stale-while-revalidate=300";
const COMMENTS_CACHE = "public, max-age=30, stale-while-revalidate=60";
const noQuery = z.strictObject({});

/**
 * Anonymous forum reads (docs/plans/community-forum.md section 3.1). Public, so rate limited per IP; an Authorization header is ignored. Never use
 * `@Principal()` here (it throws on public routes).
 */
@Public()
@SkipClientVersion()
@Controller("v1/public/forum")
export class ForumPublicController {
  constructor(private readonly reads: ForumReadService) {}

  @Get("categories")
  async categories(@Req() req: Request, @Res() res: Response, @Query(new ZodValidationPipe(noQuery, "This read takes no query parameters.")) _query: object): Promise<void> {
    sendCacheable(req, res, await this.reads.categories(), LIST_CACHE);
  }

  @Get("categories/:c/topics")
  async topics(
    @Req() req: Request,
    @Res() res: Response,
    @Param("c", new ZodValidationPipe(slugParam, SLUG)) c: string,
    @Query(new ZodValidationPipe(pageQuery, PAGE)) query: PageQuery,
  ): Promise<void> {
    sendCacheable(req, res, await this.reads.topics(c, query), LIST_CACHE);
  }

  @Get("categories/:c/topics/:t")
  async topic(
    @Req() req: Request,
    @Res() res: Response,
    @Param("c", new ZodValidationPipe(slugParam, SLUG)) c: string,
    @Param("t", new ZodValidationPipe(slugParam, SLUG)) t: string,
  ): Promise<void> {
    sendCacheable(req, res, await this.reads.topic(c, t), LIST_CACHE);
  }

  @Get("categories/:c/topics/:t/comments")
  async comments(
    @Req() req: Request,
    @Res() res: Response,
    @Param("c", new ZodValidationPipe(slugParam, SLUG)) c: string,
    @Param("t", new ZodValidationPipe(slugParam, SLUG)) t: string,
    @Query(new ZodValidationPipe(commentsQuery, PAGE + " ?around=<commentId> replaces the cursor.")) query: CommentsQuery,
  ): Promise<void> {
    sendCacheable(req, res, await this.reads.comments(c, t, query), COMMENTS_CACHE);
  }
}
