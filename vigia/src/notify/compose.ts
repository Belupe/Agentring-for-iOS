import type { NotifyRule } from "../contracts.js";
import type { IncidentRecord } from "../detect/types.js";
import { m } from "../i18n/index.js";

const REASON_MAX = 160;

function firstSentence(text: string): string {
  const m = /^.+?[.!?](?=\s|$)/s.exec(text);
  return (m?.[0] ?? text).trim();
}

/** The first sentence the voice AI will read, and what the phone shows while ringing. */
export function callReason(i: IncidentRecord): string {
  const text = firstSentence(i.cause);
  return text.length > REASON_MAX ? `${text.slice(0, REASON_MAX - 1)}…` : text;
}

function affectedLine(i: IncidentRecord): string[] {
  const others = i.affected.filter((a) => a !== i.service);
  return others.length > 0 ? [m().notify.affected(others.join(", "))] : [];
}

const repairHint = (i: IncidentRecord) => m().notify.incidentRef(i.id);

/** Removed or stopped by hand: the incident is over, but the service is not working again. */
const closedWithoutRecovery = (i: IncidentRecord) => i.outcome === "removed" || i.outcome === "stopped";

export function alertMessage(i: IncidentRecord, rule: NotifyRule | undefined): string {
  const t = m().notify;
  if (i.state !== "open") {
    return [t.whileAway(i.service, closedWithoutRecovery(i)), i.cause, i.resolution ?? "", repairHint(i)].filter(Boolean).join("\n");
  }
  const lines = [`${i.tier}: ${i.cause}`, ...affectedLine(i), repairHint(i)];
  if (rule === "do_not_disturb" && i.tier === "P1") lines.push(t.callMeWhenYouCan(i.service));
  return lines.join("\n");
}

export function missedCallMessage(i: IncidentRecord, outcome: "missed" | "declined" | "failed" | "answered"): string {
  return `${m().notify.callIntro[outcome]}\n${alertMessage(i, undefined)}`;
}

export function recurrenceMessage(i: IncidentRecord): string {
  return m().notify.recurrence(i.service, i.recurrences, i.cause);
}

export function recoveredMessage(i: IncidentRecord): string {
  const t = m().notify;
  if (closedWithoutRecovery(i)) return t.closedWithoutRecovery(i.resolution ?? t.noLongerRunning(i.service));
  return t.recovered(i.service, i.resolution ?? "");
}

function recoveredSubject(i: IncidentRecord): string {
  const t = m().notify;
  if (i.outcome === "removed") return t.subjectRemoved(i.service);
  if (i.outcome === "stopped") return t.subjectStopped(i.service);
  return t.subjectResolved(i.service);
}

export function alertEmail(i: IncidentRecord, timeZone: string): { subject: string; body: string } {
  const t = m().notify;
  const since = new Date(i.startedAt).toLocaleString(m().locale, { timeZone, dateStyle: "short", timeStyle: "short" });
  const state = i.state === "open" ? "open" : closedWithoutRecovery(i) ? "closed" : "resolved";
  return {
    subject: t.alertSubject(i.tier, i.service, state),
    body: [
      i.cause,
      "",
      t.since(since),
      ...affectedLine(i),
      ...(i.resolution ? [t.resolution(i.resolution)] : []),
      "",
      t.evidence,
      ...i.evidence.map((e) => `- ${e}`),
      "",
      repairHint(i),
    ].join("\n"),
  };
}

export function recoveredEmail(i: IncidentRecord): { subject: string; body: string } {
  return { subject: recoveredSubject(i), body: `${recoveredMessage(i)}\n\n${i.cause}\n\n${repairHint(i)}` };
}
