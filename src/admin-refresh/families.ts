import { and, eq, sql } from "drizzle-orm";
import { databaseNow } from "../database/clock.js";
import type { Tx } from "../database/database.module.js";
import { adminRefreshFamilies } from "../db/schema.js";
import type { AdminRefreshRevokeReason } from "../db/enums.js";

/**
 * Plain helpers shared by the refresh service and the role store (docs/plans/admin-session-refresh.md R2, R7). No dependency injection, so
 * `src/accounts` imports no module cycle. Lock order everywhere: role lock, then this principal lock, then family rows, then token rows
 * (rotate takes the family row, then the token row, and never the principal lock, so there is no cycle).
 */

/** Serialises one principal's family writes (register, revoke-on-account-change, delete). Held to the end of the transaction. */
export async function lockPrincipalFamilies(tx: Tx, principal: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`admin-refresh:${principal}`}::text, 0))`);
}

/**
 * End every active family of `principal` (an admin role revoked, or the account blocked). Call inside the role store's transaction,
 * AFTER it took the role lock. Takes the principal lock itself. Returns how many families it revoked.
 */
export async function revokeFamiliesOf(tx: Tx, principal: string, reason: Extract<AdminRefreshRevokeReason, "role_revoked" | "blocked">): Promise<number> {
  await lockPrincipalFamilies(tx, principal);
  const at = await databaseNow(tx);
  const rows = await tx
    .update(adminRefreshFamilies)
    .set({ state: "revoked", revokeReason: reason, revokedAt: at, updatedAt: at })
    .where(and(eq(adminRefreshFamilies.principal, principal), eq(adminRefreshFamilies.state, "active")))
    .returning({ id: adminRefreshFamilies.familyId });
  return rows.length;
}

/**
 * Delete every family of `principal`, revoked ones included (account deletion: the envelope is the account's encrypted Firebase refresh
 * token, so it goes with the account; tokens cascade). Call inside the role store's transaction, AFTER the role lock. Idempotent.
 */
export async function deleteFamiliesOf(tx: Tx, principal: string): Promise<number> {
  await lockPrincipalFamilies(tx, principal);
  const rows = await tx.delete(adminRefreshFamilies).where(eq(adminRefreshFamilies.principal, principal)).returning({ id: adminRefreshFamilies.familyId });
  return rows.length;
}
