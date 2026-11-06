import { t } from './i18n.js';

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key === 'vars') for (const [name, v] of Object.entries(value)) el.style.setProperty(`--${name}`, v);
    else if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

export const led = (rule) => h('span', { class: `led ${rule}`, 'aria-hidden': 'true' });

export const RULES = t.rules;

export function ruleRadios(host, name) {
  host.replaceChildren(
    ...Object.entries(RULES).map(([value, rule]) =>
      h('label', { class: 'rule-option' },
        h('input', { type: 'radio', name, value }),
        h('span', { class: 'rule-body' },
          led(value),
          h('span', {}, h('strong', {}, rule.label), h('small', {}, rule.effect))))),
  );
}

let liveTimer;
export function announce(text) {
  const live = document.getElementById('live');
  live.textContent = text;
  clearTimeout(liveTimer);
  liveTimer = setTimeout(() => { live.textContent = ''; }, 4000);
}
