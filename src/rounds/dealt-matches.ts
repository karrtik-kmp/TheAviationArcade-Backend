/**
 * Facts of a result for a server-dealt ATC Match / Call Sign Match Flight (docs/plans/matches-fact.md). The list is the player's links in
 * time order, named by pair id on both sides. Pure; Unity's ignored drags (a locked tile, an off-page tile) are never elements.
 */

export type MatchElement = { left: string; right: string; hint?: true };
export type MatchFacts = { finished: boolean; errorCount: number; attempts: number; usedHint: boolean };

export function deriveMatchFacts(
  matches: readonly MatchElement[],
  board: { pairs: readonly { id: string }[] },
  hintSpent: boolean,
): { ok: true; facts: MatchFacts } | { ok: false; reason: string } {
  const onBoard = new Set(board.pairs.map((p) => p.id));
  const matched = new Set<string>();
  let errorCount = 0;
  let usedHint = false;
  for (const [i, m] of matches.entries()) {
    const at = `matches[${i}]`;
    if (!onBoard.has(m.left) || !onBoard.has(m.right)) return { ok: false, reason: `${at} names a pair this board does not have.` };
    if (matched.size === onBoard.size) return { ok: false, reason: `${at} comes after the board was completed.` };
    if (matched.has(m.left) || matched.has(m.right)) return { ok: false, reason: `${at} names an already matched pair.` };
    if (m.hint) {
      if (m.left !== m.right) return { ok: false, reason: `${at} is a hint on two different pairs.` };
      if (usedHint) return { ok: false, reason: "matches hold more than one hint." };
      if (!hintSpent) return { ok: false, reason: `${at} is a hint but no hint was spent on this Round.` };
      usedHint = true;
      matched.add(m.left);
    } else if (m.left === m.right) {
      matched.add(m.left);
    } else {
      errorCount++;
    }
  }
  const finished = matched.size === onBoard.size;
  // ASSUMPTION (backend B6, Unity TripSession): attempts = errors + the finishing link.
  return { ok: true, facts: { finished, errorCount, attempts: errorCount + (finished ? 1 : 0), usedHint } };
}
