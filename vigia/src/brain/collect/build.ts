import type { FactKey } from "../facts.js";
import type { NodeType, RelationType } from "../store.js";
import { m } from "../../i18n/index.js";
import type { RawContainer, RawInventory, RawUnit, Rules } from "./types.js";

export interface CollectedNode {
  name: string;
  type: NodeType;
  facts: Partial<Record<FactKey, string>>;
  notes: string[];
}

export interface CollectedRelation {
  from: string;
  to: string;
  type: RelationType;
  inferred: boolean;
  evidence: string;
}

export interface Collected {
  nodes: CollectedNode[];
  relations: CollectedRelation[];
}

const HOST_CLUSTER = "postgresql@18-main";
const DOCKER = "docker";
const HYPERVISOR = "proxmox";
/** Owner of the hosts, VMs and links the collector adds by itself. */
const INFRA_PROJECT = "infrastructure";

/** Names of the nodes the collector creates for the site itself, overridable in rules.json. */
export interface Layout {
  /** The machine the local inventory came from. */
  host: string;
  /** Proxmox VM id of that machine, when its VM name differs from `host`. */
  hostVmid: number | undefined;
  wan: string;
  gateway: string;
}

export function layoutOf(raw: RawInventory, rules: Rules, hostName?: string): Layout {
  return {
    host: hostName || rules.hostName || raw.hostName || "server",
    hostVmid: rules.hostVmid,
    wan: rules.wanNode ?? "internet-wan",
    gateway: rules.gatewayNode ?? "gateway",
  };
}

const SWARM_TASK = /\.\d+\.[a-z0-9]{25}$/;
const DOKPLOY_HASH = /-[a-z0-9]{6}$/;

/** Env var names that say what a container talks to. The value is never needed. */
const POSTGRES_ENV = /(?:^|_)(?:DATABASE_URL|DATABASE_HOST|DB_URL|DB_URI|DB_HOST|POSTGRES_HOST|POSTGRES_PASSWORD_FILE)$/;
const META_ENV = /^STUDIO_PG_META_URL$/;
const GATEWAY_ENV = /^SUPABASE_URL$/;
const MINIO_ENV = /^MINIO_ENDPOINT$/;
const OIDC_ENV = /OIDC|GENERIC_OAUTH/;
const LDAP_ENV = /LDAP_PASSWORD/;

/** Names kept from container and unit environments; everything else is dropped at collection. */
export const ENV_HINT = new RegExp(
  [POSTGRES_ENV, META_ENV, GATEWAY_ENV, MINIO_ENV, OIDC_ENV, LDAP_ENV].map(({ source }) => source).join("|"),
);

function glob(pattern: string): RegExp {
  const body = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${body}$`);
}

function matchesImage(container: RawContainer, fragment: string): boolean {
  return container.image.toLowerCase().includes(fragment);
}

class Draft {
  readonly nodes = new Map<string, CollectedNode>();
  readonly relations = new Map<string, CollectedRelation>();

  node(name: string, type: NodeType, facts: CollectedNode["facts"] = {}): CollectedNode {
    const existing = this.nodes.get(name);
    if (existing) {
      Object.assign(existing.facts, facts);
      return existing;
    }
    const created: CollectedNode = { name, type, facts: { ...facts }, notes: [] };
    this.nodes.set(name, created);
    return created;
  }

  /** Stated relations replace inferred ones, never the reverse. */
  relate(from: string, to: string, type: RelationType, evidence: string, inferred = false): void {
    if (from === to) return;
    const key = `${from}\0${to}\0${type}`;
    const existing = this.relations.get(key);
    if (existing && (!existing.inferred || inferred)) return;
    this.relations.set(key, { from, to, type, inferred, evidence });
  }
}

export function shortProject(composeProject: string): string {
  return composeProject.replace(DOKPLOY_HASH, "");
}

function projectOf(rules: Rules, key: string): string {
  return rules.projectAliases[key] ?? key;
}

function containerService(container: RawContainer): string {
  const name = container.name.replace(SWARM_TASK, "");
  const { composeProject, composeService } = container;
  if (composeProject && composeService && /-\d+$/.test(name)) return `${shortProject(composeProject)}-${composeService}`;
  return name;
}

function isOrphan(container: RawContainer): boolean {
  return container.state === "exited" && !container.composeProject && container.restartPolicy === "no";
}

function restartCommand(container: RawContainer): string {
  const name = container.name.replace(SWARM_TASK, "");
  if (SWARM_TASK.test(container.name)) return `sudo docker service update --force ${name}`;
  return `sudo docker restart ${name}`;
}

function checkCommand(container: RawContainer): string {
  const name = container.name.replace(SWARM_TASK, "");
  if (SWARM_TASK.test(container.name)) return `sudo docker service ps ${name} --no-trunc`;
  return `sudo docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' ${name}`;
}

function unitService(unit: string): string {
  return unit.replace(/\.service$/, "");
}

function addProject(draft: Draft, project: string): string {
  draft.node(`project:${project}`, "project");
  return `project:${project}`;
}

function addContainers(draft: Draft, raw: RawInventory, rules: Rules, tunnelNames: Map<string, string>): Map<string, string> {
  const services = new Map<string, string>();
  for (const container of raw.containers) {
    const bare = container.name.replace(SWARM_TASK, "");
    const resource = `container:${bare}`;
    const portList = (container.ports ?? []).join(", ");
    draft.node(resource, "container", {
      image: container.image,
      status: [container.state, container.health].filter(Boolean).join(" "),
      ...(container.composeProject ? { compose_project: container.composeProject } : {}),
      ...(portList ? { ports: portList } : {}),
      check: checkCommand(container),
    });
    draft.relate(resource, DOCKER, "runs_on", "docker inspect");
    if (isOrphan(container)) {
      draft.node(resource, "container").notes.push(m().collect.orphan);
      continue;
    }
    const service = tunnelNames.get(container.name) ?? containerService(container);
    services.set(container.name, service);
    const compose = container.composeProject;
    const project = (compose && rules.projectAliases[compose]) ?? projectOf(rules, compose ? shortProject(compose) : service);
    const oneShot = container.state === "exited" && container.restartPolicy === "no";
    draft.node(service, "service", {
      kind: oneShot ? "oneshot container" : "container",
      owner_project: project,
      status: [container.state, container.health].filter(Boolean).join(" "),
      check: checkCommand(container),
      restart: restartCommand(container),
      ...(container.composeWorkdir ? { repo_path: container.composeWorkdir } : {}),
      ...(oneShot ? { monitored: "false" } : {}),
    });
    draft.relate(resource, service, "part_of", m().collect.containerOfService);
    draft.relate(service, addProject(draft, project), "part_of", container.composeProject ? m().collect.composeProjectLabel : m().collect.nameRule);
    draft.relate(service, DOCKER, "runs_on", "docker inspect");
  }
  return services;
}

function addUnits(draft: Draft, raw: RawInventory, rules: Rules, layout: Layout): void {
  for (const unit of raw.units) {
    const service = unitService(unit.name);
    const resource = `unit:${unit.name}`;
    const project = projectOf(rules, service);
    const idle = unit.enabled !== "enabled" && unit.active !== "active";
    draft.node(resource, "systemd_unit", { status: `${unit.active} ${unit.sub} (${unit.enabled})` });
    draft.node(service, "service", {
      kind: "systemd",
      owner_project: project,
      status: `${unit.active} ${unit.sub}`,
      check: `systemctl is-active ${unit.name}`,
      restart: `sudo systemctl restart ${unit.name}`,
      ...(unit.workingDirectory ? { repo_path: unit.workingDirectory } : {}),
      ...(idle ? { monitored: "false" } : {}),
    });
    draft.relate(resource, service, "part_of", m().collect.unitOfService);
    draft.relate(service, addProject(draft, project), "part_of", m().collect.nameRule);
    draft.relate(service, layout.host, "runs_on", m().collect.unitOnHost(layout.host));
  }
}

function linkUnitDependencies(draft: Draft, units: RawUnit[]): void {
  const known = new Map(units.map((unit) => [unit.name, unitService(unit.name)]));
  for (const unit of units) {
    const service = unitService(unit.name);
    for (const required of unit.requires ?? []) {
      if (/^postgresql(@|\.)/.test(required)) draft.relate(service, HOST_CLUSTER, "depends_on", `Requires=${required}`);
      const target = known.get(required);
      if (target) draft.relate(service, target, "depends_on", `Requires=${required}`);
    }
    for (const after of unit.after ?? []) {
      // After= is only ordering, so it suggests a dependency without proving it.
      if (/^postgresql(@|\.)/.test(after)) draft.relate(service, HOST_CLUSTER, "depends_on", `After=${after}`, true);
      else if (after === "docker.service") draft.relate(service, DOCKER, "depends_on", "After=docker.service", true);
      else {
        const target = known.get(after);
        if (target) draft.relate(service, target, "depends_on", `After=${after}`, true);
      }
    }
  }
}

function addPublicPostgres(draft: Draft, raw: RawInventory, services: Map<string, string>): Map<string, string> {
  const databases = new Map<string, string>();
  for (const container of raw.containers) {
    const service = services.get(container.name);
    if (!service || !matchesImage(container, "postgres") || matchesImage(container, "postgres-meta") || matchesImage(container, "postgrest")) continue;
    const database = `db:${service}`;
    draft.node(database, "database", { kind: "postgres" });
    draft.relate(database, service, "part_of", m().collect.postgresImage);
    databases.set(container.name, database);
  }
  return databases;
}

function linkContainers(draft: Draft, raw: RawInventory, rules: Rules, services: Map<string, string>): void {
  const databases = addPublicPostgres(draft, raw, services);
  const containers = raw.containers.filter((container) => services.has(container.name));
  const sameNetwork = (a: RawContainer, b: RawContainer) =>
    a.name !== b.name && a.networks.some((network) => network !== "bridge" && b.networks.includes(network));
  const peer = (container: RawContainer, wanted: (candidate: RawContainer) => boolean) =>
    containers.find((candidate) => sameNetwork(container, candidate) && wanted(candidate));
  const nameOf = (container: RawContainer) => services.get(container.name) as string;
  const isPostgres = (candidate: RawContainer) => databases.has(candidate.name);

  for (const container of containers) {
    const service = nameOf(container);
    const env = container.envNames ?? [];

    for (const target of container.composeDependsOn ?? []) {
      const provider = containers.find(
        (candidate) => candidate.composeProject === container.composeProject && candidate.composeService === target,
      );
      if (provider) {
        draft.relate(service, nameOf(provider), "depends_on", m().collect.composeDependsOn);
        const database = databases.get(provider.name);
        if (database) draft.relate(service, database, "stores_data_in", m().collect.composeDependsOn);
      }
    }

    const pgHint = env.find((name) => POSTGRES_ENV.test(name));
    const pgProvider = pgHint ? peer(container, isPostgres) : undefined;
    if (pgHint && pgProvider && !isPostgres(container)) {
      const evidence = m().collect.envHint(pgHint, m().collect.sharedNetwork);
      draft.relate(service, nameOf(pgProvider), "depends_on", evidence, true);
      draft.relate(service, databases.get(pgProvider.name) as string, "stores_data_in", evidence, true);
    }

    const metaHint = env.find((name) => META_ENV.test(name));
    const meta = metaHint ? peer(container, (candidate) => matchesImage(candidate, "postgres-meta")) : undefined;
    if (metaHint && meta) draft.relate(service, nameOf(meta), "depends_on", m().collect.envHint(metaHint, m().collect.sharedNetwork), true);

    const gatewayHint = env.find((name) => GATEWAY_ENV.test(name));
    const gateway = gatewayHint ? peer(container, (candidate) => matchesImage(candidate, "envoy")) : undefined;
    if (gatewayHint && gateway) draft.relate(service, nameOf(gateway), "depends_on", m().collect.envHint(gatewayHint, m().collect.sharedNetwork), true);

    const minioHint = env.find((name) => MINIO_ENV.test(name));
    if (minioHint) {
      const isMinio = (candidate: RawContainer) => matchesImage(candidate, "minio/minio");
      const near = peer(container, isMinio);
      const anywhere = containers.filter(isMinio);
      const provider = near ?? (anywhere.length === 1 ? anywhere[0] : undefined);
      if (provider) {
        const how = near ? m().collect.sharedNetwork : m().collect.onlyMinio;
        draft.relate(service, nameOf(provider), "depends_on", m().collect.envHint(minioHint, how), true);
      }
    }

    const oidcHint = env.find((name) => OIDC_ENV.test(name));
    if (oidcHint && !matchesImage(container, "authelia")) {
      draft.relate(service, "authelia", "depends_on", `env name ${oidcHint}`, true);
    }

    const ldapHint = env.find((name) => LDAP_ENV.test(name));
    if (ldapHint) draft.relate(service, "lldap", "depends_on", `env name ${ldapHint}`, true);

    if ((container.mounts ?? []).some((mount) => mount.startsWith("/var/run/postgresql>"))) {
      draft.relate(service, HOST_CLUSTER, "depends_on", m().collect.postgresSocket);
    }
  }

  for (const [service, database] of Object.entries(rules.serviceDatabases)) {
    if (draft.nodes.has(service)) {
      draft.relate(service, `db:${HOST_CLUSTER}/${database}`, "stores_data_in", m().collect.siteRule, true);
      draft.relate(service, HOST_CLUSTER, "depends_on", m().collect.hostCluster, true);
    }
  }
}

function linkUnitsToProviders(draft: Draft, raw: RawInventory, services: Map<string, string>): void {
  for (const unit of raw.units) {
    const service = unitService(unit.name);
    const project = draft.nodes.get(service)?.facts.owner_project;
    const env = unit.envNames ?? [];
    const oidcHint = env.find((name) => OIDC_ENV.test(name));
    if (oidcHint) draft.relate(service, "authelia", "depends_on", `env name ${oidcHint}`, true);
    const gatewayHint = env.find((name) => GATEWAY_ENV.test(name));
    if (gatewayHint) {
      const gateway = raw.containers.find(
        (container) => matchesImage(container, "envoy") && draft.nodes.get(services.get(container.name) ?? "")?.facts.owner_project === project,
      );
      if (gateway) {
        draft.relate(service, services.get(gateway.name) as string, "depends_on", m().collect.envHint(gatewayHint, m().collect.sameProject), true);
      }
    }
  }
}

function buildListenerIndex(raw: RawInventory, rules: Rules, services: Map<string, string>): (address: string) => string | undefined {
  const isOnHost = (ip: string | undefined) => ip === raw.hostAddress;
  const index = new Map<string, string>(Object.entries(rules.addressOwners));
  for (const container of raw.containers) {
    const service = services.get(container.name);
    if (!service) continue;
    for (const port of container.ports ?? []) {
      const published = /^(.*):(\d+)->/.exec(port);
      if (published) index.set(`${published[1]}:${published[2]}`, service);
    }
  }
  for (const { address, port, unit } of raw.listeners) {
    if (unit) index.set(`${address}:${port}`, unitService(unit));
  }
  return (target) => {
    const [ip, port] = target.split(":");
    // Wildcard binds belong to the collected host; another machine's port 80 isn't its Traefik.
    const wildcard = isOnHost(ip) ? (index.get(`0.0.0.0:${port}`) ?? index.get(`*:${port}`)) : undefined;
    return index.get(target) ?? wildcard ?? index.get(ip ?? "");
  };
}

function tunnelService(name: string): string {
  return `cloudflared-${name.toLowerCase()}`;
}

function addTunnels(draft: Draft, raw: RawInventory, rules: Rules, layout: Layout, ownerAt: (address: string) => string | undefined): void {
  const records = new Map(raw.dns.map((record) => [record.name, record]));
  const protectedHosts = new Set(raw.accessProtected);
  for (const tunnel of raw.tunnels) {
    const service = tunnel.connector ? tunnelService(tunnel.name) : `tunnel-${tunnel.name.toLowerCase()}`;
    draft.node(service, "service", {
      kind: "cloudflare tunnel",
      status: tunnel.status,
      ...(tunnel.connector ? {} : { monitored: "false", owner_project: INFRA_PROJECT }),
    });
    draft.node(service, "service").notes.push(m().collect.tunnelNote(tunnel.id, tunnel.external === true));
    if (tunnel.connector) draft.relate(service, layout.wan, "depends_on", m().collect.tunnelLink, true);

    for (const ingress of tunnel.ingress) {
      const suffix = ingress.path ? ` ${ingress.path}` : "";
      const route = `route:${tunnel.name}/${ingress.hostname}${suffix}`;
      const url = `https://${ingress.hostname}`;
      draft.node(route, "tunnel_route", { points_to: ingress.service });
      draft.relate(route, service, "part_of", m().collect.tunnelIngress, ingress.inferred === true);
      draft.node(url, "url", protectedHosts.has(ingress.hostname) ? { protected_by: "cloudflare-access" } : {});
      draft.relate(url, route, "exposed_by", m().collect.tunnelIngress, ingress.inferred === true);
      if (records.has(ingress.hostname)) {
        draft.relate(url, addDnsRecord(draft, records.get(ingress.hostname)!), "exposed_by", "Cloudflare DNS");
      }
      const address = ingress.service.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
      const owner = rules.hostnameOwners[ingress.hostname] ?? ownerAt(address);
      if (owner) {
        draft.relate(owner, url, "exposed_by", ingress.inferred ? m().collect.inferredTarget : m().collect.ingressTarget, ingress.inferred === true);
        // Only services: a host behind the tunnel keeps running, and what it carries would cascade.
        if (draft.nodes.get(owner)?.type === "service") {
          draft.relate(owner, service, "depends_on", m().collect.onlyThroughTunnel, ingress.inferred === true);
        }
      }
    }
  }
}

function addDnsRecord(draft: Draft, record: { type: string; name: string; content: string; proxied?: boolean }): string {
  const name = `dns:${record.name}`;
  draft.node(name, "dns_record", { points_to: `${record.type} ${record.content}${record.proxied ? " (proxied)" : ""}` });
  return name;
}

function addWanEdge(draft: Draft, raw: RawInventory, rules: Rules, layout: Layout, ownerAt: (address: string) => string | undefined): void {
  for (const forward of raw.portForwards) {
    const url = `wan:${forward.wanPort}/${forward.proto}`;
    const firstPort = forward.targetPort.split(/[,-]/)[0];
    const owner = ownerAt(`${forward.target}:${firstPort}`);
    draft.node(url, "url", { kind: "port forward", points_to: `${forward.target}:${forward.targetPort}` });
    draft.node(url, "url").notes.push(m().collect.portForwardRule(forward.name));
    draft.relate(url, layout.wan, "exposed_by", "port forward");
    if (owner) {
      draft.relate(owner, url, "exposed_by", "port forward");
      if (draft.nodes.get(owner)?.type === "service") draft.relate(owner, layout.wan, "depends_on", m().collect.publicForward);
    } else {
      draft.node(url, "url", { uncertain: m().collect.nothingListening });
    }
  }
  for (const record of raw.dns) {
    if (record.type === "A" && record.content === raw.wanAddress) {
      const dns = addDnsRecord(draft, record);
      draft.relate(dns, layout.wan, "depends_on", m().collect.wanRecord);
      const owner = rules.hostnameOwners[record.name];
      if (owner) {
        const url = `https://${record.name}`;
        draft.node(url, "url");
        draft.relate(url, dns, "exposed_by", "Cloudflare DNS");
        draft.relate(owner, url, "exposed_by", m().collect.siteRule, true);
      }
    } else if (record.content.endsWith(".cfargotunnel.com")) {
      const id = record.content.replace(".cfargotunnel.com", "");
      if (!raw.tunnels.some((tunnel) => tunnel.id === id)) {
        draft.node(addDnsRecord(draft, record), "dns_record", { uncertain: m().collect.tunnelNotVisible(id) });
      }
    } else if (!draft.nodes.has(`dns:${record.name}`)) {
      addDnsRecord(draft, record);
    }
  }
}

function addInfrastructure(draft: Draft, raw: RawInventory, layout: Layout): void {
  for (const host of raw.hosts) {
    draft.node(host.name, "host", { kind: host.kind, owner_project: INFRA_PROJECT });
    if (host.note) draft.node(host.name, "host").notes.push(host.note);
  }
  for (const vm of raw.vms) {
    // The collected host keeps its own name in the graph even when its VM is called something else.
    const name = vm.vmid === layout.hostVmid || vm.name === layout.host ? layout.host : vm.name;
    draft.node(name, "vm", {
      kind: "proxmox vm",
      status: vm.status,
      owner_project: INFRA_PROJECT,
      check: m().collect.vmCheck(vm.vmid, vm.node),
    });
    draft.node(name, "vm").notes.push(m().collect.vmNote(vm.vmid, vm.name));
    if (vm.status !== "running") draft.node(name, "vm", { monitored: "false" });
    draft.relate(name, HYPERVISOR, "runs_on", m().collect.proxmoxInventory);
  }
  draft.node(layout.wan, "service", {
    kind: "network",
    owner_project: INFRA_PROJECT,
    check: m().collect.wanCheck,
    points_to: raw.wanAddress,
  });
  draft.relate(layout.wan, layout.gateway, "runs_on", m().collect.gatewayConsole);
  draft.relate(HYPERVISOR, layout.gateway, "depends_on", m().collect.serverVlan, true);
  draft.relate(DOCKER, layout.host, "runs_on", m().collect.dockerDaemon(layout.host));
}

function addDatabases(draft: Draft, raw: RawInventory): void {
  for (const database of raw.databases) {
    const name = `db:${database.cluster}/${database.name}`;
    draft.node(name, "database", { kind: "postgres" });
    if (database.connectedUsers?.length) {
      draft.node(name, "database").notes.push(m().collect.connectedRoles(database.connectedUsers.join(", ")));
    }
    draft.relate(name, database.cluster, "part_of", "pg_database");
  }
}

function addProjectDirs(draft: Draft, raw: RawInventory, rules: Rules): void {
  for (const { path, remote } of raw.projectDirs) {
    const folder = path.split("/").filter(Boolean).pop() as string;
    if (rules.ignoreDirs.includes(folder)) continue;
    const project = addProject(draft, projectOf(rules, folder));
    const node = draft.node(project, "project");
    if (node.facts.repo_path) node.notes.push(m().collect.otherFolder(path));
    else node.facts.repo_path = path;
    if (remote) node.notes.push(m().collect.gitRemote(remote));
  }
}

function applyTiers(draft: Draft, rules: Rules): void {
  const serviceAt = (hostname: string) => {
    const url = `https://${hostname}`;
    return [...draft.relations.values()].filter((relation) => relation.to === url && relation.type === "exposed_by").map(({ from }) => from);
  };
  const assigned = new Map<string, { tier: string; proposed: boolean; note?: string }>();
  for (const rule of rules.tiers) {
    const names = rule.url
      ? serviceAt(rule.url)
      : [...draft.nodes.values()].filter(({ name, type }) => isServiceLike(type) && glob(rule.name as string).test(name)).map(({ name }) => name);
    for (const name of names) {
      if (!assigned.has(name)) {
        assigned.set(name, { tier: rule.tier, proposed: rule.proposed === true, ...(rule.note ? { note: rule.note } : {}) });
      }
    }
  }
  for (const node of draft.nodes.values()) {
    if (!isServiceLike(node.type)) continue;
    const decision = assigned.get(node.name);
    node.facts.tier = decision?.tier ?? "P2";
    node.facts.tier_source = decision && !decision.proposed ? "rule" : "proposed";
    if (decision?.note) node.notes.push(decision.note);
  }
}

function isServiceLike(type: NodeType): boolean {
  return type === "service" || type === "host" || type === "vm";
}

/** Turns a raw inventory into the graph, applying the site rules. Pure, so it can be tested without a host. */
export function buildGraph(raw: RawInventory, rules: Rules, layout: Layout = layoutOf(raw, rules)): Collected {
  const draft = new Draft();
  const tunnelNames = new Map(raw.tunnels.flatMap((tunnel) => (tunnel.connector ? [[tunnel.connector, tunnelService(tunnel.name)] as const] : [])));

  addInfrastructure(draft, raw, layout);
  const services = addContainers(draft, raw, rules, tunnelNames);
  addUnits(draft, raw, rules, layout);
  addDatabases(draft, raw);
  addProjectDirs(draft, raw, rules);
  linkUnitDependencies(draft, raw.units);
  linkContainers(draft, raw, rules, services);
  linkUnitsToProviders(draft, raw, services);
  const ownerAt = buildListenerIndex(raw, rules, services);
  addTunnels(draft, raw, rules, layout, ownerAt);
  addWanEdge(draft, raw, rules, layout, ownerAt);

  for (const { from, to, type, evidence } of rules.extraRelations) draft.relate(from, to, type, evidence, true);
  for (const [name, notes] of Object.entries(rules.notes)) draft.nodes.get(name)?.notes.push(...notes);
  for (const [name, doubt] of Object.entries(rules.uncertain)) {
    const node = draft.nodes.get(name);
    if (node) node.facts.uncertain = doubt;
  }
  applyTiers(draft, rules);

  const relations = [...draft.relations.values()].filter(({ from, to }) => draft.nodes.has(from) && draft.nodes.has(to));
  return { nodes: [...draft.nodes.values()], relations };
}
