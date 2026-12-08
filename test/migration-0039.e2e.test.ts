import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Migration 0039 (docs/plans/contact-form.md, S1): over a database seeded at 0038, in a throwaway `_test` database that is dropped afterwards.
// contact_messages with its CHECKs and indexes.

const DB = "airplane_games_mig0039_test";
let admin: pg.Client;
let dir: string;
let pool: pg.Pool;

beforeAll(async () => {
  const base = new URL(process.env.DATABASE_URL ?? "");
  const target = new URL(base.toString());
  target.pathname = `/${DB}`;
  admin = new pg.Client({ connectionString: new URL("/postgres", base).toString() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${DB}"`);
  dir = mkdtempSync(join(tmpdir(), "mig0039-"));
  cpSync("drizzle", dir, { recursive: true });
  pool = new pg.Pool({ connectionString: target.toString() });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.tag.slice(0, 4) <= "0038") }));
  await migrate(drizzle({ client: pool }), { migrationsFolder: dir });
  writeFileSync(journalPath, JSON.stringify(journal));
  await migrate(drizzle({ client: pool }), { migrationsFolder: dir });
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await admin.end();
  rmSync(dir, { recursive: true, force: true });
});

type Row = { category: string; name: string; email: string; subject: string; message: string; status: string; attempts: number; sent_at: string | null; last_error: string | null };
const valid: Row = { category: "general", name: "Ann", email: "ann@example.com", subject: "Hi", message: "Hello there", status: "pending", attempts: 0, sent_at: null, last_error: null };

/** Insert `valid` with overrides; null when accepted, else the violated constraint. */
async function insert(over: Partial<Row>): Promise<string | null> {
  const r = { ...valid, ...over };
  try {
    await pool.query(
      "INSERT INTO contact_messages (category, name, email, subject, message, status, attempts, sent_at, last_error) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
      [r.category, r.name, r.email, r.subject, r.message, r.status, r.attempts, r.sent_at, r.last_error],
    );
    return null;
  } catch (e) {
    return (e as { constraint?: string }).constraint ?? String(e);
  }
}

describe("migration 0039", () => {
  it("accepts valid rows, including the limits and a sent row with sent_at", async () => {
    expect(await insert({})).toBeNull();
    expect(await insert({ name: "n".repeat(100), subject: "s".repeat(150), message: "😀".repeat(3000), last_error: "e".repeat(64) })).toBeNull();
    expect(await insert({ status: "sent", sent_at: new Date().toISOString(), attempts: 1 })).toBeNull();
    expect(await insert({ status: "failed", attempts: 6 })).toBeNull();
  });

  it("the CHECKs refuse a bad category, a bad status, a bad length and negative attempts", async () => {
    expect(await insert({ category: "spam" })).toBe("contact_messages_category_check");
    expect(await insert({ status: "queued" })).toBe("contact_messages_status_check");
    expect(await insert({ name: "n".repeat(101) })).toBe("contact_messages_name_check");
    expect(await insert({ name: "" })).toBe("contact_messages_name_check");
    expect(await insert({ email: "ab" })).toBe("contact_messages_email_check");
    expect(await insert({ subject: "s".repeat(151) })).toBe("contact_messages_subject_check");
    expect(await insert({ message: "m".repeat(3001) })).toBe("contact_messages_message_check");
    expect(await insert({ last_error: "e".repeat(65) })).toBe("contact_messages_last_error_check");
    expect(await insert({ attempts: -1 })).toBe("contact_messages_attempts_check");
  });

  it("status sent needs sent_at, and sent_at needs status sent", async () => {
    expect(await insert({ status: "sent" })).toBe("contact_messages_sent_at_check");
    expect(await insert({ status: "pending", sent_at: new Date().toISOString() })).toBe("contact_messages_sent_at_check");
    expect(await insert({ status: "failed", sent_at: new Date().toISOString() })).toBe("contact_messages_sent_at_check");
  });

  it("has the partial due index and the created_at index", async () => {
    const { rows } = await pool.query<{ indexname: string; indexdef: string }>("SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'contact_messages'");
    const defs = Object.fromEntries(rows.map((r) => [r.indexname, r.indexdef]));
    expect(defs.contact_due_idx).toMatch(/\(next_attempt_at\) WHERE .*status.* <> 'sent'.* AND .*attempts.* < 6/);
    expect(defs.contact_created_idx).toContain("(created_at)");
  });
});
