import type { Brain, ServiceInfo, Tier } from "../contracts.js";
import { m } from "../i18n/index.js";
import { scrubLine } from "./scrub.js";
import type { Confirmed, HostFacts, IncidentDraft, Probes, Signal, TrackedResource, TunnelFacts, WanFacts } from "./types.js";

const ERROR_LINE = /\b(error|err|fatal|panic|exception|critical|crit|failed|failure|denied|refused|timed? ?out|unable|cannot|killed)\b/i;
const MAX_LOG_LINES = 12;
const MAX_EVIDENCE = 40;
const DISK_ALERT_PCT = 90;
const MEM_ALERT_PCT = 10;
const LOAD_ALERT_PER_CPU = 2;
const RANK: Record<Tier, number> = { P1: 3, P2: 2, P3: 1 };
/** Not in the inventory: an unknown failure still alerts, it is never silently ranked as unimportant. */
const UNKNOWN_TIER: Tier = "P2";

export interface TriageOptions {
  massThreshold: number;
  lanIp: string;
  hostName: string;
  recoveryStableMs: number;
  restartWindowMs: number;
}

interface Group {
  name: string;
  info: ServiceInfo | undefined;
  items: Confirmed[];
  impact: Set<string>;
  impactTier: Tier;
  dependents: Group[];
}

export function highestTier(tiers: Tier[]): Tier {
  return tiers.reduce<Tier>((best, t) => (RANK[t] > RANK[best] ? t : best), "P3");
}

/** Keeps error-looking lines, falling back to the tail, and scrubs before anything is stored. */
export function errorLines(lines: string[]): string[] {
  const clean = lines.filter((l) => l.trim());
  const errors = clean.filter((l) => ERROR_LINE.test(l));
  return (errors.length > 0 ? errors : clean).slice(-MAX_LOG_LINES).map(scrubLine);
}

const signalsOf = (g: Group): Signal[] => g.items.flatMap((c) => c.signals);
const hasLoop = (g: Group) => signalsOf(g).some((s) => s.loop);
const hasOom = (g: Group) => g.items.some((c) => c.state.oomKilled) || signalsOf(g).some((s) => s.oom);
const isExternalOnly = (g: Group) => g.items.every((c) => c.ref.kind === "url" || c.ref.kind === "external");

async function ownerOf(brain: Brain, c: Confirmed): Promise<ServiceInfo | undefined> {
  try {
    // The URL first: a monitor called `cron` must not land on the host's cron.service.
    return (c.ref.url ? await brain.ownerOf(c.ref.url) : undefined) ?? (await brain.ownerOf(c.ref.resource));
  } catch {
    return undefined;
  }
}

async function buildGroups(confirmed: Confirmed[], brain: Brain): Promise<Group[]> {
  const groups = new Map<string, Group>();
  for (const c of confirmed) {
    const info = await ownerOf(brain, c);
    const name = info?.name ?? c.ref.resource;
    const group = groups.get(name);
    if (group) group.items.push(c);
    else groups.set(name, { name, info, items: [c], impact: new Set(), impactTier: info?.tier ?? UNKNOWN_TIER, dependents: [] });
  }
  for (const g of groups.values()) {
    if (!g.info) continue;
    try {
      const impact = await brain.impactOf(g.name);
      g.impact = new Set(impact.map((s) => s.name).filter((n) => n !== g.name));
      g.impactTier = highestTier([g.impactTier, ...impact.map((s) => s.tier)]);
    } catch {
      // Without the graph every failure stands alone, which over-alerts but misses nothing.
    }
  }
  return [...groups.values()];
}

/** A group depends on another if the other's impact lists it. On a cycle the first name stays root. */
function pickRoots(groups: Group[]): Group[] {
  const dependsOn = (a: Group, b: Group) => b.impact.has(a.name) && !(a.impact.has(b.name) && a.name < b.name);
  const roots = groups.filter((g) => !groups.some((o) => o !== g && dependsOn(g, o)));
  for (const g of groups) {
    if (roots.includes(g)) continue;
    const root = roots.find((r) => r.impact.has(g.name));
    if (root) root.dependents.push(g);
    else roots.push(g);
  }
  return roots;
}

function hostEvidence(host: HostFacts | undefined): string[] {
  if (!host) return [];
  const t = m().triage;
  return [
    t.hostLine(host.disks.map((d) => t.disk(d.path, d.usedPct)).join(", "), host.memAvailablePct, host.load1.toFixed(1), host.cpus),
    ...host.oomLines.slice(-5).map((l) => t.oomInJournal(scrubLine(l))),
  ];
}

function hostPressure(host: HostFacts | undefined, hostName: string): string {
  if (!host) return "";
  const t = m().triage;
  const notes: string[] = [];
  const full = host.disks.filter((d) => d.usedPct >= DISK_ALERT_PCT);
  if (full.length > 0) notes.push(t.diskFull(hostName, Math.max(...full.map((d) => d.usedPct))));
  if (host.memAvailablePct <= MEM_ALERT_PCT) notes.push(t.lowMemory(host.memAvailablePct));
  if (host.load1 >= host.cpus * LOAD_ALERT_PER_CPU) notes.push(t.highLoad(host.load1.toFixed(1)));
  if (host.oomLines.length > 0) notes.push(t.recentOom);
  return notes.length > 0 ? t.pressure(notes.join(", ")) : "";
}

/** Checked from inside the LAN, so a failure says nothing about the tunnel or the internet. */
const isLanCheck = (g: Group, lanIp: string) =>
  g.items.every((c) => c.ref.url && URL.canParse(c.ref.url) && new URL(c.ref.url).hostname === lanIp);

function directCause(g: Group, lanIp: string): string {
  const main = g.items.find((c) => c.ref.kind === "container" || c.ref.kind === "unit") ?? g.items[0]!;
  const s = main.state;
  const t = m().triage;
  if (hasOom(g)) return t.oom(g.name);
  if (hasLoop(g)) return t.loop(g.name, s.restartCount);
  if (s.health === "unhealthy") return t.unhealthy(g.name);
  if (main.ref.kind === "unit") return t.unitFailed(main.ref.resource, s.summary);
  if (main.ref.kind === "container") return t.containerDown(main.ref.resource, s.summary);
  if (isLanCheck(g, lanIp)) return t.localCheckFails(g.name, g.items.map((c) => c.ref.resource).join(", "));
  return t.noAnswerFromOutside(g.name);
}

type Reach = "wan" | "tunnel" | "edge" | "app" | "unknown";

function publicUrl(g: Group): string | undefined {
  return g.items.find((c) => c.ref.url)?.ref.url;
}

/** The local address of a service, from its inventory resources: `http://<lan-ip>:port` or `<lan-ip>:port`. */
export function localTarget(resources: string[], lanIp: string): string | undefined {
  return resources.find((r) => r.startsWith(`http://${lanIp}:`) || r.startsWith(`https://${lanIp}:`) || r.startsWith(`${lanIp}:`));
}

const UNIT_SUFFIX = /\.(service|timer|socket|mount|target)$/;

/** Prefers a real local probe; otherwise judges by the service's own container or unit. */
async function localHealth(g: Group, probes: Probes, lanIp: string): Promise<boolean | undefined> {
  const resources = g.info?.resources ?? [];
  const target = localTarget(resources, lanIp);
  if (target) return probes.reach(target);
  const reported = new Set(g.items.map((c) => c.ref.resource));
  for (const resource of resources) {
    if (reported.has(resource) || (/[/:]/.test(resource) && !UNIT_SUFFIX.test(resource))) continue;
    const kind = UNIT_SUFFIX.test(resource) ? "unit" : "container";
    const state = await probes.resource({ kind, resource });
    if (state.status === "up") return true;
    if (state.status === "down") return false;
  }
  return undefined;
}

function reachVerdict(local: boolean | undefined, wan: WanFacts | undefined, tunnels: TunnelFacts[]): Reach {
  if (local === false) return "app";
  if (wan && !wan.ok) return "wan";
  if (tunnels.some((t) => !t.up)) return "tunnel";
  return local === true ? "edge" : "unknown";
}

function memberNames(groups: Group[]): string[] {
  return [...new Set(groups.flatMap((g) => [g.name, ...g.dependents.map((d) => d.name), ...g.impact]))];
}

function allOf(groups: Group[]): Group[] {
  return groups.flatMap((g) => [g, ...g.dependents]);
}

function failureEvidence(g: Group): string[] {
  return g.items.flatMap((c) => [
    `${c.ref.resource}: ${c.state.summary}`,
    ...c.signals.slice(0, 3).map((s) => m().triage.signal(s.source, scrubLine(s.detail))),
  ]);
}

export async function assess(confirmed: Confirmed[], deps: { brain: Brain; probes: Probes; options: TriageOptions }): Promise<IncidentDraft[]> {
  const { brain, probes, options } = deps;
  const groups = await buildGroups(confirmed, brain);
  const roots = pickRoots(groups);

  const safely = async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch {
      return undefined;
    }
  };
  const host = await safely(() => probes.host());
  const needsNetwork = roots.length >= options.massThreshold || groups.some(isExternalOnly);
  const wan = needsNetwork ? await safely(() => probes.wan()) : undefined;
  const tunnels = (await safely(() => probes.tunnels())) ?? [];
  const tunnelsDown = tunnels.filter((t) => !t.up);
  const tunnelNames = new Set(tunnels.map((t) => t.name));

  const t = m().triage;
  const networkEvidence = [
    ...(wan ? [t.internet(wan.detail)] : []),
    ...(tunnels.length > 0 ? [t.tunnels(tunnels.map((tunnel) => `${tunnel.name} ${tunnel.up ? t.tunnelUp : t.tunnelDown}`).join(", "))] : []),
  ];

  const wanRoots: Group[] = [];
  const tunnelRoots: Group[] = [];
  const others: Group[] = [];
  const reachOf = new Map<Group, { verdict: Reach; note?: string }>();
  for (const root of roots) {
    if (root.items.some((c) => tunnelNames.has(c.ref.resource))) {
      tunnelRoots.push(root);
      continue;
    }
    if (!isExternalOnly(root) || isLanCheck(root, options.lanIp)) {
      others.push(root);
      continue;
    }
    const local = await safely(() => localHealth(root, probes, options.lanIp));
    const verdict = reachVerdict(local, wan, tunnels);
    const note = local === undefined ? undefined : t.localProbe(root.name, local);
    reachOf.set(root, { verdict, ...(note ? { note } : {}) });
    if (verdict === "wan") wanRoots.push(root);
    else if (verdict === "tunnel") tunnelRoots.push(root);
    else others.push(root);
  }
  const reachNotes = (list: Group[]) => list.flatMap((g) => reachOf.get(g)?.note ?? []);

  const draft = async (service: string, cause: string, members: Group[], extra: string[], mass: boolean): Promise<IncidentDraft> => {
    const everyone = allOf(members);
    const logs: string[] = [];
    for (const g of everyone) {
      for (const c of g.items) {
        if (c.ref.kind !== "container" && c.ref.kind !== "unit") continue;
        const lines = await safely(() => probes.logs(c.ref));
        if (lines?.length) logs.push(...errorLines(lines).map((l) => t.log(c.ref.resource, l)));
      }
    }
    const resources: TrackedResource[] = everyone.flatMap((g) =>
      g.items.map((c) => ({
        ...c.ref,
        upSince: null,
        stableMs: hasLoop(g) ? options.restartWindowMs : options.recoveryStableMs,
      })),
    );
    const dependents = members.flatMap((g) => g.dependents.map((d) => d.name));
    return {
      service,
      tier: highestTier(everyone.map((g) => g.impactTier)),
      startedAt: Math.min(...everyone.flatMap((g) => g.items.map((c) => c.firstAt))),
      cause,
      evidence: [
        ...everyone.flatMap(failureEvidence),
        ...extra,
        ...(dependents.length > 0 ? [t.groupedUnder(dependents.join(", "))] : []),
        ...hostEvidence(host),
        ...logs,
      ].slice(0, MAX_EVIDENCE).map(scrubLine),
      affected: memberNames(members),
      resources,
      mass,
    };
  };

  const drafts: IncidentDraft[] = [];

  if (wanRoots.length > 0) {
    const cause = t.noInternet(wanRoots.map((g) => g.name).join(", "));
    const d = await draft("internet", cause, wanRoots, [...networkEvidence, ...reachNotes(wanRoots)], false);
    drafts.push({ ...d, tier: "P1" });
  }

  if (tunnelRoots.length > 0) {
    const downNames = tunnelsDown.map((t) => t.name);
    const apps = tunnelRoots.filter((g) => !g.items.some((c) => tunnelNames.has(c.ref.resource))).map((g) => g.name);
    const cause =
      apps.length > 0
        ? t.appUpTunnelDown(apps.join(", "), downNames.join(", "))
        : t.tunnelGone(tunnelRoots.map((g) => g.name).join(", "));
    const service = tunnelRoots.find((g) => !apps.includes(g.name))?.name ?? t.tunnelService;
    drafts.push(await draft(service, cause, tunnelRoots, [...networkEvidence, ...reachNotes(tunnelRoots)], false));
  }

  if (others.length >= options.massThreshold) {
    const pressure = hostPressure(host, options.hostName);
    const cause = t.mass(others.length, options.hostName, pressure);
    drafts.push(await draft(options.hostName, cause, others, networkEvidence, true));
  } else {
    for (const root of others) {
      const reach = reachOf.get(root);
      const pressure = hostPressure(host, options.hostName);
      const cause =
        reach?.verdict === "edge"
          ? t.edge(root.name)
          : reach?.verdict === "app"
            ? t.appDown(root.name, pressure)
            : `${directCause(root, options.lanIp)}${pressure}`;
      const url = publicUrl(root);
      const extra = [...(reach?.note ? [reach.note] : []), ...(url ? [t.url(scrubLine(url))] : []), ...(reach ? networkEvidence : [])];
      const d = await draft(root.name, cause, [root], extra, false);
      drafts.push(root.info ? d : { ...d, evidence: [...d.evidence, t.notInInventory] });
    }
  }
  return drafts;
}
