import { instantToWall, isoWeekday, datePart, wallMinutes } from "./tz.js";
import type { Outcome, OutcomeRow } from "./types.js";

export const SLOT_MINUTES = 30;
/** A sample loses half its weight every four weeks. */
export const HALF_LIFE_WEEKS = 4;
export const MIN_SAMPLES = 3;
/** Decayed weight a slot needs on top of MIN_SAMPLES, so a slot with only old history drops out. */
export const MIN_EFFECTIVE_WEIGHT = 1.5;

const WEEK_MS = 7 * 86_400_000;

export const isReachable = (o: Outcome) => o === "answered" || o === "called_back";

export function slotOf(at: number): { weekday: number; slot: number } {
  const wall = instantToWall(at);
  return { weekday: isoWeekday(datePart(wall)), slot: Math.floor(wallMinutes(wall) / SLOT_MINUTES) };
}

export interface SlotRate {
  rate: number;
  samples: number;
  effectiveSamples: number;
}

/** `rows` must already be limited to one weekday and slot. */
export function slotRate(rows: OutcomeRow[], at: number): SlotRate | undefined {
  let weight = 0;
  let reached = 0;
  for (const row of rows) {
    const w = 0.5 ** (Math.max(0, at - row.at) / WEEK_MS / HALF_LIFE_WEEKS);
    weight += w;
    if (isReachable(row.outcome)) reached += w;
  }
  if (rows.length < MIN_SAMPLES || weight < MIN_EFFECTIVE_WEIGHT) return undefined;
  return { rate: reached / weight, samples: rows.length, effectiveSamples: weight };
}
