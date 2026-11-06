import { t } from './i18n.js';

// Wall-clock arithmetic in the server's calendar zone (data-tz on <html>). Dates travel as "YYYY-MM-DD" and times as
// "YYYY-MM-DDTHH:mm"; treating them as UTC here keeps the maths free of DST.

export const TZ = document.documentElement.dataset.tz || 'Europe/Madrid';
const DAY = 86400000;

export const pad = (n) => String(n).padStart(2, '0');
export const wallMs = (w) => Date.parse(`${w}:00Z`);
export const fromWallMs = (ms) => new Date(ms).toISOString().slice(0, 16);
export const dateOf = (w) => w.slice(0, 10);
export const timeOf = (w) => w.slice(11, 16);
export const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
export const diffDays = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);
export const shiftWall = (w, minutes) => fromWallMs(wallMs(w) + minutes * 60000);
export const minutesOf = (w) => Number(w.slice(11, 13)) * 60 + Number(w.slice(14, 16));
export const clock = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;

export function isoWeekday(d) {
  const day = new Date(`${d}T00:00:00Z`).getUTCDay();
  return day === 0 ? 7 : day;
}

export const mondayOf = (d) => addDays(d, 1 - isoWeekday(d));

export function wallAt(date, minutes) {
  return minutes >= 1440 ? `${addDays(date, 1)}T00:00` : `${date}T${clock(minutes)}`;
}

const nowFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export const nowWall = () => nowFormat.format(new Date()).replace(' ', 'T');

const fmt = (options) => new Intl.DateTimeFormat(t.locale, { timeZone: 'UTC', ...options });
const asDate = (d) => new Date(`${d}T00:00:00Z`);

const weekdayLong = fmt({ weekday: 'long' });
const weekdayShort = fmt({ weekday: 'short' });
const dayMonth = fmt({ day: 'numeric', month: 'short' });
const dayMonthLong = fmt({ weekday: 'long', day: 'numeric', month: 'long' });
const monthYear = fmt({ month: 'long', year: 'numeric' });
const monthShort = fmt({ month: 'short' });

export const formatWeekday = (d) => weekdayLong.format(asDate(d));
export const formatWeekdayShort = (d) => weekdayShort.format(asDate(d)).replace('.', '');
export const formatDayMonth = (d) => dayMonth.format(asDate(d)).replace('.', '');
export const formatFull = (d) => dayMonthLong.format(asDate(d));
export const formatMonth = (d) => {
  const text = monthYear.format(asDate(d));
  return text[0].toUpperCase() + text.slice(1);
};

export function formatRange(first, last) {
  const a = asDate(first);
  const b = asDate(last);
  const year = last.slice(0, 4);
  if (first.slice(0, 7) === last.slice(0, 7)) {
    return `${t.range(a.getUTCDate(), b.getUTCDate())} ${monthShort.format(b).replace('.', '')} ${year}`;
  }
  return `${t.range(formatDayMonth(first), formatDayMonth(last))} ${year}`;
}
