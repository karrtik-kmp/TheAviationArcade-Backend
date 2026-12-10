import { createHash } from "node:crypto";
import { Controller, Get, Inject, Logger, Req, Res } from "@nestjs/common";
import { ThrottlerStorage } from "@nestjs/throttler";
import type { Request, Response } from "express";
import { Public } from "../auth/public.decorator.js";
import { ApiError } from "../common/errors.js";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";
import { rootCause } from "../database/database-errors.js";
import { SkipClientVersion } from "../platform/client-version.js";
import { countBadAdSignature } from "../platform/rate-limit.js";
import { levelPlaySignatureMatches, parseClaimedOffset, parseLevelPlayTimestamp } from "../rules/ad-rewards.js";
import { normalizeAccountToken } from "../purchases/store-verifier.js";
import { AdRewardsService } from "./ad-rewards.service.js";
import type { ReceiveInput } from "./ad-rewards.service.js";

const EVENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const APP_USER_ID = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const REWARDS = /^\d{1,6}$/;
/** Longest value read from any parameter; everything signed is far shorter. */
const MAX_PARAM = 128;
const SLOW_MS = 300;
const LOG_QUIET_MS = 30_000;

/** Pure: the signed parameters of the callback, read from the query as strings. Null = malformed (a missing or repeated parameter, bad shape). */
function readParams(query: Record<string, unknown>): (ReceiveInput & { signature: string; raw: { timestamp: string; eventId: string; appUserId: string; rewards: string } }) | null {
  const one = (name: string): string | null => {
    const value = query[name];
    return typeof value === "string" && value.length <= MAX_PARAM ? value : null;
  };
  const eventId = one("eventId");
  const appUserId = one("appUserId");
  const rewards = one("rewards");
  const timestamp = one("timestamp");
  const signature = one("signature");
  if (eventId === null || appUserId === null || rewards === null || timestamp === null || signature === null) return null;
  if (!EVENT_ID.test(eventId) || !APP_USER_ID.test(appUserId) || !REWARDS.test(rewards)) return null;
  const parsed = parseLevelPlayTimestamp(timestamp);
  if (parsed === null) return null;
  // Unsigned and untrusted: a repeated or invalid value is simply absent (the 24 hour cap bounds it).
  const offset = query.custom_utcOffsetMinutes;
  return {
    eventId,
    token: normalizeAccountToken(appUserId),
    timestamp: parsed,
    claimedOffset: typeof offset === "string" ? parseClaimedOffset(offset) : undefined,
    signature,
    raw: { timestamp, eventId, appUserId, rewards },
  };
}

type Outcome = "granted" | "capped" | "orphan" | "duplicate" | "deferred" | "clock_ahead" | "bad_signature" | "malformed" | "disabled" | "error";

/**
 * GET /v1/ads/levelplay/reward: LevelPlay's server-to-server rewarded-video callback (T32, docs/plans/rewarded-ad-hint.md). Public; the
 * signature is the only authentication. Order (G3, as built): per-IP rate limit (the middleware in app.setup.ts), switch, strict shape, signature
 * (lower-cased, 32 hex, constant time), then the lookup. Success is exactly `<eventId>:OK` as text/plain; every other answer makes
 * LevelPlay retry. No URL, query, token or signature is ever logged: one line per call holds an outcome and a 12-hex fingerprint of the eventId.
 */
@Public()
@SkipClientVersion()
@Controller("v1/ads/levelplay")
export class LevelPlayController {
  private readonly logger = new Logger("AdRewards");
  private readonly quiet = new Map<string, { at: number; suppressed: number }>();

  constructor(
    private readonly rewards: AdRewardsService,
    @Inject(ThrottlerStorage) private readonly storage: ThrottlerStorage,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, "levelPlay">,
  ) {}

  @Get("reward")
  async reward(@Req() req: Request, @Res() res: Response): Promise<void> {
    const started = process.hrtime.bigint();
    let fingerprint: string | undefined;
    const done = (outcome: Outcome, result?: string, extra = "") => this.note(outcome, fingerprint, Number(process.hrtime.bigint() - started) / 1e6, result, extra);
    try {
      const { enabled, key } = this.config.levelPlay;
      if (!enabled || key === undefined) {
        done("disabled");
        throw new ApiError(503, "service_unavailable", "Try again later.", { "Retry-After": "60" });
      }
      const params = readParams(req.query as Record<string, unknown>);
      if (!params) {
        done("malformed");
        throw new ApiError(400, "invalid_request", "Expected eventId, appUserId, rewards, timestamp and signature.");
      }
      fingerprint = createHash("sha256").update(params.eventId, "utf8").digest("hex").slice(0, 12);
      if (!levelPlaySignatureMatches(params.raw, key, params.signature)) {
        done("bad_signature");
        // Only now count against the tighter per-IP bucket for failures (429 when it is full).
        await countBadAdSignature(this.storage, req.ip);
        throw new ApiError(401, "invalid_signature", "The signature does not match.");
      }
      const result = await this.rewards.receive(params);
      if (result.outcome === "deferred") {
        done("deferred");
        throw new ApiError(503, "service_unavailable", "Try again later.", { "Retry-After": "60" });
      }
      if (result.clockAhead) done("clock_ahead", result.outcome);
      else done(result.outcome);
      res.status(200).type("text/plain").send(`${params.eventId}:OK`);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      // Built from constants: the driver code only, never the message (drizzle's message embeds the SQL parameters, the token among them).
      const code = (rootCause(error) as { code?: unknown } | null)?.code;
      done("error", undefined, typeof code === "string" ? ` code=${code}` : "");
      throw new ApiError(503, "service_unavailable", "Try again later.", { "Retry-After": "30" });
    }
  }

  /** One structured line per callback. The failure outcomes are rate limited ("similar suppressed"), so a flood cannot flood the log. */
  private note(outcome: Outcome, fingerprint: string | undefined, ms: number, result?: string, extra = ""): void {
    if (ms > SLOW_MS) this.logger.warn(`slow callback ms=${Math.round(ms)} outcome=${outcome} ev=${fingerprint ?? "-"}`);
    const noisy = outcome === "bad_signature" || outcome === "malformed" || outcome === "disabled" || outcome === "error";
    let suffix = "";
    if (noisy) {
      const now = Date.now();
      const state = this.quiet.get(outcome);
      if (state && now - state.at < LOG_QUIET_MS) {
        state.suppressed += 1;
        return;
      }
      suffix = state && state.suppressed > 0 ? ` (+${state.suppressed} similar suppressed)` : "";
      this.quiet.set(outcome, { at: now, suppressed: 0 });
    }
    const line = `outcome=${outcome}${result ? ` result=${result}` : ""} ev=${fingerprint ?? "-"}${extra} ms=${Math.round(ms)}${suffix}`;
    if (outcome === "error") this.logger.error(line);
    else this.logger.log(line);
  }
}
