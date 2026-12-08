import { createHash, randomUUID } from "node:crypto";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import pg from "pg";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/app.setup.js";
import { canonicalBytes } from "../src/content/documents/canonical.js";
import { communityContentSha256 } from "../src/content/documents/community.js";
import { resetDocumentMemo } from "../src/content/documents/document-store.js";
import { APP_CONFIG, loadConfig } from "../src/config/config.module.js";
import { frozenDelete } from "./frozen-cleanup.js";
import { demoPrincipal, seedAdmins, seedRole } from "./roles-helpers.js";
import { emulatorToken } from "./tokens.js";

// docs/plans/aviation-community.md: the Aviation Community site document, mirroring test/faq.e2e.test.ts. Staff edit by operations on the
// existing draft routes, publish writes an immutable version, GET /v1/public/aviation-community serves it to guests.

const BASE = "/v1/admin/content/documents";
const AC = `${BASE}/aviation-community`;
const PUBLIC = "/v1/public/aviation-community";
const PREFIX = "firebase:demo-airplane-games:";
const STAFF_PRINCIPAL = `${PREFIX}ac-staff`;
const staff: Record<string, string> = { Authorization: `Bearer ${emulatorToken("ac-staff")}`, "X-Client": "web" };
const photographerUid = `ac-photo-${randomUUID()}`;
const photographer = { Authorization: `Bearer ${emulatorToken(photographerUid)}` };
const playerUid = `ac-player-${randomUUID()}`;
const player = { Authorization: `Bearer ${emulatorToken(playerUid)}` };
const demoUid = `ac-demo-${randomUUID()}`;
const demo = { Authorization: `Bearer ${emulatorToken(demoUid)}`, "X-Client": "web" };

let sql: pg.Pool;
let app: NestExpressApplication;
let server: ReturnType<NestExpressApplication["getHttpServer"]>;
let limited: NestExpressApplication;
let demoApp: NestExpressApplication;

async function corrupt(statement: string) {
  const client = await sql.connect();
  try {
    await client.query("BEGIN");
    await client.query("ALTER TABLE content_documents DISABLE TRIGGER content_documents_immutable");
    await client.query(statement);
    await client.query("ALTER TABLE content_documents ENABLE TRIGGER content_documents_immutable");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function reset() {
  await sql.query("DELETE FROM content_drafts WHERE name = 'aviation-community'");
  await frozenDelete(sql, "admin_audit", "action IN ('content_publish', 'content_import') AND target = 'aviation-community'");
  await corrupt("DELETE FROM content_documents WHERE name = 'aviation-community'");
  resetDocumentMemo();
}

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await seedAdmins(sql, "ac-staff");
  await seedRole(sql, demoPrincipal(photographerUid), "photographer");
  await seedRole(sql, demoPrincipal(demoUid), "admin"); // a stray row; the demo account is still 403
  await reset();
  const build = async (overrides: Record<string, unknown> = {}) => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue({ ...loadConfig(process.env), ...overrides })
      .compile();
    const built = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
    configureApp(built);
    await built.listen(0, "127.0.0.1");
    return built;
  };
  app = await build();
  server = app.getHttpServer();
  limited = await build({ rateLimitStore: "memory", rateLimitPublicPerMin: 3, rateLimitAuthPerMin: 1000 });
  demoApp = await build({ demoPrincipal: demoPrincipal(demoUid) });
});

afterEach(reset);

afterAll(async () => {
  await reset();
  await sql.query("DELETE FROM account_roles WHERE principal = ANY($1)", [[STAFF_PRINCIPAL, demoPrincipal(photographerUid), demoPrincipal(demoUid)]]);
  await frozenDelete(sql, "admin_audit", "actor = ANY($1)", [[STAFF_PRINCIPAL]]);
  await Promise.all([app.close(), limited.close(), demoApp.close()]);
  await sql.end();
});

const draft = (h = staff) => request(server).get(`${AC}/draft`).set(h);
const patch = (body: unknown, h = staff) => request(server).patch(`${AC}/draft`).set(h).send(body as object);
const discard = (draftVersion: number, h = staff) => request(server).post(`${AC}/draft/discard`).set(h).send({ draftVersion });
const publish = (body: unknown, h = staff) => request(server).post(`${AC}/publish`).set(h).send(body as object);
const guest = (query = "", headers: Record<string, string> = {}) => request(server).get(`${PUBLIC}${query}`).set(headers);
const rows = async <T = Record<string, any>>(query: string, params: unknown[] = []) => (await sql.query(query, params)).rows as T[];
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

const ent = (id: string, extra: Record<string, unknown> = {}) => ({
  op: "upsertEntry",
  id,
  category: "plane-spotting",
  name: `Name ${id}`,
  description: `Description ${id}.`,
  links: [{ label: "Home", url: "https://example.com/" }],
  featured: false,
  ...extra,
});

async function edit(draftVersion: number, ...operations: unknown[]) {
  const res = await patch({ draftVersion, operations });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { draftVersion: number; changed: boolean; changeCount: number; changes: any[]; edits: any; publishedVersion: number | null };
}

/** Three entries (b is featured), published. */
async function publishFirst() {
  const v = await edit(0, ent("a"), ent("b", { featured: true, category: "simulators" }), ent("c", { featured: true }));
  const res = await publish({ draftVersion: v.draftVersion });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

describe("staff draft", () => {
  it("reads as an empty aviation-community.v1 before anything exists", async () => {
    const res = await draft();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: "aviation-community", publishedVersion: null, draftVersion: 0, changed: false, changeCount: 0, changes: [], edits: {} });
    expect(res.body.body).toEqual({ format: "aviation-community.v1", version: 1, entries: [] });
  });

  it("the first PATCH returns the view with the working body in edits.community", async () => {
    const v = await edit(0, ent("a"));
    expect(v).toMatchObject({ draftVersion: 1, changed: true, publishedVersion: null });
    expect(v.edits.community.entries).toHaveLength(1);
    expect(v.edits.history).toHaveLength(1);
    expect(v.changes.map((c) => c.kind)).toEqual(["entry-added"]);
  });

  it("is admin only: 401 without a token, 403 for a player and a photographer", async () => {
    expect((await request(server).get(`${AC}/draft`)).status).toBe(401);
    for (const h of [player, photographer]) {
      expect((await draft(h)).status).toBe(403);
      expect((await patch({ draftVersion: 0, operations: [ent("a")] }, h)).status).toBe(403);
      expect((await discard(0, h)).status).toBe(403);
      expect((await publish({ draftVersion: 0 }, h)).status).toBe(403);
      expect((await request(server).get(`${AC}/export`).set(h)).status).toBe(403);
    }
    expect(await rows("SELECT 1 FROM content_drafts WHERE name = 'aviation-community'")).toHaveLength(0);
  });

  it("the shared demo account is 403 on every staff route", async () => {
    const s = demoApp.getHttpServer();
    expect((await request(s).get(`${AC}/draft`).set(demo)).status).toBe(403);
    expect((await request(s).patch(`${AC}/draft`).set(demo).send({ draftVersion: 0, operations: [ent("a")] })).status).toBe(403);
    expect((await request(s).post(`${AC}/draft/discard`).set(demo).send({ draftVersion: 0 })).status).toBe(403);
    expect((await request(s).post(`${AC}/publish`).set(demo).send({ draftVersion: 0 })).status).toBe(403);
    expect((await request(s).get(`${AC}/export`).set(demo)).status).toBe(403);
    expect((await request(s).post(`${AC}/import`).set(demo).send({ draftVersion: 0, file: {} })).status).toBe(403);
    expect(await rows("SELECT 1 FROM content_drafts WHERE name = 'aviation-community'")).toHaveLength(0);
  });

  it("an unknown document name is still 404", async () => {
    expect((await request(server).get(`${BASE}/nope/draft`).set(staff)).status).toBe(404);
  });
});

describe("PATCH by operations", () => {
  it("400 invalid_request for each bad shape and nothing is written", async () => {
    const { featured: _f, ...noFeatured } = ent("a");
    const bad: unknown[] = [
      ent("a", { category: "forums" }),
      ent("a", { links: [{ label: "x", url: "http://example.com/" }] }),
      ent("a", { links: Array(6).fill({ label: "x", url: "https://example.com/" }) }),
      ent("a", { extra: 1 }),
      noFeatured,
      ent("A b"),
      ent("a", { name: "two\nlines" }),
      ent("a", { name: "tab\there" }),
      ent("a", { description: "nul\u0000" }),
      ent("a", { description: "lone\ud800" }),
      ent("a", { description: "bidi‮" }),
      ent("a", { description: "x".repeat(1001) }),
      { op: "moveEntry", id: "a", position: 200 },
    ];
    for (const operation of bad) {
      const res = await patch({ draftVersion: 0, operations: [operation] });
      expect(res.status, JSON.stringify(operation).slice(0, 100)).toBe(400);
      expect(res.body.error.code).toBe("invalid_request");
    }
    expect((await patch({ draftVersion: 0, operations: [] })).status).toBe(400);
    expect((await patch({ operations: [ent("a")] })).status).toBe(400);
    expect(await rows("SELECT 1 FROM content_drafts WHERE name = 'aviation-community'")).toHaveLength(0);
  });

  it("normalises CRLF, accepts 1000 astral characters, keeps a newline in description", async () => {
    const v = await edit(0, ent("a", { description: "one\r\ntwo", name: "  Padded  " }), ent("b", { description: "\u{1F6E9}".repeat(1000) }));
    expect(v.edits.community.entries[0]).toMatchObject({ description: "one\ntwo", name: "Padded" });
    expect([...v.edits.community.entries[1].description]).toHaveLength(1000);
  });

  it("422 content_invalid names the operation index, and nothing is written (all or nothing)", async () => {
    const res = await patch({ draftVersion: 0, operations: [ent("a"), { op: "removeEntry", id: "missing" }] });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("content_invalid");
    expect(res.body.error.message).toContain("Operation 1");
    expect(await rows("SELECT 1 FROM content_drafts WHERE name = 'aviation-community'")).toHaveLength(0);
    const v = await edit(0, ent("a"), ent("b"));
    const move = await patch({ draftVersion: v.draftVersion, operations: [{ op: "moveEntry", id: "a", position: 2 }] });
    expect(move.status).toBe(422);
  });

  it("accepts 200 entries and refuses the 201st", async () => {
    let version = 0;
    for (let batch = 0; batch < 8; batch++) {
      version = (await edit(version, ...Array.from({ length: 25 }, (_, i) => ent(`e${batch * 25 + i}`)))).draftVersion;
    }
    const res = await patch({ draftVersion: version, operations: [ent("one-too-many")] });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toContain("at most 200");
    expect((await draft()).body.body.entries).toHaveLength(200);
  });

  it("a category change by upsert replaces the entry in place; move reorders; remove removes", async () => {
    let v = await edit(0, ent("a"), ent("b"), ent("c"));
    v = await edit(v.draftVersion, ent("b", { category: "mobile-games", featured: true }), { op: "moveEntry", id: "c", position: 0 }, { op: "removeEntry", id: "a" });
    expect(v.edits.community.entries.map((e: { id: string; category: string }) => `${e.id}:${e.category}`)).toEqual(["c:plane-spotting", "b:mobile-games"]);
  });

  it("a stale draftVersion is 409; of two racing PATCHes one wins", async () => {
    await edit(0, ent("a"));
    expect((await patch({ draftVersion: 0, operations: [ent("z")] })).status).toBe(409);
    const results = await Promise.all([patch({ draftVersion: 1, operations: [ent("x")] }), patch({ draftVersion: 1, operations: [ent("y")] }, { ...staff })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await draft()).body.body.entries).toHaveLength(2);
  });

  it("records history, and a hand-corrupted stored draft is 422 with discard as the way out", async () => {
    await edit(0, ent("a"));
    const v = await edit(1, ent("b"));
    expect(v.edits.history.map((h: { action: string; principal: string }) => `${h.action}:${h.principal}`)).toEqual([`edit:${STAFF_PRINCIPAL}`, `edit:${STAFF_PRINCIPAL}`]);
    await sql.query(`UPDATE content_drafts SET edits = $1::jsonb WHERE name = 'aviation-community'`, [
      JSON.stringify({ community: { format: "aviation-community.v1", entries: [JSON.parse(JSON.stringify(ent("a", { id: "A B" }))), ent("b")] } }),
    ]);
    expect((await draft()).status).toBe(422);
    // Duplicate ids pass the zod shape but not the stored-body check.
    const dupe = (({ op: _o, ...rest }) => rest)(ent("dup"));
    await sql.query(`UPDATE content_drafts SET edits = $1::jsonb WHERE name = 'aviation-community'`, [JSON.stringify({ community: { format: "aviation-community.v1", entries: [dupe, dupe] } })]);
    expect((await draft()).status).toBe(422);
    expect((await patch({ draftVersion: 2, operations: [ent("a")] })).status).toBe(422);
    expect((await discard(2)).status).toBe(200);
    expect((await draft()).status).toBe(200);
  });
});

describe("discard and publish", () => {
  it("discard resets to the empty base and keeps who edited", async () => {
    const v = await edit(0, ent("a"));
    const res = await discard(v.draftVersion);
    expect(res.status).toBe(200);
    expect(res.body.edits.community).toBeUndefined();
    expect(res.body.edits.history.map((h: { action: string }) => h.action)).toEqual(["edit", "discard"]);
    expect((await draft()).body.body.entries).toEqual([]);
  });

  it("publishing zero entries is 409 nothing_to_publish", async () => {
    expect((await publish({ draftVersion: 0 })).status).toBe(409);
    const v = await edit(0, ent("a"));
    const v2 = await edit(v.draftVersion, { op: "removeEntry", id: "a" });
    const res = await publish({ draftVersion: v2.draftVersion });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("nothing_to_publish");
    expect(await rows("SELECT 1 FROM content_documents WHERE name = 'aviation-community'")).toHaveLength(0);
  });

  it("version 1 is immutable with its digest and one audit row carrying the changes; unchanged is 409; v2; stale is 409", async () => {
    const first = await publishFirst();
    expect(first).toMatchObject({ name: "aviation-community", version: 1, previousVersion: null, changeCount: 3 });
    const row = (await rows("SELECT * FROM content_documents WHERE name = 'aviation-community' AND version = 1"))[0]!;
    expect(row.format).toBe("aviation-community.v1");
    expect(row.sha256).toBe(sha(canonicalBytes(row.body)));
    expect(first.sha256).toBe(row.sha256);
    await expect(sql.query(`UPDATE content_documents SET note = 'x' WHERE name = 'aviation-community'`)).rejects.toThrow();
    const audit = await rows("SELECT * FROM admin_audit WHERE action = 'content_publish' AND target = 'aviation-community'");
    expect(audit).toHaveLength(1);
    expect(audit[0]!.detail.changes.map((c: { kind: string }) => c.kind)).toEqual(["entry-added", "entry-added", "entry-added"]);

    const current = (await draft()).body.draftVersion;
    expect((await publish({ draftVersion: current })).status).toBe(409); // unchanged
    const v = await edit(current, ent("a", { name: "Renamed" }));
    expect(v.changes).toMatchObject([{ kind: "entry-edited", key: "a", field: "name", from: "Name a", to: "Renamed" }]);
    expect((await publish({ draftVersion: v.draftVersion - 1 })).status).toBe(409); // stale
    const second = await publish({ draftVersion: v.draftVersion });
    expect(second.status).toBe(201);
    expect(second.body).toMatchObject({ version: 2, previousVersion: 1 });
  });
});

describe("isolation from the game documents", () => {
  it("a publish leaves the manifest, catalogVersion and the Logbook ETag unchanged; the staff list is unchanged; the player route is 404", async () => {
    const auth = { Authorization: `Bearer ${emulatorToken(`ac-lb-${randomUUID()}`)}` };
    expect((await request(server).put("/v1/me").set(auth)).status).toBe(201);
    const manifestBefore = await request(server).get("/v1/content/manifest").set(auth);
    const logbookBefore = await request(server).get("/v1/me/logbook").set(auth);
    expect(manifestBefore.body.documents.map((d: { name: string }) => d.name)).not.toContain("aviation-community");
    await publishFirst();
    const manifestAfter = await request(server).get("/v1/content/manifest").set(auth);
    const logbookAfter = await request(server).get("/v1/me/logbook").set(auth);
    expect(manifestAfter.text).toBe(manifestBefore.text);
    expect(logbookAfter.headers["etag"]).toBe(logbookBefore.headers["etag"]);
    expect(logbookAfter.body.logbook.fieldAwards.catalogVersion).toBe(logbookBefore.body.logbook.fieldAwards.catalogVersion);
    expect((await request(server).get("/v1/content/documents/aviation-community/1").set(auth)).status).toBe(404);
    const list = await request(server).get(BASE).set(staff);
    expect(list.body.documents.map((d: { name: string }) => d.name)).toEqual(["field-awards", "clipper-cards", "aircraft-tags"]);
  });
});

describe("GET /v1/public/aviation-community", () => {
  it("is 404 not_found with no-store before the first publish", async () => {
    const res = await guest();
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("not_found");
    expect(res.headers["cache-control"]).toMatch(/no-store/);
  });

  it("serves shape, quoted sha256 ETag and no-cache; 304 on a match; a new ETag after a publish", async () => {
    await publishFirst();
    const res = await guest();
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(["entries", "format", "publishedAt", "version"]);
    expect(res.body.entries.map((e: { id: string }) => e.id)).toEqual(["a", "b", "c"]);
    const row = (await rows("SELECT sha256, body FROM content_documents WHERE name = 'aviation-community'"))[0]!;
    expect(res.headers["etag"]).toBe(`"${row.sha256}"`);
    expect(res.headers["cache-control"]).toBe("no-cache");
    const etag = res.headers["etag"] as string;
    const same = await guest("", { "If-None-Match": etag });
    expect(same.status).toBe(304);
    expect(same.text).toBe("");
    expect(same.headers["etag"]).toBe(etag);
    expect(same.headers["cache-control"]).toBe("no-cache");
    expect((await guest("", { "If-None-Match": `W/${etag}` })).status).toBe(304);
    const current = (await draft()).body.draftVersion;
    const v = await edit(current, ent("d"));
    await publish({ draftVersion: v.draftVersion });
    const next = await guest("", { "If-None-Match": etag });
    expect(next.status).toBe(200);
    expect(next.headers["etag"]).not.toBe(etag);
  });

  it("?featured=true keeps list order, has its own ETag, and a tag of one never answers for the other", async () => {
    await publishFirst();
    const full = await guest();
    const filtered = await guest("?featured=true");
    expect(filtered.status).toBe(200);
    expect(filtered.body.entries.map((e: { id: string }) => e.id)).toEqual(["b", "c"]);
    expect(filtered.headers["etag"]).toBe(`${(full.headers["etag"] as string).slice(0, -1)}-featured"`);
    expect((await guest("?featured=true", { "If-None-Match": filtered.headers["etag"] as string })).status).toBe(304);
    expect((await guest("?featured=true", { "If-None-Match": full.headers["etag"] as string })).status).toBe(200);
    expect((await guest("", { "If-None-Match": filtered.headers["etag"] as string })).status).toBe(200);
  });

  it("an empty filtered result is 200 with []", async () => {
    const v = await edit(0, ent("a"));
    await publish({ draftVersion: v.draftVersion });
    const res = await guest("?featured=true");
    expect(res.status).toBe(200);
    expect(res.body.entries).toEqual([]);
  });

  it("each bad query is 400 invalid_request", async () => {
    await publishFirst();
    for (const query of ["?featured=false", "?featured=", "?featured=TRUE", "?featured=true&featured=true", "?featured[x]=true", "?other=1", "?featured=true&x=1"]) {
      const res = await guest(query);
      expect(res.status, query).toBe(400);
      expect(res.body.error.code).toBe("invalid_request");
      expect(res.headers["cache-control"], query).toMatch(/no-store/);
    }
  });

  it("serves the published version, not the draft; ignores Authorization; needs no client version", async () => {
    await publishFirst();
    await edit((await draft()).body.draftVersion, ent("draft-only"));
    const plain = await guest();
    expect(plain.body.entries.map((e: { id: string }) => e.id)).toEqual(["a", "b", "c"]);
    for (const header of [`Bearer ${emulatorToken("anyone")}`, "Bearer garbage", "Basic x"]) {
      const res = await guest("", { Authorization: header });
      expect(res.status, header).toBe(200);
      expect(res.text).toBe(plain.text);
    }
  });

  it("falls back to the previous version when the newest row is invalid", async () => {
    await publishFirst();
    const v = await edit((await draft()).body.draftVersion, ent("d"));
    expect((await publish({ draftVersion: v.draftVersion })).status).toBe(201);
    await corrupt("UPDATE content_documents SET sha256 = repeat('0', 64) WHERE name = 'aviation-community' AND version = 2");
    resetDocumentMemo();
    expect((await guest()).body.version).toBe(1);
  });

  it("is rate limited on the public tier", async () => {
    await publishFirst();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await request(limited.getHttpServer()).get(PUBLIC)).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
  });
});

describe("export and import between hosts", () => {
  const exportFile = (h = staff) => request(server).get(`${AC}/export`).set(h);
  const importFile = (draftVersion: number, file: unknown, h = staff) => request(server).post(`${AC}/import`).set(h).send({ draftVersion, file } as object);
  const stored = (id: string, extra: Record<string, unknown> = {}) => {
    const { op: _op, ...rest } = ent(id, extra);
    return rest;
  };
  const fileOf = (entries: unknown[], patchFile: Record<string, unknown> = {}) => ({
    kind: "aviation-community-export",
    format: "aviation-community.v1",
    sourceHost: "dev.example.com",
    sourceVersion: 4,
    publishedAt: "2026-12-08T10:00:00.000Z",
    sha256: communityContentSha256(entries as never),
    entries,
    ...patchFile,
  });
  const one = [stored("a")];

  it("export is 404 before publish; then the envelope, digest and headers", async () => {
    expect((await exportFile()).status).toBe(404);
    await publishFirst();
    const res = await exportFile();
    expect(res.status).toBe(200);
    expect(res.headers["content-disposition"]).toBe('attachment; filename="aviation-community-v1.json"');
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toMatchObject({ kind: "aviation-community-export", format: "aviation-community.v1", sourceVersion: 1 });
    expect(res.body.sha256).toBe(communityContentSha256(res.body.entries));
  });

  it("round trip: import replaces the draft (not the version in force), adds history and one audit row", async () => {
    await publishFirst();
    const exported = (await exportFile()).body;
    const v = await edit((await draft()).body.draftVersion, ent("zzz"));
    const res = await importFile(v.draftVersion, exported);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.edits.history.at(-1)).toMatchObject({ action: "import", fileSha256: exported.sha256 });
    expect((await draft()).body.body.entries.map((e: { id: string }) => e.id)).toEqual(["a", "b", "c"]);
    expect((await guest()).body.version).toBe(1);
    const audit = await rows("SELECT * FROM admin_audit WHERE action = 'content_import' AND target = 'aviation-community'");
    expect(audit).toHaveLength(1);
    expect(audit[0]!.detail).toMatchObject({ document: "aviation-community", sha256: exported.sha256, sourceVersion: 1 });
  });

  it("422 for each bad file and nothing is written; 400 for a bad frame; 409 for a stale draft", async () => {
    const dup = [stored("a"), stored("a")];
    const badFiles = [
      fileOf(one, { kind: "faq-export" }),
      fileOf(one, { format: "aviation-community.v2" }),
      fileOf(one, { sha256: "0".repeat(64) }),
      fileOf(one, { extra: 1 }),
      fileOf(dup),
      fileOf([stored("a", { category: "nope" })]),
      fileOf([stored("a", { links: [{ label: "x", url: "http://example.com/" }] })]),
      {},
    ];
    for (const file of badFiles) {
      const res = await importFile(0, file);
      expect(res.status, JSON.stringify(file).slice(0, 80)).toBe(422);
      expect(res.body.error.code).toBe("content_invalid");
    }
    for (const body of [{ file: fileOf(one) }, { draftVersion: 0 }, { draftVersion: 0, file: fileOf(one), extra: 1 }, { draftVersion: 0, file: "x" }]) {
      expect((await request(server).post(`${AC}/import`).set(staff).send(body)).status).toBe(400);
    }
    await edit(0, ent("a"));
    expect((await importFile(0, fileOf(one))).status).toBe(409);
    expect(await rows("SELECT 1 FROM admin_audit WHERE action = 'content_import' AND target = 'aviation-community'")).toHaveLength(0);
  });

  it("the largest valid export (200 entries at the maximum size, JSON.stringify) imports on the 3 MB reader while PATCH is 413", async () => {
    const entries = Array.from({ length: 200 }, (_, i) =>
      stored(`e${i}`, {
        name: "\u{1F6E9}".repeat(120),
        description: "\u{1F6E9}".repeat(1000),
        links: Array.from({ length: 5 }, (_unused, k) => ({ label: "\u{1F6E9}".repeat(60), url: `https://example.com/${"a".repeat(470)}${k}` })),
      }),
    );
    const body = JSON.stringify({ draftVersion: 0, file: fileOf(entries) });
    expect(Buffer.byteLength(body)).toBeGreaterThan(1_000_000);
    expect(Buffer.byteLength(body)).toBeLessThan(3 * 1024 * 1024);
    const res = await request(server).post(`${AC}/import`).set(staff).set("Content-Type", "application/json").send(body);
    expect(res.status, JSON.stringify(res.body).slice(0, 200)).toBe(200);
    const patched = await patch({ draftVersion: 1, operations: [ent("x", { description: "x".repeat(1_000_000) })] });
    expect(patched.status).toBe(413);
    const publishBig = await publish({ draftVersion: 1, note: "x".repeat(20_000) });
    expect(publishBig.status).toBe(413);
    expect((await importFile(1, { pad: "x".repeat(3_200_000) })).status).toBe(413);
  });

  it("the big body is not read for a non-admin, and path variants let no non-admin through", async () => {
    const huge = { draftVersion: 0, file: { pad: "x".repeat(2_000_000) } };
    expect((await request(server).post(`${AC}/import`).set(player).send(huge)).status).toBe(403);
    expect((await request(server).post(`${AC}/import`).send(huge)).status).toBe(413);
    for (const path of [`${AC}/import/`, `${BASE}/AVIATION-COMMUNITY/import`, `${AC}/IMPORT`, `${BASE}/aviation-community//import`, `${AC}/import/x`]) {
      for (const h of [player, photographer, undefined]) {
        const call = request(server).post(path);
        const res = await (h ? call.set(h) : call).send(huge);
        expect([403, 404, 413], `${path} ${h ? "signed in" : "anonymous"} -> ${res.status}`).toContain(res.status);
      }
    }
    expect(await rows("SELECT 1 FROM content_drafts WHERE name = 'aviation-community'")).toHaveLength(0);
  });
});
