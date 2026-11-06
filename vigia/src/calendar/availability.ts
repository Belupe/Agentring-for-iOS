import type { Availability, AvailabilityDecision, Channel, NotifyRule, Tier } from "../contracts.js";
import { m } from "../i18n/index.js";
import { nextChange, stateAt, type ResolvedState } from "./resolve.js";
import { slotOf, slotRate } from "./stats.js";
import type { CalendarStore } from "./store.js";
import { datePart, daysBetween, instantToWall, isoWeekday, timePart } from "./tz.js";
import type { DecisionReason, DecisionRow, Outcome } from "./types.js";

export const ruleLabel = (rule: NotifyRule) => m().calendar.rules[rule];

const HISTORY_MS = 26 * 7 * 86_400_000;
const NO_CALL: Channel[] = ["message", "email"];

const percent = (rate: number) => `${Math.round(rate * 100)} %`;

function context(state: ResolvedState): string {
  const t = m().calendar;
  return state.occurrence ? t.inBlock(state.occurrence.title, ruleLabel(state.rule)) : t.defaultRule(ruleLabel(state.rule));
}

function explain(
  reason: DecisionReason,
  state: ResolvedState,
  rate: number | undefined,
  threshold: number,
): string {
  const where = context(state);
  const t = m().calendar;
  switch (reason) {
    case "p1_call":
      return rate !== undefined && rate <= threshold ? t.p1CallDespiteRate(where, percent(rate)) : t.p1Call(where);
    case "p1_dnd":
      return t.p1Dnd(where);
    case "p2_call":
      return rate === undefined ? t.p2CallNoHistory(where) : t.p2Call(where, percent(rate));
    case "p2_low_rate":
      return t.p2LowRate(where, percent(rate ?? 0), percent(threshold));
    case "p2_rule":
      return t.p2Rule(where);
    case "p3_digest":
      return t.p3Digest;
  }
}

function route(
  tier: Tier,
  rule: NotifyRule,
  rate: number | undefined,
  threshold: number,
): { reason: DecisionReason; channels: Channel[] } {
  if (tier === "P3") return { reason: "p3_digest", channels: ["daily_digest"] };
  if (tier === "P1") {
    // Statistics are not consulted here on purpose: only the calendar can hold back a P1.
    return rule === "do_not_disturb"
      ? { reason: "p1_dnd", channels: ["email", "message"] }
      : { reason: "p1_call", channels: ["call"] };
  }
  if (rule !== "normal") return { reason: "p2_rule", channels: NO_CALL };
  if (rate === undefined || rate > threshold) return { reason: "p2_call", channels: ["call"] };
  return { reason: "p2_low_rate", channels: NO_CALL };
}

/** "until 11:00", "until tomorrow at 08:00", "until Monday at 09:00". */
export function untilPhrase(fromMs: number, untilMs: number): string {
  const t = m().calendar;
  const from = instantToWall(fromMs);
  const until = instantToWall(untilMs);
  const clock = timePart(until);
  const days = daysBetween(datePart(from), datePart(until));
  if (days === 0) return t.untilToday(clock);
  if (days === 1) return t.untilTomorrow(clock);
  if (days < 7) return t.untilWeekday(t.weekdays[isoWeekday(datePart(until)) - 1]!, clock);
  const [, month, day] = datePart(until).split("-");
  return t.untilDate(day!, month!, clock);
}

export interface NowStatus {
  at: string;
  rule: NotifyRule;
  ruleLabel: string;
  block: { id: string; title: string; calendar: string; source: string } | null;
  until: string | null;
  next: { rule: NotifyRule; title: string | null } | null;
  answerRate: number | null;
  channels: Record<Tier, Channel[]>;
  label: string;
}

export class CalendarAvailability implements Availability {
  constructor(private readonly store: CalendarStore) {}

  answerRate(at: number): number | undefined {
    const { weekday, slot } = slotOf(at);
    return slotRate(this.store.outcomesInSlot(weekday, slot, at - HISTORY_MS, at), at)?.rate;
  }

  /** Same as decide() without writing to the log: for status screens, which are not decisions. */
  evaluate(tier: Tier, at: Date): Omit<DecisionRow, "id"> {
    const atMs = at.getTime();
    const { defaultRule, p2CallThreshold } = this.store.getSettings();
    const state = stateAt(this.store.listBlocks(), defaultRule, atMs);
    const rate = this.answerRate(atMs);
    const { reason, channels } = route(tier, state.rule, rate, p2CallThreshold);
    return {
      at: atMs,
      tier,
      rule: state.rule,
      ...(state.occurrence ? { blockId: state.occurrence.blockId, blockTitle: state.occurrence.title } : {}),
      ...(rate !== undefined ? { answerRate: rate } : {}),
      channels,
      reason,
      explanation: explain(reason, state, rate, p2CallThreshold),
    };
  }

  decide(tier: Tier, at: Date): AvailabilityDecision {
    const row = this.evaluate(tier, at);
    this.store.addDecision(row);
    return {
      rule: row.rule,
      ...(row.blockTitle ? { blockTitle: row.blockTitle } : {}),
      ...(row.answerRate !== undefined ? { answerRate: row.answerRate } : {}),
      channels: row.channels,
    };
  }

  record(outcome: Outcome, at: Date): void {
    this.store.addOutcome(at.getTime(), outcome);
  }

  now(at: Date): NowStatus {
    const atMs = at.getTime();
    const { defaultRule } = this.store.getSettings();
    const blocks = this.store.listBlocks();
    const state = stateAt(blocks, defaultRule, atMs);
    const change = nextChange(blocks, defaultRule, atMs);
    const occurrence = state.occurrence;
    const what = occurrence ? `${occurrence.title}, ${ruleLabel(state.rule)}` : m().calendar.noBlocks(ruleLabel(state.rule));
    const rate = this.answerRate(atMs);
    return {
      at: at.toISOString(),
      rule: state.rule,
      ruleLabel: ruleLabel(state.rule),
      block: occurrence
        ? { id: occurrence.blockId, title: occurrence.title, calendar: occurrence.calendar, source: occurrence.source }
        : null,
      until: change ? new Date(change.at).toISOString() : null,
      next: change ? { rule: change.state.rule, title: change.state.occurrence?.title ?? null } : null,
      answerRate: rate ?? null,
      channels: {
        P1: this.evaluate("P1", at).channels,
        P2: this.evaluate("P2", at).channels,
        P3: this.evaluate("P3", at).channels,
      },
      label: m().calendar.nowLabel(what, change ? untilPhrase(atMs, change.at) : undefined),
    };
  }
}

