import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import type { INestApplicationContext } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseModule, DatabaseService } from "../src/database/database.module.js";
import { ConfigModule } from "../src/config/config.module.js";
import { ACK_BACKOFF_MINUTES, StoreAckQueue } from "../src/store/store-ack-queue.js";
import type { AckClient } from "../src/store/store-ack-queue.js";

// docs/plans/store-lifecycle.md S4: the durable acknowledge sweeper against the real test database, with a fake Play client.

const RUN = randomUUID().slice(0, 8);
let context: INestApplicationContext;
let database: DatabaseService;
let sql: pg.Pool;
let seq = 0;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [ConfigModule, DatabaseModule] }).compile();
  context = await moduleRef.init();
  database = moduleRef.get(DatabaseService);
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
});

afterAll(async () => {
  await sql.query("DELETE FROM store_ack_queue WHERE purchase_token LIKE $1", [`%${RUN}%`]);
  await sql.end();
  await context.close();
});

const logs: { level: string; text: string }[] = [];
beforeEach(async () => {
  logs.length = 0;
  // The e2e database is shared: only this run's rows may be due, so older leftovers are pushed out of the way.
  await sql.query("UPDATE store_ack_queue SET next_attempt_at = now() + interval '30 days' WHERE purchase_token NOT LIKE $1", [`%${RUN}%`]);
  for (const level of ["log", "warn", "error", "debug", "verbose"] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => void logs.push({ level, text: args.map(String).join(" ") }));
  }
});
afterEach(() => vi.restoreAllMocks());

/** A queue row: `dueIn` minutes from now (negative = due), `ageHours` old. */
async function enqueue(options: { dueInMin?: number; ageHours?: number; subscription?: boolean } = {}): Promise<string> {
  const token = `tok-${RUN}-${++seq}`;
  await sql.query(
    `INSERT INTO store_ack_queue (store, purchase_token, product_id, kind, subscription, created_at, next_attempt_at)
     VALUES ('google', $1, 'aa.miles.5000', 'miles_pack', $2, now() - $3 * interval '1 hour', now() + $4 * interval '1 minute')`,
    [token, options.subscription ?? false, options.ageHours ?? 0, options.dueInMin ?? -1],
  );
  return token;
}
const row = async (token: string) => (await sql.query("SELECT attempts, next_attempt_at - now() AS wait FROM store_ack_queue WHERE purchase_token = $1", [token])).rows[0] as
  | { attempts: number; wait: { minutes?: number; seconds?: number; hours?: number } }
  | undefined;
const waitMinutes = (wait: { minutes?: number; seconds?: number; hours?: number }) => (wait.hours ?? 0) * 60 + (wait.minutes ?? 0) + (wait.seconds ?? 0) / 60;
const queue = (client: AckClient) => new StoreAckQueue(database, client);

describe("StoreAckQueue", () => {
  it("acknowledges a due row outside any transaction and deletes it; a row not yet due is left alone", async () => {
    const due = await enqueue({ subscription: true });
    const later = await enqueue({ dueInMin: 30 });
    const client = { acknowledgeToken: vi.fn().mockResolvedValue({ kind: "ok" }) };
    const summary = await queue(client).sweep();
    expect(summary).toMatchObject({ claimed: 1, acked: 1, failed: 0, dropped: 0 });
    expect(client.acknowledgeToken).toHaveBeenCalledTimes(1);
    expect(client.acknowledgeToken.mock.calls[0]?.[0]).toEqual({ productId: "aa.miles.5000", token: due, subscription: true });
    expect(await row(due)).toBeUndefined();
    expect(await row(later)).toBeDefined();
  });

  it("a failed attempt keeps the row, counts the attempt and backs off 1, 2, 5, 15, 15 minutes", async () => {
    const token = await enqueue();
    const client = { acknowledgeToken: vi.fn().mockResolvedValue({ kind: "transient" }) };
    const q = queue(client);
    const seen: number[] = [];
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(await q.sweep()).toMatchObject({ claimed: 1, failed: 1 });
      const r = (await row(token))!;
      expect(r.attempts).toBe(attempt);
      seen.push(Math.round(waitMinutes(r.wait)));
      // Not due yet, so an immediate second pass claims nothing.
      expect(await q.sweep()).toMatchObject({ claimed: 0 });
      await sql.query("UPDATE store_ack_queue SET next_attempt_at = now() - interval '1 second' WHERE purchase_token = $1", [token]);
    }
    expect(seen).toEqual([1, 2, 5, 15, 15]);
    expect(ACK_BACKOFF_MINUTES).toEqual([1, 2, 5, 15]);
  });

  it("two workers claiming at once never take the same row", async () => {
    const tokens = await Promise.all(Array.from({ length: 12 }, () => enqueue()));
    // The test database is shared with other files: park any foreign due row so only this test's 12 can be claimed.
    await sql.query("UPDATE store_ack_queue SET next_attempt_at = now() + interval '1 day' WHERE purchase_token <> ALL($1::text[])", [tokens]);
    const calls: string[] = [];
    const client: AckClient = {
      acknowledgeToken: async (input) => {
        calls.push(input.token);
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { kind: "ok" };
      },
    };
    const [a, b] = await Promise.all([queue(client).sweep(6), queue(client).sweep(6)]);
    expect(a.claimed + b.claimed).toBe(12);
    expect(new Set(calls).size).toBe(12);
    expect([...calls].sort()).toEqual([...tokens].sort());
    for (const token of tokens) expect(await row(token)).toBeUndefined();
  });

  it("a claim survives a crash: a row claimed but never finished is retried after its backoff, not lost", async () => {
    const token = await enqueue();
    // Simulated crash: the claim ran (attempts + 1, pushed), the process died before the acknowledge answered.
    const dying = { acknowledgeToken: vi.fn().mockRejectedValue(new Error("process died")) };
    await expect(queue(dying).sweep()).rejects.toThrow();
    expect((await row(token))?.attempts).toBe(1);
    await sql.query("UPDATE store_ack_queue SET next_attempt_at = now() - interval '1 second' WHERE purchase_token = $1", [token]);
    const client = { acknowledgeToken: vi.fn().mockResolvedValue({ kind: "ok" }) };
    expect(await queue(client).sweep()).toMatchObject({ claimed: 1, acked: 1 });
  });

  it("a purchase Play no longer knows is dropped with a warning", async () => {
    const token = await enqueue();
    const client = { acknowledgeToken: vi.fn().mockResolvedValue({ kind: "gone" }) };
    expect(await queue(client).sweep()).toMatchObject({ claimed: 1, dropped: 1, acked: 0 });
    expect(await row(token)).toBeUndefined();
    expect(logs.some((l) => l.level === "warn" && l.text.includes("dropped"))).toBe(true);
  });

  it("logs at error level once a row is older than 48 hours, and never the token", async () => {
    const young = await enqueue({ ageHours: 47 });
    const old = await enqueue({ ageHours: 49 });
    const client = { acknowledgeToken: vi.fn().mockResolvedValue({ kind: "transient" }) };
    await queue(client).sweep();
    const errors = logs.filter((l) => l.level === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.text).toContain("unacknowledged after 49 h");
    for (const token of [young, old]) expect(logs.map((l) => l.text).join("\n")).not.toContain(token);
  });

  it("the tick summary reports claimed, acked, failed, queue depth and the oldest age", async () => {
    await sql.query("DELETE FROM store_ack_queue WHERE purchase_token LIKE $1", [`%${RUN}%`]);
    await enqueue({ ageHours: 5, dueInMin: 60 });
    await enqueue();
    const failing = { acknowledgeToken: vi.fn().mockResolvedValue({ kind: "transient" }) };
    const summary = await queue(failing).sweep();
    expect(summary).toMatchObject({ claimed: 1, acked: 0, failed: 1 });
    expect(summary.queueDepth).toBeGreaterThanOrEqual(2);
    expect(summary.oldestAgeMs).toBeGreaterThanOrEqual(5 * 3_600_000 - 5_000);
    expect(logs.some((l) => l.level === "log" && /store\.ack sweep claimed=1 acked=0 failed=1 dropped=0 depth=\d+ oldestAgeMin=\d+/.test(l.text))).toBe(true);
  });
});
