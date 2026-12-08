import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/config.module.js";

const local = { APP_ENV: "local", DATABASE_URL: "postgres://user:s3cret-pass@127.0.0.1:5433/db", FIREBASE_PROJECT_ID: "demo-airplane-games", ALLOW_EMULATOR_TOKENS: "true" };
const production = {
  APP_ENV: "production",
  DATABASE_URL: "postgres://user:s3cret-pass@db.internal:5432/db",
  FIREBASE_PROJECT_ID: "airplane-games-9fe1e",
  BUNNY_CDN_HOST: "my-zone.b-cdn.net",
  BUNNY_CDN_TOKEN_KEY: "0123456789abcdef-secret-key",
};
const MIL = "aircraft-identifier-military";
const SINCE = "2026-12-09T00:00:00Z";

function message(env: NodeJS.ProcessEnv): string {
  try {
    loadConfig(env);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("loadConfig did not throw");
}

describe("DEAL_FROM_RELEASES and RELEASE_DELIVERY_SINCE (docs/plans/server-dealt-trips.md D-5, F12)", () => {
  it("are off by default and when blank, in every APP_ENV", () => {
    for (const env of [local, production, { ...local, DEAL_FROM_RELEASES: "  " }]) {
      expect(loadConfig(env)).toMatchObject({ dealFromReleases: [], releaseDeliverySince: undefined });
    }
  });

  it("accept the Military module with an instant, trimmed and de-duplicated, under production too", () => {
    for (const base of [local, production, { ...local, APP_ENV: "test" }]) {
      const config = loadConfig({ ...base, DEAL_FROM_RELEASES: ` ${MIL} , ${MIL}`, RELEASE_DELIVERY_SINCE: SINCE });
      expect(config.dealFromReleases).toEqual([MIL]);
      expect(config.releaseDeliverySince?.toISOString()).toBe("2026-12-09T00:00:00.000Z");
    }
  });

  it("refuse any other module or a stray comma, naming the variable and not the value", () => {
    for (const bad of ["identifier", "code-search", "military-aircraft-identifier", `${MIL},identifier`, `${MIL},`, ","]) {
      const text = message({ ...local, DEAL_FROM_RELEASES: bad, RELEASE_DELIVERY_SINCE: SINCE });
      expect(text, bad).toContain("DEAL_FROM_RELEASES");
      expect(text, bad).not.toContain(`"${bad}"`);
    }
  });

  it("refuse a missing since when the list is set", () => {
    expect(message({ ...local, DEAL_FROM_RELEASES: MIL })).toContain("RELEASE_DELIVERY_SINCE");
  });

  it("refuse an invalid since (not an ISO instant with a zone), naming the variable only", () => {
    for (const bad of ["yesterday", "2026-12-09", "2026-12-09T00:00:00", "2026-13-09T00:00:00Z", "1733702400"]) {
      const text = message({ ...local, DEAL_FROM_RELEASES: MIL, RELEASE_DELIVERY_SINCE: bad });
      expect(text, bad).toContain("RELEASE_DELIVERY_SINCE");
      expect(text, bad).not.toContain(bad);
    }
  });

  it("an instant without the list is still validated (a typo must not sit unnoticed)", () => {
    expect(message({ ...local, RELEASE_DELIVERY_SINCE: "nope" })).toContain("RELEASE_DELIVERY_SINCE");
  });
});
