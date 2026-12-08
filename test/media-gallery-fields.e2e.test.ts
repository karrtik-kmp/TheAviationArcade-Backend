import { randomUUID } from "node:crypto";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { MEDIA_V2_STATEMENT } from "../src/db/enums.js";
import { demoPrincipal, seedRole } from "./roles-helpers.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { emulatorToken } from "./tokens.js";

// Plane of the Day gallery S1 (docs/plans/plane-of-the-day-gallery.md, migration 0037, API 0.41.0): airport and the public name-link
// on a media submission: upload, new version, PUT rights, admin PATCH, audit flags only, the pair rule and the 403 for a non-owner.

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
const newKey = () => `gf-${randomUUID().slice(0, 8)}-${counter++}`;
const freshPng = () => png(5000 + ++counter + Math.floor(Math.random() * 1e5) * 10);
const enc = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
const idOf = (id: string) => Number(id.slice(4));

let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let sql: pg.Pool;
const principals: string[] = [];
type Actor = { principal: string; auth: { Authorization: string } };
async function actor(role: "photographer" | "admin"): Promise<Actor> {
  const uid = `mediagal-${role}-${randomUUID()}`;
  const principal = demoPrincipal(uid);
  principals.push(principal);
  await seedRole(sql, principal, role);
  return { principal, auth: bearer(uid) };
}

const SUB = { fullName: "Gale Gallery", title: "Apron at dawn", credit: "G. Gallery", instagramHandle: "gale.gallery", instagramDisplayConsent: true };
const LINK = { name: "Gale Gallery", url: "https://example.com/gale" };
const FIELDS = { airport: "KLAX", publicName: LINK.name, publicLink: "https://example.com/gale" };

const upload = (who: Actor, submission: unknown) =>
  request(server).post(PATH).set(who.auth).set("Content-Type", "image/png").set("Idempotency-Key", newKey()).set("X-Rights-Statement", V2).set("X-Submission", enc(submission)).send(freshPng());
const addVersion = (who: Actor, id: string, revision: number, submission: unknown) =>
  request(server).post(`${PATH}/${id}/versions?revision=${revision}`).set(who.auth).set("Content-Type", "image/png").set("Idempotency-Key", newKey()).set("X-Rights-Statement", V2).set("X-Submission", enc(submission)).send(freshPng());
const patch = (who: Actor, id: string, body: unknown) => request(server).patch(`${PATH}/${id}`).set(who.auth).send(body as object);
const putRights = (who: Actor, id: string, body: unknown) => request(server).put(`${PATH}/${id}/rights`).set(who.auth).send(body as object);
const row = async (id: string) => (await sql.query("SELECT * FROM media_submissions WHERE media_id = $1", [idOf(id)])).rows[0];
const audits = async (id: string, action: string) =>
  (await sql.query("SELECT detail FROM admin_audit WHERE target = $1 AND action = $2 ORDER BY id", [id, action])).rows.map((r) => r.detail);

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
  await sql.query(`DELETE FROM media_upload_keys WHERE media_id IN ${owned}`, [principals]);
  await sql.query(`DELETE FROM media_submissions WHERE media_id IN ${owned}`, [principals]);
  await frozenDelete(sql, "media_versions", `media_id IN ${owned}`, [principals]);
  await sql.query("DELETE FROM media_items WHERE owner = ANY($1)", [principals]);
  await frozenDelete(sql, "admin_audit", "actor = ANY($1)", [principals]);
  await sql.query("DELETE FROM account_roles WHERE principal = ANY($1)", [principals]);
  await sql.end();
  await app.close();
});

describe("upload", () => {
  it("stores the airport upper-cased and the name-link, and returns them", async () => {
    const owner = await actor("photographer");
    const res = await upload(owner, { ...SUB, airport: " klax ", publicName: LINK.name, publicLink: "https://Example.com/gale" });
    expect(res.status).toBe(201);
    expect(res.body.submission).toMatchObject(FIELDS);
    expect(await row(res.body.id)).toMatchObject({ airport: "KLAX", public_name: LINK.name, public_link: "https://example.com/gale" });
  });

  it("returns null for all three when none were sent", async () => {
    const owner = await actor("photographer");
    const res = await upload(owner, SUB);
    expect(res.status).toBe(201);
    expect(res.body.submission).toMatchObject({ airport: null, publicName: null, publicLink: null });
  });

  it("400 for a name without a link, a link without a name, a bad URL and a bad airport (and nothing is stored)", async () => {
    const owner = await actor("photographer");
    for (const bad of [
      { publicName: "Gale" },
      { publicLink: "https://example.com/" },
      { publicName: "Gale", publicLink: "javascript:alert(1)" },
      { publicName: "Gale", publicLink: "https://user:pw@example.com/" },
      { airport: "KLA1" },
      { airport: "KLAXX" },
    ]) {
      const res = await upload(owner, { ...SUB, ...bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error?.code ?? res.body.code).toBe("invalid_request");
    }
    expect((await sql.query("SELECT COUNT(*)::int AS n FROM media_items WHERE owner = $1", [owner.principal])).rows[0].n).toBe(0);
  });
});

describe("fully replaced (A2)", () => {
  it("a new version without the fields clears them; one with them sets them", async () => {
    const owner = await actor("photographer");
    const made = await upload(owner, { ...SUB, ...FIELDS });
    expect(made.body.submission).toMatchObject(FIELDS);
    const cleared = await addVersion(owner, made.body.id, made.body.revision, SUB);
    expect(cleared.status).toBe(201);
    expect(cleared.body.submission).toMatchObject({ airport: null, publicName: null, publicLink: null });
    const set = await addVersion(owner, made.body.id, cleared.body.revision, { ...SUB, airport: "EGLL" });
    expect(set.body.submission).toMatchObject({ airport: "EGLL", publicName: null, publicLink: null });
  });

  it("PUT rights replaces the fields: set, then (on a fresh v1 item) omitted clears", async () => {
    const owner = await actor("photographer");
    const v1 = await request(server).post(PATH).set(owner.auth).set("Content-Type", "image/png").set("Idempotency-Key", newKey()).set("X-Rights-Statement", "v1_own").send(freshPng());
    const res = await putRights(owner, v1.body.id, { revision: v1.body.revision, statement: V2, submission: { ...SUB, ...FIELDS } });
    expect(res.status).toBe(200);
    expect(res.body.submission).toMatchObject(FIELDS);
    expect((await audits(v1.body.id, "media_rights"))[0].submission).toMatchObject({ airportChanged: true, publicLinkChanged: true });

    const owner2 = await actor("photographer");
    const first = await upload(owner2, { ...SUB, ...FIELDS });
    // a v1 item that already holds fields cannot move to v2 twice, so seed the row directly to prove the replace
    const v1b = await request(server).post(PATH).set(owner2.auth).set("Content-Type", "image/png").set("Idempotency-Key", newKey()).set("X-Rights-Statement", "v1_own").send(freshPng());
    await sql.query("INSERT INTO media_submissions (media_id, full_name, airport, public_name, public_link, updated_at, updated_by) VALUES ($1, 'X', 'KSFO', 'N', 'https://example.com/', now(), $2)", [idOf(v1b.body.id), owner2.principal]);
    const replaced = await putRights(owner2, v1b.body.id, { revision: v1b.body.revision, statement: V2, submission: SUB });
    expect(replaced.status).toBe(200);
    expect(replaced.body.submission).toMatchObject({ airport: null, publicName: null, publicLink: null });
    expect(first.status).toBe(201);
  });

  it("replaying an upload key with different gallery fields is 422 idempotency_key_reused", async () => {
    const owner = await actor("photographer");
    const key = newKey();
    const bytes = freshPng();
    const send = (submission: unknown) =>
      request(server).post(PATH).set(owner.auth).set("Content-Type", "image/png").set("Idempotency-Key", key).set("X-Rights-Statement", V2).set("X-Submission", enc(submission)).send(bytes);
    expect((await send(SUB)).status).toBe(201);
    expect((await send(SUB)).status).toBe(200);
    expect((await send({ ...SUB, airport: "KLAX" })).status).toBe(422);
  });
});

describe("admin PATCH", () => {
  it("the owner sets both, then clears them; a no-op PATCH leaves the revision alone", async () => {
    const owner = await actor("photographer");
    const made = await upload(owner, SUB);
    const set = await patch(owner, made.body.id, { revision: made.body.revision, airport: "kjfk", publicLink: LINK });
    expect(set.status).toBe(200);
    expect(set.body.submission).toMatchObject({ airport: "KJFK", publicName: LINK.name, publicLink: LINK.url });
    const noop = await patch(owner, made.body.id, { revision: set.body.revision, airport: "KJFK", publicLink: LINK });
    expect(noop.status).toBe(200);
    expect(noop.body.revision).toBe(set.body.revision);
    const cleared = await patch(owner, made.body.id, { revision: set.body.revision, airport: null, publicLink: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.submission).toMatchObject({ airport: null, publicName: null, publicLink: null });
    expect(await row(made.body.id)).toMatchObject({ airport: null, public_name: null, public_link: null });
  });

  it("carries the stored name-link when only the airport is sent, and the airport when only the link is", async () => {
    const owner = await actor("photographer");
    const made = await upload(owner, { ...SUB, ...FIELDS });
    const a = await patch(owner, made.body.id, { revision: made.body.revision, airport: "EGLL" });
    expect(a.body.submission).toMatchObject({ airport: "EGLL", publicName: LINK.name, publicLink: LINK.url, fullName: SUB.fullName, instagramHandle: SUB.instagramHandle });
    const b = await patch(owner, made.body.id, { revision: a.body.revision, publicLink: { name: "New Name", url: "https://example.org/x" } });
    expect(b.body.submission).toMatchObject({ airport: "EGLL", publicName: "New Name", publicLink: "https://example.org/x" });
    const c = await patch(owner, made.body.id, { revision: b.body.revision, fullName: null });
    expect(c.body.submission).toMatchObject({ airport: "EGLL", publicName: "New Name", publicLink: "https://example.org/x", fullName: null });
  });

  it("400 for a bad link, a bad airport, an extra key in the link and a half link", async () => {
    const owner = await actor("photographer");
    const made = await upload(owner, SUB);
    for (const bad of [
      { publicLink: { name: "N", url: "ftp://example.com/" } },
      { publicLink: { name: "N" } },
      { publicLink: { url: "https://example.com/" } },
      { publicLink: { name: "N", url: "https://example.com/", extra: 1 } },
      { airport: "K1" },
      { airport: "" },
    ]) {
      expect((await patch(owner, made.body.id, { revision: made.body.revision, ...bad })).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it("a non-owner admin cannot set the link (403) but can set the airport, and can clear the link; the audit holds flags only", async () => {
    const owner = await actor("photographer");
    const admin = await actor("admin");
    const made = await upload(owner, SUB);
    const denied = await patch(admin, made.body.id, { revision: made.body.revision, publicLink: LINK });
    expect(denied.status).toBe(403);
    expect(denied.body.error?.code ?? denied.body.code).toBe("forbidden");
    expect(await row(made.body.id)).toMatchObject({ public_name: null, public_link: null });

    const airport = await patch(admin, made.body.id, { revision: made.body.revision, airport: "KSEA" });
    expect(airport.status).toBe(200);
    const setByOwner = await patch(owner, made.body.id, { revision: airport.body.revision, publicLink: LINK });
    expect(setByOwner.status).toBe(200);
    const cleared = await patch(admin, made.body.id, { revision: setByOwner.body.revision, publicLink: null, airport: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.submission).toMatchObject({ airport: null, publicName: null, publicLink: null });

    const details = await audits(made.body.id, "media_edit");
    const last = details.at(-1);
    expect(last.submission).toMatchObject({ airportChanged: true, publicLinkChanged: true });
    const text = JSON.stringify(details);
    for (const secret of [LINK.url, LINK.name, "KSEA"]) expect(text).not.toContain(secret);
  });
});
