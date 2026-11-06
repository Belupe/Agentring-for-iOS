import { addDays, minutesOf } from './time.js';

/** The piece of an occurrence inside one day, in minutes from midnight. */
export function clip(occ, date) {
  const dayStart = `${date}T00:00`;
  const nextDay = `${addDays(date, 1)}T00:00`;
  if (occ.end <= dayStart || occ.start >= nextDay) return null;
  const startsHere = occ.start >= dayStart;
  const endsHere = occ.end <= nextDay;
  return {
    occ,
    top: startsHere ? minutesOf(occ.start) : 0,
    bottom: occ.end < nextDay ? minutesOf(occ.end) : 1440,
    startsHere,
    endsHere,
  };
}

const overlaps = (a, b) => a.top < b.bottom && b.top < a.bottom;

/** Assigns side-by-side lanes to overlapping segments of one calendar. */
function assignLanes(segments) {
  const sorted = [...segments].sort((a, b) => a.top - b.top || b.bottom - a.bottom);
  const groups = [];
  for (const seg of sorted) {
    const group = groups.at(-1);
    if (group && seg.top < group.bottom) {
      group.items.push(seg);
      group.bottom = Math.max(group.bottom, seg.bottom);
    } else {
      groups.push({ items: [seg], bottom: seg.bottom });
    }
  }
  for (const group of groups) {
    const lanes = [];
    for (const seg of group.items) {
      let lane = lanes.findIndex((end) => end <= seg.top);
      if (lane === -1) lane = lanes.length;
      lanes[lane] = seg.bottom;
      seg.lane = lane;
    }
    for (const seg of group.items) seg.lanes = lanes.length;
  }
}

const VARIABLE_INSET = 0.22;

/**
 * Left and width as fractions of the column. Fixed runs the full width; a variable block sits on
 * top of it, inset so the fixed block it overrides stays visible underneath.
 */
export function layoutDay(segments) {
  const fixed = segments.filter((s) => s.occ.calendar === 'fixed');
  const variable = segments.filter((s) => s.occ.calendar === 'variable');
  assignLanes(fixed);
  assignLanes(variable);
  for (const seg of fixed) {
    seg.left = seg.lane / seg.lanes;
    seg.width = 1 / seg.lanes;
  }
  for (const seg of variable) {
    const inset = fixed.some((f) => overlaps(f, seg)) ? VARIABLE_INSET : 0;
    seg.left = inset + (seg.lane / seg.lanes) * (1 - inset);
    seg.width = (1 - inset) / seg.lanes;
  }
  return [...fixed, ...variable];
}
