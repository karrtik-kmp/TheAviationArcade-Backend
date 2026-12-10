import { Module } from "@nestjs/common";
import { BalanceModule } from "../balance/balance.module.js";
import { AdRewardsController } from "./ad-rewards.controller.js";
import { AdRewardsService } from "./ad-rewards.service.js";
import { LevelPlayController } from "./levelplay.controller.js";

/** The LevelPlay rewarded-ad hint (T32, docs/plans/rewarded-ad-hint.md): the server-to-server callback and the "left today" read. */
@Module({
  imports: [BalanceModule],
  controllers: [LevelPlayController, AdRewardsController],
  providers: [AdRewardsService],
  exports: [AdRewardsService],
})
export class AdsModule {}
