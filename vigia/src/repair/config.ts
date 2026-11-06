import { existsSync, readFileSync } from "node:fs";
import { flag } from "../flags.js";
import { m } from "../i18n/index.js";

export const MODEL = "claude-opus-5-5";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface RepairConfig {
  /** VIGIA_REPAIR_ENABLED. Off: no Anthropic client, and every repair request answers that repairs are off. */
  enabled: boolean;
  /** Undefined leaves the worker disabled. */
  apiKey: string | undefined;
  effort: Effort;
  /** The root helper's socket: the worker's only way to touch the machine. */
  helperSocket: string;
  /** Root-owned list of the phones whose signature counts. */
  approversFile: string;
  /** Where the fallback approval page is reachable, behind Cloudflare Access. Empty leaves approval links relative. */
  publicUrl: string;
  /** VIGIA_REPAIR_RULES_FILE's text, added to the repair prompt as the operator's own rules. */
  siteRules: string | undefined;
  approvalTtlMs: number;
  /** Asks the API where each request's prefix diverged from the one before. */
  cacheDiagnostics: boolean;
  /** Uploaded skills, by id. Empty leaves code execution out of the tool list. */
  skills: string[];
  maxMinutes: number;
  maxTurns: number;
  answerTimeoutMs: number;
  /** How long a doubt raised during a call waits for a spoken answer before it also goes out in writing. */
  liveCallHoldMs: number;
  /** Two probes this far apart: a restarted container can look fine and die again. */
  verifyDelayMs: number;
  /** How often an undelivered report is retried. */
  retryMs: number;
}

/** With repairs on, the key must come from a readable file: a broken setup stops the vigía at boot. */
function apiKey(env: NodeJS.ProcessEnv, enabled: boolean): string | undefined {
  if (!enabled) return undefined;
  const file = env.ANTHROPIC_API_KEY_FILE;
  if (!file) throw new Error("VIGIA_REPAIR_ENABLED is true but ANTHROPIC_API_KEY_FILE is not set");
  let key: string;
  try {
    key = readFileSync(file, "utf8").trim();
  } catch (err) {
    throw new Error(`ANTHROPIC_API_KEY_FILE unreadable: ${(err as Error).message}`);
  }
  if (!key) throw new Error("ANTHROPIC_API_KEY_FILE is empty");
  return key;
}

function positive(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return n;
}

/** Set but unreadable is a configuration error: the operator expects those rules to be in force. */
function siteRules(path: string | undefined): string | undefined {
  if (!path) return undefined;
  try {
    return readFileSync(path, "utf8").trim() || undefined;
  } catch (err) {
    throw new Error(`VIGIA_REPAIR_RULES_FILE unreadable: ${(err as Error).message}`);
  }
}

const switchedOn = (raw: string | undefined) => !/^(0|false|off|no)$/i.test(raw ?? "");

const EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

function effort(raw: string | undefined): Effort {
  if (!raw) return "medium";
  if (!EFFORTS.includes(raw)) throw new Error(`VIGIA_REPAIR_EFFORT must be one of ${EFFORTS.join(", ")}`);
  return raw as Effort;
}

export function loadRepairConfig(env: NodeJS.ProcessEnv, retryMs: number): RepairConfig {
  const enabled = flag(env, "VIGIA_REPAIR_ENABLED", false);
  return {
    enabled,
    apiKey: apiKey(env, enabled),
    effort: effort(env.VIGIA_REPAIR_EFFORT),
    cacheDiagnostics: switchedOn(env.VIGIA_REPAIR_CACHE_DIAGNOSTICS),
    helperSocket: env.VIGIA_REPAIR_SOCKET || "/run/vigia-repair.sock",
    approversFile: env.VIGIA_APPROVERS_FILE || "/etc/agentring/approvers.json",
    publicUrl: (env.VIGIA_PUBLIC_URL ?? "").replace(/\/+$/, ""),
    siteRules: siteRules(env.VIGIA_REPAIR_RULES_FILE),
    approvalTtlMs: positive(env, "VIGIA_APPROVAL_TTL_S", 1800) * 1000,
    skills: (env.VIGIA_REPAIR_SKILLS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    maxMinutes: positive(env, "VIGIA_REPAIR_MAX_MINUTES", 30),
    maxTurns: positive(env, "VIGIA_REPAIR_MAX_TURNS", 60),
    answerTimeoutMs: positive(env, "VIGIA_REPAIR_ANSWER_TIMEOUT_S", 12 * 3600) * 1000,
    liveCallHoldMs: positive(env, "VIGIA_REPAIR_LIVE_CALL_HOLD_S", 90) * 1000,
    verifyDelayMs: positive(env, "VIGIA_REPAIR_VERIFY_DELAY_S", 30) * 1000,
    retryMs,
  };
}

/** Why the worker can't run, in words the user reads when asking for a repair. */
export function disabledReason(cfg: RepairConfig): string | undefined {
  if (!cfg.enabled) return m().repair.disabledOff;
  if (!cfg.apiKey) return m().repair.disabledKey;
  if (!existsSync(cfg.helperSocket)) return m().repair.disabledSocket(cfg.helperSocket);
  return undefined;
}
