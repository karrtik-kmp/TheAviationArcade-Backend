import { describe, expect, it } from "vitest";
import { boardQuery } from "../src/leaderboards/leaderboards.controller.js";

// docs/plans/leaderboards.md (T58): the public board's query shape. The SQL side is in test/leaderboards.e2e.test.ts.
describe("leaderboard board query", () => {
  it("takes an optional rank, a limit of 1 to 100 and a cursor", () => {
    expect(boardQuery.parse({})).toEqual({});
    expect(boardQuery.parse({ rank: "chief-pilot", limit: "100", cursor: "abc" })).toEqual({ rank: "chief-pilot", limit: 100, cursor: "abc" });
    expect(boardQuery.parse({ limit: "1" }).limit).toBe(1);
  });

  it("refuses an unknown rank, an out-of-range limit, repeats and unknown keys", () => {
    for (const bad of [{ rank: "pilot" }, { limit: "0" }, { limit: "101" }, { limit: "1e2" }, { rank: ["captain", "trainee"] }, { page: "2" }, { cursor: "x".repeat(513) }]) {
      expect(boardQuery.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
