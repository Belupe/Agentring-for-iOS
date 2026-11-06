import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Availability, AvailabilityDecision, Brain, Channel, Notifier, ServiceInfo, Tier } from "../src/contracts.js";
import { Bitacora } from "../src/detect/bitacora.js";
import type { Clock, HostFacts, Probes, ResourceRef, ResourceState, Signal, TunnelFacts, WanFacts } from "../src/detect/types.js";
import { Watcher, type WatcherOptions } from "../src/detect/watcher.js";
import { Dispatcher } from "../src/notify/dispatch.js";

export class FakeClock implements Clock {
  constructor(public ms = Date.UTC(2026, 9, 31, 10, 0, 0)) {}
  now = () => this.ms;
  advance(ms: number) {
    this.ms += ms;
  }
}

export class FakeBrain implements Brain {
  readonly services = new Map<string, ServiceInfo>();
  readonly remembered: Array<{ name: string; fact: string }> = [];

  add(name: string, tier: Tier, resources: string[], dependsOn: string[] = []): this {
    this.services.set(name, { name, kind: "service", tier, resources, dependsOn, notes: [] });
    return this;
  }
  async service(name: string) {
    return this.services.get(name);
  }
  async ownerOf(resource: string) {
    return [...this.services.values()].find((s) => s.resources.includes(resource));
  }
  async impactOf(name: string) {
    const seen = new Set<string>([name]);
    const out: ServiceInfo[] = [];
    let grew = true;
    while (grew) {
      grew = false;
      for (const s of this.services.values()) {
        if (!seen.has(s.name) && s.dependsOn.some((d) => seen.has(d))) {
          seen.add(s.name);
          out.push(s);
          grew = true;
        }
      }
    }
    return out;
  }
  async search() {
    return [];
  }
  async remember(name: string, fact: string) {
    this.remembered.push({ name, fact });
  }
}

export class FakeAvailability implements Availability {
  readonly records: string[] = [];
  channels: Partial<Record<Tier, Channel[]>> = { P1: ["call"], P2: ["message", "email"], P3: ["daily_digest"] };
  rule: AvailabilityDecision["rule"] = "normal";
  decide(tier: Tier): AvailabilityDecision {
    return { rule: this.rule, channels: this.channels[tier] ?? [] };
  }
  record(outcome: string) {
    this.records.push(outcome);
  }
}

export class FakeNotifier implements Notifier {
  readonly calls: Array<{ reason: string; urgent: boolean }> = [];
  readonly messages: string[] = [];
  readonly emails: Array<{ subject: string; body: string }> = [];
  outcome: "answered" | "missed" | "declined" | "failed" = "missed";
  messageFails = false;
  emailFails = false;

  async call(reason: string, urgent: boolean) {
    this.calls.push({ reason, urgent });
    return this.outcome;
  }
  async message(text: string) {
    if (this.messageFails) throw new Error("relay down");
    this.messages.push(text);
  }
  async email(subject: string, body: string) {
    if (this.emailFails) throw new Error("smtp down");
    this.emails.push({ subject, body });
  }
}

export class FakeProbes implements Probes {
  readonly states = new Map<string, ResourceState>();
  readonly reachable = new Map<string, boolean>();
  logLines: string[] = [];
  hostFacts: HostFacts = { disks: [{ path: "/", usedPct: 40 }], memAvailablePct: 60, load1: 1, cpus: 8, oomLines: [] };
  wanFacts: WanFacts = { ok: true, detail: "salida a internet correcta" };
  tunnelFacts: TunnelFacts[] = [{ name: "cloudflared-git", up: true, summary: "Up 4 days" }];

  set(resource: string, status: ResourceState["status"], extra: Partial<ResourceState> = {}) {
    this.states.set(resource, { status, summary: status === "up" ? "running" : "exited, code 1", ...extra });
  }
  async resource(ref: ResourceRef) {
    return this.states.get(ref.resource) ?? { status: "unknown" as const, summary: "no data" };
  }
  async logs() {
    return this.logLines;
  }
  async host() {
    return this.hostFacts;
  }
  async wan() {
    return this.wanFacts;
  }
  async tunnels() {
    return this.tunnelFacts;
  }
  async reach(target: string) {
    return this.reachable.get(target) ?? false;
  }
}

export const quietLog = { info: () => undefined, warn: () => undefined, error: () => undefined };

export const OPTIONS: WatcherOptions = {
  recheckMs: 70_000,
  correlationMs: 20_000,
  massThreshold: 4,
  massAttachMs: 600_000,
  cooldownMs: 1_800_000,
  recoveryStableMs: 120_000,
  reprobeMs: 30_000,
  restartWindowMs: 600_000,
  restartThreshold: 3,
  lanIp: "192.168.1.10",
  hostName: "server",
};

export const WAIT = OPTIONS.recheckMs + OPTIONS.correlationMs;

export function down(resource: string, extra: Partial<Signal> = {}): Signal {
  return { source: "docker", state: "down", kind: "container", resource, detail: "die, code 1", at: 0, ...extra };
}

export function harness(options: Partial<WatcherOptions> = {}, voiceAi = false, callsEnabled = true) {
  const dir = mkdtempSync(join(tmpdir(), "vigia-test-"));
  const clock = new FakeClock();
  const brain = new FakeBrain();
  const availability = new FakeAvailability();
  const notifier = new FakeNotifier();
  const probes = new FakeProbes();
  const bitacora = new Bitacora(dir);
  const dispatcher = new Dispatcher({
    notifier,
    availability,
    bitacora,
    clock,
    log: quietLog,
    options: { voiceAi, retryMs: 300_000, timeZone: "Europe/Madrid", digestHour: 8, callsEnabled },
  });
  const watcher = new Watcher({ bitacora, probes, brain, alerts: dispatcher, clock, log: quietLog, options: { ...OPTIONS, ...options } });
  /** Moves time and runs what falls due, including queued notifications. */
  const step = async (ms = 0) => {
    clock.advance(ms);
    await watcher.tick();
    await dispatcher.idle();
  };
  /** Walks the clock in reprobe steps so recovery sees the resource stay up. */
  const run = async (ms: number) => {
    for (let t = 0; t < ms; t += OPTIONS.reprobeMs) await step(OPTIONS.reprobeMs);
  };
  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    bitacora.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, clock, brain, availability, notifier, probes, bitacora, dispatcher, watcher, step, run, cleanup };
}
