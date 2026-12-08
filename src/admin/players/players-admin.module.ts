import { Module } from "@nestjs/common";
import { LogbookModule } from "../../logbook/logbook.module.js";
import { PlayersAdminController } from "./players-admin.controller.js";
import { PlayersAdminService } from "./players-admin.service.js";

/** Staff player search and awards read (T14, docs/plans/player-search.md). */
@Module({
  imports: [LogbookModule],
  controllers: [PlayersAdminController],
  providers: [PlayersAdminService],
})
export class PlayersAdminModule {}
