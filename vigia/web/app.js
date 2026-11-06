import { api, ApiFailure } from './api.js';
import { askScope, dialogOpen, openCreate, openEdit, setupDialog } from './dialog.js';
import { announce, h } from './dom.js';
import { applyStatic, t } from './i18n.js';
import { monthDays, renderMonth } from './month.js';
import { fillSettings, renderDecisions, renderStatus, renderSuggestions, setupSettings } from './panels.js';
import {
  addDays, dateOf, diffDays, formatMonth, formatRange, formatWeekdayShort, isoWeekday, minutesOf, mondayOf, nowWall, shiftWall,
} from './time.js';
import { placeNowLine, renderWeek } from './week.js';

const STORAGE_KEY = 'vigia.calendar.view';
const phone = window.matchMedia('(max-width: 719px)');

const state = {
  view: 'week',
  focus: dateOf(nowWall()),
  layers: { fixed: true, variable: true },
  lastCalendar: 'variable',
  blocks: new Map(),
  occurrences: [],
  now: null,
  quick: null,
  loaded: false,
  loadError: null,
  dragging: false,
  selectedId: null,
  loadToken: 0,
};

const memo = {};
const $ = (id) => document.getElementById(id);

function restorePrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    if (saved.view === 'month' || saved.view === 'week') state.view = saved.view;
    if (saved.layers) state.layers = { ...state.layers, ...saved.layers };
  } catch { /* private window or corrupt value: defaults are fine */ }
}

function savePrefs() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ view: state.view, layers: state.layers }));
  } catch { /* nothing depends on this */ }
}

const weekSpan = () => (phone.matches ? 3 : 7);

function visibleDays() {
  if (state.view === 'month') return monthDays(state.focus);
  const start = weekSpan() === 7 ? mondayOf(state.focus) : state.focus;
  return Array.from({ length: weekSpan() }, (_, i) => addDays(start, i));
}

function showBanner(message, action) {
  const banner = $('banner');
  banner.hidden = !message;
  banner.replaceChildren();
  if (!message) return;
  banner.append(h('span', {}, message));
  if (action) banner.append(h('button', { type: 'button', class: 'btn', onclick: action.run }, action.label));
}

function failureMessage(err) {
  if (err instanceof ApiFailure && err.status === 401) return t.sessionExpired;
  if (err instanceof ApiFailure && err.code === 'auth_not_configured') return t.authNotConfigured;
  if (err instanceof ApiFailure && err.status === 403) return t.noAccess;
  return err.message || t.somethingFailed;
}

async function loadCalendar() {
  const token = ++state.loadToken;
  const days = visibleDays();
  try {
    const [{ blocks }, { occurrences }] = await Promise.all([
      api.blocks(),
      api.occurrences(days[0], days.at(-1)),
    ]);
    if (token !== state.loadToken) return;
    state.blocks = new Map(blocks.map((b) => [b.id, b]));
    state.occurrences = occurrences;
    state.loaded = true;
    state.loadError = null;
    showBanner('');
  } catch (err) {
    if (token !== state.loadToken) return;
    state.loadError = failureMessage(err);
    showBanner(state.loadError, err.status === 401 || err.status === 0
      ? { label: t.reload, run: () => location.reload() }
      : { label: t.retry, run: refreshAll });
  }
  render();
}

async function loadStatus() {
  try {
    const [now, { block }] = await Promise.all([api.now(), api.quick()]);
    state.now = now;
    state.quick = block;
    renderStatus(now, block, quickHandlers);
  } catch {
    if (!state.now) {
      $('statusNow').replaceChildren(h('span', { class: 'led off', 'aria-hidden': 'true' }), h('span', {}, t.statusUnavailable));
    }
  }
}

async function loadActivity() {
  try {
    const [{ suggestions }, { decisions }] = await Promise.all([api.suggestions(), api.decisions()]);
    renderSuggestions(suggestions, suggestionHandlers);
    renderDecisions(decisions);
  } catch {
    $('suggestions').replaceChildren(h('p', { class: 'note' }, t.suggestionsFailed));
    $('decisions').replaceChildren(h('p', { class: 'note' }, t.alertsFailed));
  }
}

function refreshAll() {
  void loadCalendar();
  void loadStatus();
  void loadActivity();
}

const afterChange = () => Promise.all([loadCalendar(), loadStatus(), loadActivity()]);

function rangeTitle(days) {
  if (state.view === 'month') return formatMonth(state.focus);
  return formatRange(days[0], days.at(-1));
}

function renderToolbar(days) {
  $('rangeTitle').textContent = rangeTitle(days);
  $('viewWeek').setAttribute('aria-pressed', String(state.view === 'week'));
  $('viewMonth').setAttribute('aria-pressed', String(state.view === 'month'));
  $('layerFixed').setAttribute('aria-pressed', String(state.layers.fixed));
  $('layerVariable').setAttribute('aria-pressed', String(state.layers.variable));
  const unit = state.view === 'month' ? t.month : phone.matches ? t.days : t.week;
  $('prev').setAttribute('aria-label', t.previousOf(unit));
  $('next').setAttribute('aria-label', t.nextOf(unit));

  const strip = $('dayStrip');
  const showStrip = state.view === 'week' && phone.matches;
  strip.hidden = !showStrip;
  if (showStrip) {
    const monday = mondayOf(state.focus);
    const today = dateOf(nowWall());
    strip.replaceChildren(...Array.from({ length: 7 }, (_, i) => {
      const date = addDays(monday, i);
      const shown = days.includes(date);
      return h('button', {
        type: 'button',
        class: `strip-day${shown ? ' shown' : ''}${date === today ? ' today' : ''}`,
        'aria-label': t.showFrom(formatWeekdayShort(date), Number(date.slice(8))),
        'aria-pressed': String(date === state.focus),
        onclick: () => navigate(date),
      }, h('span', {}, t.weekdayLetters[isoWeekday(date) - 1]), h('b', {}, String(Number(date.slice(8)))));
    }));
  }
}

function renderHint() {
  const hint = $('hint');
  let text = '';
  if (state.loaded) {
    const touch = window.matchMedia('(pointer: coarse)').matches;
    if (state.blocks.size === 0) {
      text = touch ? t.emptyHintTouch : t.emptyHintPointer;
    } else if (!state.layers.fixed && !state.layers.variable) {
      text = t.bothHidden;
    }
  }
  hint.textContent = text;
  hint.hidden = !text;
}

function occurrenceById(id) {
  return state.occurrences.find((o) => o.id === id);
}

function viewContext() {
  const wall = nowWall();
  return {
    days: visibleDays(),
    focus: state.focus,
    occurrences: state.occurrences,
    layers: state.layers,
    today: dateOf(wall),
    nowMinutes: minutesOf(wall),
    compact: phone.matches,
    selectedId: state.selectedId,
    memo,
    occurrence: occurrenceById,
    setDragging: (value) => { state.dragging = value; },
    select: (id) => {
      state.selectedId = id;
      render();
    },
    announce,
    onCreate: createFromGesture,
    onChange: changeOccurrence,
    onOpen: openOccurrence,
    onPickDay: (date) => {
      state.view = 'week';
      navigate(date);
    },
    onMoveFocus: moveMonthFocus,
  };
}

function render() {
  const days = visibleDays();
  renderToolbar(days);
  renderHint();
  const host = $('view');
  const focused = document.activeElement?.dataset?.focusKey;
  if (!state.loaded) {
    host.replaceChildren(state.loadError
      ? h('div', { class: 'placeholder' }, h('span', { class: 'led off', 'aria-hidden': 'true' }), h('p', {}, t.calendarFailed))
      : h('div', { class: 'placeholder' }, h('span', { class: 'led connecting', 'aria-hidden': 'true' }), h('p', {}, t.loadingCalendar)));
    return;
  }
  const ctx = viewContext();
  if (state.view === 'week') renderWeek(host, ctx);
  else renderMonth(host, ctx);
  if (focused) host.querySelector(`[data-focus-key="${CSS.escape(focused)}"]`)?.focus();
}

function navigate(date) {
  state.focus = date;
  savePrefs();
  render();
  void loadCalendar();
}

function moveMonthFocus(date) {
  const sameMonth = date.slice(0, 7) === state.focus.slice(0, 7);
  state.focus = date;
  if (sameMonth) {
    render();
  } else {
    render();
    void loadCalendar();
  }
  $('view').querySelector(`[data-focus-key="day-${date}"]`)?.focus();
}

function step(direction) {
  if (state.view === 'month') {
    const first = `${state.focus.slice(0, 7)}-01`;
    const target = direction > 0 ? addDays(first, 32) : addDays(first, -1);
    navigate(`${target.slice(0, 7)}-01`);
  } else {
    navigate(addDays(state.focus, direction * weekSpan()));
  }
}

function defaultCalendar() {
  if (!state.layers.variable) return 'fixed';
  if (!state.layers.fixed) return 'variable';
  return state.lastCalendar;
}

function createFromGesture(start, end, clearGhost) {
  openCreate({ start, end, calendar: defaultCalendar(), onClose: clearGhost });
}

function openOccurrence(occ) {
  const block = state.blocks.get(occ.blockId);
  if (block) openEdit({ occ, block });
}

/** Rebuilds the series from one dragged occurrence: same offset for start and end, weekdays follow the day shift. */
function seriesPatch(occ, start, end) {
  const block = state.blocks.get(occ.blockId);
  const startDelta = diffMinutes(occ.start, start);
  const endDelta = diffMinutes(occ.end, end);
  const dayShift = diffDays(dateOf(block.start), dateOf(shiftWall(block.start, startDelta)));
  return {
    start: shiftWall(block.start, startDelta),
    end: shiftWall(block.end, endDelta),
    recurrence: {
      ...block.recurrence,
      weekdays: block.recurrence.weekdays.map((d) => ((d - 1 + dayShift % 7 + 7) % 7) + 1),
    },
  };
}

const diffMinutes = (a, b) => (Date.parse(`${b}:00Z`) - Date.parse(`${a}:00Z`)) / 60000;

async function changeOccurrence(occ, start, end, clear) {
  try {
    if (!occ.recurring) {
      await api.updateBlock(occ.blockId, { start, end });
    } else if (occ.overridden) {
      await api.overrideOccurrence(occ.blockId, occ.date, { start, end });
    } else {
      const scope = await askScope(occ);
      if (scope === 'one') await api.overrideOccurrence(occ.blockId, occ.date, { start, end });
      else if (scope === 'series') await api.updateBlock(occ.blockId, seriesPatch(occ, start, end));
    }
    await afterChange();
  } catch (err) {
    showBanner(t.moveFailed(failureMessage(err)));
  } finally {
    clear();
  }
}

const quickHandlers = {
  setQuick: async (body) => {
    try {
      await api.setQuick(body);
      await afterChange();
      announce(t.quickOn);
    } catch (err) {
      showBanner(t.quickSetFailed(failureMessage(err)));
    }
  },
  endQuick: async () => {
    try {
      await api.endQuick();
      await afterChange();
      announce(t.quickOff);
    } catch (err) {
      showBanner(t.quickEndFailed(failureMessage(err)));
    }
  },
};

const suggestionHandlers = {
  accept: async (s) => {
    try {
      await api.acceptSuggestion(s.id);
      await afterChange();
      announce(t.addedToFixed(s.label));
    } catch (err) {
      showBanner(t.addFailed(failureMessage(err)));
    }
  },
  dismiss: async (s) => {
    try {
      await api.dismissSuggestion(s.id);
      await loadActivity();
    } catch (err) {
      showBanner(t.dismissFailed(failureMessage(err)));
    }
  },
};

function setTab(tab) {
  document.querySelector('.shell').dataset.tab = tab;
  for (const button of document.querySelectorAll('[data-tab-target]')) {
    if (button.dataset.tabTarget === tab) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  if (tab === 'calendar') render();
}

function bindControls() {
  $('viewWeek').addEventListener('click', () => {
    state.view = 'week';
    savePrefs();
    render();
    void loadCalendar();
  });
  $('viewMonth').addEventListener('click', () => {
    state.view = 'month';
    savePrefs();
    render();
    void loadCalendar();
  });
  $('prev').addEventListener('click', () => step(-1));
  $('next').addEventListener('click', () => step(1));
  $('today').addEventListener('click', () => {
    memo.scrollTop = undefined;
    navigate(dateOf(nowWall()));
  });
  for (const [id, layer] of [['layerFixed', 'fixed'], ['layerVariable', 'variable']]) {
    $(id).addEventListener('click', () => {
      state.layers[layer] = !state.layers[layer];
      savePrefs();
      render();
    });
  }
  $('newBlock').addEventListener('click', () => {
    const wall = nowWall();
    const base = dateOf(wall) >= visibleDays()[0] && dateOf(wall) <= visibleDays().at(-1) ? dateOf(wall) : visibleDays()[0];
    const start = `${base}T${String(Math.min(22, Math.floor(minutesOf(wall) / 60) + 1)).padStart(2, '0')}:00`;
    openCreate({ start, end: shiftWall(start, 60), calendar: defaultCalendar() });
  });
  for (const button of document.querySelectorAll('[data-tab-target]')) {
    button.addEventListener('click', () => setTab(button.dataset.tabTarget));
  }
  phone.addEventListener('change', () => {
    memo.scrollTop = undefined;
    render();
    void loadCalendar();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !state.dragging && !dialogOpen()) refreshAll();
  });
}

setupDialog({
  create: async (body) => {
    state.lastCalendar = body.calendar;
    await api.createBlock(body);
    await afterChange();
  },
  updateBlock: async (id, body) => {
    await api.updateBlock(id, body);
    await afterChange();
  },
  overrideOccurrence: async (occ, body) => {
    await api.overrideOccurrence(occ.blockId, occ.date, body);
    await afterChange();
  },
  skipOccurrence: async (occ) => {
    await api.skipOccurrence(occ.blockId, occ.date);
    await afterChange();
  },
  deleteBlock: async (id) => {
    await api.deleteBlock(id);
    await afterChange();
  },
  restoreOccurrence: async (occ) => {
    await api.restoreOccurrence(occ.blockId, occ.date);
    await afterChange();
  },
});

setupSettings(async (body) => {
  const saved = await api.saveSettings(body);
  fillSettings(saved);
  await loadStatus();
});

applyStatic();
restorePrefs();
bindControls();
renderStatus(null);
renderSuggestions(null);
renderDecisions(null);
render();
refreshAll();
api.settings().then(fillSettings).catch(() => {
  $('settingsState').textContent = t.settingsFailed;
});

setInterval(() => {
  if (state.dragging || document.hidden) return;
  const root = document.querySelector('.week');
  if (root) {
    const wall = nowWall();
    placeNowLine(root, { today: dateOf(wall), nowMinutes: minutesOf(wall) });
  }
  if (!dialogOpen()) void loadStatus();
}, 30000);
