CREATE TABLE "media_blob_deletions" (
	"key" text PRIMARY KEY NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	CONSTRAINT "media_blob_deletions_last_error_check" CHECK ("media_blob_deletions"."last_error" IS NULL OR length("media_blob_deletions"."last_error") <= 500)
);
--> statement-breakpoint
CREATE TABLE "media_erasures" (
	"media_id" bigint PRIMARY KEY NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"erased_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "admin_audit" DROP CONSTRAINT "admin_audit_action_check";--> statement-breakpoint
CREATE INDEX "media_blob_deletions_due" ON "media_blob_deletions" USING btree ("due_at");--> statement-breakpoint
CREATE INDEX "media_erasures_due" ON "media_erasures" USING btree ("requested_at") WHERE "media_erasures"."erased_at" IS NULL;--> statement-breakpoint
ALTER TABLE "admin_audit" ADD CONSTRAINT "admin_audit_action_check" CHECK ("admin_audit"."action" IN ('content_import', 'content_publish', 'content_edit', 'content_retire', 'content_restore', 'role_request', 'role_approve', 'role_reject', 'role_grant', 'role_revoke', 'role_block', 'role_unblock', 'role_email_edit', 'media_upload', 'media_version', 'media_edit', 'media_publish', 'media_withdraw', 'content_media_link', 'media_rights', 'media_import', 'store_product_create', 'store_product_edit', 'store_product_retire', 'store_product_restore', 'editorial_create', 'editorial_save', 'content_prepare', 'release_create', 'release_activate', 'release_restore', 'media_review', 'role_self_activate', 'refresh_reuse', 'marketplace_import', 'marketplace_edit', 'rank_grant', 'pass_grant', 'store_refund', 'forum_action', 'account_media_erasure'));