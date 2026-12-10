CREATE TABLE "ad_reward_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ad_reward_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"network" text DEFAULT 'levelplay' NOT NULL,
	"event_id" text NOT NULL,
	"player_id" text,
	"local_date" date,
	"outcome" text NOT NULL,
	"event_time" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ad_reward_events_outcome_check" CHECK ("ad_reward_events"."outcome" IN ('granted', 'capped', 'orphan')),
	CONSTRAINT "ad_reward_events_event_id_check" CHECK ("ad_reward_events"."event_id" ~ '^[A-Za-z0-9_-]{1,64}$')
);
--> statement-breakpoint
ALTER TABLE "hint_ledger" DROP CONSTRAINT "hint_ledger_kind_check";--> statement-breakpoint
ALTER TABLE "ad_reward_events" ADD CONSTRAINT "ad_reward_events_player_id_players_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."players"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ad_reward_events_network_event" ON "ad_reward_events" USING btree ("network","event_id");--> statement-breakpoint
CREATE INDEX "ad_reward_events_granted_day" ON "ad_reward_events" USING btree ("player_id","local_date") WHERE "ad_reward_events"."outcome" = 'granted';--> statement-breakpoint
CREATE INDEX "ad_reward_events_granted_time" ON "ad_reward_events" USING btree ("player_id","event_time") WHERE "ad_reward_events"."outcome" = 'granted';--> statement-breakpoint
CREATE INDEX "ad_reward_events_received" ON "ad_reward_events" USING btree ("received_at");--> statement-breakpoint
CREATE INDEX "trips_player_opened" ON "trips" USING btree ("player_id","opened_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "hint_ledger" ADD CONSTRAINT "hint_ledger_kind_check" CHECK ("hint_ledger"."kind" IN ('starter', 'hint_pack', 'round_spend', 'trip_grant', 'day_streak_grant', 'member_day_grant', 'ad_reward', 'store_purchase', 'store_refund'));--> statement-breakpoint
-- Hand edit (the 0027 pattern; drizzle-kit does not model triggers, so the snapshot is unaffected): ad_reward_events is append-only. The
-- existing append_only_player_rows() refuses every UPDATE and every direct DELETE (including an orphan row with a NULL player_id, which
-- can never be a cascade), and allows the DELETE that is the ON DELETE CASCADE of an erased player (user ruling R4).
-- Rollback note: this migration cannot be reversed once the first reward is granted (the hint_ledger CHECK would refuse the older list);
-- the rollback is LEVELPLAY_REWARDS=off.
CREATE TRIGGER "ad_reward_events_append_only" BEFORE UPDATE OR DELETE ON "ad_reward_events" FOR EACH ROW EXECUTE FUNCTION "append_only_player_rows"();--> statement-breakpoint
CREATE TRIGGER "ad_reward_events_no_truncate" BEFORE TRUNCATE ON "ad_reward_events" FOR EACH STATEMENT EXECUTE FUNCTION "append_only_refuse"();
