import { createHash, timingSafeEqual } from "node:crypto";
import { Inject, Injectable, SetMetadata, UseGuards, applyDecorators } from "@nestjs/common";
import type { CanActivate, ExecutionContext } from "@nestjs/common";
import { ThrottlerStorage } from "@nestjs/throttler";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { NextFunction, Request, Response } from "express";
import { Public } from "../auth/public.decorator.js";
import { ApiError } from "../common/errors.js";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";
import { SkipClientVersion } from "../platform/client-version.js";

/**
 * Who may call /v1/internal/** (docs/plans/admin-session-refresh.md R6). Three things must ALL hold, else the route looks absent (404):
 *  1. the TCP peer is loopback (`req.socket.remoteAddress`, never `req.ip`, which a proxy header could move);
 *  2. no proxy header is present: a request that came through nginx always carries X-Forwarded-For or X-Real-IP, so a public caller
 *     cannot reach the loopback listener unnoticed (a present but empty header counts as present);
 *  3. X-Internal-Key equals the per-environment key (compared as SHA-256 digests, in constant time).
 * With no key configured nothing passes.
 */

export const INTERNAL_ONLY = "adminRefreshInternalOnly";
export const INTERNAL_KEY_HEADER = "x-internal-key";
/** The internal routes' own rate-limit bucket (R6): 600 requests per minute, in the shared throttler storage. */
export const INTERNAL_BUCKET = "default:internal:admin-refresh";
export const INTERNAL_LIMIT_PER_MIN = 600;
const WINDOW_MS = 60_000;

const LOOPBACK: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const FORWARDING_HEADERS = ["x-forwarded-for", "x-real-ip", "forwarded"] as const;

const sha256 = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

/** The pure decision, shared by the middleware and the route guard. */
export function internalRequestAllowed(req: Pick<Request, "socket" | "headers">, keyDigest: Buffer | undefined): boolean {
  if (keyDigest === undefined) return false;
  const peer = req.socket?.remoteAddress;
  if (peer === undefined || !LOOPBACK.has(peer)) return false;
  for (const name of FORWARDING_HEADERS) if (req.headers[name] !== undefined) return false;
  const key = req.headers[INTERNAL_KEY_HEADER];
  if (typeof key !== "string") return false;
  const presented = sha256(key);
  return presented.length === keyDigest.length && timingSafeEqual(presented, keyDigest);
}

const absent = (): ApiError => new ApiError(404, "not_found", "No such endpoint.");

/**
 * Express middleware for `app.use("/v1/internal", ...)`, mounted ahead of the body parser and every Nest guard (src/app.setup.ts). A
 * request that fails the checks gets the same 404 an unknown route gets and is NOT counted; one that passes is counted in the internal
 * bucket (429 with Retry-After past the limit). `limitPerMin` exists for tests.
 */
export function internalAccess(app: NestExpressApplication, options: { limitPerMin?: number } = {}) {
  const limit = options.limitPerMin ?? INTERNAL_LIMIT_PER_MIN;
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!internalRequestAllowed(req, app.get<AppConfig>(APP_CONFIG).adminRefreshInternalKeyDigest)) return next(absent());
    app
      .get<ThrottlerStorage>(ThrottlerStorage)
      .increment(INTERNAL_BUCKET, WINDOW_MS, limit, 0, "default")
      .then(
        (record) =>
          next(
            record.isBlocked
              ? new ApiError(429, "rate_limited", "Too many requests. Slow down.", { "Retry-After": String(Math.max(1, Math.ceil(record.timeToBlockExpire))) })
              : undefined,
          ),
        (error: unknown) => next(error),
      );
  };
}

/** The second layer, on the route itself: the same socket, header and key checks, 404 otherwise. */
@Injectable()
export class InternalOnlyGuard implements CanActivate {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  canActivate(context: ExecutionContext): boolean {
    if (!internalRequestAllowed(context.switchToHttp().getRequest<Request>(), this.config.adminRefreshInternalKeyDigest)) throw absent();
    return true;
  }
}

/**
 * Marks a controller (or route) as internal: the global auth guard treats it as public (the key and the loopback socket are its
 * credential), RateLimitGuard and ClientVersionGuard skip it (the internal bucket counts it instead), and InternalOnlyGuard repeats the
 * access check.
 */
export const InternalOnly = (): ClassDecorator & MethodDecorator =>
  applyDecorators(SetMetadata(INTERNAL_ONLY, true), Public(), SkipClientVersion(), UseGuards(InternalOnlyGuard)) as ClassDecorator & MethodDecorator;
