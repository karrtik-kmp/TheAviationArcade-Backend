import { Body, Controller, HttpCode, Inject, Param, Post, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { z } from "zod";
import { isDemoPrincipal } from "../accounts/account-principal.js";
import { Principal } from "../auth/firebase-auth.guard.js";
import { ADMIN_SESSION_MAX_SECONDS } from "../auth/roles.js";
import { SessionCookieAllowed } from "../auth/session-cookie.decorator.js";
import { ApiError } from "../common/errors.js";
import { ZodValidationPipe } from "../common/zod-validation.pipe.js";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";
import { SkipClientVersion } from "../platform/client-version.js";
import { AdminRefreshService } from "./admin-refresh.service.js";
import type { RefusalReason } from "./admin-refresh.service.js";
import { InternalOnly } from "./internal-access.js";
import { ENVELOPE_MAX_CHARS, HASH_PATTERN, decodeEnvelope, decodeToken, encodeEnvelope, hashToken } from "./token.js";

const invalid = (message: string): ApiError => new ApiError(400, "invalid_request", message);

const envelopeText = z.string().min(1).max(ENVELOPE_MAX_CHARS).refine((value) => decodeEnvelope(value) !== undefined);
const tokenText = z.string().refine((value) => decodeToken(value) !== undefined);

// Strict: nothing but these fields is read from a body. The principal is never one of them.
const registerBody = z.strictObject({
  familyId: z.uuid().transform((value) => value.toLowerCase()),
  tokenHash: z.string().regex(HASH_PATTERN),
  envelope: envelopeText,
  absoluteExpiresAt: z.iso.datetime({ offset: true }),
});
const rotateBody = z.strictObject({ token: tokenText, successorHash: z.string().regex(HASH_PATTERN) });
const envelopeBody = z.strictObject({ token: tokenText, envelope: envelopeText });
const emptyBody = z.strictObject({}).optional();
const familyIdParam = z.uuid().transform((value) => value.toLowerCase());

/** `WWW-Authenticate: Bearer` 401, as every other missing or unusable credential. */
const unauthorized = (): ApiError => new ApiError(401, "unauthorized", "Sign in required.", { "WWW-Authenticate": "Bearer" });

/** The 401 of a refused rotate or envelope update; `reason` beside `error` names why. Thrown only AFTER the transaction committed. */
const refusal = (reason: RefusalReason): ApiError =>
  new ApiError(401, "unauthorized", "This refresh token cannot be used.", { "WWW-Authenticate": "Bearer" }, { reason });

/**
 * Register one refresh-token family at Admin sign-in (docs/plans/admin-session-refresh.md R2). The bearer must be a Firebase session
 * cookie that lives 24 hours or less (the guard already verified it and checked revocation); an ID token or a longer cookie is 401.
 */
@Controller("v1/me")
export class AdminRefreshRegisterController {
  constructor(
    private readonly service: AdminRefreshService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @SkipClientVersion()
  @SessionCookieAllowed()
  @Post("admin-refresh-families")
  async register(@Principal() principal: string, @Req() req: Request, @Res({ passthrough: true }) res: Response, @Body() raw: unknown) {
    // Before the body is looked at: only a short-lived session cookie may register.
    if (req.credentialKind !== "sessionCookie" || req.sessionLifetimeSeconds === undefined || req.sessionLifetimeSeconds > ADMIN_SESSION_MAX_SECONDS) {
      throw unauthorized();
    }
    if (isDemoPrincipal(this.config, principal)) throw new ApiError(403, "forbidden", "The shared demo account cannot register a refresh family.");
    const parsed = registerBody.safeParse(raw);
    if (!parsed.success) throw invalid("Expected familyId, tokenHash, envelope and absoluteExpiresAt.");
    const body = parsed.data;
    const envelope = decodeEnvelope(body.envelope);
    if (envelope === undefined) throw invalid("Expected a base64url envelope of 1 to 4096 bytes.");
    const outcome = await this.service.register(principal, {
      familyId: body.familyId,
      tokenHash: Buffer.from(body.tokenHash, "hex"),
      envelope,
      absoluteExpiresAt: new Date(body.absoluteExpiresAt),
    });
    switch (outcome.kind) {
      case "blocked":
        throw new ApiError(403, "forbidden", "This account is blocked.");
      case "bad_expiry":
        throw invalid("absoluteExpiresAt must be in the future and at most 14 days ahead.");
      case "exists":
        throw new ApiError(409, "family_exists", "That family or token already exists.");
      case "ok":
        res.status(201);
        return { familyId: body.familyId, idleExpiresAt: outcome.idleExpiresAt.toISOString(), absoluteExpiresAt: outcome.absoluteExpiresAt.toISOString() };
    }
  }
}

/**
 * The three loopback-only routes the Admin's server calls (R3 to R5). Reached only through `internalAccess` (src/app.setup.ts) and
 * InternalOnlyGuard: loopback socket, no proxy header, the per-environment key. No bearer token.
 */
@InternalOnly()
@Controller("v1/internal/admin-refresh")
export class AdminRefreshInternalController {
  constructor(private readonly service: AdminRefreshService) {}

  /** Exchange the current token for its successor (idempotent for the same successor within 60 seconds). */
  @Post("rotate")
  @HttpCode(200)
  async rotate(@Body(new ZodValidationPipe(rotateBody, "Expected token and successorHash.")) body: z.infer<typeof rotateBody>) {
    const tokenBytes = decodeToken(body.token);
    if (tokenBytes === undefined) throw invalid("Expected a 43-character base64url token.");
    const successorHash = Buffer.from(body.successorHash, "hex");
    // The successor must not be the token's own hash (a chain of one).
    if (successorHash.equals(hashToken(tokenBytes))) throw invalid("successorHash must differ from the hash of the token.");
    const outcome = await this.service.rotate(tokenBytes, successorHash);
    if (outcome.kind === "refused") {
      this.service.logCall("rotate", "refused", outcome.reason, outcome.familyId);
      throw refusal(outcome.reason);
    }
    this.service.logCall("rotate", "ok", undefined, outcome.familyId);
    return {
      uid: outcome.uid,
      familyId: outcome.familyId,
      envelope: encodeEnvelope(outcome.envelope),
      idleExpiresAt: outcome.idleExpiresAt.toISOString(),
      absoluteExpiresAt: outcome.absoluteExpiresAt.toISOString(),
    };
  }

  /** Replace the family's envelope; authorised by the current token only. */
  @Post("envelope")
  @HttpCode(204)
  async envelope(@Body(new ZodValidationPipe(envelopeBody, "Expected token and envelope.")) body: z.infer<typeof envelopeBody>): Promise<void> {
    const tokenBytes = decodeToken(body.token);
    const envelope = decodeEnvelope(body.envelope);
    if (tokenBytes === undefined || envelope === undefined) throw invalid("Expected a token and a base64url envelope.");
    const outcome = await this.service.updateEnvelope(tokenBytes, envelope);
    if (outcome.kind === "refused") {
      this.service.logCall("envelope", "refused", outcome.reason, outcome.familyId);
      throw refusal(outcome.reason);
    }
    this.service.logCall("envelope", "ok", undefined, outcome.familyId);
  }

  /** Sign-out. Idempotent: 204 for an unknown or already ended family too. */
  @Post("families/:familyId/revoke")
  @HttpCode(204)
  async revoke(
    @Param("familyId", new ZodValidationPipe(familyIdParam, "Expected a family id (UUID).")) familyId: string,
    @Body(new ZodValidationPipe(emptyBody, "Expected no body.")) _body: undefined,
  ): Promise<void> {
    await this.service.revoke(familyId);
    this.service.logCall("revoke", "ok", undefined, familyId);
  }
}
