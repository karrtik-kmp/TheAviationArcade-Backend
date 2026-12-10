import { Module } from "@nestjs/common";
import { ForumAdminController } from "./forum-admin.controller.js";
import { ForumAdminService } from "./forum-admin.service.js";
import { ForumErasure } from "./forum-erasure.js";
import { ForumLimit } from "./forum-limit.js";
import { ForumMemberController } from "./forum-member.controller.js";
import { ForumMemberService } from "./forum-member.service.js";
import { ForumPublicController } from "./forum-public.controller.js";
import { ForumReadService } from "./forum-read.service.js";

/**
 * The community forum (T43, docs/plans/community-forum.md): public reads, member writes and staff moderation over the `forum_*` tables. Not
 * the "Aviation Community" partner directory (src/content/documents/community-public.controller.ts). No media code, no ledger, no
 * PlayerBalance: the forum never locks `players`. S1 registers the routes; S2-S4 fill in the controllers and services.
 */
@Module({
  controllers: [ForumPublicController, ForumMemberController, ForumAdminController],
  providers: [ForumReadService, ForumMemberService, ForumAdminService, ForumLimit, ForumErasure],
  exports: [ForumErasure],
})
export class ForumModule {}
