import { describe, expect, it } from "vitest";
import { MAX_CHOICE_ATTEMPTS, MAX_CHOICE_ERRORS, dealtFlightRefusal } from "../src/rounds/dealt-identity.js";

const dealt = { itemId: "mil-a12" };
const facts = (over: Partial<{ aircraftKey: string | null; errorCount: number; attempts: number }> = {}) => ({ aircraftKey: null, errorCount: 0, attempts: 1, ...over });

describe("dealt Military Flight facts (plan WB-6, F9, F11)", () => {
  it("aircraftKey null (omitted by the client) is accepted: the identity is the deck's", () => {
    expect(dealtFlightRefusal(facts({ aircraftKey: null }), dealt)).toBeNull();
  });

  it("aircraftKey equal to the dealt itemId is accepted", () => {
    expect(dealtFlightRefusal(facts({ aircraftKey: "mil-a12" }), dealt)).toBeNull();
  });

  it("a different aircraftKey is refused, also another real question id", () => {
    expect(dealtFlightRefusal(facts({ aircraftKey: "mil-a33" }), dealt)).toMatch(/aircraftKey/);
    expect(dealtFlightRefusal(facts({ aircraftKey: "MIL-A12" }), dealt)).toMatch(/aircraftKey/);
  });

  // ASSUMPTION (plan F11): a four-option Flight allows 3 wrong taps plus the right one; hints and second attempts add no taps.
  it("ASSUMPTION: choice Flight errorCount <= 3", () => {
    expect(MAX_CHOICE_ERRORS).toBe(3);
    expect(dealtFlightRefusal(facts({ errorCount: 3, attempts: 4 }), dealt)).toBeNull();
    expect(dealtFlightRefusal(facts({ errorCount: 4, attempts: 4 }), dealt)).toMatch(/errorCount/);
  });

  it("ASSUMPTION: choice Flight attempts <= 4", () => {
    expect(MAX_CHOICE_ATTEMPTS).toBe(4);
    expect(dealtFlightRefusal(facts({ attempts: 4 }), dealt)).toBeNull();
    expect(dealtFlightRefusal(facts({ attempts: 5 }), dealt)).toMatch(/attempts/);
  });
});
