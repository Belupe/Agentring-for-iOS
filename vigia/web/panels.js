import { h, led, ruleRadios } from './dom.js';
import { t } from './i18n.js';
import { TZ } from './time.js';


function channelText(channels) {
  return channels.map((c) => t.channels[c]).join(t.and);
}

export function renderStatus(now, quick, handlers) {
  const statusNow = document.getElementById('statusNow');
  const tiers = document.getElementById('statusTiers');
  const quickHost = document.getElementById('statusQuick');

  if (!now) {
    statusNow.replaceChildren(h('span', { class: 'led connecting', 'aria-hidden': 'true' }), h('span', {}, t.checkingStatus));
    tiers.replaceChildren();
    quickHost.replaceChildren();
    return;
  }

  statusNow.replaceChildren(led(now.rule), h('strong', {}, now.label));
  tiers.replaceChildren(...['P1', 'P2', 'P3'].map((tier) => h('span', {
    class: `tier${now.channels[tier].includes('call') ? ' rings' : ''}`,
  }, h('b', {}, tier), ` ${channelText(now.channels[tier])}`)));

  const buttons = quick
    ? [h('span', { class: 'quick-label' }, t.busyCallBack),
      h('button', { type: 'button', class: 'btn', onclick: handlers.endQuick }, t.endNow)]
    : [h('span', { class: 'quick-label' }, t.busyCallBack),
      h('button', { type: 'button', class: 'btn', onclick: () => handlers.setQuick({ minutes: 30 }) }, t.min30),
      h('button', { type: 'button', class: 'btn', onclick: () => handlers.setQuick({ minutes: 60 }) }, t.hour1),
      h('button', { type: 'button', class: 'btn', onclick: () => handlers.setQuick({ preset: 'tomorrow' }) }, t.untilTomorrow)];
  quickHost.replaceChildren(...buttons);
}

export function renderSuggestions(list, handlers) {
  const host = document.getElementById('suggestions');
  const count = document.getElementById('tabCount');
  count.hidden = !list || list.length === 0;
  count.textContent = list?.length ? ` ${list.length}` : '';
  if (!list) {
    host.replaceChildren(h('p', { class: 'note' }, t.loadingSuggestions));
    return;
  }
  if (list.length === 0) {
    host.replaceChildren(h('p', { class: 'note' }, t.noPatterns));
    return;
  }
  host.replaceChildren(...list.map((s) => h('article', { class: 'suggestion' },
    h('strong', {}, s.label),
    h('p', { class: 'note' }, s.evidence),
    h('div', { class: 'row' },
      h('button', { type: 'button', class: 'btn primary', onclick: () => handlers.accept(s) }, t.addToSchedule),
      h('button', { type: 'button', class: 'btn', onclick: () => handlers.dismiss(s) }, t.dismiss)))));
}

const timeFormat = new Intl.DateTimeFormat(t.locale, {
  timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function renderDecisions(list) {
  const host = document.getElementById('decisions');
  if (!list) {
    host.replaceChildren(h('p', { class: 'note' }, t.loadingAlerts));
    return;
  }
  if (list.length === 0) {
    host.replaceChildren(h('p', { class: 'note' }, t.noAlerts));
    return;
  }
  host.replaceChildren(h('ol', { class: 'decisions' }, list.map((d) => {
    const called = d.channels.includes('call');
    return h('li', {},
      h('div', { class: 'decision-head' },
        h('span', { class: `led ${called ? 'ringing' : 'off'}`, 'aria-hidden': 'true' }),
        h('b', {}, d.tier),
        h('time', { datetime: d.at }, timeFormat.format(new Date(d.at)).replace(/\./g, ''))),
      h('p', {}, d.explanation));
  })));
}

export function setupSettings(onSave) {
  ruleRadios(document.getElementById('defaultRule'), 'defaultRule');
  const form = document.getElementById('settingsForm');
  const state = document.getElementById('settingsState');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const repair = Number(form.elements.repairBudgetUsd.value);
    const monthly = Number(form.elements.monthlyBudgetUsd.value);
    const threshold = Number(form.elements.p2CallThreshold.value);
    if (!form.checkValidity() || !Number.isFinite(repair + monthly + threshold)) {
      state.textContent = t.checkAmounts;
      return;
    }
    state.textContent = t.saving;
    try {
      await onSave({
        defaultRule: form.elements.defaultRule.value,
        repairBudgetUsd: repair,
        monthlyBudgetUsd: monthly,
        p2CallThreshold: threshold / 100,
      });
      state.textContent = t.saved;
    } catch (err) {
      state.textContent = t.saveFailed(err.message);
    }
  });
}

export function fillSettings(settings) {
  const form = document.getElementById('settingsForm');
  for (const input of form.querySelectorAll('input[name="defaultRule"]')) input.checked = input.value === settings.defaultRule;
  form.elements.repairBudgetUsd.value = settings.repairBudgetUsd;
  form.elements.monthlyBudgetUsd.value = settings.monthlyBudgetUsd;
  form.elements.p2CallThreshold.value = Math.round(settings.p2CallThreshold * 100);
}
