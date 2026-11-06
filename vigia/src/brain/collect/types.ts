/** Sanitized inventory the collector works from: names, never values of secrets. */

export interface RawContainer {
  name: string;
  image: string;
  state: string;
  health?: string;
  restartPolicy?: string;
  restartCount?: number;
  composeProject?: string;
  composeService?: string;
  composeWorkdir?: string;
  /** Compose `depends_on` label targets, by compose service name. */
  composeDependsOn?: string[];
  networks: string[];
  /** Like `192.168.1.10:8430->8000/tcp`. */
  ports?: string[];
  /** Mount sources or volume names. */
  mounts?: string[];
  /** Only the names that hint at a dependency. */
  envNames?: string[];
}

export interface RawUnit {
  name: string;
  active: string;
  sub: string;
  enabled: string;
  workingDirectory?: string;
  user?: string;
  requires?: string[];
  after?: string[];
  envNames?: string[];
}

export interface RawListener {
  proto: string;
  address: string;
  port: number;
  unit?: string;
}

export interface RawDatabase {
  cluster: string;
  name: string;
  /** Roles seen connected, as proof of who uses it. */
  connectedUsers?: string[];
}

export interface RawProjectDir {
  path: string;
  remote?: string;
}

export interface RawIngress {
  hostname: string;
  path?: string;
  service: string;
  /** The target was guessed, not read from the tunnel configuration. */
  inferred?: boolean;
}

export interface RawTunnel {
  id: string;
  name: string;
  status: string;
  /** Container that runs the connector on the collected host, if any. */
  connector?: string;
  /** Not visible through this Cloudflare account. */
  external?: boolean;
  ingress: RawIngress[];
}

export interface RawDnsRecord {
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
}

export interface RawPortForward {
  name: string;
  proto: string;
  wanPort: string;
  target: string;
  targetPort: string;
}

export interface RawVm {
  vmid: number;
  name: string;
  status: string;
  node: string;
}

export interface RawHost {
  name: string;
  address: string;
  kind: string;
  note?: string;
}

export interface LocalInventory {
  /** `hostname` of the machine collected, the graph's default name for it. */
  hostName?: string;
  containers: RawContainer[];
  units: RawUnit[];
  listeners: RawListener[];
  databases: RawDatabase[];
  projectDirs: RawProjectDir[];
}

/** Collected outside the host (Cloudflare, gateway, Proxmox). */
export interface ExternalInventory {
  hosts: RawHost[];
  vms: RawVm[];
  tunnels: RawTunnel[];
  dns: RawDnsRecord[];
  portForwards: RawPortForward[];
  /** Hostnames behind a Cloudflare Access application. */
  accessProtected: string[];
  wanAddress: string;
  /** LAN address of the collected host. */
  hostAddress: string;
}

export interface RawInventory extends LocalInventory, ExternalInventory {
  collectedAt: string;
}

export interface TierRule {
  /** Glob on the node name. */
  name?: string;
  /** Exact hostname: the rule applies to the service exposing it. */
  url?: string;
  tier: "P1" | "P2" | "P3";
  /** Keeps the tier flagged for review. */
  proposed?: boolean;
  note?: string;
}

export interface ExtraRelation {
  from: string;
  to: string;
  type: "depends_on" | "part_of" | "runs_on";
  evidence: string;
}

/** Site knowledge the collector can't read from anywhere, reviewable in cerebro/rules.json. */
export interface Rules {
  projectAliases: Record<string, string>;
  ignoreDirs: string[];
  tiers: TierRule[];
  /** `ip:port` or bare `ip` to the node behind it. */
  addressOwners: Record<string, string>;
  hostnameOwners: Record<string, string>;
  /** Service name to database in the host PostgreSQL cluster. */
  serviceDatabases: Record<string, string>;
  /** Extra host units worth tracking beyond those in /etc/systemd/system. */
  extraUnits: string[];
  extraRelations: ExtraRelation[];
  notes: Record<string, string[]>;
  uncertain: Record<string, string>;
  /** Graph name of the collected host. VIGIA_HOST_NAME wins over it; the collected hostname comes after. */
  hostName?: string;
  /** Proxmox VM id of the collected host, when its VM has another name. */
  hostVmid?: number;
  /** Node for the internet link. Default `internet-wan`. */
  wanNode?: string;
  /** Node for the router or gateway. Default `gateway`. */
  gatewayNode?: string;
}
