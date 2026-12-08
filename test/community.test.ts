import { describe, expect, it } from "vitest";
import {
  COMMUNITY_CATEGORIES,
  CommunityOperationError,
  EMPTY_COMMUNITY_WORKING,
  applyCommunityOperations,
  buildCommunityExport,
  communityContentSha256,
  communityEditRequest,
  communityOperationSchema,
  describeCommunityChanges,
  parseCommunity,
  parseCommunityExport,
  parseCommunityWorking,
} from "../src/content/documents/community.js";
import type { CommunityOperation, CommunityWorking } from "../src/content/documents/community.js";
import { DOCUMENT_FORMAT, isDocumentName, isStoredDocumentName, validateDocument } from "../src/content/documents/documents.js";
import { CONTENT_DOCUMENT_NAMES, SITE_DOCUMENT_NAMES } from "../src/db/enums.js";

// docs/plans/aviation-community.md C1-C4, C8: the aviation-community.v1 body, the operations and the export file. Pure; the routes are test/community.e2e.test.ts.

const entry = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  category: "simulators",
  name: `Name ${id}`,
  description: `Description ${id}`,
  links: [{ label: "Site", url: "https://example.com/" }],
  featured: false,
  ...extra,
});
const upsert = (id: string, extra: Record<string, unknown> = {}) => ({ op: "upsertEntry", ...entry(id, extra) });
const op = (value: unknown): CommunityOperation => communityOperationSchema.parse(value);
const work = (...ids: string[]): CommunityWorking => ({ format: "aviation-community.v1", entries: ids.map((id) => entry(id) as never) });
const run = (w: CommunityWorking, ...ops: unknown[]) => applyCommunityOperations(w, ops.map(op));
const ids = (w: CommunityWorking) => w.entries.map((e) => e.id);
const refusedAt = (fn: () => unknown): number => {
  try {
    fn();
  } catch (error) {
    if (error instanceof CommunityOperationError) return error.index;
    throw error;
  }
  throw new Error("expected a CommunityOperationError");
};

describe("document names (C1)", () => {
  it("aviation-community is a site document, not a game document", () => {
    expect([...SITE_DOCUMENT_NAMES]).toEqual(["faq", "aviation-community"]);
    expect(CONTENT_DOCUMENT_NAMES as readonly string[]).not.toContain("aviation-community");
    expect(isDocumentName("aviation-community")).toBe(false);
    expect(isStoredDocumentName("aviation-community")).toBe(true);
    expect(DOCUMENT_FORMAT["aviation-community"]).toBe("aviation-community.v1");
  });

  it("has the client's seven categories", () => {
    expect([...COMMUNITY_CATEGORIES]).toEqual(["plane-spotting", "simulators", "mobile-games", "travel-forums", "aviation-events", "travel-sites", "airplane-information"]);
  });
});

describe("the request rules (C2)", () => {
  const bad = (extra: Record<string, unknown>) => communityOperationSchema.safeParse(upsert("a", extra)).success;
  it("accepts a valid entry and normalises text and the url", () => {
    const parsed = op(upsert("a", { name: "  Hi\r\n", description: "A\r\nB", links: [{ label: " L ", url: "https://EXAMPLE.com" }] })) as ReturnType<typeof upsert> & { name: string; description: string; links: { url: string; label: string }[] };
    expect(parsed.name).toBe("Hi");
    expect(parsed.description).toBe("A\nB");
    expect(parsed.links).toEqual([{ label: "L", url: "https://example.com/" }]);
  });
  it("refuses an unknown category, http, 6 links, an extra key, a missing featured, a bad id, a newline in the name", () => {
    expect(bad({ category: "forums" })).toBe(false);
    expect(bad({ links: [{ label: "x", url: "http://example.com/" }] })).toBe(false);
    expect(bad({ links: Array(6).fill({ label: "x", url: "https://example.com/" }) })).toBe(false);
    expect(bad({ links: Array(5).fill({ label: "x", url: "https://example.com/" }) })).toBe(true);
    expect(bad({ extra: 1 })).toBe(false);
    expect(bad({ links: [{ label: "x", url: "https://example.com/", extra: 1 }] })).toBe(false);
    expect(bad({ id: "A b" })).toBe(false);
    expect(bad({ name: "a\nb" })).toBe(false);
    expect(bad({ links: [{ label: "x", url: `https://example.com/${"a".repeat(500)}` }] })).toBe(false);
    expect(bad({ links: [{ label: "x", url: "javascript:alert(1)" }] })).toBe(false);
    const { featured: _f, ...noFeatured } = upsert("a");
    expect(communityOperationSchema.safeParse(noFeatured).success).toBe(false);
  });
  it("bounds the operations and the move position", () => {
    expect(communityEditRequest.safeParse({ draftVersion: 0, operations: [] }).success).toBe(false);
    expect(communityEditRequest.safeParse({ draftVersion: 0, operations: Array(25).fill({ op: "removeEntry", id: "a" }) }).success).toBe(true);
    expect(communityEditRequest.safeParse({ draftVersion: 0, operations: Array(26).fill({ op: "removeEntry", id: "a" }) }).success).toBe(false);
    expect(communityOperationSchema.safeParse({ op: "moveEntry", id: "a", position: 199 }).success).toBe(true);
    expect(communityOperationSchema.safeParse({ op: "moveEntry", id: "a", position: 200 }).success).toBe(false);
  });
});

describe("operations (C4)", () => {
  it("upsert appends a new id and replaces an existing one whole, including its category", () => {
    const w = run(work("a", "b"), upsert("c"), upsert("a", { category: "mobile-games", featured: true, links: [] }));
    expect(ids(w)).toEqual(["a", "b", "c"]);
    expect(w.entries[0]).toMatchObject({ category: "mobile-games", featured: true, links: [] });
  });
  it("remove and move; move is a 0-based index into the whole list", () => {
    expect(ids(run(work("a", "b", "c"), { op: "removeEntry", id: "b" }))).toEqual(["a", "c"]);
    expect(ids(run(work("a", "b", "c"), { op: "moveEntry", id: "a", position: 2 }))).toEqual(["b", "c", "a"]);
    expect(ids(run(work("a", "b", "c"), { op: "moveEntry", id: "c", position: 0 }))).toEqual(["c", "a", "b"]);
  });
  it("refuses with the operation index and changes nothing (all or nothing)", () => {
    const base = work("a", "b");
    expect(refusedAt(() => run(base, upsert("c"), { op: "removeEntry", id: "zzz" }))).toBe(1);
    expect(refusedAt(() => run(base, { op: "moveEntry", id: "a", position: 2 }))).toBe(0);
    expect(refusedAt(() => run(base, { op: "moveEntry", id: "zzz", position: 0 }))).toBe(0);
    expect(ids(base)).toEqual(["a", "b"]);
  });
  it("accepts 200 entries and refuses the 201st", () => {
    const full = work(...Array.from({ length: 199 }, (_, i) => `e${i}`));
    expect(run(full, upsert("last")).entries).toHaveLength(200);
    expect(refusedAt(() => run(run(full, upsert("last")), upsert("one-more")))).toBe(0);
  });
});

describe("stored bodies and changes", () => {
  it("parseCommunity checks the version, unique ids and stored normal form", () => {
    const body = { ...work("a", "b"), version: 3 };
    expect(parseCommunity(body, 3).entries).toHaveLength(2);
    expect(() => parseCommunity(body, 4)).toThrow(/differs/);
    expect(() => parseCommunity({ ...work("a", "a"), version: 1 })).toThrow(/twice/);
    expect(() => parseCommunity({ ...body, entries: [entry("a", { links: [{ label: "x", url: "http://example.com/" }] })] })).toThrow();
    expect(() => parseCommunity({ ...body, entries: [entry("a", { links: [{ label: "x", url: "https://EXAMPLE.com" }] })] })).toThrow(); // not in normal form
    expect(() => parseCommunity({ ...body, entries: [entry("a", { name: " padded " })] })).toThrow();
    expect(() => parseCommunityWorking({ ...work("a", "a") })).toThrow(/twice/);
    expect(() => validateDocument("aviation-community", { ...work("a"), version: 1 }, 1)).not.toThrow();
    expect(() => validateDocument("aviation-community", { ...work("a"), version: 2 }, 1)).toThrow();
  });
  it("describes adds, edits per field, moves and removals", () => {
    const before = work("a", "b", "c");
    const after = run(before, { op: "removeEntry", id: "a" }, upsert("d"), upsert("c", { name: "New", featured: true }), { op: "moveEntry", id: "c", position: 0 });
    expect(describeCommunityChanges(before, after).map((c) => `${c.kind}:${c.key}:${c.field ?? ""}`)).toEqual([
      "entry-moved:c:position",
      "entry-edited:c:name",
      "entry-edited:c:featured",
      "entry-moved:b:position", // both b and c swap places among the entries present in both versions
      "entry-added:d:",
      "entry-removed:a:",
    ]);
    expect(describeCommunityChanges(EMPTY_COMMUNITY_WORKING, EMPTY_COMMUNITY_WORKING)).toEqual([]);
  });
});

describe("export and import (C8)", () => {
  const entries = work("a", "b").entries;
  const file = (patch: Record<string, unknown> = {}) => ({ ...buildCommunityExport({ sourceHost: "dev.example.com", sourceVersion: 2, publishedAt: "2026-12-08T10:00:00.000Z", entries }), ...patch });
  it("round-trips and the digest ignores the version", () => {
    expect(parseCommunityExport(file()).entries).toEqual(entries);
    expect(file().sha256).toBe(communityContentSha256(entries));
  });
  it("refuses a wrong kind, format, digest, duplicate ids, unknown key and bad entry", () => {
    expect(() => parseCommunityExport(file({ kind: "faq-export" }))).toThrow(/not an Aviation Community export/);
    expect(() => parseCommunityExport(file({ format: "aviation-community.v2" }))).toThrow(/format/);
    expect(() => parseCommunityExport(file({ sha256: "0".repeat(64) }))).toThrow(/sha256/);
    expect(() => parseCommunityExport(file({ extra: 1 }))).toThrow();
    const dup = [...entries, entries[0]!];
    expect(() => parseCommunityExport({ ...file(), entries: dup, sha256: communityContentSha256(dup) })).toThrow(/twice/);
    const badEntries = [{ ...entries[0]!, category: "nope" }];
    expect(() => parseCommunityExport({ ...file(), entries: badEntries, sha256: communityContentSha256(badEntries as never) })).toThrow();
    expect(() => parseCommunityExport(null)).toThrow();
  });
});
