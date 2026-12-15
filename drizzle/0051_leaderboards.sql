CREATE TABLE "leaderboard_entries" (
	"player_id" text PRIMARY KEY NOT NULL,
	"status_points" integer NOT NULL,
	"sort_callsign" text NOT NULL,
	"rank" text NOT NULL,
	"position" integer NOT NULL,
	"rank_position" integer NOT NULL,
	CONSTRAINT "leaderboard_entries_rank_check" CHECK ("leaderboard_entries"."rank" IN ('trainee', 'first-officer', 'captain', 'check-airman', 'chief-pilot')),
	CONSTRAINT "leaderboard_entries_position_check" CHECK ("leaderboard_entries"."position" >= 1 AND "leaderboard_entries"."rank_position" >= 1 AND "leaderboard_entries"."status_points" >= 0)
);
--> statement-breakpoint
CREATE TABLE "leaderboard_state" (
	"id" integer PRIMARY KEY NOT NULL,
	"refreshed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "leaderboard_state_one_row_check" CHECK ("leaderboard_state"."id" = 1)
);
--> statement-breakpoint
CREATE INDEX "leaderboard_entries_global" ON "leaderboard_entries" USING btree ("status_points" DESC NULLS LAST,"sort_callsign" COLLATE "C");--> statement-breakpoint
CREATE INDEX "leaderboard_entries_rank" ON "leaderboard_entries" USING btree ("rank","status_points" DESC NULLS LAST,"sort_callsign" COLLATE "C");