import { DatabaseSync } from "node:sqlite";
import type { Entity, GraphStore, NodeType, Observation, Relation, RelationFilter, RelationType, Source } from "./store.js";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS entities (
    name TEXT PRIMARY KEY,
    type TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS observations (
    id INTEGER PRIMARY KEY,
    entity TEXT NOT NULL REFERENCES entities(name) ON DELETE CASCADE,
    text TEXT NOT NULL,
    at TEXT NOT NULL,
    source TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS observations_entity ON observations(entity);
  CREATE TABLE IF NOT EXISTS relations (
    from_name TEXT NOT NULL REFERENCES entities(name) ON DELETE CASCADE,
    to_name TEXT NOT NULL REFERENCES entities(name) ON DELETE CASCADE,
    type TEXT NOT NULL,
    inferred INTEGER NOT NULL,
    evidence TEXT,
    source TEXT NOT NULL,
    PRIMARY KEY (from_name, to_name, type)
  );
  CREATE INDEX IF NOT EXISTS relations_to ON relations(to_name);
`;

const LIKE_ESCAPE = /[\\%_]/g;

interface ObservationRow {
  entity: string;
  text: string;
  at: string;
  source: Source;
}

interface RelationRow {
  from_name: string;
  to_name: string;
  type: RelationType;
  inferred: number;
  evidence: string | null;
  source: Source;
}

export interface SqliteStoreOptions {
  /** Set to false to force the LIKE fallback. */
  fts?: boolean;
}

export class SqliteGraphStore implements GraphStore {
  private readonly db: DatabaseSync;
  /** False when this SQLite build lacks FTS5: search then falls back to LIKE. */
  readonly hasFts: boolean;
  private batchDepth = 0;

  constructor(path: string, options: SqliteStoreOptions = {}) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA foreign_keys = ON");
    if (path !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec(SCHEMA);
    this.hasFts = options.fts !== false && this.tryCreateFts();
  }

  private tryCreateFts(): boolean {
    try {
      this.db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS entity_fts USING fts5(name, body)");
      return true;
    } catch {
      return false;
    }
  }

  private reindex(name: string): void {
    if (!this.hasFts) return;
    this.db.prepare("DELETE FROM entity_fts WHERE name = ?").run(name);
    const entity = this.db.prepare("SELECT name FROM entities WHERE name = ?").get(name);
    if (!entity) return;
    const rows = this.db.prepare("SELECT text FROM observations WHERE entity = ?").all(name) as unknown as { text: string }[];
    const body = rows.map((row) => row.text).join("\n");
    this.db.prepare("INSERT INTO entity_fts (name, body) VALUES (?, ?)").run(name, body);
  }

  async upsertEntity(name: string, type: NodeType): Promise<void> {
    this.db.prepare("INSERT INTO entities (name, type) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET type = excluded.type").run(name, type);
    this.reindex(name);
  }

  async getEntity(name: string): Promise<Entity | undefined> {
    const row = this.db.prepare("SELECT name, type FROM entities WHERE name = ?").get(name) as
      | { name: string; type: NodeType }
      | undefined;
    if (!row) return undefined;
    return { name: row.name, type: row.type, observations: this.observationsOf(row.name) };
  }

  private observationsOf(name: string): Observation[] {
    const rows = this.db
      .prepare("SELECT entity, text, at, source FROM observations WHERE entity = ? ORDER BY id")
      .all(name) as unknown as ObservationRow[];
    return rows.map(({ text, at, source }) => ({ text, at, source }));
  }

  async listEntities(type?: NodeType): Promise<Entity[]> {
    const rows = (
      type
        ? this.db.prepare("SELECT name, type FROM entities WHERE type = ? ORDER BY name").all(type)
        : this.db.prepare("SELECT name, type FROM entities ORDER BY name").all()
    ) as unknown as { name: string; type: NodeType }[];
    const observations = this.db.prepare("SELECT entity, text, at, source FROM observations ORDER BY id").all() as unknown as ObservationRow[];
    const byEntity = new Map<string, Observation[]>();
    for (const { entity, text, at, source } of observations) {
      const list = byEntity.get(entity);
      if (list) list.push({ text, at, source });
      else byEntity.set(entity, [{ text, at, source }]);
    }
    return rows.map((row) => ({ ...row, observations: byEntity.get(row.name) ?? [] }));
  }

  async removeEntity(name: string): Promise<boolean> {
    const result = this.db.prepare("DELETE FROM entities WHERE name = ?").run(name);
    this.reindex(name);
    return result.changes > 0;
  }

  async addObservation(name: string, observation: Observation): Promise<void> {
    this.db
      .prepare("INSERT INTO observations (entity, text, at, source) VALUES (?, ?, ?, ?)")
      .run(name, observation.text, observation.at, observation.source);
    this.reindex(name);
  }

  async removeObservations(name: string, prefix: string): Promise<void> {
    const pattern = `${prefix.replace(LIKE_ESCAPE, "\\$&")}%`;
    this.db.prepare("DELETE FROM observations WHERE entity = ? AND text LIKE ? ESCAPE '\\'").run(name, pattern);
    this.reindex(name);
  }

  async putRelation(relation: Relation): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO relations (from_name, to_name, type, inferred, evidence, source) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(from_name, to_name, type) DO UPDATE SET
           inferred = excluded.inferred, evidence = excluded.evidence, source = excluded.source`,
      )
      .run(relation.from, relation.to, relation.type, relation.inferred ? 1 : 0, relation.evidence ?? null, relation.source);
  }

  async removeRelation(from: string, to: string, type: RelationType): Promise<boolean> {
    const result = this.db.prepare("DELETE FROM relations WHERE from_name = ? AND to_name = ? AND type = ?").run(from, to, type);
    return result.changes > 0;
  }

  async relations(filter: RelationFilter = {}): Promise<Relation[]> {
    const clauses: string[] = [];
    const values: string[] = [];
    if (filter.from !== undefined) {
      clauses.push("from_name = ?");
      values.push(filter.from);
    }
    if (filter.to !== undefined) {
      clauses.push("to_name = ?");
      values.push(filter.to);
    }
    if (filter.type !== undefined) {
      clauses.push("type = ?");
      values.push(filter.type);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM relations ${where} ORDER BY from_name, to_name, type`)
      .all(...values) as unknown as RelationRow[];
    return rows.map((row) => ({
      from: row.from_name,
      to: row.to_name,
      type: row.type,
      inferred: row.inferred === 1,
      ...(row.evidence !== null ? { evidence: row.evidence } : {}),
      source: row.source,
    }));
  }

  async search(text: string, limit: number): Promise<string[]> {
    const terms = text.split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
    if (terms.length === 0) return [];
    if (this.hasFts) {
      // Quoted so user text can't be read as FTS5 query syntax.
      const match = terms.map((term) => `"${term}"*`).join(" ");
      const rows = this.db
        .prepare("SELECT name FROM entity_fts WHERE entity_fts MATCH ? ORDER BY rank LIMIT ?")
        .all(match, limit) as unknown as { name: string }[];
      return rows.map((row) => row.name);
    }
    const conditions = terms.map(() => "(e.name LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM observations o WHERE o.entity = e.name AND o.text LIKE ? ESCAPE '\\'))");
    const values = terms.flatMap((term) => {
      const pattern = `%${term.replace(LIKE_ESCAPE, "\\$&")}%`;
      return [pattern, pattern];
    });
    const rows = this.db
      .prepare(`SELECT e.name FROM entities e WHERE ${conditions.join(" AND ")} ORDER BY e.name LIMIT ?`)
      .all(...values, limit) as unknown as { name: string }[];
    return rows.map((row) => row.name);
  }

  async load(entities: Entity[], relations: Relation[]): Promise<void> {
    await this.batch(async () => {
      for (const { name, type, observations } of entities) {
        await this.upsertEntity(name, type);
        for (const observation of observations) await this.addObservation(name, observation);
      }
      for (const relation of relations) await this.putRelation(relation);
    });
  }

  async batch<T>(fn: () => Promise<T>): Promise<T> {
    if (this.batchDepth > 0) return fn();
    this.batchDepth += 1;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = await fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.batchDepth -= 1;
    }
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
