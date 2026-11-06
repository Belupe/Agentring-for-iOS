import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

function baseEnv() {
  process.env.AGENTRING_PUBLIC_URL = "https://relay.test";
  process.env.AGENTRING_DATA_DIR = ":memory:";
  delete process.env.LIVEKIT_API_KEY;
  delete process.env.LIVEKIT_API_SECRET;
  delete process.env.LIVEKIT_API_SECRET_FILE;
  delete process.env.LIVEKIT_URL;
  delete process.env.LIVEKIT_API_URL;
  delete process.env.LIVEKIT_PORT;
  delete process.env.HOST;
}

describe("LiveKit config", () => {
  it("reads the secret from a file and defaults the URLs to the relay's host", () => {
    baseEnv();
    const dir = mkdtempSync(join(tmpdir(), "agentring-"));
    writeFileSync(join(dir, "secret"), "s".repeat(40) + "\n");
    process.env.LIVEKIT_API_KEY = "lk_test";
    process.env.LIVEKIT_API_SECRET_FILE = join(dir, "secret");
    const lk = loadConfig().livekit!;
    expect(lk.apiSecret).toBe("s".repeat(40));
    expect(lk.publicUrl).toBe("wss://relay.test");
    expect(lk.apiUrl).toBe("https://relay.test");
  });

  it("keeps the API on the LAN at http://HOST:LIVEKIT_PORT when HOST is set and LIVEKIT_API_URL is empty", () => {
    baseEnv();
    process.env.LIVEKIT_API_KEY = "lk_test";
    process.env.LIVEKIT_API_SECRET = "s".repeat(40);
    process.env.HOST = "10.0.0.5";
    process.env.LIVEKIT_API_URL = "";
    expect(loadConfig().livekit!.apiUrl).toBe("http://10.0.0.5:7880");
    process.env.LIVEKIT_PORT = "17880";
    expect(loadConfig().livekit!.apiUrl).toBe("http://10.0.0.5:17880");
    process.env.LIVEKIT_API_URL = "http://lk.internal:7880/";
    expect(loadConfig().livekit!.apiUrl).toBe("http://lk.internal:7880");
    expect(loadConfig().livekit!.publicUrl).toBe("wss://relay.test");
  });

  it("rejects weak or half-configured secrets and leaves calls off without LiveKit", () => {
    baseEnv();
    expect(loadConfig().livekit).toBeUndefined();
    process.env.LIVEKIT_API_KEY = "lk_test";
    expect(() => loadConfig()).toThrow(/LIVEKIT_API_SECRET/);
    process.env.LIVEKIT_API_SECRET = "short";
    expect(() => loadConfig()).toThrow(/at least 32/);
  });
});

describe("APNs config", () => {
  const vars = { APNS_KEY_FILE: "/run/secrets/apns.p8", APNS_KEY_ID: "ABC123DEFG", APNS_TEAM_ID: "TEAM123456", APNS_BUNDLE_ID: "dev.agentring.ios" };
  function apnsEnv(over: Partial<Record<keyof typeof vars | "APNS_API_BASE", string | undefined>> = {}) {
    baseEnv();
    for (const [k, v] of Object.entries({ ...vars, ...over })) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  it("is off without the variables and on with all four", () => {
    baseEnv();
    for (const k of Object.keys(vars)) delete process.env[k];
    expect(loadConfig().apns).toBeUndefined();
    apnsEnv({ APNS_API_BASE: "http://127.0.0.1:9999/" });
    expect(loadConfig().apns).toEqual({
      keyFile: "/run/secrets/apns.p8",
      keyId: "ABC123DEFG",
      teamId: "TEAM123456",
      bundleId: "dev.agentring.ios",
      apiBase: "http://127.0.0.1:9999",
    });
  });

  it("names the missing variables when only some are set, and checks the ids", () => {
    apnsEnv({ APNS_TEAM_ID: undefined, APNS_BUNDLE_ID: undefined });
    expect(() => loadConfig()).toThrow(/missing APNS_TEAM_ID, APNS_BUNDLE_ID/);
    apnsEnv({ APNS_KEY_ID: "abc" });
    expect(() => loadConfig()).toThrow(/APNS_KEY_ID must be the 10-character id/);
  });
});
