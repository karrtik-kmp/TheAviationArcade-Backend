import { Controller, Get, Query } from "@nestjs/common";
import { z } from "zod";
import { AccountRequired } from "../auth/account-required.js";
import { Principal } from "../auth/firebase-auth.guard.js";
import { ApiError } from "../common/errors.js";
import { ZodValidationPipe } from "../common/zod-validation.pipe.js";
import { isCalendarDate } from "../rules/trips.js";
import { AdRewardsService } from "./ad-rewards.service.js";

const query = z.strictObject({
  localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isCalendarDate),
  utcOffsetMinutes: z
    .string()
    .regex(/^-?\d{1,3}$/)
    .transform(Number)
    .pipe(z.int().min(-720).max(840)),
});
type Query = z.infer<typeof query>;

/** GET /v1/me/ad-rewards: "N left today" for the rewarded-video offer. Signed-in accounts only (a guest earns nothing: 403 account_required). */
@AccountRequired()
@Controller("v1/me")
export class AdRewardsController {
  constructor(private readonly rewards: AdRewardsService) {}

  @Get("ad-rewards")
  async status(@Principal() principal: string, @Query(new ZodValidationPipe(query, "Expected ?localDate=YYYY-MM-DD&utcOffsetMinutes=<int>.")) q: Query) {
    const outcome = await this.rewards.status(principal, q.localDate, q.utcOffsetMinutes);
    switch (outcome.kind) {
      case "no_player":
        throw new ApiError(404, "player_not_found", "Call PUT /v1/me first.");
      case "local_date_mismatch":
        throw new ApiError(422, "local_date_mismatch", "localDate is not the date of server time plus utcOffsetMinutes (15 minutes either side).");
      case "ok":
        return { localDate: outcome.localDate, limit: outcome.limit, used: outcome.used, remaining: outcome.remaining };
    }
  }
}
