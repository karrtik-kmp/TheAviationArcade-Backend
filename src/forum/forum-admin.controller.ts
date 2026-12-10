import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from "@nestjs/common";
import { AccountPrincipalPipe } from "../accounts/accounts.controller.js";
import { Principal } from "../auth/firebase-auth.guard.js";
import { Roles } from "../auth/roles.js";
import { SessionCookieAllowed } from "../auth/session-cookie.decorator.js";
import { ZodValidationPipe } from "../common/zod-validation.pipe.js";
import { SkipClientVersion } from "../platform/client-version.js";
import {
  actionsQuery,
  adminThreadQuery,
  adminTopicsQuery,
  appealsQuery,
  categoryCreateBody,
  categoryEditBody,
  decideBody,
  idParam,
  queueQuery,
  reasonBody,
  reportsQuery,
  suspendBody,
  topicCreateBody,
  topicEditBody,
} from "./forum-schemas.js";
import { ForumAdminService } from "./forum-admin.service.js";
import type {
  ActionsQuery,
  AdminThreadQuery,
  AdminTopicsQuery,
  AppealsQuery,
  CategoryCreateBody,
  CategoryEditBody,
  DecideBody,
  QueueQuery,
  ReasonBody,
  ReportsQuery,
  SuspendBody,
  TopicCreateBody,
  TopicEditBody,
} from "./forum-schemas.js";

const ID = "Expected a numeric id.";
const SHAPE = "Send the fields in the documented shape. Nothing was changed.";
const QUERY = "Unknown or malformed query. Nothing was changed.";

/**
 * Staff forum routes (docs/plans/community-forum.md sections 3.1, 3.8 and 3.9; AD-COM-01), admin only, actor from the verified token. Each
 * handler takes `@SessionCookieAllowed()` like the grant routes. Reasons are checked by the service with `reasonOf`.
 * Creates answer 201; every state change answers 200 with the full updated object.
 */
@Roles("admin")
@SkipClientVersion()
@Controller("v1/admin/forum")
export class ForumAdminController {
  constructor(private readonly forum: ForumAdminService) {}

  // Categories and topics.
  @SessionCookieAllowed()
  @Get("categories")
  categories() {
    return this.forum.categories();
  }

  @SessionCookieAllowed()
  @Post("categories")
  createCategory(@Principal() actor: string, @Body(new ZodValidationPipe(categoryCreateBody, SHAPE)) body: CategoryCreateBody) {
    return this.forum.createCategory(actor, body);
  }

  @SessionCookieAllowed()
  @Patch("categories/:id")
  editCategory(@Principal() actor: string, @Param("id", new ZodValidationPipe(idParam, ID)) id: number, @Body(new ZodValidationPipe(categoryEditBody, SHAPE)) body: CategoryEditBody) {
    return this.forum.editCategory(actor, id, body);
  }

  @SessionCookieAllowed()
  @Get("topics")
  topics(@Query(new ZodValidationPipe(adminTopicsQuery, QUERY)) query: AdminTopicsQuery) {
    return this.forum.topics(query);
  }

  @SessionCookieAllowed()
  @Post("topics")
  createTopic(@Principal() actor: string, @Body(new ZodValidationPipe(topicCreateBody, SHAPE)) body: TopicCreateBody) {
    return this.forum.createTopic(actor, body);
  }

  @SessionCookieAllowed()
  @Patch("topics/:id")
  editTopic(@Principal() actor: string, @Param("id", new ZodValidationPipe(idParam, ID)) id: number, @Body(new ZodValidationPipe(topicEditBody, SHAPE)) body: TopicEditBody) {
    return this.forum.editTopic(actor, id, body);
  }

  @SessionCookieAllowed()
  @Get("topics/:id/comments")
  topicComments(@Param("id", new ZodValidationPipe(idParam, ID)) id: number, @Query(new ZodValidationPipe(adminThreadQuery, QUERY)) query: AdminThreadQuery) {
    return this.forum.topicComments(id, query);
  }

  @SessionCookieAllowed()
  @Post("topics/:id/lock")
  @HttpCode(200)
  lock(@Principal() actor: string, @Param("id", new ZodValidationPipe(idParam, ID)) id: number, @Body(new ZodValidationPipe(reasonBody, SHAPE)) body: ReasonBody) {
    return this.forum.toggle(actor, id, "topic_lock", body);
  }

  @SessionCookieAllowed()
  @Post("topics/:id/unlock")
  @HttpCode(200)
  unlock(@Principal() actor: string, @Param("id", new ZodValidationPipe(idParam, ID)) id: number, @Body(new ZodValidationPipe(reasonBody, SHAPE)) body: ReasonBody) {
    return this.forum.toggle(actor, id, "topic_unlock", body);
  }

  @SessionCookieAllowed()
  @Post("topics/:id/hide")
  @HttpCode(200)
  hide(@Principal() actor: string, @Param("id", new ZodValidationPipe(idParam, ID)) id: number, @Body(new ZodValidationPipe(reasonBody, SHAPE)) body: ReasonBody) {
    return this.forum.toggle(actor, id, "topic_hide", body);
  }

  @SessionCookieAllowed()
  @Post("topics/:id/unhide")
  @HttpCode(200)
  unhide(@Principal() actor: string, @Param("id", new ZodValidationPipe(idParam, ID)) id: number, @Body(new ZodValidationPipe(reasonBody, SHAPE)) body: ReasonBody) {
    return this.forum.toggle(actor, id, "topic_unhide", body);
  }

  @SessionCookieAllowed()
  @Get("summary")
  summary() {
    return this.forum.summary();
  }

  // Comments: queue, approve, remove, restore.
  @SessionCookieAllowed()
  @Get("queue/comments")
  queue(@Query(new ZodValidationPipe(queueQuery, QUERY)) query: QueueQuery) {
    return this.forum.queue(query);
  }

  @SessionCookieAllowed()
  @Post("comments/:id/approve")
  @HttpCode(200)
  approve(@Principal() actor: string, @Param("id", new ZodValidationPipe(idParam, ID)) id: number) {
    return this.forum.approve(actor, id);
  }

  @SessionCookieAllowed()
  @Post("comments/:id/remove")
  @HttpCode(200)
  remove(@Principal() actor: string, @Param("id", new ZodValidationPipe(idParam, ID)) id: number, @Body(new ZodValidationPipe(reasonBody, SHAPE)) body: ReasonBody) {
    return this.forum.remove(actor, id, body);
  }

  @SessionCookieAllowed()
  @Post("comments/:id/restore")
  @HttpCode(200)
  restore(@Principal() actor: string, @Param("id", new ZodValidationPipe(idParam, ID)) id: number, @Body(new ZodValidationPipe(reasonBody, SHAPE)) body: ReasonBody) {
    return this.forum.restore(actor, id, body);
  }

  // Reports.
  @SessionCookieAllowed()
  @Get("reports")
  reports(@Query(new ZodValidationPipe(reportsQuery, QUERY)) query: ReportsQuery) {
    return this.forum.reports(query);
  }

  @SessionCookieAllowed()
  @Get("comments/:id/reports")
  commentReports(@Param("id", new ZodValidationPipe(idParam, ID)) id: number) {
    return this.forum.commentReports(id);
  }

  @SessionCookieAllowed()
  @Post("comments/:id/reports/dismiss")
  @HttpCode(200)
  dismissReports(@Principal() actor: string, @Param("id", new ZodValidationPipe(idParam, ID)) id: number, @Body(new ZodValidationPipe(reasonBody, SHAPE)) body: ReasonBody) {
    return this.forum.dismissReports(actor, id, body);
  }

  // Members and sanctions.
  @SessionCookieAllowed()
  @Get("members/:principal")
  member(@Param("principal", AccountPrincipalPipe) principal: string) {
    return this.forum.member(principal);
  }

  @SessionCookieAllowed()
  @Post("members/:principal/suspend")
  suspend(@Principal() actor: string, @Param("principal", AccountPrincipalPipe) principal: string, @Body(new ZodValidationPipe(suspendBody, SHAPE)) body: SuspendBody) {
    return this.forum.suspend(actor, principal, body);
  }

  @SessionCookieAllowed()
  @Post("members/:principal/ban")
  ban(@Principal() actor: string, @Param("principal", AccountPrincipalPipe) principal: string, @Body(new ZodValidationPipe(reasonBody, SHAPE)) body: ReasonBody) {
    return this.forum.ban(actor, principal, body);
  }

  @SessionCookieAllowed()
  @Post("sanctions/:id/lift")
  @HttpCode(200)
  lift(@Principal() actor: string, @Param("id", new ZodValidationPipe(idParam, ID)) id: number, @Body(new ZodValidationPipe(reasonBody, SHAPE)) body: ReasonBody) {
    return this.forum.lift(actor, id, body);
  }

  // Appeals and the action log.
  @SessionCookieAllowed()
  @Get("appeals")
  appeals(@Query(new ZodValidationPipe(appealsQuery, QUERY)) query: AppealsQuery) {
    return this.forum.appeals(query);
  }

  @SessionCookieAllowed()
  @Post("appeals/:id/decide")
  @HttpCode(200)
  decide(@Principal() actor: string, @Param("id", new ZodValidationPipe(idParam, ID)) id: number, @Body(new ZodValidationPipe(decideBody, SHAPE)) body: DecideBody) {
    return this.forum.decide(actor, id, body);
  }

  @SessionCookieAllowed()
  @Get("actions")
  actions(@Query(new ZodValidationPipe(actionsQuery, QUERY)) query: ActionsQuery) {
    return this.forum.actions(query);
  }
}
