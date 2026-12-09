import { Body, Controller, HttpCode, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { Public } from "../auth/public.decorator.js";
import { ApiError } from "../common/errors.js";
import type { ErrorCode } from "../common/errors.js";
import { SkipClientVersion } from "../platform/client-version.js";
import { GoogleRtdnService } from "./google-rtdn.js";

const REFUSALS: Readonly<Record<number, { code: ErrorCode; message: string }>> = {
  400: { code: "invalid_request", message: "The push body is not a Pub/Sub message." },
  401: { code: "unauthorized", message: "The push token is not accepted." },
  503: { code: "service_unavailable", message: "The notification could not be processed now; retry." },
};

/**
 * POST /v1/store/notifications/google: the Pub/Sub push endpoint (docs/plans/store-lifecycle.md T34). Server to server: no Firebase login
 * (the OIDC push token is the credential, checked before the body is read), no client-version header. 200 `{}` acknowledges the message.
 */
@Public()
@SkipClientVersion()
@Controller("v1/store/notifications/google")
export class GoogleRtdnController {
  constructor(private readonly service: GoogleRtdnService) {}

  @Post()
  @HttpCode(200)
  // Accepted deviation: the OIDC token is checked inside the service, after the body parser has run (not before it).
  async push(@Body() body: unknown, @Req() req: Request): Promise<Record<string, never>> {
    const result = await this.service.handle(req.headers.authorization, body);
    if (result.status === 200) return {};
    const refusal = REFUSALS[result.status];
    throw new ApiError(result.status, refusal?.code ?? "internal_error", refusal?.message ?? "Not processed.");
  }
}
