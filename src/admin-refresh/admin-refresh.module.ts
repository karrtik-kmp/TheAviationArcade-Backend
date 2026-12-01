import { Module } from "@nestjs/common";
import { AdminRefreshInternalController, AdminRefreshRegisterController } from "./admin-refresh.controller.js";
import { AdminRefreshService } from "./admin-refresh.service.js";
import { AdminRefreshCleanup } from "./cleanup-worker.js";
import { InternalOnlyGuard } from "./internal-access.js";

/**
 * The Admin's refresh-token families (docs/plans/admin-session-refresh.md Part 2): register (session cookie), the three loopback-only
 * internal routes, and the hourly cleanup. The role store ends families through the plain functions in ./families.ts, not through this module.
 */
@Module({
  controllers: [AdminRefreshRegisterController, AdminRefreshInternalController],
  providers: [AdminRefreshService, AdminRefreshCleanup, InternalOnlyGuard],
})
export class AdminRefreshModule {}
