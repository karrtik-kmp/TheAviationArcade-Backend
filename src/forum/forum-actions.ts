import type { Tx } from "../database/database.module.js";
import { databaseClock } from "../database/clock.js";
import { FORUM_ACTION_KINDS_WITHOUT_REASON } from "../db/enums.js";
import type { ForumActionKind } from "../db/enums.js";
import { adminAudit, forumModerationActions } from "../db/schema.js";

/** The actor of an action the system takes itself (an author delete dismissing the comment's open reports, G5). */
export const SYSTEM_ACTOR = "system:forum";

export type ForumActionInput = {
  actor: string;
  kind: ForumActionKind;
  /** Required for every kind except the editorial create and edit kinds and an approval; shown to the member, so staff write it for them. */
  reason?: string | undefined;
  memberId?: string | undefined;
  commentId?: number | undefined;
  topicId?: number | undefined;
  sanctionId?: number | undefined;
  appealId?: number | undefined;
  reportId?: number | undefined;
  /** Ids, counts and flags only, never comment text; a CHECK limits the keys (FORUM_ACTION_DETAIL_KEYS). */
  detail?: Record<string, unknown>;
};

/**
 * The one function that writes a moderation action: the forum's own append-only row, and (for staff actions) the `admin_audit` row
 * `forum_action` beside it, in the caller's transaction (docs/plans/community-forum.md section 3.9). Principal only, no email, no comment text.
 * A system action (`system:forum`) writes the action row only. Returns the action id.
 */
export async function recordForumAction(tx: Tx, input: ForumActionInput): Promise<number> {
  const reason = input.reason?.trim();
  if (!(FORUM_ACTION_KINDS_WITHOUT_REASON as readonly string[]).includes(input.kind) && !reason) {
    throw new Error(`Forum action ${input.kind} needs a reason.`);
  }
  const detail = { ...(input.detail ?? {}), ...(reason ? { reasonLength: [...reason].length } : {}) };
  const [action] = await tx
    .insert(forumModerationActions)
    .values({
      actor: input.actor,
      kind: input.kind,
      reason: reason || null,
      memberId: input.memberId ?? null,
      commentId: input.commentId ?? null,
      topicId: input.topicId ?? null,
      sanctionId: input.sanctionId ?? null,
      appealId: input.appealId ?? null,
      reportId: input.reportId ?? null,
      detail,
      createdAt: databaseClock(),
    })
    .returning({ id: forumModerationActions.id });
  if (!action) throw new Error("forum_moderation_actions insert returned no row");
  if (input.actor !== SYSTEM_ACTOR) {
    const target = input.memberId ?? `forum:${input.kind}:${input.commentId ?? input.topicId ?? input.sanctionId ?? input.appealId ?? action.id}`;
    await tx.insert(adminAudit).values({
      actor: input.actor,
      action: "forum_action",
      target,
      detail: { actionId: action.id, kind: input.kind, reasonLength: reason ? [...reason].length : 0 },
      createdAt: databaseClock(),
    });
  }
  return action.id;
}
