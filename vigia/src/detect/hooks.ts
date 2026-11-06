import { scrubLine } from "./scrub.js";
import type { Signal } from "./types.js";
import { m } from "../i18n/index.js";

const KUMA_DOWN = 0;
const KUMA_UP = 1;

interface KumaPayload {
  heartbeat?: { status?: number; msg?: string; time?: string } | null;
  monitor?: { name?: string; url?: string | null; type?: string; hostname?: string | null } | null;
  msg?: string;
}

/**
 * Kuma's webhook body is `{heartbeat, monitor, msg}`. Only down and up heartbeats
 * count: PENDING (2) and MAINTENANCE (3) are its own business, and the "test"
 * button sends both objects as null. With `heartbeat: null` and a monitor it is an
 * expiry warning (certificate, domain).
 */
export function parseKuma(body: unknown, now: number): Signal | undefined {
  const { heartbeat, monitor, msg } = (body ?? {}) as KumaPayload;
  if (!monitor?.name) return undefined;
  const resource = monitor.name;
  const detail = scrubLine(heartbeat?.msg || msg || "");
  const url = monitor.url && /^https?:\/\//.test(monitor.url) ? monitor.url : undefined;
  // A keyword or JSON monitor can fail with HTTP 200: its URL names the service but can't re-check it.
  const kind = url && monitor.type === "http" ? "url" : "external";
  const base = { source: "kuma", resource, kind, at: now, ...(url ? { url } : {}) } as const;
  if (!heartbeat) return { ...base, state: "notice", detail: detail || m().sources.kumaNotice };
  if (heartbeat.status === KUMA_DOWN) return { ...base, state: "down", detail: `Kuma: ${detail}` };
  if (heartbeat.status === KUMA_UP) return { ...base, state: "up", detail: `Kuma: ${detail}` };
  return undefined;
}

interface GrafanaAlert {
  status?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
}

interface GenericPayload {
  resource?: string;
  status?: string;
  message?: string;
  alerts?: GrafanaAlert[];
}

const STATE: Record<string, Signal["state"]> = { down: "down", firing: "down", up: "up", resolved: "up" };

/** `{resource, status, message}`, or Grafana's alerting webhook with one signal per alert. */
export function parseGeneric(body: unknown, now: number): Signal[] {
  const payload = (body ?? {}) as GenericPayload;
  const make = (resource: string | undefined, status: string | undefined, detail: string | undefined): Signal[] => {
    const state = STATE[status ?? ""];
    if (!resource || !state) return [];
    return [{ source: "webhook", state, kind: "external", resource, detail: scrubLine(detail ?? status ?? ""), at: now }];
  };
  if (Array.isArray(payload.alerts)) {
    return payload.alerts.flatMap((a) =>
      make(
        a.labels?.service ?? a.labels?.instance ?? a.labels?.alertname,
        a.status,
        a.annotations?.summary ?? a.annotations?.description ?? a.labels?.alertname,
      ),
    );
  }
  return make(payload.resource, payload.status, payload.message);
}
