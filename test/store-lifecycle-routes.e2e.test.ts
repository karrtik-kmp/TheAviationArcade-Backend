import { randomUUID } from "node:crypto";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { SignJWT, generateKeyPair } from "jose";
import pg from "pg";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { APP_CONFIG, loadConfig } from "../src/config/config.module.js";
import type { AppConfig } from "../src/config/config.module.js";
import { DatabaseService } from "../src/database/database.module.js";
import { DrainState } from "../src/platform/drain-state.js";
import { FakeStoreVerifier, fakeReference } from "../src/purchases/fake-store-verifier.js";
import { STORE_VERIFIER } from "../src/purchases/store-verifier.js";
import type { StoreVerifier } from "../src/purchases/store-verifier.js";
import { fakeApplePayload } from "../src/store/apple-notification-fake.js";
import { APPLE_HISTORY_CLIENTS, AppleCatchUp } from "../src/store/apple-notifications.js";
import { GOOGLE_PLAY_READER, GOOGLE_PUSH_KEYS, GOOGLE_SWEEP_OPTIONS, GoogleVoidedSweep } from "../src/store/google-rtdn.js";
import type { GooglePlayReader } from "../src/store/google-rtdn.js";
import { StoreAckQueue } from "../src/store/store-ack-queue.js";
import { StoreLifecycleWorker } from "../src/store/store-lifecycle-worker.js";
import type { StoreLifecycleWorkerOptions } from "../src/store/store-lifecycle-worker.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { DEMO_HINT_5, DEMO_MILES_5000, DEMO_PASS_MONTHLY, seedDemoProducts } from "./store-helpers.js";
import { emulatorToken } from "./tokens.js";

// docs/plans/store-lifecycle.md S5: the notification routes and the worker through the FULL app (AppModule + configureApp): routing, body
// readers, rate buckets, the kill switch, the fake Apple decoder, a locally signed Google OIDC token with an injected key resolver and a
// fake Play. NOT proven here: real Apple JWS verification (test/apple-signed-fixtures.test.ts covers the library) and real Pub/Sub delivery.

const RUN = randomUUID().slice(0, 8);
const DAY = 86_400_000;
const HOUR = 3_600_000;
const APPLE_PATH = "/v1/store/notifications/apple";
const GOOGLE_PATH = "/v1/store/notifications/google";
const AUDIENCE = "https://api.example.test/v1/store/notifications/google";
const PUSH_ACCOUNT = "push@example-project.iam.gserviceaccount.com";
const PACKAGE = "com.example.aviation";
const GOOGLE = { packageName: PACKAGE, clientEmail: "x@y.z", privateKeyId: "k", privateKeyPem: "-", pubsub: { audience: AUDIENCE, serviceAccount: PUSH_ACCOUNT } };
const APPLE = { bundleId: "com.example.aviation", keyId: "ABCDE12345", issuerId: "issuer", appAppleId: 1, privateKeyPem: "-" };

const created: string[] = [];
const apps: NestExpressApplication[] = [];
let sql: pg.Pool;
let signing: CryptoKey;
let publicKey: CryptoKey;
let seq = 0;
let main: Built;

type Built = { app: NestExpressApplication; server: ReturnType<NestExpressApplication["getHttpServer"]>; play: Play; history: { getNotificationHistory: ReturnType<typeof vi.fn> } };
type Play = GooglePlayReader & { subscription: ReturnType<typeof vi.fn>; oneTime: ReturnType<typeof vi.fn>; list: ReturnType<typeof vi.fn> };

function fakePlay(): Play {
  const subscription = vi.fn();
  const oneTime = vi.fn();
  const list = vi.fn().mockResolvedValue({ kind: "ok", value: { entries: [], nextPageToken: null } });
  return { subscription, oneTime, list, readSubscription: subscription, readOneTimePurchase: oneTime, listVoidedPurchases: list } as Play;
}

async function build(options: { config?: Partial<AppConfig>; verifier?: StoreVerifier; storeNotifyLimitPerMin?: number; trustProxy?: number } = {}): Promise<Built> {
  const config = { ...loadConfig(process.env), storeVerifier: "fake" as const, google: GOOGLE, apple: APPLE, ...options.config };
  const play = fakePlay();
  const history = { getNotificationHistory: vi.fn().mockResolvedValue({ notificationHistory: [], hasMore: false }) };
  let builder = Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue(config)
    .overrideProvider(GOOGLE_PLAY_READER)
    .useValue(play)
    .overrideProvider(GOOGLE_PUSH_KEYS)
    .useValue(async () => publicKey)
    .overrideProvider(GOOGLE_SWEEP_OPTIONS)
    .useValue({ pauseMs: 0, sleep: async () => undefined })
    .overrideProvider(APPLE_HISTORY_CLIENTS)
    .useValue({ sandbox: history });
  if (options.verifier) builder = builder.overrideProvider(STORE_VERIFIER).useValue(options.verifier);
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app, { ...(options.storeNotifyLimitPerMin === undefined ? {} : { storeNotifyLimitPerMin: options.storeNotifyLimitPerMin }), ...(options.trustProxy === undefined ? {} : { trustProxy: options.trustProxy }) });
  await app.listen(0, "127.0.0.1");
  apps.push(app);
  return { app, server: app.getHttpServer(), play, history };
}

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  signing = pair.privateKey;
  publicKey = pair.publicKey;
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await seedDemoProducts(sql);
  main = await build();
});

afterAll(async () => {
  for (const app of apps) await app.close();
  await sql.query("DELETE FROM players WHERE id = ANY($1::text[])", [created]);
  await frozenDelete(sql, "admin_audit", "target = ANY($1::text[])", [created]);
  await sql.query("DELETE FROM store_claims WHERE ref LIKE $1", [`%${RUN}%`]);
  await sql.query("DELETE FROM store_notifications WHERE notification_id LIKE $1", [`${RUN}%`]);
  await sql.query("DELETE FROM store_ack_queue WHERE purchase_token LIKE $1", [`%${RUN}%`]);
  await sql.end();
});
afterEach(() => vi.restoreAllMocks());

// ---- fixtures --------------------------------------------------------------------------------------------------------------------------

async function newPlayer(miles = 0, linked = false): Promise<string> {
  const id = `firebase:demo-airplane-games:rt-${randomUUID()}`;
  created.push(id);
  await sql.query("INSERT INTO players (id, miles, hints, created_at, updated_at) VALUES ($1, $2, 0, now(), now())", [id, miles]);
  if (miles) await sql.query("INSERT INTO miles_ledger (player_id, delta, kind, ref, created_at) VALUES ($1, $2, 'round_award', $3, now())", [id, miles, `seed-${id}`]);
  if (linked) await sql.query("INSERT INTO ugs_links (player_id, ugs_player_id, linked_at) VALUES ($1, $2, now())", [id, `ugs-${randomUUID()}`]);
  return id;
}
const ref = (label: string) => `rt-${label}-${RUN}-${++seq}`;

async function seedMilesPack(playerId: string, store: "apple" | "google", amount = 5000): Promise<string> {
  const transactionRef = ref("pack");
  await sql.query(
    `INSERT INTO store_transactions (store, transaction_ref, player_id, product_id, kind, environment, purchased_at, granted_miles, created_at)
     VALUES ($1, $2, $3, $4, 'miles_pack', 'sandbox', now(), $5, now())`,
    [store, transactionRef, playerId, DEMO_MILES_5000, amount],
  );
  await sql.query("INSERT INTO store_claims (store, kind, ref, created_at) VALUES ($1, 'transaction', $2, now())", [store, transactionRef]);
  return transactionRef;
}

/** A Google Pass chain: chain key = purchase token. */
async function seedGooglePass(playerId: string, days = 30): Promise<{ purchaseToken: string; expires: Date }> {
  const purchaseToken = ref("sub");
  const expires = new Date(Math.floor((Date.now() + days * DAY) / 1000) * 1000);
  await sql.query(
    `INSERT INTO store_transactions (store, transaction_ref, player_id, product_id, kind, environment, original_ref, purchased_at, granted_until, created_at)
     VALUES ('google', $1, $2, $3, 'first_class_pass', 'sandbox', $4, now(), $5, now())`,
    [`GPA.first-${purchaseToken}`, playerId, DEMO_PASS_MONTHLY, purchaseToken, expires],
  );
  await sql.query(
    `INSERT INTO store_subscriptions (store, original_ref, player_id, product_id, status, expires_at, period_expires_at, state_as_of, last_event_at, created_at, updated_at)
     VALUES ('google', $1, $2, $3, 'active', $4, $4, now() - interval '1 minute', now() - interval '1 minute', now(), now())`,
    [purchaseToken, playerId, DEMO_PASS_MONTHLY, expires],
  );
  await sql.query("UPDATE players SET first_class_until = $2 WHERE id = $1", [playerId, expires]);
  return { purchaseToken, expires };
}

const player = async (id: string) => (await sql.query("SELECT miles, version, first_class_until FROM players WHERE id = $1", [id])).rows[0];
const refunds = async (id: string) => (await sql.query("SELECT granted, clawed, source FROM store_refunds WHERE player_id = $1", [id])).rows;
const refundLedger = async (id: string) => (await sql.query("SELECT delta FROM miles_ledger WHERE player_id = $1 AND kind = 'store_refund'", [id])).rows;
const audit = async (id: string) => (await sql.query("SELECT action, actor FROM admin_audit WHERE target = $1", [id])).rows;
const outbox = async (id: string) => ((await sql.query("SELECT 1 FROM ugs_mirror_outbox WHERE player_id = $1", [id])).rowCount ?? 0) > 0;
const idRows = async (store: string, id: string) => (await sql.query("SELECT 1 FROM store_notifications WHERE store = $1 AND notification_id = $2", [store, id])).rowCount ?? 0;

type Tx = { transactionId: string; originalTransactionId: string | null; expiresDate: Date | null };
function applePayload(type: string, spec: { id?: string; tx?: Tx; signedDate?: Date; padding?: number } = {}): string {
  const fake = fakeApplePayload({
    notification: {
      notificationId: spec.id ?? `${RUN}-a${++seq}`,
      type,
      subtype: null,
      environment: "sandbox",
      signedDate: (spec.signedDate ?? new Date()).toISOString(),
      transaction: spec.tx ? { ...spec.tx, expiresDate: spec.tx.expiresDate ? spec.tx.expiresDate.toISOString() : null, appAccountToken: null } : null,
      gracePeriodExpiresDate: null,
    },
  });
  return spec.padding ? `${fake}${"A".repeat(spec.padding)}` : fake;
}
const appleRefund = (transactionRef: string, id?: string) => applePayload("REFUND", { ...(id ? { id } : {}), tx: { transactionId: transactionRef, originalTransactionId: transactionRef, expiresDate: null } });
/** `ip` (needs an app built with trustProxy) gives the request its own client address, because the rate buckets live in the shared database. */
const sendApple = (signedPayload: string, on: Built = main, ip?: string) => {
  const call = request(on.server).post(APPLE_PATH);
  if (ip) call.set("X-Forwarded-For", ip);
  return call.send({ signedPayload });
};

async function oidc(claims: Record<string, unknown> = {}): Promise<string> {
  return new SignJWT({ email: PUSH_ACCOUNT, email_verified: true, ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer("https://accounts.google.com")
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(signing);
}
function push(notification: Record<string, unknown>, messageId = `${RUN}-g${++seq}`) {
  return { message: { data: Buffer.from(JSON.stringify({ packageName: PACKAGE, eventTimeMillis: String(Date.now()), ...notification })).toString("base64"), messageId } };
}
const voidedPush = (purchaseToken: string, productType: number, orderId = "GPA.latest") => push({ voidedPurchaseNotification: { purchaseToken, orderId, productType } });
async function sendGoogle(body: unknown, on: Built = main, token?: string | null, ip?: string) {
  const request_ = request(on.server).post(GOOGLE_PATH);
  if (ip) request_.set("X-Forwarded-For", ip);
  if (token !== null) request_.set("Authorization", `Bearer ${token ?? (await oidc())}`);
  return request_.send(body as object);
}
const playSub = (state: string, expiresAt: Date) => ({
  kind: "ok" as const,
  value: { state, productId: DEMO_PASS_MONTHLY, expiresAt, latestOrderId: "GPA.latest", acknowledged: true, linkedPurchaseToken: null },
});

// ---- the routes ------------------------------------------------------------------------------------------------------------------------

describe("routes through the full app", () => {
  it("both routes are reachable without a Firebase token or a client-version header", async () => {
    expect((await sendApple(applePayload("TEST"))).status).toBe(200);
    const google = await sendGoogle(push({ testNotification: { version: "1.0" } }));
    expect(google.status).toBe(200);
    expect(google.body).toEqual({});
  });

  it("Google: a missing or foreign push token is 401, whatever the body", async () => {
    expect((await sendGoogle(push({ testNotification: {} }), main, null)).status).toBe(401);
    const foreign = await new SignJWT({ email: PUSH_ACCOUNT, email_verified: true })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer("https://accounts.google.com")
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign((await generateKeyPair("RS256")).privateKey);
    expect((await sendGoogle(push({ testNotification: {} }), main, foreign)).status).toBe(401);
    // A Firebase ID token is not a push token either.
    expect((await sendGoogle(push({ testNotification: {} }), main, emulatorToken(`u-${RUN}`))).status).toBe(401);
  });

  it("Apple's body is strict (400), Google's is lenient (200, nothing applied) once the token is good", async () => {
    for (const body of [{}, { signedPayload: "a.b.c", extra: 1 }, { signedPayload: 5 }, { signedPayload: "" }]) {
      const response = await request(main.server).post(APPLE_PATH).send(body);
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe("invalid_request");
    }
    expect((await sendApple("not a jws")).status).toBe(400);
    expect((await sendApple(fakeApplePayload({ result: "invalid" }))).status).toBe(400);
    const unavailable = await sendApple(fakeApplePayload({ result: "unavailable" }));
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers["retry-after"]).toBe("60");
    // Google: unknown extra fields, a missing message, garbage data: acknowledged, never a 4xx a retry cannot fix.
    expect((await sendGoogle({ ...push({ testNotification: {} }), surprise: true })).status).toBe(200);
    expect((await sendGoogle({ nothing: true })).status).toBe(200);
    expect((await sendGoogle({ message: { data: Buffer.from("not json").toString("base64"), messageId: `${RUN}-bad${++seq}` } })).status).toBe(200);
  });

  it("Apple accepts a ~40 KB signed payload, refuses a payload over its 65536 limit (400) and a body over 128 KB (413)", async () => {
    const big = applePayload("TEST", { padding: 40_000 });
    expect(big.length).toBeGreaterThan(40_000);
    expect((await sendApple(big)).status).toBe(200);
    const over = await sendApple(applePayload("TEST", { padding: 70_000 }));
    expect(over.status).toBe(400);
    expect(over.body.error.code).toBe("invalid_request");
    const huge = await request(main.server).post(APPLE_PATH).send({ signedPayload: "A".repeat(130 * 1024) });
    expect(huge.status).toBe(413);
  });

  it("Google keeps the 16 KB body default: a larger body is 413 (token or not)", async () => {
    const body = { message: { data: "A".repeat(20_000), messageId: `${RUN}-big` } };
    expect((await sendGoogle(body)).status).toBe(413);
    expect((await sendGoogle(body, main, null)).status).toBe(413);
  });
});

describe("Apple refunds through the full app", () => {
  it("an unspent Miles pack is taken back: ledger row, audit row, version +1, mirror queued (linked player)", async () => {
    const id = await newPlayer(5000, true);
    const transactionRef = await seedMilesPack(id, "apple", 5000);
    const before = await player(id);
    expect((await sendApple(appleRefund(transactionRef))).status).toBe(200);
    expect((await player(id)).miles).toBe(0);
    expect((await player(id)).version).toBe(before.version + 1);
    expect(await refundLedger(id)).toEqual([{ delta: -5000 }]);
    expect(await refunds(id)).toEqual([{ granted: 5000, clawed: 5000, source: "apple_notification" }]);
    expect(await audit(id)).toEqual([{ action: "store_refund", actor: "store:apple_notification" }]);
    expect(await outbox(id)).toBe(true);
  });

  it("a partly spent pack gives back only what is held; a fully spent pack claws 0: refund and audit rows, no ledger row, no version bump, no mirror", async () => {
    const partial = await newPlayer(1200, true);
    expect((await sendApple(appleRefund(await seedMilesPack(partial, "apple")))).status).toBe(200);
    expect((await player(partial)).miles).toBe(0);
    expect(await refunds(partial)).toEqual([{ granted: 5000, clawed: 1200, source: "apple_notification" }]);

    const spent = await newPlayer(0, true);
    const transactionRef = await seedMilesPack(spent, "apple");
    const before = await player(spent);
    expect((await sendApple(appleRefund(transactionRef))).status).toBe(200);
    expect(await player(spent)).toMatchObject({ miles: 0, version: before.version });
    expect(await refunds(spent)).toEqual([{ granted: 5000, clawed: 0, source: "apple_notification" }]);
    expect(await refundLedger(spent)).toEqual([]);
    expect(await audit(spent)).toEqual([{ action: "store_refund", actor: "store:apple_notification" }]);
    expect(await outbox(spent)).toBe(false);
  });

  it("the same refund in parallel (same id, and a new id) happens once", async () => {
    const id = await newPlayer(5000);
    const transactionRef = await seedMilesPack(id, "apple");
    const body = appleRefund(transactionRef, `${RUN}-par${++seq}`);
    const results = await Promise.all([sendApple(body), sendApple(body), sendApple(body), sendApple(appleRefund(transactionRef))]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(await refunds(id)).toHaveLength(1);
    expect(await refundLedger(id)).toEqual([{ delta: -5000 }]);
    expect((await player(id)).miles).toBe(0);
  });
});

describe("Google pushes through the full app (locally signed OIDC token, fake Play)", () => {
  it("a voided Miles pack is taken back; the same messageId again, and a new id for the same purchase, change nothing more", async () => {
    const id = await newPlayer(1200, true);
    const purchaseToken = await seedMilesPack(id, "google");
    main.play.oneTime.mockResolvedValue({ kind: "ok", value: { voided: true } });
    const body = voidedPush(purchaseToken, 2);
    expect((await sendGoogle(body)).status).toBe(200);
    expect(main.play.oneTime).toHaveBeenCalledWith(purchaseToken, DEMO_MILES_5000, expect.anything());
    expect((await player(id)).miles).toBe(0);
    expect(await refunds(id)).toEqual([{ granted: 5000, clawed: 1200, source: "google_rtdn" }]);
    expect(await audit(id)).toEqual([{ action: "store_refund", actor: "store:google_rtdn" }]);
    expect(await outbox(id)).toBe(true);
    const calls = main.play.oneTime.mock.calls.length;
    expect((await sendGoogle(body)).status).toBe(200); // duplicate messageId
    expect(main.play.oneTime.mock.calls.length).toBe(calls); // not even re-read
    expect((await sendGoogle(voidedPush(purchaseToken, 2))).status).toBe(200);
    expect(await refunds(id)).toHaveLength(1);
    expect(await refundLedger(id)).toEqual([{ delta: -1200 }]);
  });

  it("a voided Pass is revoked, a staff grant that outlasts it is kept", async () => {
    const id = await newPlayer();
    const pass = await seedGooglePass(id, 30);
    const grantEnd = new Date(Date.now() + 10 * DAY);
    await sql.query("INSERT INTO pass_grants (player_id, ends_at, previous_until, reason, actor, created_at) VALUES ($1, $2, $3, 'goodwill test', 'staff', now())", [id, grantEnd, pass.expires]);
    main.play.subscription.mockResolvedValue(playSub("SUBSCRIPTION_STATE_EXPIRED", pass.expires));
    expect((await sendGoogle(voidedPush(pass.purchaseToken, 1))).status).toBe(200);
    expect((await sql.query("SELECT status FROM store_subscriptions WHERE store = 'google' AND original_ref = $1", [pass.purchaseToken])).rows[0].status).toBe("revoked");
    expect((await player(id)).first_class_until.getTime()).toBe(grantEnd.getTime());
  });

  it("a subscription notification re-reads Play: a renewal moves the expiry, a duplicate messageId is a no-op", async () => {
    const id = await newPlayer();
    const pass = await seedGooglePass(id, 30);
    const renewed = new Date(pass.expires.getTime() + 30 * DAY);
    main.play.subscription.mockResolvedValue(playSub("SUBSCRIPTION_STATE_ACTIVE", renewed));
    const body = push({ subscriptionNotification: { version: "1.0", notificationType: 2, purchaseToken: pass.purchaseToken } });
    expect((await sendGoogle(body)).status).toBe(200);
    expect((await player(id)).first_class_until.getTime()).toBe(renewed.getTime());
    const calls = main.play.subscription.mock.calls.length;
    expect((await sendGoogle(body)).status).toBe(200);
    expect(main.play.subscription.mock.calls.length).toBe(calls);
  });

  it("a failed re-read is 503 (Pub/Sub retries) and records no id", async () => {
    const id = await newPlayer(100);
    const purchaseToken = await seedMilesPack(id, "google");
    main.play.oneTime.mockResolvedValue({ kind: "unavailable" });
    const body = voidedPush(purchaseToken, 2);
    expect((await sendGoogle(body)).status).toBe(503);
    expect(await idRows("google", body.message.messageId)).toBe(0);
    expect((await player(id)).miles).toBe(100);
  });
});

describe("rate buckets and the kill switch", () => {
  it("the notification bucket is its own: it answers 429 at its cap without touching the public bucket, and the public bucket does not count it", async () => {
    const limited = await build({ storeNotifyLimitPerMin: 3, config: { rateLimitPublicPerMin: 4 }, trustProxy: 1 });
    const ip = `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await sendApple(applePayload("TEST"), limited, ip)).status);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    // Google has its own bucket per store: still open.
    expect((await sendGoogle(push({ testNotification: {} }), limited, undefined, ip)).status).toBe(200);
    // The public bucket (4 a minute here) was never charged by the 5 notification requests: 4 public calls pass, the 5th is its 429.
    const contact = [];
    for (let i = 0; i < 5; i++) contact.push((await request(limited.server).post("/v1/public/contact").set("X-Forwarded-For", ip).send({})).status);
    expect(contact.slice(0, 4).every((s) => s !== 429)).toBe(true);
    expect(contact[4]).toBe(429);
    // The contact calls do not charge the notification buckets either (Google has 1 of 3 left).
    expect((await sendGoogle(push({ testNotification: {} }), limited, undefined, ip)).status).toBe(200);
  });

  it("STORE_NOTIFICATIONS=off answers 503 on both routes, records and changes nothing, and the worker still sweeps the ack queue but skips the hourly jobs", async () => {
    const off = await build({ config: { storeNotifications: "off" } });
    const id = await newPlayer(5000);
    const transactionRef = await seedMilesPack(id, "apple");
    const applied = await sendApple(appleRefund(transactionRef), off);
    expect(applied.status).toBe(503);
    expect(applied.headers["retry-after"]).toBeDefined();
    const googleBody = push({ testNotification: {} });
    expect((await sendGoogle(googleBody, off)).status).toBe(503);
    expect(await idRows("google", googleBody.message.messageId)).toBe(0);
    expect((await player(id)).miles).toBe(5000);
    expect(await refunds(id)).toEqual([]);

    const summary = await off.app.get(StoreLifecycleWorker, { strict: false }).run();
    expect(summary.ack).not.toBeNull();
    expect(summary.jobs).toEqual({ apple_catchup: "skipped", google_voided: "skipped", notification_retention: "skipped" });
    expect(off.play.list).not.toHaveBeenCalled();
  });
});

// ---- the worker ------------------------------------------------------------------------------------------------------------------------

const WORKER: StoreLifecycleWorkerOptions = { autoStart: false, intervalMs: 60_000, firstDelayMs: 60_000, jitterMs: 0, hourlyEveryMs: HOUR };

/** A worker of its own over the app's database and jobs, with the given acknowledge client: what a second instance or a restart would be. */
function workerFor(built: Built, client: StoreVerifier, config: Partial<AppConfig> = {}): StoreLifecycleWorker {
  const database = built.app.get(DatabaseService, { strict: false });
  return new StoreLifecycleWorker(
    database,
    new StoreAckQueue(database, client),
    built.app.get(AppleCatchUp, { strict: false }),
    built.app.get(GoogleVoidedSweep, { strict: false }),
    { appEnv: "test", apple: APPLE, google: GOOGLE, storeNotifications: "on", ...config },
    built.app.get(DrainState, { strict: false }),
    WORKER,
  );
}

function recordingVerifier(acked: string[], answer: "ok" | "transient" | "gone" = "ok", delayMs = 0): StoreVerifier {
  const real = new FakeStoreVerifier();
  return {
    verify: (r) => real.verify(r),
    acknowledge: async () => ({ kind: "transient" }),
    acknowledgeToken: async (input) => {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      acked.push(input.token);
      return { kind: answer };
    },
  };
}

const makeDue = (tokens: string[]) => sql.query("UPDATE store_ack_queue SET next_attempt_at = clock_timestamp() - interval '1 second' WHERE purchase_token = ANY($1::text[])", [tokens]);
const queued = async (token: string) => ((await sql.query("SELECT 1 FROM store_ack_queue WHERE purchase_token = $1", [token])).rowCount ?? 0) > 0;

async function enqueueRow(token: string, overrides: { ageHours?: number } = {}) {
  await sql.query(
    `INSERT INTO store_ack_queue (store, purchase_token, product_id, kind, subscription, created_at, next_attempt_at, attempts)
     VALUES ('google', $1, $2, 'miles_pack', false, now() - $3::double precision * interval '1 hour', now() - interval '1 second', 0)`,
    [token, DEMO_MILES_5000, overrides.ageHours ?? 0],
  );
}

describe("worker: the durable acknowledge sweeper", () => {
  it("acknowledges what the inline attempt could not, on the next tick", async () => {
    const acked: string[] = [];
    const flaky = recordingVerifier(acked);
    const built = await build({ verifier: flaky });
    const uid = `uid-${randomUUID()}`;
    const auth = { Authorization: `Bearer ${emulatorToken(uid)}` };
    created.push(`firebase:demo-airplane-games:${uid}`);
    expect((await request(built.server).put("/v1/me").set(auth)).status).toBe(201);
    const purchaseToken = fakeReference({ productId: DEMO_HINT_5, purchasedAtSec: 1_000_000_000 + Math.floor(Math.random() * 900_000_000) });
    const bought = await request(built.server).post("/v1/purchases").set(auth).send({ store: "google", productId: DEMO_HINT_5, purchaseToken });
    expect(bought.status).toBe(200);
    expect(bought.body.status).toBe("granted");
    expect(await queued(purchaseToken)).toBe(true); // the inline attempt answered transient
    await makeDue([purchaseToken]);
    const summary = await workerFor(built, flaky).run();
    expect(summary.ack?.acked).toBeGreaterThanOrEqual(1);
    expect(acked).toContain(purchaseToken);
    expect(await queued(purchaseToken)).toBe(false);
  });

  it("survives a restart: the row outlives the app and a NEW worker instance acknowledges it", async () => {
    const first = await build({ verifier: recordingVerifier([], "transient") });
    const token = `restart-${RUN}-${++seq}`;
    await enqueueRow(token);
    const unhappy = await workerFor(first, recordingVerifier([], "transient")).run();
    expect(unhappy.ack?.failed).toBeGreaterThanOrEqual(1);
    expect(await queued(token)).toBe(true);
    expect((await sql.query("SELECT attempts FROM store_ack_queue WHERE purchase_token = $1", [token])).rows[0].attempts).toBe(1);
    await first.app.close();

    const second = await build();
    await makeDue([token]);
    const acked: string[] = [];
    await workerFor(second, recordingVerifier(acked)).run();
    expect(acked).toContain(token);
    expect(await queued(token)).toBe(false);
  });

  it("two workers never acknowledge the same row twice", async () => {
    const built = await build();
    const tokens = [1, 2, 3, 4, 5, 6].map((n) => `two-${RUN}-${n}`);
    for (const token of tokens) await enqueueRow(token);
    const a: string[] = [];
    const b: string[] = [];
    await Promise.all([workerFor(built, recordingVerifier(a, "ok", 30)).run(), workerFor(built, recordingVerifier(b, "ok", 30)).run()]);
    const mine = [...a, ...b].filter((t) => tokens.includes(t));
    expect(mine.sort()).toEqual([...tokens].sort());
    for (const token of tokens) expect(await queued(token)).toBe(false);
  });

  it("a purchase Play no longer knows is dropped; an old unacknowledged row logs at error level without the token", async () => {
    const built = await build();
    const gone = `gone-${RUN}-${++seq}`;
    await enqueueRow(gone);
    await workerFor(built, recordingVerifier([], "gone")).run();
    expect(await queued(gone)).toBe(false);

    const old = `old-${RUN}-${++seq}`;
    await enqueueRow(old, { ageHours: 50 });
    const lines: string[] = [];
    const { Logger } = await import("@nestjs/common");
    vi.spyOn(Logger.prototype, "error").mockImplementation((message: unknown) => void lines.push(String(message)));
    await workerFor(built, recordingVerifier([], "transient")).run();
    expect(await queued(old)).toBe(true);
    expect(lines.some((l) => l.includes("still unacknowledged"))).toBe(true);
    expect(lines.join("\n")).not.toContain(old);
    await sql.query("DELETE FROM store_ack_queue WHERE purchase_token = $1", [old]);
  });
});

describe("worker: hourly jobs, leases and retention", () => {
  const jobRow = async (job: string) => (await sql.query("SELECT last_success_at, lease_until FROM store_sweep_state WHERE job = $1", [job])).rows[0];

  it("runs each job once per hour: a second tick finds them not due; a held lease or a recent success skips; a missing store skips its job", async () => {
    await sql.query("DELETE FROM store_sweep_state");
    const built = await build();
    const worker = workerFor(built, recordingVerifier([]));
    expect((await worker.run()).jobs).toEqual({ apple_catchup: "ok", google_voided: "ok", notification_retention: "ok" });
    expect((await worker.run()).jobs).toEqual({ apple_catchup: "not_due", google_voided: "not_due", notification_retention: "not_due" });
    expect((await jobRow("google_voided")).last_success_at).not.toBeNull();

    // Another instance holds the Google lease although the last success is old: skipped. Released: it runs.
    await sql.query("UPDATE store_sweep_state SET last_success_at = now() - interval '2 hours', lease_until = now() + interval '10 minutes' WHERE job = 'google_voided'");
    expect((await worker.run()).jobs.google_voided).toBe("not_due");
    await sql.query("UPDATE store_sweep_state SET lease_until = NULL WHERE job = 'google_voided'");
    const before = built.play.list.mock.calls.length;
    expect((await worker.run()).jobs.google_voided).toBe("ok");
    expect(built.play.list.mock.calls.length).toBe(before + 1);

    const unconfigured = await workerFor(built, recordingVerifier([]), { apple: undefined, google: undefined }).run();
    expect(unconfigured.jobs).toEqual({ apple_catchup: "skipped", google_voided: "skipped", notification_retention: "not_due" });
  });

  it("the Google window starts one hour before the last success; an incomplete or failing run keeps the last success and backs off", async () => {
    await sql.query("DELETE FROM store_sweep_state");
    const built = await build();
    const worker = workerFor(built, recordingVerifier([]));
    const lastSuccess = new Date(Date.now() - 5 * HOUR);
    await sql.query("INSERT INTO store_sweep_state (job, last_success_at) VALUES ('google_voided', $1)", [lastSuccess]);
    await worker.run();
    const window = built.play.list.mock.calls.at(-1)?.[0] as { startTime: Date; endTime: Date };
    expect(Math.abs(window.startTime.getTime() - (lastSuccess.getTime() - HOUR))).toBeLessThan(1000);
    expect(window.endTime.getTime()).toBeGreaterThan(Date.now() - 10_000);
    const advanced = (await jobRow("google_voided")).last_success_at as Date;
    expect(advanced.getTime()).toBeGreaterThan(lastSuccess.getTime() + 4 * HOUR);

    await sql.query("UPDATE store_sweep_state SET last_success_at = $1 WHERE job = 'google_voided'", [lastSuccess]);
    built.play.list.mockResolvedValueOnce({ kind: "unavailable" });
    expect((await worker.run()).jobs.google_voided).toBe("incomplete");
    expect((await jobRow("google_voided")).last_success_at.getTime()).toBe(lastSuccess.getTime());
    expect((await worker.run()).jobs.google_voided).toBe("not_due"); // lease held for the backoff
    await sql.query("UPDATE store_sweep_state SET lease_until = NULL WHERE job = 'google_voided'");
    built.play.list.mockRejectedValueOnce(new Error("boom"));
    const errored = await worker.run();
    expect(errored.jobs.google_voided).toBe("failed");
    expect(errored.ack).not.toBeNull(); // one failing job never stops the sweeper or the other jobs
    expect(errored.jobs.notification_retention).not.toBe("failed");
    expect((await jobRow("google_voided")).last_success_at.getTime()).toBe(lastSuccess.getTime());
  });

  it("the Apple catch-up replays what the history returns through the same handler (refund applied once) and asks for failures only", async () => {
    await sql.query("DELETE FROM store_sweep_state");
    const built = await build();
    const id = await newPlayer(5000);
    const transactionRef = await seedMilesPack(id, "apple");
    built.history.getNotificationHistory.mockResolvedValue({ notificationHistory: [{ signedPayload: appleRefund(transactionRef) }], hasMore: false });
    const lastSuccess = new Date(Date.now() - 3 * HOUR);
    await sql.query("INSERT INTO store_sweep_state (job, last_success_at) VALUES ('apple_catchup', $1)", [lastSuccess]);
    expect((await workerFor(built, recordingVerifier([])).run()).jobs.apple_catchup).toBe("ok");
    const [, request_] = built.history.getNotificationHistory.mock.calls[0] as [string | null, { startDate: number; onlyFailures: boolean }];
    expect(request_.onlyFailures).toBe(true);
    expect(Math.abs(request_.startDate - lastSuccess.getTime())).toBeLessThan(1000);
    expect(await refunds(id)).toEqual([{ granted: 5000, clawed: 5000, source: "apple_notification" }]);
    // Replaying the same history changes nothing (the notification id).
    await sql.query("UPDATE store_sweep_state SET last_success_at = now() - interval '2 hours' WHERE job = 'apple_catchup'");
    await workerFor(built, recordingVerifier([])).run();
    expect(await refunds(id)).toHaveLength(1);
  });

  it("retention deletes notification ids older than 90 days and keeps newer ones", async () => {
    await sql.query("DELETE FROM store_sweep_state");
    const built = await build();
    const oldId = `${RUN}-old${++seq}`;
    const freshId = `${RUN}-fresh${++seq}`;
    for (const [id, days] of [[oldId, 100], [freshId, 10]] as const) {
      await sql.query(
        "INSERT INTO store_notifications (store, notification_id, type, outcome, event_at, received_at) VALUES ('apple', $1, 'TEST', 'ignored', now(), now() - $2::double precision * interval '1 day')",
        [id, days],
      );
    }
    expect((await workerFor(built, recordingVerifier([])).run()).jobs.notification_retention).toBe("ok");
    expect(await idRows("apple", oldId)).toBe(0);
    expect(await idRows("apple", freshId)).toBe(1);
  });
});
