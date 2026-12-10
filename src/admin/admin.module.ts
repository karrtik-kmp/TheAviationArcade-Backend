import { Module } from "@nestjs/common";
import { AdsModule } from "../ads/ads.module.js";
import { AdminController } from "./admin.controller.js";
import { AuditReadService } from "./audit-read.js";

@Module({ imports: [AdsModule], controllers: [AdminController], providers: [AuditReadService] })
export class AdminModule {}
