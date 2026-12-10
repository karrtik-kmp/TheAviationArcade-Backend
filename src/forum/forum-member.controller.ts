import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, Res, createParamDecorator } from "@nestjs/common";
import type { ExecutionContext } from "@nestjs/common";
import type { Request, Response } from "express";
import { AccountRequired } from "../auth/account-required.js";
import { Principal } from "../auth/firebase-auth.guard.js";
import { ZodValidationPipe } from "../common/zod-validation.pipe.js";
import { SkipClientVersion } from "../platform/client-version.js";
import { appealBody, commentBody, idParam, reportBody, viewerQuery } from "./forum-schemas.js";
import type { AppealBody, CommentBody, ReportBody, ViewerQuery } from "./forum-schemas.js";
import { ForumMemberService } from "./forum-member.service.js";
import type { ForumCaller } from "./forum-member.service.js";

const ID = "Expected a numeric id.";
const SHAPE = "Send the fields in the documented shape. Nothing was changed.";

/** The verified token's facts the forum gate needs. Never a client claim; only valid behind FirebaseAuthGuard. */
const Caller = createParamDecorator((_data: unknown, context: ExecutionContext): ForumCaller => {
  const req = context.switchToHttp().getRequest<Request>();
  if (!req.principal) throw new Error("Caller read on a public route.");
  return { principal: req.principal, emailVerified: req.emailVerified === true, email: req.email };
});

/**
 * Member forum routes (docs/plans/community-forum.md sections 3.1 and 3.5): a signed-in account, never a guest. Bearer token only (no
 * `@SessionCookieAllowed`). Every response is `private, no-store` (the global `/v1` rule).
 */
@AccountRequired()
@SkipClientVersion()
@Controller("v1/me/forum")
export class ForumMemberController {
  constructor(private readonly forum: ForumMemberService) {}

  @Get("standing")
  standing(@Caller() caller: ForumCaller) {
    return this.forum.standing(caller);
  }

  @Get("topics/:topicId/viewer")
  viewer(
    @Caller() caller: ForumCaller,
    @Param("topicId", new ZodValidationPipe(idParam, ID)) topicId: number,
    @Query(new ZodValidationPipe(viewerQuery, "Expected ?commentIds=1,2,3 (up to 50 ids) and nothing else.")) query: ViewerQuery,
  ) {
    return this.forum.viewer(caller, topicId, query.commentIds);
  }

  @Post("topics/:topicId/comments")
  post(@Caller() caller: ForumCaller, @Param("topicId", new ZodValidationPipe(idParam, ID)) topicId: number, @Body(new ZodValidationPipe(commentBody, SHAPE)) body: CommentBody) {
    return this.forum.post(caller, topicId, body);
  }

  @Delete("comments/:commentId")
  @HttpCode(204)
  async deleteOwn(@Principal() principal: string, @Param("commentId", new ZodValidationPipe(idParam, ID)) commentId: number): Promise<void> {
    await this.forum.deleteOwn(principal, commentId);
  }

  @Put("comments/:commentId/like")
  @HttpCode(200)
  like(@Caller() caller: ForumCaller, @Param("commentId", new ZodValidationPipe(idParam, ID)) commentId: number) {
    return this.forum.like(caller, commentId);
  }

  @Delete("comments/:commentId/like")
  @HttpCode(200)
  unlike(@Caller() caller: ForumCaller, @Param("commentId", new ZodValidationPipe(idParam, ID)) commentId: number) {
    return this.forum.unlike(caller, commentId);
  }

  /** 201 for the first report, 200 (the existing one) for a repeat. */
  @Post("comments/:commentId/reports")
  async report(
    @Caller() caller: ForumCaller,
    @Param("commentId", new ZodValidationPipe(idParam, ID)) commentId: number,
    @Body(new ZodValidationPipe(reportBody, SHAPE)) body: ReportBody,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { created, report } = await this.forum.report(caller, commentId, body);
    if (!created) res.status(200);
    return report;
  }

  @Post("appeals")
  appeal(@Principal() principal: string, @Body(new ZodValidationPipe(appealBody, SHAPE)) body: AppealBody) {
    return this.forum.appeal(principal, body);
  }
}
