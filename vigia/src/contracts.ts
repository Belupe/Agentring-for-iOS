/** Shared interfaces between the vigía modules. Each module owns its folder and implements its part. */

export type Tier = "P1" | "P2" | "P3";

export type NotifyRule = "do_not_disturb" | "important_only" | "normal";

export type Channel = "call" | "message" | "email" | "daily_digest";

/** brain/: the knowledge graph of the infrastructure. */
export interface ServiceInfo {
  name: string;
  kind: string;
  tier: Tier;
  /** Docker containers, systemd units or URLs that belong to it. */
  resources: string[];
  dependsOn: string[];
  notes: string[];
  /** False for one-shot containers and the like, which are expected to sit stopped. */
  monitored?: boolean;
}

export interface Brain {
  service(name: string): Promise<ServiceInfo | undefined>;
  /** Finds the service that owns a container, unit or URL. */
  ownerOf(resource: string): Promise<ServiceInfo | undefined>;
  /** Services that stop working if this one is down, transitively. */
  impactOf(name: string): Promise<ServiceInfo[]>;
  search(text: string): Promise<ServiceInfo[]>;
  /** Appends a dated fact to a service, e.g. an incident summary. */
  remember(name: string, fact: string): Promise<void>;
}

/** calendar/: who decides how to reach the user right now. */
export interface AvailabilityDecision {
  rule: NotifyRule;
  /** Block that produced the rule, if any. */
  blockTitle?: string;
  /** Estimated probability of answering in this slot, 0 to 1, undefined without history. */
  answerRate?: number;
  channels: Channel[];
}

export interface Availability {
  decide(tier: Tier, at: Date): AvailabilityDecision;
  /** Feeds the statistics. */
  record(outcome: "answered" | "missed" | "declined" | "busy" | "called_back", at: Date): void;
}

/** detect/: a triaged incident. */
export interface Incident {
  id: string;
  service: string;
  tier: Tier;
  startedAt: number;
  /** Plain-language probable cause. */
  cause: string;
  evidence: string[];
  affected: string[];
}

/** notify/: outbound channels. */
export interface Notifier {
  call(reason: string, urgent: boolean): Promise<"answered" | "missed" | "declined" | "failed">;
  message(text: string): Promise<void>;
  email(subject: string, body: string): Promise<void>;
}
