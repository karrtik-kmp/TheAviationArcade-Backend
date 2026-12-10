import { Body, Controller, Get, HttpCode, Param, Post } from "@nestjs/common";
import { Principal } from "../../auth/firebase-auth.guard.js";
import { Roles } from "../../auth/roles.js";
import { ApiError } from "../../common/errors.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { SkipClientVersion } from "../../platform/client-version.js";
import { isReleaseModule } from "./release-modules.js";
import type { ReleaseModule } from "./release-modules.js";
import { pointerBody, uploadBody } from "./release-rules.js";
import type { PointerBody, UploadBody } from "./release-rules.js";
import { ReleaseStore } from "./release-store.js";
import { SessionCookieAllowed } from "../../auth/session-cookie.decorator.js";

/** Only a module in RELEASE_MODULES has releases; any other module (or an unknown name) is a 404, like an unknown route. */
function releasable(module: string): ReleaseModule {
  if (!isReleaseModule(module)) throw new ApiError(404, "not_found", "No such endpoint.");
  return module;
}

/** A release number is a positive integer; anything else cannot exist (404). */
function releaseNumber(raw: string): number {
  if (!/^[1-9][0-9]{0,8}$/.test(raw)) throw new ApiError(404, "not_found", "No such release.");
  return Number(raw);
}

/**
 * Military releases (docs/plans/website-content.md W3 commit 2). Admin only, exempt from the client version gate like the rest of
 * `/v1/admin/content`. RECORDED, NOT DELIVERED: these routes record what staff released; no player route reads it yet.
 */
@Roles("admin")
@SkipClientVersion()
@Controller("v1/admin/content")
export class ReleasesController {
  constructor(private readonly releases: ReleaseStore) {}

  @SessionCookieAllowed()
  @Get(":module/releases")
  async list(@Param("module") module: string) {
    return this.releases.list(releasable(module));
  }

  @SessionCookieAllowed()
  @Post(":module/releases")
  async upload(
    @Principal() principal: string,
    @Param("module") module: string,
    @Body(new ZodValidationPipe(uploadBody, "Expected { itemIds: 1 to 2000 item ids, basis: string, previewed: boolean, note?: string } and nothing else.")) body: UploadBody,
  ) {
    return this.releases.upload(releasable(module), body, principal);
  }

  // `restore` is a different path shape from `:version/activate`, so the two never compete for a request.
  @SessionCookieAllowed()
  @Post(":module/releases/restore")
  @HttpCode(200)
  async restore(
    @Principal() principal: string,
    @Param("module") module: string,
    @Body(new ZodValidationPipe(pointerBody, "Expected { expectedPointerVersion: integer, note?: string } and nothing else.")) body: PointerBody,
  ) {
    return this.releases.restore(releasable(module), body.expectedPointerVersion, body.note, principal);
  }

  @SessionCookieAllowed()
  @Post(":module/releases/:version/activate")
  @HttpCode(200)
  async activate(
    @Principal() principal: string,
    @Param("module") module: string,
    @Param("version") version: string,
    @Body(new ZodValidationPipe(pointerBody, "Expected { expectedPointerVersion: integer, note?: string } and nothing else.")) body: PointerBody,
  ) {
    return this.releases.activate(releasable(module), releaseNumber(version), body.expectedPointerVersion, body.note, principal);
  }
}
