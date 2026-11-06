import type { Availability, AvailabilityDecision, Notifier } from "../contracts.js";
import type { Bitacora, Note } from "../detect/bitacora.js";
import type { Clock, IncidentRecord, Logger, ToldChannel } from "../detect/types.js";
import type { Alerts } from "../detect/watcher.js";
import { ACTOR, EVENT } from "../detect/events.js";
import { m } from "../i18n/index.js";
import { alertEmail, alertMessage, callReason, missedCallMessage, recoveredEmail, recoveredMessage, recurrenceMessage } from "./compose.js";

export interface DispatcherOptions {
  voiceAi: boolean;
  retryMs: number;
  timeZone: string;
  digestHour: number;
  /** False: never ring, and write instead. Absent counts as true. */
  callsEnabled?: boolean;
}

function localParts(ms: number, timeZone: string): { date: string; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(ms);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")), minute: Number(get("minute")) };
}

/**
 * Serial queue: the relay rings one call at a time, and a ringing call holds its
 * turn for up to the ring timeout. The watcher's tick never waits for it.
 */
export class Dispatcher implements Alerts {
  private queue: Promise<void> = Promise.resolve();
  private digestBusy = false;
  private digestRetryAt = 0;

  constructor(
    private readonly deps: {
      notifier: Notifier;
      availability: Availability;
      bitacora: Bitacora;
      clock: Clock;
      log: Logger;
      options: DispatcherOptions;
    },
  ) {}

  private enqueue(job: () => Promise<void>): void {
    this.queue = this.queue.then(job).catch((err: unknown) => this.deps.log.error({ err }, "notification job failed"));
  }

  idle(): Promise<void> {
    return this.queue;
  }

  private note(id: string, action: string, detail = ""): void {
    this.deps.bitacora.addEvent(id, ACTOR.vigia, action, detail, this.deps.clock.now());
  }

  private told(id: string, channel: ToldChannel): void {
    this.deps.bitacora.patch(id, (i) => {
      if (!i.told.includes(channel)) i.told.push(channel);
      i.recoveryOwed = i.state === "open";
      i.lastToldAt = this.deps.clock.now();
      i.undelivered = false;
      i.nextRetryAt = null;
    });
  }

  private async sendMessage(i: IncidentRecord, text: string): Promise<boolean> {
    try {
      await this.deps.notifier.message(text);
      this.told(i.id, "message");
      this.note(i.id, EVENT.messageSent);
      return true;
    } catch (err) {
      this.note(i.id, EVENT.messageFailed, (err as Error).message);
      return false;
    }
  }

  private async sendEmail(i: IncidentRecord, subject: string, body: string): Promise<boolean> {
    try {
      await this.deps.notifier.email(subject, body);
      this.told(i.id, "email");
      this.note(i.id, EVENT.emailSent, subject);
      return true;
    } catch (err) {
      this.note(i.id, EVENT.emailFailed, (err as Error).message);
      return false;
    }
  }

  /** Message and email back each other up: the relay can be what fell, or the internet. */
  private async writeToUser(i: IncidentRecord, wantMessage: boolean, wantEmail: boolean, text: string): Promise<boolean> {
    const mail = alertEmail(i, this.deps.options.timeZone);
    const messaged = wantMessage && (await this.sendMessage(i, text));
    const emailed = (wantEmail || (wantMessage && !messaged)) && (await this.sendEmail(i, mail.subject, mail.body));
    const fallback = wantEmail && !emailed && !wantMessage && (await this.sendMessage(i, text));
    return messaged || emailed || fallback;
  }

  private async placeCall(i: IncidentRecord): Promise<void> {
    const { notifier, availability, clock, options } = this.deps;
    const outcome = await notifier.call(callReason(i), i.tier === "P1");
    const at = new Date(clock.now());
    // `failed` says the relay broke, not that the user was away; it must not skew the statistics.
    if (outcome !== "failed") availability.record(outcome, at);
    this.note(i.id, EVENT.call, outcome);
    if (outcome === "answered") this.told(i.id, "call");
    if (outcome === "answered" && options.voiceAi) return;
    const text = missedCallMessage(i, outcome);
    const delivered = await this.writeToUser(i, true, outcome === "failed", text);
    if (!delivered && outcome !== "answered") this.markUndelivered(i.id);
  }

  private markUndelivered(id: string): void {
    this.deps.bitacora.patch(id, (r) => {
      r.undelivered = true;
      r.nextRetryAt = this.deps.clock.now() + this.deps.options.retryMs;
    });
  }

  private async deliver(id: string): Promise<void> {
    const { bitacora, availability, clock } = this.deps;
    const i = bitacora.get(id);
    if (!i) return;
    let decision: AvailabilityDecision;
    try {
      decision = availability.decide(i.tier, new Date(clock.now()));
    } catch (err) {
      // A broken calendar must not silence an alert: write through both channels.
      this.note(id, EVENT.calendarUnavailable, (err as Error).message);
      decision = { rule: "important_only", channels: ["message", "email"] };
    }
    const channels = new Set(decision.channels);
    if (this.deps.options.callsEnabled === false && channels.delete("call")) {
      channels.add("message");
      channels.add("email");
    }
    this.note(id, EVENT.decision, m().digest.decision(decision.rule, decision.blockTitle, decision.channels.join(", ")));

    if (channels.has("daily_digest")) bitacora.patch(id, (r) => (r.digestPending = true));
    const wantMessage = channels.has("message");
    const wantEmail = channels.has("email");
    if (wantMessage || wantEmail) {
      const delivered = await this.writeToUser(i, wantMessage, wantEmail, alertMessage(i, decision.rule));
      if (!delivered && !channels.has("call")) this.markUndelivered(id);
    }
    if (channels.has("call")) await this.placeCall(i);
  }

  alert(id: string): void {
    this.enqueue(() => this.deliver(id));
  }

  recurrence(id: string): void {
    this.enqueue(async () => {
      const i = this.deps.bitacora.get(id);
      if (i) await this.writeToUser(i, true, false, recurrenceMessage(i));
    });
  }

  recovered(id: string): void {
    this.enqueue(async () => {
      const i = this.deps.bitacora.get(id);
      if (!i?.recoveryOwed) return;
      const heardInApp = i.told.includes("message") || i.told.includes("call");
      const mail = recoveredEmail(i);
      if (heardInApp) await this.sendMessage(i, recoveredMessage(i));
      if (i.told.includes("email")) await this.sendEmail(i, mail.subject, mail.body);
      this.deps.bitacora.patch(id, (r) => (r.recoveryOwed = false));
    });
  }

  retryUndelivered(now: number): void {
    for (const i of this.deps.bitacora.undelivered()) {
      if (i.nextRetryAt !== null && now < i.nextRetryAt) continue;
      this.deps.bitacora.patch(i.id, (r) => (r.nextRetryAt = now + this.deps.options.retryMs));
      this.enqueue(async () => {
        const fresh = this.deps.bitacora.get(i.id);
        if (fresh?.undelivered) await this.writeToUser(fresh, true, true, alertMessage(fresh, undefined));
      });
    }
  }

  sendDigest(now: number): void {
    const { bitacora, options } = this.deps;
    const { date, hour, minute } = localParts(now, options.timeZone);
    if (this.digestBusy || now < this.digestRetryAt || hour < options.digestHour || bitacora.getMeta("digest_date") === date) return;
    // Today's slot: what arrives after it waits for tomorrow, or the first P3 of the day would send at once.
    const slot = now - ((hour - options.digestHour) * 60 + minute) * 60_000;
    const incidents = bitacora.digestPending().filter((i) => i.startedAt < slot);
    const notices = bitacora.undigestedNotes().filter((n) => n.at < slot);
    if (incidents.length === 0 && notices.length === 0) return;
    this.digestBusy = true;
    this.enqueue(async () => {
      try {
        const { subject, body, short } = composeDigest(incidents, notices, date);
        let sent = false;
        try {
          await this.deps.notifier.email(subject, body);
          sent = true;
        } catch (err) {
          this.deps.log.warn({ err }, "digest email failed");
        }
        try {
          await this.deps.notifier.message(short);
          sent = true;
        } catch (err) {
          this.deps.log.warn({ err }, "digest message failed");
        }
        if (!sent) {
          this.digestRetryAt = now + options.retryMs;
          return;
        }
        for (const i of incidents) bitacora.patch(i.id, (r) => (r.digestPending = false));
        bitacora.markNotesDigested(slot);
        bitacora.setMeta("digest_date", date);
      } finally {
        this.digestBusy = false;
      }
    });
  }
}

export function composeDigest(incidents: IncidentRecord[], notices: Note[], date: string): { subject: string; body: string; short: string } {
  const t = m().digest;
  const lines = incidents.map((i) => `- ${i.service}: ${i.cause} (${i.state === "open" ? t.stillOpen : (i.resolution ?? t.resolved)})`);
  const noticeLines = notices.map((n) => `- ${n.resource}: ${n.text}`);
  const count = incidents.length + notices.length;
  return {
    subject: t.subject(date, count),
    body: [...(lines.length ? [t.minorIncidents, ...lines, ""] : []), ...(noticeLines.length ? [t.notices, ...noticeLines] : [])].join("\n"),
    short: t.short(count),
  };
}
