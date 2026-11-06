import type { NotifyRule } from "../contracts.js";
import { expandAll } from "./recurrence.js";
import type { Block, Occurrence } from "./types.js";

const STRICTNESS: Record<NotifyRule, number> = { normal: 0, important_only: 1, do_not_disturb: 2 };

export const stricter = (a: NotifyRule, b: NotifyRule): NotifyRule => (STRICTNESS[a] >= STRICTNESS[b] ? a : b);

export interface ResolvedState {
  rule: NotifyRule;
  /** Absent when the default rule applies. */
  occurrence?: Occurrence;
}

/** Variable beats fixed outright, even when it is laxer: a cancelled class is a "normal" variable block. */
export function pickWinner(active: Occurrence[], defaultRule: NotifyRule): ResolvedState {
  const variable = active.filter((o) => o.calendar === "variable");
  const pool = variable.length > 0 ? variable : active;
  if (pool.length === 0) return { rule: defaultRule };
  const winner = [...pool].sort(
    (a, b) => STRICTNESS[b.rule] - STRICTNESS[a.rule] || b.startAt - a.startAt || a.id.localeCompare(b.id),
  )[0]!;
  return { rule: winner.rule, occurrence: winner };
}

export function stateAt(blocks: Block[], defaultRule: NotifyRule, atMs: number): ResolvedState {
  return pickWinner(expandAll(blocks, atMs, atMs + 1), defaultRule);
}

const HORIZON_MS = 14 * 86_400_000;

/** The next moment the rule actually changes; adjacent classes with the same rule count as one stretch. */
export function nextChange(
  blocks: Block[],
  defaultRule: NotifyRule,
  atMs: number,
): { at: number; state: ResolvedState } | undefined {
  const current = stateAt(blocks, defaultRule, atMs).rule;
  const horizon = expandAll(blocks, atMs, atMs + HORIZON_MS);
  const edges = [...new Set(horizon.flatMap((o) => [o.startAt, o.endAt]))]
    .filter((t) => t > atMs)
    .sort((a, b) => a - b);
  for (const edge of edges) {
    const state = pickWinner(horizon.filter((o) => o.startAt <= edge && o.endAt > edge), defaultRule);
    if (state.rule !== current) return { at: edge, state };
  }
  return undefined;
}
