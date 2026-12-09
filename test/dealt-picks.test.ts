import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/config.module.js";
import { deriveChoiceFacts } from "../src/rounds/dealt-identity.js";

// docs/plans/dealt-picks.md G1: the facts derived from the tapped option ids. The correct option is C (index 2); A, B, D are wrong.
const flight = { options: [{ id: "A" }, { id: "B" }, { id: "C" }, { id: "D" }], correctIndex: 2 };
const derive = (picks: string[], hinted = false) => deriveChoiceFacts(picks, flight, hinted);
const ok = (picks: string[], hinted = false) => {
  const r = derive(picks, hinted);
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r.facts;
};

describe("deriveChoiceFacts", () => {
  it("derives finished, errorCount and attempts from the taps", () => {
    expect(ok(["C"])).toEqual({ finished: true, errorCount: 0, attempts: 1 });
    expect(ok(["A", "C"])).toEqual({ finished: true, errorCount: 1, attempts: 2 });
    expect(ok(["A", "B", "C"])).toEqual({ finished: true, errorCount: 2, attempts: 3 });
    expect(ok([])).toEqual({ finished: false, errorCount: 0, attempts: 0 });
    expect(ok(["A"])).toEqual({ finished: false, errorCount: 1, attempts: 1 });
  });

  it("unhinted: right present allows W <= 2, no right allows W <= 3 (a Miss), each boundary + 1 refused", () => {
    expect(ok(["A", "B", "C"]).errorCount).toBe(2);
    expect(derive(["A", "B", "D", "C"]).ok).toBe(false); // W = 3 with the right one
    expect(ok(["A", "B", "D"])).toEqual({ finished: false, errorCount: 3, attempts: 3 }); // a Miss banks as a zero-score Round
    expect(derive(["A", "B", "D", "A"]).ok).toBe(false); // a fourth wrong (also a repeat)
  });

  it("hinted: right present allows W <= 1, no right allows W <= 2 (a Miss), each boundary + 1 refused", () => {
    expect(ok(["A", "C"], true)).toEqual({ finished: true, errorCount: 1, attempts: 2 });
    expect(derive(["A", "B", "C"], true).ok).toBe(false);
    expect(ok(["A", "B"], true)).toEqual({ finished: false, errorCount: 2, attempts: 2 });
    expect(derive(["A", "B", "D"], true).ok).toBe(false);
    expect(ok([], true).errorCount).toBe(0);
    expect(ok(["A"], true).errorCount).toBe(1);
  });

  it("refuses a duplicate, an unknown id and the right option anywhere but last", () => {
    expect(derive(["A", "A"])).toMatchObject({ ok: false, reason: expect.stringMatching(/repeat/) });
    expect(derive(["E"])).toMatchObject({ ok: false, reason: expect.stringMatching(/does not have/) });
    expect(derive(["C", "A"])).toMatchObject({ ok: false, reason: expect.stringMatching(/after the right/) });
    expect(derive(["C", "A", "B"]).ok).toBe(false);
  });
});

describe("DEALT_PICKS_REQUIRED config", () => {
  const base = { APP_ENV: "local", DATABASE_URL: "postgres://u:p@127.0.0.1:5433/airplane_games_test", FIREBASE_PROJECT_ID: "demo-airplane-games" };

  it("is off by default; only the exact values true and false parse", () => {
    expect(loadConfig(base).dealtPicksRequired).toBe(false);
    expect(loadConfig({ ...base, DEALT_PICKS_REQUIRED: "" }).dealtPicksRequired).toBe(false);
    expect(loadConfig({ ...base, DEALT_PICKS_REQUIRED: "false" }).dealtPicksRequired).toBe(false);
    expect(loadConfig({ ...base, DEALT_PICKS_REQUIRED: "true" }).dealtPicksRequired).toBe(true);
    for (const value of ["TRUE", "1", "yes"]) expect(() => loadConfig({ ...base, DEALT_PICKS_REQUIRED: value })).toThrow("DEALT_PICKS_REQUIRED");
  });
});
