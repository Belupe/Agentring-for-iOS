import type { Block, Occurrence } from "./types.js";
import {
  CALENDAR_TZ,
  addDays,
  datePart,
  daysBetween,
  fromWallMs,
  instantToWall,
  isoWeekday,
  mondayOf,
  timePart,
  wallMs,
  wallToInstant,
  type LocalDate,
  type Wall,
} from "./tz.js";

/** True when a recurring block would generate an occurrence on this date, ignoring exceptions. */
export function isSeriesDate(block: Block, date: LocalDate): boolean {
  const rec = block.recurrence;
  if (!rec) return date === datePart(block.start);
  const anchor = datePart(block.start);
  if (date < anchor) return false;
  if (rec.until && date > rec.until) return false;
  if (!rec.weekdays.includes(isoWeekday(date))) return false;
  const weeks = daysBetween(mondayOf(anchor), mondayOf(date)) / 7;
  return weeks % rec.interval === 0;
}

/** The occurrence on `date` as the series defines it: same wall times, same day span. */
function occurrenceEnd(block: Block, date: LocalDate): Wall {
  const span = daysBetween(datePart(block.start), datePart(block.end));
  return `${addDays(date, span)}T${timePart(block.end)}`;
}

function build(block: Block, date: LocalDate, start: Wall, end: Wall, overridden: boolean): Occurrence {
  return {
    id: block.recurrence ? `${block.id}:${date}` : block.id,
    blockId: block.id,
    date,
    calendar: block.calendar,
    title: block.title,
    start,
    end,
    startAt: wallToInstant(start, block.timezone),
    endAt: wallToInstant(end, block.timezone),
    rule: block.rule,
    recurring: block.recurrence !== null,
    overridden,
    source: block.source,
  };
}

/** Occurrences of a block that intersect [fromMs, toMs). */
export function expandBlock(block: Block, fromMs: number, toMs: number): Occurrence[] {
  const out: Occurrence[] = [];
  const hit = (o: Occurrence) => o.startAt < toMs && o.endAt > fromMs;

  if (!block.recurrence) {
    const o = build(block, datePart(block.start), block.start, block.end, false);
    return hit(o) ? [o] : [];
  }

  const exceptions = new Map(block.exceptions.map((e) => [e.date, e]));
  const span = daysBetween(datePart(block.start), datePart(block.end));
  const tz = block.timezone || CALENDAR_TZ;
  const first = addDays(datePart(instantToWall(fromMs, tz)), -span - 1);
  const last = addDays(datePart(instantToWall(toMs, tz)), 1);

  for (let date = first; date <= last; date = addDays(date, 1)) {
    if (exceptions.has(date) || !isSeriesDate(block, date)) continue;
    const o = build(block, date, `${date}T${timePart(block.start)}`, occurrenceEnd(block, date), false);
    if (hit(o)) out.push(o);
  }

  // Overrides are checked apart: a moved occurrence can land far from its original date.
  for (const e of block.exceptions) {
    if (e.kind !== "override" || !isSeriesDate(block, e.date)) continue;
    const start = e.start ?? `${e.date}T${timePart(block.start)}`;
    const end = e.end ?? occurrenceEnd(block, e.date);
    const o = build(block, e.date, start, end, true);
    o.title = e.title ?? o.title;
    o.rule = e.rule ?? o.rule;
    if (hit(o)) out.push(o);
  }

  return out.sort((a, b) => a.startAt - b.startAt);
}

export function expandAll(blocks: Block[], fromMs: number, toMs: number): Occurrence[] {
  return blocks.flatMap((b) => expandBlock(b, fromMs, toMs)).sort((a, b) => a.startAt - b.startAt);
}

/** First date on or after `from` that falls on the weekday. */
export function nextWeekday(from: LocalDate, weekday: number): LocalDate {
  return addDays(from, (weekday - isoWeekday(from) + 7) % 7);
}

export function shiftWall(wall: Wall, minutes: number): Wall {
  return fromWallMs(wallMs(wall) + minutes * 60_000);
}
