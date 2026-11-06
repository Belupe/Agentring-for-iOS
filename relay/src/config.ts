import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface Config {
  host: string;
  port: number;
  publicUrl: string;
  dataDir: string;
  agentName: string;
  /** Explicit API key from env; otherwise one is generated and persisted. */
  apiKey?: string;
  ringTimeoutS: number;
  insecureDev: boolean;
  livekit?: LiveKitConfig;
  apns?: ApnsConfig;
}

export interface ApnsConfig {
  /** Path to the AuthKey_XXXXXXXXXX.p8 from the Apple Developer portal. */
  keyFile: string;
  keyId: string;
  teamId: string;
  bundleId: string;
  /** Replaces both APNs hosts (tests). `http://` origins speak cleartext HTTP/2. */
  apiBase?: string;
}

export interface LiveKitConfig {
  /** URL handed to clients (phone and daemon) to join rooms, e.g. wss://relay.example.com. */
  publicUrl: string;
  /** URL the relay uses for LiveKit's server API (room service). */
  apiUrl: string;
  apiKey: string;
  apiSecret: string;
}

function env(name: string, fallback?: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

export function loadConfig(): Config {
  const dataDir = env("AGENTRING_DATA_DIR", "./data")!;
  const port = Number(env("PORT", "8080"));
  const publicUrl = env("AGENTRING_PUBLIC_URL", `http://localhost:${port}`)!.replace(/\/+$/, "");
  const insecureDev = env("AGENTRING_INSECURE_DEV") === "1";
  if (!publicUrl.startsWith("https://") && !insecureDev) {
    throw new Error(
      `AGENTRING_PUBLIC_URL must be https:// (got ${publicUrl}). Set AGENTRING_INSECURE_DEV=1 for local development only.`,
    );
  }

  let apns: ApnsConfig | undefined;
  const apnsVars = ["APNS_KEY_FILE", "APNS_KEY_ID", "APNS_TEAM_ID", "APNS_BUNDLE_ID"] as const;
  const apnsSet = apnsVars.filter((k) => env(k) !== undefined);
  if (apnsSet.length > 0) {
    if (apnsSet.length < apnsVars.length) {
      const missing = apnsVars.filter((k) => !apnsSet.includes(k));
      throw new Error(`Set all of ${apnsVars.join(", ")} to enable iOS push (missing ${missing.join(", ")})`);
    }
    apns = {
      keyFile: env("APNS_KEY_FILE")!,
      keyId: env("APNS_KEY_ID")!,
      teamId: env("APNS_TEAM_ID")!,
      bundleId: env("APNS_BUNDLE_ID")!,
      apiBase: env("APNS_API_BASE")?.replace(/\/+$/, ""),
    };
    for (const k of ["keyId", "teamId"] as const) {
      if (!/^[A-Z0-9]{10}$/.test(apns[k])) {
        throw new Error(`APNS_${k === "keyId" ? "KEY_ID" : "TEAM_ID"} must be the 10-character id from the Apple Developer portal`);
      }
    }
  }

  let livekit: LiveKitConfig | undefined;
  const lkKey = env("LIVEKIT_API_KEY");
  // Prefer a file (mounted read-only) so the secret never sits in the environment,
  // where `docker inspect` and deploy tooling would show it.
  const lkSecretFile = env("LIVEKIT_API_SECRET_FILE");
  const lkSecret = lkSecretFile ? readFileSync(lkSecretFile, "utf8").trim() : env("LIVEKIT_API_SECRET");
  if (lkKey || lkSecret) {
    if (!lkKey || !lkSecret) throw new Error("Set LIVEKIT_API_KEY and LIVEKIT_API_SECRET (or LIVEKIT_API_SECRET_FILE) to enable calls");
    // Anyone holding the secret can mint tokens for any call room.
    if (lkSecret.length < 32) throw new Error("LIVEKIT_API_SECRET must be at least 32 characters (generate one with: openssl rand -base64 32)");
    // By default LiveKit is served on the relay's own hostname (Caddy routes /rtc to it).
    const lkPublic = env("LIVEKIT_URL", publicUrl.replace(/^http/, "ws"))!.replace(/\/+$/, "");
    // The tunnel routes block /twirp/ on the public host, so with HOST set the API stays on the LAN.
    const host = env("HOST");
    const lkApiDefault = host ? `http://${host}:${env("LIVEKIT_PORT", "7880")}` : lkPublic.replace(/^ws/, "http");
    livekit = {
      publicUrl: lkPublic,
      apiUrl: env("LIVEKIT_API_URL", lkApiDefault)!.replace(/\/+$/, ""),
      apiKey: lkKey,
      apiSecret: lkSecret,
    };
  }

  return {
    host: env("HOST", "0.0.0.0")!,
    port,
    publicUrl,
    dataDir,
    agentName: env("AGENTRING_AGENT_NAME", "Agent")!,
    apiKey: env("AGENTRING_API_KEY"),
    ringTimeoutS: Number(env("AGENTRING_RING_TIMEOUT_S", "30")),
    insecureDev,
    apns,
    livekit,
  };
}

export function dbPath(cfg: Config): string {
  return cfg.dataDir === ":memory:" ? ":memory:" : join(cfg.dataDir, "relay.db");
}
