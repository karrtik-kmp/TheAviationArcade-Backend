import { Inject, Injectable, Logger } from "@nestjs/common";
import { and, asc, eq, gt, inArray } from "drizzle-orm";
import { uidOfAccountPrincipal } from "../accounts/account-principal.js";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";
import { databaseNow } from "../database/clock.js";
import { rootCause } from "../database/database-errors.js";
import { DatabaseService } from "../database/database.module.js";
import type { Tx } from "../database/database.module.js";
import { accountRoles, adminAudit, adminRefreshFamilies, adminRefreshTokens } from "../db/schema.js";
import { lockPrincipalFamilies } from "./families.js";
import { hashToken, sameBytes } from "./token.js";

/** docs/plans/admin-session-refresh.md Part 2 (R2 to R5). Every write is one transaction; every time is the database clock. */

export const IDLE_MS = 2 * 24 * 3600_000;
export const MAX_ABSOLUTE_MS = 14 * 24 * 3600_000 + 5 * 60_000;
export const REUSE_WINDOW_MS = 60_000;
export const MAX_ACTIVE_FAMILIES = 20;
export const AUDIT_ACTOR = "system:admin-refresh";

/** Why a rotate or an envelope update was refused. Every one answers 401 with the reason beside the error. */
export type RefusalReason = "idle_expired" | "absolute_expired" | "revoked" | "unknown" | "reused";

export type RegisterInput = { familyId: string; tokenHash: Buffer; envelope: Buffer; absoluteExpiresAt: Date };
export type RegisterOutcome =
  | { kind: "ok"; idleExpiresAt: Date; absoluteExpiresAt: Date }
  | { kind: "blocked" }
  | { kind: "bad_expiry" }
  | { kind: "exists" };

export type Renewal = { uid: string; familyId: string; envelope: Buffer; idleExpiresAt: Date; absoluteExpiresAt: Date };
export type RotateOutcome = ({ kind: "ok" } & Renewal) | { kind: "refused"; reason: RefusalReason; familyId?: string };
export type EnvelopeOutcome = { kind: "ok"; familyId: string } | { kind: "refused"; reason: RefusalReason; familyId?: string };

const minDate = (a: Date, b: Date): Date => (a.getTime() <= b.getTime() ? a : b);

@Injectable()
export class AdminRefreshService {
  private readonly logger = new Logger("AdminRefresh");

  constructor(
    private readonly database: DatabaseService,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, "firebaseProjectId">,
  ) {}

  /**
   * R2. The caller's principal comes from the verified session cookie, never from the body. A blocked account (a `blocked` photographer
   * row) is refused. The principal lock serialises this against account changes (which end families under the same lock) and against
   * another register of the same principal; past 20 active families the oldest are revoked as `evicted`.
   */
  async register(principal: string, input: RegisterInput): Promise<RegisterOutcome> {
    try {
      return await this.database.withTransaction(async (tx): Promise<RegisterOutcome> => {
        await lockPrincipalFamilies(tx, principal);
        const now = await databaseNow(tx);
        const [blocked] = await tx
          .select({ state: accountRoles.state })
          .from(accountRoles)
          .where(and(eq(accountRoles.principal, principal), eq(accountRoles.role, "photographer"), eq(accountRoles.state, "blocked")));
        if (blocked) return { kind: "blocked" };
        const absolute = input.absoluteExpiresAt;
        if (absolute.getTime() <= now.getTime() || absolute.getTime() > now.getTime() + MAX_ABSOLUTE_MS) return { kind: "bad_expiry" };
        const active = await tx
          .select({ id: adminRefreshFamilies.familyId })
          .from(adminRefreshFamilies)
          // Only live families count toward the 20: one already past its absolute deadline is dead whatever its state says.
          .where(and(eq(adminRefreshFamilies.principal, principal), eq(adminRefreshFamilies.state, "active"), gt(adminRefreshFamilies.absoluteExpiresAt, now)))
          .orderBy(asc(adminRefreshFamilies.createdAt), asc(adminRefreshFamilies.familyId));
        const excess = active.length - (MAX_ACTIVE_FAMILIES - 1);
        if (excess > 0) {
          await tx
            .update(adminRefreshFamilies)
            .set({ state: "revoked", revokeReason: "evicted", revokedAt: now, updatedAt: now })
            .where(
              and(
                inArray(
                  adminRefreshFamilies.familyId,
                  active.slice(0, excess).map((row) => row.id),
                ),
                eq(adminRefreshFamilies.state, "active"),
              ),
            );
        }
        const idle = minDate(new Date(now.getTime() + IDLE_MS), absolute);
        await tx.insert(adminRefreshFamilies).values({
          familyId: input.familyId,
          principal,
          envelope: input.envelope,
          state: "active",
          absoluteExpiresAt: absolute,
          createdAt: now,
          updatedAt: now,
        });
        await tx.insert(adminRefreshTokens).values({ tokenHash: input.tokenHash, familyId: input.familyId, state: "current", idleExpiresAt: idle, createdAt: now });
        return { kind: "ok", idleExpiresAt: idle, absoluteExpiresAt: absolute };
      });
    } catch (error) {
      // A duplicate family id or token hash: nothing was written (the transaction rolled back).
      if ((rootCause(error) as { code?: unknown }).code === "23505") return { kind: "exists" };
      throw error;
    }
  }

  /**
   * R3. Possession of the opaque token is the credential. Locks: the family row, then the token row, and every decision is made from the
   * locked rows. The outcome is RETURNED so a revocation and its audit row commit even though the caller then answers 401.
   */
  async rotate(tokenBytes: Buffer, successorHash: Buffer): Promise<RotateOutcome> {
    const hash = hashToken(tokenBytes);
    return this.database.withTransaction(async (tx): Promise<RotateOutcome> => {
      const located = await this.lockFamilyAndToken(tx, hash);
      if (located.kind === "unknown") return { kind: "refused", reason: "unknown" };
      const { family, token } = located;
      const uid = uidOfAccountPrincipal(family.principal, this.config.firebaseProjectId);
      if (uid === undefined) return { kind: "refused", reason: "unknown", familyId: family.familyId };
      const now = await databaseNow(tx);
      const refuse = (reason: RefusalReason): RotateOutcome => ({ kind: "refused", reason, familyId: family.familyId });
      if (family.state === "revoked") return refuse("revoked");
      if (family.absoluteExpiresAt.getTime() <= now.getTime()) return refuse("absolute_expired");

      if (token.state === "used") {
        const [successor] =
          token.successorHash === null ? [] : await tx.select().from(adminRefreshTokens).where(eq(adminRefreshTokens.tokenHash, token.successorHash));
        const repeat =
          token.usedAt !== null &&
          now.getTime() - token.usedAt.getTime() <= REUSE_WINDOW_MS &&
          token.successorHash !== null &&
          sameBytes(token.successorHash, successorHash) &&
          successor !== undefined &&
          successor.familyId === family.familyId &&
          successor.state === "current";
        if (repeat && successor) {
          return { kind: "ok", uid, familyId: family.familyId, envelope: family.envelope, idleExpiresAt: successor.idleExpiresAt, absoluteExpiresAt: family.absoluteExpiresAt };
        }
        await this.revokeForReuse(tx, family.familyId, family.principal, now);
        return refuse("reused");
      }

      if (token.idleExpiresAt.getTime() <= now.getTime()) return refuse("idle_expired");
      // Retire the current token BEFORE inserting its successor: the table allows one `current` row per family.
      await tx
        .update(adminRefreshTokens)
        .set({ state: "used", successorHash, usedAt: now })
        .where(and(eq(adminRefreshTokens.tokenHash, hash), eq(adminRefreshTokens.state, "current")));
      const idle = minDate(new Date(now.getTime() + IDLE_MS), family.absoluteExpiresAt);
      const inserted = await tx
        .insert(adminRefreshTokens)
        .values({ tokenHash: successorHash, familyId: family.familyId, state: "current", idleExpiresAt: idle, createdAt: now })
        .onConflictDoNothing()
        .returning({ id: adminRefreshTokens.tokenHash });
      if (inserted.length === 0) {
        // The successor hash already exists somewhere: a replayed or forged chain. End the family; the used mark stays.
        await this.revokeForReuse(tx, family.familyId, family.principal, now);
        return refuse("reused");
      }
      await tx.update(adminRefreshFamilies).set({ updatedAt: now }).where(eq(adminRefreshFamilies.familyId, family.familyId));
      return { kind: "ok", uid, familyId: family.familyId, envelope: family.envelope, idleExpiresAt: idle, absoluteExpiresAt: family.absoluteExpiresAt };
    });
  }

  /** R4. Replace the family's envelope; only the `current` token of an active, unexpired family may. Same locks as rotate. */
  async updateEnvelope(tokenBytes: Buffer, envelope: Buffer): Promise<EnvelopeOutcome> {
    const hash = hashToken(tokenBytes);
    return this.database.withTransaction(async (tx): Promise<EnvelopeOutcome> => {
      const located = await this.lockFamilyAndToken(tx, hash);
      if (located.kind === "unknown") return { kind: "refused", reason: "unknown" };
      const { family, token } = located;
      const now = await databaseNow(tx);
      const refuse = (reason: RefusalReason): EnvelopeOutcome => ({ kind: "refused", reason, familyId: family.familyId });
      if (family.state === "revoked") return refuse("revoked");
      if (family.absoluteExpiresAt.getTime() <= now.getTime()) return refuse("absolute_expired");
      // An already used token is an old copy: refused, but nothing is revoked (only rotate judges reuse).
      if (token.state !== "current") return refuse("reused");
      if (token.idleExpiresAt.getTime() <= now.getTime()) return refuse("idle_expired");
      await tx.update(adminRefreshFamilies).set({ envelope, updatedAt: now }).where(eq(adminRefreshFamilies.familyId, family.familyId));
      return { kind: "ok", familyId: family.familyId };
    });
  }

  /** R5. Sign-out. Idempotent: an unknown or already revoked family changes nothing, and a `reused` revocation is never overwritten. */
  async revoke(familyId: string): Promise<void> {
    await this.database.withTransaction(async (tx) => {
      const now = await databaseNow(tx);
      await tx
        .update(adminRefreshFamilies)
        .set({ state: "revoked", revokeReason: "signed_out", revokedAt: now, updatedAt: now })
        .where(and(eq(adminRefreshFamilies.familyId, familyId), eq(adminRefreshFamilies.state, "active")));
    });
  }

  /** Unlocked lookup of the token's family, then the family row FOR UPDATE, then the token row FOR UPDATE. */
  private async lockFamilyAndToken(tx: Tx, hash: Buffer) {
    const [found] = await tx.select({ familyId: adminRefreshTokens.familyId }).from(adminRefreshTokens).where(eq(adminRefreshTokens.tokenHash, hash));
    if (!found) return { kind: "unknown" as const };
    const [family] = await tx.select().from(adminRefreshFamilies).where(eq(adminRefreshFamilies.familyId, found.familyId)).for("update");
    if (!family) return { kind: "unknown" as const };
    const [token] = await tx.select().from(adminRefreshTokens).where(eq(adminRefreshTokens.tokenHash, hash)).for("update");
    if (!token || token.familyId !== family.familyId) return { kind: "unknown" as const };
    return { kind: "found" as const, family, token };
  }

  private async revokeForReuse(tx: Tx, familyId: string, principal: string, now: Date): Promise<void> {
    await tx
      .update(adminRefreshFamilies)
      .set({ state: "revoked", revokeReason: "reused", revokedAt: now, updatedAt: now })
      .where(and(eq(adminRefreshFamilies.familyId, familyId), eq(adminRefreshFamilies.state, "active")));
    await tx.insert(adminAudit).values({ actor: AUDIT_ACTOR, action: "refresh_reuse", target: principal, detail: { familyId }, createdAt: now });
  }

  /** R9: route, outcome, reason and family id only. Never the token, a hash, the envelope or the key. */
  logCall(route: string, outcome: string, reason?: RefusalReason, familyId?: string): void {
    this.logger.log(`route=${route} outcome=${outcome}${reason ? ` reason=${reason}` : ""}${familyId ? ` familyId=${familyId}` : ""}`);
  }
}
