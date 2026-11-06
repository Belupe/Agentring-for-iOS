import type { Brain } from "../contracts.js";
import type { Bitacora } from "./bitacora.js";
import { m } from "../i18n/index.js";
import { ACTOR, EVENT } from "./events.js";
import { assess, highestTier } from "./triage.js";
import type { Clock, Confirmed, IncidentDraft, IncidentRecord, Logger, Outcome, Probes, ResourceKind, ResourceRef, ResourceState, Signal, TrackedResource } from "./types.js";

export interface Alerts {
  alert(id: string): void;
  recurrence(id: string): void;
  recovered(id: string): void;
  retryUndelivered(now: number): void;
  sendDigest(now: number): void;
}

export interface WatcherOptions {
  recheckMs: number;
  correlationMs: number;
  massThreshold: number;
  massAttachMs: number;
  cooldownMs: number;
  recoveryStableMs: number;
  reprobeMs: number;
  restartWindowMs: number;
  restartThreshold: number;
  lanIp: string;
  hostName: string;
}

interface Pending {
  ref: ResourceRef;
  firstAt: number;
  signals: Signal[];
}

const MAX_PENDING_SIGNALS = 20;
const keyOf = (ref: { kind: string; resource: string }) => `${ref.kind}:${ref.resource}`;
const VIGIA = ACTOR.vigia;

const kindOf = (resource: string): ResourceKind => (/^https?:\/\//.test(resource) ? "url" : resource.endsWith(".service") ? "unit" : "container");

function trackedFrom(draft: IncidentDraft): TrackedResource[] {
  return draft.resources.map((r) => ({ ...r }));
}

/**
 * Failure lifecycle. Timing lives in `tick()`, driven by the clock, so tests move
 * time by hand. A failure waits for the correlation window plus the recheck; open
 * incidents are re-probed until every resource has stayed up for its stable time.
 */
export class Watcher {
  private readonly pending = new Map<string, Pending>();
  private ticking = false;
  private nextReprobeAt = 0;

  constructor(
    private readonly deps: {
      bitacora: Bitacora;
      probes: Probes;
      brain: Brain;
      alerts: Alerts;
      clock: Clock;
      log: Logger;
      options: WatcherOptions;
    },
  ) {}

  private openHolding(ref: { kind: string; resource: string }): IncidentRecord | undefined {
    return this.deps.bitacora.open().find((i) => i.resources.some((r) => keyOf(r) === keyOf(ref)));
  }

  ingest(signal: Signal): void {
    const { bitacora } = this.deps;
    if (signal.state === "notice") {
      bitacora.addNote({ at: signal.at, kind: "notice", resource: signal.resource, text: signal.detail });
      return;
    }
    const held = this.openHolding(signal);
    const key = keyOf(signal);
    if (signal.state === "stopped") {
      // A stop on purpose is neither a fall nor a recovery: a waiting failure is dropped, and an
      // open incident learns that the resource is down because someone wanted it down.
      const waiting = this.pending.delete(key);
      if (held) {
        const now = this.deps.clock.now();
        bitacora.patch(held.id, (i) => {
          const r = i.resources.find((x) => keyOf(x) === key);
          if (r) r.stoppedAt = now;
        });
        bitacora.addEvent(held.id, VIGIA, EVENT.stoppedByHand, `${signal.resource}: ${signal.detail}`, now);
        this.nextReprobeAt = 0;
      }
      if (waiting || held) bitacora.addNote({ at: signal.at, kind: "stop", resource: signal.resource, text: signal.detail });
      return;
    }
    if (signal.state === "up") {
      if (held) {
        bitacora.patch(held.id, (i) => {
          const r = i.resources.find((x) => keyOf(x) === key);
          if (r?.stoppedAt) r.stoppedAt = null;
        });
      }
      if (signal.source === "kuma" || signal.source === "webhook") {
        this.pending.delete(key);
        if (held) {
          bitacora.patch(held.id, (i) => {
            const r = i.resources.find((x) => keyOf(x) === key);
            if (r) r.upSince ??= this.deps.clock.now();
          });
        }
      }
      this.nextReprobeAt = 0;
      return;
    }
    if (held) {
      bitacora.patch(held.id, (i) => {
        i.occurrences += 1;
        i.lastSignalAt = signal.at;
        const r = i.resources.find((x) => keyOf(x) === key);
        if (r) {
          r.upSince = null;
          r.stoppedAt = null;
          delete r.settled;
          if (signal.loop) r.stableMs = Math.max(r.stableMs, this.deps.options.restartWindowMs);
        }
      });
      return;
    }
    const entry = this.pending.get(key);
    if (entry) {
      if (entry.signals.length < MAX_PENDING_SIGNALS) entry.signals.push(signal);
      else if (signal.loop) entry.signals[entry.signals.length - 1] = signal;
    } else {
      const ref: ResourceRef = { kind: signal.kind, resource: signal.resource, ...(signal.url ? { url: signal.url } : {}) };
      this.pending.set(key, { ref, firstAt: this.deps.clock.now(), signals: [signal] });
    }
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.processPending();
      await this.reprobeOpen();
      const now = this.deps.clock.now();
      this.deps.alerts.retryUndelivered(now);
      this.deps.alerts.sendDigest(now);
    } catch (err) {
      this.deps.log.error({ err }, "vigía tick failed");
    } finally {
      this.ticking = false;
    }
  }

  private async probe(ref: ResourceRef): Promise<ResourceState> {
    try {
      return await this.deps.probes.resource(ref);
    } catch (err) {
      return { status: "unknown", summary: m().watcher.couldNotCheck((err as Error).message) };
    }
  }

  private async processPending(): Promise<void> {
    const { correlationMs, recheckMs } = this.deps.options;
    const now = this.deps.clock.now();
    const items = [...this.pending.entries()].sort((a, b) => a[1].firstAt - b[1].firstAt);
    while (items.length > 0) {
      const first = items[0]![1];
      if (now < first.firstAt + correlationMs + recheckMs) return;
      const cluster = items.filter(([, p]) => p.firstAt <= first.firstAt + correlationMs);
      items.splice(0, cluster.length);
      for (const [key] of cluster) this.pending.delete(key);
      await this.processCluster(cluster.map(([, p]) => p));
    }
  }

  private async processCluster(cluster: Pending[]): Promise<void> {
    const { bitacora, clock, brain, probes, options } = this.deps;
    const confirmed: Confirmed[] = [];
    for (const p of cluster) {
      const state = await this.probe(p.ref);
      if (await this.isOneShot(p)) {
        bitacora.addNote({ at: clock.now(), kind: "stop", resource: p.ref.resource, text: m().watcher.oneShot(p.signals[0]?.detail ?? m().watcher.stopped) });
        continue;
      }
      const recovered = state.status === "up" || state.status === "gone";
      if (recovered && !p.signals.some((s) => s.loop) && !this.isRepeatFlap(p, state)) {
        const kind = state.status === "gone" ? "stop" : "flap";
        const text = m().watcher.flap(p.signals[0]?.detail ?? m().watcher.down, Math.round((clock.now() - p.firstAt) / 1000), state.summary);
        bitacora.addNote({ at: clock.now(), kind, resource: p.ref.resource, text });
        continue;
      }
      confirmed.push({ ref: p.ref, signals: p.signals, state, firstAt: p.firstAt });
    }
    if (confirmed.length === 0) return;
    const drafts = await assess(confirmed, { brain, probes, options });
    for (const draft of drafts) await this.settle(draft);
  }

  /** Units stay out of this: a backup timer's unit is idle too, and its failure matters. */
  private async isOneShot(p: Pending): Promise<boolean> {
    if (p.ref.kind !== "container") return false;
    try {
      return (await this.deps.brain.ownerOf(p.ref.resource))?.monitored === false;
    } catch {
      return false;
    }
  }

  /** Short falls that keep coming are a loop, even if each one passes its recheck. */
  private isRepeatFlap(p: Pending, state: ResourceState): boolean {
    const { bitacora, clock, options } = this.deps;
    if (state.status !== "up") return false;
    const earlier = bitacora.notes(clock.now() - options.restartWindowMs, "flap").filter((n) => n.resource === p.ref.resource).length;
    if (earlier + 1 < options.restartThreshold) return false;
    p.signals.push({ ...p.signals[0]!, loop: true, detail: m().watcher.repeatFlaps(earlier + 1) });
    return true;
  }

  private async impactNames(service: string): Promise<Set<string>> {
    try {
      return new Set((await this.deps.brain.impactOf(service)).map((s) => s.name));
    } catch {
      return new Set();
    }
  }

  /** Decides what a confirmed failure means given what is already open or just closed. */
  private async settle(draft: IncidentDraft): Promise<void> {
    const { bitacora, clock, options } = this.deps;
    const now = clock.now();
    const open = bitacora.open();

    for (const o of open) {
      const coveredBy =
        o.service === draft.service ||
        (await this.impactNames(o.service)).has(draft.service) ||
        (o.mass && now - o.startedAt <= options.massAttachMs);
      if (coveredBy) return this.attach(o, draft);
    }

    const impact = await this.impactNames(draft.service);
    const absorbed = open.filter((o) => impact.has(o.service));

    const recent = bitacora.recentClosed(draft.service, now - options.cooldownMs);
    const incident = recent ? this.reopen(recent, draft) : this.create(draft);

    for (const o of absorbed) {
      bitacora.patch(o.id, (i) => {
        i.state = "merged";
        i.mergedInto = incident.id;
        i.closedAt = now;
        i.resolution = m().watcher.mergedResolution(incident.id, draft.service);
        i.recoveryOwed = false;
      });
      bitacora.patch(incident.id, (i) => {
        for (const r of o.resources) if (!i.resources.some((x) => keyOf(x) === keyOf(r))) i.resources.push(r);
        i.affected = [...new Set([...i.affected, o.service])];
      });
      bitacora.addEvent(o.id, VIGIA, EVENT.mergedInto, m().watcher.rootCause(draft.service), now);
    }
  }

  private attach(o: IncidentRecord, draft: IncidentDraft): void {
    const { bitacora, clock, alerts } = this.deps;
    const tier = highestTier([o.tier, draft.tier]);
    bitacora.patch(o.id, (i) => {
      i.occurrences += 1;
      i.lastSignalAt = clock.now();
      i.tier = tier;
      i.affected = [...new Set([...i.affected, draft.service, ...draft.affected])];
      for (const r of trackedFrom(draft)) if (!i.resources.some((x) => keyOf(x) === keyOf(r))) i.resources.push(r);
      i.evidence = [...i.evidence, m().watcher.alsoDown(draft.service, draft.cause)].slice(0, 60);
    });
    bitacora.addEvent(o.id, VIGIA, EVENT.serviceJoined, m().watcher.joins(draft.service), clock.now());
    // A minor incident that now takes down something critical has to reach the user at the new level.
    if (tier !== o.tier) alerts.alert(o.id);
  }

  private create(draft: IncidentDraft): IncidentRecord {
    const { clock, alerts } = this.deps;
    const incident = this.record(draft, false, VIGIA, clock.now());
    alerts.alert(incident.id);
    return incident;
  }

  private record(draft: IncidentDraft, manual: boolean, by: string, now: number): IncidentRecord {
    const { bitacora } = this.deps;
    const incident = bitacora.create({
      service: draft.service,
      tier: draft.tier,
      startedAt: draft.startedAt,
      cause: draft.cause,
      evidence: draft.evidence,
      affected: draft.affected,
      state: "open",
      closedAt: null,
      lastSignalAt: now,
      occurrences: 1,
      recurrences: 0,
      resources: trackedFrom(draft),
      mass: draft.mass,
      resolution: null,
      mergedInto: null,
      told: [],
      recoveryOwed: false,
      lastToldAt: null,
      recurrenceToldAt: null,
      undelivered: false,
      nextRetryAt: null,
      digestPending: false,
      ...(manual ? { manual } : {}),
    });
    bitacora.addEvent(incident.id, by, EVENT.incidentOpened, draft.cause, now);
    return incident;
  }

  /**
   * The user asked for work on a service that isn't failing. Only opens the incident a repair
   * hangs from: the request still goes through /repair, so admission, budget, guard and approvals
   * are the same ones. The tier comes from the Brain and nobody is alerted: they just asked.
   */
  async openManual(name: string, note: string, by: string): Promise<{ incident: IncidentRecord; created: boolean } | "no_resources" | undefined> {
    const { bitacora, brain, clock, options } = this.deps;
    const info = await brain.service(name);
    if (!info) return undefined;
    const open = bitacora.open().find((i) => i.service === info.name || i.affected.includes(info.name));
    if (open) return { incident: open, created: false };
    if (info.resources.length === 0) return "no_resources";
    const now = clock.now();
    const affected = (await brain.impactOf(info.name)).map((s) => s.name);
    const resources = info.resources.map((resource) => ({ kind: kindOf(resource), resource, upSince: null, stableMs: options.recoveryStableMs }));
    const cause = m().watcher.manualCause(note);
    const draft = { service: info.name, tier: info.tier, startedAt: now, cause, evidence: [], affected, resources, mass: false };
    return { incident: this.record(draft, true, by, now), created: true };
  }

  /** Cooldown: same record, no second call. The user hears once that it fell again, then silence. */
  private reopen(recent: IncidentRecord, draft: IncidentDraft): IncidentRecord {
    const { bitacora, clock, alerts, options } = this.deps;
    const now = clock.now();
    const alreadyWarned = recent.recurrenceToldAt !== null && now - recent.recurrenceToldAt < options.cooldownMs;
    const incident = bitacora.patch(recent.id, (i) => {
      i.state = "open";
      i.closedAt = null;
      i.resolution = null;
      i.lastSignalAt = now;
      i.recurrences += 1;
      i.occurrences += 1;
      i.tier = highestTier([i.tier, draft.tier]);
      i.cause = draft.cause;
      i.evidence = draft.evidence;
      i.affected = [...new Set([...i.affected, ...draft.affected])];
      i.resources = trackedFrom(draft);
      if (!alreadyWarned && i.told.length > 0) i.recurrenceToldAt = now;
      if (i.told.length === 0) i.digestPending = true;
    });
    bitacora.addEvent(incident.id, VIGIA, EVENT.fellAgain, m().watcher.relapse(incident.recurrences), now);
    if (!alreadyWarned && incident.told.length > 0) alerts.recurrence(incident.id);
    return incident;
  }

  private async reprobeOpen(): Promise<void> {
    const { bitacora, clock, options } = this.deps;
    const now = clock.now();
    if (now < this.nextReprobeAt) return;
    this.nextReprobeAt = now + options.reprobeMs;
    for (const incident of bitacora.open()) {
      const states = new Map<string, ResourceState>();
      for (const r of incident.resources) states.set(keyOf(r), await this.probe(r));
      const after = bitacora.patch(incident.id, (i) => {
        for (const r of i.resources) {
          const status = states.get(keyOf(r))?.status;
          const settled = status === "up" ? "up" : status === "gone" ? "gone" : status === "down" && r.stoppedAt ? "stopped" : undefined;
          if (settled) {
            if (r.settled && r.settled !== settled) r.upSince = now;
            r.upSince ??= now;
            r.settled = settled;
          } else if (status === "down") {
            r.upSince = null;
            delete r.settled;
          }
        }
      });
      const stable = after.resources.every((r) => r.upSince !== null && now - r.upSince >= r.stableMs);
      const working = after.manual && bitacora.repairs(after.id).some((r) => r.status === "pending" || r.status === "running");
      if (stable && !working) await this.close(after);
    }
  }

  private async close(incident: IncidentRecord): Promise<void> {
    const { bitacora, brain, clock, alerts, log } = this.deps;
    const now = clock.now();
    const minutes = Math.max(1, Math.round((now - incident.startedAt) / 60_000));
    const { outcome, resolution } = this.resolution(incident, minutes);
    bitacora.patch(incident.id, (i) => {
      i.state = "closed";
      i.closedAt = now;
      i.resolution = resolution;
      i.outcome = outcome;
    });
    bitacora.addEvent(incident.id, VIGIA, EVENT.incidentClosed, resolution, now);
    const day = new Date(now).toISOString().slice(0, 10);
    try {
      await brain.remember(incident.service, m().watcher.brainNote(day, incident.id, minutes, incident.cause, resolution));
    } catch (err) {
      // A removed service may already be gone from the Cerebro too: nothing to worry about then.
      const forgotten = outcome === "removed" && /^Unknown node/.test((err as Error).message);
      if (forgotten) log.info({ service: incident.service }, "removed service is not in the brain; not recorded");
      else log.warn({ err, service: incident.service }, "could not record the incident in the brain");
    }
    alerts.recovered(incident.id);
  }

  /**
   * "Recovered" only when it works again: a removed or hand-stopped resource closes the incident
   * without having recovered. This text goes to the incident log, the Cerebro and the voice AI.
   */
  private resolution(incident: IncidentRecord, minutes: number): { outcome: Outcome; resolution: string } {
    const t = m().watcher;
    const listOf = m().list;
    const repairs = this.deps.bitacora.repairs(incident.id);
    if (repairs.some((r) => r.status === "done")) return { outcome: "repaired", resolution: t.repairedBy(minutes) };
    if (incident.manual) return { outcome: "manual", resolution: t.manualDone(minutes) };
    const named = (state: TrackedResource["settled"]) => incident.resources.filter((r) => r.settled === state).map((r) => r.resource);
    const [stopped, gone, up] = [named("stopped"), named("gone"), named("up")];
    if (stopped.length > 0 || gone.length > 0) {
      const parts = [
        ...(stopped.length > 0 ? [t.stoppedByHand(listOf(stopped), stopped.length)] : []),
        ...(gone.length > 0 ? [t.removed(listOf(gone), gone.length)] : []),
      ];
      const back = up.length > 0 ? t.backUp(listOf(up), up.length) : "";
      return { outcome: stopped.length > 0 ? "stopped" : "removed", resolution: t.settled(listOf(parts), minutes, back) };
    }
    if (repairs.length > 0) return { outcome: "recovered", resolution: t.recoveredUnconfirmed(minutes) };
    return { outcome: "recovered", resolution: t.recoveredAlone(minutes) };
  }
}
