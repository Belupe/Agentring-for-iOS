import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { loadWatchConfig } from "../src/detect/config.js";
import { flag } from "../src/flags.js";

describe("watch config", () => {
  it("has working defaults on the machine's IP", () => {
    const cfg = loadWatchConfig({}, "192.168.1.10");
    expect(cfg.relayUrl).toBe("http://192.168.1.10:8080");
    expect(cfg.correlationMs + cfg.recheckMs).toBe(90_000);
    expect(cfg.emailTo).toBeUndefined();
    expect(cfg.emailFrom).toBeUndefined();
    expect(cfg.voiceAi).toBe(false);
    expect(cfg.unifi).toBeUndefined();
  });

  it("rejects nonsense", () => {
    expect(() => loadWatchConfig({ VIGIA_RECHECK_S: "soon" }, "x")).toThrow("VIGIA_RECHECK_S");
    expect(() => loadWatchConfig({ VIGIA_MASS_THRESHOLD: "1" }, "x")).toThrow("VIGIA_MASS_THRESHOLD");
  });

  it("needs both URL and key for UniFi", () => {
    expect(loadWatchConfig({ VIGIA_UNIFI_URL: "https://gw" }, "x").unifi).toBeUndefined();
    expect(loadWatchConfig({ VIGIA_UNIFI_URL: "https://gw/", VIGIA_UNIFI_API_KEY: "k" }, "x").unifi?.url).toBe("https://gw");
  });
});

describe("the assembled service", () => {
  it("boots with the real wiring, serves the API and reports a missing Docker socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vigia-app-"));
    const app = buildApp(
      loadConfig({
        HOST: "192.168.1.10",
        VIGIA_DATA_DIR: dir,
        VIGIA_API_KEY: "k",
        VIGIA_HOOK_SECRET: "h",
        VIGIA_DOCKER_SOCKET: join(dir, "none.sock"),
        VIGIA_SYSTEMD_POLL_S: "3600",
      }),
    );
    try {
      await app.ready();
      await new Promise((r) => setTimeout(r, 50));
      const key = { authorization: "Bearer k" };
      expect((await app.inject({ url: "/healthz" })).statusCode).toBe(200);
      const status = (await app.inject({ url: "/v1/status", headers: key })).json();
      expect(status.status).toBe("degraded");
      expect(status.sources.find((s: { name: string }) => s.name === "docker").ok).toBe(false);
      const hook = await app.inject({
        method: "POST",
        url: "/v1/hooks/kuma",
        headers: { authorization: "Bearer h" },
        payload: { heartbeat: { status: 0, msg: "t" }, monitor: { name: "M", type: "ping" }, msg: "x" },
      });
      expect(hook.json()).toEqual({ ok: true, accepted: 1 });
      expect((await app.inject({ url: "/v1/incidents", headers: key })).json()).toEqual({ incidents: [] });
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("feature switches", () => {
  it("reads true and false tolerantly, and refuses anything else", () => {
    for (const on of ["true", "TRUE", "1", "yes", " on "]) expect(flag({ X: on }, "X", false)).toBe(true);
    for (const off of ["false", "0", "no", "off", ""]) expect(flag({ X: off }, "X", true)).toBe(false);
    expect(flag({}, "X", true)).toBe(true);
    expect(() => flag({ X: "si" }, "X", false)).toThrow("X must be true or false");
  });

  it("has email off and calls on by default", () => {
    const cfg = loadWatchConfig({ SMTP2GO_API_KEY: "k", VIGIA_EMAIL_TO: "a@example.com" }, "x");
    expect(cfg.emailEnabled).toBe(false);
    expect(cfg.smtp2goApiKey).toBeUndefined();
    expect(cfg.callsEnabled).toBe(true);
    expect(loadWatchConfig({ VIGIA_CALLS_ENABLED: "false" }, "x").callsEnabled).toBe(false);
  });

  it("refuses to start with email on and its settings missing", () => {
    expect(() => loadWatchConfig({ VIGIA_EMAIL_ENABLED: "true" }, "x")).toThrow("SMTP2GO_API_KEY_FILE, VIGIA_EMAIL_TO, VIGIA_EMAIL_FROM");
    const dir = mkdtempSync(join(tmpdir(), "vigia-mail-"));
    const base = { VIGIA_EMAIL_ENABLED: "true", VIGIA_EMAIL_TO: "a@example.com", VIGIA_EMAIL_FROM: "v@example.com" };
    expect(() => loadWatchConfig({ ...base, SMTP2GO_API_KEY_FILE: join(dir, "missing") }, "x")).toThrow("unreadable");
    writeFileSync(join(dir, "key"), "api-key\n");
    const cfg = loadWatchConfig({ ...base, SMTP2GO_API_KEY_FILE: join(dir, "key") }, "x");
    expect(cfg).toMatchObject({ emailEnabled: true, smtp2goApiKey: "api-key", emailTo: "a@example.com" });
    rmSync(dir, { recursive: true, force: true });
  });

  it("uses the relay port from PORT, and the configured host name", () => {
    expect(loadWatchConfig({ PORT: "9090" }, "10.0.0.5").relayUrl).toBe("http://10.0.0.5:9090");
    expect(loadWatchConfig({ VIGIA_HOST_NAME: "box" }, "x").hostName).toBe("box");
  });

  it("leaves the calendar and the Brain routes unmounted when switched off", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vigia-off-"));
    const app = buildApp(
      loadConfig({ HOST: "127.0.0.1", VIGIA_DATA_DIR: dir, VIGIA_API_KEY: "k", VIGIA_BRAIN_TOKEN: "t", VIGIA_CALENDAR_ENABLED: "false", CEREBRO_ENABLED: "false", VIGIA_DOCKER_SOCKET: join(dir, "none.sock") }),
    );
    await app.ready();
    const auth = { authorization: "Bearer k" };
    expect((await app.inject({ url: "/calendario/" })).statusCode).toBe(404);
    expect((await app.inject({ url: "/v1/calendar/blocks", headers: auth })).statusCode).toBe(404);
    expect((await app.inject({ url: "/v1/brain/search?q=x", headers: { authorization: "Bearer t" } })).statusCode).toBe(404);
    expect((await app.inject({ url: "/v1/status", headers: auth })).statusCode).toBe(200);
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
