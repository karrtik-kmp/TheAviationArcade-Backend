import { randomUUID } from "node:crypto";
import { PgDialect } from "drizzle-orm/pg-core";
import pg from "pg";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { setTestDatabaseClockSkew } from "../src/database/clock.js";
import { aircraftSearchSql } from "../src/content/editorial/editorial-search-sql.js";
import { CDN_HOST, Fixtures, boot, goodData, keyPaths } from "./editorial-helpers.js";
import type { Booted, PublishedMedia } from "./editorial-helpers.js";

// Plane of the Day gallery (docs/plans/plane-of-the-day-gallery.md S2): the archive, by-id, search, the Instagram gate and the staff
// lock. media_submissions rows are seeded by direct SQL (A4). Every query carries the run's own TAG in `aircraft`, so rows left by
// other suites never change an answer.

const PATH = "/v1/public/plane-of-the-day";
const desk = "/v1/admin/editorial/plane-of-the-day/items";
const TAG = `Gal${randomUUID().slice(0, 6)}`;

let app: Booted;
let demoApp: Booted;
let limited: Booted;
let sql: pg.Pool;
let fx: Fixtures;
let mediaA: PublishedMedia;
let mediaB: PublishedMedia;
let mediaC: PublishedMedia;
const e = { e1: "", e2: "", e3: "", e4: "", e5: "", e6: "", x10: "", x11: "", x12: "" };

type Feature = Record<string, unknown> & { id: string; date: string; airport: string | null; photographer: string; photographerLink: { name: string; url: string } | null; instagram: string };
const get = (query: string, b: Booted = app) => request(b.server).get(`${PATH}${query}`);
const archive = (query = "", b: Booted = app) => get(`/archive${query}`, b);
const tagged = (extra = "") => `?aircraft=${encodeURIComponent(TAG)}${extra}`;
const ids = (res: { body: { features: Feature[] } }) => res.body.features.map((f) => f.id);
const num = (m: PublishedMedia) => Number(m.id.slice(4));
const clockAt = (iso: string) => setTestDatabaseClockSkew(Date.parse(iso) - Date.now());
const cursorOf = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

async function entry(date: string, aircraft: string, m: PublishedMedia, status = "published"): Promise<string> {
  const made = await request(app.server).post(desk).set(fx.admin.auth).send({ mediaId: m.id });
  expect(made.status).toBe(201);
  const saved = await request(app.server).put(`${desk}/${made.body.item.id}`).set(fx.admin.auth).send({ version: 1, status, data: goodData({ aircraft, title: "Gallery Title" }), dateKey: date });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  return made.body.item.id;
}

async function submission(m: PublishedMedia, v: { handle?: string; consent?: boolean; airport?: string; name?: string; link?: string }): Promise<void> {
  await sql.query(
    `INSERT INTO media_submissions (media_id, instagram_handle, instagram_display_consent, airport, public_name, public_link, updated_at, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'test')`,
    [num(m), v.handle ?? null, v.consent ?? false, v.airport ?? null, v.name ?? null, v.link ?? null],
  );
}

afterEach(() => setTestDatabaseClockSkew(0));

beforeAll(async () => {
  sql = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  app = await boot();
  fx = new Fixtures(sql, () => app.server);
  await fx.init();
  demoApp = await boot({ demoPrincipal: fx.owner.principal });
  limited = await boot({ rateLimitStore: "memory", rateLimitPublicPerMin: 3, rateLimitAuthPerMin: 1000 });
  mediaA = await fx.publishedMedia("Credit A");
  mediaB = await fx.publishedMedia("Credit B");
  mediaC = await fx.publishedMedia("Credit C");
  await submission(mediaA, { handle: "pilot_a", consent: true, airport: "KLAX", name: `Zed ${TAG}`, link: "https://example.com/zed" });
  await submission(mediaB, { handle: "hidden_h", consent: false });
  await submission(mediaC, { airport: "KSFO", name: `Ann ${TAG}`, link: "https://example.com/ann" });
  e.e1 = await entry("2020-01-01", `Boeing ${TAG} 747`, mediaA);
  e.e2 = await entry("2020-01-02", `${TAG} x_y%z`, mediaB);
  e.e3 = await entry("2020-01-03", `${TAG} xAyBz`, mediaC);
  e.e4 = await entry("2020-01-04", `${TAG} p\\q`, mediaA);
  e.e5 = await entry("2020-01-05", `${TAG} Cessna`, mediaA);
  e.e6 = await entry("2020-01-05", `${TAG} Piper`, mediaB);
  e.x10 = await entry("2031-03-10", `${TAG} Xten`, mediaA);
  e.x11 = await entry("2031-03-11", `${TAG} Xeleven`, mediaA);
  e.x12 = await entry("2031-03-12", `${TAG} Xtwelve`, mediaA);
});

afterAll(async () => {
  setTestDatabaseClockSkew(0);
  await fx.cleanup();
  await sql.end();
  for (const b of [app, demoApp, limited]) await b.app.close();
});

describe("GET /v1/public/plane-of-the-day/archive", () => {
  it("answers newest first by (date, id), with the exact key sets and the cache headers", async () => {
    const res = await archive(tagged());
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(["day", "features", "nextCursor"]);
    expect(res.body.nextCursor).toBeNull();
    expect(ids(res)).toEqual([e.e6, e.e5, e.e4, e.e3, e.e2, e.e1]);
    expect(res.headers["cache-control"]).toBe("public, max-age=60, stale-while-revalidate=300");
    expect(res.headers.etag).toMatch(/^"[0-9a-f]{64}"$/);
    const f = res.body.features[5] as Feature;
    expect(Object.keys(f).sort()).toEqual(["aircraft", "airport", "date", "description", "featured", "id", "image", "instagram", "manufacturer", "model", "photographer", "photographerLink", "title", "variant"]);
    expect(f).toMatchObject({ airport: "KLAX", photographer: `Zed ${TAG}`, photographerLink: { name: `Zed ${TAG}`, url: "https://example.com/zed" }, instagram: "@pilot_a" });
    expect(new URL((f.image as { url: string }).url).host).toBe(CDN_HOST);
  });

  it("is public: no token, and a garbage Authorization header is ignored", async () => {
    expect((await archive(tagged()).set("Authorization", "garbage")).status).toBe(200);
  });

  it("excludes today and later, includes yesterday (B9); Pacific/Kiritimati is a day ahead of UTC", async () => {
    clockAt("2031-03-11T12:00:00Z");
    const utc = await archive(`${tagged()}&limit=48&timeZone=UTC`);
    expect(utc.body.day).toBe("2031-03-11");
    expect(ids(utc)).toContain(e.x10);
    expect(ids(utc)).not.toContain(e.x11);
    expect(ids(utc)).not.toContain(e.x12);
    const kiri = await archive(`${tagged()}&limit=48&timeZone=${encodeURIComponent("Pacific/Kiritimati")}`);
    expect(kiri.body.day).toBe("2031-03-12");
    expect(ids(kiri).slice(0, 2)).toEqual([e.x11, e.x10]);
    expect(ids(kiri)).not.toContain(e.x12);
  });

  it("pages with a keyset cursor: 3 pages over 6 entries, no gaps or duplicates, stable under an updated_at bump", async () => {
    const p1 = await archive(tagged("&limit=2"));
    expect(ids(p1)).toEqual([e.e6, e.e5]);
    expect(typeof p1.body.nextCursor).toBe("string");
    await sql.query("UPDATE editorial_items SET updated_at = now() + interval '1 hour' WHERE id = $1", [Number(e.e3.slice(3))]);
    const p2 = await archive(tagged(`&limit=2&cursor=${p1.body.nextCursor}`));
    expect(ids(p2)).toEqual([e.e4, e.e3]);
    const p3 = await archive(tagged(`&limit=2&cursor=${p2.body.nextCursor}`));
    expect(ids(p3)).toEqual([e.e2, e.e1]);
    expect(p3.body.nextCursor).toBeNull();
  });

  it("a page that ends exactly at the last entry has no nextCursor", async () => {
    expect((await archive(tagged("&limit=6"))).body.nextCursor).toBeNull();
    expect((await archive(tagged("&limit=5"))).body.nextCursor).not.toBeNull();
  });

  const tooLong = "a".repeat(81);
  it.each([
    ["limit 0", "?limit=0"],
    ["limit 49", "?limit=49"],
    ["limit text", "?limit=abc"],
    ["limit negative", "?limit=-1"],
    ["limit fraction", "?limit=1.5"],
    ["limit repeated", "?limit=1&limit=2"],
    ["an unknown key", "?foo=1"],
    ["a repeated key", "?aircraft=boeing&aircraft=airbus"],
    ["a bracket key", "?aircraft[x]=1"],
    ["aircraft of 2", "?aircraft=ab"],
    ["aircraft of 81", `?aircraft=${tooLong}`],
    ["aircraft with fewer than 3 letters or digits", "?aircraft=a%25%25%25"],
    ["aircraft with a control character", "?aircraft=abc%01def"],
    ["photographer of 2", "?photographer=ab"],
    ["airport KLA1", "?airport=KLA1"],
    ["airport of 2", "?airport=KL"],
    ["airport of 5", "?airport=KLAXX"],
    ["a cursor that is not base64url json", "?cursor=garbage"],
    ["a cursor over 100 characters", `?cursor=${"a".repeat(101)}`],
    ["2026-02-30 in a cursor", `?cursor=${cursorOf({ d: "2026-02-30", i: 5 })}`],
    ["a cursor with an extra key", `?cursor=${cursorOf({ d: "2020-01-01", i: 5, x: 1 })}`],
    ["a cursor id of 0", `?cursor=${cursorOf({ d: "2020-01-01", i: 0 })}`],
    ["a cursor id of 16 digits", `?cursor=${cursorOf({ d: "2020-01-01", i: 1234567890123456 })}`],
    ["a cursor id as text", `?cursor=${cursorOf({ d: "2020-01-01", i: "5" })}`],
    ["a bad timeZone", "?timeZone=%2B14"],
  ])("is 400 invalid_request for %s, uncached", async (_n, query) => {
    const res = await archive(query);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("invalid_request");
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("accepts a well-formed cursor with its own date and id", async () => {
    const res = await archive(tagged(`&cursor=${cursorOf({ d: "2020-01-05", i: Number(e.e6.slice(3)) })}`));
    expect(ids(res)).toEqual([e.e5, e.e4, e.e3, e.e2, e.e1]);
  });
});

describe("search", () => {
  it("aircraft is a case-insensitive contains match, anywhere in the text", async () => {
    expect(ids(await archive(`?aircraft=${encodeURIComponent(`boeing ${TAG.toLowerCase()} 7`)}`))).toEqual([e.e1]);
    expect(ids(await archive(`?aircraft=${encodeURIComponent(TAG.toUpperCase())}`)).length).toBe(6);
  });

  it("% and _ are literal, not wildcards", async () => {
    expect(ids(await archive(`?aircraft=${encodeURIComponent(`${TAG} x_y%z`)}`))).toEqual([e.e2]);
    expect(ids(await archive(`?aircraft=${encodeURIComponent(`${TAG} x_y`)}`))).toEqual([e.e2]);
    expect(ids(await archive(`?aircraft=${encodeURIComponent(`${TAG} x%z`)}`))).toEqual([]);
    expect(ids(await archive(`?aircraft=${encodeURIComponent(`${TAG} x_yBz`)}`))).toEqual([]);
  });

  it("a backslash is literal", async () => {
    expect(ids(await archive(`?aircraft=${encodeURIComponent(`${TAG} p\\q`)}`))).toEqual([e.e4]);
    expect(ids(await archive(`?aircraft=${encodeURIComponent(`${TAG} p\\`)}`))).toEqual([e.e4]);
    expect(ids(await archive(`?aircraft=${encodeURIComponent(`${TAG} \\p`)}`))).toEqual([]);
  });

  it("airport is an exact code, case-insensitive on input", async () => {
    expect(ids(await archive(tagged("&airport=klax")))).toEqual([e.e5, e.e4, e.e1]);
    expect(ids(await archive(tagged("&airport=KSFO")))).toEqual([e.e3]);
    expect(ids(await archive(tagged("&airport=KLA")))).toEqual([]);
  });

  it("photographer is a case-insensitive contains match on the public name", async () => {
    expect(ids(await archive(`?photographer=${encodeURIComponent(`zED ${TAG.toLowerCase()}`)}`))).toEqual([e.e5, e.e4, e.e1]);
  });

  it("parameters AND together; an empty result is [] with nextCursor null", async () => {
    expect(ids(await archive(`${tagged("&airport=KSFO")}&photographer=${encodeURIComponent(`zed ${TAG}`)}`))).toEqual([]);
    expect(ids(await archive(`${tagged("&airport=KLAX")}&photographer=${encodeURIComponent(`zed ${TAG}`)}`))).toEqual([e.e5, e.e4, e.e1]);
    const none = await archive(`?aircraft=${TAG}nomatch`);
    expect(none.status).toBe(200);
    expect(none.body.features).toEqual([]);
    expect(none.body.nextCursor).toBeNull();
  });
});

describe("privacy and filters", () => {
  it("serves the handle only while consent holds, and never the staff-typed values", async () => {
    await sql.query(`UPDATE editorial_items SET data = data || '{"photographer":"STAFF-TYPED-NAME","instagram":"@staff_typed"}'::jsonb WHERE id = $1`, [Number(e.e1.slice(3))]);
    const res = await archive(tagged());
    const byId = (id: string) => res.body.features.find((f: Feature) => f.id === id) as Feature;
    expect(byId(e.e1).instagram).toBe("@pilot_a");
    expect(byId(e.e2)).toMatchObject({ instagram: "", photographer: "", airport: null, photographerLink: null }); // handle stored, consent false
    expect(byId(e.e3)).toMatchObject({ instagram: "", photographer: `Ann ${TAG}`, airport: "KSFO" });
    const text = JSON.stringify(res.body);
    for (const secret of ["STAFF-TYPED-NAME", "@staff_typed", "hidden_h", "STAFF-TYPED-CREDIT", fx.owner.principal]) expect(text, secret).not.toContain(secret);
    // Revoked consent withdraws the handle at once.
    await sql.query("UPDATE media_submissions SET instagram_display_consent = false WHERE media_id = $1", [num(mediaA)]);
    try {
      const revoked = await archive(tagged());
      expect(revoked.body.features.every((f: Feature) => f.instagram === "")).toBe(true);
      expect(JSON.stringify(revoked.body)).not.toContain("pilot_a");
    } finally {
      await sql.query("UPDATE media_submissions SET instagram_display_consent = true WHERE media_id = $1", [num(mediaA)]);
    }
  });

  it("the key paths hold no private field", async () => {
    for (const path of keyPaths((await archive(tagged())).body)) {
      const key = path.split(".").pop() as string;
      for (const forbidden of ["owner", "fullName", "instagramHandle", "instagramDisplayConsent", "correctAnswer", "distractors", "factualSource", "difficulty", "status", "data"]) expect(key, path).not.toBe(forbidden);
    }
  });

  it("hides a withdrawn photo, a photo with no credit, a demo-owned photo, a draft, an archived entry, another kind and a future entry", async () => {
    const withdrawnMedia = await fx.publishedMedia("To Withdraw");
    const withdrawn = await entry("2020-02-01", `${TAG} W`, withdrawnMedia);
    const noCreditMedia = await fx.publishedMedia("Temporary");
    const noCredit = await entry("2020-02-02", `${TAG} N`, noCreditMedia);
    await fx.republishWithCredit(noCreditMedia, null);
    await fx.withdraw(withdrawnMedia.id, withdrawnMedia.revision);
    const draft = await entry("2020-02-03", `${TAG} D`, mediaA, "draft");
    const archived = await entry("2020-02-04", `${TAG} A`, mediaA, "archived");
    const future = await entry("2099-01-01", `${TAG} F`, mediaA);
    await sql.query(
      `INSERT INTO editorial_items (kind, media_id, status, date_key, data, created_at, updated_at, created_by, updated_by)
       VALUES ('identifier', $1, 'published', NULL, $2::jsonb, now(), now(), $3, $3)`,
      [num(mediaA), JSON.stringify(goodData({ aircraft: `${TAG} I` })), fx.admin.principal],
    );
    const res = await archive(tagged("&limit=48"));
    for (const hidden of [withdrawn, noCredit, draft, archived, future]) expect(ids(res), hidden).not.toContain(hidden);
    expect(res.body.features).toHaveLength(6);
    for (const hidden of [withdrawn, noCredit, draft, archived, future]) expect((await get(`/${hidden}`)).status, hidden).toBe(404);
    const asDemo = await archive(tagged(), demoApp);
    expect(asDemo.status).toBe(200);
    expect(asDemo.body.features).toEqual([]);
    expect((await get(`/${e.e1}`, demoApp)).status).toBe(404);
  });
});

describe("GET /v1/public/plane-of-the-day/{id}", () => {
  it("returns one PublicFeature with the cache headers", async () => {
    const res = await get(`/${e.e1}`);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=60, stale-while-revalidate=300");
    expect(res.body).toMatchObject({ id: e.e1, date: "2020-01-01", airport: "KLAX", photographer: `Zed ${TAG}`, instagram: "@pilot_a" });
    expect(Object.keys(res.body).sort()).toEqual(["aircraft", "airport", "date", "description", "featured", "id", "image", "instagram", "manufacturer", "model", "photographer", "photographerLink", "title", "variant"]);
  });

  it("a submission with no airport still shows its public name, link and consented handle (0.58.0 nested-select fix)", async () => {
    const mediaD = await fx.publishedMedia("Credit D");
    await submission(mediaD, { handle: "no_airport", consent: true, name: `Nia ${TAG}`, link: "https://example.com/nia" });
    const aircraft = `NoAirport${randomUUID().slice(0, 6)}`;
    const id = await entry("2020-02-01", aircraft, mediaD);
    const expected = { airport: null, photographer: `Nia ${TAG}`, photographerLink: { name: `Nia ${TAG}`, url: "https://example.com/nia" }, instagram: "@no_airport" };
    expect((await get(`/${id}`)).body).toMatchObject({ id, ...expected });
    const found = await archive(`?aircraft=${aircraft}`);
    expect(found.body.features).toHaveLength(1);
    expect(found.body.features[0]).toMatchObject({ id, ...expected });
  });

  it("includes today's entry, and a future entry is 404", async () => {
    clockAt("2031-03-11T12:00:00Z");
    expect((await get(`/${e.x11}`)).status).toBe(200);
    expect((await get(`/${e.x10}`)).status).toBe(200);
    const future = await get(`/${e.x12}`);
    expect(future.status).toBe(404);
    expect(future.body.error.code).toBe("not_found");
    expect(future.headers["cache-control"]).toBe("no-store");
    expect((await get(`/${e.x12}?timeZone=${encodeURIComponent("Pacific/Kiritimati")}`)).status).toBe(200);
  });

  it("an unknown id is 404; a malformed id or query is 400; archive is not read as an id", async () => {
    expect((await get("/ed-999999999999999")).status).toBe(404);
    for (const bad of ["ed-0", "ed-01", "ed-1234567890123456", "ed-", "ed-1x", "12", "EDX-1"]) {
      const res = await get(`/${bad}`);
      expect(res.status, bad).toBe(400);
      expect(res.body.error.code).toBe("invalid_request");
    }
    expect((await get(`/${e.e1}?x=1`)).status).toBe(400);
    expect((await get(`/${e.e1}?timeZone=%2B14`)).status).toBe(400);
    expect((await get("/archive")).body.features).toBeDefined();
  });
});

describe("cache", () => {
  it("answers 304 to a matching If-None-Match, on both routes", async () => {
    for (const path of [`/archive${tagged()}`, `/${e.e1}`]) {
      const first = await get(path);
      const again = await get(path).set("If-None-Match", first.headers.etag as string);
      expect(again.status, path).toBe(304);
      expect(again.headers.etag).toBe(first.headers.etag);
      expect(again.headers["cache-control"]).toBe("public, max-age=60, stale-while-revalidate=300");
      expect((await get(path).set("If-None-Match", '"other"')).status).toBe(200);
    }
  });

  it("keeps one ETag within an hour and changes it across the hour boundary", async () => {
    const etag = async (iso: string) => {
      clockAt(iso);
      return (await archive(tagged())).headers.etag;
    };
    const a = await etag("2031-03-11T10:05:00Z");
    expect(await etag("2031-03-11T10:55:00Z")).toBe(a);
    expect(await etag("2031-03-11T11:05:00Z")).not.toBe(a);
  });

  it("the existing read keeps no-store", async () => {
    const res = await get("");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
  });
});

describe("rate limit", () => {
  it("429 with Retry-After on the archive and by-id", async () => {
    for (let i = 0; i < 3; i += 1) expect((await archive("", limited)).status).toBe(200);
    for (const res of [await archive("", limited), await get(`/${e.e1}`, limited)]) {
      expect(res.status).toBe(429);
      expect(Number(res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    }
  });
});

describe("staff lock (D6)", () => {
  const put = (id: string, body: Record<string, unknown>) => request(app.server).put(`${desk}/${id}`).set(fx.admin.auth).send(body);

  it("a new entry stores blanks even when the body names a photographer", async () => {
    const made = await request(app.server).post(desk).set(fx.admin.auth).send({ mediaId: mediaA.id, data: goodData({ photographer: "Typed", instagram: "@typed" }) });
    expect(made.status).toBe(201);
    expect(made.body.item.data).toMatchObject({ photographer: "", instagram: "" });
  });

  it("refuses a new or changed value, allows no-op and clear, and credit still edits", async () => {
    const made = await request(app.server).post(desk).set(fx.admin.auth).send({ mediaId: mediaA.id });
    const id = made.body.item.id as string;
    const saved = await put(id, { version: 1, status: "draft", data: goodData(), dateKey: null });
    expect(saved.status).toBe(200);
    for (const over of [{ photographer: "New Name" }, { instagram: "@new_h" }]) {
      const res = await put(id, { version: 2, status: "draft", data: goodData(over), dateKey: null });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("content_invalid");
      expect(JSON.stringify(res.body)).toContain("set by the photographer");
    }
    await sql.query(`UPDATE editorial_items SET data = data || '{"photographer":"Legacy","instagram":"@legacy_h"}'::jsonb WHERE id = $1`, [Number(id.slice(3))]);
    const changed = await put(id, { version: 2, status: "draft", data: goodData({ photographer: "Other" }), dateKey: null });
    expect(changed.status).toBe(422);
    const same = await put(id, { version: 2, status: "draft", data: goodData({ photographer: "Legacy", instagram: "@legacy_h" }), dateKey: null });
    expect(same.status).toBe(200);
    expect(same.body.changed).toBe(false);
    expect(same.body.item.version).toBe(2);
    const credit = await put(id, { version: 2, status: "draft", data: goodData({ photographer: "Legacy", instagram: "@legacy_h", credit: "New staff credit" }), dateKey: null });
    expect(credit.status).toBe(200);
    expect(credit.body.item.data.credit).toBe("New staff credit");
    const cleared = await put(id, { version: 3, status: "draft", data: goodData({ credit: "New staff credit" }), dateKey: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.changed).toBe(true);
    expect(cleared.body.item.data).toMatchObject({ photographer: "", instagram: "" });
  });
});

describe("index use (smoke, A8)", () => {
  const dialect = new PgDialect();
  // `dropped` indexes are dropped inside the rolled-back transaction: on a table this small the planner prefers the cheaper
  // btree on `kind` over the GIN index, so the other index must be out of the way for the plan to show the GIN one.
  async function explain(statement: string, settings: string[], dropped: string[] = []): Promise<string> {
    const client = await sql.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout = '5s'");
      for (const s of settings) await client.query(`SET LOCAL ${s}`);
      for (const index of dropped) await client.query(`DROP INDEX ${index}`);
      const res = await client.query(`EXPLAIN ${statement}`);
      return res.rows.map((r: Record<string, string>) => r["QUERY PLAN"]).join("\n");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }

  it("the aircraft search uses editorial_items_aircraft_trgm", async () => {
    const expr = dialect.sqlToQuery(aircraftSearchSql).sql;
    const plan = await explain(`SELECT id FROM editorial_items WHERE kind = 'plane-of-the-day' AND ${expr} ILIKE '%boeing%'`, ["enable_seqscan = off", "enable_indexscan = off"], ["editorial_items_kind_updated", "editorial_items_kind_date"]);
    expect(plan).toContain("editorial_items_aircraft_trgm");
  });

  it("the photographer search uses media_submissions_public_name_trgm", async () => {
    const plan = await explain("SELECT media_id FROM media_submissions WHERE public_name ILIKE '%zed%'", ["enable_seqscan = off", "enable_indexscan = off"]);
    expect(plan).toContain("media_submissions_public_name_trgm");
  });

  it("the keyset page of a no-search query uses editorial_items_kind_date, over about 300 rows", async () => {
    await sql.query(
      `INSERT INTO editorial_items (kind, media_id, status, date_key, data, created_at, updated_at, created_by, updated_by)
       SELECT 'plane-of-the-day', $1, 'published', DATE '2016-01-01' + g, $2::jsonb, now(), now(), $3, $3 FROM generate_series(1, 300) AS g`,
      [num(mediaA), JSON.stringify(goodData({ aircraft: "Bulk Gallery" })), fx.admin.principal],
    );
    // Fresh statistics, so the plan does not depend on what autovacuum last saw in the shared test database.
    await sql.query("ANALYZE editorial_items");
    try {
      const plan = await explain(
        `SELECT id FROM editorial_items WHERE kind = 'plane-of-the-day' AND status IN ('scheduled', 'published') AND date_key < DATE '2026-12-08'
         AND (date_key, id) < (DATE '2016-06-01', 999999) ORDER BY date_key DESC, id DESC LIMIT 25`,
        // Bitmap scans off too: with the T47 columns (wider rows) the planner's bitmap + sort plan became cheaper than the ordered index on this tiny table.
        ["enable_seqscan = off", "enable_bitmapscan = off"],
      );
      expect(plan).toContain("editorial_items_kind_date");
    } finally {
      await sql.query("DELETE FROM editorial_items WHERE data->>'aircraft' = 'Bulk Gallery' AND created_by = $1", [fx.admin.principal]);
    }
  });
});
