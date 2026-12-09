CREATE TABLE "store_ack_queue" (
	"store" text NOT NULL,
	"purchase_token" text NOT NULL,
	"product_id" text NOT NULL,
	"kind" text NOT NULL,
	"subscription" boolean NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "store_ack_queue_pk" PRIMARY KEY("store","purchase_token"),
	CONSTRAINT "store_ack_queue_store_check" CHECK ("store_ack_queue"."store" IN ('google')),
	CONSTRAINT "store_ack_queue_kind_check" CHECK ("store_ack_queue"."kind" IN ('hint_pack', 'first_class_pass', 'miles_pack')),
	CONSTRAINT "store_ack_queue_attempts_check" CHECK ("store_ack_queue"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "store_notifications" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "store_notifications_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"store" text NOT NULL,
	"notification_id" text NOT NULL,
	"type" text NOT NULL,
	"subtype" text,
	"outcome" text NOT NULL,
	"event_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	CONSTRAINT "store_notifications_store_check" CHECK ("store_notifications"."store" IN ('apple', 'google')),
	CONSTRAINT "store_notifications_id_check" CHECK (char_length("store_notifications"."notification_id") BETWEEN 1 AND 256),
	CONSTRAINT "store_notifications_type_check" CHECK (char_length("store_notifications"."type") BETWEEN 1 AND 64),
	CONSTRAINT "store_notifications_outcome_check" CHECK ("store_notifications"."outcome" IN ('applied', 'stale', 'ignored', 'unknown_ref', 'tombstoned')),
	CONSTRAINT "store_notifications_subtype_check" CHECK ("store_notifications"."subtype" IS NULL OR char_length("store_notifications"."subtype") BETWEEN 1 AND 64)
);
--> statement-breakpoint
CREATE TABLE "store_refunds" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "store_refunds_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"store" text NOT NULL,
	"transaction_ref" text NOT NULL,
	"player_id" text NOT NULL,
	"product_id" text NOT NULL,
	"kind" text NOT NULL,
	"granted" integer NOT NULL,
	"clawed" integer NOT NULL,
	"source" text NOT NULL,
	"refunded_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "store_refunds_store_check" CHECK ("store_refunds"."store" IN ('apple', 'google')),
	CONSTRAINT "store_refunds_kind_check" CHECK ("store_refunds"."kind" IN ('hint_pack', 'miles_pack')),
	CONSTRAINT "store_refunds_source_check" CHECK ("store_refunds"."source" IN ('apple_notification', 'google_rtdn', 'google_voided', 'apple_catchup')),
	CONSTRAINT "store_refunds_granted_check" CHECK ("store_refunds"."granted" > 0),
	CONSTRAINT "store_refunds_clawed_check" CHECK ("store_refunds"."clawed" >= 0 AND "store_refunds"."clawed" <= "store_refunds"."granted")
);
--> statement-breakpoint
CREATE TABLE "store_sweep_state" (
	"job" text PRIMARY KEY NOT NULL,
	"last_success_at" timestamp with time zone,
	"lease_until" timestamp with time zone,
	CONSTRAINT "store_sweep_state_job_check" CHECK (char_length("store_sweep_state"."job") BETWEEN 1 AND 64)
);
--> statement-breakpoint
ALTER TABLE "admin_audit" DROP CONSTRAINT "admin_audit_action_check";--> statement-breakpoint
ALTER TABLE "hint_ledger" DROP CONSTRAINT "hint_ledger_kind_check";--> statement-breakpoint
ALTER TABLE "miles_ledger" DROP CONSTRAINT "miles_ledger_kind_check";--> statement-breakpoint
ALTER TABLE "store_subscriptions" ADD COLUMN "period_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "store_subscriptions" ADD COLUMN "state_as_of" timestamp with time zone;--> statement-breakpoint
UPDATE "store_subscriptions" SET "period_expires_at" = "expires_at", "state_as_of" = "created_at";--> statement-breakpoint
ALTER TABLE "store_subscriptions" ALTER COLUMN "period_expires_at" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "store_subscriptions" ALTER COLUMN "state_as_of" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "store_refunds" ADD CONSTRAINT "store_refunds_player_id_players_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."players"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "store_ack_queue_due" ON "store_ack_queue" USING btree ("next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "store_notifications_store_id" ON "store_notifications" USING btree ("store","notification_id");--> statement-breakpoint
CREATE INDEX "store_notifications_received" ON "store_notifications" USING btree ("received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "store_refunds_store_ref" ON "store_refunds" USING btree ("store","transaction_ref");--> statement-breakpoint
CREATE INDEX "store_refunds_player" ON "store_refunds" USING btree ("player_id");--> statement-breakpoint
ALTER TABLE "admin_audit" ADD CONSTRAINT "admin_audit_action_check" CHECK ("admin_audit"."action" IN ('content_import', 'content_publish', 'content_edit', 'content_retire', 'content_restore', 'role_request', 'role_approve', 'role_reject', 'role_grant', 'role_revoke', 'role_block', 'role_unblock', 'role_email_edit', 'media_upload', 'media_version', 'media_edit', 'media_publish', 'media_withdraw', 'content_media_link', 'media_rights', 'media_import', 'store_product_create', 'store_product_edit', 'store_product_retire', 'store_product_restore', 'editorial_create', 'editorial_save', 'content_prepare', 'release_create', 'release_activate', 'release_restore', 'media_review', 'role_self_activate', 'refresh_reuse', 'marketplace_import', 'marketplace_edit', 'rank_grant', 'pass_grant', 'store_refund'));--> statement-breakpoint
ALTER TABLE "hint_ledger" ADD CONSTRAINT "hint_ledger_kind_check" CHECK ("hint_ledger"."kind" IN ('starter', 'hint_pack', 'round_spend', 'trip_grant', 'day_streak_grant', 'store_purchase', 'store_refund'));--> statement-breakpoint
ALTER TABLE "miles_ledger" ADD CONSTRAINT "miles_ledger_kind_check" CHECK ("miles_ledger"."kind" IN ('round_award', 'hint_pack', 'store_purchase', 'trip_bonus', 'store_refund'));

-- Hand edit: append-only triggers for store_refunds, LAST (0027 and 0038 pattern; drizzle-kit does not model triggers, so the snapshot is unaffected).
CREATE TRIGGER "store_refunds_append_only" BEFORE UPDATE OR DELETE ON "store_refunds" FOR EACH ROW EXECUTE FUNCTION "append_only_player_rows"();--> statement-breakpoint
CREATE TRIGGER "store_refunds_no_truncate" BEFORE TRUNCATE ON "store_refunds" FOR EACH STATEMENT EXECUTE FUNCTION "append_only_refuse"();
