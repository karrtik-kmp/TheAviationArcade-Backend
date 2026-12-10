import type { PipeTransform } from "@nestjs/common";
import { z } from "zod";
import { ApiError } from "../../common/errors.js";
import type { Rank } from "../../rules/ranks.js";

/** Ranks staff may grant: every rank above Trainee (docs/plans/staff-grants.md D1). */
export const GRANTABLE_RANKS = ["first-officer", "captain", "check-airman", "chief-pilot"] as const satisfies readonly Rank[];
export type GrantableRank = (typeof GRANTABLE_RANKS)[number];

// Shape only (unknown key, wrong type, bad rank, endsAt not ISO-8601 with an offset) is 400 invalid_request. Absent fields are left to
// the field checks below, which answer 422 (amendment B2), so `reason` and `endsAt` are optional here.
const rankShape = z.strictObject({ rank: z.enum(GRANTABLE_RANKS), reason: z.string().optional() });
const passShape = z.strictObject({ endsAt: z.iso.datetime({ offset: true }).optional(), reason: z.string().optional() });

/** Trimmed reason, 1-500 characters (code points, as Postgres `length`). Missing or blank is 422 reason_required; too long is 422 reason_invalid. */
export function reasonOf(raw: string | undefined): string {
  const reason = raw?.trim() ?? "";
  if (reason === "") throw new ApiError(422, "reason_required", "A reason is required. Nothing was changed.");
  // Postgres text cannot hold NUL (22021 would be a 500), so refuse it here as an invalid reason.
  if ([...reason].length > 500 || reason.includes("\u0000")) throw new ApiError(422, "reason_invalid", "The reason is at most 500 characters and has no NUL character. Nothing was changed.");
  return reason;
}

const bad = () => new ApiError(400, "invalid_request", "Send the fields in the documented shape. Nothing was changed.");

export function parseRankGrantBody(raw: unknown): { rank: GrantableRank; reason: string } {
  const parsed = rankShape.safeParse(raw);
  if (!parsed.success) throw bad();
  return { rank: parsed.data.rank, reason: reasonOf(parsed.data.reason) };
}

/** `endsAt` comes back as a Date; whether it is in the future is judged in the player lock (422 end_date_not_future), not here. */
export function parsePassGrantBody(raw: unknown): { endsAt: Date; reason: string } {
  const parsed = passShape.safeParse(raw);
  if (!parsed.success) throw bad();
  if (parsed.data.endsAt === undefined) throw new ApiError(422, "end_date_required", "endsAt is required. Nothing was changed.");
  return { endsAt: new Date(parsed.data.endsAt), reason: reasonOf(parsed.data.reason) };
}

/** `@Body(new GrantBodyPipe(parseRankGrantBody))` */
export class GrantBodyPipe<T> implements PipeTransform<unknown, T> {
  constructor(private readonly parse: (raw: unknown) => T) {}
  transform(value: unknown): T {
    return this.parse(value);
  }
}
