import { parse } from "yaml";
import { m } from "../i18n/index.js";

const MAX_ALIASES = 100;

const inProject = (path: unknown) => typeof path === "string" && !path.startsWith("/") && !path.split("/").includes("..");

const asRecord = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/**
 * First filter, before `docker compose config` is allowed to read the file: that command follows
 * `include`, `extends` and `env_file` on its own. The real validation runs on the helper, over its
 * normalized output, and compares against what is running.
 */
export function composeProblems(text: string): string[] {
  let doc: unknown;
  try {
    doc = parse(text, { maxAliasCount: MAX_ALIASES, uniqueKeys: true });
  } catch (err) {
    return [m().host.notYaml((err as Error).message.split("\n")[0] ?? "")];
  }
  const root = asRecord(doc);
  if (typeof root.services !== "object" || root.services === null) return [m().host.noServices];
  const problems: string[] = [];
  if (root.include !== undefined) problems.push("include");
  for (const [name, raw] of Object.entries(asRecord(root.services))) {
    const service = asRecord(raw);
    if (service.extends !== undefined) problems.push(`${name}: extends`);
    if (service.build !== undefined) problems.push(`${name}: build`);
    const envFiles = [service.env_file].flat().filter((f) => f !== undefined);
    for (const entry of envFiles) {
      const path = typeof entry === "string" ? entry : asRecord(entry).path;
      if (!inProject(path)) problems.push(m().host.envFileOutside(name));
    }
  }
  for (const block of ["secrets", "configs"]) {
    for (const [name, raw] of Object.entries(asRecord(root[block]))) {
      const file = asRecord(raw).file;
      if (file !== undefined && !inProject(file)) problems.push(m().host.fileOutside(block, name));
    }
  }
  for (const [name, raw] of Object.entries(asRecord(root.volumes))) {
    if (asRecord(raw).driver_opts !== undefined) problems.push(`volumes.${name}: driver_opts`);
  }
  return problems;
}
