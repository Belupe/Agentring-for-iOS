import { t } from './i18n.js';
import { h, led, RULES } from './dom.js';
import { clip } from './layout.js';
import { addDays, diffDays, formatFull, formatMonth, formatWeekdayShort, isoWeekday, mondayOf, shiftWall, timeOf } from './time.js';

const LONG_PRESS_MS = 300;
const TOUCH_SLOP = 10;

export function monthDays(focus) {
  const first = `${focus.slice(0, 7)}-01`;
  const start = mondayOf(first);
  const lastOfMonth = addDays(`${addDays(first, 32).slice(0, 7)}-01`, -1);
  const end = addDays(lastOfMonth, 7 - isoWeekday(lastOfMonth));
  return Array.from({ length: diffDays(start, end) + 1 }, (_, i) => addDays(start, i));
}

export function renderMonth(host, ctx) {
  const { focus, layers, today, compact } = ctx;
  const days = monthDays(focus);
  const month = focus.slice(0, 7);
  const visible = ctx.occurrences.filter((o) => layers[o.calendar]);
  const maxChips = 3;

  const head = h('div', { class: 'month-head', 'aria-hidden': 'true' },
    days.slice(0, 7).map((d) => h('span', {}, formatWeekdayShort(d))));

  const cells = days.map((date) => {
    const items = visible.filter((o) => clip(o, date));
    const inMonth = date.slice(0, 7) === month;
    const label = t.dayLabel(formatFull(date), items.length);
    return h('div', {
      class: ['cell', !inMonth && 'outside', date === today && 'today'].filter(Boolean).join(' '),
      dataset: { date },
    },
    h('button', {
      type: 'button',
      class: 'cell-day',
      dataset: { date, focusKey: `day-${date}` },
      tabindex: date === focus ? '0' : '-1',
      'aria-label': label,
    }, h('span', { class: 'cell-number' }, String(Number(date.slice(8))))),
    compact
      ? h('span', { class: 'cell-leds', 'aria-hidden': 'true' }, items.slice(0, 3).map((o) => led(o.rule)))
      : items.slice(0, maxChips).map((o) => h('button', {
        type: 'button',
        class: `chip ${o.calendar}`,
        dataset: { occ: o.id, focusKey: `chip-${o.id}-${date}` },
        'aria-label': `${o.title}, ${t.range(timeOf(o.start), timeOf(o.end))}, ${RULES[o.rule].label}`,
      }, led(o.rule), h('span', {}, o.title))),
    !compact && items.length > maxChips && h('span', { class: 'chip-more' }, t.more(items.length - maxChips)));
  });

  const grid = h('div', { class: 'month-grid', role: 'group', 'aria-label': formatMonth(focus) }, cells);
  host.replaceChildren(h('div', { class: 'month' }, head, grid));
  attachMonthDrag(grid, ctx);
}

function attachMonthDrag(grid, ctx) {
  let drag = null;
  let suppressClick = false;

  const dateAt = (x, y) => document.elementFromPoint(x, y)?.closest?.('.cell')?.dataset.date;

  const paint = () => {
    const [a, b] = [drag.from, drag.to].sort();
    grid.querySelectorAll('.cell').forEach((c) => {
      c.classList.toggle('picked', drag.kind === 'range' ? c.dataset.date >= a && c.dataset.date <= b : c.dataset.date === drag.to);
    });
  };

  const clear = () => grid.querySelectorAll('.picked').forEach((c) => c.classList.remove('picked'));

  function activate() {
    clearTimeout(drag.timer);
    drag.active = true;
    ctx.setDragging(true);
    try { grid.setPointerCapture(drag.pointerId); } catch { /* the pointer may already be gone */ }
    paint();
  }

  function end(commit) {
    const finished = drag;
    drag = null;
    clearTimeout(finished.timer);
    ctx.setDragging(false);
    if (!finished.active) return;
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 0);
    if (!commit) {
      clear();
      return;
    }
    if (finished.kind === 'range') {
      const [a, b] = [finished.from, finished.to].sort();
      if (a === b) {
        clear();
        ctx.onPickDay(a);
      } else {
        ctx.onCreate(`${a}T00:00`, `${addDays(b, 1)}T00:00`, clear);
      }
      return;
    }
    const delta = diffDays(finished.from, finished.to);
    if (delta === 0) {
      clear();
      return;
    }
    ctx.onChange(finished.occ, shiftWall(finished.occ.start, delta * 1440), shiftWall(finished.occ.end, delta * 1440), clear);
  }

  grid.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || drag) return;
    const date = e.target.closest('.cell')?.dataset.date;
    if (!date) return;
    const chip = e.target.closest('.chip');
    const touch = e.pointerType !== 'mouse';
    drag = {
      kind: chip ? 'move' : 'range',
      occ: chip ? ctx.occurrence(chip.dataset.occ) : null,
      from: date,
      to: date,
      pointerId: e.pointerId,
      x0: e.clientX,
      y0: e.clientY,
      touch,
      active: false,
    };
    if (touch) drag.timer = setTimeout(activate, LONG_PRESS_MS);
  });

  grid.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (!drag.active) {
      const moved = Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0);
      if (drag.touch) {
        if (moved > TOUCH_SLOP) end(false);
        return;
      }
      if (moved <= 4) return;
      activate();
    }
    const date = dateAt(e.clientX, e.clientY);
    if (date && date !== drag.to) {
      drag.to = date;
      paint();
    }
  });

  grid.addEventListener('pointerup', (e) => { if (drag && e.pointerId === drag.pointerId) end(true); });
  grid.addEventListener('pointercancel', () => { if (drag) end(false); });
  grid.addEventListener('touchmove', (e) => { if (drag?.active) e.preventDefault(); }, { passive: false });
  grid.addEventListener('contextmenu', (e) => e.preventDefault());

  grid.addEventListener('click', (e) => {
    if (suppressClick) return;
    const chip = e.target.closest('.chip');
    if (chip) {
      ctx.onOpen(ctx.occurrence(chip.dataset.occ));
      return;
    }
    const date = e.target.closest('.cell')?.dataset.date;
    if (date) ctx.onPickDay(date);
  });

  grid.addEventListener('keydown', (e) => {
    const button = e.target.closest('.cell-day');
    if (!button) return;
    const steps = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    if (steps[e.key] === undefined) return;
    e.preventDefault();
    ctx.onMoveFocus(addDays(button.dataset.date, steps[e.key]));
  });
}
