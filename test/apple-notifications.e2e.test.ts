import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { VerificationException, VerificationStatus } from "@apple/app-store-server-library";
import pg from "pg";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BalanceModule } from "../src/balance/balance.module.js";
import { APP_CONFIG, ConfigModule } from "../src/config/config.module.js";
import type { AppConfig, AppleStoreConfig } from "../src/config/config.module.js";
import { ApiExceptionFilter } from "../src/common/api-exception.filter.js";
import { DatabaseModule } from "../src/database/database.module.js";
import type { AppleHistoryClient } from "../src/purchases/apple-store-verifier.js";
import { FakeAppleNotificationDecoder, fakeApplePayload } from "../src/store/apple-notification-fake.js";
import { AppleNotificationsController } from "../src/store/apple-notifications.controller.js";
import {
  APPLE_HISTORY_CLIENTS,
  APPLE_NOTIFICATION_DECODER,
  AppleCatchUp,
  AppleNotificationService,
  SignedDataAppleNotificationDecoder,
} from "../src/store/apple-notifications.js";
import type { AppleNotificationVerifier } from "../src/store/apple-notifications.js";
import { StoreLifecycleService } from "../src/store/lifecycle/store-lifecycle.service.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { DEMO_MILES_5000, DEMO_PASS_MONTHLY, seedDemoProducts } from "./store-helpers.js";

// docs/plans/store-lifecycle.md S3 (T33): the Apple receiver and catch-up against the test database, with the fake decoder
// (unsigned fixtures). Real JWS chain verification is not proven here: only the garbage-JWS negative test uses the real library.

const RUN = randomUUID().slice(0, 8);
const DAY = 86_400_000;
const PATH = "/v1/store/notifications/apple";
const created: string[] = [];
let sql: pg.Pool;
let app: INestApplication;
let server: ReturnType<INestApplication["getHttpServer"]>;
let catchUp: AppleCatchUp;
let history: AppleHistoryClient | undefined;
let seq = 0;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule, DatabaseModule, BalanceModule],
    controllers: [AppleNotificationsController],
    providers: [
      StoreLifecycleService,
      AppleNotificationService,
      AppleCatchUp,
      { provide: APPLE_NOTIFICATION_DECODER, useFactory: (config: AppConfig) => new FakeAppleNotificationDecoder(config), inject: [APP_CONFIG] },
      { provide: APPLE_HISTORY_CLIENTS, useValue: { sandbox: { getNotificationHistory: (...args: Parameters<AppleHistoryClient["getNotificationHistory"]>) => history!.getNotificationHistory(...args) } } },
    ],
  }).compile();
  app = moduleRef.createNestApplication();
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.init();
  server = app.getHttpServer();
  catchUp = moduleRef.get(AppleCatchUp);
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await seedDemoProducts(sql);
});

afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await sql.query("DELETE FROM players WHERE id = ANY($1::text[])", [created]);
  await frozenDelete(sql, "admin_audit", "target = ANY($1::text[])", [created]);
  await sql.query("DELETE FROM store_claims WHERE ref LIKE $1", [`%${RUN}%`]);
  await sql.query("DELETE FROM store_notifications WHERE notification_id LIKE $1", [`${RUN}%`]);
  await sql.end();
  await app.close();
});

async function newPlayer(miles = 0): Promise<string> {
  const id = `firebase:demo-airplane-games:an-${randomUUID()}`;
  created.push(id);
  await sql.query("INSERT INTO players (id, miles, created_at, updated_at) VALUES ($1, $2, now(), now())", [id, miles]);
  if (miles) await sql.query("INSERT INTO miles_ledger (player_id, delta, kind, ref, created_at) VALUES ($1, $2, 'round_award', $3, now())", [id, miles, `seed-${id}`]);
  return id;
}

async function seedPass(playerId: string, status = "active"): Promise<{ original: string; expires: Date }> {
  const original = `ap-orig-${RUN}-${++seq}`;
  const expires = new Date(Math.floor((Date.now() + 30 * DAY) / 1000) * 1000);
  await sql.query(
    `INSERT INTO store_transactions (store, transaction_ref, player_id, product_id, kind, environment, original_ref, purchased_at, granted_until, created_at)
     VALUES ('apple', $1, $2, $3, 'first_class_pass', 'sandbox', $1, now(), $4, now())`,
    [original, playerId, DEMO_PASS_MONTHLY, expires],
  );
  await sql.query(
    `INSERT INTO store_subscriptions (store, original_ref, player_id, product_id, status, expires_at, period_expires_at, state_as_of, last_event_at, created_at, updated_at)
     VALUES ('apple', $1, $2, $3, $4, $5, $5, now() - interval '1 minute', now() - interval '1 minute', now(), now())`,
    [original, playerId, DEMO_PASS_MONTHLY, status, expires],
  );
  return { original, expires };
}

async function seedMilesPack(playerId: string): Promise<string> {
  const transactionRef = `ap-miles-${RUN}-${++seq}`;
  await sql.query(
    `INSERT INTO store_transactions (store, transaction_ref, player_id, product_id, kind, environment, purchased_at, granted_miles, created_at)
     VALUES ('apple', $1, $2, $3, 'miles_pack', 'sandbox', now(), 5000, now())`,
    [transactionRef, playerId, DEMO_MILES_5000],
  );
  await sql.query("INSERT INTO store_claims (store, kind, ref, created_at) VALUES ('apple', 'transaction', $1, now())", [transactionRef]);
  return transactionRef;
}

type Tx = { transactionId: string; originalTransactionId: string | null; expiresDate: Date | null; appAccountToken?: string | null };
type Spec = { id?: string; sub?: string; env?: "production" | "sandbox"; tx?: Tx; grace?: Date; signedDate?: Date };
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
function payload(type: string, spec: Spec = {}): string {
  return fakeApplePayload({
    notification: {
      notificationId: spec.id ?? `${RUN}-${++seq}`,
      type,
      subtype: spec.sub ?? null,
      environment: spec.env ?? "sandbox",
      signedDate: (spec.signedDate ?? new Date()).toISOString(),
      transaction: spec.tx ? { ...spec.tx, expiresDate: iso(spec.tx.expiresDate), appAccountToken: spec.tx.appAccountToken ?? null } : null,
      gracePeriodExpiresDate: iso(spec.grace),
    },
  });
}
const send = (signedPayload: string) => request(server).post(PATH).send({ signedPayload });
const chain = async (original: string) => (await sql.query("SELECT status, expires_at FROM store_subscriptions WHERE store = 'apple' AND original_ref = $1", [original])).rows[0];
const notificationRows = async (id: string) => (await sql.query("SELECT type, subtype FROM store_notifications WHERE store = 'apple' AND notification_id = $1", [id])).rows;
const passTx = (original: string, expires: Date | null): Tx => ({ transactionId: original, originalTransactionId: original, expiresDate: expires });

describe("mapping table (docs/plans/store-lifecycle.md)", () => {
  const later = (e: Date) => new Date(e.getTime() + 30 * DAY);
  const cases: { type: string; sub?: string; prior?: string; expect: (e: Date) => { status: string; expires: Date } }[] = [
    ...["SUBSCRIBED", "DID_RENEW", "OFFER_REDEEMED", "RENEWAL_EXTENDED", "RENEWAL_EXTENSION"].map((type) => ({
      type,
      expect: (e: Date) => ({ status: "active", expires: later(e) }),
    })),
    { type: "DID_FAIL_TO_RENEW", sub: "GRACE_PERIOD", expect: (e) => ({ status: "grace", expires: new Date(e.getTime() + 16 * DAY) }) },
    { type: "DID_FAIL_TO_RENEW", expect: (e) => ({ status: "billing_retry", expires: e }) },
    { type: "GRACE_PERIOD_EXPIRED", expect: (e) => ({ status: "billing_retry", expires: e }) },
    { type: "EXPIRED", sub: "VOLUNTARY", expect: (e) => ({ status: "expired", expires: e }) },
    { type: "REFUND", expect: (e) => ({ status: "revoked", expires: e }) },
    { type: "REVOKE", expect: (e) => ({ status: "revoked", expires: e }) },
    { type: "REFUND_REVERSED", prior: "revoked", expect: (e) => ({ status: "active", expires: e }) },
  ];
  it.each(cases)("$type $sub", async ({ type, sub, prior, expect: want }) => {
    const id = await newPlayer();
    const { original, expires } = await seedPass(id, prior);
    const renewing = ["SUBSCRIBED", "DID_RENEW", "OFFER_REDEEMED", "RENEWAL_EXTENDED", "RENEWAL_EXTENSION"].includes(type);
    const periodEnd = renewing ? later(expires) : expires;
    const notificationId = `${RUN}-map-${++seq}`;
    const response = await send(payload(type, { id: notificationId, sub, tx: passTx(original, periodEnd), grace: new Date(expires.getTime() + 16 * DAY) }));
    expect(response.status).toBe(200);
    const expected = want(expires);
    const row = await chain(original);
    expect(row.status).toBe(expected.status);
    expect(row.expires_at.getTime()).toBe(expected.expires.getTime());
    expect(await notificationRows(notificationId)).toEqual([{ type, subtype: sub ?? null }]);
  });

  it.each(["CONSUMPTION_REQUEST", "REFUND_DECLINED", "DID_CHANGE_RENEWAL_STATUS", "DID_CHANGE_RENEWAL_PREF", "PRICE_INCREASE", "TEST", "ONE_TIME_CHARGE", "SOMETHING_NEW_FROM_APPLE"])(
    "%s is acknowledged, recorded and changes nothing",
    async (type) => {
      const id = await newPlayer();
      const { original, expires } = await seedPass(id);
      const notificationId = `${RUN}-ign-${++seq}`;
      expect((await send(payload(type, { id: notificationId, tx: passTx(original, later(expires)) }))).status).toBe(200);
      expect(await chain(original)).toMatchObject({ status: "active" });
      expect((await chain(original)).expires_at.getTime()).toBe(expires.getTime());
      expect((await notificationRows(notificationId)).length).toBe(1);
    },
  );

  it("a payload without a transaction (a summary) is recorded and ignored", async () => {
    const notificationId = `${RUN}-sum-${++seq}`;
    expect((await send(payload("RENEWAL_EXTENSION", { id: notificationId, sub: "SUMMARY" }))).status).toBe(200);
    expect((await notificationRows(notificationId)).length).toBe(1);
  });

  it("a Miles pack REFUND takes back what is held (consumable, from our own row)", async () => {
    const id = await newPlayer(1200);
    const ref = await seedMilesPack(id);
    expect((await send(payload("REFUND", { tx: { transactionId: ref, originalTransactionId: ref, expiresDate: null } }))).status).toBe(200);
    expect((await sql.query("SELECT miles FROM players WHERE id = $1", [id])).rows[0].miles).toBe(0);
    expect((await sql.query("SELECT clawed, source FROM store_refunds WHERE player_id = $1", [id])).rows).toEqual([{ clawed: 1200, source: "apple_notification" }]);
  });
});

describe("idempotency and ownership", () => {
  it("the same notificationUUID twice, and in parallel, applies once", async () => {
    const id = await newPlayer(5000);
    const ref = await seedMilesPack(id);
    const body = payload("REFUND", { id: `${RUN}-dup-${++seq}`, tx: { transactionId: ref, originalTransactionId: ref, expiresDate: null } });
    const results = await Promise.all([send(body), send(body), send(body)]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect((await send(body)).status).toBe(200);
    expect((await sql.query("SELECT count(*)::int AS n FROM store_refunds WHERE player_id = $1", [id])).rows[0].n).toBe(1);
    expect((await sql.query("SELECT count(*)::int AS n FROM miles_ledger WHERE player_id = $1 AND kind = 'store_refund'", [id])).rows[0].n).toBe(1);
    expect((await sql.query("SELECT miles FROM players WHERE id = $1", [id])).rows[0].miles).toBe(0);
  });

  it("a payload environment that differs from the owner row is ignored", async () => {
    const id = await newPlayer();
    const { original, expires } = await seedPass(id); // the row is sandbox
    expect((await send(payload("EXPIRED", { env: "production", tx: passTx(original, expires) }))).status).toBe(200);
    expect((await chain(original)).status).toBe("active");
  });

  it("an appAccountToken that is not the owner's is ignored", async () => {
    const id = await newPlayer();
    const { original, expires } = await seedPass(id);
    expect((await send(payload("EXPIRED", { tx: { ...passTx(original, expires), appAccountToken: randomUUID() } }))).status).toBe(200);
    expect((await chain(original)).status).toBe("active");
  });

  it("a refund for an unseen reference is 503 while young (no id recorded), then dropped with 200 when old", async () => {
    const tx = { transactionId: `ap-unseen-${RUN}-${++seq}`, originalTransactionId: null, expiresDate: null };
    const young = `${RUN}-young-${++seq}`;
    const response = await send(payload("REFUND", { id: young, tx }));
    expect(response.status).toBe(503);
    expect(response.headers["retry-after"]).toBeDefined();
    expect(response.body.error.code).toBe("service_unavailable");
    expect(await notificationRows(young)).toEqual([]);
    const old = `${RUN}-old-${++seq}`;
    expect((await send(payload("REFUND", { id: old, tx, signedDate: new Date(Date.now() - 2 * 3_600_000) }))).status).toBe(200);
    expect((await notificationRows(old)).length).toBe(1);
  });
});

describe("request handling", () => {
  it("strict body: missing, extra, wrong type and oversize are 400 invalid_request", async () => {
    for (const body of [{}, { signedPayload: "a.b.c", extra: 1 }, { signedPayload: 5 }, { signedPayload: "" }, { signedPayload: "a".repeat(65_537) }]) {
      const response = await request(server).post(PATH).send(body);
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe("invalid_request");
    }
  });

  it("a payload that is not JWS-shaped is 400 before any decoding", async () => {
    expect((await send("not a jws")).status).toBe(400);
  });

  it("a bad signature is 400, a failure of ours is 503 with Retry-After", async () => {
    expect((await send(fakeApplePayload({ result: "invalid" }))).status).toBe(400);
    const response = await send(fakeApplePayload({ result: "unavailable" }));
    expect(response.status).toBe(503);
    expect(response.headers["retry-after"]).toBe("60");
  });

  it("logs hashes only: no payload, token, transaction reference or notification id", async () => {
    const lines: string[] = [];
    for (const level of ["log", "warn", "error"] as const) vi.spyOn(Logger.prototype, level).mockImplementation((message: unknown) => void lines.push(String(message)));
    const id = await newPlayer();
    const { original, expires } = await seedPass(id);
    const notificationId = `${RUN}-log-${++seq}`;
    const token = randomUUID();
    const body = payload("EXPIRED", { id: notificationId, tx: { ...passTx(original, expires), appAccountToken: token } });
    await send(body);
    await send(payload("REFUND", { tx: { transactionId: `ap-unseen-${RUN}-${++seq}`, originalTransactionId: null, expiresDate: null } }));
    const text = lines.join("\n");
    expect(text).toContain("notificationIdHash");
    for (const secret of [body, notificationId, token, original, "ap-unseen"]) expect(text).not.toContain(secret);
  });
});

describe("catch-up", () => {
  it("pages through failures, feeds each payload to the handler, bounds the window to 7 days, and replays safely", async () => {
    const id = await newPlayer(5000);
    const ref = await seedMilesPack(id);
    const pass = await seedPass(await newPlayer());
    const refundBody = payload("REFUND", { id: `${RUN}-cu1-${++seq}`, tx: { transactionId: ref, originalTransactionId: ref, expiresDate: null } });
    const expireBody = payload("EXPIRED", { id: `${RUN}-cu2-${++seq}`, tx: passTx(pass.original, pass.expires) });
    const calls: { token: string | null; request: Record<string, unknown> }[] = [];
    history = {
      getNotificationHistory: (token, req) => {
        calls.push({ token, request: { ...req } });
        return Promise.resolve(
          token === null
            ? { hasMore: true, paginationToken: "page-2", notificationHistory: [{ signedPayload: refundBody }] }
            : { hasMore: false, paginationToken: "ignored", notificationHistory: [{ signedPayload: expireBody }, { signedPayload: "not-a-jws" }] },
        );
      },
    };
    const first = await catchUp.run(new Date(Date.now() - 30 * DAY));
    expect(first).toMatchObject({ pages: 2, processed: 2, failed: 1, environmentsFailed: 0 });
    expect(calls.map((c) => c.token)).toEqual([null, "page-2"]);
    const { startDate, endDate, onlyFailures } = calls[0]!.request as { startDate: number; endDate: number; onlyFailures: boolean };
    expect(onlyFailures).toBe(true);
    expect(endDate - startDate).toBeLessThanOrEqual(7 * DAY);
    expect((await chain(pass.original)).status).toBe("expired");
    const second = await catchUp.run(new Date(Date.now() - DAY));
    expect(second.processed).toBe(2);
    expect((await sql.query("SELECT count(*)::int AS n FROM store_refunds WHERE player_id = $1", [id])).rows[0].n).toBe(1);
  });

  it("a failing client is counted and logged, not thrown", async () => {
    vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    history = { getNotificationHistory: () => Promise.reject(new Error("network down")) };
    expect(await catchUp.run(new Date())).toMatchObject({ pages: 0, environmentsFailed: 1 });
  });
});

describe("decoder", () => {
  const verifier = (fail?: VerificationStatus | Error): AppleNotificationVerifier => ({
    verifyAndDecodeNotification: () =>
      fail === undefined
        ? Promise.resolve({ notificationType: "TEST", notificationUUID: "u-1", signedDate: 1_700_000_000_000 })
        : Promise.reject(fail instanceof Error ? fail : new VerificationException(fail)),
    verifyAndDecodeTransaction: () => Promise.reject(new Error("unused")),
    verifyAndDecodeRenewalInfo: () => Promise.reject(new Error("unused")),
  });
  const decode = (production: AppleNotificationVerifier, sandbox: AppleNotificationVerifier) => {
    vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    return new SignedDataAppleNotificationDecoder({ production, sandbox }).decode("a.b.c");
  };
  const S = VerificationStatus;

  it("production first; INVALID_ENVIRONMENT or INVALID_APP_IDENTIFIER there falls to sandbox", async () => {
    expect(await decode(verifier(), verifier(S.VERIFICATION_FAILURE))).toMatchObject({ kind: "ok", notification: { environment: "production", notificationId: "u-1" } });
    expect(await decode(verifier(S.INVALID_ENVIRONMENT), verifier())).toMatchObject({ kind: "ok", notification: { environment: "sandbox" } });
    expect(await decode(verifier(S.INVALID_APP_IDENTIFIER), verifier())).toMatchObject({ kind: "ok", notification: { environment: "sandbox" } });
  });

  it("bad signature, chain or environment is invalid", async () => {
    expect(await decode(verifier(S.VERIFICATION_FAILURE), verifier())).toEqual({ kind: "invalid" });
    expect(await decode(verifier(S.INVALID_CHAIN_LENGTH), verifier())).toEqual({ kind: "invalid" });
    expect(await decode(verifier(S.INVALID_CERTIFICATE), verifier())).toEqual({ kind: "invalid" });
    expect(await decode(verifier(S.INVALID_ENVIRONMENT), verifier(S.INVALID_ENVIRONMENT))).toEqual({ kind: "invalid" });
  });

  it("INVALID_APP_IDENTIFIER and retryable failures are unavailable (ours)", async () => {
    expect(await decode(verifier(S.RETRYABLE_VERIFICATION_FAILURE), verifier())).toEqual({ kind: "unavailable" });
    expect(await decode(verifier(S.INVALID_APP_IDENTIFIER), verifier(S.INVALID_APP_IDENTIFIER))).toEqual({ kind: "unavailable" });
    // A production payload (sandbox says wrong environment) whose app id the production verifier refused: our APPLE_APP_APPLE_ID.
    expect(await decode(verifier(S.INVALID_APP_IDENTIFIER), verifier(S.INVALID_ENVIRONMENT))).toEqual({ kind: "unavailable" });
  });

  it("a plain Error (an undecodable payload) is invalid, not unavailable", async () => {
    expect(await decode(verifier(new Error("boom")), verifier())).toEqual({ kind: "invalid" });
  });

  it("the real SignedDataVerifier answers invalid for a garbage JWS (no network)", async () => {
    const config: AppleStoreConfig = { bundleId: "com.example.test", keyId: "ABCDE12345", issuerId: "issuer", appAppleId: 1234567890, privateKeyPem: "" };
    const decoder = SignedDataAppleNotificationDecoder.fromConfig(config, { enableOnlineChecks: false });
    for (const garbage of ["garbage", "a.b.c", `${Buffer.from("{}").toString("base64url")}.${Buffer.from("{}").toString("base64url")}.AAAA`, "AAAA.BBBB.CCCC", "e30.e30.e30"]) {
      expect(await decoder.decode(garbage)).toEqual({ kind: "invalid" });
    }
  });
});

describe("fake decoder guard", () => {
  it("cannot be built under APP_ENV=production or outside a demo- Firebase project", () => {
    expect(() => new FakeAppleNotificationDecoder({ appEnv: "production", firebaseProjectId: "demo-airplane-games" })).toThrow();
    expect(() => new FakeAppleNotificationDecoder({ appEnv: "development", firebaseProjectId: "airplane-games-9fe1e" })).toThrow();
    expect(() => new FakeAppleNotificationDecoder({ appEnv: "test", firebaseProjectId: "demo-airplane-games" })).not.toThrow();
  });
});
