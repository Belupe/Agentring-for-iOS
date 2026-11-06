import type { Observation } from "./store.js";

/** Facts with a single current value, stored as observations reading `key: value`. */
export const FACT_KEYS = [
  "tier",
  "tier_source",
  "kind",
  "owner_project",
  "check",
  "restart",
  "repo_path",
  "status",
  "monitored",
  "image",
  "compose_project",
  "ports",
  "points_to",
  "protected_by",
  "uncertain",
] as const;
export type FactKey = (typeof FACT_KEYS)[number];

const FACT_PATTERN = new RegExp(`^(${FACT_KEYS.join("|")}): (.*)$`, "s");

export const NOTE_PREFIX = "note: ";

export function factText(key: FactKey, value: string): string {
  return `${key}: ${value}`;
}

export function factsOf(observations: Observation[]): Partial<Record<FactKey, string>> {
  const facts: Partial<Record<FactKey, string>> = {};
  for (const { text } of observations) {
    const match = FACT_PATTERN.exec(text);
    if (match?.[1] !== undefined && match[2] !== undefined) facts[match[1] as FactKey] = match[2];
  }
  return facts;
}

/** Everything that isn't a keyed fact: notes and incident summaries. */
export function notesOf(observations: Observation[]): string[] {
  return observations
    .filter(({ text }) => !FACT_PATTERN.test(text))
    .map(({ text }) => (text.startsWith(NOTE_PREFIX) ? text.slice(NOTE_PREFIX.length) : text));
}
