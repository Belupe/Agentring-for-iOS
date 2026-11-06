/**
 * Storage contract of the knowledge graph.
 * Same entities/relations/observations model as mcp-memory. `at` and `source` on observations and
 * `inferred`, `evidence` and `source` on relations go beyond it: see mcp-memory-store.ts.
 */

export const NODE_TYPES = [
  "host",
  "vm",
  "service",
  "container",
  "systemd_unit",
  "database",
  "url",
  "dns_record",
  "tunnel_route",
  "project",
] as const;
export type NodeType = (typeof NODE_TYPES)[number];

export const RELATION_TYPES = ["runs_on", "depends_on", "exposed_by", "part_of", "stores_data_in"] as const;
export type RelationType = (typeof RELATION_TYPES)[number];

/** Who wrote a record. Refreshes only rewrite `collector` records. */
export type Source = "collector" | "manual" | "incident";

export interface Observation {
  text: string;
  /** ISO 8601 date. */
  at: string;
  source: Source;
}

export interface Entity {
  name: string;
  type: NodeType;
  observations: Observation[];
}

export interface Relation {
  from: string;
  to: string;
  type: RelationType;
  /** True when deduced from hints rather than read from configuration. */
  inferred: boolean;
  evidence?: string;
  source: Source;
}

export interface RelationFilter {
  from?: string;
  to?: string;
  type?: RelationType;
}

export interface GraphStore {
  upsertEntity(name: string, type: NodeType): Promise<void>;
  getEntity(name: string): Promise<Entity | undefined>;
  listEntities(type?: NodeType): Promise<Entity[]>;
  /** Also drops its observations and every relation touching it. */
  removeEntity(name: string): Promise<boolean>;
  addObservation(name: string, observation: Observation): Promise<void>;
  /** Removes the observations whose text starts with `prefix`. */
  removeObservations(name: string, prefix: string): Promise<void>;
  /** Replaces the relation if the same (from, to, type) already exists. */
  putRelation(relation: Relation): Promise<void>;
  removeRelation(from: string, to: string, type: RelationType): Promise<boolean>;
  relations(filter?: RelationFilter): Promise<Relation[]>;
  /** Entity names matching `text`, best first. */
  search(text: string, limit: number): Promise<string[]>;
  /** Adds many records at once; whatever already exists is kept and merged. */
  load(entities: Entity[], relations: Relation[]): Promise<void>;
  /** Groups many writes; stores without transactions can just run `fn`. */
  batch<T>(fn: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
