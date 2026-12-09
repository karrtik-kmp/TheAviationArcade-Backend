import { Body, Controller, HttpCode, Inject, Post } from "@nestjs/common";
import { z } from "zod";
import { Public } from "../auth/public.decorator.js";
import { ApiError } from "../common/errors.js";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";
import { ZodValidationPipe } from "../common/zod-validation.pipe.js";
import { SkipClientVersion } from "../platform/client-version.js";
import { AppleNotificationService } from "./apple-notifications.js";

const body = z.strictObject({ signedPayload: z.string().min(1).max(65_536) });

/** POST /v1/store/notifications/apple: server-to-server from Apple, authenticated only by the JWS signature (docs/plans/store-lifecycle.md T33). */
@Public()
@SkipClientVersion()
@Controller("v1/store/notifications/apple")
export class AppleNotificationsController {
  constructor(
    private readonly notifications: AppleNotificationService,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, "storeNotifications">,
  ) {}

  @Post()
  @HttpCode(200)
  async receive(@Body(new ZodValidationPipe(body, "Expected { signedPayload }.")) { signedPayload }: z.infer<typeof body>) {
    // STORE_NOTIFICATIONS=off (the kill switch): Apple retries later, nothing is decoded or recorded.
    if (this.config.storeNotifications === "off") throw new ApiError(503, "service_unavailable", "Try again later.", { "Retry-After": "60" });
    const result = await this.notifications.handle(signedPayload);
    if (result.status === 400) throw new ApiError(400, "invalid_request", "The signed payload is not a valid App Store notification.");
    if (result.status === 503) throw new ApiError(503, "service_unavailable", "Try again later.", { "Retry-After": "60" });
    return {};
  }
}
