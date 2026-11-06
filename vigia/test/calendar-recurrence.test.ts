import { describe, expect, it } from "vitest";
import type { NotifyRule } from "../src/contracts.js";
import { expandBlock } from "../src/calendar/recurrence.js";
import { nextChange, pickWinner, stateAt, stricter } from "../src/calendar/resolve.js";
import type { Block, CalendarKind, Occurrence, Recurrence } from "../src/calendar/types.js";
import { wallToInstant } from "../src/calendar/tz.js";

function block(over: Partial<Block> & { start: string; end: string }): Block {
  return {
    id: "b",
    calendar: "fixed",
    title: "Class",
    timezone: "Europe/Madrid",
    rule: "do_not_disturb",
    recurrence: null,
    exceptions: [],
    source: "user",
    createdAt: 0,
    updatedAt: 0,
    ...over,
  };
}

const series = (recurrence: Recurrence, over: Partial<Block> = {}) =>
  block({ start: "2026-11-02T09:00", end: "2026-11-02T10:00", recurrence, ...over });

const range = (b: Block, from: string, to: string) =>
  expandBlock(b, wallToInstant(`${from}T00:00`), wallToInstant(`${to}T00:00`));

const starts = (occs: Occurrence[]) => occs.map((o) => o.start);

describe("weekly recurrence", () => {
  it("repeats on the chosen weekdays", () => {
    const b = series({ interval: 1, weekdays: [1, 3] });
    expect(starts(range(b, "2026-11-02", "2026-11-16"))).toEqual([
      "2026-11-02T09:00",
      "2026-11-04T09:00",
      "2026-11-09T09:00",
      "2026-11-11T09:00",
    ]);
  });

  it("repeats every 2 weeks from the anchor week", () => {
    const b = series({ interval: 2, weekdays: [4] }, { start: "2026-11-05T16:00", end: "2026-11-05T17:00" });
    expect(starts(range(b, "2026-11-01", "2026-12-08"))).toEqual([
      "2026-11-05T16:00",
      "2026-11-19T16:00",
      "2026-12-03T16:00",
    ]);
  });

  it("keeps a Sunday in the same two-week cycle as its Monday", () => {
    const b = series({ interval: 2, weekdays: [1, 7] });
    expect(starts(range(b, "2026-11-02", "2026-11-23"))).toEqual([
      "2026-11-02T09:00",
      "2026-11-08T09:00",
      "2026-11-16T09:00",
      "2026-11-22T09:00",
    ]);
  });

  it("generates nothing before the anchor and stops at the end date, inclusive", () => {
    const b = series({ interval: 1, weekdays: [1], until: "2026-11-09" });
    expect(starts(range(b, "2026-10-01", "2026-12-01"))).toEqual(["2026-11-02T09:00", "2026-11-09T09:00"]);
  });

  it("finds an overnight occurrence that started the day before the range", () => {
    const b = series(
      { interval: 1, weekdays: [1] },
      { start: "2026-11-02T23:00", end: "2026-11-03T07:00", title: "Noche" },
    );
    const occs = range(b, "2026-11-10", "2026-11-11");
    expect(starts(occs)).toEqual(["2026-11-09T23:00"]);
    expect(occs[0]!.end).toBe("2026-11-10T07:00");
  });
});

describe("DST in Europe/Madrid", () => {
  const b = series(
    { interval: 1, weekdays: [7] },
    { start: "2026-03-22T09:00", end: "2026-03-22T10:00" },
  );

  it("keeps the wall time across the spring change", () => {
    const [before, after] = range(b, "2026-03-22", "2026-03-30");
    expect(before!.start).toBe("2026-03-22T09:00");
    expect(after!.start).toBe("2026-03-29T09:00");
    expect(new Date(before!.startAt).toISOString()).toBe("2026-03-22T08:00:00.000Z");
    expect(new Date(after!.startAt).toISOString()).toBe("2026-03-29T07:00:00.000Z");
  });

  it("keeps the wall time across the autumn change", () => {
    const autumn = { ...b, start: "2026-10-18T09:00", end: "2026-10-18T10:00" };
    const [before, after] = range(autumn, "2026-10-18", "2026-10-26");
    expect(new Date(before!.startAt).toISOString()).toBe("2026-10-18T07:00:00.000Z");
    expect(new Date(after!.startAt).toISOString()).toBe("2026-10-25T08:00:00.000Z");
  });

  it("gives a night block one hour less and one hour more", () => {
    const night = series(
      { interval: 1, weekdays: [6] },
      { start: "2026-03-28T23:00", end: "2026-03-29T07:00" },
    );
    const hours = (o: Occurrence) => (o.endAt - o.startAt) / 3_600_000;
    expect(hours(range(night, "2026-03-28", "2026-03-30")[0]!)).toBe(7);
    const autumn = { ...night, start: "2026-10-24T23:00", end: "2026-10-25T07:00" };
    expect(hours(range(autumn, "2026-10-24", "2026-10-26")[0]!)).toBe(9);
  });
});

describe("exceptions", () => {
  const weekly: Recurrence = { interval: 1, weekdays: [1] };

  it("skips a single occurrence", () => {
    const b = series(weekly, { exceptions: [{ date: "2026-11-09", kind: "skip" }] });
    expect(starts(range(b, "2026-11-02", "2026-11-17"))).toEqual(["2026-11-02T09:00", "2026-11-16T09:00"]);
  });

  it("moves one occurrence and overrides its title and rule", () => {
    const b = series(weekly, {
      exceptions: [
        {
          date: "2026-11-09",
          kind: "override",
          start: "2026-11-10T12:00",
          end: "2026-11-10T13:00",
          title: "Moved class",
          rule: "normal",
        },
      ],
    });
    const occs = range(b, "2026-11-09", "2026-11-11");
    expect(occs).toHaveLength(1);
    expect(occs[0]).toMatchObject({ start: "2026-11-10T12:00", title: "Moved class", rule: "normal", overridden: true });
    expect(occs[0]!.id).toBe("b:2026-11-09");
  });

  it("finds an override moved far outside the queried dates of its series", () => {
    const b = series(weekly, {
      exceptions: [{ date: "2026-11-09", kind: "override", start: "2026-12-01T12:00", end: "2026-12-01T13:00" }],
    });
    expect(starts(range(b, "2026-12-01", "2026-12-02"))).toEqual(["2026-12-01T12:00"]);
  });
});

describe("overlaps", () => {
  const at = (wall: string) => wallToInstant(wall);
  const one = (id: string, calendar: CalendarKind, rule: NotifyRule, start = "2026-11-02T09:00", end = "2026-11-02T11:00") =>
    block({
      id,
      calendar,
      rule,
      start,
      end,
      recurrence: calendar === "fixed" ? { interval: 1, weekdays: [1] } : null,
    });

  it("applies the default rule outside any block", () => {
    expect(stateAt([one("a", "fixed", "do_not_disturb")], "important_only", at("2026-11-02T12:00")).rule).toBe(
      "important_only",
    );
  });

  it("lets a variable block override a stricter fixed block", () => {
    const blocks = [one("a", "fixed", "do_not_disturb"), one("b", "variable", "normal")];
    const state = stateAt(blocks, "normal", at("2026-11-02T10:00"));
    expect(state.rule).toBe("normal");
    expect(state.occurrence?.blockId).toBe("b");
  });

  it("takes the stricter of two blocks of the same calendar", () => {
    const fixed = [one("a", "fixed", "normal"), one("b", "fixed", "important_only")];
    expect(stateAt(fixed, "normal", at("2026-11-02T10:00")).rule).toBe("important_only");
    const variable = [one("c", "variable", "do_not_disturb"), one("d", "variable", "important_only")];
    expect(stateAt(variable, "normal", at("2026-11-02T10:00")).rule).toBe("do_not_disturb");
  });

  it("treats a block end as exclusive", () => {
    expect(stateAt([one("a", "fixed", "do_not_disturb")], "normal", at("2026-11-02T11:00")).rule).toBe("normal");
  });

  it("orders rules by strictness", () => {
    expect(stricter("normal", "do_not_disturb")).toBe("do_not_disturb");
    expect(stricter("important_only", "normal")).toBe("important_only");
    expect(pickWinner([], "normal")).toEqual({ rule: "normal" });
  });

  it("finds the next real change, joining adjacent blocks with the same rule", () => {
    const blocks = [
      one("a", "fixed", "do_not_disturb", "2026-11-02T09:00", "2026-11-02T10:00"),
      one("b", "fixed", "do_not_disturb", "2026-11-02T10:00", "2026-11-02T11:00"),
    ];
    const change = nextChange(blocks, "normal", at("2026-11-02T09:30"));
    expect(change?.at).toBe(at("2026-11-02T11:00"));
    expect(change?.state.rule).toBe("normal");
  });

  it("reports no change when nothing ahead alters the rule", () => {
    expect(nextChange([], "normal", at("2026-11-02T09:30"))).toBeUndefined();
  });
});
