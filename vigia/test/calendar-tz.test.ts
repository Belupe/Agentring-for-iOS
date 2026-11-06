import { describe, expect, it } from "vitest";
import { addDays, instantToWall, isDate, isWall, isoWeekday, mondayOf, wallToInstant } from "../src/calendar/tz.js";

const iso = (ms: number) => new Date(ms).toISOString();

describe("Europe/Madrid conversion", () => {
  it("uses CET in winter and CEST in summer", () => {
    expect(iso(wallToInstant("2026-01-15T09:00"))).toBe("2026-01-15T08:00:00.000Z");
    expect(iso(wallToInstant("2026-07-15T09:00"))).toBe("2026-07-15T07:00:00.000Z");
  });

  it("round-trips instants to wall time", () => {
    expect(instantToWall(Date.parse("2026-11-02T08:30:00Z"))).toBe("2026-11-02T09:30");
    expect(instantToWall(Date.parse("2026-06-30T22:30:00Z"))).toBe("2026-07-01T00:30");
  });

  it("moves a time skipped in spring forward", () => {
    // 2026-03-29: 02:00 jumps to 03:00.
    expect(instantToWall(wallToInstant("2026-03-29T02:30"))).toBe("2026-03-29T03:30");
  });

  it("takes the first of a time repeated in autumn", () => {
    // 2026-10-25: 03:00 falls back to 02:00, so 02:30 happens at 00:30Z and again at 01:30Z.
    expect(iso(wallToInstant("2026-10-25T02:30"))).toBe("2026-10-25T00:30:00.000Z");
  });
});

describe("calendar dates", () => {
  it("validates wall times and dates", () => {
    expect(isWall("2026-02-28T23:59")).toBe(true);
    expect(isWall("2026-02-29T10:00")).toBe(false);
    expect(isWall("2026-02-28T24:00")).toBe(false);
    expect(isDate("2028-02-29")).toBe(true);
    expect(isDate("2026-13-01")).toBe(false);
  });

  it("walks days over month ends and finds ISO weekdays", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(isoWeekday("2026-11-01")).toBe(7);
    expect(isoWeekday("2026-11-02")).toBe(1);
    expect(mondayOf("2026-11-01")).toBe("2026-10-26");
  });
});
