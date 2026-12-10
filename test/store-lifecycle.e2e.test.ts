import { randomUUID } from "node:crypto";
import { Test } from "@nestjs/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BalanceModule } from "../src/balance/balance.module.js";
import { PlayerBalance } from "../src/balance/player-balance.js";
import { APP_CONFIG, ConfigModule } from "../src/config/config.module.js";
import type { AppConfig } from "../src/config/config.module.js";
import { DatabaseModule, DatabaseService } from "../src/database/database.module.js";
import { FakeStoreVerifier, fakeReference } from "../src/purchases/fake-store-verifier.js";
import { claimSubscription, recordNotificationId } from "../src/purchases/purchase-grant.js";
import { PurchasesService } from "../src/purchases/purchases.service.js";
import type { StoreVerifier } from "../src/purchases/store-verifier.js";
import { StoreLifecycleService } from "../src/store/lifecycle/store-lifecycle.service.js";
import type { LifecycleEvent } from "../src/store/lifecycle/store-lifecycle.service.js";
import type { INestApplicationContext } from "@nestjs/common";
import { frozenDelete } from "./frozen-cleanup.js";
import { DEMO_MILES_5000, DEMO_PASS_MONTHLY, seedDemoProducts } from "./store-helpers.js";

// docs/plans/store-lifecycle.md S2: the lifecycle core against the real test database (no HTTP, no store).

const RUN = randomUUID().slice(0, 8);
const DAY = 86_400_000;
const created: string[] = [];
let context: INestApplicationContext;
let balance: PlayerBalance;
let database: DatabaseService;
let config: AppConfig;
let service: StoreLifecycleService;
let sql: pg.Pool;
let seq = 0;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [ConfigModule, DatabaseModule, BalanceModule] }).compile();
  context = await moduleRef.init();
  balance = moduleRef.get(PlayerBalance);
  database = moduleRef.get(DatabaseService);
  config = moduleRef.get<AppConfig>(APP_CONFIG);
  service = new StoreLifecycleService(balance, database);
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await seedDemoProducts(sql);
});

afterAll(async () => {
  await sql.query("DELETE FROM players WHERE id = ANY($1::text[])", [created]);
  await frozenDelete(sql, "admin_audit", "target = ANY($1::text[])", [created]);
  await sql.query("DELETE FROM store_claims WHERE ref LIKE $1", [`%${RUN}%`]);
  await sql.query("DELETE FROM store_notifications WHERE notification_id LIKE $1", [`${RUN}%`]);
  await sql.query("DELETE FROM store_ack_queue WHERE purchase_token LIKE $1", [`%${RUN}%`]);
  await sql.end();
  await context.close();
});

async function newPlayer(opts: { miles?: number; hints?: number } = {}): Promise<string> {
  const id = `firebase:demo-airplane-games:sl-${randomUUID()}`;
  created.push(id);
  await sql.query("INSERT INTO players (id, miles, hints, created_at, updated_at) VALUES ($1, $2, $3, now(), now())", [id, opts.miles ?? 0, opts.hints ?? 0]);
  if (opts.miles) await sql.query("INSERT INTO miles_ledger (player_id, delta, kind, ref, created_at) VALUES ($1, $2, 'round_award', $3, now())", [id, opts.miles, `seed-${id}`]);
  if (opts.hints) await sql.query("INSERT INTO hint_ledger (player_id, delta, kind, ref, created_at) VALUES ($1, $2, 'starter', 'starter', now())", [id, opts.hints]);
  return id;
}

const player = async (id: string) => (await sql.query("SELECT miles, hints, version, first_class_until FROM players WHERE id = $1", [id])).rows[0];
const ref = (label: string) => `tx-${label}-${RUN}-${++seq}`;

/** A granted consumable of ours, with the store_claims tombstone the grant writes. */
async function seedConsumable(playerId: string, kind: "miles_pack" | "hint_pack", amount: number): Promise<string> {
  const transactionRef = ref(kind);
  await sql.query(
    `INSERT INTO store_transactions (store, transaction_ref, player_id, product_id, kind, environment, purchased_at, granted_hints, granted_miles, created_at)
     VALUES ('apple', $1, $2, $3, $4, 'sandbox', now(), $5, $6, now())`,
    [transactionRef, playerId, kind === "miles_pack" ? DEMO_MILES_5000 : "aa.hints.5", kind, kind === "hint_pack" ? amount : null, kind === "miles_pack" ? amount : null],
  );
  await sql.query("INSERT INTO store_claims (store, kind, ref, created_at) VALUES ('apple', 'transaction', $1, now())", [transactionRef]);
  return transactionRef;
}

/** A Pass chain of ours (one transaction row, one subscription row) ending `days` from now; first_class_until follows. */
async function seedPass(playerId: string, days = 30): Promise<{ original: string; transactionRef: string; expires: Date }> {
  const original = ref("orig");
  const transactionRef = original;
  const expires = new Date(Date.now() + days * DAY);
  await sql.query(
    `INSERT INTO store_transactions (store, transaction_ref, player_id, product_id, kind, environment, original_ref, purchased_at, granted_until, created_at)
     VALUES ('apple', $1, $2, $3, 'first_class_pass', 'sandbox', $1, now(), $4, now())`,
    [transactionRef, playerId, DEMO_PASS_MONTHLY, expires],
  );
  await sql.query(
    `INSERT INTO store_subscriptions (store, original_ref, player_id, product_id, status, expires_at, period_expires_at, state_as_of, last_event_at, created_at, updated_at)
     VALUES ('apple', $1, $2, $3, 'active', $4, $4, now() - interval '1 minute', now() - interval '1 minute', now(), now())`,
    [original, playerId, DEMO_PASS_MONTHLY, expires],
  );
  await sql.query("UPDATE players SET first_class_until = $2 WHERE id = $1", [playerId, expires]);
  return { original, transactionRef, expires };
}

const refund = (transactionRef: string, extra: Partial<Extract<LifecycleEvent, { kind: "refund" }>> = {}): LifecycleEvent => ({
  kind: "refund",
  store: "apple",
  transactionRef,
  originalRef: null,
  eventAt: new Date(),
  source: "apple_notification",
  ...extra,
});
const state = (originalRef: string, status: "active" | "grace" | "expired", expiresAt: Date, periodExpiresAt = expiresAt, eventAt = new Date(), store: "apple" | "google" = "apple"): LifecycleEvent => ({
  kind: "subscription_state",
  store,
  originalRef,
  status,
  expiresAt,
  periodExpiresAt,
  eventAt,
});
const outcomeOf = async (notificationId: string) => (await sql.query("SELECT outcome FROM store_notifications WHERE notification_id = $1", [notificationId])).rows[0]?.outcome ?? null;
const chain = async (original: string) => (await sql.query("SELECT status, expires_at FROM store_subscriptions WHERE store = 'apple' AND original_ref = $1", [original])).rows[0];
const count = async (query: string, params: unknown[]) => (await sql.query(query, params)).rows[0].n as number;

describe("consumable refund clawback (MP-3 / R5)", () => {
  it("an unspent Miles pack takes back all of it: ledger row, refund row, audit row, version +1", async () => {
    const id = await newPlayer({ miles: 5000 });
    const transactionRef = await seedConsumable(id, "miles_pack", 5000);
    const before = await player(id);
    expect(await service.apply(refund(transactionRef))).toBe("applied");
    const after = await player(id);
    expect(after.miles).toBe(0);
    expect(after.version).toBe(before.version + 1);
    expect((await sql.query("SELECT delta, ref FROM miles_ledger WHERE player_id = $1 AND kind = 'store_refund'", [id])).rows).toEqual([{ delta: -5000, ref: `apple:${transactionRef}` }]);
    const row = (await sql.query("SELECT granted, clawed, kind, source, store FROM store_refunds WHERE player_id = $1", [id])).rows;
    expect(row).toEqual([{ granted: 5000, clawed: 5000, kind: "miles_pack", source: "apple_notification", store: "apple" }]);
    const audit = (await sql.query("SELECT actor, target, detail FROM admin_audit WHERE action = 'store_refund' AND target = $1", [id])).rows;
    expect(audit).toEqual([{ actor: "store:apple_notification", target: id, detail: { store: "apple", productKind: "miles_pack", granted: 5000, clawed: 5000, shortfall: 0 } }]);
    expect(JSON.stringify(audit)).not.toContain(transactionRef);
  });

  it("a partly spent Miles pack takes back only what is still held", async () => {
    const id = await newPlayer({ miles: 1200 });
    const transactionRef = await seedConsumable(id, "miles_pack", 5000);
    expect(await service.apply(refund(transactionRef))).toBe("applied");
    expect((await player(id)).miles).toBe(0);
    expect((await sql.query("SELECT clawed FROM store_refunds WHERE player_id = $1", [id])).rows[0].clawed).toBe(1200);
    const audit = (await sql.query("SELECT detail FROM admin_audit WHERE action = 'store_refund' AND target = $1", [id])).rows[0].detail;
    expect(audit).toMatchObject({ granted: 5000, clawed: 1200, shortfall: 3800 });
  });

  it("a fully spent pack (zero Miles held) claws nothing: refund and audit rows, no ledger row, no version bump", async () => {
    const id = await newPlayer({ miles: 0 });
    const transactionRef = await seedConsumable(id, "miles_pack", 5000);
    const before = await player(id);
    expect(await service.apply(refund(transactionRef))).toBe("applied");
    expect(await player(id)).toEqual(before);
    expect(await count("SELECT count(*)::int AS n FROM miles_ledger WHERE player_id = $1 AND kind = 'store_refund'", [id])).toBe(0);
    expect((await sql.query("SELECT granted, clawed FROM store_refunds WHERE player_id = $1", [id])).rows).toEqual([{ granted: 5000, clawed: 0 }]);
    expect(await count("SELECT count(*)::int AS n FROM admin_audit WHERE action = 'store_refund' AND target = $1", [id])).toBe(1);
  });

  it("never takes more than the pack: a player holding more Miles loses only the granted amount", async () => {
    const id = await newPlayer({ miles: 9000 });
    const transactionRef = await seedConsumable(id, "miles_pack", 5000);
    await service.apply(refund(transactionRef));
    expect((await player(id)).miles).toBe(4000);
  });

  it("hints: unspent, partly spent and fully spent packs", async () => {
    for (const [held, clawed] of [[5, 5], [2, 2], [0, 0]] as const) {
      const id = await newPlayer({ hints: held });
      const transactionRef = await seedConsumable(id, "hint_pack", 5);
      expect(await service.apply(refund(transactionRef))).toBe("applied");
      expect((await player(id)).hints).toBe(held - clawed);
      expect((await sql.query("SELECT clawed FROM store_refunds WHERE player_id = $1", [id])).rows[0].clawed).toBe(clawed);
      expect(await count("SELECT count(*)::int AS n FROM hint_ledger WHERE player_id = $1 AND kind = 'store_refund'", [id])).toBe(clawed === 0 ? 0 : 1);
    }
  });

  it("a replay changes nothing: one refund row, one ledger row, one audit row, same version", async () => {
    const id = await newPlayer({ miles: 5000 });
    const transactionRef = await seedConsumable(id, "miles_pack", 5000);
    expect(await service.apply(refund(transactionRef))).toBe("applied");
    const afterFirst = await player(id);
    expect(await service.apply(refund(transactionRef, { source: "google_voided" }))).toBe("ignored");
    expect(await player(id)).toEqual(afterFirst);
    expect(await count("SELECT count(*)::int AS n FROM store_refunds WHERE player_id = $1", [id])).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM miles_ledger WHERE player_id = $1 AND kind = 'store_refund'", [id])).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM admin_audit WHERE action = 'store_refund' AND target = $1", [id])).toBe(1);
  });

  it("store_refunds is append-only, its CHECKs hold, and the player cascade still removes it", async () => {
    const id = await newPlayer({ miles: 10 });
    const transactionRef = await seedConsumable(id, "miles_pack", 5000);
    await service.apply(refund(transactionRef));
    const code = async (query: string, params: unknown[] = []) => {
      try {
        await sql.query(query, params);
        return null;
      } catch (error) {
        return (error as { code?: string; constraint?: string }).constraint ?? (error as { code?: string }).code ?? "unknown";
      }
    };
    expect(await code("UPDATE store_refunds SET clawed = 0 WHERE player_id = $1", [id])).toBe("23001");
    expect(await code("DELETE FROM store_refunds WHERE player_id = $1", [id])).toBe("23001");
    expect(await code("TRUNCATE store_refunds")).toBe("23001");
    const insert = (granted: number, clawed: number, source = "apple_notification") =>
      code(
        `INSERT INTO store_refunds (store, transaction_ref, player_id, product_id, kind, granted, clawed, source, refunded_at, created_at)
         VALUES ('apple', $1, $2, 'p', 'miles_pack', $3, $4, $5, now(), now())`,
        [ref("chk"), id, granted, clawed, source],
      );
    expect(await insert(10, 11)).toBe("store_refunds_clawed_check");
    expect(await insert(10, -1)).toBe("store_refunds_clawed_check");
    expect(await insert(0, 0)).toBe("store_refunds_granted_check");
    expect(await insert(10, 5, "carrier_pigeon")).toBe("store_refunds_source_check");
    await sql.query("DELETE FROM players WHERE id = $1", [id]);
    expect(await count("SELECT count(*)::int AS n FROM store_refunds WHERE player_id = $1", [id])).toBe(0);
  });
});

describe("Pass chain events", () => {
  it("a stale event (period ends before the row's expiry) is ignored, in either order of a pair", async () => {
    const id = await newPlayer();
    const pass = await seedPass(id, 30);
    const renewed = new Date(pass.expires.getTime() + 30 * DAY);
    // newer first, then the older one
    expect(await service.apply(state(pass.original, "active", renewed))).toBe("applied");
    expect(await service.apply(state(pass.original, "expired", pass.expires))).toBe("ignored");
    expect(await service.apply(state(pass.original, "active", pass.expires))).toBe("ignored");
    const row = await chain(pass.original);
    expect(row.status).toBe("active");
    expect(new Date(row.expires_at).getTime()).toBe(renewed.getTime());
    expect((await player(id)).first_class_until.getTime()).toBe(renewed.getTime());
  });

  it("grace keeps access to the grace end and a later closing event of that period still applies", async () => {
    const id = await newPlayer();
    const pass = await seedPass(id, 1);
    const graceEnd = new Date(pass.expires.getTime() + 16 * DAY);
    expect(await service.apply(state(pass.original, "grace", graceEnd, pass.expires))).toBe("applied");
    expect((await player(id)).first_class_until.getTime()).toBe(graceEnd.getTime());
    expect(await service.apply(state(pass.original, "expired", pass.expires))).toBe("applied");
    expect((await chain(pass.original)).status).toBe("expired");
    expect((await player(id)).first_class_until).toBeNull();
  });

  it("a late old DID_RENEW cannot overwrite newer grace state of the same period; grace then EXPIRED of that period applies", async () => {
    const id = await newPlayer();
    const pass = await seedPass(id, 1);
    const graceEnd = new Date(pass.expires.getTime() + 16 * DAY);
    const t = Date.now();
    expect(await service.apply(state(pass.original, "grace", graceEnd, pass.expires, new Date(t + 2000)))).toBe("applied");
    // the renewal notification of the same period, signed earlier, arrives late
    expect(await service.apply(state(pass.original, "active", pass.expires, pass.expires, new Date(t + 1000)), { notificationId: `${RUN}-late`, type: "DID_RENEW", subtype: null })).toBe("ignored");
    expect(await outcomeOf(`${RUN}-late`)).toBe("stale");
    expect((await chain(pass.original)).status).toBe("grace");
    expect((await player(id)).first_class_until.getTime()).toBe(graceEnd.getTime());
    // an equal instant re-applies; the closing event of the same period is newer and applies
    expect(await service.apply(state(pass.original, "grace", graceEnd, pass.expires, new Date(t + 2000)))).toBe("applied");
    expect(await service.apply(state(pass.original, "expired", pass.expires, pass.expires, new Date(t + 3000)))).toBe("applied");
    expect((await chain(pass.original)).status).toBe("expired");
    expect((await player(id)).first_class_until).toBeNull();
    // a closing event of an OLDER period is stale even against a row that is not in grace
    expect(await service.apply(state(pass.original, "expired", new Date(pass.expires.getTime() - 5 * DAY), undefined, new Date(t + 4000)))).toBe("ignored");
  });

  it("two same-expiry Google transitions committed out of order: the one taken first cannot overwrite the later state", async () => {
    const id = await newPlayer();
    const original = `${RUN}-g-${ref("chain")}`;
    const expires = new Date(Date.now() + 30 * DAY);
    await sql.query(
      `INSERT INTO store_subscriptions (store, original_ref, player_id, product_id, status, expires_at, period_expires_at, state_as_of, last_event_at, created_at, updated_at)
       VALUES ('google', $1, $2, $3, 'active', $4, $4, now() - interval '1 minute', now() - interval '1 minute', now(), now())`,
      [original, id, DEMO_PASS_MONTHLY, expires],
    );
    const t = Date.now();
    const read = (status: "active" | "billing_retry" | "expired", at: number) => ({ ...state(original, status as never, expires, expires, new Date(at), "google") });
    expect(await service.apply(read("billing_retry", t + 2000))).toBe("applied"); // the later Play read commits first
    expect(await service.apply(read("active", t + 1000))).toBe("ignored"); // the earlier read commits after it
    const row = (await sql.query("SELECT status FROM store_subscriptions WHERE store = 'google' AND original_ref = $1", [original])).rows[0];
    expect(row.status).toBe("billing_retry");
  });

  it("a refund revokes the chain; a late old renewal and an old claim stay revoked; a later period and refund_reversed revive it", async () => {
    const id = await newPlayer();
    const pass = await seedPass(id, 30);
    expect(await service.apply(refund(pass.transactionRef, { originalRef: pass.original, source: "apple_catchup" }))).toBe("applied");
    expect((await chain(pass.original)).status).toBe("revoked");
    expect((await player(id)).first_class_until).toBeNull();
    // a second refund of the same chain is a no-op
    expect(await service.apply(refund(pass.transactionRef, { originalRef: pass.original }))).toBe("ignored");
    // a late old renewal notification
    expect(await service.apply(state(pass.original, "active", pass.expires))).toBe("ignored");
    expect((await chain(pass.original)).status).toBe("revoked");
    // the app's claim with the same old expiry (late old renewal) stays revoked ...
    const claim = (expiresAt: Date) =>
      balance.update(id, async ({ tx, now }) => {
        const owned = await claimSubscription(tx, {
          playerId: id,
          product: { productId: DEMO_PASS_MONTHLY } as never,
          transaction: { store: "apple", originalRef: pass.original } as never,
          expiresAt,
          now,
        });
        return { value: owned };
      });
    await claim(pass.expires);
    expect((await chain(pass.original)).status).toBe("revoked");
    // ... and a resubscribe that reaches past the old expiry revives it
    const later = new Date(pass.expires.getTime() + 30 * DAY);
    await claim(later);
    expect((await chain(pass.original)).status).toBe("active");
    expect(new Date((await chain(pass.original)).expires_at).getTime()).toBe(later.getTime());
  });

  it("refund_reversed revives a revoked chain and does nothing to a live one", async () => {
    const id = await newPlayer();
    const pass = await seedPass(id, 30);
    const reversed: LifecycleEvent = { kind: "refund_reversed", store: "apple", originalRef: pass.original, expiresAt: pass.expires, eventAt: new Date() };
    expect(await service.apply(reversed)).toBe("ignored");
    await service.apply(refund(pass.transactionRef, { originalRef: pass.original }));
    expect(await service.apply(reversed)).toBe("applied");
    expect((await chain(pass.original)).status).toBe("active");
    expect((await player(id)).first_class_until.getTime()).toBe(pass.expires.getTime());
  });

  it("a staff Pass grant survives a Pass revoke (GREATEST)", async () => {
    const id = await newPlayer();
    const pass = await seedPass(id, 30);
    const grantEnd = new Date(Date.now() + 10 * DAY);
    await sql.query("INSERT INTO pass_grants (player_id, ends_at, previous_until, reason, actor, created_at) VALUES ($1, $2, $3, 'goodwill test', 'staff', now())", [id, grantEnd, pass.expires]);
    await service.apply(refund(pass.transactionRef, { originalRef: pass.original }));
    expect((await chain(pass.original)).status).toBe("revoked");
    expect((await player(id)).first_class_until.getTime()).toBe(grantEnd.getTime());
  });

  it("a refund of an older period than the row's expiry is ignored", async () => {
    const id = await newPlayer();
    const pass = await seedPass(id, 30);
    const oldPeriod = new Date(pass.expires.getTime() - 40 * DAY);
    expect(await service.apply(refund("renewal-" + ref("x"), { originalRef: pass.original, periodExpiresAt: oldPeriod }))).toBe("ignored");
    expect((await chain(pass.original)).status).toBe("active");
  });
});

describe("unknown references", () => {
  it("a tombstoned refund (deleted account) is dropped at once, even when fresh", async () => {
    const transactionRef = ref("gone");
    await sql.query("INSERT INTO store_claims (store, kind, ref, created_at) VALUES ('apple', 'transaction', $1, now())", [transactionRef]);
    expect(await service.apply(refund(transactionRef), { notificationId: `${RUN}-tomb`, type: "REFUND", subtype: null })).toBe("ignored");
    expect(await outcomeOf(`${RUN}-tomb`)).toBe("tombstoned");
    expect(await count("SELECT count(*)::int AS n FROM store_refunds WHERE transaction_ref = $1", [transactionRef])).toBe(0);
  });

  it("an unseen refund inside the hour is `retry` and records nothing; outside the hour it is dropped and its id recorded", async () => {
    const transactionRef = ref("unseen");
    const young = refund(transactionRef, { eventAt: new Date(Date.now() - 5 * 60_000) });
    expect(await service.apply(young, { notificationId: `${RUN}-young`, type: "REFUND", subtype: null })).toBe("retry");
    expect(await count("SELECT count(*)::int AS n FROM store_notifications WHERE notification_id = $1", [`${RUN}-young`])).toBe(0);
    const old = refund(transactionRef, { eventAt: new Date(Date.now() - 2 * 3_600_000) });
    expect(await service.apply(old, { notificationId: `${RUN}-old`, type: "REFUND", subtype: null })).toBe("ignored");
    expect(await outcomeOf(`${RUN}-old`)).toBe("unknown_ref");
  });

  it("an unknown young state event is `retry` with no id; an old one is dropped as unknown_ref (a notification never grants)", async () => {
    const original = ref("nochain");
    const young = state(original, "active", new Date(Date.now() + DAY), undefined, new Date(Date.now() - 5 * 60_000));
    expect(await service.apply(young, { notificationId: `${RUN}-ystate`, type: "DID_RENEW", subtype: null })).toBe("retry");
    expect(await count("SELECT count(*)::int AS n FROM store_notifications WHERE notification_id = $1", [`${RUN}-ystate`])).toBe(0);
    const old = state(original, "active", new Date(Date.now() + DAY), undefined, new Date(Date.now() - 2 * 3_600_000));
    expect(await service.apply(old, { notificationId: `${RUN}-state`, type: "DID_RENEW", subtype: null })).toBe("ignored");
    expect(await outcomeOf(`${RUN}-state`)).toBe("unknown_ref");
    expect(await count("SELECT count(*)::int AS n FROM store_subscriptions WHERE original_ref = $1", [original])).toBe(0);
  });

  it("a tombstoned subscription reference is dropped at once as tombstoned, even when young", async () => {
    const original = ref("gonechain");
    await sql.query("INSERT INTO store_claims (store, kind, ref, created_at) VALUES ('apple', 'subscription', $1, now())", [original]);
    expect(await service.apply(state(original, "active", new Date(Date.now() + DAY)), { notificationId: `${RUN}-tombs`, type: "DID_RENEW", subtype: null })).toBe("ignored");
    expect(await outcomeOf(`${RUN}-tombs`)).toBe("tombstoned");
  });
});

describe("notification ids", () => {
  it("the id is the first write and commits with the effects; a replay of the same id changes nothing", async () => {
    const id = await newPlayer({ miles: 5000 });
    const transactionRef = await seedConsumable(id, "miles_pack", 5000);
    const notification = { notificationId: `${RUN}-ok`, type: "REFUND", subtype: null };
    expect(await service.apply(refund(transactionRef), notification)).toBe("applied");
    expect(await outcomeOf(`${RUN}-ok`)).toBe("applied");
    expect(await service.apply(refund(transactionRef), notification)).toBe("ignored");
    expect(await count("SELECT count(*)::int AS n FROM store_notifications WHERE notification_id = $1", [`${RUN}-ok`])).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM miles_ledger WHERE player_id = $1 AND kind = 'store_refund'", [id])).toBe(1);
  });

  it("two identical notifications in parallel apply once", async () => {
    const id = await newPlayer({ miles: 5000 });
    const transactionRef = await seedConsumable(id, "miles_pack", 5000);
    const notification = { notificationId: `${RUN}-par`, type: "REFUND", subtype: null };
    const results = await Promise.all([service.apply(refund(transactionRef), notification), service.apply(refund(transactionRef), notification)]);
    expect([...results].sort()).toEqual(["applied", "ignored"]);
    expect(await count("SELECT count(*)::int AS n FROM miles_ledger WHERE player_id = $1 AND kind = 'store_refund'", [id])).toBe(1);
  });

  it("a throw after the id insert leaves no id row and no effect", async () => {
    const id = await newPlayer({ miles: 5000 });
    const transactionRef = await seedConsumable(id, "miles_pack", 5000);
    const failing = {
      update: (principal: string, fn: Parameters<PlayerBalance["update"]>[1]) =>
        balance.update(principal, async (locked) => {
          await fn(locked); // the service wrote the id and the effects ...
          throw new Error("boom"); // ... and then the transaction fails
        }),
    } as unknown as PlayerBalance;
    const broken = new StoreLifecycleService(failing, database);
    await expect(broken.apply(refund(transactionRef), { notificationId: `${RUN}-boom`, type: "REFUND", subtype: null })).rejects.toThrow("boom");
    expect(await count("SELECT count(*)::int AS n FROM store_notifications WHERE notification_id = $1", [`${RUN}-boom`])).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM store_refunds WHERE player_id = $1", [id])).toBe(0);
    expect((await player(id)).miles).toBe(5000);
    // and the primitive on its own: the id insert is rolled back with its transaction
    await expect(
      balance.update(id, async ({ tx, now }) => {
        await recordNotificationId(tx, { store: "apple", notificationId: `${RUN}-prim`, type: "X", subtype: null, now });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await count("SELECT count(*)::int AS n FROM store_notifications WHERE notification_id = $1", [`${RUN}-prim`])).toBe(0);
  });
});

describe("durable acknowledge queue", () => {
  /** The inline acknowledge answers `transient` (the store is down), so the queue row must stay. */
  const down = (): StoreVerifier => {
    const fake = new FakeStoreVerifier();
    return { verify: (reference) => fake.verify(reference), acknowledge: async () => ({ kind: "transient" }), acknowledgeToken: async () => ({ kind: "transient" }) };
  };
  const tokens: string[] = [];
  /** A unique fake Google reference (the claims tombstone outlives the player, so every run needs fresh ones). */
  const newToken = () => {
    const purchaseToken = fakeReference({ productId: DEMO_MILES_5000, token: null, purchasedAtSec: 1_000_000_000 + Math.floor(Math.random() * 900_000_000) });
    tokens.push(purchaseToken);
    return purchaseToken;
  };
  afterAll(async () => {
    await sql.query("DELETE FROM store_ack_queue WHERE purchase_token = ANY($1::text[])", [tokens]);
    await sql.query("DELETE FROM store_claims WHERE ref = ANY($1::text[])", [tokens]);
  });

  const submitGoogle = async (verifier: StoreVerifier, token: string) => {
    const id = await newPlayer();
    const purchases = new PurchasesService(balance, database, config, verifier);
    const reference = { store: "google" as const, productId: DEMO_MILES_5000, purchaseToken: token };
    const outcome = await purchases.submit(id, reference);
    return { id, purchases, reference, outcome };
  };

  it("queues the acknowledge in the grant transaction, about two minutes out, and a replay does not insert again", async () => {
    const purchaseToken = newToken();
    const { purchases, reference, outcome, id } = await submitGoogle(down(), purchaseToken);
    expect(outcome.kind).toBe("granted");
    const rows = (await sql.query("SELECT store, product_id, kind, subscription, attempts, next_attempt_at, created_at FROM store_ack_queue WHERE purchase_token = $1", [purchaseToken])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ store: "google", product_id: DEMO_MILES_5000, kind: "miles_pack", subscription: false, attempts: 0 });
    const gapMs = new Date(rows[0].next_attempt_at).getTime() - new Date(rows[0].created_at).getTime();
    expect(gapMs).toBe(120_000);
    const replay = await purchases.submit(id, reference);
    expect(replay.kind === "granted" && replay.replayed).toBe(true);
    const again = (await sql.query("SELECT created_at, next_attempt_at FROM store_ack_queue WHERE purchase_token = $1", [purchaseToken])).rows;
    expect(again).toHaveLength(1);
    expect(again[0]).toEqual({ created_at: rows[0].created_at, next_attempt_at: rows[0].next_attempt_at });
  });

  it("an inline acknowledge that succeeds removes the row", async () => {
    const purchaseToken = newToken();
    const { outcome } = await submitGoogle(new FakeStoreVerifier(), purchaseToken);
    expect(outcome.kind).toBe("granted");
    expect(await count("SELECT count(*)::int AS n FROM store_ack_queue WHERE purchase_token = $1", [purchaseToken])).toBe(0);
  });

  it("a purchase the store already reports acknowledged is never queued", async () => {
    const acked: StoreVerifier = {
      verify: async (reference) => {
        const result = await new FakeStoreVerifier().verify(reference);
        return result.kind === "valid" ? { kind: "valid", transaction: { ...result.transaction, acknowledged: true } } : result;
      },
      acknowledge: async () => ({ kind: "ok" }),
      acknowledgeToken: async () => ({ kind: "ok" }),
    };
    const purchaseToken = newToken();
    await submitGoogle(acked, purchaseToken);
    expect(await count("SELECT count(*)::int AS n FROM store_ack_queue WHERE purchase_token = $1", [purchaseToken])).toBe(0);
  });
});
