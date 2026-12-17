import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { MediaErasureWorker } from "../src/content/media/media-erasure-worker.js";
import { DatabaseService } from "../src/database/database.module.js";
import { MEDIA_V2_STATEMENT } from "../src/db/enums.js";
import { DrainState } from "../src/platform/drain-state.js";
import { claimSweep, finishSweep } from "../src/purchases/purchase-grant.js";
import { BLOB_STORE, StorageRequestError, StorageUnavailableError } from "../src/storage/blob-store.js";
import type { BlobStore } from "../src/storage/blob-store.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { demoPrincipal, seedRole } from "./roles-helpers.js";
import { emulatorToken } from "./tokens.js";

// NFR-07 steps 2 and 3 (docs/plans/account-deletion-photographer-data.md): the retention sweep and the blob queue, driven through
// `runOnce()` of a worker the test builds itself (its own options, so the lease gap is 0). Every test uses fresh actors.

const PATH = "/v1/admin/media";
const V2 = MEDIA_V2_STATEMENT;
const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
function png(extra: number): Buffer {
  const ancillary = [...be32(extra), 0x74, 0x45, 0x58, 0x74, ...Array<number>(extra).fill(65), 0, 0, 0, 0];
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...be32(13), 0x49, 0x48, 0x44, 0x52, ...be32(64), ...be32(48), 8, 2, 0, 0, 0, 0, 0, 0, 0,
    ...ancillary,
    ...be32(0), 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
}
const bearer = (uid: string) => ({ Authorization: `Bearer ${emulatorToken(uid, "demo-airplane-games", "password")}` });
let counter = 0;
const newKey = () => `sweep-${randomUUID().slice(0, 8)}-${counter++}`;
const freshPng = () => png(40_000 + ++counter + Math.floor(Math.random() * 1e5) * 10);
const enc = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
const idOf = (id: string) => Number(id.slice(4));
const hex = () => `${randomUUID().replaceAll("-", "")}${randomUUID().replaceAll("-", "")}`;

let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let sql: pg.Pool;
let db: DatabaseService;
let memory: BlobStore;
const principals: string[] = [];
const itemIds: number[] = [];
const queueKeys: string[] = [];

type Actor = { uid: string; principal: string; auth: { Authorization: string } };
async function actor(role: "photographer" | "admin"): Promise<Actor> {
  const uid = `mediasweep-${role}-${randomUUID()}`;
  const principal = demoPrincipal(uid);
  principals.push(principal);
  await seedRole(sql, principal, role);
  return { uid, principal, auth: bearer(uid) };
}

const SUB = { fullName: "Sweep Tester", title: "Dusk arrival", credit: "S. Tester", instagramHandle: "sweep.tester", instagramDisplayConsent: true };
type Item = { id: string; state: string; revision: number };
const made = async (res: request.Response): Promise<Item> => {
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  const item = res.body as Item;
  itemIds.push(idOf(item.id));
  return item;
};
const upload = (who: Actor) =>
  request(server).post(PATH).set(who.auth).set("Content-Type", "image/png").set("Idempotency-Key", newKey()).set("X-Rights-Statement", V2).set("X-Submission", enc(SUB)).send(freshPng());
const addVersion = (who: Actor, id: string, revision: number) =>
  request(server).post(`${PATH}/${id}/versions?revision=${revision}`).set(who.auth).set("Content-Type", "image/png").set("Idempotency-Key", newKey()).set("X-Rights-Statement", V2).set("X-Submission", enc(SUB)).send(freshPng());
const publish = (who: Actor, id: string, revision: number) => request(server).post(`${PATH}/${id}/publish`).set(who.auth).send({ revision });
const deleteMe = async (who: Actor) => expect((await request(server).delete("/v1/me").set(who.auth)).status).toBe(204);

type VersionRow = { version: number; sha256: string; content_type: string; published_at: Date | null };
const versionsOf = async (id: string) => (await sql.query<VersionRow>("SELECT version, sha256, content_type, published_at FROM media_versions WHERE media_id = $1 ORDER BY version", [idOf(id)])).rows;
const keyOf = (v: Pick<VersionRow, "sha256">) => `content/photos/${v.sha256}.png`;
const itemRow = async (id: string) => (await sql.query("SELECT * FROM media_items WHERE id = $1", [idOf(id)])).rows[0];
const erasureRow = async (id: string) => (await sql.query<{ erased_at: Date | null }>("SELECT erased_at FROM media_erasures WHERE media_id = $1", [idOf(id)])).rows[0];
const queued = async (key: string) => (await sql.query("SELECT * FROM media_blob_deletions WHERE key = $1", [key])).rows[0];
const auditFor = async (id: string) => (await sql.query<{ detail: { phase: string; items: string[]; versions: string[] } }>("SELECT detail FROM admin_audit WHERE actor = 'system:media_erasure' AND detail->'items' ? $1", [id])).rows;
const auditCount = async () => (await sql.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM admin_audit WHERE actor = 'system:media_erasure'")).rows[0]!.n;

/** A BlobStore that records deletes and fails them as told. */
class ScriptedStore implements BlobStore {
  deletes: string[] = [];
  failure: Error | undefined;
  put = (key: string, bytes: Uint8Array, contentType: string) => memory.put(key, bytes, contentType);
  get = (key: string) => memory.get(key);
  async delete(key: string): Promise<void> {
    this.deletes.push(key);
    if (this.failure) throw this.failure;
    await memory.delete(key);
  }
}

function worker(retentionDays: number | undefined, store: BlobStore = memory): MediaErasureWorker {
  return new MediaErasureWorker(db, { appEnv: "test", mediaErasureRetentionDays: retentionDays }, store, app.get(DrainState), {
    autoStart: false,
    intervalMs: 1000,
    firstDelayMs: 1000,
    jitterMs: 0,
    minGapMs: 0,
  });
}

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();
  db = app.get(DatabaseService);
  memory = app.get<BlobStore>(BLOB_STORE);
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  const owned = "(SELECT id FROM media_items WHERE owner = ANY($1))";
  await sql.query("DELETE FROM media_blob_deletions WHERE key = ANY($1)", [queueKeys]);
  await sql.query("DELETE FROM media_imports WHERE media_id = ANY($1)", [itemIds]);
  await sql.query("DELETE FROM media_erasures WHERE media_id = ANY($1)", [itemIds]);
  await sql.query(`DELETE FROM media_upload_keys WHERE media_id IN ${owned}`, [principals]);
  await sql.query(`DELETE FROM media_submissions WHERE media_id IN ${owned}`, [principals]);
  await frozenDelete(sql, "media_versions", `media_id IN ${owned}`, [principals]);
  await sql.query("DELETE FROM media_items WHERE owner = ANY($1)", [principals]);
  await frozenDelete(sql, "admin_audit", "actor = ANY($1) OR (actor = 'system:media_erasure' AND detail->'items' ?| $2)", [principals, itemIds.map((i) => `med-${i}`)]);
  await sql.query("DELETE FROM account_roles WHERE principal = ANY($1)", [principals]);
  await sql.query("DELETE FROM store_sweep_state WHERE job = 'media_erasure'");
  await sql.end();
  await app.close();
});

describe("the retention sweep (NFR-07 step 2)", () => {
  it("with no retention set it erases nothing, but still answers a run", async () => {
    const owner = await actor("photographer");
    const item = await made(await upload(owner));
    await deleteMe(owner);
    const run = await worker(undefined).runOnce();
    expect(run).toMatchObject({ items: 0, versions: 0 });
    expect(await versionsOf(item.id)).toHaveLength(1);
    expect((await erasureRow(item.id))!.erased_at).toBeNull();
    expect(await auditFor(item.id)).toHaveLength(0);
  });

  it("logs once at start that the retention is unset", () => {
    const log = vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    const w = new MediaErasureWorker(db, { appEnv: "test", mediaErasureRetentionDays: undefined }, memory, app.get(DrainState), { autoStart: true, intervalMs: 1000, firstDelayMs: 3_600_000, jitterMs: 0, minGapMs: 0 });
    w.onModuleInit();
    void w.onModuleDestroy();
    expect(log).toHaveBeenCalledWith("media erasure: MEDIA_ERASURE_RETENTION_DAYS not set; held submissions are kept");
  });

  it("with retention 0 it deletes unpublished versions, repairs draft_version, queues and deletes only their blobs, and audits once", async () => {
    const owner = await actor("photographer");
    const admin = await actor("admin");
    // A: published v1 with a pending v2.
    const a0 = await made(await upload(owner));
    const a1 = await made(await publish(admin, a0.id, a0.revision));
    const a2 = await made(await addVersion(owner, a0.id, a1.revision));
    // B: wholly unpublished.
    const b = await made(await upload(owner));
    // C: unpublished, linked by an import: kept.
    const c = await made(await upload(owner));
    const [cVersion] = await versionsOf(c.id);
    await sql.query("INSERT INTO media_imports (source_system, source_id, media_id, owner, sha256, imported_at) VALUES ('demo-seed', $1, $2, $3, $4, now())", [`sweep-${randomUUID()}`, idOf(c.id), owner.principal, cVersion!.sha256]);
    const [aV1, aV2] = await versionsOf(a0.id);
    const [bV1] = await versionsOf(b.id);
    expect(aV2!.published_at).toBeNull();
    await deleteMe(owner);
    const auditsBefore = await auditCount();
    const revisionBefore = (await itemRow(a0.id)).revision as number;
    expect(a2.id).toBe(a0.id);

    const run = await worker(0).runOnce();
    expect(run).not.toBeNull();
    expect(run!.items).toBeGreaterThanOrEqual(2);

    // A: v2 gone, published v1 stays, the pointer repaired, still readable.
    expect((await versionsOf(a0.id)).map((v) => v.version)).toEqual([1]);
    expect(await itemRow(a0.id)).toMatchObject({ state: "published", draft_version: 1, published_version: 1, review_decision: null, updated_by: "system:media_erasure" });
    expect((await itemRow(a0.id)).revision).toBeGreaterThan(revisionBefore);
    expect((await erasureRow(a0.id))!.erased_at).not.toBeNull();
    expect((await request(server).get(`${PATH}/${a0.id}`).set(admin.auth)).status).toBe(200);
    const listed = await request(server).get(`${PATH}?limit=100`).set(admin.auth);
    expect(listed.body.items.map((i: Item) => i.id)).toContain(a0.id);
    const read = await request(server).get(`/v1/media?ids=${a0.id}`).set(admin.auth);
    expect(read.status).toBe(200);
    expect(read.body.images).toHaveLength(1);
    // blobs: the deleted draft's is gone, the published one stays and was never queued
    expect(await memory.get(keyOf(aV2!))).toBeNull();
    expect(await memory.get(keyOf(aV1!))).not.toBeNull();
    expect(await queued(keyOf(aV1!))).toBeUndefined();
    expect(await queued(keyOf(aV2!))).toBeUndefined(); // deleted and dequeued in the same run

    // B: the item and its submission are gone.
    expect(await itemRow(b.id)).toBeUndefined();
    expect((await sql.query("SELECT 1 FROM media_submissions WHERE media_id = $1", [idOf(b.id)])).rowCount).toBe(0);
    expect((await erasureRow(b.id))!.erased_at).not.toBeNull();
    expect(await memory.get(keyOf(bV1!))).toBeNull();

    // C: the linked draft stays with its blob and stays held.
    expect(await versionsOf(c.id)).toHaveLength(1);
    expect(await memory.get(keyOf(cVersion!))).not.toBeNull();
    expect((await erasureRow(c.id))!.erased_at).toBeNull();

    // exactly one audit row for the run, listing what went (version numbers included)
    expect(await auditFor(c.id)).toHaveLength(0);
    const audit = await auditFor(a0.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]!.detail).toMatchObject({ phase: "erased" });
    expect(audit[0]!.detail.items).toEqual(expect.arrayContaining([a0.id, b.id]));
    expect(audit[0]!.detail.versions).toEqual(expect.arrayContaining([`${a0.id}/v2`, `${b.id}/v1`]));
    expect(await auditCount()).toBe(auditsBefore + 1);

    // a second run with nothing new to erase writes no audit row and leaves the linked draft alone
    const revC = (await itemRow(c.id)).revision;
    await worker(0).runOnce();
    expect(await auditCount()).toBe(auditsBefore + 1);
    expect((await itemRow(c.id)).revision).toBe(revC);

    // staff unlink it; the next sweep finishes the erasure
    await sql.query("DELETE FROM media_imports WHERE media_id = $1", [idOf(c.id)]);
    await worker(0).runOnce();
    expect(await itemRow(c.id)).toBeUndefined();
    expect((await erasureRow(c.id))!.erased_at).not.toBeNull();
    expect(await memory.get(keyOf(cVersion!))).toBeNull();
    expect(await auditFor(c.id)).toHaveLength(1);
  });

  it("keeps a never-published item that a content item links, with erased_at null", async () => {
    const owner = await actor("photographer");
    const item = await made(await upload(owner));
    const id = `sweep-${randomUUID().slice(0, 12)}`;
    await sql.query(
      `INSERT INTO content_items (module, id, rank, status, source, data, version, media_id, created_at, updated_at, updated_by, created_by)
       VALUES ('airport-spotter', $1, 'trainee', 'approved', 'client_sheet', '{}'::jsonb, 1, $2, now(), now(), 'test', 'test')`,
      [id, idOf(item.id)],
    );
    try {
      await deleteMe(owner);
      await worker(0).runOnce();
      expect(await versionsOf(item.id)).toHaveLength(1);
      expect((await erasureRow(item.id))!.erased_at).toBeNull();
    } finally {
      await sql.query("DELETE FROM content_items WHERE module = 'airport-spotter' AND id = $1", [id]);
    }
  });

  it("one failing item does not stop the batch", async () => {
    const owner = await actor("photographer");
    const first = await made(await upload(owner));
    const second = await made(await upload(owner));
    await deleteMe(owner);
    const w = worker(0);
    const real = (w as unknown as { eraseItem: (...args: unknown[]) => Promise<unknown> }).eraseItem.bind(w);
    const failing = Math.min(idOf(first.id), idOf(second.id));
    vi.spyOn(w as unknown as { eraseItem: (tx: unknown, id: number) => Promise<unknown> }, "eraseItem").mockImplementation(async (tx, id) => {
      if (id === failing) throw new Error("boom");
      return real(tx, id);
    });
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    await w.runOnce();
    const other = failing === idOf(first.id) ? second : first;
    const bad = failing === idOf(first.id) ? first : second;
    expect(await itemRow(other.id)).toBeUndefined();
    expect((await erasureRow(other.id))!.erased_at).not.toBeNull();
    expect(await itemRow(bad.id)).toBeDefined();
    expect((await erasureRow(bad.id))!.erased_at).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`med-${failing}`));
  });

  it("waits for the retention period", async () => {
    const owner = await actor("photographer");
    const item = await made(await upload(owner));
    await deleteMe(owner);
    await worker(30).runOnce();
    expect(await itemRow(item.id)).toBeDefined();
    expect((await erasureRow(item.id))!.erased_at).toBeNull();
    await sql.query("UPDATE media_erasures SET requested_at = now() - interval '31 days' WHERE media_id = $1", [idOf(item.id)]);
    await worker(30).runOnce();
    expect(await itemRow(item.id)).toBeUndefined();
  });
});

describe("the blob queue (NFR-07 step 3)", () => {
  const enqueue = async (key: string, extra = "") => {
    queueKeys.push(key);
    await sql.query(`INSERT INTO media_blob_deletions (key, due_at${extra ? ", attempts" : ""}) VALUES ($1, now()${extra ? ", " + extra : ""})`, [key]);
  };
  const newKeyFor = () => `content/photos/${hex().slice(0, 64)}.png`;

  it("does not delete bytes a version still uses, and treats a missing blob as done", async () => {
    const owner = await actor("photographer");
    const item = await made(await upload(owner));
    const [v] = await versionsOf(item.id);
    await enqueue(keyOf(v!));
    const gone = newKeyFor();
    await enqueue(gone);
    const store = new ScriptedStore();
    await worker(undefined, store).runOnce();
    expect(store.deletes).toContain(gone);
    expect(store.deletes).not.toContain(keyOf(v!));
    expect(await queued(keyOf(v!))).toBeUndefined();
    expect(await queued(gone)).toBeUndefined();
    expect(await memory.get(keyOf(v!))).not.toBeNull();
  });

  it("does not delete bytes an import row uses", async () => {
    const owner = await actor("photographer");
    const item = await made(await upload(owner));
    const sha = hex().slice(0, 64);
    await sql.query("INSERT INTO media_imports (source_system, source_id, media_id, owner, sha256, imported_at) VALUES ('demo-seed', $1, $2, $3, $4, now())", [`sweep-${randomUUID()}`, idOf(item.id), owner.principal, sha]);
    const key = `content/photos/${sha}.png`;
    await enqueue(key);
    const store = new ScriptedStore();
    await worker(undefined, store).runOnce();
    expect(store.deletes).not.toContain(key);
    expect(await queued(key)).toBeUndefined();
  });

  it("backs off exponentially on a storage failure and records only the error class", async () => {
    const key = newKeyFor();
    await enqueue(key);
    const store = new ScriptedStore();
    store.failure = new StorageUnavailableError("https://secret.example/key?token=SENTINEL");
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    await worker(undefined, store).runOnce();
    expect(warn).toHaveBeenCalledWith("media blob deletion failed (StorageUnavailableError, attempt 1)");
    let row = await queued(key);
    expect(row).toMatchObject({ attempts: 1, last_error: "StorageUnavailableError" });
    expect(new Date(row.due_at).getTime()).toBeGreaterThan(Date.now() + 30_000);
    // not due: the next run does not touch it
    const calls = store.deletes.length;
    await worker(undefined, store).runOnce();
    expect(store.deletes.length).toBe(calls);
    // due again, a request error
    await sql.query("UPDATE media_blob_deletions SET due_at = now() WHERE key = $1", [key]);
    store.failure = new StorageRequestError(403);
    await worker(undefined, store).runOnce();
    row = await queued(key);
    expect(row).toMatchObject({ attempts: 2, last_error: "StorageRequestError 403" });
    expect(JSON.stringify(row)).not.toContain("SENTINEL");
    expect(new Date(row.due_at).getTime() - Date.now()).toBeGreaterThan(90_000); // 2 minutes
    // success removes it
    await sql.query("UPDATE media_blob_deletions SET due_at = now() WHERE key = $1", [key]);
    store.failure = undefined;
    await worker(undefined, store).runOnce();
    expect(await queued(key)).toBeUndefined();
  });

  it("parks a row at the attempt cap for 30 days, logs an ERROR and keeps it", async () => {
    const key = newKeyFor();
    await enqueue(key, "9");
    const error = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const store = new ScriptedStore();
    store.failure = new StorageUnavailableError();
    await worker(undefined, store).runOnce();
    const row = await queued(key);
    expect(row.attempts).toBe(10);
    expect(new Date(row.due_at).getTime()).toBeGreaterThan(Date.now() + 29 * 24 * 3_600_000);
    expect(error).toHaveBeenCalled();
  });

  it("lets only one worker run at a time", async () => {
    const claim = await claimSweep(db.db, "media_erasure", 0);
    expect(claim).not.toBeNull();
    try {
      expect(await worker(0).runOnce()).toBeNull();
    } finally {
      await finishSweep(db.db, "media_erasure", { success: true, startedAt: claim!.startedAt });
    }
    expect(await worker(0).runOnce()).not.toBeNull();
  });
});
