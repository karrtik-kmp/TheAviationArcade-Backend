import { describe, expect, it } from "vitest";
import { releaseContentVersion, type ReleaseHeader, type ReleaseItemRow } from "../src/trips/release-deck.js";

const header: ReleaseHeader = {
  module: "aircraft-identifier-military",
  version: 3,
  basis: "FIXTURE basis",
  itemCount: 2,
  dealRule: "capped-distinct-answer",
  flightKind: "choice",
  createdAt: new Date("2026-12-01T10:00:00.000Z"),
  createdBy: "firebase:demo-airplane-games:fixture",
  note: null,
};
const rows: ReleaseItemRow[] = [1, 2].map((n) => ({
  itemId: `FIXTURE-${n}`,
  itemVersion: 1,
  position: n,
  rank: "trainee",
  cardKey: `mil:a${n}`,
  mediaId: 10 + n,
  mediaVersion: 1,
  photoSha256: String(n).repeat(64),
  credit: null,
  deal: { answer: `A${n}`, wrong: ["x", "y", "z"] },
}));

describe("releaseContentVersion", () => {
  it("matches the wire format and is stable, whatever the row order", () => {
    const v = releaseContentVersion(header, rows);
    expect(v).toMatch(/^r[1-9][0-9]{0,8}-[0-9a-f]{12}$/);
    expect(releaseContentVersion(header, rows)).toBe(v);
    expect(releaseContentVersion(header, [...rows].reverse())).toBe(v);
  });

  it("is pinned: changing the recipe breaks every release's version", () => {
    expect(releaseContentVersion(header, rows)).toBe("r3-b0a5b8685d89");
  });

  it("changes when any header or row field changes", () => {
    const base = releaseContentVersion(header, rows);
    const headerChanges: Partial<ReleaseHeader>[] = [
      { module: "other" }, { version: 4 }, { basis: "x" }, { itemCount: 3 }, { dealRule: "nearest-ranks" }, { flightKind: "x" },
      { createdAt: new Date("2026-12-01T10:00:00.001Z") }, { createdBy: "x" }, { note: "n" },
    ];
    for (const change of headerChanges) expect(releaseContentVersion({ ...header, ...change }, rows), JSON.stringify(change)).not.toBe(base);
    const rowChanges: Partial<ReleaseItemRow>[] = [
      { itemId: "x" }, { itemVersion: 2 }, { position: 9 }, { rank: "captain" }, { cardKey: "mil:z" }, { mediaId: 99 },
      { mediaVersion: 2 }, { photoSha256: "f".repeat(64) }, { credit: "c" }, { deal: { answer: "Z", wrong: ["x", "y", "z"] } },
    ];
    for (const change of rowChanges) {
      expect(releaseContentVersion(header, [{ ...(rows[0] as ReleaseItemRow), ...change }, rows[1] as ReleaseItemRow]), JSON.stringify(change)).not.toBe(base);
    }
    expect(releaseContentVersion(header, [rows[0] as ReleaseItemRow])).not.toBe(base);
  });
});
