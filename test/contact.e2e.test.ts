import type { LoggerService } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { APP_CONFIG, loadConfig } from "../src/config/config.module.js";
import type { AppConfig, SmtpConfig } from "../src/config/config.module.js";
import { ContactWorker } from "../src/contact/contact-worker.js";
import { ContactService } from "../src/contact/contact.service.js";
import { DatabaseService } from "../src/database/database.module.js";
import { DrainState } from "../src/platform/drain-state.js";
import { CONTACT_MAILER } from "../src/contact/mailer.js";
import type { MailMessage, Mailer } from "../src/contact/mailer.js";

// docs/plans/contact-form.md (T23, K3-K10): the real Nest app and the test database, a fake Mailer through the DI token. Time travel is SQL.

const SMTP: SmtpConfig = { host: "smtp.invalid", port: 587, security: "starttls", user: "u", password: "p", from: "noreply@playairplanegames.com" };
const valid = { name: "Ada Lovelace", email: "ada@example.com", subject: "Hello there", category: "general", message: "A message of ten or more." };

type Step = "ok" | "fail" | { gate: Promise<void> };

/** Plays one step per send, in order ("ok" once the plan is used up). A failure carries nodemailer-style codes and a sentinel message. */
class FakeMailer implements Mailer {
  sent: MailMessage[] = [];
  plan: Step[] = [];
  async send(message: MailMessage): Promise<void> {
    this.sent.push(message);
    const step = this.plan.shift() ?? "ok";
    if (step === "fail") throw Object.assign(new Error("SENTINEL-mailer-error-text"), { code: "ESOCKET", responseCode: 421 });
    if (step !== "ok") await step.gate;
  }
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

let sql: pg.Pool;
const apps: NestExpressApplication[] = [];

type Built = { app: NestExpressApplication; server: ReturnType<NestExpressApplication["getHttpServer"]>; config: AppConfig; fake: FakeMailer; worker: ContactWorker; logs: string[] };

async function build(overrides: Partial<AppConfig> = {}, options: { trustProxy?: number; plan?: Step[] } = {}): Promise<Built> {
  const config: AppConfig = {
    ...loadConfig(process.env),
    rateLimitStore: "memory",
    smtp: undefined,
    contactPerIpPerHour: 100_000,
    contactGlobalPerHour: 100_000,
    ...overrides,
  };
  const fake = new FakeMailer();
  fake.plan = options.plan ?? [];
  const logs: string[] = [];
  const logger: LoggerService = {
    log: (message: unknown) => void logs.push(String(message)),
    warn: (message: unknown) => void logs.push(String(message)),
    error: (message: unknown) => void logs.push(String(message)),
  };
  const builder = Test.createTestingModule({ imports: [AppModule] }).overrideProvider(APP_CONFIG).useValue(config).overrideProvider(CONTACT_MAILER).useValue(fake);
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ logger, bodyParser: false });
  configureApp(app, options.trustProxy === undefined ? {} : { trustProxy: options.trustProxy });
  await app.listen(0, "127.0.0.1");
  apps.push(app);
  return { app, server: app.getHttpServer(), config, fake, worker: app.get(ContactWorker), logs };
}

const post = (b: Built, body: unknown, headers: Record<string, string> = {}) => request(b.server).post("/v1/public/contact").set(headers).send(body as object);
const rows = async () => (await sql.query("SELECT * FROM contact_messages ORDER BY id")).rows;
const due = (id: number) => sql.query("UPDATE contact_messages SET next_attempt_at = now() - interval '1 second' WHERE id = $1", [id]);
const until = async (condition: () => boolean) => {
  for (let i = 0; i < 400 && !condition(); i++) await new Promise((r) => setTimeout(r, 25));
  expect(condition()).toBe(true);
};

const app = <T>(built: Built, token: abstract new (...args: never[]) => T): T => built.app.get(token);
let main: Built;

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
});
beforeEach(async () => {
  await sql.query("DELETE FROM contact_messages");
});
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});
afterAll(async () => {
  await sql.query("DELETE FROM contact_messages");
  await sql.end();
});

describe("send path", () => {
  it("SMTP set: 201 sent, the row is sent with attempts 1, one send with the right headers", async () => {
    main = await build({ smtp: SMTP, contactTo: "atc@playairplanegames.com" });
    const res = await post(main, valid);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ status: "sent" });
    expect(res.headers["cache-control"]).toBe("no-store");
    const [row] = await rows();
    expect(row).toMatchObject({ status: "sent", attempts: 1, category: "general", name: valid.name, email: valid.email, last_error: null });
    expect(row.sent_at).toBeInstanceOf(Date);
    expect(main.fake.sent).toHaveLength(1);
    expect(main.fake.sent[0]).toMatchObject({
      from: SMTP.from,
      to: "atc@playairplanegames.com",
      replyTo: valid.email,
      subject: "[Contact: general] Hello there",
      messageId: `<contact-${row.id}@playairplanegames.com>`,
      envelope: { from: SMTP.from, to: "atc@playairplanegames.com" },
    });
  });

  it("the message is stored with \\r\\n normalised to \\n", async () => {
    main = await build({ smtp: SMTP });
    expect((await post(main, { ...valid, message: "line one\r\nline two" })).status).toBe(201);
    expect((await rows())[0].message).toBe("line one\nline two");
  });

  it("SMTP unset: 202 queued, the row is pending with attempts 0; once SMTP is set, run() sends it", async () => {
    main = await build();
    const res = await post(main, valid);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: "queued" });
    expect(await rows()).toMatchObject([{ status: "pending", attempts: 0, sent_at: null }]);
    expect(await main.worker.run()).toBe(0); // nothing is claimed while SMTP is unset
    expect(main.fake.sent).toHaveLength(0);
    expect(await rows()).toMatchObject([{ attempts: 0 }]);
    main.config.smtp = SMTP;
    expect(await main.worker.run()).toBe(1);
    expect(await rows()).toMatchObject([{ status: "sent", attempts: 1 }]);
    expect(main.fake.sent).toHaveLength(1);
  });

  it("a failed send is 202 and failed with a short code; not due before next_attempt_at; due again after time travel; terminal at 6", async () => {
    main = await build({ smtp: SMTP });
    main.fake.plan = ["fail"];
    const res = await post(main, valid);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: "queued" });
    let [row] = await rows();
    expect(row).toMatchObject({ status: "failed", attempts: 1, last_error: "ESOCKET 421" });
    expect(row.sent_at).toBeNull();
    expect(await main.worker.run()).toBe(0);
    expect(main.fake.sent).toHaveLength(1);
    await due(row.id);
    expect(await main.worker.run()).toBe(1);
    [row] = await rows();
    expect(row).toMatchObject({ status: "sent", attempts: 2, last_error: null });

    // Terminal: the sixth failure leaves the row failed and it is never claimed again.
    main.fake.plan = ["fail"];
    main.fake.sent = [];
    await sql.query("UPDATE contact_messages SET status = 'failed', sent_at = NULL, attempts = 5, next_attempt_at = now() - interval '1 second' WHERE id = $1", [row.id]);
    expect(await main.worker.run()).toBe(0);
    [row] = await rows();
    expect(row).toMatchObject({ status: "failed", attempts: 6 });
    await due(row.id);
    expect(await main.worker.run()).toBe(0);
    expect(main.fake.sent).toHaveLength(1);
  });

  it("backoff after a failure follows 1 m, 5 m, 30 m, 2 h, 6 h", async () => {
    main = await build({ smtp: SMTP });
    const expected = [60, 300, 1800, 7200, 21_600];
    for (let k = 1; k <= 5; k++) {
      await sql.query("DELETE FROM contact_messages");
      await sql.query(
        "INSERT INTO contact_messages (category, name, email, subject, message, attempts, next_attempt_at) VALUES ('general', 'n', 'a@b.co', 's', 'a message of ten', $1, now() - interval '1 second')",
        [k - 1],
      );
      main.fake.plan = ["fail"];
      await main.worker.run();
      const seconds = (await sql.query("SELECT extract(epoch FROM next_attempt_at - now()) AS s FROM contact_messages")).rows[0].s as number;
      const secondsLeft = Number(seconds);
      expect(secondsLeft, `attempt ${k}`).toBeGreaterThan(expected[k - 1]! - 10);
      expect(secondsLeft, `attempt ${k}`).toBeLessThanOrEqual(expected[k - 1]!);
    }
  });

  it("two concurrent run() calls with a blocking send send once", async () => {
    main = await build();
    await post(main, valid);
    main.config.smtp = SMTP;
    const g = gate();
    main.fake.plan = [{ gate: g.promise }];
    const first = main.worker.run();
    await until(() => main.fake.sent.length === 1);
    expect(await main.worker.run()).toBe(0);
    g.open();
    expect(await first).toBe(1);
    expect(main.fake.sent).toHaveLength(1);
    expect(await rows()).toMatchObject([{ status: "sent", attempts: 1 }]);
  });

  it("an inline row is inserted leased (not picked); on the 8 s timeout 202 and nothing is written; the retry is single and the late finisher is stale", async () => {
    main = await build({ smtp: SMTP });
    const g = gate();
    main.fake.plan = [{ gate: g.promise }];
    const pending = post(main, valid).then((r) => r);
    await until(() => main.fake.sent.length === 1);
    expect(await rows()).toMatchObject([{ status: "pending", attempts: 1 }]);
    expect(await main.worker.run()).toBe(0); // leased: not picked
    const res = await pending;
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: "queued" });
    const [row] = await rows();
    expect(row).toMatchObject({ status: "pending", attempts: 1 }); // the timeout wrote nothing
    // The lease expires while the first send is still running: exactly one retry.
    await due(row.id);
    expect(await main.worker.run()).toBe(1);
    expect(main.fake.sent).toHaveLength(2);
    expect(await rows()).toMatchObject([{ status: "sent", attempts: 2 }]);
    const sentAt = (await rows())[0].sent_at;
    // The first send now finishes: its guarded write (attempts = 1) matches nothing.
    g.open();
    await until(() => main.logs.some((line) => line === `contact id=${row.id} stale lease`));
    expect(await rows()).toMatchObject([{ status: "sent", attempts: 2, sent_at: sentAt }]);
  }, 30_000);

  it("onModuleDestroy during a blocked send resolves after that one send and claims no more rows", async () => {
    for (let i = 0; i < 2; i++) {
      await sql.query(
        "INSERT INTO contact_messages (category, name, email, subject, message, next_attempt_at) VALUES ('general', 'n', 'a@b.co', 's', 'a message of ten', now() - interval '1 second')",
      );
    }
    const g = gate();
    const built = await build({ smtp: SMTP }, { plan: [{ gate: g.promise }] });
    // A worker with its timer on (the app's own stays off under APP_ENV=test): its first tick claims one row and blocks in the send.
    const worker = new ContactWorker(app(built, DatabaseService), app(built, ContactService), built.config, app(built, DrainState), {
      autoStart: true,
      intervalMs: 3_600_000,
      firstDelayMs: 0,
      jitterMs: 1,
    });
    worker.onModuleInit();
    await until(() => built.fake.sent.length === 1);
    const destroyed = worker.onModuleDestroy();
    let done = false;
    void destroyed.then(() => (done = true));
    await new Promise((r) => setTimeout(r, 150));
    expect(done).toBe(false);
    g.open();
    await destroyed;
    expect(built.fake.sent).toHaveLength(1);
    expect((await rows()).map((r) => r.attempts).sort()).toEqual([0, 1]);
  });
});

describe("validation (422 contact_invalid)", () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ["a missing field", { name: undefined }, "name"],
    ["a bad category", { category: "sales" }, "category"],
    ["a bad email", { email: "not-an-email" }, "email"],
    ["a quoted local part", { email: '"a b"@example.com' }, "email"],
    ["two addresses", { email: "a@b.co,c@d.co" }, "email"],
    ["a trailing angle bracket", { email: "a@b.co>" }, "email"],
    ["CR/LF in the name", { name: "Ada\r\nBcc: evil@example.com" }, "name"],
    ["CR/LF in the subject", { subject: "Hi\r\nBcc: evil@example.com" }, "subject"],
    ["CR/LF in the email", { email: "a@b.co\r\nBcc: evil@example.com" }, "email"],
    ["a message that is too long", { message: "x".repeat(3001) }, "message"],
    ["a control character in the message", { message: "ten chars or more\u0000" }, "message"],
    ["a non-string honeypot", { website: 5 }, "website"],
  ];

  it.each(cases)("%s: 422 with the field name only, nothing stored", async (_label, patch, field) => {
    main = await build({ smtp: SMTP });
    const res = await post(main, { ...valid, ...patch });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({ code: "contact_invalid" });
    expect(res.body.fields).toEqual([field]);
    expect(res.body.error.requestId).toBe(res.headers["x-request-id"]);
    expect(JSON.stringify(res.body)).not.toMatch(/Bcc|evil|ten chars|xxxx/);
    expect(await rows()).toEqual([]);
    expect(main.fake.sent).toEqual([]);
  });

  it("an unknown key is reported as body, never by name", async () => {
    main = await build({ smtp: SMTP });
    const res = await post(main, { ...valid, ["SENTINEL-key"]: "SENTINEL-value" });
    expect(res.status).toBe(422);
    expect(res.body.fields).toEqual(["body"]);
    expect(JSON.stringify(res.body)).not.toContain("SENTINEL");
    expect(await rows()).toEqual([]);
  });

  it("an empty object, an array and no body are 422 body", async () => {
    main = await build();
    for (const body of [{}, []]) {
      const res = await request(main.server).post("/v1/public/contact").set("Content-Type", "application/json").send(JSON.stringify(body));
      expect(res.status, JSON.stringify(body)).toBe(422);
    }
    expect((await request(main.server).post("/v1/public/contact")).status).toBe(422);
  });

  it("malformed JSON is 400 and an oversize body is 413, both invalid_request", async () => {
    main = await build();
    const bad = await request(main.server).post("/v1/public/contact").set("Content-Type", "application/json").send("{ not json");
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("invalid_request");
    const big = await request(main.server).post("/v1/public/contact").set("Content-Type", "application/json").send(JSON.stringify({ ...valid, message: "x".repeat(17 * 1024) }));
    expect(big.status).toBe(413);
    expect(big.body.error.code).toBe("invalid_request");
    expect(await rows()).toEqual([]);
  });

  it("the maximum payload (3000 emoji, every field at its limit) is accepted", async () => {
    main = await build({ smtp: SMTP });
    const email = `${"a".repeat(64)}@${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(55)}.com`;
    expect(email.length).toBeLessThanOrEqual(254);
    const res = await post(main, { name: "n".repeat(100), email, subject: "s".repeat(150), category: "partnership", message: "😀".repeat(3000) });
    expect([201, 202]).toContain(res.status);
    const r = await sql.query("SELECT char_length(message) AS m, char_length(name) AS n, char_length(subject) AS s FROM contact_messages");
    expect(r.rows).toEqual([{ m: 3000, n: 100, s: 150 }]);
  });

  it("the honeypot: a filled website is 202 with no row and no send; an empty one is normal", async () => {
    main = await build({ smtp: SMTP });
    const caught = await post(main, { ...valid, website: "https://spam.example" });
    expect(caught.status).toBe(202);
    expect(caught.body).toEqual({ status: "queued" });
    expect(await rows()).toEqual([]);
    expect(main.fake.sent).toEqual([]);
    expect((await post(main, { ...valid, website: "" })).status).toBe(201);
  });
});

describe("limits (K5)", () => {
  it("with a trusted proxy the third request of one visitor is 429 with Retry-After, while another visitor passes", async () => {
    main = await build({ contactPerIpPerHour: 2 }, { trustProxy: 1 });
    const a = { "X-Forwarded-For": "203.0.113.5" };
    expect((await post(main, valid, a)).status).toBe(202);
    expect((await post(main, valid, a)).status).toBe(202);
    const refused = await post(main, valid, a);
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe("rate_limited");
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(3000);
    expect((await post(main, valid, { "X-Forwarded-For": "203.0.113.6" })).status).toBe(202);
    expect(await rows()).toHaveLength(3);
  });

  it("without a trusted proxy a spoofed X-Forwarded-For does not escape the limit", async () => {
    main = await build({ contactPerIpPerHour: 2 });
    expect((await post(main, valid, { "X-Forwarded-For": "203.0.113.1" })).status).toBe(202);
    expect((await post(main, valid, { "X-Forwarded-For": "203.0.113.2" })).status).toBe(202);
    expect((await post(main, valid, { "X-Forwarded-For": "203.0.113.3" })).status).toBe(429);
  });

  it("invalid bodies count against the limit", async () => {
    main = await build({ contactPerIpPerHour: 2 });
    expect((await post(main, {})).status).toBe(422);
    expect((await post(main, { name: 1 })).status).toBe(422);
    expect((await post(main, valid)).status).toBe(429);
    expect(await rows()).toEqual([]);
  });

  it("the global cap is 429 across IPs, and a refusal by the IP limit does not use up the global count", async () => {
    main = await build({ contactPerIpPerHour: 1, contactGlobalPerHour: 3 }, { trustProxy: 1 });
    const from = (ip: string) => post(main, valid, { "X-Forwarded-For": ip });
    expect((await from("203.0.113.1")).status).toBe(202);
    for (let i = 0; i < 5; i++) expect((await from("203.0.113.1")).status).toBe(429); // refused by the IP bucket: not counted globally
    expect((await from("203.0.113.2")).status).toBe(202);
    expect((await from("203.0.113.3")).status).toBe(202);
    const global = await from("203.0.113.4");
    expect(global.status).toBe(429);
    expect(global.body.error.code).toBe("rate_limited");
    expect(Number(global.headers["retry-after"])).toBeGreaterThan(3000);
  });
});

describe("logs (no body, no IP)", () => {
  const sentinel = {
    name: "SENTINEL-name",
    email: "sentinel-email@example.com",
    subject: "SENTINEL-subject",
    category: "support",
    message: "SENTINEL-message text",
  };
  const leak = (logs: string[]) => logs.join("\n");

  it("the success path and the failing path log only id, category, status and attempt", async () => {
    main = await build({ smtp: SMTP });
    expect((await post(main, sentinel)).status).toBe(201);
    main.fake.plan = ["fail"];
    expect((await post(main, sentinel)).status).toBe(202);
    const text = leak(main.logs);
    expect(text).toMatch(/contact id=\d+ category=support status=sent attempt=1/);
    expect(text).toMatch(/contact id=\d+ category=support status=failed attempt=1/);
    for (const needle of ["SENTINEL", "sentinel-email", "127.0.0.1", "::1"]) expect(text).not.toContain(needle);
    expect(JSON.stringify(await rows())).not.toContain("SENTINEL-mailer-error-text");
  });
});

describe("retention (K9)", () => {
  it("deletes rows older than 12 months in every status, keeps younger ones, and logs only the count", async () => {
    main = await build({ smtp: SMTP });
    const insert = (status: string, months: number) =>
      sql.query(
        `INSERT INTO contact_messages (category, name, email, subject, message, status, sent_at, created_at)
         VALUES ('general', 'SENTINEL-n', 'a@b.co', 's', 'a message of ten', $1, CASE WHEN $1 = 'sent' THEN now() ELSE NULL END, now() - ($2::int * interval '1 month'))`,
        [status, months],
      );
    for (const status of ["pending", "sent", "failed"]) {
      await insert(status, 13);
      await insert(status, 11);
    }
    expect(await main.worker.retain()).toBe(3);
    const left = await rows();
    expect(left).toHaveLength(3);
    expect(left.map((r) => r.status).sort()).toEqual(["failed", "pending", "sent"]);
    expect(main.logs).toContain("contact retention deleted=3");
    expect(leak(main.logs)).not.toContain("SENTINEL");
  });

  const leak = (logs: string[]) => logs.join("\n");
});
