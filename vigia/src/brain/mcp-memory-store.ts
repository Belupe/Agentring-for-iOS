import { McpClient } from "./mcp-client.js";
import type { Entity, GraphStore, NodeType, Observation, Relation, RelationFilter, RelationType, Source } from "./store.js";

/**
 * GraphStore over mcp-memory (tools.json of 5.2.1). That graph has plain-string observations and
 * bare (from, to, relationType) edges, so what it can't hold travels inside observations:
 *   `[2026-10-31 collector] tier: P1`          an observation with its date and source
 *   `relation_meta: {"to":…,"type":…,…}`       on the `from` entity, the rest of a relation
 * Text written directly by Claude through MCP has neither and reads as an undated manual fact.
 */

interface WireEntity {
  name: string;
  entityType: string;
  observations?: string[];
}

interface WireRelation {
  from: string;
  to: string;
  relationType: string;
}

interface RelationMeta {
  to: string;
  type: string;
  inferred: boolean;
  evidence?: string;
  source: Source;
}

/** Per-request cap on entities, relations, observations or names. */
const MAX_PER_REQUEST = 1000;
const STAMPED = /^\[(\d{4}-\d{2}-\d{2}) (collector|manual|incident)\] (.*)$/s;
const META_PREFIX = "relation_meta: ";

export function encodeObservation({ text, at, source }: Observation): string {
  return `[${at} ${source}] ${text}`;
}

export function decodeObservation(wire: string): Observation {
  const match = STAMPED.exec(wire);
  if (match) return { at: match[1] as string, source: match[2] as Source, text: match[3] as string };
  return { text: wire, at: "", source: "manual" };
}

function encodeMeta({ to, type, inferred, evidence, source }: Relation): string {
  const meta: RelationMeta = { to, type, inferred, ...(evidence ? { evidence } : {}), source };
  return `${META_PREFIX}${JSON.stringify(meta)}`;
}

function decodeMeta(wire: string): RelationMeta | undefined {
  return wire.startsWith(META_PREFIX) ? (JSON.parse(wire.slice(META_PREFIX.length)) as RelationMeta) : undefined;
}

function toEntity({ name, entityType, observations = [] }: WireEntity): Entity {
  return {
    name,
    type: entityType as NodeType,
    observations: observations.filter((wire) => !wire.startsWith(META_PREFIX)).map(decodeObservation),
  };
}

/** Exported so the first import can also be prepared as a file for mcp-memory's own tools. */
export function toWireGraph(entities: Entity[], relations: Relation[]): { entities: WireEntity[]; relations: WireRelation[] } {
  const metas = new Map<string, string[]>();
  for (const relation of relations) metas.set(relation.from, [...(metas.get(relation.from) ?? []), encodeMeta(relation)]);
  return {
    entities: entities.map(({ name, type, observations }) => ({
      name,
      entityType: type,
      observations: [...observations.map(encodeObservation), ...(metas.get(name) ?? [])],
    })),
    relations: relations.map(({ from, to, type }) => ({ from, to, relationType: type })),
  };
}

function chunks<T>(items: T[], weigh: (item: T) => number = () => 1): T[][] {
  const result: T[][] = [];
  let current: T[] = [];
  let weight = 0;
  for (const item of items) {
    const itemWeight = Math.max(weigh(item), 1);
    if (current.length > 0 && weight + itemWeight > MAX_PER_REQUEST) {
      result.push(current);
      current = [];
      weight = 0;
    }
    current.push(item);
    weight += itemWeight;
  }
  if (current.length > 0) result.push(current);
  return result;
}

/**
 * search_nodes hands its query to FTS5 as is and answers [] on a syntax error, so a bare
 * `app-supabase-db` finds nothing. Quoting each word makes it a phrase of its tokens.
 */
export function toFtsQuery(text: string): string {
  return text
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => `"${word.replaceAll('"', '""')}"`)
    .join(" ");
}

/** tools.json doesn't state return shapes: accept a bare list or one wrapped under `key`. */
function listFrom<T>(payload: unknown, key: string): T[] {
  if (Array.isArray(payload)) return payload as T[];
  const wrapped = (payload as Record<string, unknown> | null)?.[key];
  return Array.isArray(wrapped) ? (wrapped as T[]) : [];
}

export class McpMemoryStore implements GraphStore {
  private readonly client: McpClient;

  constructor(url: string, token: string | undefined) {
    this.client = new McpClient(url, token);
  }

  private async wireEntity(name: string): Promise<WireEntity | undefined> {
    const payload = await this.client.callTool("open_nodes", { names: [name] });
    return listFrom<WireEntity>(payload, "entities").find((entity) => entity.name === name);
  }

  async upsertEntity(name: string, type: NodeType): Promise<void> {
    const existing = await this.wireEntity(name);
    if (existing && existing.entityType !== type) {
      throw new Error(`mcp-memory can't retype ${name} from ${existing.entityType} to ${type}`);
    }
    if (!existing) await this.client.callTool("upsert_entities", { entities: [{ name, entityType: type, observations: [] }] });
  }

  async getEntity(name: string): Promise<Entity | undefined> {
    const entity = await this.wireEntity(name);
    return entity ? toEntity(entity) : undefined;
  }

  /** read_graph returns at most MAX_PER_REQUEST entities per call. */
  private async wireEntities(type?: NodeType): Promise<WireEntity[]> {
    const all: WireEntity[] = [];
    for (;;) {
      const payload = await this.client.callTool("read_graph", {
        ...(type ? { entityType: type } : {}),
        offset: all.length,
        limit: MAX_PER_REQUEST,
      });
      const page = listFrom<WireEntity>(payload, "entities");
      all.push(...page);
      if (page.length < MAX_PER_REQUEST) return all;
    }
  }

  async listEntities(type?: NodeType): Promise<Entity[]> {
    return (await this.wireEntities(type)).map(toEntity).sort((a, b) => a.name.localeCompare(b.name));
  }

  async removeEntity(name: string): Promise<boolean> {
    if (!(await this.wireEntity(name))) return false;
    await this.client.callTool("delete_entities", { entityNames: [name] });
    return true;
  }

  async addObservation(name: string, observation: Observation): Promise<void> {
    const wire = encodeObservation(observation);
    // tools.json promises to skip duplicates, but 5.2.1 inserts them.
    if ((await this.wireEntity(name))?.observations?.includes(wire)) return;
    await this.client.callTool("add_observations", {
      observations: [{ entityName: name, contents: [wire] }],
    });
  }

  async removeObservations(name: string, prefix: string): Promise<void> {
    const entity = await this.wireEntity(name);
    const matching = (entity?.observations ?? []).filter((wire) => !wire.startsWith(META_PREFIX) && decodeObservation(wire).text.startsWith(prefix));
    if (matching.length > 0) await this.client.callTool("delete_observations", { deletions: [{ entityName: name, observations: matching }] });
  }

  private async removeMeta(from: string, to: string, type: string): Promise<void> {
    const entity = await this.wireEntity(from);
    const stale = (entity?.observations ?? []).filter((wire) => {
      const meta = decodeMeta(wire);
      return meta?.to === to && meta.type === type;
    });
    if (stale.length > 0) await this.client.callTool("delete_observations", { deletions: [{ entityName: from, observations: stale }] });
  }

  async putRelation(relation: Relation): Promise<void> {
    await this.removeMeta(relation.from, relation.to, relation.type);
    await this.client.callTool("add_observations", { observations: [{ entityName: relation.from, contents: [encodeMeta(relation)] }] });
    await this.client.callTool("create_relations", {
      relations: [{ from: relation.from, to: relation.to, relationType: relation.type }],
    });
  }

  async removeRelation(from: string, to: string, type: RelationType): Promise<boolean> {
    const found = await this.client.callTool("search_relations", { from, to, relationType: type });
    if (listFrom<WireRelation>(found, "relations").length === 0) return false;
    await this.client.callTool("delete_relations", { relations: [{ from, to, relationType: type }] });
    await this.removeMeta(from, to, type);
    return true;
  }

  async relations(filter: RelationFilter = {}): Promise<Relation[]> {
    const payload = await this.client.callTool("search_relations", {
      ...(filter.from ? { from: filter.from } : {}),
      ...(filter.to ? { to: filter.to } : {}),
      ...(filter.type ? { relationType: filter.type } : {}),
    });
    const wire = listFrom<WireRelation>(payload, "relations");
    const metas = new Map<string, RelationMeta>();
    const owners = [...new Set(wire.map(({ from }) => from))];
    for (const names of chunks(owners)) {
      const opened = await this.client.callTool("open_nodes", { names });
      for (const entity of listFrom<WireEntity>(opened, "entities")) {
        for (const text of entity.observations ?? []) {
          const meta = decodeMeta(text);
          if (meta) metas.set(`${entity.name}\0${meta.to}\0${meta.type}`, meta);
        }
      }
    }
    return wire
      .map(({ from, to, relationType }) => {
        const meta = metas.get(`${from}\0${to}\0${relationType}`);
        return {
          from,
          to,
          type: relationType as RelationType,
          inferred: meta?.inferred ?? false,
          ...(meta?.evidence ? { evidence: meta.evidence } : {}),
          source: meta?.source ?? "manual",
        };
      })
      .sort((a, b) => `${a.from}\0${a.to}\0${a.type}`.localeCompare(`${b.from}\0${b.to}\0${b.type}`));
  }

  /**
   * search_nodes alone can't be trusted for names: in 5.2.1 deleting an entity makes every later
   * search for one of its words return nothing, even after recreating it. Observations aren't
   * affected, so names are matched here and search_nodes still adds its ranked observation hits.
   */
  async search(text: string, limit: number): Promise<string[]> {
    const query = toFtsQuery(text);
    if (!query) return [];
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    const named = (await this.wireEntities())
      .map(({ name }) => name)
      .filter((name) => words.every((word) => name.toLowerCase().includes(word)));
    const payload = await this.client.callTool("search_nodes", { query, limit });
    const ranked = listFrom<WireEntity>(payload, "entities").map(({ name }) => name);
    return [...new Set([...named, ...ranked])].slice(0, limit);
  }

  async load(entities: Entity[], relations: Relation[]): Promise<void> {
    const wire = toWireGraph(entities, relations);
    for (const batch of chunks(wire.entities, ({ observations = [] }) => observations.length)) {
      await this.client.callTool("upsert_entities", { entities: batch });
    }
    for (const batch of chunks(wire.relations)) await this.client.callTool("create_relations", { relations: batch });
  }

  /** mcp-memory has no transactions: a failure midway leaves the earlier writes in place. */
  async batch<T>(fn: () => Promise<T>): Promise<T> {
    return fn();
  }

  async close(): Promise<void> {}
}
