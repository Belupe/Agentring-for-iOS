import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GraphBrain } from "./brain.js";
import { assertNoSecret } from "./secrets.js";
import type { Entity, GraphStore, Observation, Relation } from "./store.js";

/**
 * The store-neutral, git-tracked form of the graph: entities, observations and relations in one
 * JSON-object-per-line file each, sorted for clean diffs. Any GraphStore can import it.
 */
export interface Snapshot {
  entities: Entity[];
  relations: Relation[];
}

export type ImportMode =
  /** The snapshot is authoritative: other nodes go, and only incident observations survive. */
  | "replace"
  /** Only adds. For a store others write to directly, where replacing would drop their nodes. */
  | "merge";

const ENTITIES_FILE = "entities.jsonl";
const OBSERVATIONS_FILE = "observations.jsonl";
const RELATIONS_FILE = "relations.jsonl";

function parseLines<T>(content: string): T[] {
  return content
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as T);
}

function toLines(items: unknown[]): string {
  return items.map((item) => JSON.stringify(item)).join("\n") + "\n";
}

export async function readSnapshot(dir: string): Promise<Snapshot> {
  const entities = parseLines<Omit<Entity, "observations">>(await readFile(join(dir, ENTITIES_FILE), "utf8"));
  const observations = parseLines<Observation & { entity: string }>(await readFile(join(dir, OBSERVATIONS_FILE), "utf8"));
  const byEntity = new Map<string, Observation[]>();
  for (const { entity, ...observation } of observations) {
    byEntity.set(entity, [...(byEntity.get(entity) ?? []), observation]);
  }
  return {
    entities: entities.map((entity) => ({ ...entity, observations: byEntity.get(entity.name) ?? [] })),
    relations: parseLines<Relation>(await readFile(join(dir, RELATIONS_FILE), "utf8")),
  };
}

export async function writeSnapshot(dir: string, snapshot: Snapshot): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, ENTITIES_FILE), toLines(snapshot.entities.map(({ name, type }) => ({ name, type }))));
  await writeFile(
    join(dir, OBSERVATIONS_FILE),
    toLines(snapshot.entities.flatMap(({ name, observations }) => observations.map((observation) => ({ entity: name, ...observation })))),
  );
  await writeFile(join(dir, RELATIONS_FILE), toLines(snapshot.relations));
}

export async function exportSnapshot(store: GraphStore): Promise<Snapshot> {
  return { entities: await store.listEntities(), relations: await store.relations() };
}

export async function importSnapshot(brain: GraphBrain, snapshot: Snapshot, mode: ImportMode = "replace"): Promise<void> {
  const { store } = brain;
  for (const { name, observations } of snapshot.entities) {
    assertNoSecret(name);
    for (const { text } of observations) assertNoSecret(text);
  }
  await store.batch(async () => {
    const incidents = new Map<string, Observation[]>();
    if (mode === "replace") {
      for (const entity of await store.listEntities()) {
        incidents.set(entity.name, entity.observations.filter(({ source }) => source === "incident"));
        await store.removeEntity(entity.name);
      }
    }
    const entities = snapshot.entities.map((entity) => {
      const kept = (incidents.get(entity.name) ?? []).filter(({ text }) => !entity.observations.some((own) => own.text === text));
      return { ...entity, observations: [...entity.observations, ...kept] };
    });
    await store.load(entities, snapshot.relations);
  });
}
