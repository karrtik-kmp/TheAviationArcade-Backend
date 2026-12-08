import { Controller, Get, Inject, Param, Query } from "@nestjs/common";
import { AccountPrincipalPipe } from "../../accounts/accounts.controller.js";
import { Roles } from "../../auth/roles.js";
import { SessionCookieAllowed } from "../../auth/session-cookie.decorator.js";
import { ApiError } from "../../common/errors.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { APP_CONFIG } from "../../config/config.module.js";
import type { AppConfig } from "../../config/config.module.js";
import { LogbookService } from "../../logbook/logbook.service.js";
import { SkipClientVersion } from "../../platform/client-version.js";
import { parseSearchLimit, parseSearchTarget, playerSearchQuery } from "./player-search.js";
import type { PlayerSearchQuery } from "./player-search.js";
import { PlayersAdminService } from "./players-admin.service.js";
import { z } from "zod";

const emptyQuery = z.strictObject({});

/**
 * Staff player search and awards read (T14, docs/plans/player-search.md). Read only, no audit row. Admin search shares the
 * per-principal auth rate bucket (G8): the Admin type-ahead must debounce.
 */
@Roles("admin")
@SkipClientVersion()
@Controller("v1/admin/players")
export class PlayersAdminController {
  private readonly queryPipe = new ZodValidationPipe(
    playerSearchQuery,
    "Expected ?q (a Callsign prefix of 3 to 16 letters or digits, or a principal), ?cursor and ?limit (1-100), each once and never empty.",
  );

  constructor(
    private readonly service: PlayersAdminService,
    private readonly logbook: LogbookService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @SessionCookieAllowed()
  @Get()
  async search(@Query() rawQuery: unknown) {
    const query: PlayerSearchQuery = this.queryPipe.transform(rawQuery);
    const target = parseSearchTarget(query.q, this.config.firebaseProjectId);
    return this.service.search(target, query.cursor, parseSearchLimit(query.limit));
  }

  @SessionCookieAllowed()
  @Get(":principal/awards")
  async awards(
    @Param("principal", AccountPrincipalPipe) principal: string,
    @Query(new ZodValidationPipe(emptyQuery, "Expected no query parameters.")) _query: Record<string, never>,
  ) {
    const outcome = await this.logbook.readForStaff(principal);
    switch (outcome.kind) {
      case "no_player":
        throw new ApiError(404, "player_not_found", "No such player.");
      case "unavailable":
        throw outcome.error;
      case "ok":
        return {
          principal: outcome.principal,
          callsign: outcome.callsign,
          anonymous: outcome.anonymous,
          logbookVersion: outcome.logbook.version,
          clipperCards: outcome.logbook.clipperCards,
          fieldAwards: outcome.logbook.fieldAwards,
        };
    }
  }
}
