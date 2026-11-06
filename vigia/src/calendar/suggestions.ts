import type { Occurrence, OutcomeRow, Suggestion } from "./types.js";
import { SLOT_MINUTES, isReachable, slotOf } from "./stats.js";
import { datePart, instantToWall, mondayOf, minutesToClock } from "./tz.js";
import { m } from "../i18n/index.js";

export const WINDOW_WEEKS = 8;
const MIN_BUSY_WEEKS = 3;
/** Above this share of reachable weeks the slot is not a pattern. */
const MAX_ANSWERED_SHARE = 1 / 3;

const slotKey = (weekday: number, slot: number) => weekday * 100 + slot;

function slotsCovered(o: Occurrence): { weekday: number; slot: number; week: string }[] {
  const out = [];
  const step = SLOT_MINUTES * 60_000;
  for (let t = Math.floor(o.startAt / step) * step; t < o.endAt; t += step) {
    out.push({ ...slotOf(t), week: mondayOf(datePart(instantToWall(t))) });
  }
  return out;
}

/**
 * Finds weekly busy stretches the fixed calendar does not know about yet. Only proposes:
 * a block appears when the user accepts the suggestion.
 */
export function findPatterns(input: {
  outcomes: OutcomeRow[];
  quickOccurrences: Occurrence[];
  /** Fixed occurrences over the next two weeks, so biweekly blocks count as covering their slot. */
  fixedOccurrences: Occurrence[];
  dismissed: Set<string>;
}): Suggestion[] {
  const busy = new Map<number, Set<string>>();
  const reached = new Map<number, Set<string>>();
  const mark = (map: Map<number, Set<string>>, key: number, week: string) => {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key)!.add(week);
  };

  for (const row of input.outcomes) {
    const { weekday, slot } = slotOf(row.at);
    mark(isReachable(row.outcome) ? reached : busy, slotKey(weekday, slot), mondayOf(datePart(instantToWall(row.at))));
  }
  for (const o of input.quickOccurrences) {
    for (const s of slotsCovered(o)) mark(busy, slotKey(s.weekday, s.slot), s.week);
  }

  const covered = new Set(
    input.fixedOccurrences.flatMap((o) => slotsCovered(o).map((s) => slotKey(s.weekday, s.slot))),
  );

  const qualifying = [...busy.entries()]
    .filter(([key, weeks]) => {
      if (covered.has(key) || weeks.size < MIN_BUSY_WEEKS) return false;
      const answered = reached.get(key)?.size ?? 0;
      return answered / (weeks.size + answered) <= MAX_ANSWERED_SHARE;
    })
    .map(([key]) => key)
    .sort((a, b) => a - b);

  const runs: number[][] = [];
  for (const key of qualifying) {
    const run = runs.at(-1);
    if (run && run.at(-1) === key - 1) run.push(key);
    else runs.push([key]);
  }

  return runs
    .map((run) => {
      const first = run[0]!;
      const weekday = Math.floor(first / 100);
      const startSlot = first % 100;
      const endSlot = (run.at(-1)! % 100) + 1;
      const start = minutesToClock(startSlot * SLOT_MINUTES);
      const end = minutesToClock(endSlot * SLOT_MINUTES);
      const busyWeeks = Math.min(...run.map((k) => busy.get(k)!.size));
      const observedWeeks = Math.max(...run.map((k) => busy.get(k)!.size + (reached.get(k)?.size ?? 0)));
      return {
        id: `${weekday}-${startSlot}-${endSlot}`,
        weekday,
        start,
        end,
        busyWeeks,
        observedWeeks,
        rule: "important_only" as const,
        label: m().calendar.suggestionLabel(m().calendar.weekdays[weekday - 1]!, start, end),
        evidence: m().calendar.suggestionEvidence(busyWeeks, Math.max(observedWeeks, busyWeeks), WINDOW_WEEKS),
      };
    })
    .filter((s) => !input.dismissed.has(s.id));
}

