import { Body, Controller, HttpCode, Param, Post } from "@nestjs/common";
import { AccountPrincipalPipe } from "../../accounts/accounts.controller.js";
import { Principal } from "../../auth/firebase-auth.guard.js";
import { Roles } from "../../auth/roles.js";
import { SessionCookieAllowed } from "../../auth/session-cookie.decorator.js";
import { SkipClientVersion } from "../../platform/client-version.js";
import { GrantBodyPipe, parsePassGrantBody } from "./grant-schemas.js";
import { PassGrantService } from "./pass-grant.service.js";

/** `POST /v1/admin/players/{principal}/grants/pass` (docs/plans/staff-grants.md). Staff only; the actor is the verified caller. */
@Roles("admin")
@SkipClientVersion()
@Controller("v1/admin/players")
export class PassGrantController {
  constructor(private readonly service: PassGrantService) {}

  @SessionCookieAllowed()
  @Post(":principal/grants/pass")
  @HttpCode(200)
  grant(
    @Principal() actor: string,
    @Param("principal", AccountPrincipalPipe) principal: string,
    @Body(new GrantBodyPipe(parsePassGrantBody)) body: { endsAt: Date; reason: string },
  ) {
    return this.service.grant(actor, principal, body);
  }
}
