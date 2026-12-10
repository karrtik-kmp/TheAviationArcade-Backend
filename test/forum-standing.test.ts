import { describe, expect, it } from "vitest";
import { isActive, sanctionView, standingOf } from "../src/forum/forum-standing.js";
import type { SanctionLike } from "../src/forum/forum-standing.js";

const NOW = new Date("2026-12-10T12:00:00.000Z");
const at = (iso: string) => new Date(iso);
const suspension = (id: number, endsAt: string, over: Partial<SanctionLike> = {}): SanctionLike => ({
  id,
  kind: "suspension",
  reason: "Be kind.",
  startsAt: at("2026-12-01T00:00:00.000Z"),
  endsAt: at(endsAt),
  liftedAt: null,
  ...over,
});
const ban = (id: number, over: Partial<SanctionLike> = {}): SanctionLike => ({ id, kind: "ban", reason: "Abuse.", startsAt: at("2026-12-01T00:00:00.000Z"), endsAt: null, liftedAt: null, ...over });

describe("forum standing from sanction rows", () => {
  it("is ok with no rows, an expired suspension or a lifted one", () => {
    expect(standingOf([], NOW)).toEqual({ state: "ok" });
    expect(standingOf([suspension(1, "2026-12-10T11:59:59.999Z")], NOW)).toEqual({ state: "ok" });
    expect(standingOf([suspension(1, "2026-12-20T00:00:00.000Z", { liftedAt: at("2026-12-05T00:00:00.000Z") })], NOW)).toEqual({ state: "ok" });
    expect(standingOf([ban(2, { liftedAt: at("2026-12-05T00:00:00.000Z") })], NOW)).toEqual({ state: "ok" });
  });

  it("ASSUMPTION: a suspension ends at an admin-chosen date and a ban has none (F-4)", () => {
    expect(isActive(suspension(1, "2026-12-10T12:00:00.001Z"), NOW)).toBe(true);
    expect(isActive(suspension(1, "2026-12-10T12:00:00.000Z"), NOW)).toBe(false);
    expect(isActive(ban(2), at("2099-01-01T00:00:00.000Z"))).toBe(true);
  });

  it("an active suspension reads suspended; the one ending last wins", () => {
    const s = standingOf([suspension(1, "2026-12-11T00:00:00.000Z"), suspension(2, "2026-12-15T00:00:00.000Z")], NOW);
    expect(s.state).toBe("suspended");
    expect(s.state === "suspended" && s.sanction.id).toBe(2);
  });

  it("a ban wins over a suspension, and a lifted ban falls back to the suspension", () => {
    const rows = [suspension(1, "2026-12-15T00:00:00.000Z"), ban(2)];
    expect(standingOf(rows, NOW)).toMatchObject({ state: "banned", sanction: { id: 2 } });
    expect(standingOf([rows[0]!, ban(2, { liftedAt: at("2026-12-09T00:00:00.000Z") })], NOW)).toMatchObject({ state: "suspended", sanction: { id: 1 } });
  });

  it("the contract object carries startsAt and a null endsAt for a ban", () => {
    expect(sanctionView(ban(7))).toEqual({ id: 7, kind: "ban", reason: "Abuse.", startsAt: "2026-12-01T00:00:00.000Z", endsAt: null });
  });
});
