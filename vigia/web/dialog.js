import { h, ruleRadios } from './dom.js';
import { t } from './i18n.js';
import { addDays, dateOf, diffDays, formatDayMonth, formatWeekdayShort, isoWeekday, timeOf } from './time.js';

const WEEKDAY_LETTERS = t.weekdayLetters;
const WEEKDAY_NAMES = t.weekdayNames;

const dialog = document.getElementById('blockDialog');
const form = document.getElementById('blockForm');
const errorBox = document.getElementById('blockError');
const scopeDialog = document.getElementById('scopeDialog');

let session = null;
let actions = null;

const field = (name) => form.elements[name];
const radio = (name) => form.elements[name].value;

function setRadio(name, value) {
  for (const input of form.querySelectorAll(`input[name="${name}"]`)) input.checked = input.value === value;
}

function selectedWeekdays() {
  return [...form.querySelectorAll('input[name="weekday"]:checked')].map((i) => Number(i.value));
}

export function setupDialog(handlers) {
  actions = handlers;
  document.getElementById('weekdays').append(
    ...WEEKDAY_LETTERS.map((letter, i) => h('label', { class: 'weekday' },
      h('input', { type: 'checkbox', name: 'weekday', value: i + 1, 'aria-label': WEEKDAY_NAMES[i] }),
      h('span', { 'aria-hidden': 'true' }, letter))),
  );
  ruleRadios(document.getElementById('blockRule'), 'rule');

  form.addEventListener('change', (e) => {
    if (e.target.name === 'weekday') session.weekdaysTouched = true;
    if (e.target.name === 'startDate' && !session.weekdaysTouched) {
      for (const input of form.querySelectorAll('input[name="weekday"]')) input.checked = false;
    }
    if (['calendar', 'scope', 'startDate'].includes(e.target.name)) syncVisibility();
    if (e.target.name === 'startTime' || e.target.name === 'endTime') syncOvernight();
  });

  document.getElementById('blockCancel').addEventListener('click', () => dialog.close('cancel'));
  dialog.addEventListener('close', () => {
    const closing = session;
    session = null;
    closing?.onClose?.();
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    void save();
  });

  document.getElementById('blockDelete').addEventListener('click', () => void remove());
  document.getElementById('blockRestore').addEventListener('click', () => void restore());
}

function isSeriesScope() {
  return session.block?.recurrence && radio('scope') === 'series';
}

function syncVisibility() {
  const editingOne = session.mode === 'edit' && session.occ.recurring && radio('scope') === 'one';
  const series = session.mode === 'edit' && isSeriesScope();
  const calendar = radio('calendar');

  document.getElementById('calendarField').hidden = editingOne;
  document.getElementById('repeatField').hidden = editingOne || calendar !== 'fixed';
  for (const el of form.querySelectorAll('[data-date]')) el.hidden = series;
  document.getElementById('startTimeLabel').textContent = series ? t.starts : t.time;
  document.getElementById('endTimeLabel').textContent = series ? t.ends : t.time;

  if (calendar === 'fixed' && selectedWeekdays().length === 0) {
    const weekday = isoWeekday(field('startDate').value || dateOf(session.start));
    const input = form.querySelector(`input[name="weekday"][value="${weekday}"]`);
    if (input) input.checked = true;
  }

  const del = document.getElementById('blockDelete');
  del.hidden = session.mode !== 'edit';
  del.textContent = editingOne ? t.deleteOnce : series ? t.deleteSeries : t.delete;
  session.confirmDelete = false;
  document.getElementById('blockRestore').hidden = !(editingOne && session.occ.overridden);
  syncOvernight();
}

function syncOvernight() {
  const series = session.mode === 'edit' && isSeriesScope();
  document.getElementById('overnightNote').hidden = !(series && field('endTime').value <= field('startTime').value);
}

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = !message;
}

function fill({ title, calendar, start, end, rule, recurrence }) {
  form.reset();
  showError('');
  field('title').value = title;
  setRadio('calendar', calendar);
  setRadio('rule', rule);
  field('startDate').value = dateOf(start);
  field('startTime').value = timeOf(start);
  field('endDate').value = dateOf(end);
  field('endTime').value = timeOf(end);
  field('interval').value = recurrence?.interval ?? 1;
  field('until').value = recurrence?.until ?? '';
  for (const input of form.querySelectorAll('input[name="weekday"]')) {
    input.checked = recurrence?.weekdays.includes(Number(input.value)) ?? false;
  }
}

export function openCreate({ start, end, calendar, onClose }) {
  session = { mode: 'create', start, end, onClose };
  document.getElementById('blockDialogTitle').textContent = t.newBlock;
  document.getElementById('scopeField').hidden = true;
  fill({ title: '', calendar, start, end, rule: 'do_not_disturb', recurrence: null });
  syncVisibility();
  dialog.showModal();
  field('title').focus();
}

export function openEdit({ occ, block, onClose }) {
  session = { mode: 'edit', occ, block, start: occ.start, end: occ.end, onClose };
  document.getElementById('blockDialogTitle').textContent = t.editBlock;
  const recurring = occ.recurring;
  document.getElementById('scopeField').hidden = !recurring;
  document.getElementById('scopeOneLabel').textContent = t.onlyOn(formatWeekdayShort(occ.date), formatDayMonth(occ.date));
  fill({ title: occ.title, calendar: occ.calendar, start: occ.start, end: occ.end, rule: occ.rule, recurrence: block.recurrence });
  if (recurring) setRadio('scope', occ.overridden ? 'one' : 'series');
  syncVisibility();
  dialog.showModal();
}

function readTimes() {
  const series = session.mode === 'edit' && isSeriesScope();
  if (series) {
    const anchor = dateOf(session.block.start);
    const span = diffDays(anchor, dateOf(session.block.end));
    const overnight = field('endTime').value <= field('startTime').value;
    const days = overnight ? Math.max(span, 1) : span >= 2 ? span : 0;
    return { start: `${anchor}T${field('startTime').value}`, end: `${addDays(anchor, days)}T${field('endTime').value}` };
  }
  return {
    start: `${field('startDate').value}T${field('startTime').value}`,
    end: `${field('endDate').value}T${field('endTime').value}`,
  };
}

function validate() {
  const title = field('title').value.trim();
  if (!title) return t.needTitle;
  if (!field('startTime').value || !field('endTime').value) return t.needTimes;
  const { start, end } = readTimes();
  if (start.length !== 16 || end.length !== 16) return t.needDates;
  if (end <= start) return t.endAfterStart;
  if (radio('calendar') === 'fixed' && selectedWeekdays().length === 0) return t.pickWeekday;
  return '';
}

function readRecurrence() {
  if (radio('calendar') !== 'fixed') return null;
  const until = field('until').value;
  return {
    interval: Math.max(1, Number(field('interval').value) || 1),
    weekdays: selectedWeekdays(),
    ...(until ? { until } : {}),
  };
}

async function save() {
  const problem = validate();
  if (problem) {
    showError(problem);
    return;
  }
  const button = document.getElementById('blockSave');
  button.disabled = true;
  showError('');
  const title = field('title').value.trim();
  const rule = radio('rule');
  const { start, end } = readTimes();
  try {
    if (session.mode === 'create') {
      await actions.create({ title, rule, start, end, calendar: radio('calendar'), recurrence: readRecurrence() });
    } else if (session.occ.recurring && radio('scope') === 'one') {
      await actions.overrideOccurrence(session.occ, { title, rule, start, end });
    } else {
      await actions.updateBlock(session.block.id, {
        title, rule, start, end, calendar: radio('calendar'), recurrence: readRecurrence(),
      });
    }
    dialog.close('saved');
  } catch (err) {
    showError(err.message);
  } finally {
    button.disabled = false;
  }
}

async function remove() {
  const editingOne = session.occ.recurring && radio('scope') === 'one';
  const button = document.getElementById('blockDelete');
  if (!editingOne && !session.confirmDelete) {
    session.confirmDelete = true;
    button.textContent = session.occ.recurring ? t.confirmDeleteSeries : t.confirmDelete;
    return;
  }
  try {
    if (editingOne) await actions.skipOccurrence(session.occ);
    else await actions.deleteBlock(session.block.id);
    dialog.close('deleted');
  } catch (err) {
    showError(err.message);
  }
}

async function restore() {
  try {
    await actions.restoreOccurrence(session.occ);
    dialog.close('restored');
  } catch (err) {
    showError(err.message);
  }
}

export const dialogOpen = () => dialog.open || scopeDialog.open;

/** Resolves to "one", "series" or null. */
export function askScope(occ) {
  const title = document.getElementById('scopeDialogTitle');
  const one = document.getElementById('scopeOne');
  const series = document.getElementById('scopeSeries');
  const cancel = document.getElementById('scopeCancel');
  title.textContent = t.repeats(occ.title);
  document.getElementById('scopeDialogText').textContent = t.oneOrAll;
  one.textContent = t.onlyOn(formatWeekdayShort(occ.date), formatDayMonth(occ.date));
  return new Promise((resolve) => {
    let answer = null;
    const pick = (value) => () => {
      answer = value;
      scopeDialog.close();
    };
    const oneFn = pick('one');
    const seriesFn = pick('series');
    const cancelFn = pick(null);
    one.addEventListener('click', oneFn);
    series.addEventListener('click', seriesFn);
    cancel.addEventListener('click', cancelFn);
    scopeDialog.addEventListener('close', () => {
      one.removeEventListener('click', oneFn);
      series.removeEventListener('click', seriesFn);
      cancel.removeEventListener('click', cancelFn);
      resolve(answer);
    }, { once: true });
    scopeDialog.showModal();
    one.focus();
  });
}
