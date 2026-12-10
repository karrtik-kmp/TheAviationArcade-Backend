import type { ReleaseDealRule } from "../../db/enums.js";
import { DEAL_POLICY } from "../../rules/dealer.js";
import type { DealPolicy } from "../../rules/dealer.js";

/**
 * THE table of releasable modules (docs/plans/server-dealt-identifier.md G2). Military only. Membership here means "has a release
 * store"; it is NOT delivery (that is `DEAL_FROM_RELEASES`, read only by the Trip open path and the manifest). `dealRule` is the rule
 * id stored on a new release: the module's dealer policy.
 */
export const RELEASE_MODULES = {
  "aircraft-identifier-military": { dealRule: "capped-distinct-answer" },
} as const satisfies Record<string, { dealRule: ReleaseDealRule & DealPolicy }>; // the build fails if a rule leaves either set

export type ReleaseModule = keyof typeof RELEASE_MODULES;

for (const module of Object.keys(RELEASE_MODULES) as ReleaseModule[]) {
  if (DEAL_POLICY[module] !== RELEASE_MODULES[module].dealRule) throw new Error(`DEAL_POLICY["${module}"] is not "${RELEASE_MODULES[module].dealRule}": update the release rule.`);
}

export function isReleaseModule(module: string): module is ReleaseModule {
  return Object.hasOwn(RELEASE_MODULES, module);
}
