import { sql } from "drizzle-orm";
import { aircraftSearchSql } from "../content/editorial/editorial-search-sql.js";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSequence,
  pgTable,
  primaryKey,
  uuid,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type {
  AccountRole,
  AdRewardOutcome,
  AdminAuditAction,
  AdminRefreshFamilyState,
  AdminRefreshRevokeReason,
  AdminRefreshTokenState,
  StoredDocumentName,
  ContentSource,
  ContentStatus,
  DeckFormat,
  EditorialKind,
  ForumActionKind,
  ForumAppealStatus,
  ForumCommentState,
  ForumReportReason,
  ForumReportStatus,
  ForumSanctionKind,
  ForumTopicStatus,
  PrepStage,
  EditorialStatus,
  ReleaseActivationKind,
  ReleaseDealRule,
  ReleaseFlightKind,
  MarketplaceRetailer,
  MediaContentType,
  MediaLicenceWaiver,
  MediaRightsStatement,
  MediaReviewDecision,
  MediaState,
  MediaUploadOperation,
  RoleState,
  RoundCompletion,
  RoundStatus,
  StoreEnvironment,
  StoreName,
  StorePassPeriod,
  StoreProductKind,
  StoreProductStatus,
  StoreClaimKind,
  StoreRefundKind,
  StoreNotificationOutcome,
  StoreRefundSource,
  StoreSubscriptionStatus,
  TripOutcome,
  TripStatus,
  UgsLinkEventKind,
} from "./enums.js";

/**
 * Player progress. One row per server principal: firebase:<project>:<uid>.
 * No email or display name is stored here (see README.md). The Callsign (a public name tag, not a credential) is, from migration
 * 0033 (docs/plans/guest-callsign.md C1); it is a profile field: writing it bumps neither `version` nor `logbook_version`.
 * Timestamps are timestamptz; the API converts to ISO strings at the edge.
 */

const RANK_LIST = sql`('trainee', 'first-officer', 'captain', 'check-airman', 'chief-pilot')`;

const MODULE_LIST = sql`('airport-spotter', 'atc-match', 'call-sign-match', 'identifier',
  'aircraft-identifier-military', 'code-search', 'runway-identifier', 'tail-identifier')`;

export const players = pgTable(
  "players",
  {
    id: text("id").primaryKey(),
    statusPoints: integer("status_points").notNull().default(0),
    miles: integer("miles").notNull().default(0),
    // Co-Pilot hint balance. Created with STARTER_HINTS by PUT /v1/me (the column default is only a floor).
    hints: integer("hints").notNull().default(0),
    perfectStreak: integer("perfect_streak").notNull().default(0),
    // NULL means "fly at Certified Rank" and follows promotions. A value is a dialled-down Active Rank.
    activeRank: text("active_rank"),
    // Set only by a future verified store purchase. Never client-writable.
    firstClassUntil: timestamp("first_class_until", { withTimezone: true }),
    // Bumped on every STORED progress change (PlayerBalance owns the bump). It orders stored changes; evaluatedAt (database
    // clock) orders time-derived views at one version, e.g. lazy Trip expiry. Game rule: order by (version, evaluatedAt).
    version: integer("version").notNull().default(1),
    // Freshness of GET /v1/me/logbook (T5; user ruling 2026-10-29): bumped by PlayerBalance.update, in the same UPDATE, by
    // exactly the writes that change what the Logbook returns (a banked Round, a completed segment). It is NOT `version`:
    // a completion that pays no hint and resets no streak changes the Logbook but not Progress. Never client-visible
    // except inside the Logbook ETag and `Logbook.version`.
    logbookVersion: integer("logbook_version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    // Set (database clock) when a Firebase Anonymous guest's PUT /v1/me created the row; cleared by the first PUT /v1/me with an
    // account token after the guest linked (same uid). No version bump either way (plan G2). For operations only.
    anonymousSince: timestamp("anonymous_since", { withTimezone: true }),
    // Upper-case A-Z/0-9, 3-16 (Unity CallsignRules), so the unique index is case-insensitive by construction. Freed when the
    // player is deleted; kept across a guest link (same principal). Written only by CallsignService.
    callsign: text("callsign"),
    // When the current Callsign was claimed (database clock). NULL exactly when callsign is.
    callsignClaimedAt: timestamp("callsign_claimed_at", { withTimezone: true }),
    // When the player last CHANGED an existing Callsign (database clock); NULL until the first change. The first change is free, later
    // ones need 30 days since this instant (ASSUMPTION, plan C1). A first claim is not a change; deleting the player resets it all.
    callsignChangedAt: timestamp("callsign_changed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("players_callsign_unique").on(t.callsign),
    // Staff prefix search (T14, migration 0042): C collation so `LIKE 'ABC%'` and the keyset order use the index on any database locale.
    index("players_callsign_prefix").using("btree", sql`${t.callsign} COLLATE "C"`).where(sql`${t.callsign} IS NOT NULL`),
    check("players_callsign_check", sql`${t.callsign} IS NULL OR ${t.callsign} ~ '^[A-Z0-9]{3,16}$'`),
    check("players_callsign_claimed_at_check", sql`(${t.callsign} IS NULL) = (${t.callsignClaimedAt} IS NULL)`),
    check("players_callsign_changed_at_check", sql`${t.callsignChangedAt} IS NULL OR ${t.callsign} IS NOT NULL`),
    check("players_status_points_check", sql`${t.statusPoints} >= 0`),
    check("players_logbook_version_check", sql`${t.logbookVersion} >= 1`),
    check("players_miles_check", sql`${t.miles} >= 0`),
    check("players_hints_check", sql`${t.hints} >= 0`),
    check("players_perfect_streak_check", sql`${t.perfectStreak} >= 0`),
    check("players_active_rank_check", sql`${t.activeRank} IS NULL OR ${t.activeRank} IN ${RANK_LIST}`),
    check("players_version_check", sql`${t.version} >= 1`),
  ],
);

/**
 * A server-issued Flight Segment (Unity "Trip"): ten Rounds of one module. Module, Active Rank and Pleasure Cruise are
 * snapshotted at open for the whole segment. One open segment per player. `idempotency_key` is the open request's
 * Idempotency-Key (U14): the same key replays the segment it opened. The result columns (outcome ... catalog_version)
 * are written at completion (slice T3, trip-completion.ts). Written only inside PlayerBalance.update (lock order: player, trip, Round).
 */
export const trips = pgTable(
  "trips",
  {
    id: uuid("id").primaryKey(),
    playerId: text("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    idempotencyKey: text("idempotency_key").notNull(),
    module: text("module").notNull(),
    rank: text("rank").notNull(),
    pleasureCruise: boolean("pleasure_cruise").notNull(),
    status: text("status").$type<TripStatus>().notNull().default("open"),
    flightCount: integer("flight_count").notNull().default(10),
    roundsBanked: integer("rounds_banked").notNull().default(0),
    localDate: date("local_date", { mode: "string" }).notNull(),
    utcOffsetMinutes: integer("utc_offset_minutes").notNull(),
    contentVersion: text("content_version").notNull(),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull(),
    // 30 minutes after the last activity (open, Round issue, Round result). Expiry is lazy: there is no sweeper.
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    outcome: text("outcome").$type<TripOutcome>(),
    correct: integer("correct"),
    hintUsed: boolean("hint_used"),
    bestStreak: integer("best_streak"),
    miles: integer("miles"),
    statusPoints: integer("status_points"),
    // The perfect-Trip set bonus (migration 0043, T30), written at completion; 0/0 = none (and every older Trip). `statusPoints` and
    // `miles` above stay Rounds-only, so a Round-only reconciliation still holds: SUM(sp_awarded) + SUM(bonus_status_points).
    bonusStatusPoints: integer("bonus_status_points").notNull().default(0),
    bonusMiles: integer("bonus_miles").notNull().default(0),
    // This open paid the First Class Pass day hint (migration 0045, T31), so a replay of the open reports the same grant.
    memberDayGrant: boolean("member_day_grant").notNull().default(false),
    goAround: boolean("go_around"),
    nightTrip: boolean("night_trip"),
    completionLocalDate: date("completion_local_date", { mode: "string" }),
    catalogVersion: integer("catalog_version"),
  },
  (t) => [
    uniqueIndex("trips_idempotency").on(t.playerId, t.idempotencyKey),
    // At most one open segment per player, enforced by the database.
    uniqueIndex("trips_one_open_per_player").on(t.playerId).where(sql`${t.status} = 'open'`),
    index("trips_player_completed").on(t.playerId, t.closedAt).where(sql`${t.status} = 'completed'`),
    // Migration 0046 (T32): the last Trip's offset for the rewarded-ad day, newest first.
    index("trips_player_opened").on(t.playerId, t.openedAt.desc()),
    check("trips_module_check", sql`${t.module} IN ${MODULE_LIST}`),
    check("trips_rank_check", sql`${t.rank} IN ${RANK_LIST}`),
    check("trips_status_check", sql`${t.status} IN ('open', 'completed', 'abandoned')`),
    check("trips_idempotency_key_check", sql`${t.idempotencyKey} ~ '^[A-Za-z0-9_-]{1,128}$'`),
    check("trips_flight_count_check", sql`${t.flightCount} = 10`),
    check("trips_rounds_banked_check", sql`${t.roundsBanked} BETWEEN 0 AND 10`),
    check("trips_utc_offset_check", sql`${t.utcOffsetMinutes} BETWEEN -720 AND 840`),
    check("trips_content_version_check", sql`length(${t.contentVersion}) BETWEEN 1 AND 64`),
    check("trips_expires_after_open_check", sql`${t.expiresAt} > ${t.openedAt}`),
    check("trips_closed_at_check", sql`(${t.status} <> 'open') = (${t.closedAt} IS NOT NULL)`),
    check("trips_outcome_check", sql`${t.outcome} IS NULL OR ${t.outcome} IN ('all_correct', 'not_all_correct')`),
    check("trips_correct_check", sql`${t.correct} IS NULL OR ${t.correct} BETWEEN 0 AND 10`),
    check("trips_best_streak_check", sql`${t.bestStreak} IS NULL OR ${t.bestStreak} BETWEEN 0 AND 10`),
    check("trips_miles_check", sql`${t.miles} IS NULL OR ${t.miles} >= 0`),
    check("trips_status_points_check", sql`${t.statusPoints} IS NULL OR ${t.statusPoints} >= 0`),
    check("trips_bonus_status_points_check", sql`${t.bonusStatusPoints} >= 0`),
    check("trips_bonus_miles_check", sql`${t.bonusMiles} >= 0`),
    check(
      "trips_completed_check",
      sql`${t.status} <> 'completed' OR (${t.roundsBanked} = 10 AND ${t.outcome} IS NOT NULL)`,
    ),
    // Migration 0027 adds this NOT VALID (by hand; drizzle cannot emit it): a completed segment has every result column set
    // (`completeFullTrip` writes them all). Older rows are exempt; never VALIDATE it while legacy rows remain.
    check(
      "trips_completed_result_check",
      sql`${t.status} <> 'completed' OR (${t.correct} IS NOT NULL AND ${t.hintUsed} IS NOT NULL AND ${t.bestStreak} IS NOT NULL AND ${t.miles} IS NOT NULL AND ${t.statusPoints} IS NOT NULL AND ${t.goAround} IS NOT NULL AND ${t.nightTrip} IS NOT NULL AND ${t.completionLocalDate} IS NOT NULL AND ${t.catalogVersion} IS NOT NULL)`,
    ),
  ],
);

/**
 * The ten boards a Trip was dealt (Code Search, `grid.v1`; migration 0030, docs/plans/code-search.md section G). One row per dealt
 * Trip, written with the Trip, never updated (trigger; deletes only by the Trip's cascade). Element: `{ itemId, itemVersion, board }`
 * with `board` the wire board. A Trip with no row is in client mode. Kept apart from `trips` so lockTrip and the Logbook never read it.
 */
export const tripDecks = pgTable(
  "trip_decks",
  {
    tripId: uuid("trip_id")
      .primaryKey()
      .references(() => trips.id, { onDelete: "cascade" }),
    format: text("format").$type<DeckFormat>().notNull(),
    deck: jsonb("deck").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    check("trip_decks_format_check", sql`${t.format} IN ('grid.v1', 'choice.v1', 'matching.v1')`),
    check("trip_decks_deck_check", sql`jsonb_typeof(${t.deck}) = 'array' AND jsonb_array_length(${t.deck}) = 10`),
  ],
);

/**
 * A server-issued, single-use Round. Rank and Pleasure Cruise are snapshotted at issue.
 * Starting a Round abandons the player's other open Rounds; completed Rounds are never abandoned.
 */
export const rounds = pgTable(
  "rounds",
  {
    id: text("id").primaryKey(),
    playerId: text("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    module: text("module").notNull(),
    rank: text("rank").notNull(),
    pleasureCruise: boolean("pleasure_cruise").notNull(),
    status: text("status").$type<RoundStatus>().notNull().default("open"),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    completionId: text("completion_id"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    // Migration 0027: when the Round was abandoned, `LEAST(abandon time, expires_at)` (the same close time `abandonTrip` uses).
    // NULL for every other status; NULL also on Rounds abandoned before 0027 (the NOT VALID CHECK exempts them).
    abandonedAt: timestamp("abandoned_at", { withTimezone: true }),
    finished: boolean("finished"),
    errorCount: integer("error_count"),
    // What the client reported (OR-ed with hintUsed at submit); NULL until the result arrives.
    usedHint: boolean("used_hint"),
    // Set by POST /v1/rounds/:roundId/hint when a hint was paid for. A paid hint cannot be hidden at submit.
    hintUsed: boolean("hint_used").notNull().default(false),
    timeRemaining: doublePrecision("time_remaining"),
    completion: text("completion").$type<RoundCompletion>(),
    speedBonus: boolean("speed_bonus"),
    streakMiles: integer("streak_miles"),
    firstClassPass: boolean("first_class_pass"),
    spAwarded: integer("sp_awarded"),
    milesAwarded: integer("miles_awarded"),
    // Certified Rank before and after this Round, set only when it promoted the player, so a replay
    // reports the same promotion.
    promotedFrom: text("promoted_from"),
    promotedTo: text("promoted_to"),
    // Flight Segment membership (T2). NULL only for pre-segment dev rows; every new Round has both.
    tripId: uuid("trip_id").references(() => trips.id, { onDelete: "cascade" }),
    flightNumber: integer("flight_number"),
    // Flight facts reported with the result (T2): the wire `aircraftKey` (commercial family or Military item id), the
    // Card key the server derived from it (null for modules without Cards), time-to-answer and answers submitted.
    aircraftKey: text("aircraft_key"),
    cardKey: text("card_key"),
    answerMs: integer("answer_ms"),
    attempts: integer("attempts"),
    // The Round's local day (server time of the result + the segment's offset); set when banked.
    localDate: date("local_date", { mode: "string" }),
    // This Round's result began the 7th consecutive local day and granted the day_streak_grant hint (for replays).
    dayStreakGrant: boolean("day_streak_grant").notNull().default(false),
  },
  (t) => [
    index("rounds_player").on(t.playerId, t.issuedAt),
    index("rounds_trip").on(t.tripId),
    uniqueIndex("rounds_trip_flight_banked").on(t.tripId, t.flightNumber).where(sql`${t.status} = 'completed'`),
    check("rounds_flight_number_check", sql`${t.flightNumber} IS NULL OR ${t.flightNumber} BETWEEN 1 AND 10`),
    check("rounds_trip_flight_check", sql`(${t.tripId} IS NULL) = (${t.flightNumber} IS NULL)`),
    check("rounds_answer_ms_check", sql`${t.answerMs} IS NULL OR ${t.answerMs} BETWEEN 0 AND 1800000`),
    check("rounds_attempts_check", sql`${t.attempts} IS NULL OR ${t.attempts} >= 0`),
    // At most one in-flight Round per player, enforced by the database, not just by issueRound.
    uniqueIndex("rounds_one_open_per_player").on(t.playerId).where(sql`${t.status} = 'open'`),
    check(
      "rounds_module_check",
      sql`${t.module} IN ('airport-spotter', 'atc-match', 'call-sign-match', 'identifier',
        'aircraft-identifier-military', 'code-search', 'runway-identifier', 'tail-identifier')`,
    ),
    check("rounds_rank_check", sql`${t.rank} IN ${RANK_LIST}`),
    check("rounds_status_check", sql`${t.status} IN ('open', 'completed', 'abandoned')`),
    check(
      "rounds_completion_check",
      sql`${t.completion} IS NULL OR ${t.completion} IN ('perfect', 'standard', 'unfinished')`,
    ),
    check(
      "rounds_promoted_from_check",
      sql`${t.promotedFrom} IS NULL OR ${t.promotedFrom} IN ${RANK_LIST}`,
    ),
    check("rounds_promoted_to_check", sql`${t.promotedTo} IS NULL OR ${t.promotedTo} IN ${RANK_LIST}`),
    check("rounds_error_count_check", sql`${t.errorCount} IS NULL OR ${t.errorCount} >= 0`),
    check(
      "rounds_time_remaining_check",
      sql`${t.timeRemaining} IS NULL OR ${t.timeRemaining} BETWEEN 0 AND 1`,
    ),
    check("rounds_sp_awarded_check", sql`${t.spAwarded} IS NULL OR ${t.spAwarded} >= 0`),
    check("rounds_miles_awarded_check", sql`${t.milesAwarded} IS NULL OR ${t.milesAwarded} >= 0`),
    check("rounds_streak_miles_check", sql`${t.streakMiles} IS NULL OR ${t.streakMiles} >= 0`),
    check("rounds_expires_after_issue_check", sql`${t.expiresAt} > ${t.issuedAt}`),
    check(
      "rounds_completed_has_award_check",
      sql`${t.status} <> 'completed'
        OR (${t.completionId} IS NOT NULL AND ${t.spAwarded} IS NOT NULL AND ${t.milesAwarded} IS NOT NULL)`,
    ),
    // Migration 0027 adds both NOT VALID (by hand; drizzle cannot emit it): rounds abandoned or completed before 0027 are exempt
    // and are never updated again. Never VALIDATE them while legacy rows remain.
    check("rounds_abandoned_at_check", sql`(${t.status} = 'abandoned') = (${t.abandonedAt} IS NOT NULL)`),
    check("rounds_completed_at_check", sql`${t.status} <> 'completed' OR (${t.completedAt} IS NOT NULL AND ${t.localDate} IS NOT NULL)`),
  ],
);

/**
 * Append-only Miles ledger (migration 0027 triggers refuse UPDATE, TRUNCATE and any DELETE except the `players` cascade of an account
 * deletion; they guard against bugs only, the owning database role could disable them). players.miles = SUM(delta) per player. UNIQUE (player_id, kind, ref) is the
 * idempotency key: a Round pays once (ref = roundId), a hint pack bills once per Idempotency-Key.
 */
export const milesLedger = pgTable(
  "miles_ledger",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    playerId: text("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    delta: integer("delta").notNull(),
    kind: text("kind").notNull(),
    ref: text("ref").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("miles_ledger_idempotency").on(t.playerId, t.kind, t.ref),
    index("miles_ledger_player_time").on(t.playerId, t.createdAt),
    check("miles_ledger_delta_check", sql`${t.delta} <> 0`),
    check("miles_ledger_kind_check", sql`${t.kind} IN ('round_award', 'hint_pack', 'store_purchase', 'trip_bonus', 'store_refund')`),
  ],
);

/** Append-only hint ledger, same shape and same 0027 triggers as the Miles one. players.hints = SUM(delta) per player. */
export const hintLedger = pgTable(
  "hint_ledger",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    playerId: text("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    delta: integer("delta").notNull(),
    kind: text("kind").notNull(),
    ref: text("ref").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("hint_ledger_idempotency").on(t.playerId, t.kind, t.ref),
    index("hint_ledger_player_time").on(t.playerId, t.createdAt),
    check("hint_ledger_delta_check", sql`${t.delta} <> 0`),
    check(
      "hint_ledger_kind_check",
      sql`${t.kind} IN ('starter', 'hint_pack', 'round_spend', 'trip_grant', 'day_streak_grant', 'member_day_grant', 'ad_reward', 'store_purchase', 'store_refund')`,
    ),
  ],
);

/**
 * One staff xlsx import (Phase 5.0). The original file lives in blob storage under blob_key; this row is the
 * receipt. UNIQUE (module, sha256) is the idempotency key: identical bytes replay the earlier result.
 */
export const contentImports = pgTable(
  "content_imports",
  {
    id: text("id").primaryKey(),
    module: text("module").notNull(),
    fileName: text("file_name").notNull(),
    sha256: text("sha256").notNull(),
    byteSize: integer("byte_size").notNull(),
    blobKey: text("blob_key").notNull(),
    created: integer("created").notNull(),
    updated: integer("updated").notNull(),
    unchanged: integer("unchanged").notNull(),
    // Items a client-sheet import retired because the file no longer lists them.
    retired: integer("retired").notNull().default(0),
    importedBy: text("imported_by").notNull(),
    // The FIRST import of this file (written once, never rewritten from migration 0027 on).
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    // The latest apply of this receipt (a replay of identical bytes refreshes it with the counts), and who applied it. 0027 backfilled
    // both from created_at / imported_by, which were already rewritten on every replay.
    lastAppliedAt: timestamp("last_applied_at", { withTimezone: true }).notNull(),
    lastAppliedBy: text("last_applied_by").notNull(),
  },
  (t) => [
    uniqueIndex("content_imports_module_sha256").on(t.module, t.sha256),
    check("content_imports_module_check", sql`${t.module} IN ${MODULE_LIST}`),
    check("content_imports_sha256_check", sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check("content_imports_byte_size_check", sql`${t.byteSize} > 0`),
    check("content_imports_counts_check", sql`${t.created} >= 0 AND ${t.updated} >= 0 AND ${t.unchanged} >= 0 AND ${t.retired} >= 0`),
  ],
);

/**
 * Media pipeline (docs/plans/media-pipeline.md, ADR-0001). One row per image; the bytes live in Bunny Storage under a key
 * derived from the version's sha256 and content type (not stored). `revision` is the optimistic fence for every write
 * (licence, state, new version). `draft_version` is the latest upload; `published_version` is what players and releases see and
 * stays live until an admin publishes a change (user 2026-11-03). `state = 'published'` exactly while `published_version` is set.
 * No foreign key from here to media_versions (it would be circular): the service keeps both pointers on existing versions,
 * and a test checks it. Media is deleted only by the account-erasure sweep (media_erasures), never by a route. Timestamps come from the database clock (src/database/clock.ts): no default.
 * Rendered `med-<id>` in the API.
 */
export const mediaItems = pgTable(
  "media_items",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    // The uploader's principal (firebase:<projectId>:<uid>), from the verified token.
    owner: text("owner").notNull(),
    state: text("state").$type<MediaState>().notNull(),
    revision: integer("revision").notNull().default(1),
    draftVersion: integer("draft_version").notNull(),
    publishedVersion: integer("published_version"),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    // The staff review decision (docs/plans/media-review-feedback.md R1): all five set or all five null. Only the current reason is kept.
    reviewDecision: text("review_decision").$type<MediaReviewDecision>(),
    reviewReason: text("review_reason"),
    reviewVersion: integer("review_version"),
    reviewDecidedBy: text("review_decided_by"),
    reviewDecidedAt: timestamp("review_decided_at", { withTimezone: true }),
  },
  (t) => [
    index("media_items_owner_id").on(t.owner, t.id.desc()),
    index("media_items_state_id").on(t.state, t.id.desc()),
    check("media_items_owner_check", sql`length(${t.owner}) BETWEEN 1 AND 256`),
    check("media_items_state_check", sql`${t.state} IN ('unverified', 'published', 'withdrawn')`),
    check("media_items_revision_check", sql`${t.revision} >= 1`),
    check("media_items_draft_version_check", sql`${t.draftVersion} >= 1`),
    check(
      "media_items_published_version_check",
      sql`${t.publishedVersion} IS NULL OR ${t.publishedVersion} BETWEEN 1 AND ${t.draftVersion}`,
    ),
    check("media_items_published_state_check", sql`(${t.state} = 'published') = (${t.publishedVersion} IS NOT NULL)`),
    check("media_items_created_by_check", sql`length(${t.createdBy}) BETWEEN 1 AND 256`),
    check("media_items_updated_by_check", sql`length(${t.updatedBy}) BETWEEN 1 AND 256`),
    check("media_items_review_decision_check", sql`${t.reviewDecision} IN ('changes_requested', 'declined')`),
    check("media_items_review_reason_check", sql`${t.reviewReason} IS NULL OR length(${t.reviewReason}) BETWEEN 1 AND 500`),
    check("media_items_review_decided_by_check", sql`${t.reviewDecidedBy} IS NULL OR length(${t.reviewDecidedBy}) BETWEEN 1 AND 256`),
    check(
      "media_items_review_all_or_none_check",
      sql`num_nulls(${t.reviewDecision}, ${t.reviewReason}, ${t.reviewVersion}, ${t.reviewDecidedBy}, ${t.reviewDecidedAt}) IN (0, 5)`,
    ),
    check("media_items_review_version_check", sql`${t.reviewVersion} BETWEEN 1 AND ${t.draftVersion}`),
    check(
      "media_items_review_pending_check",
      sql`${t.reviewVersion} IS NULL OR ${t.publishedVersion} IS NULL OR ${t.reviewVersion} > ${t.publishedVersion}`,
    ),
    check("media_items_review_declined_check", sql`${t.reviewDecision} IS DISTINCT FROM 'declined' OR ${t.state} = 'unverified'`),
  ],
);

/**
 * One uploaded file of a media item, with the licence that applies to it (so a published credit is frozen with its file).
 * `published_at` is stamped by the publish step on the version that goes live; the publishable CHECK makes the database
 * refuse a published version without a licence name and, when credit is required, a credit name. Licence fields are
 * nullable while the version is still a draft.
 */
export const mediaVersions = pgTable(
  "media_versions",
  {
    mediaId: bigint("media_id", { mode: "number" })
      .notNull()
      .references(() => mediaItems.id),
    version: integer("version").notNull(),
    sha256: text("sha256").notNull(),
    contentType: text("content_type").$type<MediaContentType>().notNull(),
    byteSize: integer("byte_size").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    creditName: text("credit_name"),
    creditRequired: boolean("credit_required").notNull(),
    licenceName: text("licence_name"),
    // Set only on a published version that went live with no licence name, under the dev-demo switch (DEV_DEMO_WAIVER,
    // docs/plans/dev-licence-waiver.md, migration 0026). Never in the API; the audit detail `licenceWaived` says the same.
    licenceWaiver: text("licence_waiver").$type<MediaLicenceWaiver>(),
    licenceUrl: text("licence_url"),
    sourceUrl: text("source_url"),
    attributionText: text("attribution_text"),
    // The photographer's rights statement for this file (docs/plans/media-rights-and-public.md): all three set or all null. Null
    // only on rows from before migration 0019. Staff-only: never part of an ImageRef.
    rightsStatement: text("rights_statement").$type<MediaRightsStatement>(),
    rightsStatedBy: text("rights_stated_by"),
    rightsStatedAt: timestamp("rights_stated_at", { withTimezone: true }),
    // Staff-only photo description (1-2000 characters, newlines allowed).
    description: text("description"),
    // Photo title (1-200 characters), per file version like the description; required on a v2 version (migration 0028).
    title: text("title"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    // Migration 0027: the last change to the row and who made it (insert, draft edit, rights statement). A published version is
    // frozen by a trigger from 0027 on (no UPDATE, no DELETE, no TRUNCATE), so for it these say when it went live and who published it.
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    updatedBy: text("updated_by").notNull(),
  },
  (t) => [
    primaryKey({ name: "media_versions_pk", columns: [t.mediaId, t.version] }),
    index("media_versions_sha256").on(t.sha256),
    check("media_versions_version_check", sql`${t.version} >= 1`),
    check("media_versions_sha256_check", sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check("media_versions_content_type_check", sql`${t.contentType} IN ('image/jpeg', 'image/png')`),
    check("media_versions_byte_size_check", sql`${t.byteSize} BETWEEN 1 AND 5242880`),
    check("media_versions_width_check", sql`${t.width} BETWEEN 1 AND 4096`),
    check("media_versions_height_check", sql`${t.height} BETWEEN 1 AND 4096`),
    check("media_versions_credit_name_check", sql`${t.creditName} IS NULL OR length(${t.creditName}) BETWEEN 1 AND 200`),
    check("media_versions_licence_name_check", sql`${t.licenceName} IS NULL OR length(${t.licenceName}) BETWEEN 1 AND 200`),
    check(
      "media_versions_licence_url_check",
      sql`${t.licenceUrl} IS NULL OR (${t.licenceUrl} ~ '^https?://' AND length(${t.licenceUrl}) <= 2048)`,
    ),
    check(
      "media_versions_source_url_check",
      sql`${t.sourceUrl} IS NULL OR (${t.sourceUrl} ~ '^https?://' AND length(${t.sourceUrl}) <= 2048)`,
    ),
    check("media_versions_attribution_check", sql`${t.attributionText} IS NULL OR length(${t.attributionText}) <= 1000`),
    check("media_versions_created_by_check", sql`length(${t.createdBy}) BETWEEN 1 AND 256`),
    check("media_versions_rights_statement_check", sql`${t.rightsStatement} IN ('v1_own', 'v1_authorised', 'v2_agreement_2026-12-01', 'd1_private_review')`),
    check("media_versions_title_check", sql`${t.title} IS NULL OR length(${t.title}) BETWEEN 1 AND 200`),
    // A v2 version always carries the submission's title and credit, the agreement's licence name and credit required.
    check(
      "media_versions_v2_submission_check",
      sql`${t.rightsStatement} IS DISTINCT FROM 'v2_agreement_2026-12-01' OR (${t.title} IS NOT NULL AND ${t.creditName} IS NOT NULL AND ${t.licenceName} IS NOT NULL AND ${t.creditRequired})`,
    ),
    check(
      "media_versions_rights_all_or_none_check",
      sql`(${t.rightsStatement} IS NULL) = (${t.rightsStatedBy} IS NULL) AND (${t.rightsStatement} IS NULL) = (${t.rightsStatedAt} IS NULL)`,
    ),
    check("media_versions_description_check", sql`${t.description} IS NULL OR length(${t.description}) BETWEEN 1 AND 2000`),
    check("media_versions_licence_waiver_check", sql`${t.licenceWaiver} IN ('dev-demo')`),
    check("media_versions_licence_waiver_rule_check", sql`${t.licenceWaiver} IS NULL OR (${t.licenceName} IS NULL AND ${t.publishedAt} IS NOT NULL)`),
    // A NULL statement would pass an IN test (NULL is not false), hence the explicit IS NOT NULL.
    // Migrations 0019, 0026, 0027 and 0028 add this constraint NOT VALID (by hand; drizzle cannot emit it): published rows from before 0019 have no
    // statement and stay as they are, while every new or changed row must satisfy it.
    check(
      "media_versions_publishable_check",
      sql`${t.publishedAt} IS NULL OR ((${t.licenceName} IS NOT NULL OR ${t.licenceWaiver} IS NOT NULL) AND (NOT ${t.creditRequired} OR ${t.creditName} IS NOT NULL) AND ${t.rightsStatement} IS NOT NULL AND ${t.rightsStatement} IN ('v1_own', 'v1_authorised', 'v2_agreement_2026-12-01'))`,
    ),
  ],
);

/**
 * Which external photo each imported media item came from (the D1 import command). One media item per source row, and one source
 * row per media item; the claim is inserted in the same transaction as the item, so a repeated import finds it and does nothing.
 */
export const mediaImports = pgTable(
  "media_imports",
  {
    sourceSystem: text("source_system").notNull(),
    sourceId: text("source_id").notNull(),
    mediaId: bigint("media_id", { mode: "number" })
      .notNull()
      .unique("media_imports_media_id_unique")
      .references(() => mediaItems.id),
    owner: text("owner").notNull(),
    sha256: text("sha256").notNull(),
    importedAt: timestamp("imported_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ name: "media_imports_pk", columns: [t.sourceSystem, t.sourceId] }),
    check("media_imports_source_system_check", sql`${t.sourceSystem} IN ('d1', 'demo-seed')`),
    check("media_imports_source_id_check", sql`length(${t.sourceId}) BETWEEN 1 AND 128`),
    check("media_imports_owner_check", sql`length(${t.owner}) BETWEEN 1 AND 256`),
    check("media_imports_sha256_check", sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
  ],
);

/**
 * Idempotency claims for media uploads: the same (principal, Idempotency-Key) replays the item/version it created. Claimed with
 * INSERT ... ON CONFLICT DO NOTHING RETURNING after the item/version insert, in the same transaction. The key is scoped to the
 * principal, so two accounts may use the same key. `sha256` is the uploaded bytes' digest (equal = replay, else 422).
 */
export const mediaUploadKeys = pgTable(
  "media_upload_keys",
  {
    principal: text("principal").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    operation: text("operation").$type<MediaUploadOperation>().notNull(),
    mediaId: bigint("media_id", { mode: "number" }).notNull(),
    version: integer("version").notNull(),
    sha256: text("sha256").notNull(),
    // Migration 0028: sha256 of the normalised X-Submission object of a v2 upload (docs/plans/photo-submission-v2.md D10); null for v1.
    submissionSha256: text("submission_sha256"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ name: "media_upload_keys_pk", columns: [t.principal, t.idempotencyKey] }),
    foreignKey({
      name: "media_upload_keys_version_fk",
      columns: [t.mediaId, t.version],
      foreignColumns: [mediaVersions.mediaId, mediaVersions.version],
    }),
    check("media_upload_keys_principal_check", sql`length(${t.principal}) BETWEEN 1 AND 256`),
    check("media_upload_keys_idempotency_key_check", sql`${t.idempotencyKey} ~ '^[A-Za-z0-9_-]{1,128}$'`),
    check("media_upload_keys_operation_check", sql`${t.operation} IN ('create', 'version')`),
    check("media_upload_keys_sha256_check", sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check("media_upload_keys_submission_sha256_check", sql`${t.submissionSha256} IS NULL OR ${t.submissionSha256} ~ '^[0-9a-f]{64}$'`),
  ],
);

/**
 * The private submission fields of a media item (docs/plans/photo-submission-v2.md D3): the photographer's full name and Instagram
 * handle with its display consent. One MUTABLE row per item, edited in place and erasable, because a published version row is frozen.
 * `full_name` and the Instagram handle stay private (the handle is served only with consent); `airport`, `public_name` and
 * `public_link` (plane-of-the-day-gallery A10) are public. Never part of an ImageRef. No freeze trigger.
 */
export const mediaSubmissions = pgTable(
  "media_submissions",
  {
    mediaId: bigint("media_id", { mode: "number" })
      .primaryKey()
      .references(() => mediaItems.id),
    fullName: text("full_name"),
    instagramHandle: text("instagram_handle"),
    instagramDisplayConsent: boolean("instagram_display_consent").notNull().default(false),
    airport: text("airport"),
    publicName: text("public_name"),
    publicLink: text("public_link"),
    // T47: the photographer's aircraft fields (plane-of-the-day-aircraft); an editorial entry may override them.
    manufacturer: text("manufacturer"),
    model: text("model"),
    variant: text("variant"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    updatedBy: text("updated_by").notNull(),
  },
  (t) => [
    check("media_submissions_manufacturer_check", sql`${t.manufacturer} IS NULL OR (length(${t.manufacturer}) BETWEEN 1 AND 100 AND ${t.manufacturer} !~ '[[:cntrl:]]')`),
    check("media_submissions_model_check", sql`${t.model} IS NULL OR (length(${t.model}) BETWEEN 1 AND 100 AND ${t.model} !~ '[[:cntrl:]]')`),
    check("media_submissions_variant_check", sql`${t.variant} IS NULL OR (length(${t.variant}) BETWEEN 1 AND 100 AND ${t.variant} !~ '[[:cntrl:]]')`),
    index("media_submissions_public_name_trgm").using("gin", t.publicName.op("gin_trgm_ops")).where(sql`${t.publicName} IS NOT NULL`),
    index("media_submissions_airport").on(t.airport).where(sql`${t.airport} IS NOT NULL`),
    check("media_submissions_airport_check", sql`${t.airport} IS NULL OR ${t.airport} ~ '^[A-Z]{3,4}$'`),
    check(
      "media_submissions_public_name_check",
      sql`${t.publicName} IS NULL OR (length(${t.publicName}) BETWEEN 1 AND 100 AND ${t.publicName} !~ '[[:cntrl:]]')`,
    ),
    check(
      "media_submissions_public_link_check",
      sql`${t.publicLink} IS NULL OR (length(${t.publicLink}) <= 2048 AND ${t.publicLink} ~ '^https?://[^[:space:][:cntrl:]]+$')`,
    ),
    check("media_submissions_public_pair_check", sql`(${t.publicName} IS NULL) = (${t.publicLink} IS NULL)`),
    check("media_submissions_full_name_check", sql`${t.fullName} IS NULL OR length(${t.fullName}) BETWEEN 1 AND 200`),
    check("media_submissions_instagram_handle_check", sql`${t.instagramHandle} IS NULL OR ${t.instagramHandle} ~ '^[A-Za-z0-9._]{1,30}$'`),
    check("media_submissions_consent_check", sql`NOT ${t.instagramDisplayConsent} OR ${t.instagramHandle} IS NOT NULL`),
    check("media_submissions_updated_by_check", sql`length(${t.updatedBy}) BETWEEN 1 AND 256`),
  ],
);

/**
 * A media item whose owner deleted their account (plan docs/plans/account-deletion-photographer-data.md, NFR-07). The row HOLDS the item:
 * staff may read it and withdraw it, nothing else, and its owner loses access. Written by MediaErasure in the deleting transaction with
 * the owner's private submission fields blanked; `erased_at` is stamped by the sweep once the unpublished data is gone.
 */
export const mediaErasures = pgTable(
  "media_erasures",
  {
    // No foreign key: the row outlives the item (the sweep deletes wholly unpublished items, then stamps erased_at).
    mediaId: bigint("media_id", { mode: "number" }).primaryKey(),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
    erasedAt: timestamp("erased_at", { withTimezone: true }),
  },
  (t) => [index("media_erasures_due").on(t.requestedAt).where(sql`${t.erasedAt} IS NULL`)],
);

/** Photo blob keys to delete from storage after the sweep removed their last row; the worker re-checks that no row needs the key. */
export const mediaBlobDeletions = pgTable(
  "media_blob_deletions",
  {
    key: text("key").primaryKey(),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
  },
  (t) => [
    index("media_blob_deletions_due").on(t.dueAt),
    check("media_blob_deletions_last_error_check", sql`${t.lastError} IS NULL OR length(${t.lastError}) <= 500`),
  ],
);

/**
 * Admin-curated question content: the source of truth for the website admin and, later, Unity. One row per
 * (module, id). `data` is the module payload, validated by that module's mapping before every write. No
 * email is stored: updated_by is the staff principal.
 */
export const contentItems = pgTable(
  "content_items",
  {
    module: text("module").notNull(),
    id: text("id").notNull(),
    rank: text("rank").notNull(),
    // approved | retired. A client-sheet import retires rows its file no longer lists; drafts come later.
    status: text("status").$type<ContentStatus>().notNull(),
    source: text("source").$type<ContentSource>().notNull(),
    data: jsonb("data").notNull(),
    version: integer("version").notNull().default(1),
    importId: text("import_id").references(() => contentImports.id),
    // Military only: the Clipper Card key (`mil:` + normalised answer), computed once and FROZEN here (design 3.5): set by
    // the importer on create, or by the first Round that uses an older row. Staff text edits never move it.
    cardKey: text("card_key"),
    // The linked image, if any (PUT /v1/admin/content/.../media). Media is deleted only by the account-erasure sweep, which skips a linked item, so no ON DELETE action.
    mediaId: bigint("media_id", { mode: "number" }).references(() => mediaItems.id),
    // Military preparation (docs/plans/website-content.md W3, migration 0023): all three null (never prepared) or all set. `prep_version`
    // is the item version the preparation save produced; any later import, edit, relink, retire or restore bumps `version` past it, so
    // the preparation is then stale. Staff evidence only; never a question, answer or hint.
    prepStage: text("prep_stage").$type<PrepStage>(),
    prepEvidence: jsonb("prep_evidence"),
    prepVersion: integer("prep_version"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    // Migration 0027: who created the row and which import did (NULL for an admin-created row and for rows from before 0027).
    // 0027 backfilled created_by = updated_by where version = 1, else the sentinel `system:pre-0027`.
    createdBy: text("created_by").notNull(),
    createdImportId: text("created_import_id").references(() => contentImports.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    updatedBy: text("updated_by").notNull(),
  },
  (t) => [
    primaryKey({ name: "content_items_pk", columns: [t.module, t.id] }),
    index("content_items_media_id").on(t.mediaId),
    check("content_items_module_check", sql`${t.module} IN ${MODULE_LIST}`),
    check("content_items_rank_check", sql`${t.rank} IN ${RANK_LIST}`),
    check("content_items_status_check", sql`${t.status} IN ('approved', 'retired')`),
    check("content_items_source_check", sql`${t.source} IN ('client_sheet', 'admin')`),
    check("content_items_version_check", sql`${t.version} >= 1`),
    // Rule, not an enumeration (see RULE_CHECKS in test/schema-parity.ts): the three preparation columns are all null or all set.
    check(
      "content_items_prep_all_or_none_check",
      sql`(${t.prepStage} IS NULL AND ${t.prepEvidence} IS NULL AND ${t.prepVersion} IS NULL) OR (${t.prepStage} IS NOT NULL AND ${t.prepEvidence} IS NOT NULL AND ${t.prepVersion} IS NOT NULL)`,
    ),
    check("content_items_prep_stage_check", sql`${t.prepStage} IN ('missing_photo', 'rights_checked', 'content_prepared', 'previewed', 'approved')`),
  ],
);

/**
 * Staff rank grants (docs/plans/staff-grants.md, migration 0038). Append-only (triggers appended by hand, as in 0027), one row per grant, written only by
 * `src/balance/rank-grant.ts` inside `PlayerBalance.update`. `sp_delta` is the Status Points credited to land exactly on the target rank's threshold.
 * `actor` is the staff principal (text, no FK, like admin_audit); the reason text lives here only, never in the audit row.
 */
export const rankGrants = pgTable(
  "rank_grants",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    playerId: text("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    fromRank: text("from_rank").notNull(),
    toRank: text("to_rank").notNull(),
    spDelta: bigint("sp_delta", { mode: "number" }).notNull(),
    reason: text("reason").notNull(),
    actor: text("actor").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("rank_grants_player_created").on(t.playerId, t.createdAt),
    check("rank_grants_from_rank_check", sql`${t.fromRank} IN ${RANK_LIST}`),
    check("rank_grants_to_rank_check", sql`${t.toRank} IN ${RANK_LIST}`),
    check(
      "rank_grants_order_check",
      sql`array_position(ARRAY['trainee', 'first-officer', 'captain', 'check-airman', 'chief-pilot'], ${t.toRank}) > array_position(ARRAY['trainee', 'first-officer', 'captain', 'check-airman', 'chief-pilot'], ${t.fromRank})`,
    ),
    check("rank_grants_sp_delta_check", sql`${t.spDelta} > 0`),
    check("rank_grants_reason_check", sql`length(${t.reason}) BETWEEN 1 AND 500`),
    check("rank_grants_actor_check", sql`length(${t.actor}) BETWEEN 1 AND 256`),
  ],
);

/**
 * Staff First Class Pass grants (docs/plans/staff-grants.md, migration 0038). Append-only like `rank_grants`; written only by
 * `src/purchases/pass-grant.ts`. `recomputeFirstClassUntil` keeps the greater of the subscription end and the latest `ends_at` here.
 */
export const passGrants = pgTable(
  "pass_grants",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    playerId: text("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    previousUntil: timestamp("previous_until", { withTimezone: true }),
    reason: text("reason").notNull(),
    actor: text("actor").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("pass_grants_player_ends").on(t.playerId, t.endsAt),
    check("pass_grants_ends_after_created_check", sql`${t.endsAt} > ${t.createdAt}`),
    check("pass_grants_reason_check", sql`length(${t.reason}) BETWEEN 1 AND 500`),
    check("pass_grants_actor_check", sql`length(${t.actor}) BETWEEN 1 AND 256`),
  ],
);

/**
 * Website contact form messages (docs/plans/contact-form.md, migration 0039). Stored first, then emailed by `src/contact`; `pending` = never tried,
 * `failed` = last try failed, `sent` = accepted by SMTP. The client IP is not stored. Deleted after 12 months by the contact worker.
 */
export const contactMessages = pgTable(
  "contact_messages",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    category: text("category").notNull(),
    name: text("name").notNull(),
    email: text("email").notNull(),
    subject: text("subject").notNull(),
    message: text("message").notNull(),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("contact_due_idx").on(t.nextAttemptAt).where(sql`${t.status} <> 'sent' AND ${t.attempts} < 6`),
    index("contact_created_idx").on(t.createdAt),
    check("contact_messages_category_check", sql`${t.category} IN ('general', 'support', 'partnership')`),
    check("contact_messages_status_check", sql`${t.status} IN ('pending', 'sent', 'failed')`),
    check("contact_messages_name_check", sql`char_length(${t.name}) BETWEEN 1 AND 100`),
    check("contact_messages_email_check", sql`char_length(${t.email}) BETWEEN 3 AND 254`),
    check("contact_messages_subject_check", sql`char_length(${t.subject}) BETWEEN 1 AND 150`),
    check("contact_messages_message_check", sql`char_length(${t.message}) BETWEEN 1 AND 3000`),
    check("contact_messages_attempts_check", sql`${t.attempts} >= 0`),
    check("contact_messages_last_error_check", sql`char_length(${t.lastError}) <= 64`),
    check("contact_messages_sent_at_check", sql`(${t.status} = 'sent') = (${t.sentAt} IS NOT NULL)`),
  ],
);

/** Append-only record of staff actions. Principal only, never an email. */
export const adminAudit = pgTable(
  "admin_audit",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    actor: text("actor").notNull(),
    action: text("action").$type<AdminAuditAction>().notNull(),
    target: text("target").notNull(),
    detail: jsonb("detail").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    check(
      "admin_audit_action_check",
      sql`${t.action} IN ('content_import', 'content_publish', 'content_edit', 'content_retire', 'content_restore', 'role_request', 'role_approve', 'role_reject', 'role_grant', 'role_revoke', 'role_block', 'role_unblock', 'role_email_edit', 'media_upload', 'media_version', 'media_edit', 'media_publish', 'media_withdraw', 'content_media_link', 'media_rights', 'media_import', 'store_product_create', 'store_product_edit', 'store_product_retire', 'store_product_restore', 'editorial_create', 'editorial_save', 'content_prepare', 'release_create', 'release_activate', 'release_restore', 'media_review', 'role_self_activate', 'refresh_reuse', 'marketplace_import', 'marketplace_edit', 'rank_grant', 'pass_grant', 'store_refund', 'forum_action', 'account_media_erasure', 'content_purge_module')`,
    ),
  ],
);

/**
 * Military releases (docs/plans/website-content.md W3 commit 2, migration 0024): RECORDED, NOT DELIVERED. A release freezes the chosen
 * items (version, rank, Card key, photo version and hash, the question as dealt) exactly as they were when staff uploaded it. Nothing
 * deals from it and no player route reads it yet. Insert-only (a trigger appended by hand to the migration, as in 0011), written only by
 * `src/content/releases/release-store.ts`. `basis` is the sorted `<id>:<version>` list of the chosen items. Timestamps come from the
 * database clock.
 */
export const contentReleases = pgTable(
  "content_releases",
  {
    module: text("module").notNull(),
    version: integer("version").notNull(),
    basis: text("basis").notNull(),
    itemCount: integer("item_count").notNull(),
    dealRule: text("deal_rule").$type<ReleaseDealRule>().notNull(),
    flightKind: text("flight_kind").$type<ReleaseFlightKind>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    createdBy: text("created_by").notNull(),
    note: text("note"),
  },
  (t) => [
    primaryKey({ name: "content_releases_pk", columns: [t.module, t.version] }),
    check("content_releases_module_check", sql`${t.module} IN ${MODULE_LIST}`),
    check("content_releases_version_check", sql`${t.version} >= 1`),
    check("content_releases_basis_check", sql`length(${t.basis}) BETWEEN 1 AND 65536`),
    check("content_releases_item_count_check", sql`${t.itemCount} BETWEEN 1 AND 2000`),
    check("content_releases_deal_rule_check", sql`${t.dealRule} IN ('nearest-ranks', 'capped-distinct-answer')`),
    check("content_releases_flight_kind_check", sql`${t.flightKind} IN ('choice')`),
    check("content_releases_created_by_check", sql`length(${t.createdBy}) BETWEEN 1 AND 256`),
    check("content_releases_note_check", sql`${t.note} IS NULL OR length(${t.note}) <= 500`),
  ],
);

/** One frozen item of a release (insert-only). `position` is the natural id order (the dealers' shuffles are positional). */
export const contentReleaseItems = pgTable(
  "content_release_items",
  {
    module: text("module").notNull(),
    releaseVersion: integer("release_version").notNull(),
    itemId: text("item_id").notNull(),
    itemVersion: integer("item_version").notNull(),
    position: integer("position").notNull(),
    rank: text("rank").notNull(),
    // The item's Clipper Card key; frozen here when the item has none yet (the item row is never rewritten by an upload).
    cardKey: text("card_key"),
    mediaId: bigint("media_id", { mode: "number" }).notNull(),
    mediaVersion: integer("media_version").notNull(),
    photoSha256: text("photo_sha256").notNull(),
    credit: text("credit"),
    // `{ answer, wrong: [3 strings] }`: the question as it would be dealt.
    deal: jsonb("deal").notNull(),
  },
  (t) => [
    primaryKey({ name: "content_release_items_pk", columns: [t.module, t.releaseVersion, t.itemId] }),
    foreignKey({
      name: "content_release_items_release_fk",
      columns: [t.module, t.releaseVersion],
      foreignColumns: [contentReleases.module, contentReleases.version],
    }),
    foreignKey({
      name: "content_release_items_media_fk",
      columns: [t.mediaId, t.mediaVersion],
      foreignColumns: [mediaVersions.mediaId, mediaVersions.version],
    }),
    uniqueIndex("content_release_items_position").on(t.module, t.releaseVersion, t.position),
    uniqueIndex("content_release_items_photo").on(t.module, t.releaseVersion, t.photoSha256),
    check("content_release_items_item_version_check", sql`${t.itemVersion} >= 1`),
    check("content_release_items_position_check", sql`${t.position} >= 1`),
    check("content_release_items_rank_check", sql`${t.rank} IN ${RANK_LIST}`),
    check("content_release_items_media_version_check", sql`${t.mediaVersion} >= 1`),
    check("content_release_items_sha256_check", sql`${t.photoSha256} ~ '^[0-9a-f]{64}$'`),
    check("content_release_items_credit_check", sql`${t.credit} IS NULL OR length(${t.credit}) BETWEEN 1 AND 200`),
  ],
);

/**
 * The pointer log (append-only): `activate` makes an uploaded release current, `restore` makes the previous current again. The
 * pointer is the newest row per module: `{ current: release_version, history, version: sequence }` (no row = nothing current, version 0).
 * `history` is the stack of earlier currents, oldest first; restore pops it. UNIQUE (module, sequence) is the race backstop.
 */
export const contentReleaseActivations = pgTable(
  "content_release_activations",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    module: text("module").notNull(),
    sequence: integer("sequence").notNull(),
    kind: text("kind").$type<ReleaseActivationKind>().notNull(),
    releaseVersion: integer("release_version").notNull(),
    history: integer("history").array().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    createdBy: text("created_by").notNull(),
    note: text("note"),
  },
  (t) => [
    foreignKey({
      name: "content_release_activations_release_fk",
      columns: [t.module, t.releaseVersion],
      foreignColumns: [contentReleases.module, contentReleases.version],
    }),
    uniqueIndex("content_release_activations_sequence").on(t.module, t.sequence),
    check("content_release_activations_module_check", sql`${t.module} IN ${MODULE_LIST}`),
    check("content_release_activations_sequence_check", sql`${t.sequence} >= 1`),
    check("content_release_activations_kind_check", sql`${t.kind} IN ('activate', 'restore')`),
    check("content_release_activations_created_by_check", sql`length(${t.createdBy}) BETWEEN 1 AND 256`),
    check("content_release_activations_note_check", sql`${t.note} IS NULL OR length(${t.note}) <= 500`),
  ],
);

/**
 * Staff editorial desks (docs/plans/website-content.md W1, migration 0022): the Aircraft Identifier desk and Plane of the Day.
 * One table, `kind` tells them apart. NOT dealable content: `data` holds only what staff typed (the Identifier desk's answer and
 * distractors are editorial and never reach the dealer, the manifest or a release). `media_id` is fixed at create and must be a
 * published photo; the public read re-checks the media every time. `date_key` is the Plane of the Day date (a plain calendar
 * date, no zone); several items may share one date, so there is no unique index on it. Timestamps come from the database clock.
 * Rendered `ed-<id>` in the API.
 */
export const editorialItems = pgTable(
  "editorial_items",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    kind: text("kind").$type<EditorialKind>().notNull(),
    mediaId: bigint("media_id", { mode: "number" })
      .notNull()
      .references(() => mediaItems.id),
    status: text("status").$type<EditorialStatus>().notNull(),
    dateKey: date("date_key", { mode: "string" }),
    data: jsonb("data").notNull(),
    // T47 (migration 0049): staff OVERRIDES of the submission's aircraft fields (null = follow the submission), a label, and the gallery position.
    manufacturer: text("manufacturer"),
    model: text("model"),
    variant: text("variant"),
    featured: boolean("featured").notNull().default(false),
    galleryOrder: integer("gallery_order"),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
  },
  (t) => [
    check("editorial_items_manufacturer_check", sql`${t.manufacturer} IS NULL OR (length(${t.manufacturer}) BETWEEN 1 AND 100 AND ${t.manufacturer} !~ '[[:cntrl:]]')`),
    check("editorial_items_model_check", sql`${t.model} IS NULL OR (length(${t.model}) BETWEEN 1 AND 100 AND ${t.model} !~ '[[:cntrl:]]')`),
    check("editorial_items_variant_check", sql`${t.variant} IS NULL OR (length(${t.variant}) BETWEEN 1 AND 100 AND ${t.variant} !~ '[[:cntrl:]]')`),
    check("editorial_items_gallery_order_check", sql`${t.galleryOrder} IS NULL OR ${t.galleryOrder} BETWEEN 1 AND 10000`),
    index("editorial_items_kind_date").on(t.kind, t.dateKey.desc()).where(sql`${t.status} IN ('scheduled', 'published')`),
    index("editorial_items_kind_updated").on(t.kind, t.updatedAt.desc()),
    index("editorial_items_media_id").on(t.mediaId),
    index("editorial_items_aircraft_trgm")
      .using("gin", sql`(${aircraftSearchSql}) gin_trgm_ops`)
      .where(sql`${t.kind} = 'plane-of-the-day'`),
    check("editorial_items_kind_check", sql`${t.kind} IN ('identifier', 'plane-of-the-day')`),
    check("editorial_items_status_check", sql`${t.status} IN ('draft', 'scheduled', 'published', 'archived')`),
    check("editorial_items_version_check", sql`${t.version} >= 1`),
    check("editorial_items_created_by_check", sql`length(${t.createdBy}) BETWEEN 1 AND 256`),
    check("editorial_items_updated_by_check", sql`length(${t.updatedBy}) BETWEEN 1 AND 256`),
    // Rules, not enumerations (see RULE_CHECKS in test/schema-parity.ts): an Identifier item has no date and is never scheduled;
    // a scheduled or published Plane of the Day item has a date.
    check("editorial_items_identifier_rule_check", sql`${t.kind} <> 'identifier' OR (${t.dateKey} IS NULL AND ${t.status} <> 'scheduled')`),
    check(
      "editorial_items_potd_rule_check",
      sql`${t.kind} <> 'plane-of-the-day' OR (${t.status} <> 'scheduled' AND ${t.status} <> 'published') OR ${t.dateKey} IS NOT NULL`,
    ),
  ],
);

/**
 * Account roles (Backend ADR-0002): the ONLY source of privilege. One row per (principal, role); the principal is the
 * verified `firebase:<projectId>:<uid>`, never an email. Separate from `players` (no foreign key), so deleting game data
 * never removes a role and an admin needs no player row. Only `state = 'active'` grants anything; RolesGuard reads the
 * caller's active roles on every protected request through the primary key (principal first), so a revoke takes effect on
 * the next call. Every change is audited in `admin_audit` (role_* actions). Timestamps come from the database clock.
 */
export const accountRoles = pgTable(
  "account_roles",
  {
    principal: text("principal").notNull(),
    role: text("role").$type<AccountRole>().notNull(),
    state: text("state").$type<RoleState>().notNull(),
    // No default: writers stamp it from the database clock (src/database/clock.ts), not the transaction-start now().
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
    // Migration 0027: the last write to the row (every transition and `clearEmails`), database clock.
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    // The deciding admin's principal; the account's own principal for a self-activated photographer role (0.32.0); `operator:<os user>` for the operator grant command; `system:signup`; `system:self-serve-0031` for the migration backfill. NULL while pending.
    decidedBy: text("decided_by"),
    note: text("note"),
    // Optimistic fence for decisions: every transition bumps it, so a stale decision cannot overwrite a newer one.
    revision: integer("revision").notNull().default(1),
    // A photographer request's verified token email, shown to admins only and never used for authorisation (user ruling
    // 2026-11-03). NULL on every other row. DELETE /v1/me clears it; the role and audit rows stay (ADR-0002).
    requestEmail: text("request_email"),
    // An admin row's email, TYPED by the granting admin (or the operator command): unverified, display only, never used for
    // authorisation, editable by an admin (plan R-d). NULL on every other row. DELETE /v1/me clears it (clearEmails).
    grantEmail: text("grant_email"),
  },
  (t) => [
    primaryKey({ name: "account_roles_pk", columns: [t.principal, t.role] }),
    check("account_roles_role_check", sql`${t.role} IN ('player', 'photographer', 'admin')`),
    check("account_roles_state_check", sql`${t.state} IN ('pending', 'active', 'rejected', 'revoked', 'blocked')`),
    // Pending exactly while undecided: every non-pending row carries both decided_at and decided_by.
    check("account_roles_decided_check", sql`(${t.state} = 'pending' AND ${t.decidedAt} IS NULL AND ${t.decidedBy} IS NULL) OR (${t.state} <> 'pending' AND ${t.decidedAt} IS NOT NULL AND ${t.decidedBy} IS NOT NULL)`),
    // Only a photographer request is ever pending; admin and player rows are issued directly.
    check("account_roles_pending_role_check", sql`${t.state} <> 'pending' OR ${t.role} = 'photographer'`),
    check("account_roles_revision_check", sql`${t.revision} >= 1`),
    // The admin queue: oldest pending request first.
    index("account_roles_pending_queue").on(t.requestedAt, t.principal).where(sql`${t.state} = 'pending'`),
    check("account_roles_principal_check", sql`length(${t.principal}) BETWEEN 1 AND 256`),
    check("account_roles_decided_by_check", sql`${t.decidedBy} IS NULL OR length(${t.decidedBy}) BETWEEN 1 AND 256`),
    check("account_roles_note_check", sql`${t.note} IS NULL OR length(${t.note}) <= 500`),
    check("account_roles_request_email_check", sql`${t.requestEmail} IS NULL OR length(${t.requestEmail}) BETWEEN 3 AND 320`),
    // `blocked` is a photographer-only state (R-d); a typed email lives on admin rows only (same length limit as request_email).
    check("account_roles_blocked_role_check", sql`${t.state} <> 'blocked' OR ${t.role} = 'photographer'`),
    check("account_roles_grant_email_check", sql`${t.grantEmail} IS NULL OR (${t.role} = 'admin' AND char_length(${t.grantEmail}) BETWEEN 3 AND 320)`),
    index("account_roles_blocked_queue").on(t.requestedAt, t.principal).where(sql`${t.state} = 'blocked'`),
  ],
);

/**
 * Phase 5.1: the link between a player and their Unity Gaming Services player id, proven server-side at link
 * time (never client-supplied). One UGS id belongs to at most one player. Deleted with the player.
 */
export const ugsLinks = pgTable(
  "ugs_links",
  {
    playerId: text("player_id")
      .primaryKey()
      .references(() => players.id, { onDelete: "cascade" }),
    ugsPlayerId: text("ugs_player_id").notNull(),
    linkedAt: timestamp("linked_at", { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex("ugs_links_ugs_player_id").on(t.ugsPlayerId)],
);

/**
 * One row per player: the day log (T2) and the Field Award counters (T3), a cache of what stored segments and Rounds
 * already say. The Round result writes the day fields (last_played_date ... best_day_streak); `complete` (T3) writes the rest. Written only inside PlayerBalance.update.
 */
export const playerCounters = pgTable(
  "player_counters",
  {
    playerId: text("player_id")
      .primaryKey()
      .references(() => players.id, { onDelete: "cascade" }),
    tripsCompleted: integer("trips_completed").notNull().default(0),
    flightsCompleted: integer("flights_completed").notNull().default(0),
    correctFlights: integer("correct_flights").notNull().default(0),
    allCorrectTrips: integer("all_correct_trips").notNull().default(0),
    milesEarned: bigint("miles_earned", { mode: "number" }).notNull().default(0),
    bestTripStreak: integer("best_trip_streak").notNull().default(0),
    identifierFullTrips: integer("identifier_full_trips").notNull().default(0),
    perfectFlightStreak: integer("perfect_flight_streak").notNull().default(0),
    bestPerfectFlightStreak: integer("best_perfect_flight_streak").notNull().default(0),
    hintFreeTripStreak: integer("hint_free_trip_streak").notNull().default(0),
    bestHintFreeTripStreak: integer("best_hint_free_trip_streak").notNull().default(0),
    nightTrips: integer("night_trips").notNull().default(0),
    goArounds: integer("go_arounds").notNull().default(0),
    previousTripOutcome: text("previous_trip_outcome").$type<TripOutcome>(),
    lastPlayedDate: date("last_played_date", { mode: "string" }),
    flightsOnLastPlayedDate: integer("flights_on_last_played_date").notNull().default(0),
    dayStreak: integer("day_streak").notNull().default(0),
    bestDayStreak: integer("best_day_streak").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    check(
      "player_counters_nonnegative_check",
      sql`${t.tripsCompleted} >= 0 AND ${t.flightsCompleted} >= 0 AND ${t.correctFlights} >= 0
        AND ${t.allCorrectTrips} >= 0 AND ${t.milesEarned} >= 0 AND ${t.bestTripStreak} >= 0
        AND ${t.identifierFullTrips} >= 0 AND ${t.perfectFlightStreak} >= 0 AND ${t.bestPerfectFlightStreak} >= 0
        AND ${t.hintFreeTripStreak} >= 0 AND ${t.bestHintFreeTripStreak} >= 0 AND ${t.nightTrips} >= 0
        AND ${t.goArounds} >= 0 AND ${t.flightsOnLastPlayedDate} >= 0 AND ${t.dayStreak} >= 0
        AND ${t.bestDayStreak} >= 0`,
    ),
    check(
      "player_counters_previous_outcome_check",
      sql`${t.previousTripOutcome} IS NULL OR ${t.previousTripOutcome} IN ('all_correct', 'not_all_correct')`,
    ),
  ],
);

/**
 * Clipper Card progress (design 3.5): one row per player and Card key, written at `complete` only (A7). `first_trip_id`
 * names the segment that collected it, so a replay of `complete` reports the same list. No foreign key on it: the row
 * belongs to the player (cascade), not to the segment. Written only inside PlayerBalance.update.
 */
export const playerClipperCards = pgTable(
  "player_clipper_cards",
  {
    playerId: text("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    cardKey: text("card_key").notNull(),
    module: text("module").notNull(),
    firstCollectedAt: timestamp("first_collected_at", { withTimezone: true }).notNull(),
    firstTripId: uuid("first_trip_id").notNull(),
    // Migration 0027: when a completed segment last identified this Card (the completion `now`, on insert and on update).
    lastIdentifiedAt: timestamp("last_identified_at", { withTimezone: true }).notNull(),
    timesIdentified: integer("times_identified").notNull(),
    everPerfect: boolean("ever_perfect").notNull(),
    everHintFree: boolean("ever_hint_free").notNull(),
    fastestCorrectMs: integer("fastest_correct_ms"),
  },
  (t) => [
    primaryKey({ columns: [t.playerId, t.cardKey] }),
    index("player_clipper_cards_first_trip").on(t.playerId, t.firstTripId),
    check("player_clipper_cards_module_check", sql`${t.module} IN ('identifier', 'aircraft-identifier-military')`),
    check("player_clipper_cards_key_check", sql`length(${t.cardKey}) BETWEEN 1 AND 512`),
    check("player_clipper_cards_times_check", sql`${t.timesIdentified} >= 1`),
    check("player_clipper_cards_fastest_check", sql`${t.fastestCorrectMs} IS NULL OR ${t.fastestCorrectMs} BETWEEN 0 AND 1800000`),
  ],
);

/**
 * Earned Field Awards (design 3.6): a row is never removed (an award never un-earns). Inserted by the `complete` that
 * earned it; `trip_id` and `catalog_version` record which segment and which catalog. Written only inside
 * PlayerBalance.update.
 */
export const playerFieldAwards = pgTable(
  "player_field_awards",
  {
    playerId: text("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    awardId: text("award_id").notNull(),
    earnedAt: timestamp("earned_at", { withTimezone: true }).notNull(),
    tripId: uuid("trip_id").notNull(),
    catalogVersion: integer("catalog_version").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.playerId, t.awardId] }),
    index("player_field_awards_trip").on(t.playerId, t.tripId),
    check("player_field_awards_award_id_check", sql`${t.awardId} IN ('first-flight', 'frequent-flyer', 'century', 'sharp-eyes', 'flawless-five', 'five-in-a-row', 'week-on-the-line', 'regular', 'first-card', 'collector', 'textbook', 'high-flyer', 'coast-to-coast', 'no-instrument-flight', 'red-eye-special', 'fleet-admiral', 'centennial-streak', 'go-around', 'globe-trotter', 'quad-engine-royalty', 'the-great-rivalry', 'heavy-metal', 'regional', 'bogey-identified', 'top-gun-ace', 'rotorhead', 'vertical-horizon', 'executive-platinum')`),
    check("player_field_awards_catalog_version_check", sql`${t.catalogVersion} >= 1`),
  ],
);

/**
 * Published, versioned data documents the app pulls through the content manifest (design 7; slice T4). A row is IMMUTABLE:
 * a change is a new `version` for that name, and old versions stay fetchable. Enforced by convention (only
 * `src/content/documents/document-store.ts` writes it, test/content-documents.test.ts), by the migration's
 * BEFORE UPDATE/DELETE trigger, and by never exposing an update path.
 *
 * The served bytes are NOT stored: jsonb keeps neither key order nor whitespace. They are the canonical serialisation of
 * `body` (`canonicalBytes`: keys sorted recursively, no whitespace, UTF-8, integers only), and `sha256` / `byte_size` are
 * that serialisation's digest and length, written at insert and re-checked at every read.
 */
export const contentDocuments = pgTable(
  "content_documents",
  {
    name: text("name").$type<StoredDocumentName>().notNull(),
    version: integer("version").notNull(),
    format: text("format").notNull(),
    body: jsonb("body").notNull(),
    sha256: text("sha256").notNull(),
    byteSize: integer("byte_size").notNull(),
    // Database clock (default now()), never a process clock: instances' clocks can disagree and the manifest's
    // generatedAtUtc is derived from it.
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdBy: text("created_by").notNull(),
    note: text("note"),
  },
  (t) => [
    primaryKey({ name: "content_documents_pk", columns: [t.name, t.version] }),
    check("content_documents_name_check", sql`${t.name} IN ('field-awards', 'clipper-cards', 'aircraft-tags', 'faq', 'aviation-community')`),
    check("content_documents_version_check", sql`${t.version} >= 1`),
    check("content_documents_format_check", sql`${t.format} = ${t.name} || '.v1'`),
    check("content_documents_body_check", sql`${t.body} @> '{}'::jsonb`),
    check("content_documents_sha256_check", sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check("content_documents_byte_size_check", sql`${t.byteSize} > 0`),
    check("content_documents_created_by_check", sql`length(${t.createdBy}) BETWEEN 1 AND 256`),
    check("content_documents_note_check", sql`${t.note} IS NULL OR length(${t.note}) <= 500`),
  ],
);

/**
 * Staff drafts of the published documents (slice T6): MUTABLE, one row per document name, created by the first edit. `edits` is an
 * overlay on the document in force (field-awards: per-award field values; clipper-cards: Card names; aircraft-tags: tag lists),
 * not a copy of it, so a draft never goes stale against a newer version. `version` is the draft revision the editors' version
 * check compares (no row = 0): every edit, discard and publish raises it. Written only by
 * `src/content/documents/draft-store.ts`, always under the per-name advisory lock. Players never read it.
 */
export const contentDrafts = pgTable(
  "content_drafts",
  {
    name: text("name").$type<StoredDocumentName>().primaryKey(),
    version: integer("version").notNull(),
    edits: jsonb("edits").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text("updated_by").notNull(),
  },
  (t) => [
    check("content_drafts_name_check", sql`${t.name} IN ('field-awards', 'clipper-cards', 'aircraft-tags', 'faq', 'aviation-community')`),
    check("content_drafts_version_check", sql`${t.version} >= 1`),
    check("content_drafts_edits_check", sql`${t.edits} @> '{}'::jsonb`),
    check("content_drafts_updated_by_check", sql`length(${t.updatedBy}) BETWEEN 1 AND 256`),
  ],
);

/** Source of `ugs_mirror_outbox.generation`: never restarts, so a row deleted and re-inserted gets a new value. */
export const ugsMirrorGeneration = pgSequence("ugs_mirror_generation_seq");

/**
 * Coalesced mirror queue: at most one row per linked player. Written in the same transaction as every
 * progress change. `version` is the highest players.version seen (informational); `generation` comes from a
 * sequence and changes on every enqueue (including ones that do not bump players.version, e.g. a first link or a repeated same-value write), so
 * the worker deletes a row only if nothing changed since it claimed it. `claim_id` is set when a worker claims
 * the row (due_at is then a lease); the worker's later delete/release/fail only match that claim, so a worker
 * whose lease expired cannot touch a row another worker has since claimed. `last_error` is a short status
 * such as "http 503", never a body, token or value.
 */
export const ugsMirrorOutbox = pgTable(
  "ugs_mirror_outbox",
  {
    playerId: text("player_id")
      .primaryKey()
      .references(() => players.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    generation: bigint("generation", { mode: "number" }).notNull().default(sql`nextval('ugs_mirror_generation_seq')`),
    claimId: uuid("claim_id"),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    /**
     * An urgent enqueue (the "write at Trip end" hook) landed while this row was claimed. due_at is the lease while a
     * row is claimed, so it cannot carry the request; the worker's "changed while writing" reset reads this flag and
     * makes the row due now instead of one interval later, and clears it. Release and fail clear it as well.
     */
    urgent: boolean("urgent").notNull().default(false),
    // Migration 0027: when the row was created (kept out of the enqueue ON CONFLICT ... SET). The queue is transient, so pre-0027 rows
    // carry the migration instant.
    firstEnqueuedAt: timestamp("first_enqueued_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("ugs_mirror_outbox_due").on(t.dueAt),
    check("ugs_mirror_outbox_attempts_check", sql`${t.attempts} >= 0`),
    check("ugs_mirror_outbox_last_error_check", sql`${t.lastError} IS NULL OR length(${t.lastError}) <= 80`),
  ],
);

/**
 * Append-only history of UGS links (migration 0027): `ugs_links` holds only the current id, so a re-link or a move to another
 * player used to leave no trace. Written in the same transaction as the `ugs_links` change (player-balance.ts): `moved_away` on the
 * player who held the UGS id before, then `linked` (first link) or `replaced` (this player had another id, kept in
 * `previous_ugs_player_id`) on the caller. Rows are deleted only by the `players` cascade of an account deletion; the same triggers
 * as the ledgers refuse UPDATE, TRUNCATE and any other DELETE. A UGS player id is not a credential.
 */
export const ugsLinkEvents = pgTable(
  "ugs_link_events",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    playerId: text("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    kind: text("kind").$type<UgsLinkEventKind>().notNull(),
    ugsPlayerId: text("ugs_player_id").notNull(),
    previousUgsPlayerId: text("previous_ugs_player_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("ugs_link_events_player").on(t.playerId, t.id),
    check("ugs_link_events_kind_check", sql`${t.kind} IN ('linked', 'replaced', 'moved_away')`),
  ],
);

/**
 * UGS copies to delete after an account deletion (the link row is gone by then, so the UGS id is kept here).
 * Written in the deleting transaction; the worker deletes the Cloud Save item. No player reference, no PII:
 * a UGS player id is not a credential.
 */
export const ugsMirrorDeletions = pgTable(
  "ugs_mirror_deletions",
  {
    ugsPlayerId: text("ugs_player_id").primaryKey(),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    /** Set when a worker claims the row; later changes by that worker only match this claim. */
    claimId: uuid("claim_id"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("ugs_mirror_deletions_due").on(t.dueAt),
    check("ugs_mirror_deletions_last_error_check", sql`${t.lastError} IS NULL OR length(${t.lastError}) <= 80`),
  ],
);

/**
 * Per linked player, when the mirror last wrote a Cloud Save copy and for which UGS player (C3, UGS_MIRROR_MIN_INTERVAL_SEC).
 * Written by the mirror worker after a successful write, read by the enqueue helper to compute `due_at`. It is a
 * separate table, not a column on ugs_links, because ugs_links is written only by PlayerBalance (balance guard) and
 * the worker's success path must record this. A row whose `ugs_player_id` differs from the current link (a re-link or
 * a link move) counts as "never written": the first write after a link is never delayed. Deleted with the player.
 */
export const ugsMirrorPace = pgTable("ugs_mirror_pace", {
  playerId: text("player_id")
    .primaryKey()
    .references(() => players.id, { onDelete: "cascade" }),
  ugsPlayerId: text("ugs_player_id").notNull(),
  lastMirroredAt: timestamp("last_mirrored_at", { withTimezone: true }).notNull(),
});

/**
 * Token buckets shared by every backend instance for the scarce UGS admin APIs (D-4): 'cloud_save_admin' paces
 * Cloud Save writes and deletions, 'player_auth_admin' paces link proofs. `tokens` is the balance as of
 * `refilled_at`; rate and burst come from configuration (every instance must use the same values). `paused_until`
 * is a shared pause: a 429 or refused credentials seen by one instance stops them all. Rows are created on first use.
 */
export const ugsBudget = pgTable(
  "ugs_budget",
  {
    name: text("name").primaryKey(),
    tokens: doublePrecision("tokens").notNull(),
    refilledAt: timestamp("refilled_at", { withTimezone: true }).notNull(),
    pausedUntil: timestamp("paused_until", { withTimezone: true }),
  },
  (t) => [check("ugs_budget_tokens_check", sql`${t.tokens} >= 0`)],
);

/**
 * Shared rate-limit state (A4): one row per (throttler name, sha256 of the key), so several instances enforce one limit.
 * `hit_expiries` holds the expiry instant of every counted hit (the built-in store's per-hit sliding window; its length is
 * the hit count). The write is the SQL function rate_limit_increment (migration 0014), on the database clock. The raw
 * principal or IP is never stored, only its sha256.
 */
export const rateLimitHits = pgTable(
  "rate_limit_hits",
  {
    throttlerName: text("throttler_name").notNull(),
    keyHash: text("key_hash").notNull(),
    hitExpiries: timestamp("hit_expiries", { withTimezone: true }).array().notNull().default(sql`'{}'::timestamptz[]`),
    windowExpiresAt: timestamp("window_expires_at", { withTimezone: true }).notNull(),
    blocked: boolean("blocked").notNull().default(false),
    blockExpiresAt: timestamp("block_expires_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.throttlerName, t.keyHash] }),
    index("rate_limit_hits_window_expires_at_idx").on(t.windowExpiresAt),
    check("rate_limit_hits_key_hash_check", sql`${t.keyHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

/**
 * The store catalog (docs/plans/purchases.md, migration 0020): staff-editable, one row per store product id (the same id in the
 * App Store and Google Play). `title` is a staff label only, never shown to players. `demo` rows carry placeholder store ids:
 * never listed and never sold in production. A product is never deleted (transactions reference it); `retired` stops listing but
 * a retired product still grants, so an old receipt is honoured. `pass_period` is informational: the store's expiry is authoritative.
 */
export const storeProducts = pgTable(
  "store_products",
  {
    productId: text("product_id").primaryKey(),
    kind: text("kind").$type<StoreProductKind>().notNull(),
    // hint_pack only (1..1000), else NULL.
    hints: integer("hints"),
    // miles_pack only (1..1,000,000), else NULL.
    miles: integer("miles"),
    // first_class_pass only, else NULL.
    passPeriod: text("pass_period").$type<StorePassPeriod>(),
    title: text("title").notNull(),
    demo: boolean("demo").notNull(),
    status: text("status").$type<StoreProductStatus>().notNull(),
    // Optimistic fence for staff edits, like content_items.version.
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    // Migration 0027: staff principals (or `operator:<os user>` for the demo seed); `system:pre-0027` where the audit has no row.
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
  },
  (t) => [
    check("store_products_product_id_check", sql`${t.productId} ~ '^[a-z0-9][a-z0-9._]{0,99}$'`),
    check("store_products_kind_check", sql`${t.kind} IN ('hint_pack', 'first_class_pass', 'miles_pack')`),
    check("store_products_pass_period_check", sql`${t.passPeriod} IN ('P1M', 'P1Y')`),
    check("store_products_status_check", sql`${t.status} IN ('active', 'retired')`),
    check("store_products_title_check", sql`length(${t.title}) BETWEEN 1 AND 100`),
    check("store_products_version_check", sql`${t.version} >= 1`),
    // A hint pack has a hint count only; a Miles pack a Miles amount only; a Pass a period only. (`IS NOT NULL` is explicit: a NULL BETWEEN would pass a CHECK.)
    check(
      "store_products_kind_rule_check",
      sql`(${t.kind} = 'hint_pack' AND ${t.hints} IS NOT NULL AND ${t.hints} BETWEEN 1 AND 1000 AND ${t.miles} IS NULL AND ${t.passPeriod} IS NULL) OR (${t.kind} = 'miles_pack' AND ${t.miles} IS NOT NULL AND ${t.miles} BETWEEN 1 AND 1000000 AND ${t.hints} IS NULL AND ${t.passPeriod} IS NULL) OR (${t.kind} = 'first_class_pass' AND ${t.hints} IS NULL AND ${t.miles} IS NULL AND ${t.passPeriod} IS NOT NULL)`,
    ),
  ],
);

/**
 * The per-player token handed to the stores (Apple appAccountToken, Google obfuscatedExternalAccountId) so a purchase can be tied
 * to its buyer without the Firebase uid reaching a store. Random, created on first read of GET /v1/me/entitlements, never derived
 * from the uid. Deleted with the player (user ruling R4: account deletion is final).
 */
export const storeAccounts = pgTable("store_accounts", {
  playerId: text("player_id")
    .primaryKey()
    .references(() => players.id, { onDelete: "cascade" }),
  commerceToken: uuid("commerce_token").notNull().unique().defaultRandom(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * One verified store transaction, granted once. UNIQUE (store, transaction_ref) is the idempotency key across every player: the
 * second claimant of a reference is refused. `granted_hints` / `granted_miles` / `granted_until` snapshot what was granted, so a later catalog edit
 * never changes a past grant. Apple: transaction_ref = transactionId, original_ref = originalTransactionId. Written only by
 * src/purchases/purchase-grant.ts inside PlayerBalance.update. Append-only from migration 0027, with the same triggers as the
 * ledgers (UPDATE and TRUNCATE refused; DELETE only from the `players` cascade).
 */
export const storeTransactions = pgTable(
  "store_transactions",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    store: text("store").$type<StoreName>().notNull(),
    transactionRef: text("transaction_ref").notNull(),
    playerId: text("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    productId: text("product_id")
      .notNull()
      .references(() => storeProducts.productId, { onDelete: "restrict" }),
    kind: text("kind").$type<StoreProductKind>().notNull(),
    environment: text("environment").$type<StoreEnvironment>().notNull(),
    orderId: text("order_id"),
    // Subscriptions only: the first transaction of the chain (Apple originalTransactionId; Google first purchaseToken).
    originalRef: text("original_ref"),
    purchasedAt: timestamp("purchased_at", { withTimezone: true }).notNull(),
    grantedHints: integer("granted_hints"),
    grantedMiles: integer("granted_miles"),
    grantedUntil: timestamp("granted_until", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("store_transactions_store_ref").on(t.store, t.transactionRef),
    index("store_transactions_player").on(t.playerId),
    index("store_transactions_product").on(t.productId),
    check("store_transactions_store_check", sql`${t.store} IN ('apple', 'google')`),
    check("store_transactions_kind_check", sql`${t.kind} IN ('hint_pack', 'first_class_pass', 'miles_pack')`),
    check("store_transactions_environment_check", sql`${t.environment} IN ('production', 'sandbox', 'fake')`),
    check("store_transactions_granted_hints_check", sql`${t.grantedHints} IS NULL OR ${t.grantedHints} > 0`),
    check("store_transactions_granted_miles_check", sql`${t.grantedMiles} IS NULL OR ${t.grantedMiles} > 0`),
    check(
      "store_transactions_kind_rule_check",
      sql`(${t.kind} = 'hint_pack' AND ${t.grantedHints} IS NOT NULL AND ${t.grantedMiles} IS NULL AND ${t.grantedUntil} IS NULL AND ${t.originalRef} IS NULL) OR (${t.kind} = 'miles_pack' AND ${t.grantedMiles} IS NOT NULL AND ${t.grantedHints} IS NULL AND ${t.grantedUntil} IS NULL AND ${t.originalRef} IS NULL) OR (${t.kind} = 'first_class_pass' AND ${t.grantedHints} IS NULL AND ${t.grantedMiles} IS NULL AND ${t.grantedUntil} IS NOT NULL AND ${t.originalRef} IS NOT NULL)`,
    ),
  ],
);

/**
 * One Pass subscription chain per (store, original_ref); the owner is set once (a later claim by another player is refused).
 * `players.first_class_until` is recomputed from the player's `active` and `grace` rows. Statuses beyond `active` are written by
 * the store-notification wave (P4); they are pinned here so that wave needs no CHECK change.
 */
export const storeSubscriptions = pgTable(
  "store_subscriptions",
  {
    store: text("store").$type<StoreName>().notNull(),
    originalRef: text("original_ref").notNull(),
    playerId: text("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    productId: text("product_id")
      .notNull()
      .references(() => storeProducts.productId, { onDelete: "restrict" }),
    status: text("status").$type<StoreSubscriptionStatus>().notNull(),
    /** The entitlement end (equals the grace end during grace). */
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** The stale-comparison key: the expiry of the transaction/period the state belongs to (a grace end is later than it). */
    periodExpiresAt: timestamp("period_expires_at", { withTimezone: true }).notNull(),
    /** When the store's view of this state was taken (Apple signedDate, Google our DB time before the Play read, the app's claim = DB now). */
    stateAsOf: timestamp("state_as_of", { withTimezone: true }).notNull(),
    lastEventAt: timestamp("last_event_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "store_subscriptions_pk", columns: [t.store, t.originalRef] }),
    index("store_subscriptions_player").on(t.playerId),
    index("store_subscriptions_product").on(t.productId),
    check("store_subscriptions_store_check", sql`${t.store} IN ('apple', 'google')`),
    check(
      "store_subscriptions_status_check",
      sql`${t.status} IN ('active', 'grace', 'billing_retry', 'on_hold', 'expired', 'revoked')`,
    ),
  ],
);

/**
 * A tombstone of every store reference ever granted (docs/plans/purchases.md R4): no player data, no foreign key, never cascaded.
 * `kind` transaction = a store_transactions reference, subscription = a store_subscriptions original_ref. Account deletion removes
 * the purchase rows but not this one, so an old receipt can never be granted a second time to a new account. Written only by
 * src/purchases/purchase-grant.ts.
 */
export const storeClaims = pgTable(
  "store_claims",
  {
    store: text("store").$type<StoreName>().notNull(),
    kind: text("kind").$type<StoreClaimKind>().notNull(),
    ref: text("ref").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "store_claims_pk", columns: [t.store, t.kind, t.ref] }),
    check("store_claims_store_check", sql`${t.store} IN ('apple', 'google')`),
    check("store_claims_kind_check", sql`${t.kind} IN ('transaction', 'subscription')`),
  ],
);

/**
 * A refunded consumable (docs/plans/store-lifecycle.md, T35): one row per (store, transaction_ref), written with its clawback posting in
 * the same transaction. `clawed` is what was taken back (at most what the player still held); `granted - clawed` is the spent part, kept
 * for audit and never collected. Append-only like store_transactions (UPDATE and TRUNCATE refused; DELETE only from the `players`
 * cascade). Written only by src/purchases/purchase-grant.ts.
 */
export const storeRefunds = pgTable(
  "store_refunds",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    store: text("store").$type<StoreName>().notNull(),
    transactionRef: text("transaction_ref").notNull(),
    playerId: text("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    productId: text("product_id").notNull(),
    kind: text("kind").$type<StoreRefundKind>().notNull(),
    granted: integer("granted").notNull(),
    clawed: integer("clawed").notNull(),
    source: text("source").$type<StoreRefundSource>().notNull(),
    refundedAt: timestamp("refunded_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("store_refunds_store_ref").on(t.store, t.transactionRef),
    index("store_refunds_player").on(t.playerId),
    check("store_refunds_store_check", sql`${t.store} IN ('apple', 'google')`),
    check("store_refunds_kind_check", sql`${t.kind} IN ('hint_pack', 'miles_pack')`),
    check("store_refunds_source_check", sql`${t.source} IN ('apple_notification', 'google_rtdn', 'google_voided', 'apple_catchup')`),
    check("store_refunds_granted_check", sql`${t.granted} > 0`),
    check("store_refunds_clawed_check", sql`${t.clawed} >= 0 AND ${t.clawed} <= ${t.granted}`),
  ],
);

/**
 * Every LevelPlay rewarded-ad callback that passed its signature (migration 0046, T32; docs/plans/rewarded-ad-hint.md). UNIQUE (network,
 * event_id) is the global dedupe key. `granted` rows are the cap's count and carry the ledger row (kind ad_reward, ref = event_id);
 * `capped` and `orphan` rows record an event that paid nothing, so a late retry is never counted on a new day. `player_id` is null for an
 * orphan (an unknown or guest token) and cascades with the player (user ruling R4: account deletion is final); `local_date` is null
 * for an orphan. Append-only from migration 0046 with the 0027 trigger (UPDATE refused; DELETE only as the players cascade). No token,
 * principal text or signature is stored. Written only by src/ads/ad-rewards.service.ts.
 */
export const adRewardEvents = pgTable(
  "ad_reward_events",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    network: text("network").notNull().default("levelplay"),
    eventId: text("event_id").notNull(),
    playerId: text("player_id").references(() => players.id, { onDelete: "cascade" }),
    localDate: date("local_date", { mode: "string" }),
    outcome: text("outcome").$type<AdRewardOutcome>().notNull(),
    /** The callback's own time (UTC), or the database clock when it claimed to be more than 15 minutes ahead. */
    eventTime: timestamp("event_time", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("ad_reward_events_network_event").on(t.network, t.eventId),
    // The cap's two counts: a local day, and a rolling 24 hours by event time.
    index("ad_reward_events_granted_day").on(t.playerId, t.localDate).where(sql`${t.outcome} = 'granted'`),
    index("ad_reward_events_granted_time").on(t.playerId, t.eventTime).where(sql`${t.outcome} = 'granted'`),
    index("ad_reward_events_received").on(t.receivedAt),
    check("ad_reward_events_outcome_check", sql`${t.outcome} IN ('granted', 'capped', 'orphan')`),
    check("ad_reward_events_event_id_check", sql`${t.eventId} ~ '^[A-Za-z0-9_-]{1,64}$'`),
  ],
);

/**
 * Store notification ids already applied (Apple notificationUUID, Google messageId): the idempotency record. The id is inserted in the
 * same transaction as the effects, so a crash leaves no id without its effect. Pruned after 90 days by the worker. No player data.
 */
export const storeNotifications = pgTable(
  "store_notifications",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    store: text("store").$type<StoreName>().notNull(),
    notificationId: text("notification_id").notNull(),
    type: text("type").notNull(),
    subtype: text("subtype"),
    /** What the handler did with it (set in the same transaction as the id). */
    outcome: text("outcome").$type<StoreNotificationOutcome>().notNull(),
    /** The store's own time of the event (Apple signedDate, Google event time). */
    eventAt: timestamp("event_at", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("store_notifications_store_id").on(t.store, t.notificationId),
    index("store_notifications_received").on(t.receivedAt),
    check("store_notifications_store_check", sql`${t.store} IN ('apple', 'google')`),
    check("store_notifications_id_check", sql`char_length(${t.notificationId}) BETWEEN 1 AND 256`),
    check("store_notifications_type_check", sql`char_length(${t.type}) BETWEEN 1 AND 64`),
    check("store_notifications_outcome_check", sql`${t.outcome} IN ('applied', 'stale', 'ignored', 'unknown_ref', 'tombstoned')`),
    check("store_notifications_subtype_check", sql`${t.subtype} IS NULL OR char_length(${t.subtype}) BETWEEN 1 AND 64`),
  ],
);

/**
 * Durable acknowledge queue for Google purchases (replaces the in-memory retry chain): a row is inserted in the grant transaction while
 * the purchase is unacknowledged and deleted when the acknowledge succeeds. Player-less, no PII; the token is never logged. Google
 * auto-refunds a purchase left unacknowledged for 3 days.
 */
export const storeAckQueue = pgTable(
  "store_ack_queue",
  {
    store: text("store").$type<StoreName>().notNull(),
    purchaseToken: text("purchase_token").notNull(),
    productId: text("product_id").notNull(),
    kind: text("kind").$type<StoreProductKind>().notNull(),
    subscription: boolean("subscription").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull(),
    attempts: integer("attempts").notNull().default(0),
  },
  (t) => [
    primaryKey({ name: "store_ack_queue_pk", columns: [t.store, t.purchaseToken] }),
    index("store_ack_queue_due").on(t.nextAttemptAt),
    check("store_ack_queue_store_check", sql`${t.store} IN ('google')`),
    check("store_ack_queue_kind_check", sql`${t.kind} IN ('hint_pack', 'first_class_pass', 'miles_pack')`),
    check("store_ack_queue_attempts_check", sql`${t.attempts} >= 0`),
  ],
);

/**
 * Hourly store jobs (Apple history catch-up, Google voided sweep, notification retention): `last_success_at` and a lease by database
 * time, so several instances do not repeat a job. Written only by src/purchases/purchase-grant.ts.
 */
export const storeSweepState = pgTable(
  "store_sweep_state",
  {
    job: text("job").primaryKey(),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
  },
  (t) => [check("store_sweep_state_job_check", sql`char_length(${t.job}) BETWEEN 1 AND 64`)],
);

export type PlayerRow = typeof players.$inferSelect;
export type RoundRow = typeof rounds.$inferSelect;
export type TripRow = typeof trips.$inferSelect;
export type PlayerCountersRow = typeof playerCounters.$inferSelect;
export type ClipperCardRow = typeof playerClipperCards.$inferSelect;
export type FieldAwardRow = typeof playerFieldAwards.$inferSelect;
export type ContentItemRow = typeof contentItems.$inferSelect;
export type EditorialItemRow = typeof editorialItems.$inferSelect;
export type ContentDocumentRow = typeof contentDocuments.$inferSelect;
export type ContentImportRow = typeof contentImports.$inferSelect;
export type StoreProductRow = typeof storeProducts.$inferSelect;
export type StoreTransactionRow = typeof storeTransactions.$inferSelect;
export type StoreSubscriptionRow = typeof storeSubscriptions.$inferSelect;
export type StoreRefundRow = typeof storeRefunds.$inferSelect;

/** Raw bytes: node-postgres sends and returns a Buffer for bytea. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

/**
 * The Admin's refresh-token families (docs/plans/admin-session-refresh.md R1, migration 0034). One row per family; `envelope` is the
 * Admin's own encrypted Firebase refresh token (opaque here: never decrypted, never logged). No foreign key to `players`: an Admin
 * account may have no player row. Timestamps come from the database clock (no defaults). Written only by src/admin-refresh/.
 */
export const adminRefreshFamilies = pgTable(
  "admin_refresh_families",
  {
    familyId: uuid("family_id").primaryKey(),
    principal: text("principal").notNull(),
    envelope: bytea("envelope").notNull(),
    state: text("state").$type<AdminRefreshFamilyState>().notNull(),
    revokeReason: text("revoke_reason").$type<AdminRefreshRevokeReason>(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    absoluteExpiresAt: timestamp("absolute_expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    check("admin_refresh_families_principal_check", sql`length(${t.principal}) BETWEEN 1 AND 256 AND ${t.principal} LIKE 'firebase:%:_%'`),
    check("admin_refresh_families_envelope_check", sql`octet_length(${t.envelope}) BETWEEN 1 AND 4096`),
    check("admin_refresh_families_state_check", sql`${t.state} IN ('active', 'revoked')`),
    check("admin_refresh_families_revoke_reason_check", sql`${t.revokeReason} IS NULL OR ${t.revokeReason} IN ('reused', 'signed_out', 'role_revoked', 'blocked', 'evicted')`),
    check("admin_refresh_families_reason_rule_check", sql`(${t.state} = 'active') = (${t.revokeReason} IS NULL)`),
    check("admin_refresh_families_revoked_at_rule_check", sql`(${t.state} = 'revoked') = (${t.revokedAt} IS NOT NULL)`),
    check("admin_refresh_families_absolute_check", sql`${t.absoluteExpiresAt} > ${t.createdAt} AND ${t.absoluteExpiresAt} <= ${t.createdAt} + interval '14 days 5 minutes'`),
    index("admin_refresh_families_principal_active").on(t.principal).where(sql`${t.state} = 'active'`),
    index("admin_refresh_families_absolute").on(t.absoluteExpiresAt),
  ],
);

/** One row per token of a family: only the SHA-256 of the opaque token is stored. Exactly one `current` row per family (partial unique index). */
export const adminRefreshTokens = pgTable(
  "admin_refresh_tokens",
  {
    tokenHash: bytea("token_hash").primaryKey(),
    familyId: uuid("family_id")
      .notNull()
      .references(() => adminRefreshFamilies.familyId, { onDelete: "cascade" }),
    state: text("state").$type<AdminRefreshTokenState>().notNull(),
    successorHash: bytea("successor_hash"),
    usedAt: timestamp("used_at", { withTimezone: true }),
    idleExpiresAt: timestamp("idle_expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    check("admin_refresh_tokens_hash_check", sql`octet_length(${t.tokenHash}) = 32`),
    check("admin_refresh_tokens_successor_hash_check", sql`${t.successorHash} IS NULL OR octet_length(${t.successorHash}) = 32`),
    check("admin_refresh_tokens_state_check", sql`${t.state} IN ('current', 'used')`),
    check("admin_refresh_tokens_used_rule_check", sql`(${t.state} = 'used') = (${t.successorHash} IS NOT NULL AND ${t.usedAt} IS NOT NULL)`),
    uniqueIndex("admin_refresh_tokens_one_current").on(t.familyId).where(sql`${t.state} = 'current'`),
    index("admin_refresh_tokens_family_idle").on(t.familyId, t.idleExpiresAt),
  ],
);

/**
 * Marketplace (docs/plans/marketplace.md, migration 0036): affiliate-only products, no checkout (ruling 2026-11-26). Two levels:
 * a row with `parent_id` NULL is a category ("Books"), a row with a parent is a subcategory ("Kids"). Only the staff importer
 * (src/marketplace/marketplace.service.ts) and, since migration 0050 (T51, ruling M7), staff create and rename write categories; both only
 * ever hang a subcategory under a top-level row. `version` fences a rename; `updated_*` stay NULL until the first one. The slug never changes.
 */
export const marketplaceCategories = pgTable(
  "marketplace_categories",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    parentId: bigint("parent_id", { mode: "number" }).references((): AnyPgColumn => marketplaceCategories.id),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    sortOrder: integer("sort_order").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    createdBy: text("created_by").notNull(),
    version: integer("version").notNull().default(1),
    updatedAt: timestamp("updated_at", { withTimezone: true }),
    updatedBy: text("updated_by"),
  },
  (t) => [
    uniqueIndex("marketplace_categories_top_slug").on(t.slug).where(sql`${t.parentId} IS NULL`),
    uniqueIndex("marketplace_categories_sub_slug").on(t.parentId, t.slug).where(sql`${t.parentId} IS NOT NULL`),
    check("marketplace_categories_slug_check", sql`${t.slug} ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(${t.slug}) <= 80`),
    check("marketplace_categories_name_check", sql`length(${t.name}) BETWEEN 1 AND 80`),
    check("marketplace_categories_sort_order_check", sql`${t.sortOrder} >= 0`),
    check("marketplace_categories_created_by_check", sql`length(${t.createdBy}) BETWEEN 1 AND 256`),
    check("marketplace_categories_version_check", sql`${t.version} >= 1`),
    check("marketplace_categories_updated_by_check", sql`length(${t.updatedBy}) BETWEEN 1 AND 256`),
    check("marketplace_categories_updated_pair_check", sql`(${t.updatedAt} IS NULL) = (${t.updatedBy} IS NULL)`),
  ],
);

/**
 * One affiliate product. Bookshop rows are keyed by ISBN (re-imports update them, brief M5); `slug` is set once at insert and never
 * changes, so website links stay valid. Text is plain (M4): the importer refuses markup and control characters. The sheet's `<script>`
 * widget is never stored (M2). `category_id` is a subcategory. `image_media_id` is an optional override image (M6); public reads
 * show it only while that media item is published. `version` fences staff edits.
 */
export const marketplaceProducts = pgTable(
  "marketplace_products",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    author: text("author").notNull(),
    categoryId: bigint("category_id", { mode: "number" })
      .notNull()
      .references(() => marketplaceCategories.id),
    retailer: text("retailer").$type<MarketplaceRetailer>().notNull(),
    affiliateUrl: text("affiliate_url").notNull(),
    isbn: text("isbn"),
    description: text("description").notNull(),
    imageMediaId: bigint("image_media_id", { mode: "number" }).references(() => mediaItems.id),
    published: boolean("published").notNull().default(false),
    featured: boolean("featured").notNull().default(false),
    sourceRow: integer("source_row"),
    /** True while `affiliate_url` was set by a staff edit; a re-import that rewrites the link clears it (T51). */
    linkByStaff: boolean("link_by_staff").notNull().default(false),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
  },
  (t) => [
    uniqueIndex("marketplace_products_slug").on(t.slug),
    uniqueIndex("marketplace_products_isbn").on(t.isbn),
    index("marketplace_products_category_published").on(t.categoryId, t.published),
    index("marketplace_products_image_media_id").on(t.imageMediaId),
    check("marketplace_products_slug_check", sql`${t.slug} ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND ${t.slug} ~ '[a-z]' AND length(${t.slug}) <= 100`),
    check("marketplace_products_title_check", sql`length(${t.title}) BETWEEN 1 AND 300`),
    check("marketplace_products_author_check", sql`length(${t.author}) BETWEEN 1 AND 300`),
    check("marketplace_products_retailer_check", sql`${t.retailer} IN ('bookshop')`),
    check("marketplace_products_affiliate_url_check", sql`${t.affiliateUrl} ~ '^https://' AND length(${t.affiliateUrl}) <= 2048`),
    check("marketplace_products_isbn_check", sql`${t.isbn} ~ '^[0-9]{13}$'`),
    check("marketplace_products_bookshop_isbn_check", sql`${t.retailer} <> 'bookshop' OR ${t.isbn} IS NOT NULL`),
    check("marketplace_products_description_check", sql`length(${t.description}) BETWEEN 1 AND 10000`),
    check("marketplace_products_source_row_check", sql`${t.sourceRow} >= 1`),
    check("marketplace_products_version_check", sql`${t.version} >= 1`),
    check("marketplace_products_created_by_check", sql`length(${t.createdBy}) BETWEEN 1 AND 256`),
    check("marketplace_products_updated_by_check", sql`length(${t.updatedBy}) BETWEEN 1 AND 256`),
  ],
);

/**
 * Community forum (docs/plans/community-forum.md T43, migration 0047). Plain text only; nothing here references the media tables. All
 * timestamps are written from the database clock by the services. Ids are bigint identities read as JSON integers (safe below 2^53).
 */
export const forumVisibleSeq = pgSequence("forum_visible_seq");

/** Seeded by the migration with the four client category names, no descriptions. Staff add or rename; there is no delete. */
export const forumCategories = pgTable(
  "forum_categories",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    position: integer("position").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("forum_categories_slug").on(t.slug),
    check("forum_categories_slug_check", sql`${t.slug} ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(${t.slug}) BETWEEN 3 AND 60`),
    check("forum_categories_name_check", sql`char_length(${t.name}) BETWEEN 1 AND 80`),
  ],
);

/** Admin-written topics. `slug` and `category_id` never change. `last_activity_at` only orders the list and can read stale-high after an erasure. */
export const forumTopics = pgTable(
  "forum_topics",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    categoryId: bigint("category_id", { mode: "number" })
      .notNull()
      .references(() => forumCategories.id, { onDelete: "restrict" }),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    status: text("status").$type<ForumTopicStatus>().notNull().default("published"),
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    lockedBy: text("locked_by"),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull().defaultNow(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("forum_topics_category_slug").on(t.categoryId, t.slug),
    index("forum_topics_activity").on(t.categoryId, t.lastActivityAt.desc(), t.id.desc()).where(sql`${t.status} = 'published'`),
    check("forum_topics_slug_check", sql`${t.slug} ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(${t.slug}) BETWEEN 3 AND 60`),
    check("forum_topics_title_check", sql`char_length(${t.title}) BETWEEN 3 AND 120`),
    check("forum_topics_body_check", sql`char_length(${t.body}) BETWEEN 1 AND 20000`),
    check("forum_topics_status_check", sql`${t.status} IN ('published', 'hidden')`),
    check("forum_topics_locked_check", sql`(${t.lockedAt} IS NULL) = (${t.lockedBy} IS NULL)`),
    check("forum_topics_created_by_check", sql`char_length(${t.createdBy}) BETWEEN 1 AND 256`),
  ],
);

/**
 * Member comments. `author_id` cascades with the player (erasure deletes every comment, removed ones too). Every state change goes through
 * `transitionComment` (src/forum/forum-comment-state.ts). `visible_seq` (from `forum_visible_seq`) is assigned when the comment first
 * becomes visible and orders the thread. One pending comment per member is a unique index.
 */
export const forumComments = pgTable(
  "forum_comments",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    topicId: bigint("topic_id", { mode: "number" })
      .notNull()
      .references(() => forumTopics.id, { onDelete: "restrict" }),
    authorId: text("author_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    state: text("state").$type<ForumCommentState>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    visibleAt: timestamp("visible_at", { withTimezone: true }),
    visibleSeq: bigint("visible_seq", { mode: "number" }),
    approvedBy: text("approved_by"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    removedBy: text("removed_by"),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    removalReason: text("removal_reason"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    index("forum_comments_thread").on(t.topicId, t.visibleSeq).where(sql`${t.visibleSeq} IS NOT NULL AND ${t.state} IN ('visible', 'removed')`),
    index("forum_comments_visible_count").on(t.topicId).where(sql`${t.state} = 'visible'`),
    index("forum_comments_trusted").on(t.authorId).where(sql`${t.approvedAt} IS NOT NULL`),
    uniqueIndex("forum_comments_one_pending").on(t.authorId).where(sql`${t.state} = 'pending'`),
    index("forum_comments_queue").on(t.createdAt, t.id).where(sql`${t.state} = 'pending'`),
    index("forum_comments_author").on(t.authorId, t.createdAt.desc()),
    check("forum_comments_state_check", sql`${t.state} IN ('pending', 'visible', 'removed', 'deleted')`),
    check("forum_comments_body_check", sql`char_length(${t.body}) <= 2000`),
    // A deleted comment has its body wiped; every other state has one.
    check("forum_comments_deleted_body_check", sql`(${t.state} = 'deleted') = (${t.body} = '')`),
    check("forum_comments_deleted_at_check", sql`(${t.state} = 'deleted') = (${t.deletedAt} IS NOT NULL)`),
    check("forum_comments_visible_check", sql`${t.state} <> 'visible' OR ${t.visibleAt} IS NOT NULL`),
    check("forum_comments_visible_seq_check", sql`(${t.visibleAt} IS NULL) = (${t.visibleSeq} IS NULL)`),
    check("forum_comments_approved_check", sql`(${t.approvedBy} IS NULL) = (${t.approvedAt} IS NULL)`),
    check(
      "forum_comments_removed_check",
      sql`(${t.state} = 'removed') = (${t.removedBy} IS NOT NULL AND ${t.removedAt} IS NOT NULL AND ${t.removalReason} IS NOT NULL) AND (${t.removedBy} IS NULL) = (${t.removedAt} IS NULL) AND (${t.removedAt} IS NULL) = (${t.removalReason} IS NULL)`,
    ),
    check("forum_comments_removal_reason_check", sql`${t.removalReason} IS NULL OR char_length(${t.removalReason}) BETWEEN 1 AND 500`),
  ],
);

/** One like per member per comment. Both sides cascade. */
export const forumLikes = pgTable(
  "forum_likes",
  {
    commentId: bigint("comment_id", { mode: "number" })
      .notNull()
      .references(() => forumComments.id, { onDelete: "cascade" }),
    memberId: text("member_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "forum_likes_pk", columns: [t.commentId, t.memberId] }), index("forum_likes_member").on(t.memberId, t.commentId)],
);

/** A member's report of a comment. The report outlives an erased reporter (`reporter_id` -> NULL). One per member per comment. */
export const forumReports = pgTable(
  "forum_reports",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    commentId: bigint("comment_id", { mode: "number" })
      .notNull()
      .references(() => forumComments.id, { onDelete: "cascade" }),
    reporterId: text("reporter_id").references(() => players.id, { onDelete: "set null" }),
    reason: text("reason").$type<ForumReportReason>().notNull(),
    note: text("note"),
    status: text("status").$type<ForumReportStatus>().notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionReason: text("decision_reason"),
  },
  (t) => [
    uniqueIndex("forum_reports_comment_reporter").on(t.commentId, t.reporterId),
    index("forum_reports_open").on(t.createdAt, t.id).where(sql`${t.status} = 'open'`),
    check("forum_reports_reason_check", sql`${t.reason} IN ('spam', 'abuse', 'off_topic', 'inappropriate', 'other')`),
    check("forum_reports_status_check", sql`${t.status} IN ('open', 'dismissed', 'actioned')`),
    check("forum_reports_note_check", sql`${t.note} IS NULL OR char_length(${t.note}) <= 500`),
    check(
      "forum_reports_decided_check",
      sql`(${t.status} = 'open') = (${t.decidedBy} IS NULL) AND (${t.decidedBy} IS NULL) = (${t.decidedAt} IS NULL) AND (${t.decidedBy} IS NULL) = (${t.decisionReason} IS NULL)`,
    ),
  ],
);

/**
 * Suspensions and bans. `member_id` has NO foreign key (like `account_roles`): erasing game data never lifts a sanction. Active =
 * lifted_at IS NULL AND (ends_at IS NULL OR ends_at > now), judged at read time with the database clock; there is no expiry job.
 */
export const forumSanctions = pgTable(
  "forum_sanctions",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    memberId: text("member_id").notNull(),
    kind: text("kind").$type<ForumSanctionKind>().notNull(),
    reason: text("reason").notNull(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull().defaultNow(),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    issuedBy: text("issued_by").notNull(),
    liftedAt: timestamp("lifted_at", { withTimezone: true }),
    liftedBy: text("lifted_by"),
    liftReason: text("lift_reason"),
  },
  (t) => [
    uniqueIndex("forum_sanctions_one_ban").on(t.memberId).where(sql`${t.kind} = 'ban' AND ${t.liftedAt} IS NULL`),
    index("forum_sanctions_member").on(t.memberId, t.id.desc()),
    check("forum_sanctions_kind_check", sql`${t.kind} IN ('suspension', 'ban')`),
    check("forum_sanctions_member_check", sql`char_length(${t.memberId}) BETWEEN 1 AND 512`),
    check("forum_sanctions_reason_check", sql`char_length(${t.reason}) BETWEEN 1 AND 500`),
    check("forum_sanctions_issued_by_check", sql`char_length(${t.issuedBy}) BETWEEN 1 AND 256`),
    check("forum_sanctions_ends_check", sql`(${t.kind} = 'ban') = (${t.endsAt} IS NULL) AND (${t.endsAt} IS NULL OR ${t.endsAt} > ${t.startsAt})`),
    check(
      "forum_sanctions_lifted_check",
      sql`(${t.liftedAt} IS NULL) = (${t.liftedBy} IS NULL) AND (${t.liftedAt} IS NULL) = (${t.liftReason} IS NULL)`,
    ),
    check("forum_sanctions_lift_reason_check", sql`${t.liftReason} IS NULL OR char_length(${t.liftReason}) BETWEEN 1 AND 500`),
  ],
);

/**
 * A member's appeal of a sanction or of a removal (exactly one target; one appeal per target, ever). `member_id` has no foreign key: an
 * appeal of a sanction survives erasure with its body blanked and `erased_at` stamped (ForumErasure, G9); an appeal of a removal dies with the comment.
 */
export const forumAppeals = pgTable(
  "forum_appeals",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    memberId: text("member_id").notNull(),
    sanctionId: bigint("sanction_id", { mode: "number" }).references(() => forumSanctions.id),
    commentId: bigint("comment_id", { mode: "number" }).references(() => forumComments.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    erasedAt: timestamp("erased_at", { withTimezone: true }),
    status: text("status").$type<ForumAppealStatus>().notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionReason: text("decision_reason"),
  },
  (t) => [
    uniqueIndex("forum_appeals_sanction").on(t.sanctionId),
    uniqueIndex("forum_appeals_comment").on(t.commentId),
    index("forum_appeals_open").on(t.createdAt, t.id).where(sql`${t.status} = 'open'`),
    index("forum_appeals_member").on(t.memberId, t.id.desc()),
    check("forum_appeals_member_check", sql`char_length(${t.memberId}) BETWEEN 1 AND 512`),
    check("forum_appeals_target_check", sql`(${t.sanctionId} IS NULL) <> (${t.commentId} IS NULL)`),
    check("forum_appeals_body_check", sql`char_length(${t.body}) <= 1000 AND (char_length(${t.body}) >= 1 OR ${t.erasedAt} IS NOT NULL)`),
    check("forum_appeals_status_check", sql`${t.status} IN ('open', 'accepted', 'rejected')`),
    check(
      "forum_appeals_decided_check",
      sql`(${t.status} = 'open') = (${t.decidedBy} IS NULL) AND (${t.decidedBy} IS NULL) = (${t.decidedAt} IS NULL) AND (${t.decidedBy} IS NULL) = (${t.decisionReason} IS NULL)`,
    ),
  ],
);

/**
 * Append-only log of moderation actions (migration 0047 adds the 0027 refuse triggers: UPDATE, DELETE and TRUNCATE all refused). No foreign
 * keys, so no cascade can touch it; it survives account erasure with principal text and the staff reason (user ruling U-1). `detail` holds
 * ids and counts only (a CHECK on its keys), never comment text. System actions use the actor `system:forum`.
 */
export const forumModerationActions = pgTable(
  "forum_moderation_actions",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    actor: text("actor").notNull(),
    kind: text("kind").$type<ForumActionKind>().notNull(),
    reason: text("reason"),
    memberId: text("member_id"),
    commentId: bigint("comment_id", { mode: "number" }),
    topicId: bigint("topic_id", { mode: "number" }),
    sanctionId: bigint("sanction_id", { mode: "number" }),
    appealId: bigint("appeal_id", { mode: "number" }),
    reportId: bigint("report_id", { mode: "number" }),
    detail: jsonb("detail").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("forum_moderation_actions_member").on(t.memberId, t.id.desc()),
    check("forum_moderation_actions_actor_check", sql`char_length(${t.actor}) BETWEEN 1 AND 256`),
    check(
      "forum_moderation_actions_kind_check",
      sql`${t.kind} IN ('category_create', 'category_edit', 'topic_create', 'topic_edit', 'topic_hide', 'topic_unhide', 'topic_lock', 'topic_unlock', 'comment_approve', 'comment_remove', 'comment_restore', 'report_dismiss', 'sanction_suspend', 'sanction_ban', 'sanction_lift', 'appeal_accept', 'appeal_reject')`,
    ),
    // Only these kinds may omit the reason; every other kind needs a non-blank one (it is shown to the member).
    check(
      "forum_moderation_actions_reason_check",
      sql`${t.kind} IN ('category_create', 'category_edit', 'topic_create', 'topic_edit', 'comment_approve') OR coalesce(char_length(btrim(${t.reason})), 0) >= 1`,
    ),
    check("forum_moderation_actions_reason_length_check", sql`${t.reason} IS NULL OR char_length(${t.reason}) <= 500`),
    check(
      "forum_moderation_actions_detail_check",
      sql`${t.detail} - ARRAY['categoryId', 'topicId', 'commentId', 'sanctionId', 'appealId', 'reportIds', 'count', 'noop', 'decision', 'previousStatus', 'previousState', 'endsAt', 'fields', 'reasonLength'] = '{}'::jsonb`,
    ),
  ],
);

/**
 * Leaderboard snapshot (T58, docs/plans/leaderboards.md, migration 0051): one row per listed player, rebuilt every 5 minutes by
 * LeaderboardService.rebuild (DELETE then INSERT in one transaction). `sort_callsign` is the Callsign at the rebuild and only orders and pages
 * the board; the shown Callsign is joined live from `players`. No foreign key on purpose: the live join drops deleted players, and a
 * key would make account deletion wait on (or be blocked by) the rebuild.
 */
export const leaderboardEntries = pgTable(
  "leaderboard_entries",
  {
    playerId: text("player_id").primaryKey(),
    statusPoints: integer("status_points").notNull(),
    sortCallsign: text("sort_callsign").notNull(),
    rank: text("rank").notNull(),
    // Competition rank ("1, 2, 2, 4") on the global board and within `rank`.
    position: integer("position").notNull(),
    rankPosition: integer("rank_position").notNull(),
  },
  (t) => [
    index("leaderboard_entries_global").on(t.statusPoints.desc(), sql`${t.sortCallsign} COLLATE "C"`),
    index("leaderboard_entries_rank").on(t.rank, t.statusPoints.desc(), sql`${t.sortCallsign} COLLATE "C"`),
    check("leaderboard_entries_rank_check", sql`${t.rank} IN ${RANK_LIST}`),
    check("leaderboard_entries_position_check", sql`${t.position} >= 1 AND ${t.rankPosition} >= 1 AND ${t.statusPoints} >= 0`),
  ],
);

/** The one row saying when the leaderboard snapshot was last rebuilt (T58). Written in the rebuild's transaction. */
export const leaderboardState = pgTable(
  "leaderboard_state",
  {
    id: integer("id").primaryKey(),
    refreshedAt: timestamp("refreshed_at", { withTimezone: true }).notNull(),
  },
  (t) => [check("leaderboard_state_one_row_check", sql`${t.id} = 1`)],
);
