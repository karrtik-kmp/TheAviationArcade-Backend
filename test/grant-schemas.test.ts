import { describe, expect, it } from "vitest";
import { ApiError } from "../src/common/errors.js";
import { parsePassGrantBody, parseRankGrantBody } from "../src/admin/grants/grant-schemas.js";

function failure(fn: () => unknown): [number, string] {
  try {
    fn();
  } catch (e) {
    if (e instanceof ApiError) return [e.status, e.code];
    throw e;
  }
  throw new Error("did not throw");
}

describe("grant body parsing (docs/plans/staff-grants.md D7, B2)", () => {
  it("rank body: trims the reason and accepts the four grantable ranks", () => {
    expect(parseRankGrantBody({ rank: "captain", reason: "  Prize  " })).toEqual({ rank: "captain", reason: "Prize" });
    for (const rank of ["first-officer", "captain", "check-airman", "chief-pilot"]) expect(parseRankGrantBody({ rank, reason: "r" }).rank).toBe(rank);
  });

  it("rank body: shape problems are 400, a missing, blank or long reason is 422", () => {
    expect(failure(() => parseRankGrantBody({ rank: "trainee", reason: "r" }))).toEqual([400, "invalid_request"]);
    expect(failure(() => parseRankGrantBody({ rank: "admiral", reason: "r" }))).toEqual([400, "invalid_request"]);
    expect(failure(() => parseRankGrantBody({ reason: "r" }))).toEqual([400, "invalid_request"]);
    expect(failure(() => parseRankGrantBody({ rank: "captain", reason: "r", extra: 1 }))).toEqual([400, "invalid_request"]);
    expect(failure(() => parseRankGrantBody({ rank: "captain", reason: 5 }))).toEqual([400, "invalid_request"]);
    expect(failure(() => parseRankGrantBody(null))).toEqual([400, "invalid_request"]);
    expect(failure(() => parseRankGrantBody({ rank: "captain" }))).toEqual([422, "reason_required"]);
    expect(failure(() => parseRankGrantBody({ rank: "captain", reason: " \n " }))).toEqual([422, "reason_required"]);
    expect(failure(() => parseRankGrantBody({ rank: "captain", reason: "x".repeat(501) }))).toEqual([422, "reason_invalid"]);
    expect(failure(() => parseRankGrantBody({ rank: "captain", reason: "a\u0000b" }))).toEqual([422, "reason_invalid"]);
    expect(parseRankGrantBody({ rank: "captain", reason: "x".repeat(500) }).reason).toHaveLength(500);
    // 500 characters after trim, counted as code points like Postgres length().
    expect(parseRankGrantBody({ rank: "captain", reason: "\u{1F6E9}".repeat(500) }).reason).toHaveLength(1000);
  });

  it("pass body: needs ISO-8601 with an offset; a missing endsAt is 422 and a missing reason is 422", () => {
    expect(parsePassGrantBody({ endsAt: "2027-06-01T00:00:00+02:00", reason: " r " })).toEqual({ endsAt: new Date("2027-05-31T22:00:00Z"), reason: "r" });
    expect(failure(() => parsePassGrantBody({ endsAt: "2027-06-01T00:00:00", reason: "r" }))).toEqual([400, "invalid_request"]);
    expect(failure(() => parsePassGrantBody({ endsAt: "2027-06-01", reason: "r" }))).toEqual([400, "invalid_request"]);
    expect(failure(() => parsePassGrantBody({ endsAt: 1, reason: "r" }))).toEqual([400, "invalid_request"]);
    expect(failure(() => parsePassGrantBody({ endsAt: "2027-06-01T00:00:00Z", reason: "r", x: 1 }))).toEqual([400, "invalid_request"]);
    expect(failure(() => parsePassGrantBody({ reason: "r" }))).toEqual([422, "end_date_required"]);
    expect(failure(() => parsePassGrantBody({ endsAt: "2027-06-01T00:00:00Z" }))).toEqual([422, "reason_required"]);
    expect(failure(() => parsePassGrantBody({ endsAt: "2027-06-01T00:00:00Z", reason: "x".repeat(501) }))).toEqual([422, "reason_invalid"]);
  });
});
