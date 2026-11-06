import type { Availability, Notifier } from "../contracts.js";
import type { IncidentRecord, Logger } from "../detect/types.js";
import { m } from "../i18n/index.js";
import { money, savedPct, type Tally } from "./pricing.js";
import type { SessionEnd } from "./session.js";
import type { Outcome } from "./store.js";

/** What changes the server. Claude's own words don't decide what goes in this list. */
const MUTATING = /^(edit_config|restart_container|restart_unit|compose_up|set_env_var)\b/;

/** Decided by the code: the call reads this out, so nothing Claude wrote goes in it. */
function subject(outcome: Outcome, service: string): string {
  return `${m().report.subject[outcome]}: ${service}`;
}

const section = (heading: string, text: string | undefined) => (text ? [heading, text, ""] : []);

const bulleted = (heading: string, items: string[]) => (items.length > 0 ? [heading, ...items.map((i) => `- ${i}`), ""] : []);

export function composeReport(end: SessionEnd, incident: IncidentRecord, cost: Tally): { subject: string; body: string } {
  const t = m().report;
  const body = [
    t.headline[end.outcome],
    "",
    ...section(t.detail, end.detail),
    ...section(t.claudeSummary, end.title),
    ...section(t.found, end.found),
    ...section(t.changed, end.changed),
    ...section(t.verified, end.verified),
    ...section(t.probes, end.probes),
    ...bulleted(t.executed, end.actions.filter((a) => MUTATING.test(a))),
    ...(end.outcome === "repaired" ? [] : bulleted(t.allDone, end.actions)),
    ...(end.outcome === "repaired" ? [] : bulleted(t.notes, end.notes)),
    t.cost(money(cost.usd), money(cost.uncachedUsd), savedPct(cost), cost.inputTokens, cost.cacheWriteTokens, cost.cacheReadTokens, cost.outputTokens),
    m().notify.incidentRef(incident.id),
  ];
  return { subject: subject(end.outcome, incident.service), body: body.join("\n") };
}

/** What the Brain keeps: fixed text and the action log. Claude's words would come back in a later prompt. */
export function memoryLine(end: SessionEnd, incident: IncidentRecord, day: string): string {
  const changes = end.actions.filter((a) => MUTATING.test(a)).map((a) => a.split(" ").slice(0, 2).join(" "));
  return m().report.memoryLine(day, incident.id, end.outcome, changes.join("; "));
}

/**
 * The call first, unless the calendar or VIGIA_CALLS_ENABLED forbids it, in which case a message
 * goes instead. The email is sent by the caller, always, so it isn't lost with the call.
 */
export async function tellUser(
  deps: { notifier: Notifier; availability: Availability; voiceAi: boolean; callsEnabled?: boolean; now(): number; log: Logger },
  incident: IncidentRecord,
  report: { subject: string; body: string },
): Promise<void> {
  const { notifier, availability, voiceAi, log } = deps;
  const message = `${report.subject}\n${report.body}`;
  let channels: string[];
  try {
    channels = availability.decide(incident.tier, new Date(deps.now())).channels;
  } catch (err) {
    log.warn({ err }, "calendar unavailable, reporting in writing");
    channels = [];
  }
  let heard = false;
  if (channels.includes("call") && deps.callsEnabled !== false) {
    try {
      const outcome = await notifier.call(report.subject, incident.tier === "P1");
      if (outcome !== "failed") availability.record(outcome, new Date(deps.now()));
      heard = outcome === "answered" && voiceAi;
    } catch (err) {
      log.warn({ err }, "report call failed");
    }
  }
  if (heard) return;
  await notifier.message(message).catch((err: unknown) => log.warn({ err }, "report message failed"));
}
