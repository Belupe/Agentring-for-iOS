import { isTier, type GraphBrain } from "./brain.js";
import type { FactKey } from "./facts.js";
import { NODE_TYPES, RELATION_TYPES, type NodeType, type RelationType } from "./store.js";

export const EDITABLE_FACTS = ["kind", "owner_project", "check", "restart", "repo_path", "status"] as const satisfies readonly FactKey[];

export interface NodeEdit {
  tier?: string;
  kind?: string;
  owner_project?: string;
  check?: string;
  restart?: string;
  repo_path?: string;
  status?: string;
  notes?: string[];
}

export function parseNodeType(value: unknown): NodeType {
  if (typeof value === "string" && (NODE_TYPES as readonly string[]).includes(value)) return value as NodeType;
  throw new Error(`Invalid node type (use one of ${NODE_TYPES.join(", ")})`);
}

export function parseRelationType(value: unknown): RelationType {
  if (typeof value === "string" && (RELATION_TYPES as readonly string[]).includes(value)) return value as RelationType;
  throw new Error(`Invalid relation type (use one of ${RELATION_TYPES.join(", ")})`);
}

/** A person or Claude deciding: these facts win over later collector refreshes. */
export async function applyEdit(brain: GraphBrain, name: string, edit: NodeEdit): Promise<void> {
  if (edit.tier !== undefined) {
    if (!isTier(edit.tier)) throw new Error("Invalid tier (use P1, P2 or P3)");
    await brain.setFact(name, "tier", edit.tier, "manual");
    await brain.setFact(name, "tier_source", "user", "manual");
  }
  for (const key of EDITABLE_FACTS) {
    const value = edit[key];
    if (value !== undefined) await brain.setFact(name, key, value, "manual");
  }
  for (const note of edit.notes ?? []) await brain.addNote(name, note, "manual");
}
