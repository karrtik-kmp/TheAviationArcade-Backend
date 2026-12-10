import { eq } from "drizzle-orm";
import type { Tx } from "../database/database.module.js";
import type { ForumCommentState } from "../db/enums.js";
import { forumComments } from "../db/schema.js";

export type ForumCommentRow = typeof forumComments.$inferSelect;

/**
 * The allowed comment transitions (docs/plans/community-forum.md section 3.3). A post's own insert is not a transition. `removed -> visible` is a
 * restore (an admin, or an accepted appeal); `removed` has no author delete (409, the evidence stays); `deleted` is final.
 */
export const COMMENT_TRANSITIONS: Readonly<Record<ForumCommentState, readonly ForumCommentState[]>> = {
  pending: ["visible", "removed", "deleted"],
  visible: ["removed", "deleted"],
  removed: ["visible"],
  deleted: [],
};

export function canTransition(from: ForumCommentState, to: ForumCommentState): boolean {
  return COMMENT_TRANSITIONS[from].includes(to);
}

export type TransitionOutcome<T> =
  | { kind: "missing" }
  /** The comment is in a state the caller did not allow. `state` is what it is now (the 409 or the 204 no-op decides). */
  | { kind: "conflict"; state: ForumCommentState }
  | { kind: "done"; before: ForumCommentRow; value: T };

/**
 * G2: the one way a comment changes state. Locks the row `FOR UPDATE`, checks its state is in `from`, then runs `apply`, which does the
 * write and returns the state it moved to (checked against the table: a bug throws, it never writes an illegal move silently).
 * Run it inside the caller's transaction, so the action row and any report changes commit or roll back with the transition.
 */
export async function transitionComment<T>(
  tx: Tx,
  id: number,
  from: readonly ForumCommentState[],
  apply: (row: ForumCommentRow, tx: Tx) => Promise<{ to: ForumCommentState; value: T }>,
): Promise<TransitionOutcome<T>> {
  const [row] = await tx.select().from(forumComments).where(eq(forumComments.id, id)).for("update");
  if (!row) return { kind: "missing" };
  if (!from.includes(row.state)) return { kind: "conflict", state: row.state };
  const { to, value } = await apply(row, tx);
  if (!canTransition(row.state, to)) throw new Error(`Illegal forum comment transition ${row.state} -> ${to}`);
  return { kind: "done", before: row, value };
}
