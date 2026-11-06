import type Anthropic from "@anthropic-ai/sdk";
import { m } from "../i18n/index.js";

type ToolDefinition = Anthropic.Beta.BetaTool;

const str = (description: string) => ({ type: "string", description });

function tool(name: string, description: string, properties: Record<string, object>, required: string[]): ToolDefinition {
  return {
    name,
    description,
    // Tool inputs can be whole config snippets; the price is validating them here, which validateInput does.
    eager_input_streaming: true,
    input_schema: { type: "object", properties, required, additionalProperties: false },
  };
}

const container = str("Exact container name");
const unit = str("systemd unit, including .service");
const path = str("Absolute path inside the affected project");
const why = str("What it is needed for, in one sentence: the operator sees it next to the action's details");
const full = { type: "boolean", description: "true for the whole output. It costs more: use it only when the summary is not enough" };

/** Sorted by name: the list renders first in the prompt, so its bytes must never vary. English only: the system prompt sets the language of the answer. */
export const TOOLS: ToolDefinition[] = [
  tool(
    "ask_local",
    "Answers a short question about the infrastructure from the Cerebro and the incident log. Use it before ask_user for anything an inventory or an earlier incident can answer. It is free and instant.",
    { question: str("The question, in one sentence") },
    ["question"],
  ),
  tool(
    "ask_user",
    "Asks the operator something only they can decide, for example whether sessions may be cut. The repair stops until they answer, sometimes for hours, so put all your questions in a single call. If there are three or more, or they are important, they will be asked to take a call: do not guess.",
    { questions: { type: "array", items: { type: "string" }, description: "The questions, each one self-contained" } },
    ["questions"],
  ),
  tool(
    "cerebro_read",
    "Reads Cerebro entities by exact name, with their observations and relations. Use it after cerebro_search to see how something is checked or restarted.",
    { names: { type: "array", items: { type: "string" }, description: "Exact names" } },
    ["names"],
  ),
  tool(
    "cerebro_search",
    "Searches the infrastructure graph. Use it when the service sheet is not enough.",
    { text: str("Words to search for") },
    ["text"],
  ),
  tool(
    "compose_up",
    "Recreates a service's container from its compose file, without touching its dependencies or the rest of the project, to apply edit_compose or set_env_var. Needs the operator's signed approval on their phone. If it does not start, it rolls back on its own.",
    { container, why },
    ["container", "why"],
  ),
  tool("disk_usage", "Disk and memory of the server. Use it if the logs point to lack of space or to OOM.", {}, []),
  tool(
    "docker_inspect",
    "State, restarts, health, image and mounts of a container of the affected service or of its dependencies. Does not return environment variables.",
    { container },
    ["container"],
  ),
  tool(
    "docker_logs",
    "Last log lines of a container of the affected service or of its dependencies, with repeated lines grouped and, if there are many, only warnings, errors and the last lines.",
    { container, tail: { type: "integer", description: "Lines, 500 at most. Default 100" }, full },
    ["container"],
  ),
  tool("docker_ps", "Name, image and state of the containers of the affected service, of its dependencies and of any container down or unhealthy on the server, plus how many are left out.", { full }, []),
  tool(
    "edit_compose",
    "Changes an exact piece of text in the container's compose file. Only environment, healthcheck, restart, memory and CPU limits, and that service's image tag are accepted: anything else is refused without asking. Needs the operator's signed approval. compose_up is needed afterwards.",
    { container, old_text: str("Current text, exact and unique in the file"), new_text: str("New text"), why },
    ["container", "old_text", "new_text", "why"],
  ),
  tool(
    "edit_config",
    "Changes an exact piece of text in a configuration file of the affected project. old_text must appear exactly once in what read_config returned, and cannot include a *** mask. Files in the service's editable_files are changed directly; any other file needs the operator's signed approval. A copy is saved first. .env files and key files are out of scope. A restart is needed afterwards for the change to apply.",
    { path, old_text: str("Current text, exact and unique in the file"), new_text: str("New text") },
    ["path", "old_text", "new_text"],
  ),
  tool(
    "finish_repair",
    "Closes the repair and gives your report. Always call it when you are done, whether or not you fixed the service. If you say it is repaired, the vigía checks with its probes: if it is still down, it hands the repair back to you.",
    {
      repaired: { type: "boolean", description: "true if you believe the service works" },
      title: str("Email subject: what was repaired, in one line"),
      found: str("What you found: the real cause"),
      changed: str("What you changed, or \"nothing\""),
      verified: str("How you checked that it works"),
    },
    ["repaired", "title", "found", "changed", "verified"],
  ),
  tool(
    "no_doubts",
    "Says you have no questions for the operator. Use it only when a system message asks you to choose between this and ask_user. It is free, touches nothing and lets you carry on.",
    {},
    [],
  ),
  tool(
    "read_config",
    "Reads a configuration file of the affected project, with secrets masked. .env files and key files are out of scope.",
    { path },
    ["path"],
  ),
  tool("restart_container", "Restarts a container of the affected service. It only works on the service's own containers, not on those of its dependencies. On a P1 service it needs the operator's signed approval.", { container }, ["container"]),
  tool("restart_unit", "Restarts a systemd unit of the affected service. It only works on the service's own units. On a P1 service it needs the operator's signed approval.", { unit }, ["unit"]),
  tool(
    "set_env_var",
    "Changes a variable that already exists in the affected service's environment file, and only that one. Returns neither the file's contents nor the previous value. Give container or unit, one of the two. If the value is a secret, leave out value: the operator will type it on their phone and it will not pass through you. Needs their signed approval. A restart or compose_up is needed afterwards.",
    { container, unit, name: str("Variable name"), value: str("New value, if it is not a secret"), why },
    ["name", "why"],
  ),
  tool(
    "systemd_logs",
    "Last journal lines of a unit of the affected service or of its dependencies, with repeated lines grouped and, if there are many, only warnings, errors and the last lines.",
    { unit, lines: { type: "integer", description: "Lines, 500 at most. Default 100" }, full },
    ["unit"],
  ),
  tool("systemd_status", "State of a unit of the affected service or of its dependencies.", { unit }, ["unit"]),
];

export const TOOL_NAMES: ReadonlySet<string> = new Set(TOOLS.map((t) => t.name));

function typeMatches(value: unknown, schema: { type?: string; items?: { type?: string } }): boolean {
  switch (schema.type) {
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return Number.isInteger(value);
    case "array":
      return Array.isArray(value) && value.every((item) => typeMatches(item, schema.items ?? {}));
    default:
      return false;
  }
}

/**
 * With eager input streaming the API no longer validates, and the SDK's tolerant parser
 * can hand back a truncated object. Returns what is wrong, or undefined.
 */
export function validateInput(name: string, input: unknown): string | undefined {
  const schema = TOOLS.find((t) => t.name === name)?.input_schema;
  const t = m().guard;
  if (!schema) return t.unknownTool(name);
  if (typeof input !== "object" || input === null || Array.isArray(input)) return t.notObject;
  const record = input as Record<string, unknown>;
  const properties = (schema.properties ?? {}) as Record<string, { type?: string; items?: { type?: string } }>;
  for (const key of schema.required ?? []) if (!(key in record)) return t.missing(key);
  for (const [key, value] of Object.entries(record)) {
    const property = properties[key];
    if (!property) return t.fieldNotAllowed(key);
    if (!typeMatches(value, property)) return t.wrongType(key);
  }
  return undefined;
}
