import { t } from './i18n.js';
import { h, led, RULES } from './dom.js';
import { clip, layoutDay } from './layout.js';
import { clock, dateOf, formatFull, formatWeekdayShort, shiftWall, timeOf, wallAt, wallMs } from './time.js';

const SNAP = 15;
const MIN_LENGTH = 15;
const LONG_PRESS_MS = 300;
const TOUCH_SLOP = 10;
const MOUSE_SLOP = 4;
const EDGE_SCROLL_PX = 36;
const CLICK_GUARD_MS = 250;

const snap = (m) => Math.round(m / SNAP) * SNAP;

function blockLabel(occ) {
  const kind = occ.calendar === 'fixed' ? t.kindFixed : t.kindVariable;
  const times = `${formatFull(dateOf(occ.start))}, ${t.range(timeOf(occ.start), timeOf(occ.end))}`;
  return t.blockLabel(occ.title, kind, times, RULES[occ.rule].label, occ.overridden);
}

/** A block longer than a day names its days; an overnight one reads fine with the hours alone. */
function timeRange(occ) {
  if (wallMs(occ.end) - wallMs(occ.start) <= 86400000) return t.range(timeOf(occ.start), timeOf(occ.end));
  return t.range(`${formatWeekdayShort(dateOf(occ.start))} ${timeOf(occ.start)}`, `${formatWeekdayShort(dateOf(occ.end))} ${timeOf(occ.end)}`);
}

function blockElement(seg, ctx) {
  const { occ } = seg;
  const length = seg.bottom - seg.top;
  const el = h('button', {
    type: 'button',
    class: [
      'block', occ.calendar, occ.overridden && 'overridden', length <= 30 && 'short', length >= 90 && 'tall',
      ctx.selectedId === occ.id && 'selected',
    ].filter(Boolean).join(' '),
    dataset: { occ: occ.id, focusKey: `occ-${occ.id}` },
    'aria-label': blockLabel(occ),
    vars: {
      t: seg.top / 60,
      h: length / 60,
      l: `${seg.left * 100}%`,
      w: `${seg.width * 100}%`,
    },
  },
  h('span', { class: 'block-text' },
    led(occ.rule),
    h('span', { class: 'block-title' }, occ.title),
    length > 45 && h('span', { class: 'block-time' }, timeRange(occ))),
  seg.startsHere && h('span', { class: 'handle top', dataset: { edge: 'start' } }),
  seg.endsHere && h('span', { class: 'handle bottom', dataset: { edge: 'end' } }));
  return el;
}

export function renderWeek(host, ctx) {
  const { days, occurrences, layers, today, memo } = ctx;
  const visible = occurrences.filter((o) => layers[o.calendar]);

  const columns = days.map((date) => {
    const segments = layoutDay(visible.map((o) => clip(o, date)).filter(Boolean));
    return h('div', { class: `day${date === today ? ' today' : ''}`, dataset: { date } },
      segments.map((seg) => blockElement(seg, ctx)));
  });

  const header = h('div', { class: 'week-head' },
    h('span', { class: 'corner' }),
    days.map((date) => h('div', { class: `day-head${date === today ? ' today' : ''}` },
      h('span', {}, formatWeekdayShort(date)),
      h('strong', {}, String(Number(date.slice(8)))))));

  const hours = h('div', { class: 'hours', 'aria-hidden': 'true' },
    Array.from({ length: 23 }, (_, i) => h('span', { vars: { t: i + 1 } }, clock((i + 1) * 60))));

  const body = h('div', { class: 'week-body' }, hours, columns);
  const scroller = h('div', { class: 'week-scroll' }, body);
  const root = h('div', { class: 'week', vars: { days: days.length } }, header, scroller);
  host.replaceChildren(root);

  scroller.scrollTop = memo.scrollTop ?? 0;
  if (memo.scrollTop === undefined) {
    const hourPx = body.getBoundingClientRect().height / 24;
    scroller.scrollTop = Math.max(0, (ctx.nowMinutes / 60 - 2) * hourPx);
  }
  scroller.addEventListener('scroll', () => { memo.scrollTop = scroller.scrollTop; }, { passive: true });

  placeNowLine(root, ctx);
  attachDrag(root, scroller, body, ctx);
}

export function placeNowLine(root, { today, nowMinutes }) {
  root.querySelectorAll('.now-line, .now-label').forEach((el) => el.remove());
  root.querySelectorAll('.near-now').forEach((el) => el.classList.remove('near-now'));
  const col = root.querySelector(`.day[data-date="${today}"]`);
  if (!col) return;
  const t = nowMinutes / 60;
  col.append(h('div', { class: 'now-line', vars: { t }, 'aria-hidden': 'true' }));
  for (const label of root.querySelectorAll('.hours span')) {
    if (Math.abs(Number(label.style.getPropertyValue('--t')) - t) < 0.3) label.classList.add('near-now');
  }
  root.querySelector('.hours').append(h('span', { class: 'now-label', vars: { t } }, clock(nowMinutes)));
}

function ghostSegments(root, start, end, title) {
  root.querySelectorAll('.ghost').forEach((el) => el.remove());
  for (const col of root.querySelectorAll('.day')) {
    const seg = clip({ start, end }, col.dataset.date);
    if (!seg) continue;
    col.append(h('div', {
      class: 'ghost',
      vars: { t: seg.top / 60, h: (seg.bottom - seg.top) / 60 },
    }, h('span', {}, title ? `${title} · ` : '', t.range(timeOf(start), timeOf(end)))));
  }
}

function attachDrag(root, scroller, body, ctx) {
  const columns = [...body.querySelectorAll('.day')];
  let drag = null;

  const pointAt = (x, y) => {
    let col = columns.find((c) => {
      const r = c.getBoundingClientRect();
      return x >= r.left && x < r.right;
    });
    if (!col) col = x < columns[0].getBoundingClientRect().left ? columns[0] : columns.at(-1);
    const rect = col.getBoundingClientRect();
    const raw = ((y - rect.top) / rect.height) * 1440;
    return { date: col.dataset.date, minutes: Math.min(1440, Math.max(0, snap(raw))), raw };
  };

  const absolute = (p) => wallMs(wallAt(p.date, p.minutes));

  function update(x, y) {
    const p = pointAt(x, y);
    if (drag.kind === 'create') {
      const [a, b] = [wallAt(drag.anchor.date, drag.anchor.minutes), wallAt(p.date, p.minutes)].sort();
      drag.start = a;
      drag.end = a === b ? shiftWall(a, 60) : b;
    } else if (drag.kind === 'move') {
      const delta = Math.round((absolute(p) - drag.grabAt) / 60000 / SNAP) * SNAP;
      drag.start = shiftWall(drag.occ.start, delta);
      drag.end = shiftWall(drag.occ.end, delta);
    } else if (drag.kind === 'resize-end') {
      const end = wallAt(p.date, p.minutes);
      drag.end = end > shiftWall(drag.occ.start, MIN_LENGTH - 1) ? end : shiftWall(drag.occ.start, MIN_LENGTH);
    } else {
      const start = wallAt(p.date, p.minutes);
      drag.start = start < shiftWall(drag.occ.end, 1 - MIN_LENGTH) ? start : shiftWall(drag.occ.end, -MIN_LENGTH);
    }
    ghostSegments(root, drag.start, drag.end, drag.occ?.title);
    drag.x = x;
    drag.y = y;
  }

  function autoScroll() {
    if (!drag?.active) return;
    const rect = scroller.getBoundingClientRect();
    let speed = 0;
    if (drag.y < rect.top + EDGE_SCROLL_PX) speed = -6;
    else if (drag.y > rect.bottom - EDGE_SCROLL_PX) speed = 6;
    if (speed !== 0) {
      scroller.scrollTop += speed;
      update(drag.x, drag.y);
    }
    requestAnimationFrame(autoScroll);
  }

  function activate() {
    clearTimeout(drag.timer);
    drag.active = true;
    ctx.setDragging(true);
    root.classList.add('dragging');
    if (drag.el) drag.el.classList.add('lifted');
    try { root.setPointerCapture(drag.pointerId); } catch { /* the pointer may already be gone */ }
    navigator.vibrate?.(10);
    update(drag.x, drag.y);
    requestAnimationFrame(autoScroll);
  }

  function finish(commit) {
    const finished = drag;
    drag = null;
    clearTimeout(finished.timer);
    root.classList.remove('dragging');
    ctx.setDragging(false);
    if (!finished.active) return finished;
    // Kept in memo: a re-render swaps the element, and the browser's click lands on its replacement.
    ctx.memo.ignoreClicksUntil = performance.now() + CLICK_GUARD_MS;
    finished.el?.classList.remove('lifted');
    const clearGhost = () => root.querySelectorAll('.ghost').forEach((el) => el.remove());
    if (!commit) {
      clearGhost();
      return finished;
    }
    if (finished.kind === 'create') {
      ctx.onCreate(finished.start, finished.end, clearGhost);
    } else if (finished.start === finished.occ.start && finished.end === finished.occ.end) {
      clearGhost();
      if (finished.touch && finished.kind === 'move') {
        ctx.select(finished.occ.id);
      }
    } else {
      ctx.onChange(finished.occ, finished.start, finished.end, clearGhost);
    }
    return finished;
  }

  body.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || drag) return;
    const touch = e.pointerType !== 'mouse';
    const handle = e.target.closest('.handle');
    const blockEl = e.target.closest('.block');
    const col = e.target.closest('.day');
    if (!col) return;
    if (ctx.selectedId && (!blockEl || blockEl.dataset.occ !== ctx.selectedId)) ctx.select(null);

    const occ = blockEl ? ctx.occurrence(blockEl.dataset.occ) : null;
    drag = {
      pointerId: e.pointerId, x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, touch, active: false, occ, el: blockEl,
      start: occ?.start, end: occ?.end,
    };

    if (handle && (!touch || blockEl.classList.contains('selected'))) {
      drag.kind = handle.dataset.edge === 'start' ? 'resize-start' : 'resize-end';
      e.preventDefault();
      activate();
      return;
    }
    if (blockEl) {
      drag.kind = 'move';
      drag.grabAt = absolute(pointAt(e.clientX, e.clientY));
    } else {
      drag.kind = 'create';
      drag.anchor = pointAt(e.clientX, e.clientY);
      // A click means the slot under the pointer; a drag means the nearest line to it.
      drag.clickMinutes = Math.min(1425, Math.floor(drag.anchor.raw / SNAP) * SNAP);
    }
    if (touch) drag.timer = setTimeout(activate, LONG_PRESS_MS);
  });

  root.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    drag.x = e.clientX;
    drag.y = e.clientY;
    if (drag.active) {
      update(e.clientX, e.clientY);
      return;
    }
    const moved = Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0);
    if (drag.touch) {
      if (moved > TOUCH_SLOP) finish(false);
    } else if (moved > MOUSE_SLOP) {
      activate();
    }
  });

  root.addEventListener('pointerup', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (drag.active) {
      finish(true);
      return;
    }
    const pending = finish(false);
    if (pending.kind === 'create') {
      const start = wallAt(pending.anchor.date, pending.clickMinutes);
      ctx.onCreate(start, shiftWall(start, 60), () => {});
    }
  });

  root.addEventListener('pointercancel', () => { if (drag) finish(false); });

  // Touch scrolling cannot be turned off once a gesture has begun, except by cancelling moves.
  root.addEventListener('touchmove', (e) => { if (drag?.active) e.preventDefault(); }, { passive: false });
  root.addEventListener('contextmenu', (e) => { if (e.target.closest('.week-body')) e.preventDefault(); });

  window.addEventListener('keydown', function cancel(e) {
    if (!root.isConnected) {
      window.removeEventListener('keydown', cancel);
      return;
    }
    if (e.key === 'Escape' && drag?.active) finish(false);
  });

  body.addEventListener('click', (e) => {
    if (performance.now() < (ctx.memo.ignoreClicksUntil ?? 0)) return;
    const el = e.target.closest('.block');
    if (el) ctx.onOpen(ctx.occurrence(el.dataset.occ));
  });

  attachKeyboard(root, body, ctx);
}

/** Arrows move, Shift+arrows resize. The change is sent once the keys stop, so one edit asks one question. */
function attachKeyboard(root, body, ctx) {
  let pending = null;

  const commit = () => {
    if (!pending) return;
    const { occ, start, end } = pending;
    pending = null;
    ctx.setDragging(false);
    const clear = () => root.querySelectorAll('.ghost').forEach((el) => el.remove());
    if (start === occ.start && end === occ.end) clear();
    else ctx.onChange(occ, start, end, clear);
  };

  body.addEventListener('keydown', (e) => {
    const el = e.target.closest('.block');
    if (!el) return;
    if (e.key === 'Escape' && pending) {
      clearTimeout(pending.timer);
      pending = null;
      ctx.setDragging(false);
      root.querySelectorAll('.ghost').forEach((g) => g.remove());
      return;
    }
    const steps = { ArrowUp: -SNAP, ArrowDown: SNAP, ArrowLeft: -1440, ArrowRight: 1440 };
    const step = steps[e.key];
    if (step === undefined) return;
    e.preventDefault();
    const occ = ctx.occurrence(el.dataset.occ);
    if (!pending) {
      pending = { occ, start: occ.start, end: occ.end };
      ctx.setDragging(true);
    }
    clearTimeout(pending.timer);
    if (e.shiftKey && Math.abs(step) === SNAP) {
      const end = shiftWall(pending.end, step);
      if (wallMs(end) - wallMs(pending.start) >= MIN_LENGTH * 60000) pending.end = end;
    } else {
      pending.start = shiftWall(pending.start, step);
      pending.end = shiftWall(pending.end, step);
    }
    ghostSegments(root, pending.start, pending.end, occ.title);
    ctx.announce(`${occ.title}: ${formatFull(dateOf(pending.start))}, ${t.range(timeOf(pending.start), timeOf(pending.end))}`);
    pending.timer = setTimeout(commit, 700);
  });
}
