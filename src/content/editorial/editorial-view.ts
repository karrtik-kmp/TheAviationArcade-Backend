import type { CdnConfig } from "../../config/config.module.js";
import type { EditorialItemRow } from "../../db/schema.js";
import { toImageRef } from "../media/image-ref.js";
import type { ImageRefView } from "../media/image-ref.js";
import { mediaIdOf } from "../media/media-view.js";
import type { MediaVersionRow } from "../media/media-view.js";
import { formatEditorialId } from "./editorial-rules.js";
import type { EditorialData } from "./editorial-rules.js";

/** The API `EditorialItem` (docs/openapi.yaml). Staff only; no principal is part of it. */
export type EditorialItemView = {
  id: string;
  kind: EditorialItemRow["kind"];
  mediaId: string;
  status: EditorialItemRow["status"];
  dateKey: string | null;
  version: number;
  data: EditorialData;
  /** T47 staff overrides; null follows the photographer's submission. */
  manufacturer: string | null;
  model: string | null;
  variant: string | null;
  featured: boolean;
  galleryOrder: number | null;
  /** Read-only: the submission's values (all null with no submission, and for an identifier item). */
  submissionAircraft: AircraftView;
  createdAt: string;
  updatedAt: string;
};

export type AircraftView = { manufacturer: string | null; model: string | null; variant: string | null };
const NO_AIRCRAFT: AircraftView = { manufacturer: null, model: null, variant: null };

export function toEditorialView(row: EditorialItemRow, submission: AircraftView | null): EditorialItemView {
  return {
    id: formatEditorialId(row.id),
    kind: row.kind,
    mediaId: mediaIdOf(row.mediaId),
    status: row.status,
    dateKey: row.dateKey,
    version: row.version,
    data: row.data as EditorialData,
    manufacturer: row.manufacturer,
    model: row.model,
    variant: row.variant,
    featured: row.featured,
    galleryOrder: row.galleryOrder,
    submissionAircraft: row.kind === "plane-of-the-day" && submission ? { manufacturer: submission.manufacturer, model: submission.model, variant: submission.variant } : NO_AIRCRAFT,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * The API `PublicFeature`. Every field is named here, so nothing else can leak: no staff-typed `credit` (the one public
 * attribution is `image.licence.credit`, frozen on the published media version), no staff-typed `photographer` or `instagram`
 * (both come from the photographer's submission, D5), no answer, distractor, difficulty, source, status, version, owner or rights.
 */
export type PublicFeatureView = {
  id: string;
  date: string;
  title: string;
  aircraft: string;
  airport: string | null;
  photographer: string;
  photographerLink: { name: string; url: string } | null;
  instagram: string;
  description: string;
  /** The effective values: the entry's staff override, else the photographer's (T47). */
  manufacturer: string | null;
  model: string | null;
  variant: string | null;
  featured: boolean;
  image: ImageRefView;
};

/** The public part of the item's media_submissions row (all null with no row); `instagram` is already consent-gated by SQL. */
export type PublicSubmission = { airport: string | null; publicName: string | null; publicLink: string | null; instagram: string | null } & AircraftView;

/** `version` is the media's PUBLISHED version row (the caller has already checked it is published and has a credit). `signNow` is for signing only. */
export function toPublicFeature(row: EditorialItemRow, version: MediaVersionRow, submission: PublicSubmission | null, cdn: CdnConfig | undefined, signNow: Date): PublicFeatureView {
  const data = row.data as EditorialData;
  if (row.dateKey === null) throw new Error("A public feature needs a date.");
  return {
    id: formatEditorialId(row.id),
    date: row.dateKey,
    title: data.title,
    aircraft: data.aircraft,
    airport: submission?.airport ?? null,
    photographer: submission?.publicName ?? "",
    photographerLink: submission?.publicName && submission.publicLink ? { name: submission.publicName, url: submission.publicLink } : null,
    instagram: submission?.instagram ?? "",
    description: data.description,
    manufacturer: row.manufacturer ?? submission?.manufacturer ?? null,
    model: row.model ?? submission?.model ?? null,
    variant: row.variant ?? submission?.variant ?? null,
    featured: row.featured,
    image: toImageRef(row.mediaId, version, cdn, signNow),
  };
}
