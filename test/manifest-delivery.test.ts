import { describe, expect, it } from "vitest";
import type { DocumentMeta } from "../src/content/documents/document-store.js";
import { buildManifest, manifestModules } from "../src/content/documents/manifest.js";

const MIL = "aircraft-identifier-military";
const docs: DocumentMeta[] = [
  { name: "field-awards", version: 1, format: "field-awards.v1", sha256: "a".repeat(64), byteSize: 100, createdAt: new Date("2026-11-02T10:00:00.000Z") },
];

describe("manifest modules[].contentVersion (plan F4)", () => {
  it("with no active release every entry is null and the bytes equal the default build (delivery off changes nothing)", () => {
    expect(JSON.stringify(buildManifest(docs, {}))).toBe(JSON.stringify(buildManifest(docs)));
    for (const m of buildManifest(docs).modules) expect(m.contentVersion).toBeNull();
  });

  it("the Military entry carries the release version string; the other seven stay null", () => {
    const m = buildManifest(docs, { [MIL]: "r2-0123456789ab" });
    expect(m.modules.find((x) => x.id === MIL)).toEqual({ id: MIL, enabled: true, contentVersion: "r2-0123456789ab", assetBundleUrl: null });
    expect(m.modules.filter((x) => x.contentVersion !== null)).toHaveLength(1);
  });

  it("the manifest version (and so the strong ETag) changes with the release and back, and is stable otherwise", () => {
    const off = buildManifest(docs).version;
    const a = buildManifest(docs, { [MIL]: "r1-aaaaaaaaaaaa" }).version;
    const b = buildManifest(docs, { [MIL]: "r2-bbbbbbbbbbbb" }).version;
    expect(new Set([off, a, b]).size).toBe(3);
    expect(buildManifest(docs, { [MIL]: "r1-aaaaaaaaaaaa" }).version).toBe(a);
    expect(buildManifest(docs, {}).version).toBe(off);
  });

  it("the recipe version stays 1: the delivery-off manifest version is the one 0.45.0 computed (pinned)", () => {
    // Computed from the 0.45.0 code over `docs`; a change here invalidates every cached manifest and ETag.
    expect(manifestModules().every((m) => m.contentVersion === null)).toBe(true);
    expect(buildManifest(docs).version).toBe("m-c17833882f75f227");
  });
});
