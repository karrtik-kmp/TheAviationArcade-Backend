import { z } from "zod";
import { safeHttpUrl } from "../media/media-submission.js";
import { canonicalBytes, canonicalJson, sha256Hex } from "./canonical.js";
import { issues, requestText, storedText } from "./faq.js";

/**
 * The Aviation Community site document (docs/plans/aviation-community.md C2-C8). Pure: the `aviation-community.v1` body schema, the
 * PATCH operations and their application, the change list and the export file. Like the FAQ, the draft is the WHOLE working body
 * (`edits.community`, without `version`); the database side is the shared draft/document machinery (content-admin.service.ts).
 * Array order is the editorial order.
 */
export const COMMUNITY_FORMAT = "aviation-community.v1";
/** The client's seven categories (client-answers 2026-11-25 CQ-3, SRS 5.7); the labels live in the Admin and the website. */
export const COMMUNITY_CATEGORIES = [
  "plane-spotting",
  "simulators",
  "mobile-games",
  "travel-forums",
  "aviation-events",
  "travel-sites",
  "airplane-information",
] as const;
export const MAX_COMMUNITY_ENTRIES = 200;
export const MAX_COMMUNITY_LINKS = 5;
export const MAX_COMMUNITY_OPERATIONS = 25;
const MAX_NAME = 120;
const MAX_DESCRIPTION = 1000;
const MAX_LABEL = 60;
const MAX_URL = 500;

const id = z.string().regex(/^[a-z0-9-]{1,64}$/, "an id is 1-64 characters of a-z, 0-9 and -");
const category = z.enum(COMMUNITY_CATEGORIES);

const httpsOnly = (url: string) => url.startsWith("https://") && url.length <= MAX_URL;
const URL_MESSAGE = `must be an https URL of at most ${MAX_URL} characters`;
/** A request url: safeHttpUrl's normal form, https only (A3). */
const requestUrl = safeHttpUrl.pipe(z.string().refine(httpsOnly, URL_MESSAGE));
/** A stored url must already be in normal form (what safeHttpUrl would return for it). */
const storedUrl = z.string().superRefine((value, ctx) => {
  const normal = safeHttpUrl.safeParse(value);
  if (!normal.success || normal.data !== value || !httpsOnly(value)) ctx.addIssue({ code: "custom", message: URL_MESSAGE });
});

const linkSchema = z.strictObject({ label: storedText(MAX_LABEL, false), url: storedUrl });
const entrySchema = z.strictObject({
  id,
  category,
  name: storedText(MAX_NAME, false),
  description: storedText(MAX_DESCRIPTION, true),
  links: z.array(linkSchema).max(MAX_COMMUNITY_LINKS),
  featured: z.boolean(),
});

const bodySchema = z.strictObject({
  format: z.literal(COMMUNITY_FORMAT),
  version: z.number().int().min(0),
  entries: z.array(entrySchema).max(MAX_COMMUNITY_ENTRIES),
});

/** The draft's working body: the document without its version (the version is assigned at publish). */
export const communityWorkingSchema = z.strictObject({ format: z.literal(COMMUNITY_FORMAT), entries: z.array(entrySchema).max(MAX_COMMUNITY_ENTRIES) });

export type CommunityLink = z.infer<typeof linkSchema>;
export type CommunityEntry = z.infer<typeof entrySchema>;
export type CommunityWorking = z.infer<typeof communityWorkingSchema>;
export type CommunityBody = z.infer<typeof bodySchema>;

export class CommunityValidationError extends Error {}

/** The base before the first publish: version 0, no entries. */
export const EMPTY_COMMUNITY_WORKING: CommunityWorking = { format: COMMUNITY_FORMAT, entries: [] };

function checkUnique(entries: readonly CommunityEntry[]): void {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) throw new CommunityValidationError(`aviation-community: entry ${entry.id} appears twice`);
    seen.add(entry.id);
  }
}

/** Validates a stored or about-to-be-stored aviation-community.v1 body (version equal to the row's when given). */
export function parseCommunity(body: unknown, expectedVersion?: number): CommunityBody {
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) throw new CommunityValidationError(`aviation-community: ${issues(parsed.error)}`);
  if (expectedVersion !== undefined && parsed.data.version !== expectedVersion) {
    throw new CommunityValidationError(`aviation-community: body version ${parsed.data.version} differs from the row version ${expectedVersion}`);
  }
  checkUnique(parsed.data.entries);
  return parsed.data;
}

/** The stored draft body, validated (the version is not part of it). */
export function parseCommunityWorking(value: unknown): CommunityWorking {
  const parsed = communityWorkingSchema.safeParse(value);
  if (!parsed.success) throw new CommunityValidationError(`aviation-community: ${issues(parsed.error)}`);
  checkUnique(parsed.data.entries);
  return parsed.data;
}

// ---------------------------------------------------------------------------------------------------------------
// Operations

const requestLink = z.strictObject({ label: requestText(MAX_LABEL, false), url: requestUrl });

export const communityOperationSchema = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("upsertEntry"),
    id,
    category,
    name: requestText(MAX_NAME, false),
    description: requestText(MAX_DESCRIPTION, true),
    links: z.array(requestLink).max(MAX_COMMUNITY_LINKS),
    featured: z.boolean(),
  }),
  z.strictObject({ op: z.literal("removeEntry"), id }),
  // The shape bound is the largest valid index; a position past the END of the current list is a 422.
  z.strictObject({ op: z.literal("moveEntry"), id, position: z.number().int().min(0).max(MAX_COMMUNITY_ENTRIES - 1) }),
]);
export type CommunityOperation = z.infer<typeof communityOperationSchema>;

export const communityEditRequest = z.strictObject({
  draftVersion: z.number().int().min(0).max(2_000_000_000),
  operations: z.array(communityOperationSchema).min(1).max(MAX_COMMUNITY_OPERATIONS),
});

/** A semantic refusal of one operation (422 content_invalid). `index` is the operation's 0-based position in the request. */
export class CommunityOperationError extends Error {
  constructor(
    readonly index: number,
    message: string,
  ) {
    super(`Operation ${index} (${message})`);
  }
}

/** Applies the operations in order to a copy of `working`; the first refused one throws and nothing is returned (all or nothing). */
export function applyCommunityOperations(working: CommunityWorking, operations: readonly CommunityOperation[]): CommunityWorking {
  const body = structuredClone(working);
  const list = body.entries;
  operations.forEach((operation, i) => {
    const refuse = (message: string): never => {
      throw new CommunityOperationError(i, `${operation.op}: ${message}`);
    };
    const at = list.findIndex((e) => e.id === operation.id);
    switch (operation.op) {
      case "upsertEntry": {
        const { op: _op, ...entry } = operation;
        if (at >= 0) list[at] = entry;
        else {
          if (list.length >= MAX_COMMUNITY_ENTRIES) refuse(`at most ${MAX_COMMUNITY_ENTRIES} entries`);
          list.push(entry);
        }
        return;
      }
      case "removeEntry":
        if (at < 0) refuse(`no entry ${operation.id}`);
        list.splice(at, 1);
        return;
      case "moveEntry": {
        if (at < 0) refuse(`no entry ${operation.id}`);
        if (operation.position > list.length - 1) refuse(`position ${operation.position} is out of range 0..${list.length - 1}`);
        const [moved] = list.splice(at, 1);
        list.splice(operation.position, 0, moved!);
        return;
      }
    }
  });
  return body;
}

// ---------------------------------------------------------------------------------------------------------------
// Changes (view and audit)

export type CommunityChange = { kind: string; key: string; field?: string; from?: unknown; to?: unknown };

/** True when two working bodies are the same document. */
export function sameCommunity(a: CommunityWorking, b: CommunityWorking): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/** What a publish (or the pending draft) changes, in document order. A move is reported for an entry whose index among the entries present in both versions changed. */
export function describeCommunityChanges(before: CommunityWorking, after: CommunityWorking): CommunityChange[] {
  const out: CommunityChange[] = [];
  const old = new Map(before.entries.map((e) => [e.id, e]));
  const now = new Set(after.entries.map((e) => e.id));
  const inBefore = before.entries.map((e) => e.id).filter((x) => now.has(x));
  const inAfter = after.entries.map((e) => e.id).filter((x) => old.has(x));
  for (const entry of after.entries) {
    const was = old.get(entry.id);
    if (!was) {
      out.push({ kind: "entry-added", key: entry.id, to: entry.name });
      continue;
    }
    if (inBefore.indexOf(entry.id) !== inAfter.indexOf(entry.id)) {
      out.push({ kind: "entry-moved", key: entry.id, field: "position", from: inBefore.indexOf(entry.id), to: inAfter.indexOf(entry.id) });
    }
    for (const field of ["category", "name", "description", "links", "featured"] as const) {
      if (canonicalJson({ v: was[field] }) !== canonicalJson({ v: entry[field] })) {
        out.push({ kind: "entry-edited", key: entry.id, field, from: was[field], to: entry[field] });
      }
    }
  }
  for (const entry of before.entries) if (!now.has(entry.id)) out.push({ kind: "entry-removed", key: entry.id, from: entry.name });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Export and import between hosts (C8)

export const COMMUNITY_EXPORT_KIND = "aviation-community-export";

/** The digest of an export: the canonical bytes of { format, entries }, without `version`, so the same content has the same digest on every host. */
export function communityContentSha256(entries: CommunityWorking["entries"]): string {
  return sha256Hex(canonicalBytes({ format: COMMUNITY_FORMAT, entries }));
}

const HOST = /^[A-Za-z0-9.:\[\]-]{1,255}$/;

const exportSchema = z.strictObject({
  kind: z.literal(COMMUNITY_EXPORT_KIND),
  format: z.literal(COMMUNITY_FORMAT),
  sourceHost: z.string().regex(HOST),
  sourceVersion: z.number().int().min(1).max(2_000_000_000),
  publishedAt: z.string().max(40),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  entries: z.array(entrySchema).max(MAX_COMMUNITY_ENTRIES),
});
export type CommunityExport = z.infer<typeof exportSchema>;

export function buildCommunityExport(input: { sourceHost: string; sourceVersion: number; publishedAt: string; entries: CommunityWorking["entries"] }): CommunityExport {
  return { kind: COMMUNITY_EXPORT_KIND, format: COMMUNITY_FORMAT, ...input, sha256: communityContentSha256(input.entries) };
}

/** The import request: only its own frame is a shape (400); everything inside `file` is judged by parseCommunityExport (422). */
export const communityImportRequest = z.strictObject({
  draftVersion: z.number().int().min(0).max(2_000_000_000),
  file: z.record(z.string(), z.unknown()),
});

/** Strictly validates an uploaded export: kind, format, shape, uniqueness and the digest. Throws CommunityValidationError (a 422 for the caller). */
export function parseCommunityExport(file: unknown): CommunityExport {
  const parsed = exportSchema.safeParse(file);
  if (!parsed.success) {
    const own = file as { kind?: unknown; format?: unknown } | null;
    if (own?.kind !== COMMUNITY_EXPORT_KIND) throw new CommunityValidationError(`The file is not an Aviation Community export (kind must be "${COMMUNITY_EXPORT_KIND}").`);
    if (own.format !== COMMUNITY_FORMAT) throw new CommunityValidationError(`The file has format ${JSON.stringify(own.format)}; this server reads "${COMMUNITY_FORMAT}".`);
    throw new CommunityValidationError(`The file is not a valid Aviation Community export: ${issues(parsed.error)}`);
  }
  checkUnique(parsed.data.entries);
  if (communityContentSha256(parsed.data.entries) !== parsed.data.sha256) {
    throw new CommunityValidationError("The file's sha256 does not match its entries (the file was edited or damaged).");
  }
  return parsed.data;
}
