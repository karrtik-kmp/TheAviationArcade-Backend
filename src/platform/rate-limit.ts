import { Injectable } from "@nestjs/common";
import type { ExecutionContext } from "@nestjs/common";
import { ThrottlerGuard, ThrottlerStorage } from "@nestjs/throttler";
import type { ThrottlerLimitDetail, ThrottlerModuleOptions } from "@nestjs/throttler";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { NextFunction, Request, Response } from "express";
import { INTERNAL_ONLY } from "../admin-refresh/internal-access.js";
import { ApiError } from "../common/errors.js";
import type { AppConfig } from "../config/config.module.js";

const WINDOW_MS = 60_000;
const THROTTLER_NAME = "default";

/** Requests already counted by the pre-body role check (app.setup.ts); RateLimitGuard must not count them again. */
const countedEarly = new WeakSet<object>();

/** True once this request was counted by countAuthenticatedRequest (so neither authenticate() nor RateLimitGuard counts it again). */
export const alreadyCounted = (req: object): boolean => countedEarly.has(req);

/**
 * The rate-limit count for an authenticated request that is answered or read before Nest's guards run (the upload
 * pre-reader). Same storage, window, limit, key and 429 as RateLimitGuard, so a request counts exactly once: this marks `req`
 * and the guard then skips it. Throws the 429 ApiError (with Retry-After) when the principal's window is full.
 */
export async function countAuthenticatedRequest(
  storage: ThrottlerStorage,
  config: Pick<AppConfig, "rateLimitAuthPerMin">,
  principal: string,
  req: object,
): Promise<void> {
  const limit = config.rateLimitAuthPerMin;
  const record = await storage.increment(`${THROTTLER_NAME}:principal:${principal}`, WINDOW_MS, limit, 0, THROTTLER_NAME);
  countedEarly.add(req);
  if (record.isBlocked) throw rateLimited(record.timeToBlockExpire);
}

/** Per-IP cap of the store notification routes: generous (Apple and Google call from a few addresses) but its own, never the shared public bucket. */
export const STORE_NOTIFY_LIMIT_PER_MIN = 600;

/**
 * Express middleware for `app.use("/v1/store/notifications/<store>", ...)`, ahead of the body reader. The routes are server to server and
 * public, so they are counted per client IP (`req.ip`, which needs TRUST_PROXY behind nginx) in the bucket `store-notify:<store>` and
 * RateLimitGuard then skips them: a flood of notifications cannot starve the public routes' bucket, nor the other way round.
 */
export function storeNotifyLimit(app: NestExpressApplication, store: "apple" | "google", limitPerMin: number = STORE_NOTIFY_LIMIT_PER_MIN) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    app
      .get<ThrottlerStorage>(ThrottlerStorage)
      .increment(`${THROTTLER_NAME}:store-notify:${store}:${req.ip ?? "unknown"}`, WINDOW_MS, limitPerMin, 0, THROTTLER_NAME)
      .then(
        (record) => {
          countedEarly.add(req);
          next(record.isBlocked ? rateLimited(record.timeToBlockExpire) : undefined);
        },
        (error: unknown) => next(error),
      );
  };
}

/** Per-IP cap of the LevelPlay rewarded-ad callback (T32): its own bucket, never the shared public one. */
export const AD_CALLBACK_LIMIT_PER_MIN = 600;
/** A much tighter per-IP cap for callbacks that FAIL their signature (counted by the controller, after the check). */
export const AD_BAD_SIGNATURE_LIMIT_PER_MIN = 30;

/** Express middleware for `app.use("/v1/ads/levelplay/reward", ...)`: counts the request per client IP (`req.ip`; needs TRUST_PROXY behind nginx) before any lookup. */
export function adCallbackLimit(app: NestExpressApplication, limitPerMin: number = AD_CALLBACK_LIMIT_PER_MIN) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    app
      .get<ThrottlerStorage>(ThrottlerStorage)
      .increment(`${THROTTLER_NAME}:ad-callback:${req.ip ?? "unknown"}`, WINDOW_MS, limitPerMin, 0, THROTTLER_NAME)
      .then(
        (record) => {
          countedEarly.add(req);
          next(record.isBlocked ? rateLimited(record.timeToBlockExpire) : undefined);
        },
        (error: unknown) => next(error),
      );
  };
}

/** Counts one failed signature for this IP; throws the 429 ApiError when the tighter bucket is full. */
export async function countBadAdSignature(storage: ThrottlerStorage, ip: string | undefined, limitPerMin: number = AD_BAD_SIGNATURE_LIMIT_PER_MIN): Promise<void> {
  const record = await storage.increment(`${THROTTLER_NAME}:ad-callback-bad:${ip ?? "unknown"}`, WINDOW_MS, limitPerMin, 0, THROTTLER_NAME);
  if (record.isBlocked) throw rateLimited(record.timeToBlockExpire);
}

function rateLimited(timeToBlockExpire: number): ApiError {
  const seconds = Math.max(1, Math.ceil(timeToBlockExpire));
  return new ApiError(429, "rate_limited", "Too many requests. Slow down.", { "Retry-After": String(seconds) });
}

/**
 * One sliding window per tracker, shared by every route (not per route, which is the library default),
 * with the limit chosen per request: authenticated callers get the larger one. Each hit expires WINDOW_MS
 * after it was made. blockDuration 0 means no punitive lockout: a request over the limit is rejected
 * (and not counted) only while the window is full, and Retry-After is the time until the oldest hit
 * expires. (The library default blocks the caller for a whole extra window after the first excess.)
 * The store is RATE_LIMIT_STORE: postgres (PostgresThrottlerStorage, shared by every instance) or memory (the
 * library's own store, one process only). With no `storage` argument the library's in-memory store is used.
 */
export function throttlerOptions(
  config: Pick<AppConfig, "rateLimitAuthPerMin" | "rateLimitPublicPerMin">,
  storage?: ThrottlerStorage,
): ThrottlerModuleOptions {
  return {
    ...(storage ? { storage } : {}),
    throttlers: [
      {
        ttl: WINDOW_MS,
        blockDuration: 0,
        limit: (context: ExecutionContext) =>
          context.switchToHttp().getRequest<Request>().principal
            ? config.rateLimitAuthPerMin
            : config.rateLimitPublicPerMin,
      },
    ],
  };
}

/**
 * Registered globally (APP_GUARD) AFTER FirebaseAuthGuard, so `req.principal` is already the verified
 * principal: it is the key for authenticated routes, and req.ip (see TRUST_PROXY) for public ones.
 * Requests that fail authentication never reach this guard; token verification is a local signature
 * check, so that is cheap, but it means a flood of bad tokens is not counted here.
 */
@Injectable()
export class RateLimitGuard extends ThrottlerGuard {
  protected override async shouldSkip(context: ExecutionContext): Promise<boolean> {
    // The internal admin-refresh routes are counted in their own bucket by the access middleware (src/admin-refresh/internal-access.ts), not here.
    const internal = this.reflector.getAllAndOverride<boolean | undefined>(INTERNAL_ONLY, [context.getHandler(), context.getClass()]);
    return internal === true || alreadyCounted(context.switchToHttp().getRequest<object>());
  }

  protected override async getTracker(req: Record<string, any>): Promise<string> {
    const principal = (req as Request).principal;
    // Prefixes keep a principal and an IP from ever sharing a bucket.
    return principal ? `principal:${principal}` : `ip:${await super.getTracker(req)}`;
  }

  protected override generateKey(_context: ExecutionContext, tracker: string, name: string): string {
    return `${name}:${tracker}`;
  }

  protected override async throwThrottlingException(
    _context: ExecutionContext,
    detail: ThrottlerLimitDetail,
  ): Promise<void> {
    throw rateLimited(detail.timeToBlockExpire);
  }
}
