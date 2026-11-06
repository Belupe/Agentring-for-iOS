import { t } from './i18n.js';

export class ApiFailure extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function call(method, path, body) {
  const init = { method, credentials: 'same-origin', headers: {} };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiFailure(0, 'network', t.noConnection);
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiFailure(res.status, data?.error?.code ?? 'internal', data?.error?.message ?? t.httpError(res.status));
  return data;
}

const base = '/v1/calendar';

export const api = {
  now: () => call('GET', '/v1/availability/now'),
  blocks: () => call('GET', `${base}/blocks`),
  occurrences: (from, to) => call('GET', `${base}/occurrences?from=${from}&to=${to}`),
  createBlock: (body) => call('POST', `${base}/blocks`, body),
  updateBlock: (id, body) => call('PATCH', `${base}/blocks/${id}`, body),
  deleteBlock: (id) => call('DELETE', `${base}/blocks/${id}`),
  overrideOccurrence: (id, date, body) => call('PUT', `${base}/blocks/${id}/occurrences/${date}`, body),
  skipOccurrence: (id, date) => call('DELETE', `${base}/blocks/${id}/occurrences/${date}`),
  restoreOccurrence: (id, date) => call('DELETE', `${base}/blocks/${id}/occurrences/${date}/exception`),
  settings: () => call('GET', `${base}/settings`),
  saveSettings: (body) => call('PUT', `${base}/settings`, body),
  quick: () => call('GET', `${base}/quick-status`),
  setQuick: (body) => call('POST', `${base}/quick-status`, body),
  endQuick: () => call('DELETE', `${base}/quick-status`),
  suggestions: () => call('GET', `${base}/suggestions`),
  acceptSuggestion: (id) => call('POST', `${base}/suggestions/${id}/accept`, {}),
  dismissSuggestion: (id) => call('POST', `${base}/suggestions/${id}/dismiss`, {}),
  decisions: () => call('GET', `${base}/decisions?limit=20`),
};
