import { getTableConfig, PgDialect, type PgTable } from "drizzle-orm/pg-core";
import { HINT_LEDGER_KINDS, MILES_LEDGER_KINDS } from "../src/balance/ledger-kinds.js";
import {
  ACCOUNT_ROLES,
  AD_REWARD_OUTCOMES,
  ADMIN_AUDIT_ACTIONS,
  STORED_DOCUMENT_NAMES,
  CONTENT_SOURCES,
  CONTENT_STATUSES,
  DECK_FORMATS,
  EDITORIAL_KINDS,
  EDITORIAL_STATUSES,
  MEDIA_CONTENT_TYPES,
  MEDIA_LICENCE_WAIVERS,
  MEDIA_PUBLISHABLE_RIGHTS,
  MEDIA_REVIEW_DECISIONS,
  MEDIA_RIGHTS_STATEMENTS,
  MEDIA_STATES,
  MEDIA_UPLOAD_OPERATIONS,
  PREP_STAGES,
  RELEASE_ACTIVATION_KINDS,
  RELEASE_DEAL_RULES,
  RELEASE_FLIGHT_KINDS,
  ROLE_STATES,
  ROUND_COMPLETIONS,
  ROUND_STATUSES,
  STORE_ENVIRONMENTS,
  STORE_PASS_PERIODS,
  STORE_PRODUCT_KINDS,
  MARKETPLACE_RETAILERS,
  STORE_PRODUCT_STATUSES,
  STORE_CLAIM_KINDS,
  STORE_ACK_QUEUE_STORES,
  STORE_REFUND_KINDS,
  STORE_NOTIFICATION_OUTCOMES,
  STORE_REFUND_SOURCES,
  STORE_SUBSCRIPTION_STATUSES,
  STORES,
  TRIP_OUTCOMES,
  TRIP_STATUSES,
  UGS_LINK_EVENT_KINDS,
  ADMIN_REFRESH_FAMILY_STATES,
  ADMIN_REFRESH_REVOKE_REASONS,
  ADMIN_REFRESH_TOKEN_STATES,
  FORUM_ACTION_KINDS,
  FORUM_ACTION_KINDS_WITHOUT_REASON,
  FORUM_APPEAL_STATUSES,
  FORUM_COMMENT_STATES,
  FORUM_REPORT_REASONS,
  FORUM_REPORT_STATUSES,
  FORUM_SANCTION_KINDS,
  FORUM_TOPIC_STATUSES,
} from "../src/db/enums.js";
import { MEDIA_IMPORT_SOURCE_SYSTEMS } from "../src/content/media/media-import.js";
import * as schema from "../src/db/schema.js";
import { CARD_MODULES } from "../src/rules/clipper-cards.js";
import { CONTACT_CATEGORIES, CONTACT_STATUSES } from "../src/contact/contact-schema.js";
import { FIELD_AWARD_IDS } from "../src/rules/field-awards.js";
import { MODULE_IDS } from "../src/rules/modules.js";
import { RANKS } from "../src/rules/ranks.js";

/** Every enumerated (IN-list) CHECK constraint, keyed "table.constraint", with its TypeScript source of truth. */
export const EXPECTED_ENUM_CHECKS: Readonly<Record<string, readonly string[]>> = {
  "players.players_active_rank_check": RANKS,
  "rounds.rounds_module_check": MODULE_IDS,
  "rounds.rounds_rank_check": RANKS,
  "rounds.rounds_status_check": ROUND_STATUSES,
  "rounds.rounds_completion_check": ROUND_COMPLETIONS,
  "rounds.rounds_promoted_from_check": RANKS,
  "rounds.rounds_promoted_to_check": RANKS,
  "miles_ledger.miles_ledger_kind_check": MILES_LEDGER_KINDS,
  "hint_ledger.hint_ledger_kind_check": HINT_LEDGER_KINDS,
  "media_imports.media_imports_source_system_check": MEDIA_IMPORT_SOURCE_SYSTEMS,
  "content_imports.content_imports_module_check": MODULE_IDS,
  "content_items.content_items_module_check": MODULE_IDS,
  "content_items.content_items_rank_check": RANKS,
  "content_items.content_items_status_check": CONTENT_STATUSES,
  "content_items.content_items_source_check": CONTENT_SOURCES,
  "admin_audit.admin_audit_action_check": ADMIN_AUDIT_ACTIONS,
  "content_items.content_items_prep_stage_check": PREP_STAGES,
  "content_releases.content_releases_module_check": MODULE_IDS,
  "content_releases.content_releases_deal_rule_check": RELEASE_DEAL_RULES,
  "content_releases.content_releases_flight_kind_check": RELEASE_FLIGHT_KINDS,
  "content_release_items.content_release_items_rank_check": RANKS,
  "content_release_activations.content_release_activations_module_check": MODULE_IDS,
  "content_release_activations.content_release_activations_kind_check": RELEASE_ACTIVATION_KINDS,
  "editorial_items.editorial_items_kind_check": EDITORIAL_KINDS,
  "editorial_items.editorial_items_status_check": EDITORIAL_STATUSES,
  "trips.trips_module_check": MODULE_IDS,
  "trips.trips_rank_check": RANKS,
  "trips.trips_status_check": TRIP_STATUSES,
  "trips.trips_outcome_check": TRIP_OUTCOMES,
  "trip_decks.trip_decks_format_check": DECK_FORMATS,
  "player_counters.player_counters_previous_outcome_check": TRIP_OUTCOMES,
  "player_clipper_cards.player_clipper_cards_module_check": CARD_MODULES,
  "player_field_awards.player_field_awards_award_id_check": FIELD_AWARD_IDS,
  "content_documents.content_documents_name_check": STORED_DOCUMENT_NAMES,
  "content_drafts.content_drafts_name_check": STORED_DOCUMENT_NAMES,
  "account_roles.account_roles_role_check": ACCOUNT_ROLES,
  "account_roles.account_roles_state_check": ROLE_STATES,
  "media_items.media_items_state_check": MEDIA_STATES,
  "media_items.media_items_review_decision_check": MEDIA_REVIEW_DECISIONS,
  "media_versions.media_versions_content_type_check": MEDIA_CONTENT_TYPES,
  "media_versions.media_versions_rights_statement_check": MEDIA_RIGHTS_STATEMENTS,
  "media_versions.media_versions_licence_waiver_check": MEDIA_LICENCE_WAIVERS,
  "media_versions.media_versions_publishable_check": MEDIA_PUBLISHABLE_RIGHTS,
  "media_upload_keys.media_upload_keys_operation_check": MEDIA_UPLOAD_OPERATIONS,
  "store_products.store_products_kind_check": STORE_PRODUCT_KINDS,
  "store_products.store_products_pass_period_check": STORE_PASS_PERIODS,
  "store_products.store_products_status_check": STORE_PRODUCT_STATUSES,
  "store_transactions.store_transactions_store_check": STORES,
  "store_transactions.store_transactions_kind_check": STORE_PRODUCT_KINDS,
  "store_transactions.store_transactions_environment_check": STORE_ENVIRONMENTS,
  "store_claims.store_claims_store_check": STORES,
  "store_claims.store_claims_kind_check": STORE_CLAIM_KINDS,
  "store_subscriptions.store_subscriptions_store_check": STORES,
  "store_subscriptions.store_subscriptions_status_check": STORE_SUBSCRIPTION_STATUSES,
  "ad_reward_events.ad_reward_events_outcome_check": AD_REWARD_OUTCOMES,
  "store_refunds.store_refunds_store_check": STORES,
  "store_refunds.store_refunds_kind_check": STORE_REFUND_KINDS,
  "store_refunds.store_refunds_source_check": STORE_REFUND_SOURCES,
  "store_notifications.store_notifications_store_check": STORES,
  "store_notifications.store_notifications_outcome_check": STORE_NOTIFICATION_OUTCOMES,
  "store_ack_queue.store_ack_queue_store_check": STORE_ACK_QUEUE_STORES,
  "store_ack_queue.store_ack_queue_kind_check": STORE_PRODUCT_KINDS,
  "ugs_link_events.ugs_link_events_kind_check": UGS_LINK_EVENT_KINDS,
  "admin_refresh_families.admin_refresh_families_state_check": ADMIN_REFRESH_FAMILY_STATES,
  "admin_refresh_families.admin_refresh_families_revoke_reason_check": ADMIN_REFRESH_REVOKE_REASONS,
  "admin_refresh_tokens.admin_refresh_tokens_state_check": ADMIN_REFRESH_TOKEN_STATES,
  "marketplace_products.marketplace_products_retailer_check": MARKETPLACE_RETAILERS,
  "rank_grants.rank_grants_from_rank_check": RANKS,
  "rank_grants.rank_grants_to_rank_check": RANKS,
  "leaderboard_entries.leaderboard_entries_rank_check": RANKS,
  "contact_messages.contact_messages_category_check": CONTACT_CATEGORIES,
  "contact_messages.contact_messages_status_check": CONTACT_STATUSES,
  "forum_topics.forum_topics_status_check": FORUM_TOPIC_STATUSES,
  "forum_comments.forum_comments_state_check": FORUM_COMMENT_STATES,
  "forum_reports.forum_reports_reason_check": FORUM_REPORT_REASONS,
  "forum_reports.forum_reports_status_check": FORUM_REPORT_STATUSES,
  "forum_sanctions.forum_sanctions_kind_check": FORUM_SANCTION_KINDS,
  "forum_appeals.forum_appeals_status_check": FORUM_APPEAL_STATUSES,
  "forum_moderation_actions.forum_moderation_actions_kind_check": FORUM_ACTION_KINDS,
  "forum_moderation_actions.forum_moderation_actions_reason_check": FORUM_ACTION_KINDS_WITHOUT_REASON,
};

/**
 * CHECKs that compare against a single literal but are rules, not enumerations of a TypeScript list (the live-database scan
 * cannot tell `state = 'pending'` from a one-value IN list). They are tested by behaviour in roles.e2e.test.ts, media-schema.e2e.test.ts, store-schema.e2e.test.ts and editorial.e2e.test.ts.
 */
const RULE_CHECKS: ReadonlySet<string> = new Set([
  "account_roles.account_roles_decided_check",
  "account_roles.account_roles_pending_role_check",
  "account_roles.account_roles_blocked_role_check",
  "account_roles.account_roles_grant_email_check",
  "media_items.media_items_published_state_check",
  // `review_decision IS DISTINCT FROM 'declined' OR state = 'unverified'`: a rule (migration 0029).
  "media_items.media_items_review_declined_check",
  // `num_nulls(...) IN (0, 5)`: all five review columns set or none; Postgres prints the numbers as an ARRAY, which the live scan reads as an enumeration.
  "media_items.media_items_review_all_or_none_check",
  "store_products.store_products_kind_rule_check",
  "store_transactions.store_transactions_kind_rule_check",
  "content_items.content_items_prep_all_or_none_check",
  "editorial_items.editorial_items_identifier_rule_check",
  "editorial_items.editorial_items_potd_rule_check",
  // `(status = 'abandoned') = (abandoned_at IS NOT NULL)`: a rule (migration 0027), though Postgres prints a single `= 'abandoned'::text`.
  "rounds.rounds_abandoned_at_check",
  // `jsonb_typeof(deck) = 'array' AND jsonb_array_length(deck) = 10`: a shape rule (migration 0030), tested in migration-0030.e2e.test.ts.
  "trip_decks.trip_decks_deck_check",
  // `(state = 'active') = (revoke_reason IS NULL)` and the like (migration 0034): rules, tested in migration-0034.e2e.test.ts.
  "admin_refresh_families.admin_refresh_families_reason_rule_check",
  "admin_refresh_families.admin_refresh_families_revoked_at_rule_check",
  "admin_refresh_tokens.admin_refresh_tokens_used_rule_check",
  // `retailer <> 'bookshop' OR isbn IS NOT NULL` (migration 0036): a rule, tested in marketplace.e2e.test.ts.
  "marketplace_products.marketplace_products_bookshop_isbn_check",
  // `(status = 'sent') = (sent_at IS NOT NULL)` (migration 0039): a rule, tested in migration-0039.e2e.test.ts.
  "contact_messages.contact_messages_sent_at_check",
  // Forum rules (migration 0047) that compare a state or kind with one literal; tested by behaviour in migration-0047.e2e.test.ts.
  "forum_comments.forum_comments_deleted_body_check",
  "forum_comments.forum_comments_deleted_at_check",
  "forum_comments.forum_comments_visible_check",
  "forum_comments.forum_comments_removed_check",
  "forum_reports.forum_reports_decided_check",
  "forum_sanctions.forum_sanctions_ends_check",
  "forum_appeals.forum_appeals_decided_check",
]);

/** The quoted string literals of a CHECK expression, in order. Works on schema.ts text and on pg_get_constraintdef output. */
export function extractLiterals(expression: string): string[] {
  return [...expression.matchAll(/'((?:[^']|'')*)'/g)].map((m) => (m[1] ?? "").replace(/''/g, "'"));
}

/** Human-readable difference between two lists compared as sets; null when equal (a duplicate counts as a difference). */
export function diffLists(actual: readonly string[], expected: readonly string[]): string | null {
  const missing = expected.filter((v) => !actual.includes(v));
  const extra = actual.filter((v) => !expected.includes(v));
  const duplicated = actual.filter((v, i) => actual.indexOf(v) !== i);
  if (!missing.length && !extra.length && !duplicated.length) return null;
  const lines = [
    `  expected (TypeScript): ${JSON.stringify([...expected])}`,
    `  actual   (SQL CHECK): ${JSON.stringify([...actual])}`,
  ];
  if (missing.length) lines.push(`  missing from the CHECK: ${JSON.stringify(missing)}`);
  if (extra.length) lines.push(`  in the CHECK but not in TypeScript: ${JSON.stringify(extra)}`);
  if (duplicated.length) lines.push(`  duplicated in the CHECK: ${JSON.stringify([...new Set(duplicated)])}`);
  return lines.join("\n");
}

/** Compare actual lists (by "table.constraint") with the expectations; one readable message per problem. */
export function compareChecks(
  actual: Readonly<Record<string, readonly string[]>>,
  expected: Readonly<Record<string, readonly string[]>> = EXPECTED_ENUM_CHECKS,
  where = "schema.ts",
): string[] {
  const problems: string[] = [];
  for (const [key, list] of Object.entries(expected)) {
    const found = actual[key];
    if (!found) {
      problems.push(`${key}: no enumerated CHECK found in ${where}`);
      continue;
    }
    const d = diffLists(found, list);
    if (d) problems.push(`${key}: ${where} differs from TypeScript\n${d}`);
  }
  for (const key of Object.keys(actual)) {
    if (!(key in expected) && !RULE_CHECKS.has(key)) {
      problems.push(`${key}: enumerated CHECK in ${where} has no TypeScript list (add it to EXPECTED_ENUM_CHECKS)`);
    }
  }
  return problems;
}

/** Enumerated CHECKs declared in schema.ts, rendered to SQL and reduced to their literals. */
export function schemaEnumChecks(): Record<string, string[]> {
  const dialect = new PgDialect();
  const out: Record<string, string[]> = {};
  for (const value of Object.values(schema)) {
    if (typeof value !== "object" || value === null) continue;
    let config: ReturnType<typeof getTableConfig>;
    try {
      config = getTableConfig(value as PgTable);
    } catch {
      continue; // not a table (sequence, ...)
    }
    for (const c of config.checks) {
      const { sql } = dialect.sqlToQuery(c.value);
      if (/\bIN\b/i.test(sql) && extractLiterals(sql).length > 0) out[`${config.name}.${c.name}`] = extractLiterals(sql);
    }
  }
  return out;
}
