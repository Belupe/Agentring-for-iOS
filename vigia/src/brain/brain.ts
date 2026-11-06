import type { Brain, ServiceInfo, Tier } from "../contracts.js";
import { factsOf, factText, notesOf, NOTE_PREFIX, type FactKey } from "./facts.js";
import { assertNoSecret } from "./secrets.js";
import type { Entity, GraphStore, NodeType, Relation, RelationType, Source } from "./store.js";

const SERVICE_LIKE: ReadonlySet<NodeType> = new Set(["service", "host", "vm"]);
const RESOURCE_TYPES: ReadonlySet<NodeType> = new Set(["container", "systemd_unit", "database"]);
const PUBLIC_TYPES: ReadonlySet<NodeType> = new Set(["url", "dns_record", "tunnel_route"]);
const TIER_ORDER: Record<Tier, number> = { P1: 0, P2: 1, P3: 2 };
const SWARM_TASK_SUFFIX = /\.\d+\.[a-z0-9]{25}$/;

export interface PathStep {
  from: string;
  to: string;
  type: RelationType;
  inferred: boolean;
}

export interface NodeDetail {
  name: string;
  type: NodeType;
  facts: Partial<Record<FactKey, string>>;
  notes: string[];
  outgoing: Relation[];
  incoming: Relation[];
}

export interface FoundNode {
  name: string;
  type: NodeType;
}

export function isTier(value: string | undefined): value is Tier {
  return value === "P1" || value === "P2" || value === "P3";
}

export function displayName(name: string): string {
  return name.replace(/^(?:container|unit):/, "");
}

export function urlHost(value: string): string | undefined {
  const match = /^(?:[a-z]+:\/\/)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d+)?(?:\/.*)?$/i.exec(value.trim());
  return match?.[1]?.toLowerCase();
}

export class GraphBrain implements Brain {
  constructor(
    readonly store: GraphStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private today(): string {
    return this.now().toISOString().slice(0, 10);
  }

  private async entityOrThrow(name: string): Promise<Entity> {
    const entity = await this.store.getEntity(name);
    if (!entity) throw new Error(`Unknown node: ${name}`);
    return entity;
  }

  /** Canonical node for a bare container, unit, URL or hostname as other modules report them. */
  async resolve(reference: string): Promise<string | undefined> {
    const bare = reference.trim();
    const container = bare.replace(SWARM_TASK_SUFFIX, "");
    const host = urlHost(bare);
    const candidates = [bare, `container:${bare}`, `container:${container}`, `unit:${bare}`, `unit:${bare}.service`];
    if (host) candidates.push(`https://${host}`, `dns:${host}`);
    if (URL.canParse(bare)) candidates.push(new URL(bare).origin);
    for (const candidate of candidates) {
      if (await this.store.getEntity(candidate)) return candidate;
    }
    return undefined;
  }

  private async toInfo(entity: Entity): Promise<ServiceInfo> {
    const facts = factsOf(entity.observations);
    const members = await this.store.relations({ to: entity.name, type: "part_of" });
    const exposed = await this.store.relations({ from: entity.name, type: "exposed_by" });
    const dependsOn = await this.store.relations({ from: entity.name, type: "depends_on" });
    const resources: string[] = [];
    for (const { from } of members) {
      const member = await this.store.getEntity(from);
      if (member && RESOURCE_TYPES.has(member.type)) resources.push(displayName(from));
    }
    resources.push(...exposed.map(({ to }) => to));
    return {
      name: entity.name,
      kind: facts.kind ?? entity.type,
      tier: isTier(facts.tier) ? facts.tier : "P2",
      resources,
      dependsOn: dependsOn.map(({ to }) => to),
      notes: notesOf(entity.observations),
      ...(facts.monitored === "false" ? { monitored: false } : {}),
    };
  }

  private async owningEntity(name: string): Promise<Entity | undefined> {
    const seen = new Set<string>();
    const queue = [name];
    while (queue.length > 0) {
      const current = queue.shift() as string;
      if (seen.has(current)) continue;
      seen.add(current);
      const entity = await this.store.getEntity(current);
      if (!entity) continue;
      if (SERVICE_LIKE.has(entity.type)) return entity;
      if (PUBLIC_TYPES.has(entity.type)) {
        // Public names belong to what they expose; a route's part_of leads to the tunnel instead.
        const exposing = await this.store.relations({ to: current, type: "exposed_by" });
        queue.push(...exposing.map(({ from }) => from));
      } else {
        const parents = await this.store.relations({ from: current, type: "part_of" });
        queue.push(...parents.map(({ to }) => to));
      }
    }
    return undefined;
  }

  async service(name: string): Promise<ServiceInfo | undefined> {
    const entity = await this.store.getEntity(name);
    return entity && SERVICE_LIKE.has(entity.type) ? this.toInfo(entity) : undefined;
  }

  async ownerOf(resource: string): Promise<ServiceInfo | undefined> {
    const name = await this.resolve(resource);
    const owner = name ? await this.owningEntity(name) : undefined;
    return owner ? this.toInfo(owner) : undefined;
  }

  /** Walks depends_on backwards, plus runs_on backwards so a dead host takes down what it carries. */
  async impactOf(name: string): Promise<ServiceInfo[]> {
    const resolved = await this.resolve(name);
    const start = resolved ? await this.owningEntity(resolved) : undefined;
    if (!start) return [];
    const seen = new Set([start.name]);
    const queue = [start.name];
    while (queue.length > 0) {
      const current = queue.shift() as string;
      const incoming = [
        ...(await this.store.relations({ to: current, type: "depends_on" })),
        ...(await this.store.relations({ to: current, type: "runs_on" })),
      ];
      for (const { from } of incoming) {
        if (!seen.has(from)) {
          seen.add(from);
          queue.push(from);
        }
      }
    }
    seen.delete(start.name);
    const affected: ServiceInfo[] = [];
    for (const node of seen) {
      const entity = await this.store.getEntity(node);
      if (entity && SERVICE_LIKE.has(entity.type)) affected.push(await this.toInfo(entity));
    }
    return affected.sort((a, b) => TIER_ORDER[a.tier] - TIER_ORDER[b.tier] || a.name.localeCompare(b.name));
  }

  async search(text: string): Promise<ServiceInfo[]> {
    const found = new Map<string, ServiceInfo>();
    for (const name of await this.store.search(text, 50)) {
      const owner = await this.owningEntity(name);
      if (owner && !found.has(owner.name)) found.set(owner.name, await this.toInfo(owner));
    }
    return [...found.values()];
  }

  async searchNodes(text: string, limit = 50): Promise<FoundNode[]> {
    const nodes: FoundNode[] = [];
    for (const name of await this.store.search(text, limit)) {
      const entity = await this.store.getEntity(name);
      if (entity) nodes.push({ name, type: entity.type });
    }
    return nodes;
  }

  async remember(name: string, fact: string): Promise<void> {
    assertNoSecret(fact);
    const resolved = await this.resolve(name);
    const owner = resolved ? await this.owningEntity(resolved) : undefined;
    if (!owner) throw new Error(`Unknown node: ${name}`);
    await this.store.addObservation(owner.name, { text: fact, at: this.today(), source: "incident" });
  }

  async describe(reference: string): Promise<NodeDetail | undefined> {
    const name = await this.resolve(reference);
    const entity = name ? await this.store.getEntity(name) : undefined;
    if (!entity) return undefined;
    return {
      name: entity.name,
      type: entity.type,
      facts: factsOf(entity.observations),
      notes: notesOf(entity.observations),
      outgoing: await this.store.relations({ from: entity.name }),
      incoming: await this.store.relations({ to: entity.name }),
    };
  }

  /** Shortest connection between two nodes, following relations in either direction. */
  async path(fromReference: string, toReference: string): Promise<PathStep[] | undefined> {
    const from = await this.resolve(fromReference);
    const to = await this.resolve(toReference);
    if (!from || !to) return undefined;
    if (from === to) return [];
    const neighbours = new Map<string, Relation[]>();
    for (const relation of await this.store.relations()) {
      for (const end of [relation.from, relation.to]) {
        const list = neighbours.get(end);
        if (list) list.push(relation);
        else neighbours.set(end, [relation]);
      }
    }
    const previous = new Map<string, Relation>();
    const seen = new Set([from]);
    const queue = [from];
    while (queue.length > 0) {
      const current = queue.shift() as string;
      if (current === to) break;
      for (const relation of neighbours.get(current) ?? []) {
        const next = relation.from === current ? relation.to : relation.from;
        if (!seen.has(next)) {
          seen.add(next);
          previous.set(next, relation);
          queue.push(next);
        }
      }
    }
    if (!seen.has(to)) return undefined;
    const steps: PathStep[] = [];
    for (let node = to; node !== from; ) {
      const relation = previous.get(node) as Relation;
      steps.unshift({ from: relation.from, to: relation.to, type: relation.type, inferred: relation.inferred });
      node = relation.from === node ? relation.to : relation.from;
    }
    return steps;
  }

  async upsertNode(name: string, type: NodeType): Promise<void> {
    assertNoSecret(name);
    await this.store.upsertEntity(name, type);
  }

  /** Keeps the original date when the value hasn't changed, so refreshes leave no diff. */
  async setFact(name: string, key: FactKey, value: string, source: Source, at = this.today()): Promise<void> {
    const text = factText(key, value);
    assertNoSecret(text);
    const entity = await this.entityOrThrow(name);
    if (entity.observations.some((observation) => observation.text === text && observation.source === source)) return;
    await this.store.removeObservations(name, `${key}: `);
    await this.store.addObservation(name, { text, at, source });
  }

  async addNote(name: string, note: string, source: Source, at = this.today()): Promise<void> {
    const text = `${NOTE_PREFIX}${note}`;
    assertNoSecret(text);
    const entity = await this.entityOrThrow(name);
    if (entity.observations.some((observation) => observation.text === text)) return;
    await this.store.addObservation(name, { text, at, source });
  }

  async link(relation: Relation): Promise<void> {
    if (relation.evidence) assertNoSecret(relation.evidence);
    await this.entityOrThrow(relation.from);
    await this.entityOrThrow(relation.to);
    await this.store.putRelation(relation);
  }

  async unlink(from: string, to: string, type: RelationType): Promise<boolean> {
    return this.store.removeRelation(from, to, type);
  }

  async remove(name: string): Promise<boolean> {
    return this.store.removeEntity(name);
  }
}
