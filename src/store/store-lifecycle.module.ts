import { Module } from "@nestjs/common";
import { BalanceModule } from "../balance/balance.module.js";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";
import { createAppleHistoryClient } from "../purchases/apple-store-verifier.js";
import type { AppleEnvironmentName, AppleHistoryClient } from "../purchases/apple-store-verifier.js";
import { GoogleStoreVerifier } from "../purchases/google-store-verifier.js";
import { PurchasesModule } from "../purchases/purchases.module.js";
import { STORE_VERIFIER } from "../purchases/store-verifier.js";
import type { StoreVerifier } from "../purchases/store-verifier.js";
import { StoresVerifier } from "../purchases/stores-verifier.js";
import { FakeAppleNotificationDecoder } from "./apple-notification-fake.js";
import { AppleNotificationsController } from "./apple-notifications.controller.js";
import { APPLE_HISTORY_CLIENTS, APPLE_NOTIFICATION_DECODER, AppleCatchUp, AppleNotificationService, SignedDataAppleNotificationDecoder } from "./apple-notifications.js";
import type { AppleNotificationDecoder } from "./apple-notifications.js";
import { GoogleRtdnController } from "./google-rtdn.controller.js";
import { GOOGLE_PLAY_READER, GOOGLE_PUSH_KEYS, GOOGLE_SWEEP_OPTIONS, GoogleRtdnService, GoogleVoidedSweep } from "./google-rtdn.js";
import type { GooglePlayReader } from "./google-rtdn.js";
import { StoreLifecycleService } from "./lifecycle/store-lifecycle.service.js";
import { StoreAckQueue } from "./store-ack-queue.js";
import { StoreLifecycleWorker } from "./store-lifecycle-worker.js";

/** Used when a store is not configured: every answer says "ours, try later", so a receiver answers 503 and nothing is recorded. */
const unavailableDecoder: AppleNotificationDecoder = { decode: async () => ({ kind: "unavailable" }) };
const unavailableReader: GooglePlayReader = {
  readSubscription: async () => ({ kind: "unavailable" }),
  readOneTimePurchase: async () => ({ kind: "unavailable" }),
  listVoidedPurchases: async () => ({ kind: "unavailable" }),
};

/**
 * Store lifecycle (docs/plans/store-lifecycle.md T33-T35): the Apple and Google notification routes, the shared lifecycle core, the
 * durable acknowledge sweeper and the worker that runs it plus the hourly catch-ups. It imports PurchasesModule (never the reverse) for the
 * one STORE_VERIFIER instance. The real Apple decoder and the Google Play reader exist only when that store is configured.
 */
@Module({
  imports: [BalanceModule, PurchasesModule],
  controllers: [AppleNotificationsController, GoogleRtdnController],
  providers: [
    StoreLifecycleService,
    AppleNotificationService,
    AppleCatchUp,
    GoogleRtdnService,
    GoogleVoidedSweep,
    StoreAckQueue,
    StoreLifecycleWorker,
    {
      provide: APPLE_NOTIFICATION_DECODER,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): AppleNotificationDecoder => {
        // The fake accepts unsigned fixtures, so it exists only with STORE_VERIFIER=fake outside production and on a demo- Firebase project
        // (the class refuses itself otherwise too; a production-mode test app with the fake verifier simply gets no decoder).
        if (config.storeVerifier === "fake" && config.appEnv !== "production" && config.firebaseProjectId.startsWith("demo-")) {
          return new FakeAppleNotificationDecoder(config);
        }
        if (config.apple) return SignedDataAppleNotificationDecoder.fromConfig(config.apple);
        return unavailableDecoder;
      },
    },
    {
      provide: APPLE_HISTORY_CLIENTS,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): Partial<Record<AppleEnvironmentName, AppleHistoryClient>> => {
        const apple = config.apple;
        if (!apple || config.storeVerifier !== "stores") return {};
        return { production: createAppleHistoryClient("production", apple), sandbox: createAppleHistoryClient("sandbox", apple) };
      },
    },
    {
      // The SAME adapter instance the composite verifier holds, so the Play access-token cache is shared.
      provide: GOOGLE_PLAY_READER,
      inject: [STORE_VERIFIER],
      useFactory: (verifier: StoreVerifier): GooglePlayReader => {
        const google = verifier instanceof StoresVerifier ? verifier.google : undefined;
        if (google instanceof GoogleStoreVerifier) return google;
        return unavailableReader;
      },
    },
    // Test seams (overridden by e2e tests): Google's certificate set and the voided sweep's pause.
    { provide: GOOGLE_PUSH_KEYS, useValue: undefined },
    { provide: GOOGLE_SWEEP_OPTIONS, useValue: undefined },
  ],
})
export class StoreLifecycleModule {}
