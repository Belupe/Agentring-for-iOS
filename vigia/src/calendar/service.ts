import type { NotifyRule } from "../contracts.js";
import { CalendarAvailability } from "./availability.js";
import { invalid, notFound } from "./errors.js";
import { m } from "../i18n/index.js";
import { expandAll, expandBlock, isSeriesDate, nextWeekday } from "./recurrence.js";
import type { CalendarStore } from "./store.js";
import { WINDOW_WEEKS, findPatterns } from "./suggestions.js";
import {
  CALENDAR_TZ,
  addDays,
  datePart,
  daysBetween,
  instantToWall,
  isDate,
  isWall,
  timePart,
  wallToInstant,
  type LocalDate,
  type Wall,
} from "./tz.js";
import type {
  Block,
  BlockSource,
  CalendarKind,
  CalendarSettings,
  Occurrence,
  Recurrence,
  Suggestion,
} from "./types.js";

const DAY_MS = 86_400_000;
const MAX_RANGE_DAYS = 100;
const TOMORROW_CLOCK = "08:00";
export const quickTitle = () => m().calendar.quickTitle;

export interface BlockInput {
  calendar: CalendarKind;
  title: string;
  start: Wall;
  end: Wall;
  rule: NotifyRule;
  recurrence?: Recurrence | null;
  timezone?: string;
}

export interface OccurrencePatch {
  start?: Wall;
  end?: Wall;
  title?: string;
  rule?: NotifyRule;
}

export interface QuickInput {
  minutes?: number;
  until?: string;
  preset?: "tomorrow";
  title?: string;
  rule?: NotifyRule;
  source?: "quick" | "voice";
}

function checkTimes(start: Wall, end: Wall): void {
  if (!isWall(start) || !isWall(end)) throw invalid(m().calendar.errors.badDateTime);
  if (end <= start) throw invalid(m().calendar.errors.endBeforeStart);
}

function normalizeRecurrence(calendar: CalendarKind, rec: Recurrence | null | undefined, start: Wall): Recurrence | null {
  if (calendar === "variable") return null;
  if (!rec) throw invalid(m().calendar.errors.fixedNeedsRecurrence);
  const weekdays = [...new Set(rec.weekdays)].sort((a, b) => a - b);
  if (weekdays.length === 0) throw invalid(m().calendar.errors.pickWeekday);
  if (rec.until !== undefined && (!isDate(rec.until) || rec.until < datePart(start))) {
    throw invalid(m().calendar.errors.untilBeforeStart);
  }
  return { interval: rec.interval, weekdays, ...(rec.until ? { until: rec.until } : {}) };
}

export class Calendar {
  readonly availability: CalendarAvailability;

  constructor(
    readonly store: CalendarStore,
    private readonly clock: () => Date = () => new Date(),
  ) {
    this.availability = new CalendarAvailability(store);
  }

  now(): Date {
    return this.clock();
  }

  private require(id: string): Block {
    const block = this.store.getBlock(id);
    if (!block) throw notFound(m().calendar.errors.blockNotFound);
    return block;
  }

  listBlocks(): Block[] {
    return this.store.listBlocks();
  }

  getBlock(id: string): Block {
    return this.require(id);
  }

  createBlock(input: BlockInput, source: BlockSource = "user"): Block {
    if (input.timezone && input.timezone !== CALENDAR_TZ) throw invalid(m().calendar.errors.onlyTimezone(CALENDAR_TZ));
    checkTimes(input.start, input.end);
    return this.store.createBlock(
      {
        calendar: input.calendar,
        title: input.title,
        start: input.start,
        end: input.end,
        rule: input.rule,
        recurrence: normalizeRecurrence(input.calendar, input.recurrence, input.start),
        source,
      },
      this.now().getTime(),
    );
  }

  updateBlock(id: string, patch: Partial<BlockInput>): Block {
    const block = this.require(id);
    const merged = {
      calendar: patch.calendar ?? block.calendar,
      title: patch.title ?? block.title,
      start: patch.start ?? block.start,
      end: patch.end ?? block.end,
      rule: patch.rule ?? block.rule,
    };
    checkTimes(merged.start, merged.end);
    const recurrence = normalizeRecurrence(
      merged.calendar,
      patch.recurrence === undefined ? block.recurrence : patch.recurrence,
      merged.start,
    );

    // Moving a series carries its exceptions along, or a skipped date would come back as a new one.
    const shift = daysBetween(datePart(block.start), datePart(merged.start));
    const exceptions = recurrence ? block.exceptions : [];
    this.store.clearExceptions(id);
    for (const e of exceptions) {
      this.store.setException(id, shift === 0 ? e : { ...e, date: addDays(e.date, shift) });
    }

    this.store.updateBlock(id, { ...merged, recurrence }, this.now().getTime());
    return this.require(id);
  }

  deleteBlock(id: string): void {
    if (!this.store.deleteBlock(id)) throw notFound(m().calendar.errors.blockNotFound);
  }

  private requireSeriesDate(block: Block, date: LocalDate): void {
    if (!block.recurrence) throw invalid(m().calendar.errors.notRecurring);
    if (!isDate(date) || !isSeriesDate(block, date)) throw notFound(m().calendar.errors.notInSeries);
  }

  overrideOccurrence(id: string, date: LocalDate, patch: OccurrencePatch): Block {
    const block = this.require(id);
    this.requireSeriesDate(block, date);
    const previous = block.exceptions.find((e) => e.date === date);
    const span = daysBetween(datePart(block.start), datePart(block.end));
    const start = patch.start ?? previous?.start ?? `${date}T${timePart(block.start)}`;
    const end = patch.end ?? previous?.end ?? `${addDays(date, span)}T${timePart(block.end)}`;
    checkTimes(start, end);
    const title = patch.title ?? previous?.title;
    const rule = patch.rule ?? previous?.rule;
    this.store.setException(id, {
      date,
      kind: "override",
      start,
      end,
      ...(title ? { title } : {}),
      ...(rule ? { rule } : {}),
    });
    return this.require(id);
  }

  skipOccurrence(id: string, date: LocalDate): Block {
    const block = this.require(id);
    this.requireSeriesDate(block, date);
    this.store.setException(id, { date, kind: "skip" });
    return this.require(id);
  }

  restoreOccurrence(id: string, date: LocalDate): Block {
    if (!this.store.removeException(id, date)) throw notFound(m().calendar.errors.noException);
    return this.require(id);
  }

  occurrences(from: string, to: string): Occurrence[] {
    if (!isDate(from) || !isDate(to) || to < from) throw invalid(m().calendar.errors.badRange);
    if (daysBetween(from, to) > MAX_RANGE_DAYS) throw invalid(m().calendar.errors.rangeTooLong(MAX_RANGE_DAYS));
    return expandAll(
      this.store.listBlocks(),
      wallToInstant(`${from}T00:00`),
      wallToInstant(`${addDays(to, 1)}T00:00`),
    );
  }

  getSettings(): CalendarSettings {
    return this.store.getSettings();
  }

  updateSettings(patch: Partial<CalendarSettings>): CalendarSettings {
    return this.store.updateSettings(patch);
  }

  quickStatus(): Block | undefined {
    const now = this.now().getTime();
    return this.store
      .listBlocks()
      .find(
        (b) =>
          (b.source === "quick" || b.source === "voice") &&
          wallToInstant(b.start) <= now &&
          wallToInstant(b.end) > now,
      );
  }

  private quickEnd(input: QuickInput, now: Date): number {
    if (input.preset === "tomorrow") {
      return wallToInstant(`${addDays(datePart(instantToWall(now)), 1)}T${TOMORROW_CLOCK}`);
    }
    if (input.until) {
      const until = Date.parse(input.until);
      if (Number.isNaN(until)) throw invalid(m().calendar.errors.badUntil);
      return until;
    }
    if (input.minutes) return now.getTime() + input.minutes * 60_000;
    throw invalid(m().calendar.errors.quickNeedsEnd);
  }

  /** Stored as a variable block; also counts as a "busy" outcome for the statistics. */
  setQuickStatus(input: QuickInput): Block {
    const now = this.now();
    const until = this.quickEnd(input, now);
    if (until <= now.getTime()) throw invalid(m().calendar.errors.untilPassed);
    this.endQuickStatus();
    const block = this.createBlock(
      {
        calendar: "variable",
        title: input.title ?? quickTitle(),
        start: instantToWall(now),
        end: instantToWall(Math.ceil(until / 60_000) * 60_000),
        rule: input.rule ?? "do_not_disturb",
      },
      input.source ?? "quick",
    );
    this.availability.record("busy", now);
    return block;
  }

  endQuickStatus(): boolean {
    const active = this.quickStatus();
    if (!active) return false;
    const now = instantToWall(this.now());
    if (now <= active.start) this.store.deleteBlock(active.id);
    else this.store.updateBlock(active.id, { ...active, end: now }, this.now().getTime());
    return true;
  }

  suggestions(): Suggestion[] {
    const now = this.now().getTime();
    const windowStart = now - WINDOW_WEEKS * 7 * DAY_MS;
    const blocks = this.store.listBlocks();
    return findPatterns({
      outcomes: this.store.outcomesBetween(windowStart, now),
      quickOccurrences: expandAll(
        blocks.filter((b) => b.source === "quick" || b.source === "voice"),
        windowStart,
        now,
      ),
      fixedOccurrences: blocks
        .filter((b) => b.calendar === "fixed")
        .flatMap((b) => expandBlock(b, now, now + 14 * DAY_MS)),
      dismissed: this.store.dismissedSuggestions(),
    });
  }

  acceptSuggestion(id: string, overrides: { title?: string; rule?: NotifyRule }): Block {
    const suggestion = this.suggestions().find((s) => s.id === id);
    if (!suggestion) throw notFound(m().calendar.errors.suggestionGone);
    const date = nextWeekday(datePart(instantToWall(this.now())), suggestion.weekday);
    const end = suggestion.end === "24:00" ? `${addDays(date, 1)}T00:00` : `${date}T${suggestion.end}`;
    const block = this.createBlock(
      {
        calendar: "fixed",
        title: overrides.title ?? m().calendar.suggestedTitle,
        start: `${date}T${suggestion.start}`,
        end,
        rule: overrides.rule ?? suggestion.rule,
        recurrence: { interval: 1, weekdays: [suggestion.weekday] },
      },
      "suggestion",
    );
    this.store.dismissSuggestion(id, this.now().getTime());
    return block;
  }

  dismissSuggestion(id: string): void {
    this.store.dismissSuggestion(id, this.now().getTime());
  }
}
