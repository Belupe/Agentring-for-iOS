import { randomBytes } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import type { Brain, ServiceInfo } from "../contracts.js";
import type { Bitacora } from "../detect/bitacora.js";
import type { IncidentRecord, RepairRequest } from "../detect/types.js";
import { actionLabel, EVENT } from "../detect/events.js";
import { m } from "../i18n/index.js";
import { collapseLines } from "./trim.js";

const RECENT_INCIDENTS = 5;
const RECENT_EVENTS = 30;
const HISTORY_WINDOW = 200;
/** Dated observations are incident summaries: past model output, which stays out of the system prompt. */
const INCIDENT_NOTE = /^\d{4}-\d{2}-\d{2}: /;

/** The cached system prompt: generic rules always, then the operator's own rules from VIGIA_REPAIR_RULES_FILE. */
export function staticSystem(siteRules?: string): string {
  const t = m().repair;
  const site = siteRules?.trim();
  return [t.system, t.genericRules, ...(site ? [`${t.siteRules}\n${site}`] : [])].join("\n\n");
}

export interface ServiceSheet {
  service: ServiceInfo | undefined;
  dependencies: ServiceInfo[];
  /** Names only: their details aren't needed to repair, and the list can be long. */
  dependents: string[];
  projectRoot: string | undefined;
  editable: string[];
}

/** Every array sorted and every key fixed: this text sits inside the cached prefix. */
export function renderSheet(name: string, sheet: ServiceSheet): string {
  const render = (s: ServiceInfo) => ({
    name: s.name,
    kind: s.kind,
    tier: s.tier,
    resources: [...s.resources].sort(),
    depends_on: [...s.dependsOn].sort(),
    notes: s.notes.filter((n) => !INCIDENT_NOTE.test(n)),
  });
  return `${m().repair.sheetIntro}\n${JSON.stringify(
    {
      service: sheet.service ? render(sheet.service) : { name, unknown: m().repair.unknownService },
      project_root: sheet.projectRoot ?? null,
      editable_files: [...sheet.editable].sort(),
      dependencies: [...sheet.dependencies].sort((a, b) => a.name.localeCompare(b.name)).map(render),
      dependents: [...sheet.dependents].sort(),
    },
    null,
    1,
  )}`;
}

export async function loadSheet(brain: Brain, name: string, projectRoot: string | undefined, editable: string[]): Promise<ServiceSheet> {
  const service = await brain.service(name);
  const dependencies = await Promise.all((service?.dependsOn ?? []).map((d) => brain.service(d)));
  const impact = await brain.impactOf(name);
  return {
    service,
    dependencies: dependencies.filter((d): d is ServiceInfo => d !== undefined),
    dependents: impact.map((s) => s.name),
    projectRoot,
    editable,
  };
}

export function systemBlocks(serviceName: string, sheet: ServiceSheet, siteRules?: string): Anthropic.Beta.BetaTextBlockParam[] {
  return [
    { type: "text", text: staticSystem(siteRules), cache_control: { type: "ephemeral" } },
    { type: "text", text: renderSheet(serviceName, sheet), cache_control: { type: "ephemeral" } },
  ];
}

function recentHistory(bitacora: Bitacora, incident: IncidentRecord): string[] {
  const earlier = bitacora
    .list(HISTORY_WINDOW)
    .filter((i) => i.service === incident.service && i.id !== incident.id)
    .slice(0, RECENT_INCIDENTS);
  return earlier.map((i) => {
    const reports = bitacora.events(i.id).filter((e) => e.action === EVENT.repairReport).map((e) => e.detail);
    return [`- ${new Date(i.startedAt).toISOString().slice(0, 10)}: ${i.cause} (${i.resolution ?? i.state})`, ...reports].join("\n");
  });
}

/** A log line can't close a tag, and the tag's name can't be guessed. */
const inert = (text: string) => text.replaceAll("<", "&lt;");

/**
 * Everything that changes per repair goes here, after the last cache breakpoint. All of it
 * came from logs and earlier model output, so all of it is data. The request isn't in it.
 */
export function userBrief(bitacora: Bitacora, incident: IncidentRecord, now: number, mark = randomBytes(6).toString("hex")): string {
  const t = m().repair;
  const tag = `${t.dataTag}_${mark}`;
  const events = bitacora.events(incident.id).slice(-RECENT_EVENTS);
  const history = recentHistory(bitacora, incident);
  const body = [
    t.triageSheet,
    JSON.stringify(
      {
        incident: incident.id,
        service: incident.service,
        tier: incident.tier,
        since: new Date(incident.startedAt).toISOString(),
        cause: incident.cause,
        evidence: collapseLines(incident.evidence),
        affected: incident.affected,
        resources: incident.resources.map((r) => ({ kind: r.kind, resource: r.resource, url: r.url })),
      },
      null,
      1,
    ),
    "",
    t.incidentLog,
    ...events.map((e) => `- ${new Date(e.at).toISOString()} ${e.by}: ${actionLabel(e.action)}${e.detail ? `. ${collapseLines(e.detail.split("\n")).join("\n")}` : ""}`),
    "",
    t.earlierIncidents,
    ...(history.length > 0 ? history : [t.none]),
  ].join("\n");
  return [t.now(new Date(now).toISOString()), "", `<${tag}>`, inert(body), `</${tag}>`].join("\n");
}

/** The operator's channel: a system message after the data, which no log line can reach. */
export const operatorRequest = (request: RepairRequest) => m().repair.operatorRequest(request.note);

/** Only in a repair asked for on a call. Goes with the request, after the cached prefix, so the prefix stays the same for all. */
export const liveCallRule = () => m().repair.liveCallRule;
