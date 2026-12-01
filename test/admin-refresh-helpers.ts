import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Test } from "@nestjs/testing";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type pg from "pg";
import request from "supertest";
import { FIREBASE_ACCOUNTS } from "../src/accounts/firebase-accounts.js";
import type { FirebaseAccounts, SessionStateResult } from "../src/accounts/firebase-accounts.js";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { APP_CONFIG, loadConfig } from "../src/config/config.module.js";
import type { AppConfig } from "../src/config/config.module.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { demoPrincipal } from "./roles-helpers.js";
import { emulatorSessionCookie, emulatorToken } from "./tokens.js";

// Shared by the admin-refresh e2e suites (docs/plans/admin-session-refresh.md Part 2): a real Nest app against the test database, a fake
// Firebase Admin (session cookies are revocation-checked through it), the internal key, and small builders for tokens and families.

/** The internal key of every test app, and its SHA-256 (what AppConfig holds). */
export const INTERNAL_KEY = "test-internal-key-0123456789-abcdefghijkl";
export const INTERNAL_DIGEST = createHash("sha256").update(INTERNAL_KEY, "utf8").digest();
export const internal = (key: string = INTERNAL_KEY) => ({ "X-Internal-Key": key });

export class FakeAccounts implements FirebaseAccounts {
  async ensureEmailVerified(): Promise<{ kind: "not_configured" }> {
    return { kind: "not_configured" };
  }
  async lookupSessionState(): Promise<SessionStateResult> {
    return { kind: "found", disabled: false, validSince: undefined };
  }
}

export type TestApp = { app: NestExpressApplication; server: ReturnType<NestExpressApplication["getHttpServer"]> };

/**
 * A listening app on 127.0.0.1 with the internal key configured. The internal access middleware is the one configureApp mounts
 * (src/app.setup.ts); `internalLimitPerMin` lowers its bucket limit.
 */
export async function buildApp(overrides: Partial<AppConfig> = {}, options: { internalLimitPerMin?: number } = {}): Promise<TestApp> {
  const config: AppConfig = {
    ...loadConfig(process.env),
    rateLimitStore: "memory",
    rateLimitAuthPerMin: 100_000,
    rateLimitPublicPerMin: 100_000,
    adminRefreshInternalKeyDigest: INTERNAL_DIGEST,
    ...overrides,
  };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue(config)
    .overrideProvider(FIREBASE_ACCOUNTS)
    .useValue(new FakeAccounts())
    .compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app, options.internalLimitPerMin === undefined ? {} : { internalLimitPerMin: options.internalLimitPerMin });
  await app.listen(0, "127.0.0.1");
  return { app, server: app.getHttpServer() };
}

export const newUid = (label = "ar") => `${label}-${randomUUID()}`;
export const cookie = (uid: string, lifetimeSeconds = 86_400) => ({ Authorization: `Bearer ${emulatorSessionCookie(uid, "demo-airplane-games", "password", { lifetimeSeconds })}` });
export const idToken = (uid: string) => ({ Authorization: `Bearer ${emulatorToken(uid)}` });

export type TestToken = { token: string; hash: string };
/** A fresh 256-bit token (43 base64url characters) and the SHA-256 hex of its decoded bytes, as the Admin derives it. */
export function newToken(): TestToken {
  const bytes = randomBytes(32);
  return { token: bytes.toString("base64url"), hash: createHash("sha256").update(bytes).digest("hex") };
}
export const hashOf = (token: string): string => createHash("sha256").update(Buffer.from(token, "base64url")).digest("hex");

export const envelopeOf = (size = 120): string => randomBytes(size).toString("base64url");
export const inDays = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString();

export type Family = { uid: string; principal: string; familyId: string; first: TestToken; envelope: string; absoluteExpiresAt: string };

/** Register a family through the public route with a 24 h cookie and return what the Admin would hold. */
export async function registerFamily(server: TestApp["server"], overrides: { uid?: string; absoluteExpiresAt?: string; envelope?: string } = {}): Promise<Family> {
  const uid = overrides.uid ?? newUid();
  const first = newToken();
  const familyId = randomUUID();
  const envelope = overrides.envelope ?? envelopeOf();
  const absoluteExpiresAt = overrides.absoluteExpiresAt ?? inDays(14);
  const res = await request(server).post("/v1/me/admin-refresh-families").set(cookie(uid)).send({ familyId, tokenHash: first.hash, envelope, absoluteExpiresAt });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { uid, principal: demoPrincipal(uid), familyId, first, envelope, absoluteExpiresAt };
}

export const rotate = (server: TestApp["server"], token: string, successorHash: string, key: string = INTERNAL_KEY) =>
  request(server).post("/v1/internal/admin-refresh/rotate").set(internal(key)).send({ token, successorHash });

/** A successor chain step: a fresh token whose hash is sent as the successor. */
export const nextToken = (): TestToken => newToken();

/** Remove every family of these principals (tokens cascade) and the refresh_reuse audit rows aimed at them. */
export async function cleanFamilies(sql: pg.Pool, principals: readonly string[]): Promise<void> {
  await sql.query("DELETE FROM admin_refresh_families WHERE principal = ANY($1::text[])", [principals]);
  await frozenDelete(sql, "admin_audit", "target = ANY($1::text[]) AND actor = 'system:admin-refresh'", [principals]);
}
