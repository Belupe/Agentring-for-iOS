import { beforeEach, describe, expect, it } from "vitest";
import type { Channel, NotifyRule, Tier } from "../src/contracts.js";
import { untilPhrase } from "../src/calendar/availability.js";
import { setLanguage } from "../src/i18n/index.js";
import { Calendar } from "../src/calendar/service.js";
import { slotRate } from "../src/calendar/stats.js";
import { CalendarStore } from "../src/calendar/store.js";
import { findPatterns } from "../src/calendar/suggestions.js";
import type { Outcome, OutcomeRow } from "../src/calendar/types.js";
import { addDays, instantToWall, wallToInstant } from "../src/calendar/tz.js";

// A Monday at 10:15; slot 20 on weekday 1.
const NOW = wallToInstant("2026-11-02T10:15");

/** Same wall time n weeks earlier. Weeks are not 7 × 24 h here: the DST change was on 2026-10-25. */
const weeksBefore = (date: string, clock: string, n: number) => wallToInstant(`${addDays(date, -7 * n)}T${clock}`);
const nowMinusWeeks = (n: number) => weeksBefore("2026-11-02", "10:15", n);

let current: Date;
let calendar: Calendar;

function currentRule(rule: NotifyRule) {
  calendar.createBlock({ calendar: "variable", title: "Bloque", start: "2026-11-02T09:00", end: "2026-11-02T12:00", rule });
}

/** One sample per week, most recent `weeksAgo` weeks back, in the slot of NOW. */
function history(outcomes: Outcome[]) {
  outcomes.forEach((o, i) => calendar.availability.record(o, new Date(nowMinusWeeks(i + 1))));
}

beforeEach(() => {
  current = new Date(NOW);
  calendar = new Calendar(new CalendarStore(":memory:"), () => current);
});

describe("decide() table", () => {
  const cases: [NotifyRule, Tier, Channel[]][] = [
    ["normal", "P1", ["call"]],
    ["important_only", "P1", ["call"]],
    ["do_not_disturb", "P1", ["email", "message"]],
    ["important_only", "P2", ["message", "email"]],
    ["do_not_disturb", "P2", ["message", "email"]],
    ["normal", "P3", ["daily_digest"]],
    ["important_only", "P3", ["daily_digest"]],
    ["do_not_disturb", "P3", ["daily_digest"]],
  ];

  it.each(cases)("%s + %s", (rule, tier, channels) => {
    currentRule(rule);
    const d = calendar.availability.decide(tier, current);
    expect(d.channels).toEqual(channels);
    expect(d.rule).toBe(rule);
    expect(d.blockTitle).toBe("Bloque");
  });

  it("calls for P2 with normal when the rate is unknown", () => {
    currentRule("normal");
    const d = calendar.availability.decide("P2", current);
    expect(d.answerRate).toBeUndefined();
    expect(d.channels).toEqual(["call"]);
  });

  it("calls for P2 with normal when the rate is above the threshold", () => {
    currentRule("normal");
    history(["answered", "answered", "answered", "answered", "missed"]);
    const d = calendar.availability.decide("P2", current);
    expect(d.answerRate).toBeGreaterThan(0.4);
    expect(d.channels).toEqual(["call"]);
  });

  it("writes for P2 with normal when the rate is at or below the threshold", () => {
    currentRule("normal");
    history(["missed", "declined", "busy", "missed", "answered"]);
    const d = calendar.availability.decide("P2", current);
    expect(d.answerRate).toBeLessThan(0.4);
    expect(d.channels).toEqual(["message", "email"]);
  });

  it("applies the default rule outside any block and leaves blockTitle out", () => {
    calendar.updateSettings({ defaultRule: "do_not_disturb" });
    const d = calendar.availability.decide("P1", current);
    expect(d.channels).toEqual(["email", "message"]);
    expect(d.blockTitle).toBeUndefined();
  });

  it("never lets statistics suppress a P1", () => {
    history(["missed", "missed", "missed", "missed", "missed", "declined", "busy", "missed"]);
    for (const rule of ["normal", "important_only"] as const) {
      const fresh = new Calendar(calendar.store, () => current);
      fresh.updateSettings({ defaultRule: rule });
      const d = fresh.availability.decide("P1", current);
      expect(d.answerRate).toBe(0);
      expect(d.channels).toEqual(["call"]);
    }
  });
});

describe("decision log", () => {
  it("explains a P2 held back by statistics", () => {
    history(["missed", "missed", "missed", "missed", "missed"]);
    calendar.availability.decide("P2", current);
    const [row] = calendar.store.listDecisions(5);
    expect(row).toMatchObject({ reason: "p2_low_rate", tier: "P2" });
    expect(row!.explanation).toContain("you answer 0 %");
    expect(row!.explanation).toContain("below 40 %");
  });

  it("names the block that stopped a P1 call", () => {
    calendar.createBlock({
      calendar: "fixed",
      title: "Class",
      start: "2026-11-02T09:00",
      end: "2026-11-02T11:00",
      rule: "do_not_disturb",
      recurrence: { interval: 1, weekdays: [1] },
    });
    calendar.availability.decide("P1", current);
    expect(calendar.store.listDecisions(1)[0]!.explanation).toBe(
      "No call: \"Class\" (do not disturb) allows no calls, not even for a P1. Email and message.",
    );
  });

  it("keeps status queries out of the log", () => {
    calendar.availability.now(current);
    expect(calendar.store.listDecisions(5)).toEqual([]);
  });
});

describe("statistics", () => {
  const row = (weeksAgo: number, outcome: Outcome): OutcomeRow => ({ at: nowMinusWeeks(weeksAgo), outcome });

  it("has no rate below the minimum samples", () => {
    expect(slotRate([row(1, "answered"), row(2, "answered")], NOW)).toBeUndefined();
  });

  it("counts old samples for less, so an old habit fades", () => {
    const rows = [
      row(1, "answered"),
      row(2, "answered"),
      row(3, "answered"),
      row(16, "missed"),
      row(17, "missed"),
      row(18, "missed"),
      row(19, "missed"),
    ];
    const rate = slotRate(rows, NOW)!;
    expect(rate.samples).toBe(7);
    expect(rate.rate).toBeGreaterThan(0.85);
  });

  it("drops a slot whose samples are all stale", () => {
    const rows = [row(30, "answered"), row(31, "answered"), row(32, "answered"), row(33, "answered")];
    expect(slotRate(rows, NOW)).toBeUndefined();
  });

  it("counts called_back as reachable and declined as not", () => {
    const rate = slotRate([row(0, "called_back"), row(0, "declined"), row(0, "answered"), row(0, "busy")], NOW)!;
    expect(rate.rate).toBeCloseTo(0.5);
  });

  it("keeps slots apart by weekday and half hour", () => {
    history(["answered", "answered", "answered", "answered"]);
    expect(calendar.availability.answerRate(NOW)).toBe(1);
    expect(calendar.availability.answerRate(NOW + 30 * 60_000)).toBeUndefined();
    expect(calendar.availability.answerRate(NOW + 86_400_000)).toBeUndefined();
  });
});

describe("repeated busy patterns", () => {
  const thursday = (weeksAgo: number, clock: string) => weeksBefore("2026-10-29", clock, weeksAgo - 1);
  const busyAt = (weeksAgo: number, clock: string, outcome: Outcome = "busy"): OutcomeRow => ({
    at: thursday(weeksAgo, clock),
    outcome,
  });
  const base = { quickOccurrences: [], fixedOccurrences: [], dismissed: new Set<string>() };

  const outcomes = [1, 2, 3, 4].flatMap((w) => [
    busyAt(w, "15:10", "missed"),
    busyAt(w, "15:40", "busy"),
    busyAt(w, "16:10", "declined"),
  ]);

  it("merges adjacent slots into one suggestion with its evidence", () => {
    const [s, ...rest] = findPatterns({ ...base, outcomes });
    expect(rest).toEqual([]);
    expect(s).toMatchObject({ weekday: 4, start: "15:00", end: "16:30", busyWeeks: 4, rule: "important_only" });
    expect(s!.label).toBe("Thursdays from 15:00 to 16:30");
  });

  it("ignores a slot seen in fewer than three weeks", () => {
    expect(findPatterns({ ...base, outcomes: [busyAt(1, "15:10"), busyAt(2, "15:10")] })).toEqual([]);
  });

  it("ignores a slot you usually answer", () => {
    const mixed = [1, 2, 3].map((w) => busyAt(w, "15:10")).concat([4, 5, 6].map((w) => busyAt(w, "15:10", "answered")));
    expect(findPatterns({ ...base, outcomes: mixed })).toEqual([]);
  });

  it("does not suggest what is dismissed", () => {
    const [s] = findPatterns({ ...base, outcomes });
    expect(findPatterns({ ...base, outcomes, dismissed: new Set([s!.id]) })).toEqual([]);
  });

  it("only adds the block when accepted, and not twice", () => {
    current = new Date(wallToInstant("2026-11-02T09:00"));
    for (const o of outcomes) calendar.store.addOutcome(o.at, o.outcome);
    expect(calendar.listBlocks()).toEqual([]);
    const [s] = calendar.suggestions();
    expect(calendar.listBlocks()).toEqual([]);

    const block = calendar.acceptSuggestion(s!.id, {});
    expect(block).toMatchObject({
      calendar: "fixed",
      start: "2026-11-05T15:00",
      end: "2026-11-05T16:30",
      rule: "important_only",
      recurrence: { interval: 1, weekdays: [4] },
      source: "suggestion",
    });
    expect(calendar.suggestions()).toEqual([]);
  });

  it("stops suggesting a stretch once the fixed calendar covers it", () => {
    current = new Date(wallToInstant("2026-11-02T09:00"));
    for (const o of outcomes) calendar.store.addOutcome(o.at, o.outcome);
    calendar.createBlock({
      calendar: "fixed",
      title: "Therapy",
      start: "2026-11-05T15:00",
      end: "2026-11-05T16:30",
      rule: "do_not_disturb",
      recurrence: { interval: 2, weekdays: [4] },
    });
    expect(calendar.suggestions()).toEqual([]);
  });

  it("learns from quick status blocks across their whole length", () => {
    current = new Date(wallToInstant("2026-11-02T09:00"));
    for (const w of [1, 2, 3]) {
      const start = thursday(w, "15:00");
      const end = thursday(w, "16:00");
      calendar.store.createBlock(
        {
          calendar: "variable",
          title: "Busy, I'll call back",
          start: instantToWall(start),
          end: instantToWall(end),
          rule: "do_not_disturb",
          recurrence: null,
          source: "quick",
        },
        start,
      );
    }
    expect(calendar.suggestions()).toMatchObject([{ start: "15:00", end: "16:00" }]);
  });
});

describe("quick status", () => {
  it("is a variable block that blocks calls and counts as busy", () => {
    const block = calendar.setQuickStatus({ minutes: 30 });
    expect(block).toMatchObject({ calendar: "variable", title: "Busy, I'll call back", source: "quick", rule: "do_not_disturb" });
    expect(calendar.availability.decide("P1", current).channels).toEqual(["email", "message"]);
    expect(calendar.store.outcomesBetween(NOW, NOW)).toEqual([{ at: NOW, outcome: "busy" }]);
    expect(calendar.quickStatus()?.id).toBe(block.id);
  });

  it("expires by itself", () => {
    calendar.setQuickStatus({ minutes: 30 });
    current = new Date(NOW + 31 * 60_000);
    expect(calendar.quickStatus()).toBeUndefined();
    expect(calendar.availability.decide("P1", current).channels).toEqual(["call"]);
  });

  it("ends at 08:00 the next day with the tomorrow preset", () => {
    expect(calendar.setQuickStatus({ preset: "tomorrow" }).end).toBe("2026-11-03T08:00");
  });

  it("replaces the previous status instead of stacking", () => {
    calendar.setQuickStatus({ minutes: 30 });
    current = new Date(NOW + 5 * 60_000);
    const second = calendar.setQuickStatus({ minutes: 60 });
    expect(calendar.quickStatus()?.id).toBe(second.id);
    expect(calendar.listBlocks()).toHaveLength(2);
    expect(calendar.listBlocks()[0]!.end).toBe("2026-11-02T10:20");
  });

  it("removes a status ended in the same minute it started", () => {
    calendar.setQuickStatus({ minutes: 30 });
    calendar.endQuickStatus();
    expect(calendar.listBlocks()).toEqual([]);
  });

  it("rejects a past end", () => {
    expect(() => calendar.setQuickStatus({ until: "2026-11-02T08:00:00Z" })).toThrow("already passed");
  });
});

describe("status label", () => {
  it("reads like the plan's example", () => {
    calendar.createBlock({
      calendar: "fixed",
      title: "In class",
      start: "2026-11-02T09:00",
      end: "2026-11-02T11:00",
      rule: "do_not_disturb",
      recurrence: { interval: 1, weekdays: [1, 2, 3, 4, 5] },
    });
    const now = calendar.availability.now(current);
    expect(now.label).toBe("Now: In class, do not disturb until 11:00");
    expect(now.next).toEqual({ rule: "normal", title: null });
    expect(now.channels.P1).toEqual(["email", "message"]);
  });

  it("says when there is nothing ahead", () => {
    expect(calendar.availability.now(current).label).toBe("Now: no blocks, normal");
  });

  it("words the end by distance", () => {
    expect(untilPhrase(NOW, wallToInstant("2026-11-02T13:00"))).toBe("until 13:00");
    expect(untilPhrase(NOW, wallToInstant("2026-11-03T08:00"))).toBe("until tomorrow at 08:00");
    expect(untilPhrase(NOW, wallToInstant("2026-11-06T16:00"))).toBe("until Friday at 16:00");
    expect(untilPhrase(NOW, wallToInstant("2026-11-14T16:00"))).toBe("until 14/11 at 16:00");
  });

  it("labels the status in Spanish", () => {
    setLanguage("es");
    try {
      expect(calendar.availability.now(current).label).toBe("Ahora: sin bloques, normal");
    } finally {
      setLanguage("en");
    }
  });

  it("words the end by distance in Spanish", () => {
    setLanguage("es");
    expect(untilPhrase(NOW, wallToInstant("2026-11-02T13:00"))).toBe("hasta las 13:00");
    expect(untilPhrase(wallToInstant("2026-11-02T00:10"), wallToInstant("2026-11-02T01:30"))).toBe("hasta la 01:30");
    expect(untilPhrase(NOW, wallToInstant("2026-11-03T08:00"))).toBe("hasta mañana a las 08:00");
    expect(untilPhrase(NOW, wallToInstant("2026-11-06T16:00"))).toBe("hasta el viernes a las 16:00");
    expect(untilPhrase(NOW, wallToInstant("2026-11-14T16:00"))).toBe("hasta el 14/11 a las 16:00");
    setLanguage("en");
  });
});

describe("series editing", () => {
  const create = () =>
    calendar.createBlock({
      calendar: "fixed",
      title: "Class",
      start: "2026-11-02T09:00",
      end: "2026-11-02T10:00",
      rule: "do_not_disturb",
      recurrence: { interval: 1, weekdays: [1] },
    });

  it("requires a repetition on fixed blocks and drops it on variable ones", () => {
    expect(() =>
      calendar.createBlock({ calendar: "fixed", title: "x", start: "2026-11-02T09:00", end: "2026-11-02T10:00", rule: "normal" }),
    ).toThrow("needs a recurrence");
    const b = create();
    expect(calendar.updateBlock(b.id, { calendar: "variable" }).recurrence).toBeNull();
  });

  it("rejects an end before the start", () => {
    expect(() => calendar.updateBlock(create().id, { end: "2026-11-02T08:00" })).toThrow("must end after it starts");
  });

  it("moves exceptions along when the whole series moves", () => {
    const b = create();
    calendar.skipOccurrence(b.id, "2026-11-09");
    const moved = calendar.updateBlock(b.id, {
      start: "2026-11-03T09:00",
      end: "2026-11-03T10:00",
      recurrence: { interval: 1, weekdays: [2] },
    });
    expect(moved.exceptions).toEqual([{ date: "2026-11-10", kind: "skip" }]);
  });

  it("rejects a date that is not in the series", () => {
    expect(() => calendar.skipOccurrence(create().id, "2026-11-03")).toThrow("not part of the series");
  });

  it("restores an occurrence", () => {
    const b = create();
    calendar.skipOccurrence(b.id, "2026-11-09");
    expect(calendar.restoreOccurrence(b.id, "2026-11-09").exceptions).toEqual([]);
  });
});
