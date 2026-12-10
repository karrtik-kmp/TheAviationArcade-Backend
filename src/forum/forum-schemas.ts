import { z } from "zod";
import { FORUM_APPEAL_STATUSES, FORUM_ACTION_KINDS, FORUM_REPORT_REASONS, FORUM_REPORT_STATUSES, FORUM_TOPIC_STATUSES } from "../db/enums.js";
import { pageLimit } from "./forum-cursor.js";

/**
 * Strict request shapes of the forum routes (docs/plans/community-forum.md sections 3.1 and 3.8). Shape only: a bad type, an unknown key or a
 * repeated query key is 400 `invalid_request`. Text rules (422 `forum_text_invalid`) and reasons (422 `reason_required` / `reason_invalid`) are
 * checked by the services with `forumText` and `reasonOf`, so an absent `reason` is optional here and refused there.
 */
const slug = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).min(3).max(60);
const idText = z.string().regex(/^[1-9]\d{0,14}$/).transform(Number);
const updatedAt = z.iso.datetime({ offset: true });
const page = { limit: pageLimit, cursor: z.string().max(512).optional() };

export const idParam = idText;
export const slugParam = slug;

// Public reads.
export const pageQuery = z.strictObject(page);
export const commentsQuery = z.strictObject({ ...page, around: idText.optional() });

// Member routes.
export const viewerQuery = z.strictObject({
  commentIds: z
    .string()
    .regex(/^[1-9]\d{0,14}(,[1-9]\d{0,14}){0,49}$/)
    .transform((v) => v.split(",").map(Number))
    .optional(),
});
export const commentBody = z.strictObject({ body: z.string() });
export const reportBody = z.strictObject({ reason: z.enum(FORUM_REPORT_REASONS), note: z.string().optional() });
export const appealBody = z.union([z.strictObject({ sanctionId: z.number().int().min(1), body: z.string() }), z.strictObject({ commentId: z.number().int().min(1), body: z.string() })]);

// Staff routes.
export const categoryCreateBody = z.strictObject({ slug, name: z.string(), position: z.number().int().min(0).max(10_000).optional() });
export const categoryEditBody = z.strictObject({ updatedAt, name: z.string().optional(), position: z.number().int().min(0).max(10_000).optional() });
export const topicCreateBody = z.strictObject({ categoryId: z.number().int().min(1), slug, title: z.string(), body: z.string() });
export const topicEditBody = z.strictObject({ updatedAt, title: z.string().optional(), body: z.string().optional() });
export const reasonBody = z.strictObject({ reason: z.string().optional() });
export const suspendBody = z.strictObject({ endsAt: z.iso.datetime({ offset: true }).optional(), reason: z.string().optional() });
export const decideBody = z.strictObject({ decision: z.enum(["accept", "reject"]), reason: z.string().optional() });

const flag = z.enum(["true", "false"]).transform((v) => v === "true");
export const adminTopicsQuery = z.strictObject({ ...page, categoryId: idText.optional(), status: z.enum(FORUM_TOPIC_STATUSES).optional(), locked: flag.optional() });
export const adminThreadQuery = z.strictObject({ ...page, state: z.enum(["pending", "visible", "removed", "deleted"]).optional() });
export const queueQuery = z.strictObject({ ...page, categoryId: idText.optional(), topicId: idText.optional() });
export const reportsQuery = z.strictObject({
  ...page,
  status: z.enum(FORUM_REPORT_STATUSES).optional(),
  reason: z.enum(FORUM_REPORT_REASONS).optional(),
  categoryId: idText.optional(),
  topicId: idText.optional(),
});
export const appealsQuery = z.strictObject({ ...page, status: z.enum(FORUM_APPEAL_STATUSES).optional() });
export const actionsQuery = z.strictObject({
  ...page,
  member: z.string().max(512).optional(),
  kind: z.enum(FORUM_ACTION_KINDS).optional(),
  actor: z.string().max(256).optional(),
  commentId: idText.optional(),
});

export type PageQuery = z.infer<typeof pageQuery>;
export type CommentsQuery = z.infer<typeof commentsQuery>;
export type ViewerQuery = z.infer<typeof viewerQuery>;
export type CommentBody = z.infer<typeof commentBody>;
export type ReportBody = z.infer<typeof reportBody>;
export type AppealBody = z.infer<typeof appealBody>;
export type CategoryCreateBody = z.infer<typeof categoryCreateBody>;
export type CategoryEditBody = z.infer<typeof categoryEditBody>;
export type TopicCreateBody = z.infer<typeof topicCreateBody>;
export type TopicEditBody = z.infer<typeof topicEditBody>;
export type ReasonBody = z.infer<typeof reasonBody>;
export type SuspendBody = z.infer<typeof suspendBody>;
export type DecideBody = z.infer<typeof decideBody>;
export type AdminTopicsQuery = z.infer<typeof adminTopicsQuery>;
export type AdminThreadQuery = z.infer<typeof adminThreadQuery>;
export type QueueQuery = z.infer<typeof queueQuery>;
export type ReportsQuery = z.infer<typeof reportsQuery>;
export type AppealsQuery = z.infer<typeof appealsQuery>;
export type ActionsQuery = z.infer<typeof actionsQuery>;
