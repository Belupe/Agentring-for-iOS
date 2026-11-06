import type { GraphBrain } from "../brain.js";
import { FACT_KEYS, factsOf, NOTE_PREFIX, type FactKey } from "../facts.js";
import type { Entity } from "../store.js";
import type { Collected } from "./build.js";

function factSource(entity: Entity | undefined, key: FactKey): string | undefined {
  return entity?.observations.find(({ text }) => text.startsWith(`${key}: `))?.source;
}

function isCollected(entity: Entity): boolean {
  return entity.observations.some(({ source }) => source === "collector");
}

/**
 * Refreshes the graph from reality. Manual facts win, so a corrected tier or restart command stays.
 * Nodes that vanish are marked `status: gone` rather than deleted: a person decides when they're really gone.
 */
export async function applyCollected(brain: GraphBrain, collected: Collected, at: string): Promise<void> {
  const { store } = brain;
  await store.batch(async () => {
    const present = new Set(collected.nodes.map(({ name }) => name));
    for (const { name, type, facts, notes } of collected.nodes) {
      const current = await store.getEntity(name);
      await brain.upsertNode(name, type);
      for (const [key, value] of Object.entries(facts) as [FactKey, string][]) {
        if (factSource(current, key) !== "manual") await brain.setFact(name, key, value, "collector", at);
      }
      for (const key of FACT_KEYS) {
        if (facts[key] === undefined && factSource(current, key) === "collector") await store.removeObservations(name, `${key}: `);
      }
      const stale = current?.observations.filter(({ text, source }) => source === "collector" && text.startsWith(NOTE_PREFIX)) ?? [];
      for (const { text } of stale) {
        if (!notes.includes(text.slice(NOTE_PREFIX.length))) await store.removeObservations(name, text);
      }
      for (const note of notes) await brain.addNote(name, note, "collector", at);
    }
    for (const entity of await store.listEntities()) {
      if (!present.has(entity.name) && isCollected(entity) && factsOf(entity.observations).status !== "gone") {
        await brain.setFact(entity.name, "status", "gone", "collector", at);
      }
    }
    const fresh = new Set(collected.relations.map(({ from, to, type }) => `${from}\0${to}\0${type}`));
    for (const relation of await store.relations()) {
      if (relation.source === "collector" && !fresh.has(`${relation.from}\0${relation.to}\0${relation.type}`)) {
        await store.removeRelation(relation.from, relation.to, relation.type);
      }
    }
    const manual = new Set((await store.relations()).filter(({ source }) => source === "manual").map(({ from, to, type }) => `${from}\0${to}\0${type}`));
    for (const relation of collected.relations) {
      if (!manual.has(`${relation.from}\0${relation.to}\0${relation.type}`)) await brain.link({ ...relation, source: "collector" });
    }
  });
}
