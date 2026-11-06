import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Root-owned and shared with the vigia-repair helper, which reads only this file and never anything from the vigía. */
export const POLICY_FILE = "/etc/agentring/vigia-repair.json";

/** Restarting these takes down the worker, every container or the way in, whatever the incident says. */
const DEFAULT_UNITS = [
  "agentring-vigia",
  "vigia-repair.*",
  "cerebro",
  "cloudflared.*",
  "dokploy.*",
  "docker",
  "containerd",
  "ssh",
  "sshd",
  "systemd-.*",
  "networking",
  "NetworkManager",
];
const DEFAULT_CONTAINERS = ["agentring-vigia", "cerebro", "mcp-memory", "cloudflared.*", "dokploy.*", "traefik.*", ".*-traefik"];
const DEFAULT_RUN_AS = "agentring";
const DEFAULT_PROJECTS_DIR = "/home/agentring";
const POLICY_KEYS = new Set(["run_as", "projects_dir", "protected"]);
const PROTECTED_KEYS = new Set(["units", "containers", "paths"]);
const USER_NAME = /^[a-z_][a-z0-9_-]{0,31}$/;

/** The agentring checkout: AGENTRING_CHECKOUT (set by the unit, as for the helper) or three levels above this file (vigia/{src,dist}/repair). */
export function checkoutDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.AGENTRING_CHECKOUT ? resolve(env.AGENTRING_CHECKOUT) : resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  return dir.replace(/\/+$/, "");
}

export interface RepairPolicy {
  runAs: string;
  projectsDir: string;
  protectedUnit(unit: string): boolean;
  protectedContainer(container: string): boolean;
  /** Holds credentials for everything, or is the worker itself: not even to read. */
  excludedPath(path: string): boolean;
}

interface PolicyFile {
  run_as?: unknown;
  projects_dir?: unknown;
  protected?: { units?: unknown; containers?: unknown; paths?: unknown };
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Same rule as the helper's absolute_dir: absolute, no empty, . or .. segments, no NUL or newline. */
function absoluteDir(value: unknown, key: string): string {
  if (typeof value !== "string" || !value.startsWith("/") || /[\0\n]/.test(value)) throw new Error(`${key} must be an absolute path`);
  const trimmed = value.replace(/\/+$/, "");
  const parts = trimmed.split("/").slice(1);
  if (parts.length === 0 || parts.some((p) => p === "" || p === "." || p === "..")) {
    throw new Error(`${key} must be an absolute path without . or .. segments`);
  }
  return trimmed;
}

function strings(value: unknown, key: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v === "")) throw new Error(`${key} must be a list of non-empty strings`);
  return value as string[];
}

function anchored(patterns: string[], suffix: string, key: string): RegExp {
  for (const p of patterns) {
    try {
      new RegExp(p);
    } catch {
      throw new Error(`${key}: invalid regular expression ${JSON.stringify(p)}`);
    }
  }
  return new RegExp(`^(?:${patterns.join("|")})${suffix}$`);
}

/**
 * Entries from the file only add to the built-in lists: the file can tighten the policy, never loosen it.
 * Validation matches the helper's parse_policy, so a file the helper refuses also stops the vigía.
 */
export function buildPolicy(raw: PolicyFile = {}, checkout: string = checkoutDir()): RepairPolicy {
  if (!isObject(raw)) throw new Error("the policy must be a JSON object");
  const unknown = Object.keys(raw).filter((k) => !POLICY_KEYS.has(k));
  if (unknown.length > 0) throw new Error(`unknown keys ${unknown.join(", ")} (allowed: ${[...POLICY_KEYS].join(", ")})`);
  const runAs = raw.run_as === undefined ? DEFAULT_RUN_AS : raw.run_as;
  if (typeof runAs !== "string" || !USER_NAME.test(runAs) || runAs === "root") throw new Error("run_as must be the name of an unprivileged user");
  const root = absoluteDir(raw.projects_dir === undefined ? DEFAULT_PROJECTS_DIR : raw.projects_dir, "projects_dir");
  const prot = raw.protected === undefined ? {} : raw.protected;
  if (!isObject(prot)) throw new Error("protected must be an object");
  const unknownProt = Object.keys(prot).filter((k) => !PROTECTED_KEYS.has(k));
  if (unknownProt.length > 0) throw new Error(`unknown keys protected.${unknownProt.join(", protected.")} (allowed: ${[...PROTECTED_KEYS].join(", ")})`);
  const units = anchored([...DEFAULT_UNITS, ...strings(prot.units, "protected.units")], "\\.service", "protected.units");
  const containers = anchored([...DEFAULT_CONTAINERS, ...strings(prot.containers, "protected.containers")], "", "protected.containers");
  const extraPaths = strings(prot.paths, "protected.paths").map((p) => absoluteDir(p, "protected.paths"));
  const builtIn = new RegExp(`^(?:${escape(checkout)}/(?:vigia|deploy|data)(?:/|$)|/etc/dokploy/compose/(?:authelia|lldap)-)`);
  return {
    runAs,
    projectsDir: root,
    protectedUnit: (unit) => units.test(unit),
    protectedContainer: (container) => containers.test(container),
    excludedPath: (path) => builtIn.test(path) || extraPaths.some((p) => path === p || path.startsWith(`${p}/`)),
  };
}

/** A missing file means the defaults; a malformed one stops the vigía, since a half-read policy would protect less. */
export function loadRepairPolicy(env: NodeJS.ProcessEnv = process.env): RepairPolicy {
  // VIGIA_REPAIR_POLICY_FILE exists for tests; install.sh keeps it out of the vigía's environment.
  const path = env.VIGIA_REPAIR_POLICY_FILE || POLICY_FILE;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return buildPolicy({}, checkoutDir(env));
    throw new Error(`${path} unreadable: ${(err as Error).message}`);
  }
  try {
    return buildPolicy(JSON.parse(text) as PolicyFile, checkoutDir(env));
  } catch (err) {
    throw new Error(`${path} is not a valid repair policy: ${(err as Error).message}`);
  }
}
