import { isTier } from "../brain.js";
import { factsOf, notesOf } from "../facts.js";
import type { Snapshot } from "../snapshot.js";
import type { Entity } from "../store.js";
import { m } from "../../i18n/index.js";

const SERVICE_LIKE = new Set(["service", "host", "vm"]);
/** Notes the operator writes to flag a tier, in either language. */
const FLAGGED = /^(?:Review|Decided|Revisar|Decidido)/;
const DECIDED = /^(?:Decided|Decidido)/;

function row(entity: Entity): string {
  const facts = factsOf(entity.observations);
  const note = notesOf(entity.observations).find((text) => FLAGGED.test(text));
  return `| \`${entity.name}\` | ${entity.type === "service" ? (facts.kind ?? "") : entity.type} | ${facts.status ?? ""} | ${note ?? ""} |`;
}

function table(entities: Entity[]): string[] {
  return [m().review.serviceTable, "|---|---|---|---|", ...entities.map(row)];
}

/** The human view of a snapshot: what the user has to confirm. */
export function renderReview(snapshot: Snapshot): string {
  const services = snapshot.entities.filter(({ type }) => SERVICE_LIKE.has(type));
  const tierOf = (entity: Entity) => {
    const { tier } = factsOf(entity.observations);
    return isTier(tier) ? tier : "P2";
  };
  const sourceOf = (entity: Entity) => factsOf(entity.observations).tier_source;
  const t = m().review;
  const lines = [
    t.title,
    "",
    t.generated,
    "",
    "```sh",
    `cerebro/bin/cerebro update ${t.servicePlaceholder} --tier P1`,
    "```",
    "",
  ];
  for (const tier of ["P1", "P3"] as const) {
    const fixed = services.filter((entity) => tierOf(entity) === tier);
    lines.push(t.fixed(tier), "", ...table(fixed), "");
  }
  const decided = services.flatMap((entity) => {
    const note = notesOf(entity.observations).find((text) => DECIDED.test(text));
    return note ? [`- \`${entity.name}\`: ${tierOf(entity)}. ${note}`] : [];
  });
  lines.push(t.resolved(decided.length), "", ...decided, "");
  const proposed = services.filter((entity) => sourceOf(entity) === "proposed");
  lines.push(t.proposed(proposed.length), "", t.proposedNote, "");
  const byProject = new Map<string, Entity[]>();
  for (const entity of proposed) {
    const project = factsOf(entity.observations).owner_project ?? t.noProject;
    byProject.set(project, [...(byProject.get(project) ?? []), entity]);
  }
  for (const [project, entities] of [...byProject].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`### ${project}`, "", ...table(entities), "");
  }
  const doubts = snapshot.entities.flatMap((entity) => {
    const { uncertain } = factsOf(entity.observations);
    return uncertain ? [`- \`${entity.name}\`: ${uncertain}`] : [];
  });
  lines.push(t.doubts(doubts.length), "", ...doubts, "");
  const inferred = snapshot.relations.filter(({ inferred: guessed }) => guessed);
  lines.push(t.inferred(inferred.length), "", t.inferredNote, "", t.relationTable, "|---|---|---|---|");
  for (const { from, to, type, evidence } of inferred) lines.push(`| \`${from}\` | ${type} | \`${to}\` | ${evidence ?? ""} |`);
  return `${lines.join("\n")}\n`;
}
