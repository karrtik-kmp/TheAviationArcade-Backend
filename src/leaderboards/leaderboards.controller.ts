import { Controller, Get, Module, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { z } from "zod";
import { Principal } from "../auth/firebase-auth.guard.js";
import { Public } from "../auth/public.decorator.js";
import { sendCacheable } from "../common/http-cache.js";
import { ZodValidationPipe } from "../common/zod-validation.pipe.js";
import { SkipClientVersion } from "../platform/client-version.js";
import { RANKS } from "../rules/ranks.js";
import { LEADERBOARD_PAGE_MAX, LeaderboardService } from "./leaderboard.service.js";

const CACHE = "public, max-age=60, stale-while-revalidate=300";
export const boardQuery = z.strictObject({
  rank: z.enum(RANKS).optional(),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.int().min(1).max(LEADERBOARD_PAGE_MAX)).optional(),
  cursor: z.string().max(512).optional(),
});
const noQuery = z.strictObject({});

/** Anonymous board reads (T58). Public, so rate limited per IP; never use `@Principal()` here. */
@Public()
@SkipClientVersion()
@Controller("v1/public/leaderboards")
export class LeaderboardsPublicController {
  constructor(private readonly leaderboards: LeaderboardService) {}

  @Get("status-points")
  async statusPoints(
    @Req() req: Request,
    @Res() res: Response,
    @Query(new ZodValidationPipe(boardQuery, `Expected optional ?rank= (${RANKS.join(", ")}), ?limit=1-${LEADERBOARD_PAGE_MAX} and an opaque ?cursor= from the previous page, and nothing else.`))
    query: z.infer<typeof boardQuery>,
  ): Promise<void> {
    sendCacheable(req, res, await this.leaderboards.board(query), CACHE);
  }
}

@Controller("v1/me")
export class LeaderboardsMeController {
  constructor(private readonly leaderboards: LeaderboardService) {}

  @Get("leaderboard")
  async mine(@Principal() principal: string, @Query(new ZodValidationPipe(noQuery, "This read takes no query parameters.")) _query: object) {
    return this.leaderboards.mine(principal);
  }
}

@Module({ controllers: [LeaderboardsPublicController, LeaderboardsMeController], providers: [LeaderboardService] })
export class LeaderboardsModule {}
