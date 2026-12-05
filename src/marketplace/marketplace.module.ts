import { Module } from "@nestjs/common";
import { MarketplaceAdminController, MarketplacePublicController } from "./marketplace.controller.js";
import { MarketplaceService } from "./marketplace.service.js";

@Module({
  controllers: [MarketplaceAdminController, MarketplacePublicController],
  providers: [MarketplaceService],
})
export class MarketplaceModule {}
