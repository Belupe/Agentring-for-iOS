import type { NotifyRule, Tier, Channel } from "../contracts.js";
import type { LocalDate, Wall } from "./tz.js";

export type CalendarKind = "fixed" | "variable";

/** How a block got here: typed in the web, quick status from the app or by voice, or an accepted suggestion. */
export type BlockSource = "user" | "quick" | "voice" | "suggestion";

export interface Recurrence {
  /** Weeks between active weeks, counted from the week of `Block.start`. */
  interval: number;
  /** ISO weekdays, Monday 1 to Sunday 7. */
  weekdays: number[];
  /** Last date that may hold an occurrence, inclusive. */
  until?: LocalDate;
}

/** Keyed by the occurrence's original date, so a moved occurrence still knows which one it replaced. */
export interface BlockException {
  date: LocalDate;
  kind: "skip" | "override";
  start?: Wall;
  end?: Wall;
  title?: string;
  rule?: NotifyRule;
}

export interface Block {
  id: string;
  calendar: CalendarKind;
  title: string;
  start: Wall;
  end: Wall;
  timezone: string;
  rule: NotifyRule;
  recurrence: Recurrence | null;
  exceptions: BlockException[];
  source: BlockSource;
  createdAt: number;
  updatedAt: number;
}

export interface Occurrence {
  /** Stable across edits: block id, plus the original date for a series. */
  id: string;
  blockId: string;
  /** Original date in the series; for a one-off, the start date. */
  date: LocalDate;
  calendar: CalendarKind;
  title: string;
  start: Wall;
  end: Wall;
  startAt: number;
  endAt: number;
  rule: NotifyRule;
  recurring: boolean;
  overridden: boolean;
  source: BlockSource;
}

export interface CalendarSettings {
  defaultRule: NotifyRule;
  repairBudgetUsd: number;
  monthlyBudgetUsd: number;
  /** P2 calls only when the slot's answer rate is above this, 0 to 1. */
  p2CallThreshold: number;
}

export const DEFAULT_SETTINGS: CalendarSettings = {
  defaultRule: "normal",
  repairBudgetUsd: 2,
  monthlyBudgetUsd: 15,
  p2CallThreshold: 0.4,
};

export type Outcome = "answered" | "missed" | "declined" | "busy" | "called_back";

export interface OutcomeRow {
  at: number;
  outcome: Outcome;
}

export type DecisionReason = "p1_call" | "p1_dnd" | "p2_call" | "p2_low_rate" | "p2_rule" | "p3_digest";

export interface DecisionRow {
  id: number;
  at: number;
  tier: Tier;
  rule: NotifyRule;
  blockId?: string;
  blockTitle?: string;
  answerRate?: number;
  channels: Channel[];
  reason: DecisionReason;
  explanation: string;
}

export interface Suggestion {
  id: string;
  weekday: number;
  /** "HH:mm"; `end` may be "24:00". */
  start: string;
  end: string;
  busyWeeks: number;
  observedWeeks: number;
  rule: NotifyRule;
  label: string;
  evidence: string;
}
