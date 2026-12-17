import { createHash, createPrivateKey } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Global, Logger, Module } from "@nestjs/common";
import { importPKCS8 } from "jose";
import { parse as parseConnectionString } from "pg-connection-string";
import { z } from "zod";
import { accountPrincipalFor } from "../accounts/account-principal.js";
import { EMULATOR_PROJECT_ID, emulatorTokensAllowed } from "../auth/firebase.js";
import { databaseNameOf, devDatabaseRefusal } from "./dev-database.js";

export const APP_CONFIG = Symbol("APP_CONFIG");

export type AppEnv = "local" | "test" | "production";

export type AppConfig = {
  appEnv: AppEnv;
  databaseUrl: string;
  firebaseProjectId: string;
  /** Unsigned Auth Emulator tokens accepted. True only for exactly demo-airplane-games. */
  emulatorTokens: boolean;
  /**
   * FIREBASE_ANONYMOUS_PLAYERS (docs/plans/guest-callsign.md G1): Firebase Anonymous guests are accepted as players. Off (the
   * default) = an anonymous token is 401. On for local and hosted dev (the only Firebase project is dev only, ruling 2026-11-26).
   */
  anonymousPlayers: boolean;
  /**
   * DEALT_PICKS_REQUIRED (docs/plans/dealt-picks.md G4): a result on a dealt Military Round must carry `picks`. Off (the default) = a
   * v1-only body still banks on the client's facts. Turning it on hosted dev or prod needs the user's sign-off (G5).
   */
  dealtPicksRequired: boolean;
  /** GUEST_CREATE_PER_IP_PER_HOUR (G3): new guest players `PUT /v1/me` may create per client IP (IPv6: per /64) per hour. */
  guestCreatePerIpPerHour: number;
  port: number;
  /** Interface to listen on. Loopback by default; a deployment must opt in to anything wider. */
  host: string;
  /** Maximum pg pool connections. */
  dbPoolMax: number;
  /** Size of the rate limiter's own pool (used when rateLimitStore is postgres). */
  rateLimitPoolMax: number;
  /** TLS to Postgres. verify-full checks the certificate chain and hostname; require encrypts only. */
  databaseSsl: DatabaseSsl;
  /** PEM bundle trusted for the Postgres server certificate (verify-full only). Undefined = system roots. */
  databaseCaCert: string | undefined;
  /** Express `trust proxy`: false (use the socket address) or how many proxy hops to trust. */
  trustProxy: false | number;
  /** Total SIGTERM budget: pre-stop wait plus draining in-flight requests, then the process exits anyway. */
  shutdownDrainMs: number;
  /** Part of that budget spent serving /ready as 503 before the listener closes, so load balancers notice. */
  shutdownPrestopMs: number;
  /** Requests per minute per verified principal, and per client IP on public routes. */
  rateLimitAuthPerMin: number;
  rateLimitPublicPerMin: number;
  /** Where rate-limit counters live: postgres = shared by every instance (default), memory = per process. */
  rateLimitStore: RateLimitStoreKind;
  /** Lowest accepted X-Client-Version build number. Undefined = the gate is off. */
  minClientBuild: number | undefined;
  /** Where admin-uploaded files go: none = refuse (503), memory = process-local (local/test only), bunny = Bunny Storage. */
  blobStore: BlobStoreKind;
  /** Store-receipt verifier for purchases (docs/plans/purchases.md). `fake` only outside production and on a test or demo- project. */
  storeVerifier: StoreVerifierKind;
  /** Present only with STORE_VERIFIER=stores and every APPLE_* setting given. Holds a private key: never log or echo it. */
  apple: AppleStoreConfig | undefined;
  /** Present only with STORE_VERIFIER=stores and every GOOGLE_PLAY_* setting given. Holds a private key: never log or echo it. */
  google: GoogleStoreConfig | undefined;
  /** STORE_NOTIFICATIONS: `off` makes the store notification routes answer 503 and skips the catch-up sweeps (the acknowledge sweeper stays on). */
  storeNotifications: StoreNotificationsMode;
  /**
   * LEVELPLAY_REWARDS / LEVELPLAY_PRIVATE_KEY_FILE (docs/plans/rewarded-ad-hint.md, T32). `enabled` false (the default) makes the callback
   * route answer 503 (a backend ingest pause, not the monetization switch; Unity's Remote Config flag still hides the UI). `key` is
   * the LevelPlay private key, trimmed: a secret, never logged or echoed. Enabled always has a key.
   */
  levelPlay: { enabled: boolean; key: string | undefined };
  /** Present only when blobStore is "bunny". The password is a secret: never log or echo it. */
  bunny: BunnyConfig | undefined;
  /** Present only when both BUNNY_CDN_* settings are given; without it image previews carry `url: null` (reason `cdn_not_configured`). */
  cdn: CdnConfig | undefined;
  /** Present only when every UGS_* setting is given: the one-way progress mirror to Unity Gaming Services. */
  ugs: UgsConfig | undefined;
  /**
   * Firebase Authentication admin access, used only to mark an account's email verified when `admin` is granted (ADR-0002
   * follow-up 2026-11-19). A service-account key for a real project, or the Auth Emulator for a demo- project. Undefined = not
   * configured: admin grants answer 503. The service-account form holds a private key: never log or echo it.
   */
  firebaseAdmin?: FirebaseAdminConfig | undefined;
  /**
   * `firebase:<FIREBASE_PROJECT_ID>:<DEMO_ACCOUNT_UID>` of the shared demo account (a password handed to testers), or undefined
   * when none is configured. It can never hold `photographer` or `admin` (ADR-0002 follow-up, incident 2026-11-04). Not a secret,
   * but nothing needs it in logs.
   */
  demoPrincipal?: string | undefined;
  /**
   * DEV_DEMO_WAIVER=dev-demo (docs/plans/dev-licence-waiver.md): a photo may go live without a licence name and a Plane of the Day
   * item without a factual source. Startup is refused unless the database name ends _dev, or APP_ENV=test with a demo- project; a
   * name ending _prod is refused always. Undefined = off (production behaviour).
   */
  devDemoWaiver?: "dev-demo" | undefined;
  /** Swagger UI served at /docs (local only; src/platform/api-docs.ts). */
  apiDocs: boolean;
  /**
   * DEAL_FROM_ITEMS (docs/plans/code-search.md section G): modules whose Trips are dealt from approved `content_items` at open. Dev
   * only (releases cannot deliver yet); `code-search`, `atc-match` and `call-sign-match` (docs/plans/server-dealt-matching.md), and `airport-spotter` (docs/plans/server-dealt-airport-spotter.md; photographed items only; needs the CDN pair, which production already requires). Empty = off, the default everywhere, production included.
   */
  dealFromItems: readonly DealFromItemsModule[];
  /**
   * DEAL_FROM_RELEASES (docs/plans/server-dealt-trips.md D-5, F12): modules whose Trips are dealt from their ACTIVE content release at
   * open. Dev only until Unity ships the server deck path; only `aircraft-identifier-military`. Empty = off, the default everywhere.
   */
  dealFromReleases: readonly DealFromReleasesModule[];
  /**
   * RELEASE_DELIVERY_SINCE: an ISO instant, required with DEAL_FROM_RELEASES. Only an activation row created at or after it counts
   * (R3: activations made before delivery was switched on are never honoured). Undefined when delivery is off.
   */
  releaseDeliverySince: Date | undefined;
  /**
   * MEDIA_PENDING_CAP_PER_ACCOUNT (docs/plans/self-serve-photographer.md S7): the most items a non-admin owner may have that are
   * `unverified` and not `declined`; a new upload over it is 429 `submission_limit`. Admins and media:import are exempt.
   */
  mediaPendingCapPerAccount: number;
  /**
   * MEDIA_ERASURE_RETENTION_DAYS (docs/plans/account-deletion-photographer-data.md): days a deleted account's unpublished photo data is kept
   * before the hourly sweep erases it. 0 = the next sweep. Undefined (unset) = hold: nothing is erased.
   */
  mediaErasureRetentionDays: number | undefined;
  /**
   * SHA-256 of the key in ADMIN_REFRESH_INTERNAL_KEY_FILE (docs/plans/admin-session-refresh.md R6): the shared secret the Admin sends as
   * `X-Internal-Key` to the loopback-only /v1/internal routes. Only the digest is kept, never the key. Undefined = the internal routes
   * answer 404 always.
   */
  adminRefreshInternalKeyDigest?: Buffer | undefined;
  /** Outgoing mail for the website contact form (docs/plans/contact-form.md). Present only when host, user, password file and from are all set. */
  smtp: SmtpConfig | undefined;
  /** Where contact messages go. */
  contactTo: string;
  /** Contact submissions counted per client IP bucket per hour; over it is 429 rate_limited. */
  contactPerIpPerHour: number;
  /** Contact submissions counted across all visitors per hour. */
  contactGlobalPerHour: number;
  /**
   * Community forum (docs/plans/community-forum.md T43). `participationOpen` is FORUM_PARTICIPATION=on (default off): while off, members' comment, like
   * and report routes answer 403 forum_closed (admins may still post); the other values are the per-account hourly and daily limits (F-2 ASSUMPTION).
   */
  forum: { participationOpen: boolean; commentsPerHour: number; commentsPerDay: number; reportsPerHour: number; likesPerHour: number };
};

export type SmtpConfig = {
  host: string;
  port: number;
  /** starttls = plain connect then STARTTLS (587); tls = implicit TLS (465). */
  security: "starttls" | "tls";
  user: string;
  /** A secret: never log or echo it. */
  password: string;
  from: string;
};

/** The shortest internal key accepted, in bytes after trimming (`head -c 32 /dev/urandom | base64` gives 44 characters). */
export const MIN_INTERNAL_KEY_BYTES = 32;

export type DealFromItemsModule = "code-search" | "atc-match" | "call-sign-match" | "airport-spotter";
export const DEAL_FROM_ITEMS_MODULES: readonly DealFromItemsModule[] = ["code-search", "atc-match", "call-sign-match", "airport-spotter"];

export type DealFromReleasesModule = "aircraft-identifier-military";
export const DEAL_FROM_RELEASES_MODULES: readonly DealFromReleasesModule[] = ["aircraft-identifier-military"];

export type AppleStoreConfig = {
  bundleId: string;
  /** App Store Connect In-App Purchase key id (10 upper-case letters or digits). */
  keyId: string;
  issuerId: string;
  /** Numeric Apple id of the app (App Store Connect); the production verifier needs it in every APP_ENV. */
  appAppleId: number;
  /** PKCS#8 PEM of the .p8 key (ES256). A secret. */
  privateKeyPem: string;
};

export type StoreNotificationsMode = "on" | "off";

export type GoogleStoreConfig = {
  packageName: string;
  /** Real-time developer notifications: the push subscription's OIDC audience and service account. Neither is a secret. Both or neither. */
  pubsub?: { audience: string; serviceAccount: string };
  /** Service-account email (not a secret; it is logged at start-up). */
  clientEmail: string;
  privateKeyId: string;
  /** PKCS#8 PEM of the service-account key (RS256). A secret. */
  privateKeyPem: string;
};

export type FirebaseAdminConfig =
  | {
      kind: "service_account";
      /** Always FIREBASE_PROJECT_ID (the key's project_id must match it). */
      projectId: string;
      /** Service-account email (not a secret). */
      clientEmail: string;
      privateKeyId: string;
      /** PKCS#8 PEM of the service-account key (RS256). A secret. */
      privateKeyPem: string;
    }
  | {
      kind: "emulator";
      /** Always a demo- FIREBASE_PROJECT_ID. */
      projectId: string;
      /** Loopback `host:port` of the Firebase Auth Emulator. */
      host: string;
    };

export type UgsConfig = {
  projectId: string;
  environmentId: string;
  /** Service account key id (Basic auth user). */
  serviceAccountKeyId: string;
  /** Service account secret (Basic auth password): never log or echo it. */
  serviceAccountSecret: string;
  /** Player Auth OIDC provider id (for example oidc-firebase) the Firebase link is proven against. */
  oidcProvider: string;
  /** Mirror writes per minute (token bucket). UGS admin APIs allow about 33/min sustained per project and IP. */
  mirrorMaxPerMin: number;
  /** Least seconds between two Cloud Save copy writes for one player (C3); 0 disables the delay. Deletions are never delayed. */
  mirrorMinIntervalSec: number;
};

export type RateLimitStoreKind = "postgres" | "memory";

export type BlobStoreKind = "none" | "memory" | "bunny";
/** Which store-receipt verifier POST /v1/purchases uses. `none` answers 503 store_unavailable; `fake` is the deterministic test double (never in production). */
export type StoreVerifierKind = "none" | "fake" | "stores";

export type BunnyConfig = {
  zone: string;
  password: string;
  /** Bunny Storage region code; the S3 endpoint is https://<region>-s3.storage.bunnycdn.com. */
  region: BunnyRegion;
  /** Key prefix inside the (shared) zone, always ending in "/". */
  prefix: string;
};

export type CdnConfig = {
  /** Plain hostname of the token-protected pull zone, for example `name.b-cdn.net`. */
  host: string;
  /** Bunny advanced token authentication security key. A secret: never log or echo it. */
  tokenKey: string;
};

export const BUNNY_REGIONS = ["de", "ny", "la", "sg", "syd", "uk", "se", "jh"] as const;
export type BunnyRegion = (typeof BUNNY_REGIONS)[number];

export type DatabaseSsl = "disable" | "require" | "verify-full";

/** Optional env integer: unset or empty means "not set". */
const optionalInt = (min: number, max: number) =>
  z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.coerce.number().int().min(min).max(max).optional(),
  );

/** "false" (or unset) or a proxy hop count. `true` and address lists are refused: trusting every hop lets a client spoof its IP. */
const trustProxySchema = z
  .string()
  .trim()
  .regex(/^(false|[1-9]\d?)$/)
  .transform((value): false | number => (value === "false" ? false : Number(value)));

/**
 * Connection string parameters that would override DATABASE_SSL, because pg lets the connection string
 * win. Parsed with the same parser pg uses, which also accepts forms `new URL()` rejects (for example an
 * empty host, `postgres://u:p@/db?host=h&sslmode=disable`). Fails closed: unparseable counts as set.
 */
const URL_SSL_PARAMS = ["ssl", "sslmode", "sslcert", "sslkey", "sslrootcert", "sslnegotiation", "uselibpqcompat"];

function databaseUrlSetsSsl(databaseUrl: string): boolean {
  try {
    const parsed = parseConnectionString(databaseUrl) as Record<string, unknown>;
    return URL_SSL_PARAMS.some((name) => name in parsed);
  } catch {
    return true;
  }
}

/** Trimmed env string where unset and empty mean "not set". */
const optionalText = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z.string().trim().optional(),
);

/** Ids that end up in UGS URL paths: restricted so nothing can alter the path. */
const UGS_ID = /^[A-Za-z0-9-]{1,64}$/;
const UGS_OIDC_PROVIDER = /^oidc-[a-z0-9_-]{1,15}$/;
/** Basic auth is `keyId:secret`, so the key id can contain neither a colon nor whitespace. */
const UGS_KEY_ID = /^[^\s:]{1,128}$/;

/** Same zone-name rule as the website's Bunny client. */
const BUNNY_ZONE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Relative key prefix: lowercase segments joined and ended by "/", so no leading "/", no "//", no "..". */
const BUNNY_PREFIX = /^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*\/$/;

/** Plain lower-case hostname (no scheme, port, path or userinfo), the shape the CDN link signer accepts. */
const CDN_HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** The security key is a printable token without whitespace; Bunny's are 36-character GUIDs, so 16 is a floor, not a format. */
const CDN_TOKEN_KEY = /^[!-~]{16,256}$/;

/** A forum rate-limit setting: a bounded integer, blank counts as unset (F-2 ASSUMPTION defaults). */
const forumLimit = (fallback: number) =>
  z.preprocess((value) => (typeof value === "string" && value.trim() === "" ? undefined : value), z.coerce.number().int().min(1).max(10_000).default(fallback));

/** Plain address: no whitespace, control characters, quotes, commas or angle brackets; one @. */
const EMAIL_SHAPE = /^[^\s\p{Cc}\p{Cf}"',<>@]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/u;

const envSchema = z.object({
  /** Comma list of modules dealt from content items at Trip open. code-search, atc-match, call-sign-match, airport-spotter; any other entry refuses to boot. Default empty = off. */
  DEAL_FROM_ITEMS: optionalText,
  /** Comma list of modules dealt from their active content release at Trip open. Only aircraft-identifier-military. Default empty = off. */
  DEAL_FROM_RELEASES: optionalText,
  /** ISO instant (with a zone); required with DEAL_FROM_RELEASES. Only activations created at or after it are delivered. */
  RELEASE_DELIVERY_SINCE: optionalText,
  /** Where this process runs. Required, so a deployment can never fall back to local behaviour. */
  APP_ENV: z.enum(["local", "test", "production"]),
  DATABASE_URL: z.string().min(1),
  FIREBASE_PROJECT_ID: z.string().trim().min(1),
  /** "true" accepts unsigned Auth Emulator tokens, and only for demo-airplane-games. Local only. */
  ALLOW_EMULATOR_TOKENS: z.string().optional(),
  /** "true" accepts Firebase Anonymous guests as players (G1). Unset, empty or "false" = off. Allowed in every APP_ENV. */
  FIREBASE_ANONYMOUS_PLAYERS: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : typeof value === "string" ? value.trim() : value),
    z.enum(["true", "false"]).optional(),
  ),
  /** "true" requires `picks` on a dealt Military result (G4). Unset, empty or "false" = off. */
  DEALT_PICKS_REQUIRED: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : typeof value === "string" ? value.trim() : value),
    z.enum(["true", "false"]).optional(),
  ),
  /** New guests per client IP per hour (G3). Blank = default 20 (ASSUMPTION, docs/plans/guest-callsign.md). */
  GUEST_CREATE_PER_IP_PER_HOUR: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.coerce.number().int().min(1).max(100_000).default(20),
  ),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  HOST: z.string().trim().min(1).default("127.0.0.1"),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  RATE_LIMIT_POOL_MAX: z.coerce.number().int().min(1).max(10).default(3),
  /** Default depends on APP_ENV (verify-full in production), so it is applied after parsing. */
  DATABASE_SSL: z.enum(["disable", "require", "verify-full"]).optional(),
  /** PEM text. Literal backslash-n sequences are accepted for platforms that cannot hold multi-line values. */
  DATABASE_CA_CERT: z.string().trim().optional(),
  TRUST_PROXY: trustProxySchema.default(false),
  SHUTDOWN_DRAIN_MS: z.coerce.number().int().min(1000).max(120_000).default(10_000),
  /** Default depends on APP_ENV (5 s in production), so it is applied after parsing. */
  SHUTDOWN_PRESTOP_MS: optionalInt(0, 60_000),
  RATE_LIMIT_AUTH_PER_MIN: z.coerce.number().int().min(1).max(100_000).default(120),
  RATE_LIMIT_PUBLIC_PER_MIN: z.coerce.number().int().min(1).max(100_000).default(60),
  /** postgres (default, correct with several instances) or memory (one instance only). */
  RATE_LIMIT_STORE: z.enum(["postgres", "memory"]).default("postgres"),
  MIN_CLIENT_BUILD: optionalInt(1, 999_999_999),
  /** Default depends on APP_ENV (memory locally, none in production), so it is applied after parsing. */
  BLOB_STORE: z.enum(["none", "memory", "bunny"]).optional(),
  /** Swagger UI at /docs (src/platform/api-docs.ts). Default depends on APP_ENV and HOST, so it is applied after parsing. */
  API_DOCS: z.enum(["true", "false"]).optional(),
  /** none (default: purchases answer 503) | fake (deterministic test double; refused in production and unless FIREBASE_PROJECT_ID starts with demo-) | stores (Apple and/or Google). */
  STORE_VERIFIER: z.enum(["none", "fake", "stores"]).default("none"),
  /** Production with stores: the stores that must be live (comma list of apple, google), matching the configured ones. */
  STORE_ENABLED: optionalText,
  APPLE_BUNDLE_ID: optionalText,
  APPLE_IAP_KEY_ID: optionalText,
  APPLE_IAP_ISSUER_ID: optionalText,
  APPLE_APP_APPLE_ID: optionalText,
  APPLE_IAP_KEY_FILE: optionalText,
  APPLE_IAP_KEY: optionalText,
  GOOGLE_PLAY_PACKAGE_NAME: optionalText,
  GOOGLE_PLAY_SERVICE_ACCOUNT_FILE: optionalText,
  GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: optionalText,
  /** Pub/Sub push (docs/plans/store-lifecycle.md): both or neither, only with STORE_VERIFIER=stores and Google configured. */
  GOOGLE_PUBSUB_AUDIENCE: optionalText,
  GOOGLE_PUBSUB_PUSH_SERVICE_ACCOUNT: optionalText,
  /** on (default) | off: the kill switch of the Apple and Google notification routes. */
  STORE_NOTIFICATIONS: z.enum(["on", "off"]).default("on"),
  /** on | off (default off): the LevelPlay rewarded-ad callback (docs/plans/rewarded-ad-hint.md). Off answers 503 and LevelPlay retries for about 8 days. */
  LEVELPLAY_REWARDS: z.enum(["on", "off"]).default("off"),
  /** Path to the file holding the LevelPlay private key (one per environment). Read like the store keys; never inline. */
  LEVELPLAY_PRIVATE_KEY_FILE: optionalText,
  /** on | off (default off): the community forum launch gate (docs/plans/community-forum.md B-1). Strict: anything else fails at startup. */
  FORUM_PARTICIPATION: z.enum(["on", "off"]).default("off"),
  FORUM_COMMENTS_PER_HOUR: forumLimit(6),
  FORUM_COMMENTS_PER_DAY: forumLimit(30),
  FORUM_REPORTS_PER_HOUR: forumLimit(20),
  FORUM_LIKES_PER_HOUR: forumLimit(300),
  BUNNY_STORAGE_ZONE: z.string().trim().optional(),
  /** Not trimmed: a password is used byte for byte. Blank (whitespace only) counts as unset. */
  BUNNY_STORAGE_PASSWORD: z.string().optional(),
  /** Defaults (de, backend/) are applied only for BLOB_STORE=bunny, so "was it set at all" stays visible. */
  BUNNY_STORAGE_REGION: z.enum(BUNNY_REGIONS).optional(),
  BUNNY_STORAGE_PREFIX: z.string().trim().optional(),
  /** Pull zone hostname and token key for signed image links: both or neither (docs/adr/ADR-0001). Blank counts as unset. */
  BUNNY_CDN_HOST: optionalText,
  BUNNY_CDN_TOKEN_KEY: optionalText,
  /** UGS progress mirror: all-or-none (UGS_MIRROR_MAX_PER_MIN and UGS_MIRROR_MIN_INTERVAL_SEC are optional with defaults). */
  UGS_PROJECT_ID: optionalText,
  UGS_ENVIRONMENT_ID: optionalText,
  UGS_SERVICE_ACCOUNT_KEY_ID: optionalText,
  UGS_SERVICE_ACCOUNT_SECRET: optionalText,
  UGS_OIDC_PROVIDER: optionalText,
  UGS_MIRROR_MAX_PER_MIN: optionalInt(1, 33),
  UGS_MIRROR_MIN_INTERVAL_SEC: optionalInt(0, 3600),
  /**
   * Firebase admin access for the admin grant (ADR-0002 follow-up 2026-11-19): path to a service-account JSON key of
   * FIREBASE_PROJECT_ID with the Firebase Authentication Admin role. Read like the store keys (outside the repo, or its git-ignored
   * secrets/ folder when not in production). Refused with a demo- project.
   */
  FIREBASE_ADMIN_SERVICE_ACCOUNT_FILE: optionalText,
  /** Firebase Auth Emulator `host:port` (loopback only) for the admin grant with a demo- project. Refused in production. */
  FIREBASE_AUTH_EMULATOR_HOST: optionalText,
  /** Firebase uid of the website's shared demo account. Optional; when set, that account can never hold photographer/admin. */
  DEMO_ACCOUNT_UID: optionalText,
  /** Dev database only: waive the photo licence name and the Plane of the Day factual source. Empty = unset; the only value is dev-demo. */
  DEV_DEMO_WAIVER: z.preprocess((value) => (typeof value === "string" && value.trim() === "" ? undefined : value), z.literal("dev-demo").optional()),
  /** Most photos one non-admin account may have waiting for review (unverified, not declined). Blank = default 20. */
  MEDIA_PENDING_CAP_PER_ACCOUNT: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.coerce.number().int().min(1).max(1000).default(20),
  ),
  /** Days to keep a deleted account's unpublished photo submissions before erasing them (0-3650). Unset = keep them, erase nothing. */
  MEDIA_ERASURE_RETENTION_DAYS: optionalInt(0, 3650),
  /** Path to the file holding the per-environment internal key of the Admin's refresh routes (R6). Read like the store keys. Unset = routes always 404. */
  ADMIN_REFRESH_INTERNAL_KEY_FILE: optionalText,
  /** Contact form mail (docs/plans/contact-form.md): host, user, password file and from are all-or-none. */
  SMTP_HOST: optionalText,
  SMTP_PORT: z.preprocess((value) => (typeof value === "string" && value.trim() === "" ? undefined : value), z.coerce.number().int().min(1).max(65_535).default(587)),
  SMTP_SECURITY: z.preprocess((value) => (typeof value === "string" && value.trim() === "" ? undefined : value), z.enum(["starttls", "tls"]).default("starttls")),
  SMTP_USER: optionalText,
  SMTP_PASSWORD_FILE: optionalText,
  SMTP_FROM: optionalText,
  CONTACT_TO: z.preprocess((value) => (typeof value === "string" && value.trim() === "" ? undefined : value), z.string().trim().regex(EMAIL_SHAPE).default("atc@playairplanegames.com")),
  CONTACT_PER_IP_PER_HOUR: z.preprocess((value) => (typeof value === "string" && value.trim() === "" ? undefined : value), z.coerce.number().int().min(1).max(1000).default(5)),
  CONTACT_GLOBAL_PER_HOUR: z.preprocess((value) => (typeof value === "string" && value.trim() === "" ? undefined : value), z.coerce.number().int().min(1).max(100_000).default(200)),
});

/** Parse the environment once. Fails fast, naming the bad variables but never their values. */
export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))];
    throw new Error(`Invalid environment configuration: ${names.join(", ")}`);
  }
  const {
    APP_ENV,
    DATABASE_URL,
    FIREBASE_PROJECT_ID,
    ALLOW_EMULATOR_TOKENS,
    FIREBASE_ANONYMOUS_PLAYERS,
    DEALT_PICKS_REQUIRED,
    GUEST_CREATE_PER_IP_PER_HOUR,
    PORT,
    HOST,
    DB_POOL_MAX,
    RATE_LIMIT_POOL_MAX,
    DATABASE_CA_CERT,
    TRUST_PROXY,
    SHUTDOWN_DRAIN_MS,
    SHUTDOWN_PRESTOP_MS,
    RATE_LIMIT_AUTH_PER_MIN,
    RATE_LIMIT_PUBLIC_PER_MIN,
    RATE_LIMIT_STORE,
    MIN_CLIENT_BUILD,
    STORE_VERIFIER,
    BUNNY_STORAGE_ZONE,
    BUNNY_STORAGE_PASSWORD,
    BUNNY_STORAGE_REGION,
    BUNNY_STORAGE_PREFIX,
    BUNNY_CDN_HOST,
    BUNNY_CDN_TOKEN_KEY,
    UGS_PROJECT_ID,
    UGS_ENVIRONMENT_ID,
    UGS_SERVICE_ACCOUNT_KEY_ID,
    UGS_SERVICE_ACCOUNT_SECRET,
    UGS_OIDC_PROVIDER,
    UGS_MIRROR_MAX_PER_MIN,
    UGS_MIRROR_MIN_INTERVAL_SEC,
    DEMO_ACCOUNT_UID,
    DEV_DEMO_WAIVER,
    MEDIA_PENDING_CAP_PER_ACCOUNT,
    MEDIA_ERASURE_RETENTION_DAYS,
    DEAL_FROM_ITEMS,
    DEAL_FROM_RELEASES,
    RELEASE_DELIVERY_SINCE,
    API_DOCS,
    FIREBASE_ADMIN_SERVICE_ACCOUNT_FILE,
    FIREBASE_AUTH_EMULATOR_HOST,
    ADMIN_REFRESH_INTERNAL_KEY_FILE,
    SMTP_HOST,
    SMTP_PORT,
    SMTP_SECURITY,
    SMTP_USER,
    SMTP_PASSWORD_FILE,
    SMTP_FROM,
    CONTACT_TO,
    CONTACT_PER_IP_PER_HOUR,
    CONTACT_GLOBAL_PER_HOUR,
  } = parsed.data;
  const databaseSsl: DatabaseSsl = parsed.data.DATABASE_SSL ?? (APP_ENV === "production" ? "verify-full" : "disable");
  const caCert = DATABASE_CA_CERT ? DATABASE_CA_CERT.replace(/\\n/g, "\n") : undefined;
  const prestopMs = SHUTDOWN_PRESTOP_MS ?? (APP_ENV === "production" ? 5000 : 0);
  if (prestopMs >= SHUTDOWN_DRAIN_MS) {
    throw new Error("Invalid environment configuration: SHUTDOWN_PRESTOP_MS must be less than SHUTDOWN_DRAIN_MS");
  }
  if (databaseUrlSetsSsl(DATABASE_URL)) {
    throw new Error("Invalid environment configuration: DATABASE_URL must not set ssl options; use DATABASE_SSL");
  }
  if (caCert !== undefined) {
    if (databaseSsl !== "verify-full") {
      throw new Error("Invalid environment configuration: DATABASE_CA_CERT needs DATABASE_SSL=verify-full");
    }
    if (!caCert.includes("-----BEGIN CERTIFICATE-----")) {
      throw new Error("Invalid environment configuration: DATABASE_CA_CERT is not PEM");
    }
  }
  if (APP_ENV === "production") {
    // Only verify-full: a private CA is covered by DATABASE_CA_CERT, so there is no reason to skip verification.
    if (databaseSsl !== "verify-full") {
      throw new Error("Invalid environment configuration: DATABASE_SSL must be verify-full when APP_ENV=production");
    }
    // Names only, never values. Production must verify real signatures against the real project.
    if (ALLOW_EMULATOR_TOKENS?.trim().toLowerCase() === "true") {
      throw new Error("Invalid environment configuration: ALLOW_EMULATOR_TOKENS is not allowed when APP_ENV=production");
    }
    if (FIREBASE_PROJECT_ID.startsWith("demo-")) {
      throw new Error("Invalid environment configuration: FIREBASE_PROJECT_ID must not be a demo- project when APP_ENV=production");
    }
  }
  // Guests are limited per client IP (plan G3). Behind the reverse proxy without TRUST_PROXY every guest would share the proxy's address,
  // so one bucket would cap guest sign-ups for the whole world. Deployments (APP_ENV=production) must say how many hops to trust.
  if (APP_ENV === "production" && FIREBASE_ANONYMOUS_PLAYERS === "true" && TRUST_PROXY === false) {
    throw new Error("Invalid environment configuration: FIREBASE_ANONYMOUS_PLAYERS=true with APP_ENV=production needs TRUST_PROXY");
  }
  // Same reasoning for the contact form's per-IP limit: without the proxy setting the whole world would share one bucket. Only when SMTP is on.
  const levelPlay = parseLevelPlayConfig(parsed.data.LEVELPLAY_REWARDS, parsed.data.LEVELPLAY_PRIVATE_KEY_FILE, APP_ENV);
  // The callback's per-IP rate limit needs the real client address; behind the proxy without TRUST_PROXY every call would share one bucket.
  if (APP_ENV === "production" && levelPlay.enabled && TRUST_PROXY === false) {
    throw new Error("Invalid environment configuration: LEVELPLAY_REWARDS=on with APP_ENV=production needs TRUST_PROXY");
  }
  const smtp = parseSmtpConfig({ SMTP_HOST, SMTP_PORT, SMTP_SECURITY, SMTP_USER, SMTP_PASSWORD_FILE, SMTP_FROM }, APP_ENV);
  if (APP_ENV === "production" && smtp !== undefined && TRUST_PROXY === false) {
    throw new Error("Invalid environment configuration: SMTP_HOST with APP_ENV=production needs TRUST_PROXY");
  }
  // The fake verifier accepts any reference that names an "ok" outcome, so it must not run where real money or real accounts exist:
  // never in production, and in every APP_ENV only against a demo- project (same shape as the emulator-token rule). Names only.
  if (STORE_VERIFIER === "fake" && (APP_ENV === "production" || !FIREBASE_PROJECT_ID.startsWith("demo-"))) {
    throw new Error("Invalid environment configuration: STORE_VERIFIER=fake is not allowed in production or with a real FIREBASE_PROJECT_ID");
  }
  // Default on only for a local run bound to loopback. Explicit true in production is for the hosted dev instance only: a database
  // named *_dev (the same guard as DEV_DEMO_WAIVER) and a loopback HOST (behind the proxy). Names the variable only, never the database.
  if (
    APP_ENV === "production" &&
    API_DOCS === "true" &&
    (devDatabaseRefusal(databaseNameOf(DATABASE_URL), true) !== null || !LOOPBACK_HOSTS.has(HOST.toLowerCase()))
  ) {
    throw new Error(
      "Invalid environment configuration: API_DOCS=true with APP_ENV=production is allowed only with a database whose name ends _dev and a loopback HOST",
    );
  }
  const apiDocs = API_DOCS !== undefined ? API_DOCS === "true" : APP_ENV === "local" && LOOPBACK_HOSTS.has(HOST.toLowerCase());
  const { apple, google } = parseStoresConfig(parsed.data, APP_ENV, FIREBASE_PROJECT_ID);
  const blobStore: BlobStoreKind = parsed.data.BLOB_STORE ?? (APP_ENV === "production" ? "none" : "memory");
  if (APP_ENV === "production" && blobStore === "memory") {
    throw new Error("Invalid environment configuration: BLOB_STORE=memory is not allowed when APP_ENV=production");
  }
  let bunny: BunnyConfig | undefined;
  const passwordGiven = (BUNNY_STORAGE_PASSWORD ?? "").trim() !== "";
  if (blobStore !== "bunny") {
    // A half-configured Bunny store is a mistake worth failing on, not silently ignoring. Names only.
    const stray = [
      ...(BUNNY_STORAGE_ZONE ? ["BUNNY_STORAGE_ZONE"] : []),
      ...(passwordGiven ? ["BUNNY_STORAGE_PASSWORD"] : []),
      ...(BUNNY_STORAGE_REGION !== undefined ? ["BUNNY_STORAGE_REGION"] : []),
      ...(BUNNY_STORAGE_PREFIX ? ["BUNNY_STORAGE_PREFIX"] : []),
    ];
    if (stray.length > 0) {
      throw new Error(`Invalid environment configuration: ${stray.join(", ")} set but BLOB_STORE is not bunny`);
    }
  } else {
    // Names only, never values: the password must not appear in any error.
    const missing = [
      ...(BUNNY_STORAGE_ZONE ? [] : ["BUNNY_STORAGE_ZONE"]),
      ...(passwordGiven ? [] : ["BUNNY_STORAGE_PASSWORD"]),
    ];
    if (missing.length > 0) {
      throw new Error(`Invalid environment configuration: ${missing.join(", ")} required when BLOB_STORE=bunny`);
    }
    if (!BUNNY_ZONE.test(BUNNY_STORAGE_ZONE ?? "")) {
      throw new Error("Invalid environment configuration: BUNNY_STORAGE_ZONE");
    }
    const prefix = BUNNY_STORAGE_PREFIX || "backend/";
    if (!BUNNY_PREFIX.test(prefix)) {
      throw new Error(
        "Invalid environment configuration: BUNNY_STORAGE_PREFIX must be lowercase [a-z0-9_-] segments ending in /",
      );
    }
    bunny = {
      zone: BUNNY_STORAGE_ZONE ?? "",
      password: BUNNY_STORAGE_PASSWORD ?? "",
      region: BUNNY_STORAGE_REGION ?? "de",
      prefix,
    };
  }
  // Both or neither, in every environment: signing needs the pair, and without it previews say so (no 500). Production
  // requires both, so published images never silently ship with url null. Names only.
  let cdn: CdnConfig | undefined;
  if (APP_ENV === "production" && BUNNY_CDN_HOST === undefined && BUNNY_CDN_TOKEN_KEY === undefined) {
    throw new Error("Invalid environment configuration: BUNNY_CDN_HOST, BUNNY_CDN_TOKEN_KEY required when APP_ENV=production");
  }
  if ((BUNNY_CDN_HOST === undefined) !== (BUNNY_CDN_TOKEN_KEY === undefined)) {
    const missing = BUNNY_CDN_HOST === undefined ? "BUNNY_CDN_HOST" : "BUNNY_CDN_TOKEN_KEY";
    throw new Error(`Invalid environment configuration: ${missing} required when the other BUNNY_CDN_* setting is given`);
  }
  if (BUNNY_CDN_HOST !== undefined && BUNNY_CDN_TOKEN_KEY !== undefined) {
    const bad = [...(CDN_HOST.test(BUNNY_CDN_HOST) ? [] : ["BUNNY_CDN_HOST"]), ...(CDN_TOKEN_KEY.test(BUNNY_CDN_TOKEN_KEY) ? [] : ["BUNNY_CDN_TOKEN_KEY"])];
    if (bad.length > 0) throw new Error(`Invalid environment configuration: ${bad.join(", ")}`);
    cdn = { host: BUNNY_CDN_HOST, tokenKey: BUNNY_CDN_TOKEN_KEY };
  }
  // The signer's path allow-list (src/platform/cdn-signer.ts) is /backend/content/photos/..., i.e. tied to the default storage
  // prefix: with another prefix the files would be stored where signed links do not point.
  if (cdn !== undefined && bunny !== undefined && bunny.prefix !== "backend/") {
    throw new Error("Invalid environment configuration: BUNNY_STORAGE_PREFIX must be backend/ when BUNNY_CDN_* is configured");
  }
  const ugs = parseUgsConfig({
    UGS_PROJECT_ID,
    UGS_ENVIRONMENT_ID,
    UGS_SERVICE_ACCOUNT_KEY_ID,
    UGS_SERVICE_ACCOUNT_SECRET,
    UGS_OIDC_PROVIDER,
    UGS_MIRROR_MAX_PER_MIN,
    UGS_MIRROR_MIN_INTERVAL_SEC,
  });
  // UGS settings point at a real project: a demo player must never write a copy there. Tests use fake settings and a
  // stubbed fetcher, and vitest.e2e.config.ts drops any real ones read from .env. Names only.
  if (ugs !== undefined && APP_ENV !== "test" && FIREBASE_PROJECT_ID.startsWith("demo-")) {
    throw new Error("Invalid environment configuration: UGS_* settings are not allowed with a demo- FIREBASE_PROJECT_ID");
  }
  const firebaseAdmin = parseFirebaseAdminConfig(FIREBASE_ADMIN_SERVICE_ACCOUNT_FILE, FIREBASE_AUTH_EMULATOR_HOST, APP_ENV, FIREBASE_PROJECT_ID);
  // Same uid rules as every principal (1-128 characters, no ':' or '/', no control characters). Name only, never the value.
  let demoPrincipal: string | undefined;
  if (DEMO_ACCOUNT_UID !== undefined) {
    demoPrincipal = accountPrincipalFor(DEMO_ACCOUNT_UID, FIREBASE_PROJECT_ID);
    if (demoPrincipal === undefined) throw new Error("Invalid environment configuration: DEMO_ACCOUNT_UID");
  }
  // The waiver may only run against a dev database (name ends _dev) or the test suite (APP_ENV=test with a demo- project); a name
  // ending _prod is refused under every APP_ENV. Name only, never the database name or URL.
  if (DEV_DEMO_WAIVER !== undefined) {
    const testSuite = APP_ENV === "test" && FIREBASE_PROJECT_ID.startsWith("demo-");
    if (devDatabaseRefusal(databaseNameOf(DATABASE_URL), !testSuite) !== null) {
      throw new Error("Invalid environment configuration: DEV_DEMO_WAIVER is allowed only with a database whose name ends _dev (or the test suite)");
    }
  }
  // Names only, never the value. Allowed in every APP_ENV (the hosted dev backend runs production); the production env file leaves it unset.
  const dealFromItems: DealFromItemsModule[] = [];
  for (const entry of (DEAL_FROM_ITEMS === undefined ? [] : DEAL_FROM_ITEMS.split(",")).map((part) => part.trim())) {
    if (!(DEAL_FROM_ITEMS_MODULES as readonly string[]).includes(entry)) {
      throw new Error("Invalid environment configuration: DEAL_FROM_ITEMS");
    }
    if (!dealFromItems.includes(entry as DealFromItemsModule)) dealFromItems.push(entry as DealFromItemsModule);
  }
  // Same pattern as DEAL_FROM_ITEMS: names only, every APP_ENV, de-duplicated. The CDN pair is already required in production above.
  const dealFromReleases: DealFromReleasesModule[] = [];
  for (const entry of (DEAL_FROM_RELEASES === undefined ? [] : DEAL_FROM_RELEASES.split(",")).map((part) => part.trim())) {
    if (!(DEAL_FROM_RELEASES_MODULES as readonly string[]).includes(entry)) {
      throw new Error("Invalid environment configuration: DEAL_FROM_RELEASES");
    }
    if (!dealFromReleases.includes(entry as DealFromReleasesModule)) dealFromReleases.push(entry as DealFromReleasesModule);
  }
  let releaseDeliverySince: Date | undefined;
  if (RELEASE_DELIVERY_SINCE !== undefined) {
    const text = RELEASE_DELIVERY_SINCE.trim();
    const instant = new Date(text);
    // An instant with an explicit zone (Z or an offset), so the value cannot depend on the server's local zone.
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(text) || Number.isNaN(instant.getTime())) {
      throw new Error("Invalid environment configuration: RELEASE_DELIVERY_SINCE");
    }
    releaseDeliverySince = instant;
  }
  if (dealFromReleases.length > 0 && releaseDeliverySince === undefined) {
    throw new Error("Invalid environment configuration: RELEASE_DELIVERY_SINCE required when DEAL_FROM_RELEASES is set");
  }
  return {
    appEnv: APP_ENV,
    databaseUrl: DATABASE_URL,
    firebaseProjectId: FIREBASE_PROJECT_ID,
    emulatorTokens: emulatorTokensAllowed(FIREBASE_PROJECT_ID, ALLOW_EMULATOR_TOKENS),
    anonymousPlayers: FIREBASE_ANONYMOUS_PLAYERS === "true",
    dealtPicksRequired: DEALT_PICKS_REQUIRED === "true",
    guestCreatePerIpPerHour: GUEST_CREATE_PER_IP_PER_HOUR,
    port: PORT,
    host: HOST,
    dbPoolMax: DB_POOL_MAX,
    rateLimitPoolMax: RATE_LIMIT_POOL_MAX,
    databaseSsl,
    databaseCaCert: caCert,
    trustProxy: TRUST_PROXY,
    shutdownDrainMs: SHUTDOWN_DRAIN_MS,
    shutdownPrestopMs: prestopMs,
    rateLimitAuthPerMin: RATE_LIMIT_AUTH_PER_MIN,
    rateLimitPublicPerMin: RATE_LIMIT_PUBLIC_PER_MIN,
    rateLimitStore: RATE_LIMIT_STORE,
    minClientBuild: MIN_CLIENT_BUILD,
    blobStore,
    storeVerifier: STORE_VERIFIER,
    apple,
    google,
    storeNotifications: parsed.data.STORE_NOTIFICATIONS,
    levelPlay,
    bunny,
    cdn,
    ugs,
    firebaseAdmin,
    demoPrincipal,
    devDemoWaiver: DEV_DEMO_WAIVER,
    apiDocs,
    dealFromItems,
    dealFromReleases,
    releaseDeliverySince,
    mediaPendingCapPerAccount: MEDIA_PENDING_CAP_PER_ACCOUNT,
    mediaErasureRetentionDays: MEDIA_ERASURE_RETENTION_DAYS,
    adminRefreshInternalKeyDigest: parseInternalKey(ADMIN_REFRESH_INTERNAL_KEY_FILE, APP_ENV),
    smtp,
    contactTo: CONTACT_TO,
    contactPerIpPerHour: CONTACT_PER_IP_PER_HOUR,
    contactGlobalPerHour: CONTACT_GLOBAL_PER_HOUR,
    forum: {
      participationOpen: parsed.data.FORUM_PARTICIPATION === "on",
      commentsPerHour: parsed.data.FORUM_COMMENTS_PER_HOUR,
      commentsPerDay: parsed.data.FORUM_COMMENTS_PER_DAY,
      reportsPerHour: parsed.data.FORUM_REPORTS_PER_HOUR,
      likesPerHour: parsed.data.FORUM_LIKES_PER_HOUR,
    },
  };
}

/** A LevelPlay key is at least this many characters after trimming; whitespace or control characters inside are refused. */
export const MIN_LEVELPLAY_KEY_CHARS = 16;

/**
 * LEVELPLAY_REWARDS and LEVELPLAY_PRIVATE_KEY_FILE (T32, G2). A key file is validated whenever one is given (even with the switch off): it
 * is read like the other key files (outside the repo), trimmed (a CRLF or trailing newline is dropped), and refused when shorter than
 * MIN_LEVELPLAY_KEY_CHARS or holding whitespace or control characters inside. `on` without a valid key refuses to start (never an open
 * route). Errors name the setting only.
 */
function parseLevelPlayConfig(rewards: "on" | "off", file: string | undefined, appEnv: AppEnv): { enabled: boolean; key: string | undefined } {
  const enabled = rewards === "on";
  if (file === undefined) {
    if (enabled) throw storeConfigError("LEVELPLAY_PRIVATE_KEY_FILE required when LEVELPLAY_REWARDS=on");
    return { enabled, key: undefined };
  }
  const key = readKeyFile("LEVELPLAY_PRIVATE_KEY_FILE", file, appEnv).trim();
  if (key.length < MIN_LEVELPLAY_KEY_CHARS || /[\s\p{Cc}]/u.test(key)) throw storeConfigError("LEVELPLAY_PRIVATE_KEY_FILE");
  return { enabled, key };
}

/** SMTP_*: none set gives undefined; some set fails naming the missing settings only; the password is read from its file and never echoed. */
function parseSmtpConfig(
  env: { SMTP_HOST?: string | undefined; SMTP_PORT: number; SMTP_SECURITY: "starttls" | "tls"; SMTP_USER?: string | undefined; SMTP_PASSWORD_FILE?: string | undefined; SMTP_FROM?: string | undefined },
  appEnv: AppEnv,
): SmtpConfig | undefined {
  const required = { SMTP_HOST: env.SMTP_HOST, SMTP_USER: env.SMTP_USER, SMTP_PASSWORD_FILE: env.SMTP_PASSWORD_FILE, SMTP_FROM: env.SMTP_FROM };
  const missing = Object.entries(required).filter(([, value]) => value === undefined).map(([name]) => name);
  if (missing.length === Object.keys(required).length) return undefined;
  if (missing.length > 0) throw storeConfigError(`${missing.join(", ")} required when another SMTP_* setting is given`);
  const { SMTP_HOST: host, SMTP_USER: user, SMTP_PASSWORD_FILE: file, SMTP_FROM: from } = env;
  if (host === undefined || user === undefined || file === undefined || from === undefined) return undefined; // unreachable, narrows types
  if (!CDN_HOST.test(host.toLowerCase())) throw storeConfigError("SMTP_HOST");
  if (!EMAIL_SHAPE.test(from)) throw storeConfigError("SMTP_FROM");
  if (/[\r\n\0]/.test(user)) throw storeConfigError("SMTP_USER");
  const password = readKeyFile("SMTP_PASSWORD_FILE", file, appEnv).trim();
  if (password === "") throw storeConfigError("SMTP_PASSWORD_FILE");
  return { host, port: env.SMTP_PORT, security: env.SMTP_SECURITY, user, password, from };
}

/**
 * ADMIN_REFRESH_INTERNAL_KEY_FILE (R6): unset gives undefined (routes off); a set path that cannot be read, sits inside the repo, or holds
 * fewer than MIN_INTERNAL_KEY_BYTES bytes of key after trimming stops the start. Errors name the setting only, never the path or content.
 */
function parseInternalKey(file: string | undefined, appEnv: AppEnv): Buffer | undefined {
  if (file === undefined) return undefined;
  const setting = "ADMIN_REFRESH_INTERNAL_KEY_FILE";
  const key = readKeyFile(setting, file, appEnv).trim();
  if (Buffer.byteLength(key, "utf8") < MIN_INTERNAL_KEY_BYTES) throw storeConfigError(`${setting} must hold at least ${MIN_INTERNAL_KEY_BYTES} bytes of key`);
  return createHash("sha256").update(key, "utf8").digest();
}

const STORE_NAMES = ["apple", "google"] as const;
const APPLE_KEY_ID = /^[A-Z0-9]{10}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APPLE_BUNDLE_ID = /^(?=.{3,155}$)[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
const APPLE_APP_APPLE_ID = /^[1-9][0-9]{0,14}$/;
const ANDROID_PACKAGE = /^(?=.{3,255}$)[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;
const SERVICE_ACCOUNT_EMAIL = /^[^\s@:/]{1,100}@[A-Za-z0-9.-]{1,200}$/;
const PRIVATE_KEY_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Name-only error for every store setting problem, so no key content or file content can reach a message. */
function storeConfigError(detail: string): Error {
  return new Error(`Invalid environment configuration: ${detail}`);
}

type StoreEnv = {
  STORE_VERIFIER: StoreVerifierKind;
  STORE_ENABLED?: string | undefined;
  APPLE_BUNDLE_ID?: string | undefined;
  APPLE_IAP_KEY_ID?: string | undefined;
  APPLE_IAP_ISSUER_ID?: string | undefined;
  APPLE_APP_APPLE_ID?: string | undefined;
  APPLE_IAP_KEY_FILE?: string | undefined;
  APPLE_IAP_KEY?: string | undefined;
  GOOGLE_PLAY_PACKAGE_NAME?: string | undefined;
  GOOGLE_PLAY_SERVICE_ACCOUNT_FILE?: string | undefined;
  GOOGLE_PLAY_SERVICE_ACCOUNT_JSON?: string | undefined;
  GOOGLE_PUBSUB_AUDIENCE?: string | undefined;
  GOOGLE_PUBSUB_PUSH_SERVICE_ACCOUNT?: string | undefined;
};

const INSIDE_REPO = "must point outside the working directory";

/** True when `real` is a root itself or below it. A file named `..key.p8` inside a root is inside (only `..` or `../` segments leave). */
export function isInsideAnyRoot(real: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    const rel = relative(root, real);
    const outside = rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel);
    return !outside;
  });
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "localhost"]);

/** docs/openapi.yaml, found from the repo root (not the working directory). */
export function apiDocsSpecPath(): string {
  return join(repoRoot(), "docs", "openapi.yaml");
}

/** The repo root from this module's location (src/config or dist/config, both two levels below it). */
function repoRoot(): string {
  return fileURLToPath(new URL("../../", import.meta.url));
}

/** The one folder inside the repo that may hold a key file for local development (git and Docker both ignore it). */
const LOCAL_KEY_FOLDER = "secrets";

/**
 * True when `real` lies in `<repo>/secrets` and that folder is a plain directory: its path (below the real repo root) is already
 * canonical (so it is not a symlink or junction, and no parent hop leads elsewhere) and `lstat` says directory. `real` is itself a
 * realpath, so a symlink inside the folder that points back into the repo resolves outside the folder and is refused.
 */
function insideLocalKeyFolder(real: string, realRepo: string): boolean {
  try {
    const folder = join(realRepo, LOCAL_KEY_FOLDER);
    return readdirSync(realRepo).includes(LOCAL_KEY_FOLDER) && lstatSync(folder).isDirectory() && realpathSync(folder) === folder && isInsideAnyRoot(real, [folder]);
  } catch {
    return false;
  }
}

/**
 * A key file must sit outside the repo (both the working directory and the repo root), so a key can never be where git or the Docker
 * context sees it. The one exception is `<repo>/secrets/` (see `insideLocalKeyFolder`), only when APP_ENV is not production: a server's
 * keys live in /etc/aviation-arcade/secrets/. `options` exists for tests.
 */
export function readKeyFile(setting: string, path: string, appEnv: AppEnv, options: { cwd?: string; repoRoot?: string } = {}): string {
  let real: string;
  try {
    real = realpathSync(resolve(path));
    const realRepo = realpathSync(options.repoRoot ?? repoRoot());
    const inside = isInsideAnyRoot(real, [realpathSync(options.cwd ?? process.cwd()), realRepo]);
    if (inside && !(appEnv !== "production" && insideLocalKeyFolder(real, realRepo))) real = "";
  } catch {
    throw storeConfigError(setting);
  }
  if (real === "") throw storeConfigError(`${setting} ${INSIDE_REPO}`);
  try {
    return readFileSync(real, "utf8");
  } catch {
    // No cause, no path: a read error names only the setting.
    throw storeConfigError(setting);
  }
}

/** Sync shape check of a PKCS#8 PEM; the async jose import follows in `importStoreKeys`. */
function checkPem(setting: string, pem: string, type: "ec" | "rsa"): void {
  let ok = false;
  try {
    if (pem.includes("-----BEGIN PRIVATE KEY-----")) {
      const key = createPrivateKey({ key: pem, format: "pem" });
      ok = key.asymmetricKeyType === type && (type !== "ec" || key.asymmetricKeyDetails?.namedCurve === "prime256v1");
    }
  } catch {
    ok = false;
  }
  if (!ok) throw storeConfigError(setting);
}

function parseStoresConfig(
  env: StoreEnv,
  appEnv: AppEnv,
  firebaseProjectId: string,
): { apple: AppleStoreConfig | undefined; google: GoogleStoreConfig | undefined } {
  const appleNames = ["APPLE_BUNDLE_ID", "APPLE_IAP_KEY_ID", "APPLE_IAP_ISSUER_ID", "APPLE_APP_APPLE_ID", "APPLE_IAP_KEY_FILE", "APPLE_IAP_KEY"] as const;
  const googleNames = ["GOOGLE_PLAY_PACKAGE_NAME", "GOOGLE_PLAY_SERVICE_ACCOUNT_FILE", "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON"] as const;
  const appleGiven = appleNames.filter((name) => env[name] !== undefined);
  const googleGiven = googleNames.filter((name) => env[name] !== undefined);
  const pubsubGiven = (["GOOGLE_PUBSUB_AUDIENCE", "GOOGLE_PUBSUB_PUSH_SERVICE_ACCOUNT"] as const).filter((name) => env[name] !== undefined);

  let enabled: Set<string> | undefined;
  if (env.STORE_ENABLED !== undefined) {
    const parts = env.STORE_ENABLED.split(",").map((part) => part.trim());
    if (!parts.every((part) => (STORE_NAMES as readonly string[]).includes(part))) throw storeConfigError("STORE_ENABLED");
    enabled = new Set(parts);
  }

  if (env.STORE_VERIFIER !== "stores") {
    // Same rule as the Bunny settings: a half-wired store is a mistake worth failing on. Names only.
    const stray = [...appleGiven, ...googleGiven, ...pubsubGiven];
    if (stray.length > 0) throw storeConfigError(`${stray.join(", ")} set but STORE_VERIFIER is not stores`);
    return { apple: undefined, google: undefined };
  }
  if (appleGiven.length === 0 && googleGiven.length === 0) {
    throw storeConfigError("STORE_VERIFIER=stores needs the APPLE_* or GOOGLE_PLAY_* settings of at least one store");
  }
  // Like the UGS rule: real store settings never run under a demo- project (tests set APP_ENV=test).
  if (appEnv !== "test" && firebaseProjectId.startsWith("demo-")) {
    throw storeConfigError("STORE_VERIFIER=stores is not allowed with a demo- FIREBASE_PROJECT_ID");
  }

  if (pubsubGiven.length === 1) throw storeConfigError("GOOGLE_PUBSUB_AUDIENCE and GOOGLE_PUBSUB_PUSH_SERVICE_ACCOUNT: set both or neither");
  if (pubsubGiven.length > 0 && googleGiven.length === 0) throw storeConfigError("GOOGLE_PUBSUB_* need the GOOGLE_PLAY_* settings");

  let apple: AppleStoreConfig | undefined;
  if (appleGiven.length > 0) {
    const missing = [
      ...(["APPLE_BUNDLE_ID", "APPLE_IAP_KEY_ID", "APPLE_IAP_ISSUER_ID", "APPLE_APP_APPLE_ID"] as const).filter((name) => env[name] === undefined),
      ...(env.APPLE_IAP_KEY_FILE === undefined && env.APPLE_IAP_KEY === undefined ? ["APPLE_IAP_KEY_FILE or APPLE_IAP_KEY"] : []),
    ];
    if (missing.length > 0) throw storeConfigError(`${missing.join(", ")} required when any APPLE_* setting is given`);
    if (env.APPLE_IAP_KEY_FILE !== undefined && env.APPLE_IAP_KEY !== undefined) {
      throw storeConfigError("APPLE_IAP_KEY_FILE, APPLE_IAP_KEY: set exactly one");
    }
    const bad = [
      ...(APPLE_BUNDLE_ID.test(env.APPLE_BUNDLE_ID ?? "") ? [] : ["APPLE_BUNDLE_ID"]),
      ...(APPLE_KEY_ID.test(env.APPLE_IAP_KEY_ID ?? "") ? [] : ["APPLE_IAP_KEY_ID"]),
      ...(UUID.test(env.APPLE_IAP_ISSUER_ID ?? "") ? [] : ["APPLE_IAP_ISSUER_ID"]),
      ...(APPLE_APP_APPLE_ID.test(env.APPLE_APP_APPLE_ID ?? "") ? [] : ["APPLE_APP_APPLE_ID"]),
    ];
    if (bad.length > 0) throw storeConfigError(bad.join(", "));
    const setting = env.APPLE_IAP_KEY_FILE !== undefined ? "APPLE_IAP_KEY_FILE" : "APPLE_IAP_KEY";
    const pem = env.APPLE_IAP_KEY_FILE !== undefined ? readKeyFile(setting, env.APPLE_IAP_KEY_FILE, appEnv) : (env.APPLE_IAP_KEY ?? "").replace(/\\n/g, "\n");
    checkPem(setting, pem, "ec");
    apple = {
      bundleId: env.APPLE_BUNDLE_ID ?? "",
      keyId: env.APPLE_IAP_KEY_ID ?? "",
      issuerId: env.APPLE_IAP_ISSUER_ID ?? "",
      appAppleId: Number(env.APPLE_APP_APPLE_ID),
      privateKeyPem: pem,
    };
  }

  let google: GoogleStoreConfig | undefined;
  if (googleGiven.length > 0) {
    const missing = [
      ...(env.GOOGLE_PLAY_PACKAGE_NAME === undefined ? ["GOOGLE_PLAY_PACKAGE_NAME"] : []),
      ...(env.GOOGLE_PLAY_SERVICE_ACCOUNT_FILE === undefined && env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON === undefined
        ? ["GOOGLE_PLAY_SERVICE_ACCOUNT_FILE or GOOGLE_PLAY_SERVICE_ACCOUNT_JSON"]
        : []),
    ];
    if (missing.length > 0) throw storeConfigError(`${missing.join(", ")} required when any GOOGLE_PLAY_* setting is given`);
    if (env.GOOGLE_PLAY_SERVICE_ACCOUNT_FILE !== undefined && env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON !== undefined) {
      throw storeConfigError("GOOGLE_PLAY_SERVICE_ACCOUNT_FILE, GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: set exactly one");
    }
    if (!ANDROID_PACKAGE.test(env.GOOGLE_PLAY_PACKAGE_NAME ?? "")) throw storeConfigError("GOOGLE_PLAY_PACKAGE_NAME");
    const setting = env.GOOGLE_PLAY_SERVICE_ACCOUNT_FILE !== undefined ? "GOOGLE_PLAY_SERVICE_ACCOUNT_FILE" : "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON";
    const text = env.GOOGLE_PLAY_SERVICE_ACCOUNT_FILE !== undefined ? readKeyFile(setting, env.GOOGLE_PLAY_SERVICE_ACCOUNT_FILE, appEnv) : (env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON ?? "");
    let json: Record<string, unknown> | undefined;
    try {
      const value: unknown = JSON.parse(text);
      if (typeof value === "object" && value !== null && !Array.isArray(value)) json = value as Record<string, unknown>;
    } catch {
      // V8 JSON.parse messages quote the input, so nothing of the caught error is carried.
      json = undefined;
    }
    const { type, client_email: clientEmail, private_key_id: privateKeyId, private_key: privateKey } = json ?? {};
    if (
      type !== "service_account" ||
      typeof clientEmail !== "string" ||
      !SERVICE_ACCOUNT_EMAIL.test(clientEmail) ||
      typeof privateKeyId !== "string" ||
      !PRIVATE_KEY_ID.test(privateKeyId) ||
      typeof privateKey !== "string"
    ) {
      throw storeConfigError(setting);
    }
    checkPem(setting, privateKey, "rsa");
    google = { packageName: env.GOOGLE_PLAY_PACKAGE_NAME ?? "", clientEmail, privateKeyId, privateKeyPem: privateKey };
    if (pubsubGiven.length > 0) {
      const serviceAccount = env.GOOGLE_PUBSUB_PUSH_SERVICE_ACCOUNT ?? "";
      if (!SERVICE_ACCOUNT_EMAIL.test(serviceAccount)) throw storeConfigError("GOOGLE_PUBSUB_PUSH_SERVICE_ACCOUNT");
      google.pubsub = { audience: env.GOOGLE_PUBSUB_AUDIENCE ?? "", serviceAccount };
    }
  }

  // Production: a forgotten store must fail at start, not leave its purchases pending. STORE_ENABLED names the stores that must be live.
  if (appEnv === "production") {
    if (enabled === undefined) throw storeConfigError("STORE_ENABLED required when APP_ENV=production and STORE_VERIFIER=stores");
    const configured = new Set<string>([...(apple ? ["apple"] : []), ...(google ? ["google"] : [])]);
    if (configured.size !== enabled.size || [...configured].some((name) => !enabled.has(name))) {
      throw storeConfigError("STORE_ENABLED does not match the configured stores");
    }
  }
  return { apple, google };
}

/** Loopback `host:port` only: the emulator accepts `Bearer owner` from anyone, so it must never be a remote host. */
const EMULATOR_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})$/;

/**
 * Firebase admin access (ADR-0002 follow-up 2026-11-19). At most one form, matched to the project: a service-account key only for a
 * real project (its `project_id` must be FIREBASE_PROJECT_ID), the Auth Emulator only for a demo- project and never in production.
 * Errors name the setting only, never key or file content.
 */
function parseFirebaseAdminConfig(
  file: string | undefined,
  emulatorHost: string | undefined,
  appEnv: AppEnv,
  projectId: string,
): FirebaseAdminConfig | undefined {
  const demo = projectId.startsWith("demo-");
  if (emulatorHost !== undefined) {
    const match = EMULATOR_HOST.exec(emulatorHost);
    const port = match ? Number(match[1]) : 0;
    if (appEnv === "production") throw storeConfigError("FIREBASE_AUTH_EMULATOR_HOST is not allowed when APP_ENV=production");
    if (projectId !== EMULATOR_PROJECT_ID) throw storeConfigError(`FIREBASE_AUTH_EMULATOR_HOST is allowed only with FIREBASE_PROJECT_ID=${EMULATOR_PROJECT_ID}`);
    if (port < 1 || port > 65_535) throw storeConfigError("FIREBASE_AUTH_EMULATOR_HOST must be a loopback host:port");
  }
  if (file !== undefined && demo) {
    throw storeConfigError("FIREBASE_ADMIN_SERVICE_ACCOUNT_FILE is not allowed with a demo- FIREBASE_PROJECT_ID");
  }
  if (emulatorHost !== undefined) return { kind: "emulator", projectId, host: emulatorHost };
  if (file === undefined) return undefined;
  const setting = "FIREBASE_ADMIN_SERVICE_ACCOUNT_FILE";
  const text = readKeyFile(setting, file, appEnv);
  let json: Record<string, unknown> | undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) json = value as Record<string, unknown>;
  } catch {
    // V8 JSON.parse messages quote the input, so nothing of the caught error is carried.
    json = undefined;
  }
  const { type, project_id: keyProject, client_email: clientEmail, private_key_id: privateKeyId, private_key: privateKey } = json ?? {};
  if (
    type !== "service_account" ||
    typeof clientEmail !== "string" ||
    !SERVICE_ACCOUNT_EMAIL.test(clientEmail) ||
    typeof privateKeyId !== "string" ||
    !PRIVATE_KEY_ID.test(privateKeyId) ||
    typeof privateKey !== "string"
  ) {
    throw storeConfigError(setting);
  }
  if (keyProject !== projectId) throw storeConfigError(`${setting} is a key of another project than FIREBASE_PROJECT_ID`);
  checkPem(setting, privateKey, "rsa");
  return { kind: "service_account", projectId, clientEmail, privateKeyId, privateKeyPem: privateKey };
}

/**
 * Import the configured keys with jose (ES256 for the Apple .p8, RS256 for the Google key), the call the adapters make.
 * `loadConfig` is synchronous and has already checked shape and key type; this proves the import, at start (ConfigModule factory).
 * Errors carry the setting name only, never a cause or key content.
 */
export async function importStoreKeys(config: Pick<AppConfig, "apple" | "google"> & Partial<Pick<AppConfig, "firebaseAdmin">>): Promise<void> {
  if (config.firebaseAdmin?.kind === "service_account") {
    try {
      await importPKCS8(config.firebaseAdmin.privateKeyPem, "RS256");
    } catch {
      throw storeConfigError("FIREBASE_ADMIN_SERVICE_ACCOUNT_FILE");
    }
  }
  if (config.apple) {
    try {
      await importPKCS8(config.apple.privateKeyPem, "ES256");
    } catch {
      throw storeConfigError("APPLE_IAP_KEY_FILE or APPLE_IAP_KEY");
    }
  }
  if (config.google) {
    try {
      await importPKCS8(config.google.privateKeyPem, "RS256");
    } catch {
      throw storeConfigError("GOOGLE_PLAY_SERVICE_ACCOUNT_FILE or GOOGLE_PLAY_SERVICE_ACCOUNT_JSON");
    }
  }
}

/** The store settings only, with the same fields (and so the same trimming and empty-means-unset rules) as `loadConfig`. */
const storesEnvSchema = envSchema.pick({
  APP_ENV: true,
  FIREBASE_PROJECT_ID: true,
  STORE_VERIFIER: true,
  STORE_ENABLED: true,
  APPLE_BUNDLE_ID: true,
  APPLE_IAP_KEY_ID: true,
  APPLE_IAP_ISSUER_ID: true,
  APPLE_APP_APPLE_ID: true,
  APPLE_IAP_KEY_FILE: true,
  APPLE_IAP_KEY: true,
  GOOGLE_PLAY_PACKAGE_NAME: true,
  GOOGLE_PLAY_SERVICE_ACCOUNT_FILE: true,
  GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: true,
  GOOGLE_PUBSUB_AUDIENCE: true,
  GOOGLE_PUBSUB_PUSH_SERVICE_ACCOUNT: true,
});

/**
 * The server's own rules for the store settings, without a database or the other settings (used by `npm run stores:check`):
 * parse, run `parseStoresConfig`, then import the keys. Side-effect free apart from reading a key file. Errors name settings only.
 */
export async function parseStoresEnv(env: NodeJS.ProcessEnv): Promise<{ appEnv: AppEnv; apple: AppleStoreConfig | undefined; google: GoogleStoreConfig | undefined }> {
  const parsed = storesEnvSchema.safeParse(env);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))];
    throw new Error(`Invalid environment configuration: ${names.join(", ")}`);
  }
  const stores = parseStoresConfig(parsed.data, parsed.data.APP_ENV, parsed.data.FIREBASE_PROJECT_ID);
  await importStoreKeys(stores);
  return { appEnv: parsed.data.APP_ENV, ...stores };
}

const UGS_REQUIRED = [
  "UGS_PROJECT_ID",
  "UGS_ENVIRONMENT_ID",
  "UGS_SERVICE_ACCOUNT_KEY_ID",
  "UGS_SERVICE_ACCOUNT_SECRET",
  "UGS_OIDC_PROVIDER",
] as const;

/** All-or-none. Errors name variables only, never values (the secret must not appear anywhere). */
function parseUgsConfig(
  env: Partial<Record<(typeof UGS_REQUIRED)[number], string>> & { UGS_MIRROR_MAX_PER_MIN?: number; UGS_MIRROR_MIN_INTERVAL_SEC?: number },
): UgsConfig | undefined {
  // The two tuning knobs are optional (defaults 25/min and 300 s) and not required to enable the mirror, but setting
  // either one alone counts as "given": a stray knob must not silently leave the mirror off.
  const given = UGS_REQUIRED.filter((name) => env[name] !== undefined);
  if (given.length === 0 && env.UGS_MIRROR_MAX_PER_MIN === undefined && env.UGS_MIRROR_MIN_INTERVAL_SEC === undefined) return undefined;
  const missing = UGS_REQUIRED.filter((name) => env[name] === undefined);
  if (missing.length > 0) {
    throw new Error(`Invalid environment configuration: ${missing.join(", ")} required when any UGS_* setting is given`);
  }
  const bad = [
    ...(UGS_ID.test(env.UGS_PROJECT_ID ?? "") ? [] : ["UGS_PROJECT_ID"]),
    ...(UGS_ID.test(env.UGS_ENVIRONMENT_ID ?? "") ? [] : ["UGS_ENVIRONMENT_ID"]),
    ...(UGS_KEY_ID.test(env.UGS_SERVICE_ACCOUNT_KEY_ID ?? "") ? [] : ["UGS_SERVICE_ACCOUNT_KEY_ID"]),
    ...(UGS_OIDC_PROVIDER.test(env.UGS_OIDC_PROVIDER ?? "") ? [] : ["UGS_OIDC_PROVIDER"]),
  ];
  if (bad.length > 0) throw new Error(`Invalid environment configuration: ${bad.join(", ")}`);
  return {
    projectId: env.UGS_PROJECT_ID ?? "",
    environmentId: env.UGS_ENVIRONMENT_ID ?? "",
    serviceAccountKeyId: env.UGS_SERVICE_ACCOUNT_KEY_ID ?? "",
    serviceAccountSecret: env.UGS_SERVICE_ACCOUNT_SECRET ?? "",
    oidcProvider: env.UGS_OIDC_PROVIDER ?? "",
    mirrorMaxPerMin: env.UGS_MIRROR_MAX_PER_MIN ?? 25,
    mirrorMinIntervalSec: env.UGS_MIRROR_MIN_INTERVAL_SEC ?? 300,
  };
}

@Global()
@Module({
  providers: [
    {
      provide: APP_CONFIG,
      // Async so the store keys are imported (jose) before the app serves anything; a bad key stops the start.
      useFactory: async (): Promise<AppConfig> => {
        const config = loadConfig(process.env);
        await importStoreKeys(config);
        if (config.firebaseAdmin === undefined) {
          new Logger("Config").warn(
            "Firebase admin access is not configured (FIREBASE_ADMIN_SERVICE_ACCOUNT_FILE, or FIREBASE_AUTH_EMULATOR_HOST with a demo- project): granting the admin role answers 503 until it is.",
          );
        }
        if (config.adminRefreshInternalKeyDigest === undefined) {
          new Logger("Config").warn(
            "ADMIN_REFRESH_INTERNAL_KEY_FILE is not set: the Admin's refresh routes (/v1/internal/admin-refresh/*) answer 404 until it is.",
          );
        }
        if (config.devDemoWaiver !== undefined) {
          new Logger("Config").warn(
            "DEV_DEMO_WAIVER=dev-demo is ON: photos may be published without a licence name and Plane of the Day items without a factual source. Dev database only; never copy these rows to production.",
          );
        }
        return config;
      },
    },
  ],
  exports: [APP_CONFIG],
})
export class ConfigModule {}
