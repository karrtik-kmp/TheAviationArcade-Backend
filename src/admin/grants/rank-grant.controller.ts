import { Body, Controller, HttpCode, Param, Post } from "@nestjs/common";
import { AccountPrincipalPipe } from "../../accounts/accounts.controller.js";
import { Principal } from "../../auth/firebase-auth.guard.js";
import { Roles } from "../../auth/roles.js";
import { SessionCookieAllowed } from "../../auth/session-cookie.decorator.js";
import { SkipClientVersion } from "../../platform/client-version.js";
import { GrantBodyPipe, parseRankGrantBody } from "./grant-schemas.js";
import type { GrantableRank } from "./grant-schemas.js";
import { RankGrantService } from "./rank-grant.service.js";

/** `POST /v1/admin/players/{principal}/grants/rank` (docs/plans/staff-grants.md). Staff only; the actor is the verified caller. */
@Roles("admin")
@SkipClientVersion()
@Controller("v1/admin/players")
export class RankGrantController {
  constructor(private readonly service: RankGrantService) {}

  @SessionCookieAllowed()
  @Post(":principal/grants/rank")
  @HttpCode(200)
  grant(
    @Principal() actor: string,
    @Param("principal", AccountPrincipalPipe) principal: string,
    @Body(new GrantBodyPipe(parseRankGrantBody)) body: { rank: GrantableRank; reason: string },
  ) {
    return this.service.grant(actor, principal, body);
  }
}
