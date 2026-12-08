import { describe, expect, it } from "vitest";
import type { MediaVersionRow } from "../src/content/media/media-view.js";
import { verifyCdnToken } from "../src/platform/cdn-signer.js";
import { dealReleaseDeck } from "../src/trips/release-deck.js";
import type { ReleaseItemRow } from "../src/trips/release-deck.js";
import { deckToFlights } from "../src/trips/trip-deck.js";

const CDN = { host: "fixture.b-cdn.net", tokenKey: "fixture-signing-key-0123456789" };
const NOW = new Date("2026-12-08T12:00:00.000Z");
const at = new Date("2026-11-20T08:00:00.000Z");

const rows: ReleaseItemRow[] = Array.from({ length: 12 }, (_, i) => ({
  itemId: `FIXTURE-${i + 1}`,
  itemVersion: 1,
  position: i + 1,
  rank: "trainee",
  cardKey: i % 4 === 0 ? null : `mil:a${i}`,
  mediaId: 50 + i,
  mediaVersion: 2,
  photoSha256: (i + 1).toString(16).padStart(64, "0"),
  credit: i % 2 ? "Credit" : null,
  deal: { answer: `Answer ${i}`, wrong: [`A${i}`, `B${i}`, `C${i}`] },
}));
const versions = rows.map(
  (r) =>
    ({
      mediaId: r.mediaId, version: r.mediaVersion, sha256: r.photoSha256, contentType: "image/jpeg", byteSize: 10, width: 800, height: 600,
      creditName: r.credit, creditRequired: false, licenceName: null, licenceWaiver: null, licenceUrl: null, sourceUrl: null, attributionText: null,
      rightsStatement: null, rightsStatedBy: null, rightsStatedAt: null, description: null, title: null, publishedAt: at, createdBy: "t",
      createdAt: at, updatedAt: at, updatedBy: "t",
    }) as MediaVersionRow,
);
const deck = dealReleaseDeck(rows, "trainee", "trip-wire", "capped-distinct-answer");

describe("deckToFlights (the one mapper of the open and the replay)", () => {
  it("the open (the dealt deck) and the replay (the deck after a jsonb round trip) map to deeply equal Flights, key order included", () => {
    const opened = deckToFlights(deck, versions, CDN, NOW);
    const replayed = deckToFlights(JSON.parse(JSON.stringify(deck)), versions, CDN, NOW);
    expect(replayed).toEqual(opened);
    expect(JSON.stringify(replayed)).toBe(JSON.stringify(opened));
    expect(Object.keys(opened[0]!)).toEqual(["flightNumber", "kind", "itemId", "cardKey", "photo", "credit", "options", "correctIndex", "repeat"]);
    expect(opened.map((f) => f.flightNumber)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("with a CDN every photo link is signed with the given now and valid for 24 h; the frozen media version is used", () => {
    for (const f of deckToFlights(deck, versions, CDN, NOW)) {
      expect(f.photo.url).not.toBeNull();
      expect(verifyCdnToken(f.photo.url as string, CDN.tokenKey, NOW)).toBe(true);
      expect(f.photo.expiresAt).toBe(new Date(NOW.getTime() + 24 * 3600_000).toISOString());
      expect(f.photo.version).toBe(2);
    }
  });

  it("a later now mints another link for the same photo (a replay gets fresh links)", () => {
    const a = deckToFlights(deck, versions, CDN, NOW)[0]!.photo.url;
    const b = deckToFlights(deck, versions, CDN, new Date(NOW.getTime() + 3600_000))[0]!.photo.url;
    expect(a).not.toBe(b);
  });

  it("without a CDN the link is null with a reason, never a 500", () => {
    for (const f of deckToFlights(deck, versions, undefined, NOW)) expect(f.photo).toMatchObject({ url: null, expiresAt: null, reason: "cdn_not_configured" });
  });

  it("a deck element without its media version throws (released versions are FK-pinned)", () => {
    expect(() => deckToFlights(deck, versions.slice(1), CDN, NOW)).toThrow();
  });
});
