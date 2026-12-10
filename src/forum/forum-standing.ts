import type { ForumSanctionKind } from "../db/enums.js";

/** A sanction row as the standing reads need it. `now` is always the database clock (never the process clock). */
export type SanctionLike = { id: number; kind: ForumSanctionKind; reason: string; startsAt: Date; endsAt: Date | null; liftedAt: Date | null };
export type SanctionView = { id: number; kind: ForumSanctionKind; reason: string; startsAt: string; endsAt: string | null };
export type Standing = { state: "ok" } | { state: "suspended" | "banned"; sanction: SanctionLike };

/** Active = not lifted and not yet ended (a ban never ends). Computed at read time; there is no expiry job. */
export function isActive(sanction: SanctionLike, now: Date): boolean {
  return sanction.liftedAt === null && (sanction.endsAt === null || sanction.endsAt > now);
}

/** An active ban wins; else the active suspension that ends last; else ok. */
export function standingOf(sanctions: readonly SanctionLike[], now: Date): Standing {
  const active = sanctions.filter((s) => isActive(s, now));
  const ban = active.find((s) => s.kind === "ban");
  if (ban) return { state: "banned", sanction: ban };
  const suspension = active.filter((s) => s.kind === "suspension").sort((a, b) => (b.endsAt?.getTime() ?? 0) - (a.endsAt?.getTime() ?? 0))[0];
  return suspension ? { state: "suspended", sanction: suspension } : { state: "ok" };
}

/** The sanction object of the contract: `{ id, kind, reason, startsAt, endsAt | null }`. */
export function sanctionView(s: SanctionLike): SanctionView {
  return { id: s.id, kind: s.kind, reason: s.reason, startsAt: s.startsAt.toISOString(), endsAt: s.endsAt?.toISOString() ?? null };
}
