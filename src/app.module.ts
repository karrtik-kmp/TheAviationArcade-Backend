import { Module } from "@nestjs/common";
import { APP_FILTER, APP_GUARD } from "@nestjs/core";
import { ThrottlerModule } from "@nestjs/throttler";
import { AccountsModule } from "./accounts/accounts.module.js";
import { AdsModule } from "./ads/ads.module.js";
import { AdminRefreshModule } from "./admin-refresh/admin-refresh.module.js";
import { AdminModule } from "./admin/admin.module.js";
import { AirportsModule } from "./admin/airports.controller.js";
import { GrantsModule } from "./admin/grants/grants.module.js";
import { PlayersAdminModule } from "./admin/players/players-admin.module.js";
import { AccountRequiredGuard } from "./auth/account-required.js";
import { FirebaseAuthGuard } from "./auth/firebase-auth.guard.js";
import { RolesGuard, RolesService } from "./auth/roles.js";
import { ApiExceptionFilter } from "./common/api-exception.filter.js";
import { APP_CONFIG, ConfigModule } from "./config/config.module.js";
import type { AppConfig } from "./config/config.module.js";
import { ContactModule } from "./contact/contact.module.js";
import { ContentModule } from "./content/content.module.js";
import { EditorialModule } from "./content/editorial/editorial.module.js";
import { MarketplaceModule } from "./marketplace/marketplace.module.js";
import { MediaModule } from "./content/media/media.module.js";
import { DatabaseModule } from "./database/database.module.js";
import { ForumModule } from "./forum/forum.module.js";
import { HealthModule } from "./health/health.module.js";
import { PlatformModule } from "./platform/drain-state.js";
import { ClientVersionGuard } from "./platform/client-version.js";
import { createPostgresThrottlerStorage } from "./platform/pg-throttler-storage.js";
import { RateLimitGuard, throttlerOptions } from "./platform/rate-limit.js";
import { LeaderboardsModule } from "./leaderboards/leaderboards.controller.js";
import { LogbookModule } from "./logbook/logbook.module.js";
import { PlayersModule } from "./players/players.module.js";
import { PurchasesModule } from "./purchases/purchases.module.js";
import { RoundsModule } from "./rounds/rounds.module.js";
import { ShopModule } from "./shop/shop.module.js";
import { StorageModule } from "./storage/storage.module.js";
import { StoreLifecycleModule } from "./store/store-lifecycle.module.js";
import { StoreModule } from "./store/store.module.js";
import { TripsModule } from "./trips/trips.module.js";
import { UgsModule } from "./ugs/ugs.module.js";

@Module({
  imports: [
    ConfigModule,
    DatabaseModule,
    StorageModule,
    PlatformModule,
    ThrottlerModule.forRootAsync({
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        throttlerOptions(config, config.rateLimitStore === "postgres" ? createPostgresThrottlerStorage(config) : undefined),
    }),
    AccountsModule,
    PlayersModule,
    LogbookModule,
    RoundsModule,
    TripsModule,
    AdsModule,
    ShopModule,
    StoreModule,
    PurchasesModule,
    StoreLifecycleModule,
    AdminModule,
    AirportsModule,
    GrantsModule,
    PlayersAdminModule,
    AdminRefreshModule,
    ContentModule,
    MediaModule,
    EditorialModule,
    MarketplaceModule,
    ContactModule,
    ForumModule,
    LeaderboardsModule,
    UgsModule,
    HealthModule,
  ],
  providers: [
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
    // Guards run in this order. Version gate first: an outdated client is turned away before any token
    // work. Auth next. Rate limit next, so it can key on the verified principal. Role check last: it needs
    // the verified identity, and a caller without the role still counts against the rate limit.
    { provide: APP_GUARD, useClass: ClientVersionGuard },
    // Every route requires a verified token unless it is marked @Public() (health and the guest media read only).
    { provide: APP_GUARD, useClass: FirebaseAuthGuard },
    { provide: APP_GUARD, useClass: RateLimitGuard },
    // Refuses Firebase Anonymous guests on @AccountRequired() routes (403 account_required); a no-op everywhere else.
    { provide: APP_GUARD, useClass: AccountRequiredGuard },
    // Enforces @Roles() routes (Backend ADR-0002) from account_roles; a no-op everywhere else.
    RolesService,
    { provide: APP_GUARD, useClass: RolesGuard },
  ],
})
export class AppModule {}
