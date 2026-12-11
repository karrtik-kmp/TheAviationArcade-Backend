import type { MediaVersionRow } from "../content/media/media-view.js";
import type { Rank } from "../rules/ranks.js";
import { dealReleaseDeck, releaseContentVersion } from "./release-deck.js";
import type { ReleaseHeader, ReleaseItemRow } from "./release-deck.js";
import { drawGridBoards } from "../rules/grid-draw.js";
import { deckToMatchingBoards, matchingSeed } from "./matching-deck.js";
import { deckToFlights } from "./trip-deck.js";
import { dealAirportFlights } from "./airport-deck.js";
import type { AirportPoolRow } from "./airport-deck.js";

/**
 * The frozen source of `contracts/trip-open.choice.v1.json` (docs/plans/server-dealt-trips.md, M1d): what `POST /v1/trips` carries for a
 * Military Trip dealt from a release (`trip.mode`, `trip.release`, root `flights`). It lives under `src/` so `nest build` compiles it for
 * `scripts/write-contracts.mjs` (the same arrangement as `dealer-fixture.ts`). Nothing is hand-written: the Flights come from
 * `dealReleaseDeck` and the same mapper the route uses (`deckToFlights`), over a SYNTHETIC `FIXTURE-` pool (never client content), with a
 * fixed CDN host, signing key and `now`, so the signed links are reproducible.
 */
export const TRIP_OPEN_FORMAT = "trip-open.choice.v1";
const NOW = new Date("2026-12-08T12:00:00.000Z");
const CDN = { host: "fixture.b-cdn.net", tokenKey: "fixture-signing-key-0123456789" };

const HEADER: ReleaseHeader = {
  module: "aircraft-identifier-military",
  version: 1,
  basis: "FIXTURE",
  itemCount: 24,
  dealRule: "capped-distinct-answer",
  flightKind: "choice",
  createdAt: new Date("2026-12-01T09:00:00.000Z"),
  createdBy: "fixture",
  note: null,
};

const RANK_OF = (n: number): Rank => (n <= 8 ? "trainee" : n <= 16 ? "first-officer" : "captain");
const sha = (n: number) => n.toString(16).padStart(64, "0");

function rows(): ReleaseItemRow[] {
  return Array.from({ length: 24 }, (_, i) => {
    const n = i + 1;
    return {
      itemId: `FIXTURE-${String(n).padStart(2, "0")}`,
      itemVersion: 1,
      position: n,
      rank: RANK_OF(n),
      cardKey: n % 6 === 0 ? null : `mil:fixtureanswer${n}`,
      mediaId: 1000 + n,
      mediaVersion: 1,
      photoSha256: sha(n),
      credit: n % 3 === 0 ? null : `Fixture Photographer ${n}`,
      deal: { answer: `Fixture Answer ${n}`, wrong: [`Fixture ${n} Wrong A`, `Fixture ${n} Wrong B`, `Fixture ${n} Wrong C`] },
    };
  });
}

function mediaVersion(r: ReleaseItemRow): MediaVersionRow {
  const at = new Date("2026-11-20T08:00:00.000Z");
  return {
    mediaId: r.mediaId,
    version: r.mediaVersion,
    sha256: r.photoSha256,
    contentType: "image/jpeg",
    byteSize: 1000,
    width: 1600,
    height: 1067,
    creditName: r.credit,
    creditRequired: r.credit !== null,
    licenceName: "CC BY 4.0",
    licenceWaiver: null,
    licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
    sourceUrl: null,
    attributionText: null,
    rightsStatement: null,
    rightsStatedBy: null,
    rightsStatedAt: null,
    description: null,
    title: null,
    publishedAt: at,
    createdBy: "fixture",
    createdAt: at,
    updatedAt: at,
    updatedBy: "fixture",
  } as MediaVersionRow;
}

const CASES: readonly { rank: Rank; tripId: string }[] = [
  { rank: "trainee", tripId: "00000000-0000-4000-8000-0000000000a1" },
  { rank: "captain", tripId: "00000000-0000-4000-8000-0000000000c1" },
];

export function renderTripOpenChoiceJson(): string {
  const pool = rows();
  const contentVersion = releaseContentVersion(HEADER, pool);
  const versions = pool.map(mediaVersion);
  const fixture = {
    format: TRIP_OPEN_FORMAT,
    note: "Synthetic FIXTURE- pool, fixed CDN host, signing key and now. `trip.mode`, `trip.release` and `flights` are what POST /v1/trips returns for a dealt Military Trip.",
    now: NOW.toISOString(),
    cdnHost: CDN.host,
    release: { version: HEADER.version, contentVersion },
    cases: CASES.map(({ rank, tripId }) => ({
      rank,
      tripId,
      trip: { mode: "dealt", release: { version: HEADER.version, contentVersion } },
      flights: deckToFlights(dealReleaseDeck(pool, rank, tripId, "capped-distinct-answer"), versions, CDN, NOW),
    })),
  };
  return `${JSON.stringify(fixture, null, 2)}\n`;
}

/**
 * The frozen source of `contracts/trip-open.matching.v1.json` (docs/plans/server-dealt-matching.md, G8): the root `matchingBoards` of a
 * dealt ATC Match Trip, built through the service's own mapper (`deckToMatchingBoards`) from the real draw (`drawGridBoards`) and seed
 * recipe (`matchingSeed`) over a SYNTHETIC `FIXTURE-` pool with a fixed Trip id. Call Sign Match has the same shape.
 */
export const TRIP_OPEN_MATCHING_FORMAT = "trip-open.matching.v1";
const MATCHING_TRIP_ID = "00000000-0000-4000-8000-0000000000b1";

export function renderTripOpenMatchingJson(): string {
  const pool = Array.from({ length: 14 }, (_, i) => ({ id: `FIXTURE-${String(i + 1).padStart(2, "0")}`, rank: "trainee" as Rank }));
  const deck = drawGridBoards(pool, "trainee", MATCHING_TRIP_ID).map((entry, i) => ({
    itemId: entry.id,
    itemVersion: 1,
    board: {
      id: entry.id,
      seed: matchingSeed(MATCHING_TRIP_ID, i + 1),
      pairs: Array.from({ length: 5 }, (_, p) => ({ id: `FX${i + 1}${p + 1}`, left: `Fixture Left ${i + 1}-${p + 1}`, right: `Fixture Right ${i + 1}-${p + 1}` })),
    },
  }));
  const fixture = {
    format: TRIP_OPEN_MATCHING_FORMAT,
    note: "Synthetic FIXTURE- pool and fixed Trip id. `trip.mode`, `trip.release` and `matchingBoards` are what POST /v1/trips returns for a dealt matching Trip (ATC Match or Call Sign Match). No timer, no photos, 5 pairs.",
    cases: [
      {
        rank: "trainee",
        tripId: MATCHING_TRIP_ID,
        trip: { mode: "dealt", release: null },
        matchingBoards: deckToMatchingBoards(deck),
      },
    ],
  };
  return `${JSON.stringify(fixture, null, 2)}\n`;
}

/**
 * The frozen source of `contracts/trip-open.airport.v1.json` (docs/plans/server-dealt-airport-spotter.md, G12): the root `flights` of a dealt
 * Airport Spotter Trip (`trip.release` null, bare IATA code labels, `cardKey` null), built through the real mapper (`deckToFlights`) from the real
 * deal (`dealAirportFlights`, `capped-per-airport`) over a SYNTHETIC `FIXTURE-` pool in `compareIds` order, with a fixed CDN host, key, Trip id and `now`.
 */
export const TRIP_OPEN_AIRPORT_FORMAT = "trip-open.airport.v1";
const AIRPORT_TRIP_ID = "00000000-0000-4000-8000-0000000000d1";
const CODES = ["LAX", "DFW", "ORD", "ATL", "SEA"] as const;

export function renderTripOpenAirportJson(): string {
  const pool: AirportPoolRow[] = Array.from({ length: 12 }, (_, i) => {
    const n = i + 1;
    const answer = CODES[i % CODES.length] as string;
    return {
      item: {
        id: `FIXTURE-${n}`,
        rank: n <= 8 ? "trainee" : "first-officer",
        photoKey: sha(n),
        answer,
        wrong: CODES.filter((c) => c !== answer).slice(0, 3) as [string, string, string],
      },
      itemVersion: 1,
      mediaId: 2000 + n,
      mediaVersion: 1,
      credit: n % 4 === 0 ? null : `Fixture Photographer ${n}`,
    };
  });
  const versions = pool.map((r) => mediaVersion({ mediaId: r.mediaId, mediaVersion: r.mediaVersion, photoSha256: r.item.photoKey, credit: r.credit } as ReleaseItemRow));
  const fixture = {
    format: TRIP_OPEN_AIRPORT_FORMAT,
    note: "Synthetic FIXTURE- pool, fixed CDN host, signing key, Trip id and now. `trip.mode`, `trip.release` and `flights` are what POST /v1/trips returns for a dealt Airport Spotter Trip. Labels are bare IATA codes; names stay on the client.",
    now: NOW.toISOString(),
    cdnHost: CDN.host,
    cases: [
      {
        rank: "trainee",
        tripId: AIRPORT_TRIP_ID,
        trip: { mode: "dealt", release: null },
        flights: deckToFlights(dealAirportFlights(pool, "trainee", AIRPORT_TRIP_ID), versions, CDN, NOW),
      },
    ],
  };
  return `${JSON.stringify(fixture, null, 2)}\n`;
}
