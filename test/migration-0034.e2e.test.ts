import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Migration 0034 (docs/plans/admin-session-refresh.md R1): over a database seeded at 0033, in a throwaway `_test` database that is
// dropped afterwards. Two new tables with their CHECKs and indexes; the audit CHECK is widened by `refresh_reuse` and every old row stays.

const DB = "airplane_games_mig0034_test";
const PRINCIPAL = "firebase:demo-airplane-games:mig0034";
let admin: pg.Client;
let dir: string;
let url: string;
let pool: pg.Pool;

beforeAll(async () => {
  const base = new URL(process.env.DATABASE_URL ?? "");
  const target = new URL(base.toString());
  target.pathname = `/${DB}`;
  url = target.toString();
  admin = new pg.Client({ connectionString: new URL("/postgres", base).toString() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${DB}"`);
  // A copy of the migrations folder whose journal stops at 0033.
  dir = mkdtempSync(join(tmpdir(), "mig0034-"));
  cpSync("drizzle", dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  journal.entries = journal.entries.filter((e: { tag: string }) => e.tag < "0034");
  expect(journal.entries.at(-1).tag.startsWith("0033")).toBe(true);
  writeFileSync(journalPath, JSON.stringify(journal));
  pool = new pg.Pool({ connectionString: url });
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await admin.end();
  rmSync(dir, { recursive: true, force: true });
});

/** The constraint (or SQLSTATE) a statement violated, or null when it succeeded. */
async function violated(sql: string, params: unknown[] = []): Promise<string | null> {
  try {
    await pool.query(sql, params);
    return null;
  } catch (e) {
    const err = e as { code?: string; constraint?: string };
    return err.constraint ?? err.code ?? "unknown";
  }
}

const hash = () => randomBytes(32);

type FamilyOverrides = Partial<{ principal: string; envelope: Buffer; state: string; reason: string | null; revokedAt: string | null; absolute: string }>;
const insertFamily = (id: string, o: FamilyOverrides = {}) =>
  violated(
    `INSERT INTO admin_refresh_families (family_id, principal, envelope, state, revoke_reason, revoked_at, absolute_expires_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, ${o.absolute ?? "now() + interval '10 days'"}, now(), now())`,
    [id, o.principal ?? PRINCIPAL, o.envelope ?? Buffer.from([1]), o.state ?? "active", o.reason ?? null, o.revokedAt ?? null],
  );

type TokenOverrides = Partial<{ hash: Buffer; state: string; successor: Buffer | null; usedAt: string | null }>;
const insertToken = (familyId: string, o: TokenOverrides = {}) =>
  violated(
    "INSERT INTO admin_refresh_tokens (token_hash, family_id, state, successor_hash, used_at, idle_expires_at, created_at) VALUES ($1, $2, $3, $4, $5, now() + interval '1 day', now())",
    [o.hash ?? hash(), familyId, o.state ?? "current", o.successor ?? null, o.usedAt ?? null],
  );

describe("migration 0034", () => {
  it("leaves every old audit row valid, and the widened CHECK accepts refresh_reuse and nothing else new", async () => {
    await migrate(drizzle({ client: pool }), { migrationsFolder: dir });
    for (const action of ["content_import", "role_self_activate", "media_review"]) {
      await pool.query("INSERT INTO admin_audit (actor, action, target, detail, created_at) VALUES ('seed', $1, 't', '{}', now())", [action]);
    }
    const before = (await pool.query("SELECT count(*)::int AS n FROM admin_audit")).rows[0].n;
    expect((await pool.query("SELECT to_regclass('admin_refresh_families') AS t")).rows[0].t).toBeNull();

    await migrate(drizzle({ client: pool }), { migrationsFolder: "./drizzle" }); // to head

    expect((await pool.query("SELECT count(*)::int AS n FROM admin_audit")).rows[0].n).toBe(before);
    const check = (await pool.query("SELECT convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'admin_audit_action_check'")).rows;
    expect(check).toHaveLength(1);
    expect(check[0].convalidated).toBe(true);
    expect(check[0].def).toContain("'refresh_reuse'");
    expect(check[0].def).toContain("'role_self_activate'");
    expect(await violated("INSERT INTO admin_audit (actor, action, target, detail, created_at) VALUES ('system:admin-refresh', 'refresh_reuse', $1, '{}', now())", [PRINCIPAL])).toBeNull();
    expect(await violated("INSERT INTO admin_audit (actor, action, target, detail, created_at) VALUES ('x', 'refresh_other', 't', '{}', now())")).toBe("admin_audit_action_check");
  });

  it("creates both tables with every CHECK validated and the four indexes", async () => {
    const checks = (
      await pool.query(
        "SELECT conname, convalidated FROM pg_constraint WHERE contype = 'c' AND conrelid IN ('admin_refresh_families'::regclass, 'admin_refresh_tokens'::regclass) ORDER BY conname",
      )
    ).rows.map((c) => [c.conname, c.convalidated]);
    expect(checks).toEqual([
      ["admin_refresh_families_absolute_check", true],
      ["admin_refresh_families_envelope_check", true],
      ["admin_refresh_families_principal_check", true],
      ["admin_refresh_families_reason_rule_check", true],
      ["admin_refresh_families_revoke_reason_check", true],
      ["admin_refresh_families_revoked_at_rule_check", true],
      ["admin_refresh_families_state_check", true],
      ["admin_refresh_tokens_hash_check", true],
      ["admin_refresh_tokens_state_check", true],
      ["admin_refresh_tokens_successor_hash_check", true],
      ["admin_refresh_tokens_used_rule_check", true],
    ]);
    const indexes = (await pool.query("SELECT indexname, indexdef FROM pg_indexes WHERE tablename LIKE 'admin_refresh_%' ORDER BY indexname")).rows;
    const byName = Object.fromEntries(indexes.map((i) => [i.indexname, i.indexdef as string]));
    expect(Object.keys(byName).sort()).toEqual([
      "admin_refresh_families_absolute",
      "admin_refresh_families_pkey",
      "admin_refresh_families_principal_active",
      "admin_refresh_tokens_family_idle",
      "admin_refresh_tokens_one_current",
      "admin_refresh_tokens_pkey",
    ]);
    expect(byName.admin_refresh_tokens_one_current).toContain("UNIQUE");
    expect(byName.admin_refresh_tokens_one_current).toMatch(/WHERE \(?\(?state\)?\s*=\s*'current'/);
    expect(byName.admin_refresh_families_principal_active).toMatch(/WHERE \(?\(?state\)?\s*=\s*'active'/);
    expect(byName.admin_refresh_tokens_family_idle).toContain("(family_id, idle_expires_at)");
  });

  it("holds the family CHECKs", async () => {
    const id = randomUUID();
    expect(await insertFamily(id)).toBeNull();
    expect(await insertFamily(randomUUID(), { principal: "" })).toBe("admin_refresh_families_principal_check");
    expect(await insertFamily(randomUUID(), { principal: "uid-without-prefix" })).toBe("admin_refresh_families_principal_check");
    expect(await insertFamily(randomUUID(), { principal: `firebase:p:${"u".repeat(300)}` })).toBe("admin_refresh_families_principal_check");
    expect(await insertFamily(randomUUID(), { envelope: Buffer.alloc(0) })).toBe("admin_refresh_families_envelope_check");
    expect(await insertFamily(randomUUID(), { envelope: Buffer.alloc(4097) })).toBe("admin_refresh_families_envelope_check");
    expect(await insertFamily(randomUUID(), { envelope: Buffer.alloc(4096) })).toBeNull();
    expect(await insertFamily(randomUUID(), { state: "paused", reason: "reused" })).toBe("admin_refresh_families_state_check");
    expect(await insertFamily(randomUUID(), { state: "revoked", reason: "mystery", revokedAt: "2026-01-01T00:00:00Z" })).toBe("admin_refresh_families_revoke_reason_check");
    // The rule: active without a reason, revoked with a reason and a time, never one without the other.
    expect(await insertFamily(randomUUID(), { state: "active", reason: "reused" })).toBe("admin_refresh_families_reason_rule_check");
    expect(await insertFamily(randomUUID(), { state: "revoked", reason: null, revokedAt: "2026-01-01T00:00:00Z" })).toBe("admin_refresh_families_reason_rule_check");
    expect(await insertFamily(randomUUID(), { state: "revoked", reason: "reused", revokedAt: null })).toBe("admin_refresh_families_revoked_at_rule_check");
    expect(await insertFamily(randomUUID(), { state: "active", reason: null, revokedAt: "2026-01-01T00:00:00Z" })).toBe("admin_refresh_families_revoked_at_rule_check");
    for (const reason of ["reused", "signed_out", "role_revoked", "blocked", "evicted"]) {
      expect(await insertFamily(randomUUID(), { state: "revoked", reason, revokedAt: "2026-01-01T00:00:00Z" }), reason).toBeNull();
    }
    // Absolute expiry: after creation and at most 14 days and 5 minutes past it.
    expect(await insertFamily(randomUUID(), { absolute: "now() - interval '1 second'" })).toBe("admin_refresh_families_absolute_check");
    expect(await insertFamily(randomUUID(), { absolute: "now() + interval '14 days 6 minutes'" })).toBe("admin_refresh_families_absolute_check");
    expect(await insertFamily(randomUUID(), { absolute: "now() + interval '14 days 4 minutes'" })).toBeNull();
    expect(await insertFamily(id)).toBe("admin_refresh_families_pkey");
  });

  it("holds the token CHECKs, the one-current index and the cascade", async () => {
    const family = randomUUID();
    await insertFamily(family);
    const first = hash();
    expect(await insertToken(family, { hash: first })).toBeNull();
    expect(await insertToken(family, { hash: first })).toBe("admin_refresh_tokens_pkey");
    expect(await insertToken(family, { hash: randomBytes(31) })).toBe("admin_refresh_tokens_hash_check");
    expect(await insertToken(family, { hash: randomBytes(33) })).toBe("admin_refresh_tokens_hash_check");
    // A second `current` row of the family is refused; a `used` row is fine.
    expect(await insertToken(family)).toBe("admin_refresh_tokens_one_current");
    expect(await insertToken(family, { state: "used", successor: first, usedAt: "2026-01-01T00:00:00Z" })).toBeNull();
    expect(await insertToken(family, { state: "used", successor: first, usedAt: "2026-01-01T00:00:00Z" })).toBeNull();
    // Used needs both the successor and the time; current needs neither.
    expect(await insertToken(family, { state: "used", successor: null, usedAt: "2026-01-01T00:00:00Z" })).toBe("admin_refresh_tokens_used_rule_check");
    expect(await insertToken(family, { state: "used", successor: first, usedAt: null })).toBe("admin_refresh_tokens_used_rule_check");
    expect(await insertToken(randomUUID())).toMatch(/^admin_refresh_tokens_family_id/); // the foreign key: no such family
    const other = randomUUID();
    await insertFamily(other);
    expect(await insertToken(other, { state: "current", successor: first, usedAt: "2026-01-01T00:00:00Z" })).toBe("admin_refresh_tokens_used_rule_check");
    expect(await insertToken(other, { state: "retired" })).toBe("admin_refresh_tokens_state_check");
    expect(await insertToken(other, { state: "used", successor: randomBytes(31), usedAt: "2026-01-01T00:00:00Z" })).toBe("admin_refresh_tokens_successor_hash_check");

    expect((await pool.query("SELECT count(*)::int AS n FROM admin_refresh_tokens WHERE family_id = $1", [family])).rows[0].n).toBe(3);
    await pool.query("DELETE FROM admin_refresh_families WHERE family_id = $1", [family]);
    expect((await pool.query("SELECT count(*)::int AS n FROM admin_refresh_tokens WHERE family_id = $1", [family])).rows[0].n).toBe(0);
  });
});
