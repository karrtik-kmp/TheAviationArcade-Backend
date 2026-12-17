import { randomUUID } from "node:crypto";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { APP_CONFIG } from "../src/config/config.module.js";
import type { AppConfig } from "../src/config/config.module.js";
import { MediaErasure } from "../src/content/media/media-erasure.js";
import { DatabaseService } from "../src/database/database.module.js";
import { MEDIA_V2_STATEMENT } from "../src/db/enums.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { demoPrincipal, seedRole } from "./roles-helpers.js";
import { emulatorToken } from "./tokens.js";

// NFR-07 step 1 (docs/plans/account-deletion-photographer-data.md): DELETE /v1/me blanks a photographer's private submission fields,
// takes unpublished items out of the queue and HOLDS every item (media_erasures). Staff may read and withdraw a held item, nothing
// else (409); its owner gets 404. Every test uses fresh actors; the suite deletes only its own rows.

const PATH = "/v1/admin/media";
const V2 = MEDIA_V2_STATEMENT;
const HELD_MESSAGE = "This photo belongs to a deleted account.";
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
const newKey = () => `erase-${randomUUID().slice(0, 8)}-${counter++}`;
const freshPng = () => png(30_000 + ++counter + Math.floor(Math.random() * 1e5) * 10);
const enc = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
const idOf = (id: string) => Number(id.slice(4));

let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let sql: pg.Pool;
const principals: string[] = [];

type Actor = { uid: string; principal: string; auth: { Authorization: string } };
async function actor(role: "photographer" | "admin" | null): Promise<Actor> {
  const uid = `mediaerase-${role ?? "none"}-${randomUUID()}`;
  const principal = demoPrincipal(uid);
  principals.push(principal);
  if (role) await seedRole(sql, principal, role);
  return { uid, principal, auth: bearer(uid) };
}

const SUB = { fullName: "Erase Tester", title: "Dawn departure", credit: "E. Tester", instagramHandle: "erase.tester", instagramDisplayConsent: true };
type Item = { id: string; state: string; revision: number };

const upload = (who: Actor) =>
  request(server).post(PATH).set(who.auth).set("Content-Type", "image/png").set("Idempotency-Key", newKey()).set("X-Rights-Statement", V2).set("X-Submission", enc(SUB)).send(freshPng());
const addVersion = (who: Actor, id: string, revision: number) =>
  request(server).post(`${PATH}/${id}/versions?revision=${revision}`).set(who.auth).set("Content-Type", "image/png").set("Idempotency-Key", newKey()).set("X-Rights-Statement", V2).set("X-Submission", enc(SUB)).send(freshPng());
const review = (who: Actor, id: string, body: unknown) => request(server).post(`${PATH}/${id}/review`).set(who.auth).send(body as object);
const publish = (who: Actor, id: string, revision: number) => request(server).post(`${PATH}/${id}/publish`).set(who.auth).send({ revision });
const withdraw = (who: Actor, id: string, revision: number) => request(server).post(`${PATH}/${id}/withdraw`).set(who.auth).send({ revision });
const getItem = (who: Actor, id: string) => request(server).get(`${PATH}/${id}`).set(who.auth);
const list = (who: Actor, query = "") => request(server).get(`${PATH}${query}`).set(who.auth);
const patch = (who: Actor, id: string, body: unknown) => request(server).patch(`${PATH}/${id}`).set(who.auth).send(body as object);
const putRights = (who: Actor, id: string, body: unknown) => request(server).put(`${PATH}/${id}/rights`).set(who.auth).send(body as object);
const deleteMe = (who: Actor) => request(server).delete("/v1/me").set(who.auth);

async function made(res: request.Response): Promise<Item> {
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res.body as Item;
}
/** An item published by `admin` after upload by `owner`. */
async function publishedItem(owner: Actor, admin: Actor): Promise<Item> {
  const item = await made(await upload(owner));
  return made(await publish(admin, item.id, item.revision));
}

/** A raw item (pre-0019 without a rights statement, an imported d1 item, or a published v1) as SQL writes it; no submission row unless `submission`. */
async function rawItem(owner: Actor, o: { state: "unverified" | "published"; rights: string | null; submission?: boolean }): Promise<string> {
  const client = await sql.connect();
  try {
    await client.query("BEGIN");
    const def = (await client.query<{ def: string }>("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'media_versions_publishable_check'")).rows[0]!.def.replace(/ NOT VALID$/, "");
    await client.query("ALTER TABLE media_versions DROP CONSTRAINT media_versions_publishable_check");
    const published = o.state === "published";
    const item = await client.query<{ id: string }>(
      `INSERT INTO media_items (owner, state, draft_version, published_version, created_by, updated_by, created_at, updated_at)
       VALUES ($1, $2, 1, $3, $1, $1, clock_timestamp(), clock_timestamp()) RETURNING id`,
      [owner.principal, o.state, published ? 1 : null],
    );
    const id = Number(item.rows[0]!.id);
    const bytes = freshPng();
    await client.query(
      `INSERT INTO media_versions (media_id, version, sha256, content_type, byte_size, width, height, credit_name, credit_required, licence_name,
          published_at, created_by, created_at, updated_at, updated_by, rights_statement, rights_stated_by, rights_stated_at)
       VALUES ($1, 1, $2, 'image/png', $3, 64, 48, 'Raw Credit', true, 'CC BY 4.0', ${published ? "clock_timestamp()" : "NULL"}, $4, clock_timestamp(), clock_timestamp(), $4, $5, $6, ${o.rights === null ? "NULL" : "clock_timestamp()"})`,
      [id, `${randomUUID().replaceAll("-", "")}${randomUUID().replaceAll("-", "")}`, bytes.length, owner.principal, o.rights, o.rights === null ? null : owner.principal],
    );
    if (o.submission) {
      await client.query(
        `INSERT INTO media_submissions (media_id, full_name, instagram_handle, instagram_display_consent, updated_at, updated_by)
         VALUES ($1, 'Raw Person', 'raw.person', true, now(), $2)`,
        [id, owner.principal],
      );
    }
    await client.query(`ALTER TABLE media_versions ADD CONSTRAINT media_versions_publishable_check ${def} NOT VALID`);
    await client.query("COMMIT");
    return `med-${id}`;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

type Row = { state: string; revision: number; draft_version: number; published_version: number | null; review_decision: string | null };
const itemRow = async (id: string): Promise<Row> => (await sql.query<Row>("SELECT * FROM media_items WHERE id = $1", [idOf(id)])).rows[0]!;
const submissionRow = async (id: string) => (await sql.query("SELECT * FROM media_submissions WHERE media_id = $1", [idOf(id)])).rows[0];
const auditRows = async (who: Actor) =>
  (await sql.query<{ detail: { phase: string; items: string[]; published: number; hidden: number } }>("SELECT detail FROM admin_audit WHERE actor = $1 AND action = 'account_media_erasure'", [who.principal])).rows;
const heldIds = async (who: Actor) =>
  (await sql.query<{ media_id: string; erased_at: Date | null }>("SELECT e.media_id, e.erased_at FROM media_erasures e JOIN media_items i ON i.id = e.media_id WHERE i.owner = $1 ORDER BY 1", [who.principal])).rows;

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();
});

afterAll(async () => {
  const owned = "(SELECT id FROM media_items WHERE owner = ANY($1))";
  await sql.query(`DELETE FROM media_erasures WHERE media_id IN ${owned}`, [principals]);
  await sql.query(`DELETE FROM media_upload_keys WHERE media_id IN ${owned}`, [principals]);
  await sql.query(`DELETE FROM media_submissions WHERE media_id IN ${owned}`, [principals]);
  await frozenDelete(sql, "media_versions", `media_id IN ${owned}`, [principals]);
  await sql.query("DELETE FROM media_items WHERE owner = ANY($1)", [principals]);
  await frozenDelete(sql, "admin_audit", "actor = ANY($1)", [principals]);
  await sql.query("DELETE FROM account_roles WHERE principal = ANY($1)", [principals]);
  await sql.end();
  await app.close();
});

describe("DELETE /v1/me and the photographer's media (NFR-07 step 1)", () => {
  /** A photographer with every kind of item, deleted once. */
  async function deleted() {
    const owner = await actor("photographer");
    const admin = await actor("admin");
    const pubV1 = await rawItem(owner, { state: "published", rights: "v1_own", submission: true });
    const pubPending = await publishedItem(owner, admin);
    const pendingV = await made(await addVersion(owner, pubPending.id, pubPending.revision));
    const pubChanges = await publishedItem(owner, admin);
    const changesV = await made(await addVersion(owner, pubChanges.id, pubChanges.revision));
    await made(await review(admin, pubChanges.id, { revision: changesV.revision, decision: "changes_requested", reason: "Crop it tighter." }));
    const unverified = await made(await upload(owner));
    const declinedFresh = await made(await upload(owner));
    await made(await review(admin, declinedFresh.id, { revision: declinedFresh.revision, decision: "declined", reason: "Not an aviation photo." }));
    const pre0019 = await rawItem(owner, { state: "unverified", rights: null });
    const imported = await rawItem(owner, { state: "unverified", rights: "d1_private_review", submission: true });
    const once = await publishedItem(owner, admin);
    const onceWithdrawn = await made(await withdraw(admin, once.id, once.revision));
    const all = [pubV1, pubPending.id, pubChanges.id, unverified.id, declinedFresh.id, pre0019, imported, once.id];
    // airport and the public name stay or go as the plan says: set them on every submission row first.
    await sql.query("UPDATE media_submissions SET airport = 'EGLL', public_name = 'Pub Name', public_link = 'https://example.com/p' WHERE media_id = ANY($1)", [all.map(idOf)]);
    const credits = new Map<string, string | null>();
    for (const id of [pubV1, pubPending.id, pubChanges.id]) {
      credits.set(id, (await sql.query("SELECT credit_name FROM media_versions WHERE media_id = $1 AND version = 1", [idOf(id)])).rows[0].credit_name);
    }
    expect(pendingV.state).toBe("published");
    const res = await deleteMe(owner);
    expect(res.status).toBe(204);
    return { owner, admin, pubV1, pubPending, pubChanges, unverified, declinedFresh, pre0019, imported, once, onceWithdrawn, all, credits };
  }

  it("blanks the private fields, keeps airport and credit, withdraws unverified items and clears the queue", async () => {
    const d = await deleted();
    for (const id of d.all) {
      const s = await submissionRow(id);
      if (s === undefined) continue; // the pre-0019 item never had one
      expect(s, id).toMatchObject({ full_name: null, instagram_handle: null, instagram_display_consent: false, public_name: null, public_link: null, airport: "EGLL" });
    }
    expect(await submissionRow(d.pre0019)).toBeUndefined();
    for (const id of [d.pubV1, d.pubPending.id, d.pubChanges.id]) {
      const row = await itemRow(id);
      expect(row, id).toMatchObject({ state: "published", published_version: 1, draft_version: 1, review_decision: null });
      expect((await sql.query("SELECT credit_name FROM media_versions WHERE media_id = $1 AND version = 1", [idOf(id)])).rows[0].credit_name).toBe(d.credits.get(id));
    }
    for (const id of [d.unverified.id, d.declinedFresh.id, d.pre0019, d.imported]) {
      expect(await itemRow(id), id).toMatchObject({ state: "withdrawn", published_version: null, review_decision: null });
    }
    expect(await itemRow(d.once.id)).toMatchObject({ state: "withdrawn", review_decision: null });
    // public read still serves the kept items
    const publicRead = await request(server).get(`/v1/media?ids=${[d.pubV1, d.pubPending.id, d.pubChanges.id].join(",")}`).set(d.admin.auth);
    expect(publicRead.status).toBe(200);
    expect(publicRead.body.images).toHaveLength(3);
    // the pending queue no longer lists them, and nothing of the owner counts toward the cap
    const pending = await list(d.admin, "?pending=true&limit=100");
    expect(pending.body.items.map((i: Item) => i.id)).not.toEqual(expect.arrayContaining([d.pubPending.id]));
    expect(pending.body.items.map((i: Item) => i.id)).not.toContain(d.pubChanges.id);
    const waiting = (await sql.query("SELECT COUNT(*)::int AS n FROM media_items WHERE owner = $1 AND state = 'unverified'", [d.owner.principal])).rows[0].n;
    expect(waiting).toBe(0);
    expect((await heldIds(d.owner)).map((r) => `med-${r.media_id}`).sort()).toEqual([...d.all].sort());
    expect((await heldIds(d.owner)).every((r) => r.erased_at === null)).toBe(true);
  });

  it("writes exactly one audit row, and a second DELETE changes nothing", async () => {
    const d = await deleted();
    const rows = await auditRows(d.owner);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.detail).toMatchObject({ phase: "requested", published: 3, hidden: 5 });
    expect([...rows[0]!.detail.items].sort()).toEqual([...d.all].sort());
    expect(JSON.stringify(rows[0]!.detail)).not.toContain("Erase Tester");
    const before = await Promise.all(d.all.map(itemRow));
    expect((await deleteMe(d.owner)).status).toBe(204);
    expect(await auditRows(d.owner)).toHaveLength(1);
    expect(await Promise.all(d.all.map(itemRow))).toEqual(before);
  });

  it("an account with no media writes no audit row", async () => {
    const nobody = await actor(null);
    expect((await deleteMe(nobody)).status).toBe(204);
    expect(await auditRows(nobody)).toHaveLength(0);
  });

  it("the shared demo principal's media is left alone", async () => {
    const demo = await actor("photographer");
    const item = await made(await upload(demo));
    const erasure = new MediaErasure(app.get(DatabaseService), { ...app.get<AppConfig>(APP_CONFIG), demoPrincipal: demo.principal });
    await erasure.onAccountDeleted(demo.principal);
    expect(await itemRow(item.id)).toMatchObject({ state: "unverified", revision: item.revision });
    expect(await submissionRow(item.id)).toMatchObject({ full_name: "Erase Tester" });
    expect(await heldIds(demo)).toHaveLength(0);
    expect(await auditRows(demo)).toHaveLength(0);
  });

  it("staff: every write but withdraw is 409 on a held item, withdraw works, reads stay open", async () => {
    const d = await deleted();
    const current = async (id: string) => (await itemRow(id)).revision;
    const expectHeld = (res: request.Response) => {
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.error).toMatchObject({ code: "account_deleted", message: HELD_MESSAGE });
    };
    const target = d.pubPending.id;
    expectHeld(await publish(d.admin, target, await current(target)));
    expectHeld(await review(d.admin, target, { revision: await current(target), decision: "changes_requested", reason: "x" }));
    expectHeld(await review(d.admin, d.unverified.id, { revision: await current(d.unverified.id), decision: null }));
    expectHeld(await patch(d.admin, target, { revision: await current(target), description: "Staff note" }));
    expectHeld(await addVersion(d.admin, target, await current(target)));
    expectHeld(await putRights(d.admin, target, { revision: await current(target), statement: "v1_own" }));
    // republishing the withdrawn once-published item (G-3)
    expectHeld(await publish(d.admin, d.once.id, await current(d.once.id)));

    const read = await getItem(d.admin, target);
    expect(read.status).toBe(200);
    expect(read.body.preview).toBeDefined();
    const listed = await list(d.admin, "?limit=100");
    expect(listed.body.items.map((i: Item) => i.id)).toContain(target);

    const gone = await withdraw(d.admin, target, await current(target));
    expect(gone.status).toBe(200);
    expect(gone.body.state).toBe("withdrawn");
  });

  it("owner: list excludes held items, get and writes are 404, and an upload is 404 with nothing written", async () => {
    const d = await deleted();
    const target = d.pubPending.id;
    const rev = (await itemRow(target)).revision;
    const mine = await list(d.owner, "?limit=100");
    expect(mine.status).toBe(200);
    expect(mine.body.items).toEqual([]);
    expect((await getItem(d.owner, target)).status).toBe(404);
    expect((await patch(d.owner, target, { revision: rev, description: "Mine" })).status).toBe(404);
    expect((await addVersion(d.owner, target, rev)).status).toBe(404);
    expect((await putRights(d.owner, target, { revision: rev, statement: "v1_own" })).status).toBe(404);
    const before = (await sql.query("SELECT COUNT(*)::int AS n FROM media_items WHERE owner = $1", [d.owner.principal])).rows[0].n;
    const up = await upload(d.owner);
    expect(up.status).toBe(404);
    expect(up.body.error.code).toBe("not_found");
    expect((await sql.query("SELECT COUNT(*)::int AS n FROM media_items WHERE owner = $1", [d.owner.principal])).rows[0].n).toBe(before);
    // a photographer without held items still uploads
    const other = await actor("photographer");
    expect((await upload(other)).status).toBe(201);
  });

  it("a held published item with a pending draft and a review stays out of ?pending=true and ?review= even if its review was never cleared", async () => {
    const owner = await actor("photographer");
    const admin = await actor("admin");
    const item = await publishedItem(owner, admin);
    const v2 = await made(await addVersion(owner, item.id, item.revision));
    await made(await review(admin, item.id, { revision: v2.revision, decision: "changes_requested", reason: "Crop it." }));
    await sql.query("INSERT INTO media_erasures (media_id) VALUES ($1)", [idOf(item.id)]); // a hold with the review columns still set
    const ids = async (q: string) => ((await list(admin, `${q}&limit=100`)).body.items as Item[]).map((i) => i.id);
    expect(await ids("?pending=true")).not.toContain(item.id);
    expect(await ids("?review=changes_requested")).not.toContain(item.id);
    expect(await ids("?state=published")).toContain(item.id);
  });

  it("a withdrawn item with a changes_requested review has the review cleared by the DELETE", async () => {
    const owner = await actor("photographer");
    const admin = await actor("admin");
    const item = await made(await upload(owner));
    await made(await review(admin, item.id, { revision: item.revision, decision: "changes_requested", reason: "Crop it." }));
    await sql.query("UPDATE media_items SET state = 'withdrawn' WHERE id = $1", [idOf(item.id)]);
    expect((await itemRow(item.id)).review_decision).toBe("changes_requested");
    expect((await deleteMe(owner)).status).toBe(204);
    expect(await itemRow(item.id)).toMatchObject({ state: "withdrawn", review_decision: null });
  });

  it("an owner replaying an Idempotency-Key on a held item gets 404", async () => {
    const owner = await actor("photographer");
    const key = newKey();
    const bytes = freshPng();
    const send = () =>
      request(server).post(PATH).set(owner.auth).set("Content-Type", "image/png").set("Idempotency-Key", key).set("X-Rights-Statement", V2).set("X-Submission", enc(SUB)).send(bytes);
    expect((await send()).status).toBe(201);
    expect((await send()).status).toBe(200);
    expect((await deleteMe(owner)).status).toBe(204);
    expect((await send()).status).toBe(404);
  });

  it("an admin who owns held items gets 404 on upload too", async () => {
    const admin = await actor("admin");
    await made(await upload(admin));
    expect((await deleteMe(admin)).status).toBe(204);
    const up = await upload(admin);
    expect(up.status).toBe(404);
    expect(up.body.error.code).toBe("not_found");
  });

  it("a staff publish racing the DELETE is 200 first or 409, never a mix", async () => {
    const owner = await actor("photographer");
    const admin = await actor("admin");
    const item = await made(await upload(owner));
    const [pub, del] = await Promise.all([publish(admin, item.id, item.revision), deleteMe(owner)]);
    expect(del.status).toBe(204);
    expect([200, 409]).toContain(pub.status);
    if (pub.status === 409) expect(pub.body.error.code).toBe("account_deleted");
    const row = await itemRow(item.id);
    expect(row.state).toBe(pub.status === 200 ? "published" : "withdrawn");
    expect(row.review_decision).toBeNull();
    expect(await submissionRow(item.id)).toMatchObject({ full_name: null, instagram_handle: null });
    expect(await heldIds(owner)).toHaveLength(1);
  });
});
