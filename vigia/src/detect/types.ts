import type { Incident, Tier } from "../contracts.js";

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

export interface Logger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

export type SignalSource = "docker" | "systemd" | "kuma" | "webhook";
export type ResourceKind = "container" | "unit" | "url" | "external";

/** What a source reports, before any triage. */
export interface Signal {
  source: SignalSource;
  /**
   * `notice` carries a fact with nothing to re-check, like a certificate about to expire.
   * `stopped` means someone stopped it on purpose (`docker stop`): not a fall, and not a recovery.
   */
  state: "down" | "up" | "notice" | "stopped";
  kind: ResourceKind;
  resource: string;
  url?: string;
  detail: string;
  at: number;
  /** A restart loop: the container may look fine at recheck time, so the flap filter must not drop it. */
  loop?: boolean;
  oom?: boolean;
}

export interface SourceHealth {
  name: string;
  ok: boolean;
  detail: string;
}

export interface Source {
  start(emit: (signal: Signal) => void): void;
  stop(): Promise<void> | void;
  health(): SourceHealth;
}

export interface ResourceRef {
  kind: ResourceKind;
  resource: string;
  url?: string;
}

export interface ResourceState {
  /** `gone` means deliberately removed; `unknown` means only the reporting source can tell. */
  status: "up" | "down" | "gone" | "unknown";
  summary: string;
  restartCount?: number;
  oomKilled?: boolean;
  exitCode?: number;
  health?: string;
  result?: string;
}

export interface HostFacts {
  disks: Array<{ path: string; usedPct: number }>;
  memAvailablePct: number;
  load1: number;
  cpus: number;
  oomLines: string[];
}

export interface WanFacts {
  ok: boolean;
  detail: string;
}

export interface TunnelFacts {
  name: string;
  up: boolean;
  summary: string;
}

/** Everything triage asks the outside world. Read-only by contract. */
export interface Probes {
  resource(ref: ResourceRef): Promise<ResourceState>;
  logs(ref: ResourceRef): Promise<string[]>;
  host(): Promise<HostFacts>;
  wan(): Promise<WanFacts>;
  tunnels(): Promise<TunnelFacts[]>;
  /** Whether a URL or host:port answers. */
  reach(target: string): Promise<boolean>;
}

export interface Confirmed {
  ref: ResourceRef;
  signals: Signal[];
  state: ResourceState;
  firstAt: number;
}

export interface IncidentDraft {
  service: string;
  tier: Tier;
  startedAt: number;
  cause: string;
  evidence: string[];
  affected: string[];
  resources: TrackedResource[];
  mass: boolean;
}

export interface TrackedResource extends ResourceRef {
  /** Since when it has been settled: back up, removed, or stopped by hand. */
  upSince: number | null;
  /** Time it must stay up before the incident closes. */
  stableMs: number;
  /** Someone stopped it on purpose while the incident was open; a later start clears it. */
  stoppedAt?: number | null;
  /** What the last re-probe saw: settled does not always mean working again. */
  settled?: "up" | "gone" | "stopped";
}

/** How an incident ended. Only `recovered` and `repaired` mean the service works again. */
export type Outcome = "recovered" | "repaired" | "removed" | "stopped" | "manual";

export type IncidentState = "open" | "closed" | "merged";
export type ToldChannel = "call" | "message" | "email";

export interface IncidentRecord extends Incident {
  state: IncidentState;
  closedAt: number | null;
  lastSignalAt: number;
  occurrences: number;
  recurrences: number;
  resources: TrackedResource[];
  mass: boolean;
  resolution: string | null;
  mergedInto: string | null;
  told: ToldChannel[];
  /** A "resolved" notice is owed: the user heard about a failure and not yet about its end. */
  recoveryOwed: boolean;
  lastToldAt: number | null;
  recurrenceToldAt: number | null;
  undelivered: boolean;
  nextRetryAt: number | null;
  digestPending: boolean;
  /** Opened because the user asked for something, not because anything fell: a live repair keeps it open. */
  manual?: boolean;
  /** Set on close. Older records have none and read as `recovered`. */
  outcome?: Outcome;
}

export interface IncidentEvent {
  at: number;
  by: string;
  action: string;
  detail: string;
}

export type RepairStatus = "pending" | "running" | "done" | "failed";

export interface RepairRequest {
  id: string;
  incidentId: string;
  requestedAt: number;
  requestedBy: string;
  note: string;
  status: RepairStatus;
}

/** Implemented later by the Claude repair worker; the HTTP API only persists the request until then. */
export interface RepairWorker {
  start(request: RepairRequest, incident: IncidentRecord): Promise<void>;
}
