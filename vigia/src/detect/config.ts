import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { flag } from "../flags.js";

export interface WatchConfig {
  lanIp: string;
  hostName: string;
  timeZone: string;
  recheckMs: number;
  correlationMs: number;
  massThreshold: number;
  /** A new failure in this long after a mass incident opened joins it. */
  massAttachMs: number;
  cooldownMs: number;
  recoveryStableMs: number;
  reprobeMs: number;
  retryMs: number;
  tickMs: number;
  restartWindowMs: number;
  restartThreshold: number;
  systemdPollMs: number;
  dockerSocket: string;
  diskPaths: string[];
  wanProbes: string[];
  hookSecret: string | undefined;
  /** Same key as the calendar API. */
  apiKey: string | undefined;
  relayUrl: string;
  relayApiKey: string | undefined;
  agentName: string;
  smtp2goApiKey: string | undefined;
  /** Off means no email is ever sent: every send fails and the other channels carry the alert. */
  emailEnabled: boolean;
  emailTo: string | undefined;
  emailFrom: string | undefined;
  digestHour: number;
  /** Off means the vigía never rings: what would have been a call goes out as message and email. */
  callsEnabled: boolean;
  /** Until the voice AI exists a call is silent, so an answered call still gets the written summary. */
  voiceAi: boolean;
  unifi: { url: string; apiKey: string; site: string; wan: string | undefined; insecureTls: boolean } | undefined;
}

function seconds(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback * 1000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number of seconds`);
  return n * 1000;
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new Error(`${name} must be an integer >= ${min}`);
  return n;
}

function secret(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const inline = env[name];
  if (inline) return inline;
  const file = env[`${name}_FILE`];
  if (!file) return undefined;
  try {
    return readFileSync(file, "utf8").trim() || undefined;
  } catch (err) {
    // Message only: the relay may not be installed yet, and this must not stop email alerts.
    console.error(`${name}_FILE unreadable: ${(err as Error).message}`);
    return undefined;
  }
}

const list = (raw: string | undefined, fallback: string[]) =>
  raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : fallback;

/** With email on, a missing setting is a startup error rather than alerts that silently never leave. */
function emailSettings(env: NodeJS.ProcessEnv) {
  const enabled = flag(env, "VIGIA_EMAIL_ENABLED", false);
  if (!enabled) return { emailEnabled: false, smtp2goApiKey: undefined, emailTo: undefined, emailFrom: undefined };
  const missing = [
    ...(env.SMTP2GO_API_KEY || env.SMTP2GO_API_KEY_FILE ? [] : ["SMTP2GO_API_KEY_FILE"]),
    ...(env.VIGIA_EMAIL_TO ? [] : ["VIGIA_EMAIL_TO"]),
    ...(env.VIGIA_EMAIL_FROM ? [] : ["VIGIA_EMAIL_FROM"]),
  ];
  if (missing.length > 0) throw new Error(`VIGIA_EMAIL_ENABLED is true but ${missing.join(", ")} is not set`);
  const key = strictSecret(env, "SMTP2GO_API_KEY");
  return { emailEnabled: true, smtp2goApiKey: key, emailTo: env.VIGIA_EMAIL_TO, emailFrom: env.VIGIA_EMAIL_FROM };
}

/** Like `secret`, but an unreadable or empty file is an error: the feature that needs it was switched on. */
export function strictSecret(env: NodeJS.ProcessEnv, name: string): string {
  const inline = env[name];
  if (inline) return inline;
  const file = env[`${name}_FILE`];
  let value: string | undefined;
  try {
    value = file ? readFileSync(file, "utf8").trim() : undefined;
  } catch (err) {
    throw new Error(`${name}_FILE unreadable: ${(err as Error).message}`);
  }
  if (!value) throw new Error(`${name}_FILE is ${file ? "empty" : "not set"}`);
  return value;
}

export function loadWatchConfig(env: NodeJS.ProcessEnv, lanIp: string): WatchConfig {
  const unifiUrl = env.VIGIA_UNIFI_URL;
  const unifiKey = secret(env, "VIGIA_UNIFI_API_KEY");
  return {
    lanIp,
    hostName: env.VIGIA_HOST_NAME || hostname(),
    timeZone: env.VIGIA_TIMEZONE ?? "Europe/Madrid",
    recheckMs: seconds(env, "VIGIA_RECHECK_S", 70),
    correlationMs: seconds(env, "VIGIA_CORRELATION_S", 20),
    massThreshold: integer(env, "VIGIA_MASS_THRESHOLD", 4, 2),
    massAttachMs: seconds(env, "VIGIA_MASS_ATTACH_S", 600),
    cooldownMs: seconds(env, "VIGIA_COOLDOWN_S", 1800),
    recoveryStableMs: seconds(env, "VIGIA_RECOVERY_STABLE_S", 120),
    reprobeMs: seconds(env, "VIGIA_REPROBE_S", 30),
    retryMs: seconds(env, "VIGIA_RETRY_S", 300),
    tickMs: seconds(env, "VIGIA_TICK_S", 5),
    restartWindowMs: seconds(env, "VIGIA_RESTART_WINDOW_S", 600),
    restartThreshold: integer(env, "VIGIA_RESTART_THRESHOLD", 3, 2),
    systemdPollMs: seconds(env, "VIGIA_SYSTEMD_POLL_S", 30),
    dockerSocket: env.VIGIA_DOCKER_SOCKET ?? "/var/run/docker.sock",
    diskPaths: list(env.VIGIA_DISK_PATHS, ["/"]),
    wanProbes: list(env.VIGIA_WAN_PROBES, ["https://1.1.1.1/cdn-cgi/trace", "https://dns.google/generate_204"]),
    hookSecret: secret(env, "VIGIA_HOOK_SECRET"),
    apiKey: secret(env, "VIGIA_API_KEY"),
    relayUrl: (env.VIGIA_RELAY_URL || `http://${lanIp}:${env.PORT || 8080}`).replace(/\/+$/, ""),
    relayApiKey: secret(env, "VIGIA_RELAY_API_KEY"),
    agentName: env.VIGIA_AGENT_NAME ?? "Vigía",
    ...emailSettings(env),
    digestHour: integer(env, "VIGIA_DIGEST_HOUR", 8, 0),
    callsEnabled: flag(env, "VIGIA_CALLS_ENABLED", true),
    voiceAi: env.VIGIA_VOICE_AI === "1",
    unifi:
      unifiUrl && unifiKey
        ? {
            url: unifiUrl.replace(/\/+$/, ""),
            apiKey: unifiKey,
            site: env.VIGIA_UNIFI_SITE ?? "default",
            wan: env.VIGIA_UNIFI_WAN || undefined,
            insecureTls: env.VIGIA_UNIFI_INSECURE_TLS === "1",
          }
        : undefined,
  };
}
