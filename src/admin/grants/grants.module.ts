import { Module } from "@nestjs/common";
import { BalanceModule } from "../../balance/balance.module.js";
import { PassGrantController } from "./pass-grant.controller.js";
import { PassGrantService } from "./pass-grant.service.js";
import { RankGrantController } from "./rank-grant.controller.js";
import { RankGrantService } from "./rank-grant.service.js";

/** Staff rank and First Class Pass grants (docs/plans/staff-grants.md). */
@Module({
  imports: [BalanceModule],
  controllers: [RankGrantController, PassGrantController],
  providers: [RankGrantService, PassGrantService],
})
export class GrantsModule {}
