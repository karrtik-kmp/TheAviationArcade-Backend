import { describe, expect, it } from "vitest";
import { deriveMatchFacts } from "../src/rounds/dealt-matches.js";
import type { MatchElement } from "../src/rounds/dealt-matches.js";

const board = { pairs: ["A", "B", "C", "D", "E"].map((id) => ({ id })) };
const ok = (id: string): MatchElement => ({ left: id, right: id });
const wrong = (l: string, r: string): MatchElement => ({ left: l, right: r });
const hint = (id: string): MatchElement => ({ left: id, right: id, hint: true });
const all = ["A", "B", "C", "D", "E"].map(ok);
const derive = (m: MatchElement[], hintSpent = false) => deriveMatchFacts(m, board, hintSpent);
const refused = (m: MatchElement[], hintSpent = false) => {
  const r = derive(m, hintSpent);
  expect(r.ok).toBe(false);
  return r.ok ? "" : r.reason;
};

describe("deriveMatchFacts", () => {
  it("a clean board is finished, no errors, one attempt", () => {
    expect(derive(all)).toEqual({ ok: true, facts: { finished: true, errorCount: 0, attempts: 1, usedHint: false } });
  });

  it("wrong links count as errors and lock nothing; identical wrong links may repeat", () => {
    const r = derive([wrong("A", "B"), wrong("A", "B"), wrong("B", "A"), ...all]);
    expect(r).toEqual({ ok: true, facts: { finished: true, errorCount: 3, attempts: 4, usedHint: false } });
  });

  it("ASSUMPTION: matching attempts follow Unity's errors + finished (backend B6 open)", () => {
    expect(derive([wrong("A", "B"), ...all]).ok && (derive([wrong("A", "B"), ...all]) as any).facts.attempts).toBe(2);
    expect((derive([wrong("A", "B")]) as any).facts.attempts).toBe(1); // unfinished: errors only
  });

  it("partial boards: unfinished, attempts = errors; an empty list is accepted", () => {
    expect(derive([ok("A"), ok("B"), wrong("C", "D")])).toEqual({ ok: true, facts: { finished: false, errorCount: 1, attempts: 1, usedHint: false } });
    expect(derive([])).toEqual({ ok: true, facts: { finished: false, errorCount: 0, attempts: 0, usedHint: false } });
  });

  it("ASSUMPTION: a 5-pair board is one page, so every pair is reachable and the server models no pages (G6)", () => {
    expect((derive(all) as any).facts.finished).toBe(true);
  });

  it("refuses an id that is not on the board, either side", () => {
    expect(refused([ok("Z")])).toContain("does not have");
    expect(refused([wrong("A", "Z")])).toContain("does not have");
    expect(refused([wrong("Z", "A")])).toContain("does not have");
  });

  it("refuses a link after completion", () => {
    expect(refused([...all, wrong("A", "B")])).toContain("completed");
    expect(refused([...all, ok("A")])).toContain("completed");
  });

  it("refuses a link naming an already matched pair, left or right", () => {
    expect(refused([ok("A"), ok("A")])).toContain("already matched");
    expect(refused([ok("A"), wrong("A", "B")])).toContain("already matched");
    expect(refused([ok("A"), wrong("B", "A")])).toContain("already matched");
  });

  it("a hint marks the pair matched with no error and sets usedHint", () => {
    expect(derive([hint("A"), ok("B"), ok("C"), ok("D"), ok("E")], true)).toEqual({
      ok: true,
      facts: { finished: true, errorCount: 0, attempts: 1, usedHint: true },
    });
  });

  it("refuses a hint without a spent hint, on two pairs, twice, or on a matched pair", () => {
    expect(refused([hint("A")], false)).toContain("no hint was spent");
    expect(refused([{ left: "A", right: "B", hint: true }], true)).toContain("two different pairs");
    expect(refused([hint("A"), hint("B")], true)).toContain("more than one hint");
    expect(refused([ok("A"), hint("A")], true)).toContain("already matched");
  });

  it("a spent hint with no hint element is allowed here (the service sets the expected flag)", () => {
    expect((derive(all, true) as any).facts.usedHint).toBe(false);
  });
});
