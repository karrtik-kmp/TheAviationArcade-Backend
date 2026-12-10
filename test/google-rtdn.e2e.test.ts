import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import type { INestApplicationContext } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { SignJWT, errors, generateKeyPair } from "jose";
import type { JWTVerifyGetKey } from "jose";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BalanceModule } from "../src/balance/balance.module.js";
import { PlayerBalance } from "../src/balance/player-balance.js";
import { ConfigModule } from "../src/config/config.module.js";
import type { AppConfig } from "../src/config/config.module.js";
import { DatabaseModule, DatabaseService } from "../src/database/database.module.js";
import type { GoogleRead, GoogleSubscriptionRead } from "../src/purchases/google-store-verifier.js";
import { GoogleRtdnService, GoogleVoidedSweep } from "../src/store/google-rtdn.js";
import type { GooglePlayReader } from "../src/store/google-rtdn.js";
import { StoreLifecycleService } from "../src/store/lifecycle/store-lifecycle.service.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { DEMO_MILES_5000, DEMO_PASS_MONTHLY, seedDemoProducts } from "./store-helpers.js";

// docs/plans/store-lifecycle.md S4 (T34): the Google push receiver and the voided sweep against the real test database, with a fake Play
// and a locally signed OIDC token. NOT proven here: real Pub/Sub delivery and Google's certificate endpoint.

const RUN = randomUUID().slice(0, 8);
const DAY = 86_400_000;
const AUDIENCE = "https://api.example.test/v1/store/notifications/google";
const PUSH_ACCOUNT = "push@example-project.iam.gserviceaccount.com";
const PACKAGE = "com.example.aviation";
const created: string[] = [];
let context: INestApplicationContext;
let database: DatabaseService;
let lifecycle: StoreLifecycleService;
let sql: pg.Pool;
let signing: CryptoKey;
let seq = 0;

let getKey: JWTVerifyGetKey = async () => {
  throw new Error("replaced in beforeAll");
};

type Play = GooglePlayReader & {
  subscription: ReturnType<typeof vi.fn>;
  oneTime: ReturnType<typeof vi.fn>;
  list: ReturnType<typeof vi.fn>;
};
function fakePlay(): Play {
  const subscription = vi.fn();
  const oneTime = vi.fn();
  const list = vi.fn();
  return { subscription, oneTime, list, readSubscription: subscription, readOneTimePurchase: oneTime, listVoidedPurchases: list } as Play;
}
const sub = (state: string | null, expiresAt: Date | null, latestOrderId: string | null = "GPA.latest"): GoogleRead<GoogleSubscriptionRead> => ({
  kind: "ok",
  value: { state, productId: DEMO_PASS_MONTHLY, expiresAt, latestOrderId, acknowledged: true, linkedPurchaseToken: null },
});

function config(overrides: Partial<AppConfig> = {}): Pick<AppConfig, "google" | "storeNotifications"> {
  return {
    storeNotifications: "on",
    google: { packageName: PACKAGE, clientEmail: "x@y.z", privateKeyId: "k", privateKeyPem: "-", pubsub: { audience: AUDIENCE, serviceAccount: PUSH_ACCOUNT } },
    ...overrides,
  };
}
const service = (play: Play, cfg = config()) => new GoogleRtdnService(cfg, lifecycle, database, play, async (...args) => getKey(...args));

async function token(claims: Record<string, unknown> = {}, options: { aud?: string; iss?: string; exp?: string | number; key?: CryptoKey } = {}): Promise<string> {
  const jwt = new SignJWT({ email: PUSH_ACCOUNT, email_verified: true, ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(options.iss ?? "https://accounts.google.com")
    .setAudience(options.aud ?? AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(options.exp ?? "5m");
  return jwt.sign(options.key ?? signing);
}
const bearer = async (...args: Parameters<typeof token>) => `Bearer ${await token(...args)}`;

function push(notification: Record<string, unknown> | string, messageId = `${RUN}-m${++seq}`): { message: { data: string; messageId: string } } {
  const json = typeof notification === "string" ? notification : JSON.stringify({ packageName: PACKAGE, eventTimeMillis: String(Date.now()), ...notification });
  return { message: { data: Buffer.from(json).toString("base64"), messageId } };
}
const subscriptionPush = (purchaseToken: string, notificationType = 2) => push({ subscriptionNotification: { version: "1.0", notificationType, purchaseToken } });
const voidedPush = (purchaseToken: string, productType: number, orderId = "GPA.latest", eventMillis = Date.now()) =>
  push({ eventTimeMillis: String(eventMillis), voidedPurchaseNotification: { purchaseToken, orderId, productType } });

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  signing = pair.privateKey;
  getKey = async () => pair.publicKey;
  const moduleRef = await Test.createTestingModule({ imports: [ConfigModule, DatabaseModule, BalanceModule] }).compile();
  context = await moduleRef.init();
  database = moduleRef.get(DatabaseService);
  lifecycle = new StoreLifecycleService(moduleRef.get(PlayerBalance), database);
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await seedDemoProducts(sql);
});

afterAll(async () => {
  await sql.query("DELETE FROM players WHERE id = ANY($1::text[])", [created]);
  await frozenDelete(sql, "admin_audit", "target = ANY($1::text[])", [created]);
  await sql.query("DELETE FROM store_claims WHERE ref LIKE $1", [`%${RUN}%`]);
  await sql.query("DELETE FROM store_notifications WHERE notification_id LIKE $1", [`${RUN}%`]);
  await sql.end();
  await context.close();
});

const logs: string[] = [];
beforeEach(() => {
  logs.length = 0;
  for (const method of ["log", "warn", "error", "debug", "verbose"] as const) {
    vi.spyOn(Logger.prototype, method).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
  }
});
afterEach(() => vi.restoreAllMocks());

async function newPlayer(miles = 0): Promise<string> {
  const id = `firebase:demo-airplane-games:rtdn-${randomUUID()}`;
  created.push(id);
  await sql.query("INSERT INTO players (id, miles, hints, created_at, updated_at) VALUES ($1, $2, 0, now(), now())", [id, miles]);
  if (miles) await sql.query("INSERT INTO miles_ledger (player_id, delta, kind, ref, created_at) VALUES ($1, $2, 'round_award', $3, now())", [id, miles, `seed-${id}`]);
  return id;
}
const ref = (label: string) => `g-${label}-${RUN}-${++seq}`;

/** A granted one-time Miles pack of ours: transaction_ref is the purchase token. */
async function seedMilesPack(playerId: string, amount = 5000): Promise<string> {
  const purchaseToken = ref("pack");
  await sql.query(
    `INSERT INTO store_transactions (store, transaction_ref, player_id, product_id, kind, environment, purchased_at, granted_miles, created_at)
     VALUES ('google', $1, $2, $3, 'miles_pack', 'sandbox', now(), $4, now())`,
    [purchaseToken, playerId, DEMO_MILES_5000, amount],
  );
  await sql.query("INSERT INTO store_claims (store, kind, ref, created_at) VALUES ('google', 'transaction', $1, now())", [purchaseToken]);
  return purchaseToken;
}

/** A Google Pass chain (chain key = purchase token) ending `days` from now; first_class_until follows. */
async function seedPass(playerId: string, days = 30): Promise<{ purchaseToken: string; expires: Date }> {
  const purchaseToken = ref("sub");
  const expires = new Date(Date.now() + days * DAY);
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

const chain = async (purchaseToken: string) => (await sql.query("SELECT status, expires_at FROM store_subscriptions WHERE store = 'google' AND original_ref = $1", [purchaseToken])).rows[0];
const player = async (id: string) => (await sql.query("SELECT miles, version, first_class_until FROM players WHERE id = $1", [id])).rows[0];
const idRecorded = async (messageId: string) => ((await sql.query("SELECT 1 FROM store_notifications WHERE store = 'google' AND notification_id = $1", [messageId])).rowCount ?? 0) > 0;
const refunds = async (playerId: string) => (await sql.query("SELECT granted, clawed, source FROM store_refunds WHERE player_id = $1", [playerId])).rows;

describe("push authentication (OIDC)", () => {
  const ok = push({ testNotification: { version: "1.0" } });

  it("accepts a token of the configured service account, audience and issuer (also the bare issuer form)", async () => {
    const play = fakePlay();
    expect(await service(play).handle(await bearer(), ok)).toEqual({ status: 200, outcome: "test" });
    expect((await service(play).handle(await bearer({}, { iss: "accounts.google.com" }), ok)).status).toBe(200);
  });

  it("refuses wrong audience, wrong email, email_verified false or absent, expired, wrong issuer and a foreign signature with 401", async () => {
    const other = await generateKeyPair("RS256");
    const noClaims = await new SignJWT({ email: PUSH_ACCOUNT, email_verified: true }).setProtectedHeader({ alg: "RS256" }).setIssuer("https://accounts.google.com").setAudience(AUDIENCE).setExpirationTime("5m").sign(signing);
    const cases: Record<string, string> = {
      audience: await bearer({}, { aud: "https://elsewhere.example" }),
      email: await bearer({ email: "someone-else@example-project.iam.gserviceaccount.com" }),
      emailCase: await bearer({ email: PUSH_ACCOUNT.toUpperCase() }),
      unverified: await bearer({ email_verified: false }),
      unverifiedString: await bearer({ email_verified: "true" }),
      expired: await bearer({}, { exp: Math.floor(Date.now() / 1000) - 3600 }),
      issuer: await bearer({}, { iss: "https://evil.example" }),
      foreignKey: await bearer({}, { key: other.privateKey }),
      noIssuedAt: `Bearer ${noClaims}`,
    };
    for (const [name, header] of Object.entries(cases)) {
      const play = fakePlay();
      expect(await service(play).handle(header, ok), name).toEqual({ status: 401, outcome: "unauthorized" });
      expect(play.subscription).not.toHaveBeenCalled();
    }
  });

  it("an unknown kid is 401 (a property of the token), not 503", async () => {
    const noKey = new GoogleRtdnService(config(), lifecycle, database, fakePlay(), async () => {
      throw new errors.JWKSNoMatchingKey();
    });
    expect(await noKey.handle(await bearer(), ok)).toEqual({ status: 401, outcome: "unauthorized" });
  });

  it("refuses a missing header, a non-Bearer header, garbage and alg none with 401", async () => {
    const none = `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(
      JSON.stringify({ iss: "https://accounts.google.com", aud: AUDIENCE, email: PUSH_ACCOUNT, email_verified: true, exp: Math.floor(Date.now() / 1000) + 300 }),
    ).toString("base64url")}.`;
    for (const header of [undefined, "", "Basic abc", "Bearer ", "Bearer not.a.jwt", `Bearer ${none}`]) {
      expect((await service(fakePlay()).handle(header, ok)).status, String(header)).toBe(401);
    }
  });

  it("checks the token before the body: a bad token with a bad body is 401; after a good token a bad body is acknowledged, never 4xx", async () => {
    expect((await service(fakePlay()).handle(undefined, { nonsense: true })).status).toBe(401);
    const play = fakePlay();
    for (const bad of [{ nonsense: true }, null, "text", { message: { data: "e30=" } }, { message: { data: "e30=", messageId: "m".repeat(101) } }, { message: { data: "x".repeat(16_385), messageId: "m" } }]) {
      expect(await service(play).handle(await bearer(), bad), JSON.stringify(bad)?.slice(0, 40)).toEqual({ status: 200, outcome: "malformed_body" });
    }
    // Pub/Sub may add fields: an extra field alone does not make the message malformed.
    expect((await service(play).handle(await bearer(), { ...push({ testNotification: {} }), deliveryAttempt: 2 })).outcome).toBe("test");
    expect(play.subscription).not.toHaveBeenCalled();
  });

  it("a failure to fetch Google's certificates is 503 (Pub/Sub retries), not 401", async () => {
    const down = new GoogleRtdnService(config(), lifecycle, database, fakePlay(), async () => {
      throw new TypeError("fetch failed");
    });
    expect(await down.handle(await bearer(), ok)).toEqual({ status: 503, outcome: "keys_unavailable" });
  });

  it("answers 503 when the push settings are unset or STORE_NOTIFICATIONS=off, before looking at the token", async () => {
    const unset = config({ google: { ...config().google!, pubsub: undefined } });
    expect((await service(fakePlay(), unset).handle(await bearer(), ok)).status).toBe(503);
    expect((await service(fakePlay(), config({ storeNotifications: "off" })).handle(await bearer(), ok)).status).toBe(503);
    expect((await service(fakePlay(), config({ google: undefined })).handle(await bearer(), ok)).status).toBe(503);
  });

  it("no log line carries the token, the purchase token or the message payload", async () => {
    const jwt = await bearer();
    const id = await newPlayer();
    const pass = await seedPass(id);
    const play = fakePlay();
    play.subscription.mockResolvedValue(sub("SUBSCRIPTION_STATE_ACTIVE", new Date(pass.expires.getTime() + DAY)));
    const body = subscriptionPush(pass.purchaseToken);
    await service(play).handle(jwt, body);
    await service(play).handle(`${jwt}x`, body);
    const text = logs.join("\n");
    expect(text).not.toContain(jwt.slice(7, 40));
    expect(text).not.toContain(pass.purchaseToken);
    expect(text).not.toContain(body.message.data);
    expect(text).toContain("google.rtdn type=subscription");
  });
});

describe("message handling", () => {
  it("a test notification, another package, a one-time product notification and unreadable data are acknowledged and change nothing", async () => {
    const play = fakePlay();
    const svc = service(play);
    const header = await bearer();
    expect(await svc.handle(header, push({ testNotification: { version: "1.0" } }))).toMatchObject({ status: 200, outcome: "test" });
    expect(await svc.handle(header, push({ packageName: "com.other.app", subscriptionNotification: { notificationType: 2, purchaseToken: "t" } }))).toMatchObject({ status: 200, outcome: "wrong_package" });
    expect(await svc.handle(header, push({ oneTimeProductNotification: { notificationType: 1, purchaseToken: "t", sku: "s" } }))).toMatchObject({ status: 200, outcome: "ignored" });
    expect(await svc.handle(header, push({ pendingRefundReviewNotification: {} }))).toMatchObject({ status: 200, outcome: "ignored" });
    expect(await svc.handle(header, push("not json"))).toMatchObject({ status: 200, outcome: "malformed" });
    expect(await svc.handle(header, push(JSON.stringify({ subscriptionNotification: { notificationType: "x" } })))).toMatchObject({ status: 200, outcome: "malformed" });
    // A purchase token that is not token-shaped never reaches a URL.
    expect(await svc.handle(header, subscriptionPush("../../etc/passwd"))).toMatchObject({ status: 200, outcome: "malformed" });
    expect(await svc.handle(header, subscriptionPush("a".repeat(1025)))).toMatchObject({ status: 200, outcome: "malformed" });
    expect(play.subscription).not.toHaveBeenCalled();
  });

  describe("subscription notifications: every notification type re-reads, and the state decides", () => {
    const TYPES = [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 17, 18, 19, 20, 14, 21, 99];
    it.each(TYPES)("type %i triggers a re-read of the token and acknowledges", async (type) => {
      const id = await newPlayer();
      const pass = await seedPass(id);
      const play = fakePlay();
      play.subscription.mockResolvedValue(sub("SUBSCRIPTION_STATE_ACTIVE", new Date(pass.expires.getTime() + DAY)));
      expect((await service(play).handle(await bearer(), subscriptionPush(pass.purchaseToken, type))).status).toBe(200);
      expect(play.subscription).toHaveBeenCalledTimes(1);
      expect(play.subscription.mock.calls[0]?.[0]).toBe(pass.purchaseToken);
      expect((await chain(pass.purchaseToken)).expires_at.getTime()).toBe(pass.expires.getTime() + DAY);
    });

    it.each([
      ["SUBSCRIPTION_STATE_ACTIVE", "active"],
      ["SUBSCRIPTION_STATE_CANCELED", "active"],
      ["SUBSCRIPTION_STATE_IN_GRACE_PERIOD", "grace"],
      ["SUBSCRIPTION_STATE_ON_HOLD", "on_hold"],
      ["SUBSCRIPTION_STATE_PAUSED", "on_hold"],
      ["SUBSCRIPTION_STATE_EXPIRED", "expired"],
    ])("state %s becomes chain status %s", async (state, status) => {
      const id = await newPlayer();
      const pass = await seedPass(id);
      const play = fakePlay();
      play.subscription.mockResolvedValue(sub(state, new Date(pass.expires.getTime() + DAY)));
      const body = subscriptionPush(pass.purchaseToken);
      expect((await service(play).handle(await bearer(), body)).status).toBe(200);
      expect((await chain(pass.purchaseToken)).status).toBe(status);
      expect(await idRecorded(body.message.messageId)).toBe(true);
      const until = (await player(id)).first_class_until as Date | null;
      expect(until !== null && until.getTime() > Date.now()).toBe(status === "active" || status === "grace");
    });

    it.each(["SUBSCRIPTION_STATE_PENDING", "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED", "SUBSCRIPTION_STATE_UNSPECIFIED", "SOMETHING_NEW", null])("state %s changes nothing", async (state) => {
      const id = await newPlayer();
      const pass = await seedPass(id);
      const play = fakePlay();
      play.subscription.mockResolvedValue(sub(state, new Date(pass.expires.getTime() + DAY)));
      const body = subscriptionPush(pass.purchaseToken);
      expect(await service(play).handle(await bearer(), body)).toMatchObject({ status: 200, outcome: "ignored_state" });
      expect((await chain(pass.purchaseToken)).status).toBe("active");
      expect(await idRecorded(body.message.messageId)).toBe(false);
    });

    it("a stale state (period ending before the row's expiry) is ignored", async () => {
      const id = await newPlayer();
      const pass = await seedPass(id);
      const play = fakePlay();
      play.subscription.mockResolvedValue(sub("SUBSCRIPTION_STATE_EXPIRED", new Date(pass.expires.getTime() - DAY)));
      await service(play).handle(await bearer(), subscriptionPush(pass.purchaseToken, 13));
      expect((await chain(pass.purchaseToken)).status).toBe("active");
    });

    it("a failed re-read is 503 and records no id; a token Play does not know is acknowledged and its id recorded as ignored; a token of ours without a row is retried while young", async () => {
      const play = fakePlay();
      const body = subscriptionPush(ref("nowhere"));
      play.subscription.mockResolvedValueOnce({ kind: "unavailable" });
      expect(await service(play).handle(await bearer(), body)).toMatchObject({ status: 503, outcome: "read_failed" });
      expect(await idRecorded(body.message.messageId)).toBe(false);
      play.subscription.mockResolvedValueOnce({ kind: "gone" });
      expect(await service(play).handle(await bearer(), body)).toMatchObject({ status: 200, outcome: "token_gone" });
      expect((await sql.query("SELECT outcome FROM store_notifications WHERE notification_id = $1", [body.message.messageId])).rows).toEqual([{ outcome: "ignored" }]);
      const again = subscriptionPush(ref("nowhere"));
      // A token of ours that has no row yet: 503 while the event is young (the app's own POST may not have landed), the store retries.
      play.subscription.mockResolvedValueOnce(sub("SUBSCRIPTION_STATE_ACTIVE", new Date(Date.now() + DAY)));
      expect(await service(play).handle(await bearer(), again)).toMatchObject({ status: 503, outcome: "unknown_reference_retry" });
      expect(await idRecorded(again.message.messageId)).toBe(false);
    });

    it("an unknown token's age is the notification's own event time, not our read time: old => acknowledged and recorded, young => 503", async () => {
      const play = fakePlay();
      play.subscription.mockResolvedValue(sub("SUBSCRIPTION_STATE_ACTIVE", new Date(Date.now() + DAY)));
      const old = push({ eventTimeMillis: String(Date.now() - 2 * 3_600_000), subscriptionNotification: { version: "1.0", notificationType: 2, purchaseToken: ref("never-seen") } });
      expect(await service(play).handle(await bearer(), old)).toMatchObject({ status: 200, outcome: "ignored" });
      expect((await sql.query("SELECT outcome FROM store_notifications WHERE notification_id = $1", [old.message.messageId])).rows).toEqual([{ outcome: "unknown_ref" }]);
      const young = subscriptionPush(ref("never-seen"));
      expect(await service(play).handle(await bearer(), young)).toMatchObject({ status: 503 });
      expect(await idRecorded(young.message.messageId)).toBe(false);
    });

    it("the Play read is stamped with the database time taken before the call (eventAt of the chain row)", async () => {
      const id = await newPlayer();
      const pass = await seedPass(id);
      const play = fakePlay();
      const before = Date.now() - 1000;
      play.subscription.mockResolvedValue(sub("SUBSCRIPTION_STATE_ACTIVE", new Date(pass.expires.getTime() + DAY)));
      await service(play).handle(await bearer(), subscriptionPush(pass.purchaseToken));
      const row = (await sql.query("SELECT last_event_at FROM store_subscriptions WHERE original_ref = $1", [pass.purchaseToken])).rows[0];
      expect(row.last_event_at.getTime()).toBeGreaterThanOrEqual(before);
    });

    it("a redelivered messageId is a no-op and does not read Play again; two parallel deliveries apply once", async () => {
      const id = await newPlayer();
      const pass = await seedPass(id);
      const play = fakePlay();
      play.subscription.mockResolvedValue(sub("SUBSCRIPTION_STATE_ON_HOLD", new Date(pass.expires.getTime() + DAY)));
      const body = subscriptionPush(pass.purchaseToken);
      const header = await bearer();
      const results = await Promise.all([service(play).handle(header, body), service(play).handle(header, body)]);
      expect(results.map((r) => r.status)).toEqual([200, 200]);
      expect((await sql.query("SELECT 1 FROM store_notifications WHERE notification_id = $1", [body.message.messageId])).rowCount).toBe(1);
      const calls = play.subscription.mock.calls.length;
      expect(await service(play).handle(header, body)).toMatchObject({ outcome: "duplicate" });
      expect(play.subscription.mock.calls.length).toBe(calls);
    });
  });

  describe("voided purchases are confirmed against Play before any write", () => {
    it("a one-time purchase Play confirms as voided takes back the Miles still held; a replay of the message does nothing more", async () => {
      const id = await newPlayer(1200);
      const purchaseToken = await seedMilesPack(id, 5000);
      const play = fakePlay();
      play.oneTime.mockResolvedValue({ kind: "ok", value: { voided: true } });
      const body = voidedPush(purchaseToken, 2);
      expect((await service(play).handle(await bearer(), body)).status).toBe(200);
      expect(play.oneTime).toHaveBeenCalledWith(purchaseToken, DEMO_MILES_5000, expect.anything());
      expect((await player(id)).miles).toBe(0);
      expect(await refunds(id)).toEqual([{ granted: 5000, clawed: 1200, source: "google_rtdn" }]);
      expect(await service(play).handle(await bearer(), body)).toMatchObject({ outcome: "duplicate" });
      // The same refund under a new message id is still one refund (store_refunds is unique per transaction).
      expect((await service(play).handle(await bearer(), voidedPush(purchaseToken, 2))).status).toBe(200);
      expect(await refunds(id)).toHaveLength(1);
    });

    it("two identical pushes in parallel refund once", async () => {
      const id = await newPlayer(5000);
      const purchaseToken = await seedMilesPack(id, 5000);
      const play = fakePlay();
      play.oneTime.mockResolvedValue({ kind: "ok", value: { voided: true } });
      const body = voidedPush(purchaseToken, 2);
      const header = await bearer();
      await Promise.all([service(play).handle(header, body), service(play).handle(header, body)]);
      expect(await refunds(id)).toHaveLength(1);
      expect((await sql.query("SELECT delta FROM miles_ledger WHERE player_id = $1 AND kind = 'store_refund'", [id])).rows).toEqual([{ delta: -5000 }]);
    });

    it("Play says not voided: 503 while the event is young, then acknowledged; nothing is written either way", async () => {
      const id = await newPlayer(5000);
      const purchaseToken = await seedMilesPack(id, 5000);
      const play = fakePlay();
      play.oneTime.mockResolvedValue({ kind: "ok", value: { voided: false } });
      const young = voidedPush(purchaseToken, 2);
      expect(await service(play).handle(await bearer(), young)).toMatchObject({ status: 503, outcome: "unconfirmed_retry" });
      const old = voidedPush(purchaseToken, 2, "GPA.x", Date.now() - 2 * 3_600_000);
      expect(await service(play).handle(await bearer(), old)).toMatchObject({ status: 200, outcome: "unconfirmed" });
      expect((await player(id)).miles).toBe(5000);
      expect(await refunds(id)).toEqual([]);
      expect(await idRecorded(young.message.messageId)).toBe(false);
    });

    it("a partial refund (refundType 2) is not acted on unless Play shows nothing left to refund", async () => {
      const id = await newPlayer(5000);
      const purchaseToken = await seedMilesPack(id, 5000);
      const play = fakePlay();
      play.oneTime.mockResolvedValue({ kind: "ok", value: { voided: false } });
      const partial = push({ voidedPurchaseNotification: { purchaseToken, orderId: "GPA.x", productType: 2, refundType: 2 } });
      expect((await service(play).handle(await bearer(), partial)).status).toBe(503);
      expect(await refunds(id)).toEqual([]);
    });

    it("a confirming read that is gone (404/410) is acknowledged and left to the sweep, nothing recorded or written", async () => {
      const id = await newPlayer(5000);
      const purchaseToken = await seedMilesPack(id, 5000);
      const play = fakePlay();
      play.oneTime.mockResolvedValue({ kind: "gone" });
      const body = voidedPush(purchaseToken, 2);
      expect(await service(play).handle(await bearer(), body)).toMatchObject({ status: 200, outcome: "read_gone" });
      expect(await refunds(id)).toEqual([]);
      expect(await idRecorded(body.message.messageId)).toBe(false);
    });

    it("a failed confirmation read is 503 and records no id", async () => {
      const id = await newPlayer(5000);
      const purchaseToken = await seedMilesPack(id, 5000);
      const play = fakePlay();
      play.oneTime.mockResolvedValue({ kind: "unavailable" });
      const body = voidedPush(purchaseToken, 2);
      expect(await service(play).handle(await bearer(), body)).toMatchObject({ status: 503, outcome: "read_failed" });
      expect(await idRecorded(body.message.messageId)).toBe(false);
      expect(await refunds(id)).toEqual([]);
    });

    it("a voided subscription revokes the chain only when Play shows it ended and the order is the latest", async () => {
      const play = fakePlay();
      const header = await bearer();
      const a = await newPlayer();
      const passA = await seedPass(a);
      play.subscription.mockResolvedValue(sub("SUBSCRIPTION_STATE_ACTIVE", passA.expires));
      expect(await service(play).handle(header, voidedPush(passA.purchaseToken, 1))).toMatchObject({ status: 503, outcome: "unconfirmed_retry" });
      expect((await chain(passA.purchaseToken)).status).toBe("active");

      play.subscription.mockResolvedValue(sub("SUBSCRIPTION_STATE_EXPIRED", passA.expires, "GPA.latest"));
      expect((await service(play).handle(header, voidedPush(passA.purchaseToken, 1, "GPA.latest"))).status).toBe(200);
      expect((await chain(passA.purchaseToken)).status).toBe("revoked");
      expect((await player(a)).first_class_until).toBeNull();

      const b = await newPlayer();
      const passB = await seedPass(b);
      play.subscription.mockResolvedValue(sub("SUBSCRIPTION_STATE_EXPIRED", passB.expires, "GPA.latest"));
      await service(play).handle(header, voidedPush(passB.purchaseToken, 1, "GPA.an-earlier-month"));
      expect((await chain(passB.purchaseToken)).status).toBe("active");
    });

    it("a refund of the latest order revokes even when Play shortened expiryTime on refund; an earlier order's refund is acknowledged without the state gate", async () => {
      const play = fakePlay();
      const header = await bearer();
      const a = await newPlayer();
      const pass = await seedPass(a);
      play.subscription.mockResolvedValue(sub("SUBSCRIPTION_STATE_EXPIRED", new Date(pass.expires.getTime() - 20 * DAY), "GPA.latest"));
      expect((await service(play).handle(header, voidedPush(pass.purchaseToken, 1, "GPA.latest"))).status).toBe(200);
      expect((await chain(pass.purchaseToken)).status).toBe("revoked");

      const b = await newPlayer();
      const earlier = await seedPass(b);
      play.subscription.mockResolvedValue(sub("SUBSCRIPTION_STATE_ACTIVE", earlier.expires, "GPA.latest"));
      expect(await service(play).handle(header, voidedPush(earlier.purchaseToken, 1, "GPA.an-earlier-month"))).toMatchObject({ status: 200 });
      expect((await chain(earlier.purchaseToken)).status).toBe("active");
    });

    it("a reference we have not seen is 503 while young (nothing recorded), then acknowledged and recorded", async () => {
      const play = fakePlay();
      const young = voidedPush(ref("never-granted"), 2);
      expect(await service(play).handle(await bearer(), young)).toMatchObject({ status: 503, outcome: "unknown_reference_retry" });
      expect(await idRecorded(young.message.messageId)).toBe(false);
      const old = voidedPush(ref("never-granted"), 2, "GPA.x", Date.now() - 2 * 3_600_000);
      expect((await service(play).handle(await bearer(), old)).status).toBe(200);
      expect(await idRecorded(old.message.messageId)).toBe(true);
      expect(play.oneTime).not.toHaveBeenCalled();
    });

    it("another product type is acknowledged and ignored", async () => {
      expect(await service(fakePlay()).handle(await bearer(), voidedPush("t", 7))).toMatchObject({ status: 200, outcome: "ignored_product_type" });
    });
  });
});

describe("GoogleVoidedSweep (hourly backstop)", () => {
  const entry = (purchaseToken: string, orderId: string | null = null) => ({ purchaseToken, orderId, voidedAt: new Date() });
  const sweepOf = (play: Play, sleep = vi.fn(async () => undefined)) => ({ sweep: new GoogleVoidedSweep(lifecycle, database, play, { pauseMs: 7, sleep }), sleep });
  const window = () => ({ startTime: new Date(Date.now() - DAY), endTime: new Date() });

  it("pages with a pause, refunds a consumable and revokes a Pass chain without asking Play for the one-time purchase, skips what is not ours", async () => {
    const a = await newPlayer(5000);
    const packToken = await seedMilesPack(a, 5000);
    const b = await newPlayer();
    const pass = await seedPass(b);
    const play = fakePlay();
    play.list
      .mockResolvedValueOnce({ kind: "ok", value: { entries: [entry(packToken), entry(ref("foreign"))], nextPageToken: "page-2" } })
      .mockResolvedValueOnce({ kind: "ok", value: { entries: [entry(pass.purchaseToken, "GPA.latest")], nextPageToken: null } });
    play.subscription.mockResolvedValue(sub("SUBSCRIPTION_STATE_EXPIRED", pass.expires, "GPA.latest"));
    const { sweep, sleep } = sweepOf(play);
    expect(await sweep.run(window())).toEqual({ seen: 3, applied: 2, ignored: 0, skipped: 1, complete: true });
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(7);
    expect(play.list.mock.calls[1]?.[0]).toMatchObject({ pageToken: "page-2" });
    expect(play.oneTime).not.toHaveBeenCalled();
    expect(await refunds(a)).toEqual([{ granted: 5000, clawed: 5000, source: "google_voided" }]);
    expect((await chain(pass.purchaseToken)).status).toBe("revoked");
  });

  it("replaying the same window changes nothing", async () => {
    const a = await newPlayer(5000);
    const packToken = await seedMilesPack(a, 5000);
    const play = fakePlay();
    play.list.mockResolvedValue({ kind: "ok", value: { entries: [entry(packToken)], nextPageToken: null } });
    const { sweep } = sweepOf(play);
    expect(await sweep.run(window())).toMatchObject({ applied: 1, complete: true });
    const version = (await player(a)).version;
    expect(await sweep.run(window())).toMatchObject({ applied: 0, ignored: 1, complete: true });
    expect((await player(a)).version).toBe(version);
    expect(await refunds(a)).toHaveLength(1);
  });

  it("a failed page or a failed subscription re-read leaves the window incomplete; the earlier work stays", async () => {
    const a = await newPlayer(5000);
    const packToken = await seedMilesPack(a, 5000);
    const play = fakePlay();
    play.list.mockResolvedValueOnce({ kind: "ok", value: { entries: [entry(packToken)], nextPageToken: "p2" } }).mockResolvedValueOnce({ kind: "unavailable" });
    expect(await sweepOf(play).sweep.run(window())).toMatchObject({ applied: 1, complete: false });

    const b = await newPlayer();
    const pass = await seedPass(b);
    play.list.mockReset().mockResolvedValue({ kind: "ok", value: { entries: [entry(pass.purchaseToken, "GPA.latest")], nextPageToken: null } });
    play.subscription.mockResolvedValue({ kind: "unavailable" });
    expect(await sweepOf(play).sweep.run(window())).toMatchObject({ applied: 0, complete: false });
    expect((await chain(pass.purchaseToken)).status).toBe("active");
  });

  it("a voided Pass sweep revokes the latest order although Play shortened expiryTime", async () => {
    const b = await newPlayer();
    const pass = await seedPass(b);
    const play = fakePlay();
    play.list.mockResolvedValue({ kind: "ok", value: { entries: [entry(pass.purchaseToken, "GPA.latest")], nextPageToken: null } });
    play.subscription.mockResolvedValue(sub("SUBSCRIPTION_STATE_EXPIRED", new Date(pass.expires.getTime() - 20 * DAY), "GPA.latest"));
    expect(await sweepOf(play).sweep.run(window())).toMatchObject({ applied: 1, complete: true });
    expect((await chain(pass.purchaseToken)).status).toBe("revoked");
  });

  it("stops between pages and entries when aborted, and at the page cap, reporting an incomplete window", async () => {
    const a = await newPlayer(5000);
    const packToken = await seedMilesPack(a, 5000);
    const play = fakePlay();
    play.list.mockResolvedValue({ kind: "ok", value: { entries: [entry(packToken)], nextPageToken: "more" } });
    const controller = new AbortController();
    controller.abort();
    expect(await sweepOf(play).sweep.run(window(), controller.signal)).toMatchObject({ seen: 0, complete: false });
    expect(play.list).not.toHaveBeenCalled();

    const mid = new AbortController();
    const { sweep } = sweepOf(play, vi.fn(async (): Promise<undefined> => void mid.abort()));
    expect(await sweep.run(window(), mid.signal)).toMatchObject({ seen: 1, complete: false });
    expect(play.list).toHaveBeenCalledTimes(1);

    play.list.mockClear();
    expect(await sweepOf(play).sweep.run(window())).toMatchObject({ complete: false });
    expect(play.list).toHaveBeenCalledTimes(50);
  });

  it("keeps the window within 30 days", async () => {
    const play = fakePlay();
    play.list.mockResolvedValue({ kind: "ok", value: { entries: [], nextPageToken: null } });
    const end = new Date();
    await sweepOf(play).sweep.run({ startTime: new Date(end.getTime() - 90 * DAY), endTime: end });
    expect((play.list.mock.calls[0]?.[0] as { startTime: Date }).startTime.getTime()).toBe(end.getTime() - 30 * DAY);
  });
});
