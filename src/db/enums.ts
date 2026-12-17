/**
 * TypeScript source of truth for the enumerated SQL CHECK lists in schema.ts that have no other home (modules,
 * ranks and ledger kinds live in rules/ and balance/). The CHECKs are written out as literals in schema.ts and in
 * the generated migrations; test/schema-parity.test.ts (schema.ts) and test/schema-parity.e2e.test.ts (the live
 * database) fail until a list here, the schema.ts literal and a generated migration all agree.
 */
export const ROUND_STATUSES = ["open", "completed", "abandoned"] as const;
export const ROUND_COMPLETIONS = ["perfect", "standard", "unfinished"] as const;
export const CONTENT_STATUSES = ["approved", "retired"] as const;
export const CONTENT_SOURCES = ["client_sheet", "admin"] as const;
export const ADMIN_AUDIT_ACTIONS = [
  "content_import",
  "content_publish",
  "content_edit",
  "content_retire",
  "content_restore",
  "role_request",
  "role_approve",
  "role_reject",
  "role_grant",
  "role_revoke",
  "role_block",
  "role_unblock",
  "role_email_edit",
  "media_upload",
  "media_version",
  "media_edit",
  "media_publish",
  "media_withdraw",
  "content_media_link",
  "media_rights",
  "media_import",
  "store_product_create",
  "store_product_edit",
  "store_product_retire",
  "store_product_restore",
  "editorial_create",
  "editorial_save",
  "content_prepare",
  "release_create",
  "release_activate",
  "release_restore",
  "media_review",
  "role_self_activate",
  "refresh_reuse",
  "marketplace_import",
  "marketplace_edit",
  "rank_grant",
  "pass_grant",
  "store_refund",
  "forum_action",
  "account_media_erasure",
  "content_purge_module",
] as const;
/** Retailers of a marketplace product (migration 0036). Only Bookshop.org so far (brief marketplace-bookshop-2026-12-04). */
export const MARKETPLACE_RETAILERS = ["bookshop"] as const;
export type MarketplaceRetailer = (typeof MARKETPLACE_RETAILERS)[number];
export const TRIP_STATUSES = ["open", "completed", "abandoned"] as const;
/** Formats of a stored Trip deck (`trip_decks.format`, migration 0030). Code Search deals `grid.v1`, Military releases `choice.v1`, ATC and Call Sign Match `matching.v1`. */
export const DECK_FORMATS = ["grid.v1", "choice.v1", "matching.v1"] as const;
export type DeckFormat = (typeof DECK_FORMATS)[number];
export const TRIP_OUTCOMES = ["all_correct", "not_all_correct"] as const;
export const CONTENT_DOCUMENT_NAMES = ["field-awards", "clipper-cards", "aircraft-tags"] as const;
/**
 * Site documents (docs/plans/faq-cms.md F1, migration 0032): versioned like the game documents, but written for the website, never listed in the
 * manifest, `catalogVersion` or the Logbook ETag, and not served on `GET /v1/content/documents`.
 */
export const SITE_DOCUMENT_NAMES = ["faq", "aviation-community"] as const;
/** Every name `content_documents` and `content_drafts` may hold (their name CHECKs) and the staff draft routes accept. */
export const STORED_DOCUMENT_NAMES = [...CONTENT_DOCUMENT_NAMES, ...SITE_DOCUMENT_NAMES] as const;
/** Account roles (Backend ADR-0002). Only an `active` row grants anything (`blocked` is a photographer-only state, plan R-d); `admin` includes every `photographer` permission. */
export const ACCOUNT_ROLES = ["player", "photographer", "admin"] as const;
export const ROLE_STATES = ["pending", "active", "rejected", "revoked", "blocked"] as const;
/** Media pipeline (docs/plans/media-pipeline.md, T2). `published` exactly while `media_items.published_version` is set. */
export const MEDIA_STATES = ["unverified", "published", "withdrawn"] as const;
/** A staff review decision on a photo (docs/plans/media-review-feedback.md R1): a sub-record of the item, not a state. `declined` only on an unverified item. */
export const MEDIA_REVIEW_DECISIONS = ["changes_requested", "declined"] as const;
export const MEDIA_CONTENT_TYPES = ["image/jpeg", "image/png"] as const;
export const MEDIA_UPLOAD_OPERATIONS = ["create", "version"] as const;
/**
 * The photographer's rights statement on a file version (docs/plans/media-rights-and-public.md). Wire spelling = database
 * spelling. `d1_private_review` is set only by the D1 import command and is never accepted on the wire.
 */
export const MEDIA_RIGHTS_STATEMENTS = ["v1_own", "v1_authorised", "v2_agreement_2026-12-01", "d1_private_review"] as const;
/**
 * Statement of the photo submission agreement effective 2026-12-01 (docs/plans/photo-submission-v2.md D1). Sending it is the
 * photographer's acceptance of all three form confirmations; a later agreement is a new code, never a reinterpretation.
 */
export const MEDIA_V2_STATEMENT = "v2_agreement_2026-12-01" as const;
/** The licence name a v2 version carries automatically (D4). */
export const MEDIA_V2_LICENCE_NAME = "Airplane Games Photo Submission Policy and Image License Agreement (2026-12-01)" as const;
/** The statements a published version may carry (the publishable CHECK). Also the only ones the API accepts. */
export const MEDIA_PUBLISHABLE_RIGHTS = ["v1_own", "v1_authorised", "v2_agreement_2026-12-01"] as const;
/** The dev-demo waiver a published version may carry instead of a licence name (docs/plans/dev-licence-waiver.md, migration 0026). */
export const MEDIA_LICENCE_WAIVERS = ["dev-demo"] as const;
/** Store catalog and purchases (docs/plans/purchases.md, migration 0020). */
export const STORE_PRODUCT_KINDS = ["hint_pack", "first_class_pass", "miles_pack"] as const;
export const STORE_PRODUCT_STATUSES = ["active", "retired"] as const;
/** Informational only for a Pass: the store's expiry is authoritative. ISO 8601 durations. */
export const STORE_PASS_PERIODS = ["P1M", "P1Y"] as const;
export const STORES = ["apple", "google"] as const;
export const STORE_ENVIRONMENTS = ["production", "sandbox", "fake"] as const;
/** Pinned now for the notification wave (P4); the purchase route only writes `active`. */
export const STORE_CLAIM_KINDS = ["transaction", "subscription"] as const;
export const STORE_SUBSCRIPTION_STATUSES = ["active", "grace", "billing_retry", "on_hold", "expired", "revoked"] as const;
/** Store lifecycle (docs/plans/store-lifecycle.md): refunded consumables, where the event came from, and the stores whose purchases need an acknowledge. */
export const STORE_REFUND_KINDS = ["hint_pack", "miles_pack"] as const;
export const STORE_REFUND_SOURCES = ["apple_notification", "google_rtdn", "google_voided", "apple_catchup"] as const;
export const STORE_ACK_QUEUE_STORES = ["google"] as const;

/** Editorial desks (docs/plans/website-content.md W1, migration 0022). Own literals: Plane of the Day is not a Module, so this is never derived from MODULE_IDS. */
export const EDITORIAL_KINDS = ["identifier", "plane-of-the-day"] as const;
export const EDITORIAL_STATUSES = ["draft", "scheduled", "published", "archived"] as const;

/** Military preparation stages, in order (docs/plans/website-content.md W3, migration 0023; website/lib/military.ts). */
export const PREP_STAGES = ["missing_photo", "rights_checked", "content_prepared", "previewed", "approved"] as const;

/** Military releases (docs/plans/website-content.md W3 commit 2, migration 0024). `nearest-ranks` is dealer v1 (releases before 0035); `capped-distinct-answer` is dealer v2 (migration 0035). */
export const RELEASE_DEAL_RULES = ["nearest-ranks", "capped-distinct-answer"] as const;
export const RELEASE_FLIGHT_KINDS = ["choice"] as const;
export const RELEASE_ACTIVATION_KINDS = ["activate", "restore"] as const;

/** UGS link history (migration 0027): first link, a different UGS id for the same player, and the stale holder losing the id to another player. */
export const UGS_LINK_EVENT_KINDS = ["linked", "replaced", "moved_away"] as const;

/** Admin refresh-token families (docs/plans/admin-session-refresh.md R1, migration 0034). */
export const ADMIN_REFRESH_FAMILY_STATES = ["active", "revoked"] as const;
export const ADMIN_REFRESH_REVOKE_REASONS = ["reused", "signed_out", "role_revoked", "blocked", "evicted"] as const;
export const ADMIN_REFRESH_TOKEN_STATES = ["current", "used"] as const;

export type RoundStatus = (typeof ROUND_STATUSES)[number];
export type RoundCompletion = (typeof ROUND_COMPLETIONS)[number];
export type ContentStatus = (typeof CONTENT_STATUSES)[number];
export type ContentSource = (typeof CONTENT_SOURCES)[number];
export type AdminAuditAction = (typeof ADMIN_AUDIT_ACTIONS)[number];
export type TripStatus = (typeof TRIP_STATUSES)[number];
export type TripOutcome = (typeof TRIP_OUTCOMES)[number];
export type ContentDocumentName = (typeof CONTENT_DOCUMENT_NAMES)[number];
export type SiteDocumentName = (typeof SITE_DOCUMENT_NAMES)[number];
export type StoredDocumentName = (typeof STORED_DOCUMENT_NAMES)[number];
export type AccountRole = (typeof ACCOUNT_ROLES)[number];
export type RoleState = (typeof ROLE_STATES)[number];
export type MediaReviewDecision = (typeof MEDIA_REVIEW_DECISIONS)[number];
export type MediaState = (typeof MEDIA_STATES)[number];
export type MediaContentType = (typeof MEDIA_CONTENT_TYPES)[number];
export type MediaRightsStatement = (typeof MEDIA_RIGHTS_STATEMENTS)[number];
export type MediaPublishableRights = (typeof MEDIA_PUBLISHABLE_RIGHTS)[number];
export type MediaLicenceWaiver = (typeof MEDIA_LICENCE_WAIVERS)[number];
export type MediaUploadOperation = (typeof MEDIA_UPLOAD_OPERATIONS)[number];
export type StoreProductKind = (typeof STORE_PRODUCT_KINDS)[number];
export type StoreProductStatus = (typeof STORE_PRODUCT_STATUSES)[number];
export type StorePassPeriod = (typeof STORE_PASS_PERIODS)[number];
export type StoreName = (typeof STORES)[number];
export type StoreEnvironment = (typeof STORE_ENVIRONMENTS)[number];
export type StoreClaimKind = (typeof STORE_CLAIM_KINDS)[number];
export type PrepStage = (typeof PREP_STAGES)[number];
export type ReleaseDealRule = (typeof RELEASE_DEAL_RULES)[number];
export type ReleaseFlightKind = (typeof RELEASE_FLIGHT_KINDS)[number];
export type ReleaseActivationKind = (typeof RELEASE_ACTIVATION_KINDS)[number];
export type AdminRefreshFamilyState = (typeof ADMIN_REFRESH_FAMILY_STATES)[number];
export type AdminRefreshRevokeReason = (typeof ADMIN_REFRESH_REVOKE_REASONS)[number];
export type AdminRefreshTokenState = (typeof ADMIN_REFRESH_TOKEN_STATES)[number];
export type UgsLinkEventKind = (typeof UGS_LINK_EVENT_KINDS)[number];
export type EditorialKind = (typeof EDITORIAL_KINDS)[number];
export type EditorialStatus = (typeof EDITORIAL_STATUSES)[number];
export type StoreSubscriptionStatus = (typeof STORE_SUBSCRIPTION_STATUSES)[number];
export type StoreRefundKind = (typeof STORE_REFUND_KINDS)[number];
export type StoreRefundSource = (typeof STORE_REFUND_SOURCES)[number];
/** What a store notification handler did with the event (store_notifications.outcome). */
export const STORE_NOTIFICATION_OUTCOMES = ["applied", "stale", "ignored", "unknown_ref", "tombstoned"] as const;
export type StoreNotificationOutcome = (typeof STORE_NOTIFICATION_OUTCOMES)[number];

/** Rewarded-ad hint (docs/plans/rewarded-ad-hint.md, migration 0046): what the LevelPlay callback did with an event (ad_reward_events.outcome). */
export const AD_REWARD_OUTCOMES = ["granted", "capped", "orphan"] as const;
export type AdRewardOutcome = (typeof AD_REWARD_OUTCOMES)[number];

/** Community forum (docs/plans/community-forum.md T43, migration 0047). */
export const FORUM_TOPIC_STATUSES = ["published", "hidden"] as const;
export const FORUM_COMMENT_STATES = ["pending", "visible", "removed", "deleted"] as const;
/** The five report reasons are our wording (user answer U-4), for the client to confirm. */
export const FORUM_REPORT_REASONS = ["spam", "abuse", "off_topic", "inappropriate", "other"] as const;
export const FORUM_REPORT_STATUSES = ["open", "dismissed", "actioned"] as const;
export const FORUM_SANCTION_KINDS = ["suspension", "ban"] as const;
export const FORUM_APPEAL_STATUSES = ["open", "accepted", "rejected"] as const;
export const FORUM_ACTION_KINDS = [
  "category_create",
  "category_edit",
  "topic_create",
  "topic_edit",
  "topic_hide",
  "topic_unhide",
  "topic_lock",
  "topic_unlock",
  "comment_approve",
  "comment_remove",
  "comment_restore",
  "report_dismiss",
  "sanction_suspend",
  "sanction_ban",
  "sanction_lift",
  "appeal_accept",
  "appeal_reject",
] as const;
/** The only action kinds that may carry no reason (editorial create and edit, and an approval); every other kind needs one (a CHECK). */
export const FORUM_ACTION_KINDS_WITHOUT_REASON = ["category_create", "category_edit", "topic_create", "topic_edit", "comment_approve"] as const;
/** The only keys `forum_moderation_actions.detail` may hold (a CHECK): ids, counts and flags, never comment text. */
export const FORUM_ACTION_DETAIL_KEYS = [
  "categoryId",
  "topicId",
  "commentId",
  "sanctionId",
  "appealId",
  "reportIds",
  "count",
  "noop",
  "decision",
  "previousStatus",
  "previousState",
  "endsAt",
  "fields",
  "reasonLength",
] as const;
export type ForumTopicStatus = (typeof FORUM_TOPIC_STATUSES)[number];
export type ForumCommentState = (typeof FORUM_COMMENT_STATES)[number];
export type ForumReportReason = (typeof FORUM_REPORT_REASONS)[number];
export type ForumReportStatus = (typeof FORUM_REPORT_STATUSES)[number];
export type ForumSanctionKind = (typeof FORUM_SANCTION_KINDS)[number];
export type ForumAppealStatus = (typeof FORUM_APPEAL_STATUSES)[number];
export type ForumActionKind = (typeof FORUM_ACTION_KINDS)[number];
