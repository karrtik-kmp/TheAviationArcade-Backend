import express from "express";
import type { NextFunction, Request, Response } from "express";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { internalAccess } from "./admin-refresh/internal-access.js";
import { SessionRevocation } from "./accounts/session-revocation.js";
import { authenticate } from "./auth/authenticate.js";
import { RolesService } from "./auth/roles.js";
import type { AccountRole } from "./db/enums.js";
import { APP_CONFIG } from "./config/config.module.js";
import type { AppConfig } from "./config/config.module.js";
import { requestContext } from "./common/request-context.js";
import { MAX_UPLOAD_BYTES, XLSX_MIME } from "./content/xlsx.js";
import { MAX_MEDIA_BYTES } from "./content/media/media.service.js";
import { FAQ_IMPORT_LIMIT } from "./content/documents/faq.js";
import { mountApiDocs } from "./platform/api-docs.js";
import { DrainState } from "./platform/drain-state.js";
import { adCallbackLimit, countAuthenticatedRequest, storeNotifyLimit } from "./platform/rate-limit.js";
import { ThrottlerStorage } from "@nestjs/throttler";

/** API responses are per-caller (or carry short-lived signed links) and must never be stored by a cache. Health is the one exception. */
function noStore(req: Request, res: Response, next: NextFunction): void {
  if (req.path.startsWith("/v1/") && req.path !== "/v1/health") res.setHeader("Cache-Control", "no-store");
  next();
}

const readXlsx = express.raw({ type: XLSX_MIME, limit: MAX_UPLOAD_BYTES });
const readImage = express.raw({ type: ["image/jpeg", "image/png"], limit: MAX_MEDIA_BYTES });
// Apple's signed notification: the JWS carries a transaction, renewal info and a certificate chain (about 6 KB; a bit more with several
// chains), so it has its own 128 KB reader. It is read only after the route's own rate bucket has counted the request.
const readAppleNotification = express.json({ limit: "128kb" });
const readRoundResultJson = express.json({ limit: "64kb" });
const MEDIA_VERSIONS_PATH = /^\/med-[1-9][0-9]{0,14}\/versions\/?$/;

// Up to 2000 item ids of at most 64 characters each is about 134 KB of JSON.
const readCoverageJson = express.json({ limit: "160kb" });
// A FAQ or Aviation Community export for the import routes: 300 entries of 2200 code points at 4 bytes each fit (docs/plans/faq-cms.md F10).
const readFaqImportJson = express.json({ limit: FAQ_IMPORT_LIMIT });

/**
 * A larger body for one role-protected route, read by `read` only after the caller's token is verified and the caller
 * holds one of `required` (Backend ADR-0002). Used for the xlsx imports (POST /v1/admin/content/:module/imports and
 * /v1/admin/marketplace/imports, raw xlsx, 5 MB), Trip coverage (POST /v1/admin/content/:module/trip-coverage, JSON, 160 KB) and the FAQ and Aviation Community imports (POST
 * /v1/admin/content/documents/{faq,aviation-community}/import, JSON, 3 MB), all admin-only. Everything else
 * keeps the 16 KB JSON-only rule. The body is read only after this middleware has verified the Firebase token and read the
 * caller's active roles from account_roles (same helpers and the same 401/403/503/429 answers as the guards; the request is
 * counted against the rate limit here, before the role lookup, and RateLimitGuard then skips it), so neither an
 * anonymous caller nor a signed-in caller without the role can make the server buffer it. A request without a well-formed
 * Bearer header is passed on unread; the guards, which still run afterwards (and check the role again), answer it.
 */
function roleBodyReader(
  app: NestExpressApplication,
  required: readonly AccountRole[],
  read: (req: Request, res: Response, next: NextFunction) => void,
  /** True for every reader: a Firebase session cookie may authenticate it, subject to the 24 h admin cap in RolesService.authorize (docs/plans/admin-session-refresh.md P6). */
  sessionCookies = false,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const token = /^bearer (\S+)$/i.exec(req.header("authorization") ?? "")?.[1];
    if (req.method !== "POST" || !token) return next();
    const config = app.get<AppConfig>(APP_CONFIG);
    const storage = app.get<ThrottlerStorage>(ThrottlerStorage);
    // Same order as the guard (C6): verify, cookie rules, count (cookies), Admin key, revocation. A revoked cookie is refused before any byte is read.
    authenticate(token, { config, revocation: app.get(SessionRevocation), storage }, req, sessionCookies).then(
      ({ identity, kind, sessionLifetimeSeconds }) => {
        // A throwaway view of the request: the guards set the real identity later from the same token.
        const probe = {
          principal: identity.principal,
          email: identity.email,
          emailVerified: identity.emailVerified,
          anonymous: identity.anonymous,
          credentialKind: kind,
          sessionLifetimeSeconds,
        } as Request;
        // Count the request against the rate limit first, exactly as RateLimitGuard would (it then skips this request), so a
        // caller refused below is still counted and a flood of refusals cannot run unlimited role queries. A session cookie was
        // already counted inside authenticate().
        (kind === "idToken" ? countAuthenticatedRequest(storage, config, identity.principal, req) : Promise.resolve())
          .then(() => app.get(RolesService).authorize(probe, required))
          .then(
            () => read(req, res, next),
            (error: unknown) => next(error),
          );
      },
      (error: unknown) => next(error),
    );
  };
}

/**
 * Wiring shared by the real server and the e2e tests. Create the app with `{ bodyParser: false }`:
 * the body parser is registered here, in order, so nothing else is ever parsed. Everything uses
 * app.use() before Nest initialises so it runs ahead of the router; module-level middleware would run
 * after the body parser and miss requests that fail to parse.
 *
 * `trustProxy` is Express's setting: false (default) uses the socket address as req.ip; a number trusts
 * that many proxy hops of X-Forwarded-For. req.ip feeds the request log and the public rate limit.
 *
 * `apiDocs` (off by default here; on locally by default, and on the hosted dev instance only with API_DOCS=true on a _dev
 * database) serves Swagger UI for docs/openapi.yaml at /docs/ (/docs redirects); see src/platform/api-docs.ts.
 * `internalLimitPerMin` overrides the internal bucket's 600 a minute and `storeNotifyLimitPerMin` the 600 a minute per IP of each store
 * notification bucket and `adCallbackLimitPerMin` the 600 a minute per IP of the LevelPlay callback bucket (tests only).
 */
export function configureApp(
  app: NestExpressApplication,
  options: { trustProxy?: false | number; apiDocs?: { specPath: string }; internalLimitPerMin?: number; storeNotifyLimitPerMin?: number; adCallbackLimitPerMin?: number } = {},
): void {
  app.set("trust proxy", options.trustProxy ?? false);
  // First, so even a rejected body is logged and carries a request id.
  app.use(requestContext);
  // While shutting down, never keep a connection alive: the proxy must open new ones elsewhere. Decided
  // when the response head is written, so a request already in flight when SIGTERM arrives is covered too.
  let drainState: DrainState | undefined;
  app.use((_req: Request, res: Response, next: NextFunction) => {
    const writeHead = res.writeHead;
    res.writeHead = function (this: Response, ...args: Parameters<Response["writeHead"]>) {
      if (!drainState) drainState = app.get<DrainState>(DrainState);
      if (drainState.draining && !this.headersSent) this.setHeader("Connection", "close");
      return writeHead.apply(this, args);
    } as Response["writeHead"];
    next();
  });
  // Default headers, and no X-Powered-By. Before the body parser so a 413 carries them too.
  app.useSecurityHeaders();
  if (options.apiDocs) mountApiDocs(app, options.apiDocs);
  // The Admin refresh routes: loopback, no proxy header, X-Internal-Key, else 404 (docs/plans/admin-session-refresh.md R6). Ahead of the body parser and every guard.
  app.use("/v1/internal", internalAccess(app, options.internalLimitPerMin === undefined ? {} : { limitPerMin: options.internalLimitPerMin }));
  // Store notifications (docs/plans/store-lifecycle.md): public server-to-server routes with their own per-store, per-IP bucket, counted before any
  // body is read. Apple gets the 128 KB reader; Google stays on the 16 KB default below (an oversize body is a 413 from the parser, nothing else).
  app.use("/v1/store/notifications/apple", storeNotifyLimit(app, "apple", options.storeNotifyLimitPerMin), readAppleNotification);
  app.use("/v1/store/notifications/google", storeNotifyLimit(app, "google", options.storeNotifyLimitPerMin));
  // LevelPlay rewarded-ad callback (docs/plans/rewarded-ad-hint.md, T32): public server to server GET with its own per-IP bucket, counted before any lookup.
  app.use("/v1/ads/levelplay/reward", adCallbackLimit(app, options.adCallbackLimitPerMin));
  app.use("/v1/admin/content/:module/imports", roleBodyReader(app, ["admin"], readXlsx, true));
  app.use("/v1/admin/content/documents/field-awards/imports", roleBodyReader(app, ["admin"], readXlsx, true));
  app.use("/v1/admin/marketplace/imports", roleBodyReader(app, ["admin"], readXlsx, true));
  app.use("/v1/admin/content/:module/trip-coverage", roleBodyReader(app, ["admin"], readCoverageJson, true));
  app.use("/v1/admin/content/documents/faq/import", roleBodyReader(app, ["admin"], readFaqImportJson, true));
  app.use("/v1/admin/content/documents/aviation-community/import", roleBodyReader(app, ["admin"], readFaqImportJson, true));
  // Media upload: raw JPEG/PNG, 5 MB, photographer (admins pass). Only two exact paths: the collection ("/") and a well-formed
  // item's "/med-<n>/versions"; every other sub-route keeps the 16 KB JSON rule.
  const readMediaUpload = roleBodyReader(app, ["photographer"], readImage, true);
  app.use("/v1/admin/media", (req: Request, res: Response, next: NextFunction) =>
    req.path === "/" || MEDIA_VERSIONS_PATH.test(req.path) ? readMediaUpload(req, res, next) : next(),
  );
  // A dealt matching result lists up to 300 links of up to 80-character pair ids (docs/plans/matches-fact.md G8): this route alone reads 64 KB.
  app.use("/v1/rounds/:roundId/result", (req: Request, res: Response, next: NextFunction) =>
    req.method === "POST" ? readRoundResultJson(req, res, next) : next(),
  );
  // JSON only (no urlencoded). Round results are a few hundred bytes; 16 KB is generous.
  app.useBodyParser("json", { limit: "16kb" });
  app.use(noStore);
}
