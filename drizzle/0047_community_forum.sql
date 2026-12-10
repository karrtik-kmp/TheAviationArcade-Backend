CREATE SEQUENCE "public"."forum_visible_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "forum_appeals" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "forum_appeals_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"member_id" text NOT NULL,
	"sanction_id" bigint,
	"comment_id" bigint,
	"body" text NOT NULL,
	"erased_at" timestamp with time zone,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"decision_reason" text,
	CONSTRAINT "forum_appeals_member_check" CHECK (char_length("forum_appeals"."member_id") BETWEEN 1 AND 512),
	CONSTRAINT "forum_appeals_target_check" CHECK (("forum_appeals"."sanction_id" IS NULL) <> ("forum_appeals"."comment_id" IS NULL)),
	CONSTRAINT "forum_appeals_body_check" CHECK (char_length("forum_appeals"."body") <= 1000 AND (char_length("forum_appeals"."body") >= 1 OR "forum_appeals"."erased_at" IS NOT NULL)),
	CONSTRAINT "forum_appeals_status_check" CHECK ("forum_appeals"."status" IN ('open', 'accepted', 'rejected')),
	CONSTRAINT "forum_appeals_decided_check" CHECK (("forum_appeals"."status" = 'open') = ("forum_appeals"."decided_by" IS NULL) AND ("forum_appeals"."decided_by" IS NULL) = ("forum_appeals"."decided_at" IS NULL) AND ("forum_appeals"."decided_by" IS NULL) = ("forum_appeals"."decision_reason" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "forum_categories" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "forum_categories_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"position" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "forum_categories_slug_check" CHECK ("forum_categories"."slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length("forum_categories"."slug") BETWEEN 3 AND 60),
	CONSTRAINT "forum_categories_name_check" CHECK (char_length("forum_categories"."name") BETWEEN 1 AND 80)
);
--> statement-breakpoint
CREATE TABLE "forum_comments" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "forum_comments_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"topic_id" bigint NOT NULL,
	"author_id" text NOT NULL,
	"body" text NOT NULL,
	"state" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"visible_at" timestamp with time zone,
	"visible_seq" bigint,
	"approved_by" text,
	"approved_at" timestamp with time zone,
	"removed_by" text,
	"removed_at" timestamp with time zone,
	"removal_reason" text,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "forum_comments_state_check" CHECK ("forum_comments"."state" IN ('pending', 'visible', 'removed', 'deleted')),
	CONSTRAINT "forum_comments_body_check" CHECK (char_length("forum_comments"."body") <= 2000),
	CONSTRAINT "forum_comments_deleted_body_check" CHECK (("forum_comments"."state" = 'deleted') = ("forum_comments"."body" = '')),
	CONSTRAINT "forum_comments_deleted_at_check" CHECK (("forum_comments"."state" = 'deleted') = ("forum_comments"."deleted_at" IS NOT NULL)),
	CONSTRAINT "forum_comments_visible_check" CHECK ("forum_comments"."state" <> 'visible' OR "forum_comments"."visible_at" IS NOT NULL),
	CONSTRAINT "forum_comments_visible_seq_check" CHECK (("forum_comments"."visible_at" IS NULL) = ("forum_comments"."visible_seq" IS NULL)),
	CONSTRAINT "forum_comments_approved_check" CHECK (("forum_comments"."approved_by" IS NULL) = ("forum_comments"."approved_at" IS NULL)),
	CONSTRAINT "forum_comments_removed_check" CHECK (("forum_comments"."state" = 'removed') = ("forum_comments"."removed_by" IS NOT NULL AND "forum_comments"."removed_at" IS NOT NULL AND "forum_comments"."removal_reason" IS NOT NULL) AND ("forum_comments"."removed_by" IS NULL) = ("forum_comments"."removed_at" IS NULL) AND ("forum_comments"."removed_at" IS NULL) = ("forum_comments"."removal_reason" IS NULL)),
	CONSTRAINT "forum_comments_removal_reason_check" CHECK ("forum_comments"."removal_reason" IS NULL OR char_length("forum_comments"."removal_reason") BETWEEN 1 AND 500)
);
--> statement-breakpoint
CREATE TABLE "forum_likes" (
	"comment_id" bigint NOT NULL,
	"member_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "forum_likes_pk" PRIMARY KEY("comment_id","member_id")
);
--> statement-breakpoint
CREATE TABLE "forum_moderation_actions" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "forum_moderation_actions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"actor" text NOT NULL,
	"kind" text NOT NULL,
	"reason" text,
	"member_id" text,
	"comment_id" bigint,
	"topic_id" bigint,
	"sanction_id" bigint,
	"appeal_id" bigint,
	"report_id" bigint,
	"detail" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "forum_moderation_actions_actor_check" CHECK (char_length("forum_moderation_actions"."actor") BETWEEN 1 AND 256),
	CONSTRAINT "forum_moderation_actions_kind_check" CHECK ("forum_moderation_actions"."kind" IN ('category_create', 'category_edit', 'topic_create', 'topic_edit', 'topic_hide', 'topic_unhide', 'topic_lock', 'topic_unlock', 'comment_approve', 'comment_remove', 'comment_restore', 'report_dismiss', 'sanction_suspend', 'sanction_ban', 'sanction_lift', 'appeal_accept', 'appeal_reject')),
	CONSTRAINT "forum_moderation_actions_reason_check" CHECK ("forum_moderation_actions"."kind" IN ('category_create', 'category_edit', 'topic_create', 'topic_edit', 'comment_approve') OR coalesce(char_length(btrim("forum_moderation_actions"."reason")), 0) >= 1),
	CONSTRAINT "forum_moderation_actions_reason_length_check" CHECK ("forum_moderation_actions"."reason" IS NULL OR char_length("forum_moderation_actions"."reason") <= 500),
	CONSTRAINT "forum_moderation_actions_detail_check" CHECK ("forum_moderation_actions"."detail" - ARRAY['categoryId', 'topicId', 'commentId', 'sanctionId', 'appealId', 'reportIds', 'count', 'noop', 'decision', 'previousStatus', 'previousState', 'endsAt', 'fields', 'reasonLength'] = '{}'::jsonb)
);
--> statement-breakpoint
CREATE TABLE "forum_reports" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "forum_reports_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"comment_id" bigint NOT NULL,
	"reporter_id" text,
	"reason" text NOT NULL,
	"note" text,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"decision_reason" text,
	CONSTRAINT "forum_reports_reason_check" CHECK ("forum_reports"."reason" IN ('spam', 'abuse', 'off_topic', 'inappropriate', 'other')),
	CONSTRAINT "forum_reports_status_check" CHECK ("forum_reports"."status" IN ('open', 'dismissed', 'actioned')),
	CONSTRAINT "forum_reports_note_check" CHECK ("forum_reports"."note" IS NULL OR char_length("forum_reports"."note") <= 500),
	CONSTRAINT "forum_reports_decided_check" CHECK (("forum_reports"."status" = 'open') = ("forum_reports"."decided_by" IS NULL) AND ("forum_reports"."decided_by" IS NULL) = ("forum_reports"."decided_at" IS NULL) AND ("forum_reports"."decided_by" IS NULL) = ("forum_reports"."decision_reason" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "forum_sanctions" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "forum_sanctions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"member_id" text NOT NULL,
	"kind" text NOT NULL,
	"reason" text NOT NULL,
	"starts_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ends_at" timestamp with time zone,
	"issued_by" text NOT NULL,
	"lifted_at" timestamp with time zone,
	"lifted_by" text,
	"lift_reason" text,
	CONSTRAINT "forum_sanctions_kind_check" CHECK ("forum_sanctions"."kind" IN ('suspension', 'ban')),
	CONSTRAINT "forum_sanctions_member_check" CHECK (char_length("forum_sanctions"."member_id") BETWEEN 1 AND 512),
	CONSTRAINT "forum_sanctions_reason_check" CHECK (char_length("forum_sanctions"."reason") BETWEEN 1 AND 500),
	CONSTRAINT "forum_sanctions_issued_by_check" CHECK (char_length("forum_sanctions"."issued_by") BETWEEN 1 AND 256),
	CONSTRAINT "forum_sanctions_ends_check" CHECK (("forum_sanctions"."kind" = 'ban') = ("forum_sanctions"."ends_at" IS NULL) AND ("forum_sanctions"."ends_at" IS NULL OR "forum_sanctions"."ends_at" > "forum_sanctions"."starts_at")),
	CONSTRAINT "forum_sanctions_lifted_check" CHECK (("forum_sanctions"."lifted_at" IS NULL) = ("forum_sanctions"."lifted_by" IS NULL) AND ("forum_sanctions"."lifted_at" IS NULL) = ("forum_sanctions"."lift_reason" IS NULL)),
	CONSTRAINT "forum_sanctions_lift_reason_check" CHECK ("forum_sanctions"."lift_reason" IS NULL OR char_length("forum_sanctions"."lift_reason") BETWEEN 1 AND 500)
);
--> statement-breakpoint
CREATE TABLE "forum_topics" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "forum_topics_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"category_id" bigint NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"status" text DEFAULT 'published' NOT NULL,
	"locked_at" timestamp with time zone,
	"locked_by" text,
	"last_activity_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "forum_topics_slug_check" CHECK ("forum_topics"."slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length("forum_topics"."slug") BETWEEN 3 AND 60),
	CONSTRAINT "forum_topics_title_check" CHECK (char_length("forum_topics"."title") BETWEEN 3 AND 120),
	CONSTRAINT "forum_topics_body_check" CHECK (char_length("forum_topics"."body") BETWEEN 1 AND 20000),
	CONSTRAINT "forum_topics_status_check" CHECK ("forum_topics"."status" IN ('published', 'hidden')),
	CONSTRAINT "forum_topics_locked_check" CHECK (("forum_topics"."locked_at" IS NULL) = ("forum_topics"."locked_by" IS NULL)),
	CONSTRAINT "forum_topics_created_by_check" CHECK (char_length("forum_topics"."created_by") BETWEEN 1 AND 256)
);
--> statement-breakpoint
ALTER TABLE "admin_audit" DROP CONSTRAINT "admin_audit_action_check";--> statement-breakpoint
ALTER TABLE "forum_appeals" ADD CONSTRAINT "forum_appeals_sanction_id_forum_sanctions_id_fk" FOREIGN KEY ("sanction_id") REFERENCES "public"."forum_sanctions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forum_appeals" ADD CONSTRAINT "forum_appeals_comment_id_forum_comments_id_fk" FOREIGN KEY ("comment_id") REFERENCES "public"."forum_comments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forum_comments" ADD CONSTRAINT "forum_comments_topic_id_forum_topics_id_fk" FOREIGN KEY ("topic_id") REFERENCES "public"."forum_topics"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forum_comments" ADD CONSTRAINT "forum_comments_author_id_players_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."players"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forum_likes" ADD CONSTRAINT "forum_likes_comment_id_forum_comments_id_fk" FOREIGN KEY ("comment_id") REFERENCES "public"."forum_comments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forum_likes" ADD CONSTRAINT "forum_likes_member_id_players_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."players"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forum_reports" ADD CONSTRAINT "forum_reports_comment_id_forum_comments_id_fk" FOREIGN KEY ("comment_id") REFERENCES "public"."forum_comments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forum_reports" ADD CONSTRAINT "forum_reports_reporter_id_players_id_fk" FOREIGN KEY ("reporter_id") REFERENCES "public"."players"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forum_topics" ADD CONSTRAINT "forum_topics_category_id_forum_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."forum_categories"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "forum_appeals_sanction" ON "forum_appeals" USING btree ("sanction_id");--> statement-breakpoint
CREATE UNIQUE INDEX "forum_appeals_comment" ON "forum_appeals" USING btree ("comment_id");--> statement-breakpoint
CREATE INDEX "forum_appeals_open" ON "forum_appeals" USING btree ("created_at","id") WHERE "forum_appeals"."status" = 'open';--> statement-breakpoint
CREATE INDEX "forum_appeals_member" ON "forum_appeals" USING btree ("member_id","id" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "forum_categories_slug" ON "forum_categories" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "forum_comments_thread" ON "forum_comments" USING btree ("topic_id","visible_seq") WHERE "forum_comments"."visible_seq" IS NOT NULL AND "forum_comments"."state" IN ('visible', 'removed');--> statement-breakpoint
CREATE INDEX "forum_comments_visible_count" ON "forum_comments" USING btree ("topic_id") WHERE "forum_comments"."state" = 'visible';--> statement-breakpoint
CREATE INDEX "forum_comments_trusted" ON "forum_comments" USING btree ("author_id") WHERE "forum_comments"."approved_at" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "forum_comments_one_pending" ON "forum_comments" USING btree ("author_id") WHERE "forum_comments"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "forum_comments_queue" ON "forum_comments" USING btree ("created_at","id") WHERE "forum_comments"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "forum_comments_author" ON "forum_comments" USING btree ("author_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "forum_likes_member" ON "forum_likes" USING btree ("member_id","comment_id");--> statement-breakpoint
CREATE INDEX "forum_moderation_actions_member" ON "forum_moderation_actions" USING btree ("member_id","id" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "forum_reports_comment_reporter" ON "forum_reports" USING btree ("comment_id","reporter_id");--> statement-breakpoint
CREATE INDEX "forum_reports_open" ON "forum_reports" USING btree ("created_at","id") WHERE "forum_reports"."status" = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "forum_sanctions_one_ban" ON "forum_sanctions" USING btree ("member_id") WHERE "forum_sanctions"."kind" = 'ban' AND "forum_sanctions"."lifted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "forum_sanctions_member" ON "forum_sanctions" USING btree ("member_id","id" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "forum_topics_category_slug" ON "forum_topics" USING btree ("category_id","slug");--> statement-breakpoint
CREATE INDEX "forum_topics_activity" ON "forum_topics" USING btree ("category_id","last_activity_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "forum_topics"."status" = 'published';--> statement-breakpoint
ALTER TABLE "admin_audit" ADD CONSTRAINT "admin_audit_action_check" CHECK ("admin_audit"."action" IN ('content_import', 'content_publish', 'content_edit', 'content_retire', 'content_restore', 'role_request', 'role_approve', 'role_reject', 'role_grant', 'role_revoke', 'role_block', 'role_unblock', 'role_email_edit', 'media_upload', 'media_version', 'media_edit', 'media_publish', 'media_withdraw', 'content_media_link', 'media_rights', 'media_import', 'store_product_create', 'store_product_edit', 'store_product_retire', 'store_product_restore', 'editorial_create', 'editorial_save', 'content_prepare', 'release_create', 'release_activate', 'release_restore', 'media_review', 'role_self_activate', 'refresh_reuse', 'marketplace_import', 'marketplace_edit', 'rank_grant', 'pass_grant', 'store_refund', 'forum_action'));
--> statement-breakpoint
-- Hand edit (the 0027 and 0046 pattern; drizzle-kit does not model seeds or triggers, so the snapshot is unaffected).
-- The four client category names (docs/plans/community-forum.md F-13), our slugs, no descriptions (none supplied).
INSERT INTO "forum_categories" ("slug", "name", "position") VALUES
	('aircraft-identification', 'Aircraft Identification', 1),
	('aviation-photography', 'Aviation Photography', 2),
	('game-feedback-help', 'Game Feedback & Help', 3),
	('announcements', 'Announcements', 4)
ON CONFLICT ("slug") DO NOTHING;--> statement-breakpoint
-- forum_moderation_actions is append-only with no player foreign key, so append_only_refuse (always refuses) is the right function: it
-- survives account erasure and no cascade needs an exception (user ruling U-1).
-- Rollback note: before the first comment this migration can be undone by dropping the forum_* tables and narrowing admin_audit_action_check;
-- afterwards that destroys member content, so the rollback is FORUM_PARTICIPATION=off.
CREATE TRIGGER "forum_moderation_actions_append_only" BEFORE UPDATE OR DELETE ON "forum_moderation_actions" FOR EACH ROW EXECUTE FUNCTION "append_only_refuse"();--> statement-breakpoint
CREATE TRIGGER "forum_moderation_actions_no_truncate" BEFORE TRUNCATE ON "forum_moderation_actions" FOR EACH STATEMENT EXECUTE FUNCTION "append_only_refuse"();
