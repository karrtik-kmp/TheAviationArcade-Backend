import { describe, expect, it } from "vitest";
import { FORUM_COMMENT_STATES } from "../src/db/enums.js";
import { canTransition, COMMENT_TRANSITIONS } from "../src/forum/forum-comment-state.js";

describe("comment transitions (G2)", () => {
  it("allows exactly the moves of the plan state machine", () => {
    const allowed = FORUM_COMMENT_STATES.flatMap((from) => FORUM_COMMENT_STATES.filter((to) => canTransition(from, to)).map((to) => `${from}>${to}`));
    expect(allowed.sort()).toEqual(
      ["pending>visible", "pending>removed", "pending>deleted", "visible>removed", "visible>deleted", "removed>visible"].sort(),
    );
  });

  it("deleted is final, and a removed comment cannot be deleted (the evidence stays)", () => {
    expect(COMMENT_TRANSITIONS.deleted).toEqual([]);
    expect(canTransition("removed", "deleted")).toBe(false);
    expect(canTransition("visible", "pending")).toBe(false);
  });
});
