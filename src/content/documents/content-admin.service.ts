import { Inject, Injectable, Logger } from "@nestjs/common";
import { z } from "zod";
import { createHash } from "node:crypto";
import { ApiError } from "../../common/errors.js";
import { DatabaseService, ExpectedRollback } from "../../database/database.module.js";
import type { Tx } from "../../database/database.module.js";
import type { StoredDocumentName } from "../../db/enums.js";
import { adminAudit } from "../../db/schema.js";
import { SEED_COMMERCIAL_CARD_KEYS } from "../../rules/aircraft-tags.js";
import { FIELD_AWARD_CATALOG } from "../../rules/field-award-catalog.js";
import { BLOB_STORE } from "../../storage/blob-store.js";
import type { BlobStore } from "../../storage/blob-store.js";
import type { ImportIssue } from "../content-module.js";
import { storeImportBlob } from "../import-blob.js";
import { SpreadsheetError, readFirstSheet } from "../xlsx.js";
import { CanonicalJsonError } from "./canonical.js";
import { fieldAwardsPlanHash, normaliseName, parseFieldAwardsSheet, planFieldAwardsImport } from "./field-awards-import.js";
import type { BaseAward, FieldAwardsPlan, PlannedAward, SheetAward } from "./field-awards-import.js";
import { ContentDocumentsService } from "./content-documents.service.js";
import { findDraft, lockDraft, saveDraft } from "./draft-store.js";
import {
  MAX_LISTED_CHANGES,
  applyCardNames,
  applyFieldAwardEdits,
  applyTagEdits,
  describeChanges,
  editorsOf,
  mergeEdits,
  parseStoredEdits,
  salvageHistory,
  sameContent,
  unacknowledgedClientRemovals,
  withHistory,
  withVersion,
} from "./drafts.js";
import type { Change, DraftEdits } from "./drafts.js";
import {
  documentInForce,
  findDocument,
  insertDocument,
  lockSeed,
  militaryCardItems,
  nextDocumentVersion,
  sealableMilitaryItems,
} from "./document-store.js";
import type { Reader } from "./document-store.js";
import { CONTENT_DOCUMENT_NAMES, DocumentValidationError, buildClipperCardsBody, validateDocument } from "./documents.js";
import {
  CommunityOperationError,
  CommunityValidationError,
  EMPTY_COMMUNITY_WORKING,
  applyCommunityOperations,
  buildCommunityExport,
  describeCommunityChanges,
  parseCommunityExport,
  parseCommunityWorking,
  sameCommunity,
} from "./community.js";
import type { CommunityChange, CommunityExport, CommunityOperation, CommunityWorking } from "./community.js";
import {
  EMPTY_FAQ_WORKING,
  FaqOperationError,
  FaqValidationError,
  applyFaqOperations,
  buildFaqExport,
  describeFaqChanges,
  faqEntryCount,
  parseFaqExport,
  parseFaqWorking,
  sameFaq,
} from "./faq.js";
import type { FaqChange, FaqExport, FaqOperation, FaqWorking } from "./faq.js";

export type DraftView = {
  name: StoredDocumentName;
  /** The version in force (what players are served); null when none exists yet (clipper-cards before its first seal). */
  publishedVersion: number | null;
  /** The revision the editors' version check compares; 0 = no draft row yet. */
  draftVersion: number;
  /** Whether publishing now would write a different document than the one in force. */
  changed: boolean;
  edits: DraftEdits;
  /** Total number of differences between the document in force and what a publish would write. */
  changeCount: number;
  /** The first `MAX_LISTED_CHANGES` of them. */
  changes: Array<Change | FaqChange | CommunityChange>;
};

export type DraftDetail = DraftView & { body: Record<string, unknown> };

export type PublishResult = {
  name: StoredDocumentName;
  version: number;
  previousVersion: number | null;
  sha256: string;
  byteSize: number;
  draftVersion: number;
  changeCount: number;
  manifestVersion: string;
};

type AwardsImportPlanned = { plan: FieldAwardsPlan; merged: DraftEdits; publishedVersion: number | null; draftVersion: number };

type AwardsImportView = {
  /** The version in force and the draft revision the plan was made against. */
  publishedVersion: number | null;
  draftVersion: number;
  counts: FieldAwardsPlan["counts"];
  /** Present this as ?confirm= when applying a plan with `requiresConfirm`. */
  planHash: string;
  requiresConfirm: boolean;
  /** Only the awards that change, in catalog order. */
  awards: PlannedAward[];
  /** Non-blocking notes (an unreadable changed Threshold cell: the award is also flagged `targetNeedsRuling`). */
  warnings: ImportIssue[];
};
export type FieldAwardsImportDryRun = { dryRun: true } & AwardsImportView;
export type FieldAwardsImportApplied =
  | ({ applied: false } & AwardsImportView)
  | ({ applied: true; file: { fileName: string; sha256: string; byteSize: number; blobKey: string } } & AwardsImportView);

type Preview = {
  published: Record<string, unknown> | undefined;
  publishedVersion: number | null;
  next: number;
  body: Record<string, unknown>;
  changed: boolean;
  /** clipper-cards only: how many approved Military items the document can hold. */
  sealable: number;
};

const READ_SNAPSHOT = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

const SAVE_CONFLICT = "The draft changed since you read it (another editor, or a publish). Read it again before editing.";

/**
 * Staff edits and publishing for the published documents (slice T6, design 8). Reads draft + document in force; writes only through
 * draft-store.ts (content_drafts), document-store.ts (the one insert into content_documents) and one admin_audit row per publish.
 * Everything for one name runs under `lockDraft(name)`, so concurrent edits and publishes serialise: a stale draft version is 409
 * and never overwrites another editor, and two publishes can never write one version twice or lose an edit.
 */
/** An expected refusal (an ApiError) raised inside a transaction: it rolls back as an ExpectedRollback and leaves as the ApiError (see transaction). */
class ExpectedRefusal extends ExpectedRollback {
  constructor(readonly error: ApiError) {
    super(error.message);
  }
}

/** A faq body or draft as the working body (no version). */
function faqWorkingOf(body: unknown): FaqWorking {
  const { version: _version, ...rest } = body as FaqWorking & { version?: number };
  return rest;
}

/** An aviation-community body or draft as the working body (no version). */
function communityWorkingOf(body: unknown): CommunityWorking {
  const { version: _version, ...rest } = body as CommunityWorking & { version?: number };
  return rest;
}

@Injectable()
export class ContentAdminService {
  private readonly logger = new Logger("ContentAdmin");

  constructor(
    private readonly database: DatabaseService,
    private readonly documents: ContentDocumentsService,
    @Inject(BLOB_STORE) private readonly blobs: BlobStore,
  ) {}

  async list(): Promise<DraftView[]> {
    // One snapshot, so the three entries describe one moment.
    return this.transaction(
      async (tx) => {
        const views: DraftView[] = [];
        for (const name of CONTENT_DOCUMENT_NAMES) views.push(await this.view(tx, name));
        return views;
      },
      READ_SNAPSHOT,
    );
  }

  async get(name: StoredDocumentName): Promise<DraftDetail> {
    return this.transaction(async (tx) => {
      const { edits, draftVersion } = await this.loadEdits(tx, name);
      const preview = await this.preview(tx, name, edits);
      return { ...this.toView(name, draftVersion, edits, preview), body: preview.body };
    }, READ_SNAPSHOT);
  }

  /** Merges validated edits into the overlay as the next draft revision. `request` has passed EDIT_REQUESTS[name]. */
  async edit(name: StoredDocumentName, principal: string, expected: number, request: unknown): Promise<DraftView> {
    if (name === "faq") return this.editFaq(principal, expected, (request as { operations: FaqOperation[] }).operations);
    if (name === "aviation-community") return this.editCommunity(principal, expected, (request as { operations: CommunityOperation[] }).operations);
    return this.transaction(async (tx) => {
      await lockDraft(tx, name);
      const { edits, draftVersion } = await this.loadEdits(tx, name);
      if (draftVersion !== expected) throw new ApiError(409, "version_conflict", `${SAVE_CONFLICT} Current draft version: ${draftVersion}.`);
      await this.assertKnownTargets(tx, name, edits, request);
      const merged = withHistory(mergeEdits(name, edits, request), principal, "edit", draftVersion + 1, new Date());
      const preview = await this.preview(tx, name, merged);
      this.assertValid(name, preview);
      this.assertRemovalsAcknowledged(name, preview, merged);
      const saved = await saveDraft(tx, name, draftVersion, merged, principal);
      return this.toView(name, saved, merged, preview);
    });
  }

  /**
   * The FAQ edit (docs/plans/faq-cms.md F5): the operations run in order on the working body (the draft's, else the version in force,
   * else the empty base) and the result is stored as the whole draft. One refused operation (422 content_invalid, with its index) leaves
   * the draft as it was. The same lock and draftVersion fence as every document.
   */
  private async editFaq(principal: string, expected: number, operations: readonly FaqOperation[]): Promise<DraftView> {
    return this.transaction(async (tx) => {
      await lockDraft(tx, "faq");
      const { edits, draftVersion } = await this.loadEdits(tx, "faq");
      if (draftVersion !== expected) throw new ApiError(409, "version_conflict", `${SAVE_CONFLICT} Current draft version: ${draftVersion}.`);
      const current = await this.preview(tx, "faq", edits);
      let working: FaqWorking;
      try {
        working = applyFaqOperations(faqWorkingOf(current.body), operations);
      } catch (error) {
        if (error instanceof FaqOperationError) throw new ApiError(422, "content_invalid", `The FAQ edit was refused. ${error.message}.`);
        throw error;
      }
      const merged = withHistory({ ...edits, faq: working }, principal, "edit", draftVersion + 1, new Date());
      const preview = await this.preview(tx, "faq", merged);
      this.assertValid("faq", preview);
      const saved = await saveDraft(tx, "faq", draftVersion, merged, principal);
      return this.toView("faq", saved, merged, preview);
    });
  }

  /** The Aviation Community edit (plan C4/C5): the same shape as editFaq over the community working body. */
  private async editCommunity(principal: string, expected: number, operations: readonly CommunityOperation[]): Promise<DraftView> {
    return this.transaction(async (tx) => {
      await lockDraft(tx, "aviation-community");
      const { edits, draftVersion } = await this.loadEdits(tx, "aviation-community");
      if (draftVersion !== expected) throw new ApiError(409, "version_conflict", `${SAVE_CONFLICT} Current draft version: ${draftVersion}.`);
      const current = await this.preview(tx, "aviation-community", edits);
      let working: CommunityWorking;
      try {
        working = applyCommunityOperations(communityWorkingOf(current.body), operations);
      } catch (error) {
        if (error instanceof CommunityOperationError) throw new ApiError(422, "content_invalid", `The Aviation Community edit was refused. ${error.message}.`);
        throw error;
      }
      const merged = withHistory({ ...edits, community: working }, principal, "edit", draftVersion + 1, new Date());
      const preview = await this.preview(tx, "aviation-community", merged);
      this.assertValid("aviation-community", preview);
      const saved = await saveDraft(tx, "aviation-community", draftVersion, merged, principal);
      return this.toView("aviation-community", saved, merged, preview);
    });
  }

  /** The PUBLISHED Aviation Community as an export file (C8); 404 before the first publish. */
  async exportCommunity(sourceHost: string): Promise<CommunityExport> {
    const found = await documentInForce(this.database.db, "aviation-community");
    if (!found) throw new ApiError(404, "not_found", "The Aviation Community has not been published yet.");
    return buildCommunityExport({ sourceHost, sourceVersion: found.value.version, publishedAt: found.meta.createdAt.toISOString(), entries: found.value.entries });
  }

  /** Replaces the whole Aviation Community DRAFT with an export file (C8), never the version in force. Same rules as importFaq. */
  async importCommunity(principal: string, expected: number, file: unknown): Promise<DraftView> {
    let parsed: CommunityExport;
    try {
      parsed = parseCommunityExport(file);
    } catch (error) {
      if (error instanceof CommunityValidationError) throw new ApiError(422, "content_invalid", error.message);
      throw error;
    }
    return this.transaction(async (tx) => {
      await lockDraft(tx, "aviation-community");
      const { edits, draftVersion } = await this.loadEdits(tx, "aviation-community");
      if (draftVersion !== expected) throw new ApiError(409, "version_conflict", `${SAVE_CONFLICT} Current draft version: ${draftVersion}.`);
      const working: CommunityWorking = { format: "aviation-community.v1", entries: parsed.entries };
      const merged = withHistory({ ...edits, community: working }, principal, "import", draftVersion + 1, new Date(), parsed.sha256);
      const preview = await this.preview(tx, "aviation-community", merged);
      this.assertValid("aviation-community", preview);
      const saved = await saveDraft(tx, "aviation-community", draftVersion, merged, principal);
      await tx.insert(adminAudit).values({
        actor: principal,
        action: "content_import",
        target: "aviation-community",
        detail: { document: "aviation-community", sourceHost: parsed.sourceHost, sourceVersion: parsed.sourceVersion, sha256: parsed.sha256, draftVersion: saved },
        createdAt: new Date(),
      });
      this.logger.log(`${principal} imported an Aviation Community export (${parsed.sha256.slice(0, 12)} from ${parsed.sourceHost} v${parsed.sourceVersion}) into the draft`);
      return this.toView("aviation-community", saved, merged, preview);
    });
  }

  /** The PUBLISHED FAQ as an export file (F10); 404 before the first publish. */
  async exportFaq(sourceHost: string): Promise<FaqExport> {
    const found = await documentInForce(this.database.db, "faq");
    if (!found) throw new ApiError(404, "not_found", "The FAQ has not been published yet.");
    return buildFaqExport({ sourceHost, sourceVersion: found.value.version, publishedAt: found.meta.createdAt.toISOString(), categories: found.value.categories });
  }

  /**
   * Replaces the whole FAQ DRAFT with an export file (F10), never the version in force. Strict (422 content_invalid, nothing written), under
   * the same lock and draftVersion fence as an edit; the history gains an `import` entry (the file's digest) and one `content_import`
   * audit row is written in the same transaction. Publishing stays the normal publish route.
   */
  async importFaq(principal: string, expected: number, file: unknown): Promise<DraftView> {
    let parsed: FaqExport;
    try {
      parsed = parseFaqExport(file);
    } catch (error) {
      if (error instanceof FaqValidationError) throw new ApiError(422, "content_invalid", error.message);
      throw error;
    }
    return this.transaction(async (tx) => {
      await lockDraft(tx, "faq");
      const { edits, draftVersion } = await this.loadEdits(tx, "faq");
      if (draftVersion !== expected) throw new ApiError(409, "version_conflict", `${SAVE_CONFLICT} Current draft version: ${draftVersion}.`);
      const working: FaqWorking = { format: "faq.v1", categories: parsed.categories };
      const merged = withHistory({ ...edits, faq: working }, principal, "import", draftVersion + 1, new Date(), parsed.sha256);
      const preview = await this.preview(tx, "faq", merged);
      this.assertValid("faq", preview);
      const saved = await saveDraft(tx, "faq", draftVersion, merged, principal);
      await tx.insert(adminAudit).values({
        actor: principal,
        action: "content_import",
        target: "faq",
        detail: { document: "faq", sourceHost: parsed.sourceHost, sourceVersion: parsed.sourceVersion, sha256: parsed.sha256, draftVersion: saved },
        createdAt: new Date(),
      });
      this.logger.log(`${principal} imported a FAQ export (${parsed.sha256.slice(0, 12)} from ${parsed.sourceHost} v${parsed.sourceVersion}) into the draft`);
      return this.toView("faq", saved, merged, preview);
    });
  }

  /** Throws away the pending edits (also the way out of a draft that no longer validates). Version-checked; no draft row = nothing to do. */
  async discard(name: StoredDocumentName, principal: string, expected: number): Promise<DraftView> {
    return this.transaction(async (tx) => {
      await lockDraft(tx, name);
      const row = await findDraft(tx, name);
      const current = row?.version ?? 0;
      if (current !== expected) throw new ApiError(409, "version_conflict", `${SAVE_CONFLICT} Current draft version: ${current}.`);
      // The edits go; who edited and who discarded stays until the next publish copies it into the audit row.
      const kept = current === 0 ? {} : withHistory({ history: salvageHistory(row?.edits) }, principal, "discard", current + 1, new Date());
      const saved = current === 0 ? 0 : await saveDraft(tx, name, current, kept, principal);
      const preview = await this.preview(tx, name, kept);
      return this.toView(name, saved, kept, preview);
    });
  }

  /**
   * Writes the draft as the next immutable document version, plus exactly one `content_publish` audit row, and resets the draft
   * (revision + 1), all in one transaction. Refused before anything is written when the document would not validate (422
   * content_invalid) or equals the one in force (409 nothing_to_publish). `clipper-cards` is always rebuilt from the content
   * as it is NOW, so publishing it is how a v1 sealed from a small or trial set catches up.
   */
  async publish(name: StoredDocumentName, principal: string, expected: number, note: string | undefined, acknowledgeCardRemoval = false): Promise<PublishResult> {
    const result = await this.transaction(async (tx): Promise<Omit<PublishResult, "manifestVersion">> => {
      await lockDraft(tx, name);
      await lockSeed(tx); // a seed writing version 1 finishes first; the reads below then agree with each other
      const { edits, draftVersion } = await this.loadEdits(tx, name);
      if (draftVersion !== expected) throw new ApiError(409, "version_conflict", `${SAVE_CONFLICT} Current draft version: ${draftVersion}.`);
      const preview = await this.preview(tx, name, edits);
      if (!preview.published && name === "clipper-cards" && preview.sealable === 0) {
        throw new ApiError(409, "nothing_to_publish", "There is no approved Military content to seal yet.");
      }
      if (name === "faq" && faqEntryCount(preview.body as unknown as FaqWorking) === 0) {
        throw new ApiError(409, "nothing_to_publish", "The FAQ has no entries; add at least one before publishing.");
      }
      if (name === "aviation-community" && (preview.body as unknown as CommunityWorking).entries.length === 0) {
        throw new ApiError(409, "nothing_to_publish", "The Aviation Community has no entries; add at least one before publishing.");
      }
      if (!preview.changed) throw new ApiError(409, "nothing_to_publish", "The draft equals the version in force; nothing to publish.");
      this.assertValid(name, preview);
      this.assertRemovalsAcknowledged(name, preview, edits);
      const changes = this.changesOf(name, preview, edits);
      const removedCards = changes.filter((c) => c.kind === "card-removed");
      if (removedCards.length > 0 && !acknowledgeCardRemoval) {
        throw new ApiError(
          422,
          "content_invalid",
          `This publish removes ${removedCards.length} Card(s) from the catalog (their items are no longer approved): ${removedCards.slice(0, 5).map((c) => c.key).join(", ")}. Send acknowledgeCardRemoval: true to publish anyway. Cards players already hold are not removed from their Logbooks.`,
        );
      }

      const inserted = await insertDocument(tx, {
        name,
        version: preview.next,
        body: preview.body,
        createdBy: principal,
        ...(note !== undefined ? { note } : {}),
      });
      if (!inserted) throw new ApiError(409, "version_conflict", "That version was written by someone else. Read the draft again.");

      const stored = await findDocument(tx, name, preview.next);
      if (!stored) throw new Error(`published ${name} v${preview.next} cannot be read back`);
      await tx.insert(adminAudit).values({
        actor: principal,
        action: "content_publish",
        target: name,
        detail: {
          name,
          version: preview.next,
          previousVersion: preview.publishedVersion,
          sha256: stored.sha256,
          byteSize: stored.byteSize,
          draftVersion,
          editors: editorsOf(edits),
          history: edits.history ?? [],
          ...(removedCards.length > 0 ? { acknowledgedCardRemoval: true } : {}),
          ...(note !== undefined ? { note } : {}),
          changeCount: changes.length,
          changes: changes.slice(0, MAX_LISTED_CHANGES),
        },
        createdAt: new Date(),
      });
      const next = await saveDraft(tx, name, draftVersion, {}, principal);
      return {
        name,
        version: preview.next,
        previousVersion: preview.publishedVersion,
        sha256: stored.sha256,
        byteSize: stored.byteSize,
        draftVersion: next,
        changeCount: changes.length,
      };
    });
    // Committed: report the manifest a player would be served now.
    const manifest = await this.documents.manifest();
    this.logger.log(`${principal} published ${name} v${result.version} (${result.changeCount} changes)`);
    return { ...result, manifestVersion: manifest.version };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Re-importing a later Field Awards sheet (slice A2). The sheet becomes edits in the field-awards DRAFT; publishing is the
  // ordinary publish route, so nothing reaches players until staff publish.

  /** Plans without writing or storing anything. A plan with any error is 422 import_invalid and carries the report. */
  async dryRunFieldAwardsImport(bytes: Uint8Array): Promise<FieldAwardsImportDryRun> {
    const sheet = await this.readAwardsSheet(bytes);
    return this.transaction(async (tx) => {
      const planned = await this.planAwardsImport(tx, sheet);
      return { dryRun: true, ...this.awardsImportView(planned) };
    }, READ_SNAPSHOT);
  }

  /**
   * Writes the plan into the draft. A plan that changes anything needs `confirm` = the planHash of a dry run (missing: 422
   * import_invalid; the draft or the version in force moved since: 409 plan_changed). The hash covers the draft revision, so an
   * edit that landed after the dry run can never be overwritten or silently merged: the confirm goes stale. The write is the PATCH
   * path: per-name advisory lock, draft revision + 1, a history entry (principal, action "import", the file's sha256). The original
   * file is stored first (content-addressed, kept). A plan with no change writes and stores nothing (`applied: false`).
   */
  async applyFieldAwardsImport(bytes: Uint8Array, fileName: string, principal: string, confirm?: string): Promise<FieldAwardsImportApplied> {
    const sheet = await this.readAwardsSheet(bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const early = await this.transaction(async (tx) => this.planAwardsImport(tx, sheet), READ_SNAPSHOT);
    const premature = this.awardsRefusal(early, confirm); // fail before storing anything
    if (premature) throw premature;
    if (early.plan.awards.length === 0) return { applied: false, ...this.awardsImportView(early) };

    const blobKey = `imports/field-awards/${sha256}.xlsx`;
    await storeImportBlob(this.blobs, this.logger, blobKey, bytes);

    const result = await this.transaction(async (tx) => {
      await lockDraft(tx, "field-awards");
      await lockSeed(tx);
      const { edits, draftVersion } = await this.loadEdits(tx, "field-awards");
      const locked = await this.planAwardsImport(tx, sheet, { edits, draftVersion });
      const refusal = this.awardsRefusal(locked, confirm);
      if (refusal) throw new ExpectedRefusal(refusal);
      if (locked.plan.awards.length === 0) return { applied: false as const, ...this.awardsImportView(locked) };
      const merged = withHistory(locked.merged as DraftEdits, principal, "import", draftVersion + 1, new Date(), sha256);
      const saved = await saveDraft(tx, "field-awards", draftVersion, merged, principal);
      this.logger.log(`${principal} imported ${fileName} (${sha256.slice(0, 12)}) into the field-awards draft: ${locked.plan.counts.fieldChanges} field change(s)`);
      return { applied: true as const, ...this.awardsImportView(locked), draftVersion: saved, file: { fileName, sha256, byteSize: bytes.length, blobKey } };
    });
    return result;
  }

  /**
   * Every transaction of this service. An ApiError thrown inside (version_conflict, nothing_to_publish, content_invalid, import_invalid,
   * plan_changed...) is an expected refusal: it rolls the transaction back as an ExpectedRollback, so the connection stays pooled
   * instead of being destroyed, and leaves as the very same ApiError. Anything else still destroys the connection.
   */
  private async transaction<T>(fn: (tx: Tx) => Promise<T>, config?: Parameters<DatabaseService["withTransaction"]>[1]): Promise<T> {
    try {
      return await this.database.withTransaction(async (tx) => {
        try {
          return await fn(tx);
        } catch (error) {
          if (error instanceof ApiError) throw new ExpectedRefusal(error);
          throw error;
        }
      }, config);
    } catch (error) {
      if (error instanceof ExpectedRefusal) throw error.error;
      throw error;
    }
  }

  private async readAwardsSheet(bytes: Uint8Array): Promise<{ rows: SheetAward[]; issues: ImportIssue[] }> {
    try {
      return parseFieldAwardsSheet(await readFirstSheet(bytes));
    } catch (error) {
      if (error instanceof SpreadsheetError) throw new ApiError(400, "invalid_request", error.message);
      throw error;
    }
  }

  /**
   * Matches the sheet to the awards of the preview (version in force + draft overlay), diffs it, and runs the document validators on the
   * result. Any problem is 422 import_invalid with the full report. `merged` = the overlay with the plan's edits in it.
   */
  private async planAwardsImport(
    db: Reader,
    sheet: { rows: SheetAward[]; issues: ImportIssue[] },
    known?: { edits: DraftEdits; draftVersion: number },
  ): Promise<AwardsImportPlanned> {
    const { edits, draftVersion } = known ?? (await this.loadEdits(db, "field-awards"));
    const preview = await this.preview(db, "field-awards", edits);
    const catalogTitle = new Map<string, string>(FIELD_AWARD_CATALOG.map((d) => [d.id, d.title]));
    const publishedTitle = new Map<string, string>(((preview.published?.["awards"] as { id: string; title: string }[] | undefined) ?? []).map((a) => [a.id, a.title]));
    const base: BaseAward[] = (preview.body["awards"] as (Omit<BaseAward, "names"> & { title: string })[]).map((a) => ({
      id: a.id,
      title: a.title,
      criteria: a.criteria,
      target: a.target,
      thresholdCell: a.thresholdCell,
      names: [...new Set([catalogTitle.get(a.id), publishedTitle.get(a.id), a.title].filter((n): n is string => n !== undefined).map(normaliseName))],
    }));
    const plan = planFieldAwardsImport(sheet.rows, sheet.issues, base);
    let merged: DraftEdits = edits;
    const errors = () => plan.issues.filter((i) => i.level !== "warning");
    if (errors().length === 0 && plan.awards.length > 0) {
      merged = mergeEdits("field-awards", edits, { awards: plan.awards.map(({ id, changes }) => ({ id, ...Object.fromEntries(changes.map((c) => [c.field, c.to])) })) });
      const after = await this.preview(db, "field-awards", merged);
      try {
        validateDocument("field-awards", after.body, after.next);
      } catch (error) {
        if (!(error instanceof DocumentValidationError || error instanceof CanonicalJsonError)) throw error;
        plan.issues.push({ row: 0, level: "error", message: `The Field Awards document would not be valid: ${error.message}` });
      }
    }
    if (errors().length > 0) {
      throw new ExpectedRefusal(new ApiError(422, "import_invalid", `The import has ${errors().length} error(s); nothing was imported.`, {}, { report: plan.issues }));
    }
    return { plan, merged, publishedVersion: preview.publishedVersion, draftVersion };
  }

  private awardsImportView(planned: AwardsImportPlanned) {
    return {
      publishedVersion: planned.publishedVersion,
      draftVersion: planned.draftVersion,
      counts: planned.plan.counts,
      planHash: fieldAwardsPlanHash(planned, planned.plan),
      requiresConfirm: planned.plan.awards.length > 0,
      awards: planned.plan.awards,
      warnings: planned.plan.issues.filter((i) => i.level === "warning"),
    };
  }

  private awardsRefusal(planned: AwardsImportPlanned, confirm: string | undefined): ApiError | undefined {
    if (confirm === undefined) {
      if (planned.plan.awards.length === 0) return undefined;
      return new ApiError(
        422,
        "import_invalid",
        `This import would change ${planned.plan.awards.length} Field Award(s) in the draft. Run it with ?dryRun=true first, review the changes, then repeat it with ?confirm=<planHash> from that dry run. Nothing was imported.`,
      );
    }
    if (confirm !== fieldAwardsPlanHash(planned, planned.plan)) {
      return new ApiError(
        409,
        "plan_changed",
        "The draft or the version in force changed since the dry run, so the confirmed plan no longer applies. Run a new dry run and review it. Nothing was imported.",
      );
    }
    return undefined;
  }

  private async view(db: Reader, name: StoredDocumentName): Promise<DraftView> {
    const { edits, draftVersion } = await this.loadEdits(db, name);
    return this.toView(name, draftVersion, edits, await this.preview(db, name, edits));
  }

  private toView(name: StoredDocumentName, draftVersion: number, edits: DraftEdits, preview: Preview): DraftView {
    const changes = preview.changed || preview.published ? this.changesOf(name, preview, edits) : [];
    return {
      name,
      publishedVersion: preview.publishedVersion,
      draftVersion,
      changed: preview.changed,
      edits,
      changeCount: changes.length,
      changes: changes.slice(0, MAX_LISTED_CHANGES),
    };
  }

  /** What a publish would change, per document kind. */
  private changesOf(name: StoredDocumentName, preview: Preview, edits: DraftEdits): Array<Change | FaqChange | CommunityChange> {
    if (name === "faq") return describeFaqChanges(faqWorkingOf(preview.published ?? EMPTY_FAQ_WORKING), faqWorkingOf(preview.body));
    if (name === "aviation-community") return describeCommunityChanges(communityWorkingOf(preview.published ?? EMPTY_COMMUNITY_WORKING), communityWorkingOf(preview.body));
    return describeChanges(name, preview.published, preview.body, edits);
  }

  /** The stored overlay, validated. A row that no longer validates (hand-edited) is 422: it cannot reach a published document; discard it. */
  private async loadEdits(db: Reader, name: StoredDocumentName): Promise<{ edits: DraftEdits; draftVersion: number }> {
    const row = await findDraft(db, name);
    if (!row) return { edits: {}, draftVersion: 0 };
    try {
      const edits = parseStoredEdits(name, row.edits);
      if (name === "faq" && edits.faq) parseFaqWorking(edits.faq);
      if (name === "aviation-community" && edits.community) parseCommunityWorking(edits.community);
      return { edits, draftVersion: row.version };
    } catch (error) {
      if (!(error instanceof z.ZodError || error instanceof FaqValidationError || error instanceof CommunityValidationError)) throw error;
      this.logger.error(
        `the stored ${name} draft does not validate and is refused: ${error instanceof z.ZodError ? error.issues.slice(0, 3).map((i) => i.message).join("; ") : error.message}`,
      );
      throw new ApiError(422, "content_invalid", `The stored ${name} draft is not valid. Discard it (version ${row.version}) and edit again.`);
    }
  }

  /** What the document would be: the one in force with the overlay applied, as version `next`. Pure reads. */
  private async preview(db: Reader, name: StoredDocumentName, edits: DraftEdits): Promise<Preview> {
    const inForce = await documentInForce(db, name);
    const publishedRow = inForce ? await findDocument(db, name, inForce.meta.version) : undefined;
    const published = publishedRow ? (publishedRow.body as Record<string, unknown>) : undefined;
    if (!published && name !== "clipper-cards" && name !== "faq" && name !== "aviation-community") {
      throw new ApiError(503, "service_unavailable", "Content is not ready yet. Retry shortly.", { "Retry-After": "5" });
    }
    const next = await nextDocumentVersion(db, name);
    let body: Record<string, unknown>;
    let sealable = 0;
    let changed: boolean | undefined;
    switch (name) {
      case "field-awards":
        body = applyFieldAwardEdits(published, edits);
        break;
      case "aircraft-tags":
        body = applyTagEdits(published, edits);
        break;
      case "clipper-cards": {
        const derived = await this.derivedCards(db, next);
        sealable = derived.sealable;
        body = applyCardNames(derived.body, published, edits);
        break;
      }
      case "aviation-community": {
        const base = published ? communityWorkingOf(published) : EMPTY_COMMUNITY_WORKING;
        const working = edits.community ?? base;
        body = { ...working };
        changed = !sameCommunity(working, base);
        break;
      }
      case "faq": {
        // The draft is the whole working body; without one the document in force (or the empty base) is the working body.
        const base = published ? faqWorkingOf(published) : EMPTY_FAQ_WORKING;
        const working = edits.faq ?? base;
        body = { ...working };
        changed = !sameFaq(working, base);
        break;
      }
    }
    body = withVersion(body, next);
    changed ??= published ? !sameContent(body, published) : sealable > 0;
    return { published, publishedVersion: inForce?.meta.version ?? null, next, body, changed, sealable };
  }

  /** clipper-cards as the content stands now: the commercial families plus every approved Military item the schema can hold. */
  private async derivedCards(db: Reader, version: number): Promise<{ body: Record<string, unknown>; sealable: number }> {
    const items = await militaryCardItems(db);
    const { accepted, skipped } = sealableMilitaryItems(items, SEED_COMMERCIAL_CARD_KEYS.size);
    for (const item of skipped) this.logger.warn(`clipper-cards: Military item ${item.id} is left out (${item.why})`);
    return { body: buildClipperCardsBody(version, accepted), sealable: accepted.length };
  }

  /** An edit may only name something that exists: a Card in the document (or derivable from the content), never an invented key. */
  private async assertKnownTargets(tx: Tx, name: StoredDocumentName, edits: DraftEdits, request: unknown): Promise<void> {
    if (name === "field-awards") return; // ids are an enum in the request schema
    const preview = await this.preview(tx, name === "aircraft-tags" ? "clipper-cards" : name, name === "aircraft-tags" ? {} : edits);
    const cards = new Set(((preview.body["cards"] as { key: string }[] | undefined) ?? []).map((c) => c.key));
    if (name === "clipper-cards") {
      const unknown = (request as { names: { key: string }[] }).names.filter((n) => !cards.has(n.key)).map((n) => n.key);
      if (unknown.length) throw new ApiError(422, "content_invalid", `Not a Card in the catalog: ${unknown.slice(0, 5).join(", ")}.`);
      return;
    }
    const current = await this.preview(tx, "aircraft-tags", {});
    const known = new Set(((current.body["entries"] as { cardKey: string }[]) ?? []).map((e) => e.cardKey));
    const unknown = (request as { entries: { cardKey: string }[] }).entries.filter((e) => !known.has(e.cardKey) && !cards.has(e.cardKey)).map((e) => e.cardKey);
    if (unknown.length) throw new ApiError(422, "content_invalid", `Not a Card in the catalog: ${unknown.slice(0, 5).join(", ")}.`);
  }

  /** Staff may not drop a tag the client supplied unless the edit says so (`acknowledgeClientTagRemoval`). */
  private assertRemovalsAcknowledged(name: StoredDocumentName, preview: Preview, edits: DraftEdits): void {
    if (name !== "aircraft-tags") return;
    const removals = unacknowledgedClientRemovals(preview.published, edits);
    if (removals.length === 0) return;
    const list = removals.slice(0, 5).map((r) => `${r.key}: ${r.tags.join(", ")}`).join("; ");
    throw new ApiError(422, "content_invalid", `This would remove a tag the client supplied (${list}). Send acknowledgeClientTagRemoval: true on that entry to confirm.`);
  }

  /** The publish check: the existing validators (28 ids once, metrics unchanged, integer targets >= 1, unique keys, body version). */
  private assertValid(name: StoredDocumentName, preview: Preview): void {
    try {
      validateDocument(name, preview.body, preview.next);
    } catch (error) {
      if (error instanceof DocumentValidationError || error instanceof CanonicalJsonError) {
        throw new ApiError(422, "content_invalid", `The ${name} document would not be valid: ${error.message}`);
      }
      throw error;
    }
  }
}
