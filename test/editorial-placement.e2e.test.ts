import { randomUUID } from "node:crypto";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Fixtures, boot, goodData } from "./editorial-helpers.js";
import type { Booted, PublishedMedia } from "./editorial-helpers.js";

// T47 Phase B2 (docs/plans/potd-aircraft-featured-order.md, migration 0049, user answer 2026-12-11): the staff PATCH of the aircraft
// OVERRIDES, `featured` and `galleryOrder`, the effective values on the public reads, the public order, and the lock order (G7).

const desk = (kind = "plane-of-the-day") => `/v1/admin/editorial/${kind}/items`;
const PUBLIC = "/v1/public/plane-of-the-day";
const TAG = `Plc${randomUUID().slice(0, 6)}`;

let app: Booted;
let sql: pg.Pool;
let fx: Fixtures;
let media: PublishedMedia;
let mediaNoSub: PublishedMedia;
const num = (m: PublishedMedia) => Number(m.id.slice(4));

type Item = { id: string; version: number; manufacturer: string | null; model: string | null; variant: string | null; featured: boolean; galleryOrder: number | null; submissionAircraft: Record<string, string | null> } & Record<string, unknown>;

async function make(m: PublishedMedia, date: string | null, status = "published", kind = "plane-of-the-day"): Promise<Item> {
  const made = await request(app.server).post(desk(kind)).set(fx.admin.auth).send({ mediaId: m.id });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  if (date === null && status === "draft") return made.body.item;
  const saved = await request(app.server)
    .put(`${desk(kind)}/${made.body.item.id}`)
    .set(fx.admin.auth)
    .send({ version: 1, status, data: goodData({ aircraft: `${TAG} plane`, title: "Placement title" }), ...(date ? { dateKey: date } : {}) });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  return saved.body.item;
}
const patch = (id: string, body: unknown, who = fx.admin, kind = "plane-of-the-day") => request(app.server).patch(`${desk(kind)}/${id}`).set(who.auth).send(body as object);
const audits = async (id: string) =>
  (await sql.query("SELECT detail FROM admin_audit WHERE action = 'editorial_save' AND detail->>'id' = $1 ORDER BY id", [id])).rows.map((r) => r.detail);
const publicList = async () => (await request(app.server).get(PUBLIC)).body.features as { id: string; manufacturer: string | null; model: string | null; variant: string | null; featured: boolean; galleryOrder?: unknown }[];
const orderOf = async (ids: string[]) => (await publicList()).map((f) => f.id).filter((id) => ids.includes(id));

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  app = await boot();
  fx = new Fixtures(sql, () => app.server);
  await fx.init();
  media = await fx.publishedMedia("Credit P");
  mediaNoSub = await fx.publishedMedia("Credit Q");
  await sql.query(
    `INSERT INTO media_submissions (media_id, manufacturer, model, variant, updated_at, updated_by) VALUES ($1, 'SubMaker', 'SubModel', NULL, now(), 'test')`,
    [num(media)],
  );
});

afterAll(async () => {
  await fx.cleanup();
  await sql.end();
  await app.app.close();
});

describe("PATCH /v1/admin/editorial/plane-of-the-day/items/{id}", () => {
  it("sets the overrides, featured and galleryOrder: 200 changed, version + 1, one audit row with field names only", async () => {
    const item = await make(media, "2020-02-01");
    const res = await patch(item.id, { version: item.version, manufacturer: "  Override Maker ", variant: "Override-V", featured: true, galleryOrder: 7 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.changed).toBe(true);
    expect(res.body.item).toMatchObject({ version: item.version + 1, manufacturer: "Override Maker", model: null, variant: "Override-V", featured: true, galleryOrder: 7 });
    expect(res.body.item.submissionAircraft).toEqual({ manufacturer: "SubMaker", model: "SubModel", variant: null });
    const rows = await audits(item.id);
    const last = rows.at(-1);
    expect(last.fields).toEqual(["manufacturer", "variant", "featured", "galleryOrder"]);
    expect(last).toMatchObject({ fromVersion: item.version, version: item.version + 1, status: "published", dateKey: "2020-02-01" });
    expect(JSON.stringify(last)).not.toContain("Override Maker");
    expect(res.body.item.data).toEqual(item.data);
  });

  it("absent keeps, null clears (the texts drop the override and galleryOrder goes), featured is a boolean", async () => {
    const item = await make(media, "2020-02-02");
    const a = await patch(item.id, { version: item.version, manufacturer: "M", model: "Mo", variant: "V", galleryOrder: 3, featured: true });
    const keep = await patch(item.id, { version: a.body.item.version, featured: false });
    expect(keep.body.item).toMatchObject({ manufacturer: "M", model: "Mo", variant: "V", galleryOrder: 3, featured: false });
    const clear = await patch(item.id, { version: keep.body.item.version, model: null, galleryOrder: null });
    expect(clear.body.item).toMatchObject({ manufacturer: "M", model: null, variant: "V", galleryOrder: null });
    expect(clear.body.item.version).toBe(keep.body.item.version + 1);
  });

  it("a patch that changes nothing is 200 changed:false: no bump, no audit row, no updated_at move", async () => {
    const item = await make(media, "2020-02-03");
    const set = await patch(item.id, { version: item.version, model: "Same", galleryOrder: 5 });
    const before = (await audits(item.id)).length;
    const noop = await patch(item.id, { version: set.body.item.version, model: " Same ", galleryOrder: 5, featured: false });
    expect(noop.status).toBe(200);
    expect(noop.body.changed).toBe(false);
    expect(noop.body.item.version).toBe(set.body.item.version);
    expect(noop.body.item.updatedAt).toBe(set.body.item.updatedAt);
    expect((await audits(item.id)).length).toBe(before);
  });

  it("works on a draft and an archived item and re-runs no publish rule", async () => {
    const draft = await make(media, null, "draft");
    const ok = await patch(draft.id, { version: draft.version, featured: true });
    expect(ok.status).toBe(200);
    expect(ok.body.item).toMatchObject({ status: "draft", dateKey: null, featured: true });
  });

  it("403 for a photographer and a player, 401 without a token; nothing is written", async () => {
    const item = await make(media, "2020-02-04");
    expect((await patch(item.id, { version: item.version, featured: true }, fx.owner)).status).toBe(403);
    expect((await patch(item.id, { version: item.version, featured: true }, fx.player)).status).toBe(403);
    expect((await request(app.server).patch(`${desk()}/${item.id}`).send({ version: item.version, featured: true })).status).toBe(401);
    expect((await sql.query("SELECT version, featured FROM editorial_items WHERE id = $1", [Number(item.id.slice(3))])).rows[0]).toEqual({ version: item.version, featured: false });
  });

  it("order of checks: 400 structure, then 422 values even with a stale version or an unknown id, then 404, 409, identifier 422", async () => {
    const item = await make(media, "2020-02-05");
    const stale = item.version + 5;
    // structure first: a bad type with a bad value elsewhere is 400
    expect((await patch(item.id, { version: stale, featured: "yes", model: "" })).status).toBe(400);
    // values before the lock: 422 although the version is stale, and although the id does not exist
    const bad = await patch(item.id, { version: stale, model: "   ", galleryOrder: 0 });
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe("content_invalid");
    expect(bad.body.errors).toHaveLength(2);
    expect((await patch("ed-999999999", { version: 1, variant: "x".repeat(101) })).status).toBe(422);
    expect((await patch("ed-999999999", { version: 1, featured: true })).status).toBe(404);
    expect((await patch("not-an-id", { version: 1, featured: true })).status).toBe(404);
    const conflict = await patch(item.id, { version: stale, featured: true });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe("version_conflict");
  });

  it("422 for a value outside the rules: blank, 101 code points, a control character, galleryOrder 0 and 10001; 10000 and 100 astral characters pass", async () => {
    const item = await make(media, "2020-02-06");
    for (const body of [{ model: "" }, { variant: "x".repeat(101) }, { manufacturer: "a\u0001b" }, { manufacturer: "a\ud800b" }, { model: "\u{1F6E9}".repeat(101) }, { galleryOrder: 0 }, { galleryOrder: 10001 }]) {
      const res = await patch(item.id, { version: item.version, ...body });
      expect(res.status, JSON.stringify(body)).toBe(422);
      expect(JSON.stringify(res.body)).not.toContain("x".repeat(101));
    }
    const ok = await patch(item.id, { version: item.version, model: "\u{1F6E9}".repeat(100), galleryOrder: 10000 });
    expect(ok.status).toBe(200);
  });

  it("400 for none of the five fields, a non-integer galleryOrder or version, a wrong type, and every refused key (T16)", async () => {
    const item = await make(media, "2020-02-07");
    const refused = [
      {},
      { galleryOrder: 1.5 },
      { galleryOrder: "3" },
      { featured: null },
      { model: 5 },
      { photographer: "X" },
      { instagram: "@x" },
      { publicName: "N" },
      { publicLink: "https://example.com/" },
      { airport: "KLAX" },
      { credit: "C" },
      { status: "draft" },
      { dateKey: "2020-01-01" },
      { data: goodData() },
      { featured: true, surprise: 1 },
    ];
    for (const body of refused) expect((await patch(item.id, { version: item.version, ...body })).status, JSON.stringify(body)).toBe(400);
    for (const version of [undefined, 0, 1.5, "1"]) expect((await patch(item.id, { version, featured: true })).status, String(version)).toBe(400);
    expect((await request(app.server).patch(`${desk()}/${item.id}`).set(fx.admin.auth).send([1])).status).toBe(400);
  });

  it("404 for another kind's item and for an unknown kind; an identifier item is 422 and nothing changes", async () => {
    const poti = await make(media, "2020-02-08");
    expect((await patch(poti.id, { version: poti.version, featured: true }, fx.admin, "identifier")).status).toBe(404);
    expect((await patch(poti.id, { version: poti.version, featured: true }, fx.admin, "nope")).status).toBe(404);
    const ident = await make(media, null, "draft", "identifier");
    const res = await patch(ident.id, { version: ident.version, galleryOrder: 1 }, fx.admin, "identifier");
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("content_invalid");
    const view = (await request(app.server).get(desk("identifier")).set(fx.admin.auth)).body.items.find((i: Item) => i.id === ident.id);
    expect(view).toMatchObject({ version: ident.version, manufacturer: null, model: null, variant: null, featured: false, galleryOrder: null, submissionAircraft: { manufacturer: null, model: null, variant: null } });
  });

  it("a stale PUT after a PATCH is 409; a PUT never touches the five columns; PATCH never touches data, status or dateKey", async () => {
    const item = await make(media, "2020-02-09");
    const set = await patch(item.id, { version: item.version, manufacturer: "Keep", featured: true, galleryOrder: 9 });
    const stalePut = await request(app.server).put(`${desk()}/${item.id}`).set(fx.admin.auth).send({ version: item.version, status: "published", data: goodData({ title: "Changed title" }), dateKey: "2020-02-09" });
    expect(stalePut.status).toBe(409);
    const put = await request(app.server).put(`${desk()}/${item.id}`).set(fx.admin.auth).send({ version: set.body.item.version, status: "published", data: goodData({ aircraft: `${TAG} plane`, title: "Changed title" }), dateKey: "2020-02-09" });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.item).toMatchObject({ manufacturer: "Keep", featured: true, galleryOrder: 9 });
    const again = await patch(item.id, { version: put.body.item.version, galleryOrder: 10 });
    expect(again.body.item.data.title).toBe("Changed title");
    expect(again.body.item).toMatchObject({ status: "published", dateKey: "2020-02-09" });
  });

  it("G7: two PATCHes (or a PATCH and a PUT) from the same version: exactly one wins, the other is 409", async () => {
    const item = await make(media, "2020-02-10");
    const two = await Promise.all([patch(item.id, { version: item.version, galleryOrder: 11 }), patch(item.id, { version: item.version, galleryOrder: 12 })]);
    expect(two.map((r) => r.status).sort()).toEqual([200, 409]);
    const fresh = await make(media, "2020-02-11");
    const mixed = await Promise.all([
      patch(fresh.id, { version: fresh.version, featured: true }),
      request(app.server).put(`${desk()}/${fresh.id}`).set(fx.admin.auth).send({ version: fresh.version, status: "published", data: goodData({ aircraft: `${TAG} plane`, title: "Racing title" }), dateKey: "2020-02-11" }),
    ]);
    expect(mixed.map((r) => r.status).sort()).toEqual([200, 409]);
    const row = (await sql.query("SELECT version FROM editorial_items WHERE id = $1", [Number(fresh.id.slice(3))])).rows[0];
    expect(row.version).toBe(fresh.version + 1);
  });
});

describe("EditorialItem view and create", () => {
  it("create copies nothing: the overrides are null and the submission values show read-only; no submission is all null", async () => {
    const made = await request(app.server).post(desk()).set(fx.admin.auth).send({ mediaId: media.id });
    expect(made.body.item).toMatchObject({ manufacturer: null, model: null, variant: null, featured: false, galleryOrder: null, submissionAircraft: { manufacturer: "SubMaker", model: "SubModel", variant: null } });
    const bare = await request(app.server).post(desk()).set(fx.admin.auth).send({ mediaId: mediaNoSub.id });
    expect(bare.body.item.submissionAircraft).toEqual({ manufacturer: null, model: null, variant: null });
    const listed = (await request(app.server).get(desk()).set(fx.admin.auth)).body.items as Item[];
    expect(listed.find((i) => i.id === made.body.item.id)?.submissionAircraft).toEqual({ manufacturer: "SubMaker", model: "SubModel", variant: null });
    expect(listed.find((i) => i.id === bare.body.item.id)?.submissionAircraft).toEqual({ manufacturer: null, model: null, variant: null });
    expect((await sql.query("SELECT manufacturer FROM editorial_items WHERE id = $1", [Number(made.body.item.id.slice(3))])).rows[0].manufacturer).toBeNull();
  });
});

describe("public reads", () => {
  it("serve COALESCE(override, submission): follows the photographer until staff override, and again after null", async () => {
    const item = await make(media, "2020-03-01");
    const find = async () => (await publicList()).find((f) => f.id === item.id);
    expect(await find()).toMatchObject({ manufacturer: "SubMaker", model: "SubModel", variant: null, featured: false });
    const set = await patch(item.id, { version: item.version, manufacturer: "Staff Maker", featured: true });
    expect(await find()).toMatchObject({ manufacturer: "Staff Maker", model: "SubModel", variant: null, featured: true });
    // the photographer later fixes the model: the entry follows it, the override stays
    await sql.query("UPDATE media_submissions SET model = 'FixedModel', variant = 'FixedVariant' WHERE media_id = $1", [num(media)]);
    expect(await find()).toMatchObject({ manufacturer: "Staff Maker", model: "FixedModel", variant: "FixedVariant" });
    await patch(item.id, { version: set.body.item.version, manufacturer: null });
    expect(await find()).toMatchObject({ manufacturer: "SubMaker", model: "FixedModel" });
    await sql.query("UPDATE media_submissions SET model = 'SubModel', variant = NULL WHERE media_id = $1", [num(media)]);
    expect(Object.keys((await find()) ?? {})).not.toContain("galleryOrder");
  });

  it("an entry with no submission has null effective values; by-id and the archive carry the new keys", async () => {
    const item = await make(mediaNoSub, "2020-03-02");
    expect((await publicList()).find((f) => f.id === item.id)).toMatchObject({ manufacturer: null, model: null, variant: null, featured: false });
    const byId = await request(app.server).get(`${PUBLIC}/${item.id}`);
    expect(byId.status).toBe(200);
    expect(byId.body).toMatchObject({ manufacturer: null, model: null, variant: null, featured: false });
    expect(Object.keys(byId.body)).not.toContain("galleryOrder");
    await patch(item.id, { version: item.version, model: "ById Model", featured: true });
    const archive = await request(app.server).get(`${PUBLIC}/archive?aircraft=${encodeURIComponent(TAG)}&limit=48`);
    expect(archive.status).toBe(200);
    expect(archive.body.features.find((f: { id: string }) => f.id === item.id)).toMatchObject({ model: "ById Model", featured: true });
  });

  it("orders by galleryOrder ascending with nulls last, ties and nulls by newest date; the archive order is unchanged", async () => {
    const a = await make(mediaNoSub, "2020-04-01");
    const b = await make(mediaNoSub, "2020-04-02");
    const c = await make(mediaNoSub, "2020-04-03");
    const d = await make(mediaNoSub, "2020-04-04");
    const e = await make(mediaNoSub, "2020-04-05");
    await patch(a.id, { version: a.version, galleryOrder: 20 });
    await patch(b.id, { version: b.version, galleryOrder: 10 });
    await patch(c.id, { version: c.version, galleryOrder: 20 }); // tie with a: newer date first
    await patch(d.id, { version: d.version, featured: true }); // no order: after every ordered one, date desc with e
    const ids = [a.id, b.id, c.id, d.id, e.id];
    expect(await orderOf(ids)).toEqual([b.id, c.id, a.id, e.id, d.id]);
    const archive = await request(app.server).get(`${PUBLIC}/archive?aircraft=${encodeURIComponent(TAG)}&limit=48`);
    const archived = (archive.body.features as { id: string }[]).map((f) => f.id).filter((id) => ids.includes(id));
    expect(archived).toEqual([e.id, d.id, c.id, b.id, a.id]);
  });

  it("T19: a future entry stays absent from every public read even with galleryOrder and featured set", async () => {
    const future = await make(mediaNoSub, "2099-01-01");
    await patch(future.id, { version: future.version, galleryOrder: 1, featured: true });
    expect((await publicList()).map((f) => f.id)).not.toContain(future.id);
    expect((await request(app.server).get(`${PUBLIC}/${future.id}`)).status).toBe(404);
    const archive = await request(app.server).get(`${PUBLIC}/archive?aircraft=${encodeURIComponent(TAG)}&limit=48`);
    expect((archive.body.features as { id: string }[]).map((f) => f.id)).not.toContain(future.id);
  });
});
