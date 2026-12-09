import { Module } from "@nestjs/common";
import { BalanceModule } from "../balance/balance.module.js";
import { DailyHintController, TripsController } from "./trips.controller.js";
import { TripsService } from "./trips.service.js";

@Module({
  imports: [BalanceModule],
  controllers: [TripsController, DailyHintController],
  providers: [TripsService],
})
export class TripsModule {}
