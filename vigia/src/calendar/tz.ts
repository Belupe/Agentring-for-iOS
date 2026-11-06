/**
 * Wall-clock helpers built on the system tz database (Intl).
 * Blocks are stored as wall time so 09:00 stays 09:00 across DST changes; instants exist only
 * where a block meets a real moment.
 */

/** Same zone as the incident log, so blocks and alerts agree on what 09:00 means. */
export const CALENDAR_TZ = process.env.VIGIA_TIMEZONE || "Europe/Madrid";

/** "YYYY-MM-DDTHH:mm" with no offset, read in the calendar timezone. */
export type Wall = string;
/** "YYYY-MM-DD". */
export type LocalDate = string;

const WALL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

export function isWall(s: unknown): s is Wall {
  if (typeof s !== "string") return false;
  const m = WALL_RE.exec(s);
  if (!m) return false;
  return Number(m[4]) < 24 && Number(m[5]) < 60 && isDate(s.slice(0, 10));
}

export function isDate(s: unknown): s is LocalDate {
  if (typeof s !== "string") return false;
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(ms).toISOString().slice(0, 10) === s;
}

/** The wall time as if it were UTC: lets day and minute arithmetic ignore DST. */
export function wallMs(wall: Wall): number {
  const [y, mo, d, h, mi] = wall.split(/[-T:]/).map(Number) as [number, number, number, number, number];
  return Date.UTC(y, mo - 1, d, h, mi);
}

export function fromWallMs(ms: number): Wall {
  return new Date(ms).toISOString().slice(0, 16);
}

export function datePart(wall: Wall): LocalDate {
  return wall.slice(0, 10);
}

export function timePart(wall: Wall): string {
  return wall.slice(11, 16);
}

export function addDays(date: LocalDate, days: number): LocalDate {
  return new Date(wallMs(`${date}T00:00`) + days * DAY_MS).toISOString().slice(0, 10);
}

export function daysBetween(from: LocalDate, to: LocalDate): number {
  return Math.round((wallMs(`${to}T00:00`) - wallMs(`${from}T00:00`)) / DAY_MS);
}

/** ISO weekday: Monday 1, Sunday 7. */
export function isoWeekday(date: LocalDate): number {
  const day = new Date(wallMs(`${date}T00:00`)).getUTCDay();
  return day === 0 ? 7 : day;
}

export function mondayOf(date: LocalDate): LocalDate {
  return addDays(date, 1 - isoWeekday(date));
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(tz, f);
  }
  return f;
}

function offsetMs(utcMs: number, tz: string): number {
  const parts: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(utcMs)) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  const asUtc = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

export function instantToWall(at: Date | number, tz = CALENDAR_TZ): Wall {
  const ms = typeof at === "number" ? at : at.getTime();
  return fromWallMs(ms + offsetMs(ms, tz));
}

/**
 * Same disambiguation as Temporal's "compatible": a time skipped by the spring change moves
 * forward (02:30 becomes 03:30) and a time repeated in autumn takes its first occurrence.
 */
export function wallToInstant(wall: Wall, tz = CALENDAR_TZ): number {
  const ms = wallMs(wall);
  const before = offsetMs(ms - DAY_MS, tz);
  const after = offsetMs(ms + DAY_MS, tz);
  const candidates = [ms - before, ms - after].filter((t) => fromWallMs(t + offsetMs(t, tz)) === wall);
  if (candidates.length > 0) return Math.min(...candidates);
  return ms - before;
}

export function wallMinutes(wall: Wall): number {
  return Number(wall.slice(11, 13)) * 60 + Number(wall.slice(14, 16));
}

export function minutesToClock(minutes: number): string {
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}
