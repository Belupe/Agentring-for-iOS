import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { openDatabase } from "../src/db/database.js";
import { apnsBody, apnsHeaders } from "../src/push/apns.js";
import { apnsRequestFor, buildPayload } from "../src/push/dispatcher.js";
import { AGENT, FakeLiveKit, pairDevice, setup, testConfig } from "./helpers.js";

const PROTOCOL = join(__dirname, "..", "..", "protocol");

let cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const c of cleanup) await c();
  cleanup = [];
});

async function app(over = {}) {
  const b = await setup(over);
  cleanup.push(() => b.app.close());
  return b;
}

const flush = () => new Promise((r) => setImmediate(r));
type App = Awaited<ReturnType<typeof app>>;

function tokensOf(b: App, deviceId: string) {
  return b.ctx.db.prepare("SELECT apns_token, voip_token, apns_env FROM devices WHERE device_id = ?").get(deviceId);
}

async function devices(b: App) {
  return (await b.app.inject({ url: "/v1/devices", headers: AGENT })).json().devices as Array<Record<string, unknown>>;
}

describe("iOS pairing", () => {
  it("pairs with APNs tokens, no push_config, and lists the device as ios", async () => {
    const b = await app();
    const d = await pairDevice(b, "iPhone 16", { apns_token: "AA11", voip_token: "BB22", apns_env: "sandbox" });
    expect(d).not.toHaveProperty("push_config");
    expect(tokensOf(b, d.device_id)).toEqual({ apns_token: "aa11", voip_token: "bb22", apns_env: "sandbox" });
    expect((await devices(b))[0]).toMatchObject({ name: "iPhone 16", platform: "ios", has_push_token: true });
  });

  it("defaults apns_env to production and has_push_token follows the VoIP token", async () => {
    const b = await app();
    const d = await pairDevice(b, "iPhone", { apns_token: "aa11" });
    expect(tokensOf(b, d.device_id)).toMatchObject({ apns_env: "production", voip_token: null });
    expect((await devices(b))[0]).toMatchObject({ platform: "ios", has_push_token: false });
  });

  it("rejects other platforms and malformed push fields", async () => {
    const b = await app();
    const pair = async (payload: object) => {
      const { pairing_token } = (await b.app.inject({ method: "POST", url: "/v1/pairing-tokens", headers: AGENT })).json();
      return b.app.inject({ method: "POST", url: "/v1/pair", payload: { pairing_token, device_name: "x", ...payload } });
    };
    expect((await pair({ platform: "android" })).statusCode).toBe(400);
    expect((await pair({ platform: "ios", voip_token: "not-hex" })).statusCode).toBe(400);
    expect((await pair({ platform: "ios", voip_token: "a".repeat(201) })).statusCode).toBe(400);
    expect((await pair({ platform: "ios", apns_env: "staging" })).statusCode).toBe(400);
    expect((await pair({ platform: "windows" })).statusCode).toBe(400);
  });

  it("revoking clears every token", async () => {
    const b = await app();
    const d = await pairDevice(b);
    await b.app.inject({ method: "DELETE", url: `/v1/devices/${d.device_id}`, headers: AGENT });
    expect(tokensOf(b, d.device_id)).toMatchObject({ apns_token: null, voip_token: null });
  });
});

describe("one pairing per phone", () => {
  it("/v1/pair takes the tokens from an older row, so only the new secret signs pushes", async () => {
    const b = await app();
    const old = await pairDevice(b);
    const fresh = await pairDevice(b);
    expect(tokensOf(b, old.device_id)).toMatchObject({ apns_token: null, voip_token: null });
    expect(tokensOf(b, fresh.device_id)).toMatchObject({ apns_token: "aa11", voip_token: "bb22" });

    await b.app.inject({ method: "POST", url: "/v1/messages", headers: AGENT, payload: { text: "hi" } });
    await flush();
    expect(b.apns.sent.map((s) => s.target.deviceId)).toEqual([fresh.device_id]);
  });

  it("/v1/pair only takes the token that matches, whatever its case", async () => {
    const b = await app();
    const old = await pairDevice(b);
    await pairDevice(b, "iPhone", { voip_token: "BB22" });
    expect(tokensOf(b, old.device_id)).toMatchObject({ apns_token: "aa11", voip_token: null });
  });

  it("/v1/device/apns takes the token from the other row and leaves the rest", async () => {
    const b = await app();
    const old = await pairDevice(b);
    const fresh = await pairDevice(b, "iPhone", {});
    const r = await b.app.inject({
      method: "POST",
      url: "/v1/device/apns",
      headers: fresh.headers,
      payload: { apns_token: "AA11", apns_env: "production" },
    });
    expect(r.statusCode).toBe(204);
    expect(tokensOf(b, old.device_id)).toMatchObject({ apns_token: null, voip_token: "bb22" });
    expect(tokensOf(b, fresh.device_id)).toMatchObject({ apns_token: "aa11", voip_token: null });
  });

  it("uploading the same tokens again changes nothing", async () => {
    const b = await app();
    const d = await pairDevice(b);
    for (let i = 0; i < 2; i++) {
      await b.app.inject({
        method: "POST",
        url: "/v1/device/apns",
        headers: d.headers,
        payload: { apns_token: "aa11", voip_token: "bb22", apns_env: "production" },
      });
    }
    expect(tokensOf(b, d.device_id)).toMatchObject({ apns_token: "aa11", voip_token: "bb22" });
  });

  it("DELETE /v1/device revokes the calling phone only", async () => {
    const b = await app();
    const d = await pairDevice(b);
    const other = await pairDevice(b, "B");
    expect((await b.app.inject({ method: "DELETE", url: "/v1/device", headers: d.headers })).statusCode).toBe(204);
    expect(tokensOf(b, d.device_id)).toMatchObject({ apns_token: null, voip_token: null });
    expect((await devices(b)).map((x) => x.device_id)).toEqual([other.device_id]);
    expect((await b.app.inject({ method: "DELETE", url: "/v1/device", headers: d.headers })).statusCode).toBe(401);
  });

  it("DELETE /v1/device needs device credentials", async () => {
    const b = await app();
    expect((await b.app.inject({ method: "DELETE", url: "/v1/device", headers: AGENT })).statusCode).toBe(403);
    expect((await b.app.inject({ method: "DELETE", url: "/v1/device" })).statusCode).toBe(401);
  });
});

describe("POST /v1/device/apns", () => {
  it("updates the tokens it is given and keeps the others", async () => {
    const b = await app();
    const d = await pairDevice(b, "iPhone", {});
    expect((await devices(b))[0]!.has_push_token).toBe(false);
    const post = (payload: object, headers = d.headers) => b.app.inject({ method: "POST", url: "/v1/device/apns", headers, payload });

    expect((await post({ voip_token: "CC33", apns_env: "sandbox" })).statusCode).toBe(204);
    expect(tokensOf(b, d.device_id)).toMatchObject({ apns_token: null, voip_token: "cc33", apns_env: "sandbox" });
    expect((await devices(b))[0]!.has_push_token).toBe(true);

    expect((await post({ apns_token: "dd44", apns_env: "production" })).statusCode).toBe(204);
    expect(tokensOf(b, d.device_id)).toMatchObject({ apns_token: "dd44", voip_token: "cc33", apns_env: "production" });
  });

  it("validates the body and the caller", async () => {
    const b = await app();
    const d = await pairDevice(b);
    const post = (payload: object, headers: Record<string, string> = d.headers) =>
      b.app.inject({ method: "POST", url: "/v1/device/apns", headers, payload });
    expect((await post({ apns_env: "production" })).json().error.code).toBe("invalid_request");
    expect((await post({ voip_token: "aa" })).statusCode).toBe(400);
    expect((await post({ voip_token: "zz", apns_env: "production" })).statusCode).toBe(400);
    expect((await post({ voip_token: "aa", apns_env: "production" }, AGENT)).statusCode).toBe(403);
    expect((await post({ voip_token: "aa", apns_env: "production" }, {})).statusCode).toBe(401);
  });
});

describe("push routing", () => {
  it("call.invite goes as VoIP to the PushKit token", async () => {
    const b = await app();
    const ios = await pairDevice(b, "iPhone", { apns_token: "aa11", voip_token: "bb22", apns_env: "sandbox" });
    const { call } = (await b.app.inject({ method: "POST", url: "/v1/calls", headers: AGENT, payload: { reason: "Deploy" } })).json();
    await flush();

    expect(b.apns.sent).toHaveLength(1);
    const s = b.apns.sent[0]!;
    expect(s.target).toEqual({ deviceId: ios.device_id, token: "bb22", env: "sandbox" });
    const invite = JSON.parse(s.payload.event!);
    expect(invite).toMatchObject({ type: "call.invite", call_id: call.call_id });
    expect(s.req).toEqual({ pushType: "voip", priority: 10, expiration: Math.ceil(invite.expires_at / 1000) });
    expect(s.payload).toEqual(buildPayload(b.ctx.relayId, ios.push_secret, invite));
  });

  it("msg.new: alert push with the placeholder to the APNs token, nothing for user messages", async () => {
    const b = await app();
    const ios = await pairDevice(b);
    await b.app.inject({ method: "POST", url: "/v1/messages", headers: AGENT, payload: { text: "secret text" } });
    await b.app.inject({ method: "POST", url: "/v1/messages", headers: ios.headers, payload: { text: "reply" } });
    await flush();
    expect(b.apns.sent).toHaveLength(1);
    const s = b.apns.sent[0]!;
    expect(s.target.token).toBe("aa11");
    expect(s.target.env).toBe("production");
    expect(s.req).toMatchObject({
      pushType: "alert",
      priority: 10,
      aps: { alert: { title: "agentring", body: "New message" }, "mutable-content": 1, category: "MSG_REPLY" },
    });
    expect(JSON.stringify(s.req.aps)).not.toContain("secret");
    expect(s.req.expiration - Date.now() / 1000).toBeGreaterThan(28 * 24 * 3600 - 10);
  });

  it("msg.new is truncated to fit the APNs payload cap", async () => {
    const b = await app();
    await pairDevice(b);
    await b.app.inject({ method: "POST", url: "/v1/messages", headers: AGENT, payload: { text: "x".repeat(3900) } });
    await flush();
    const e = JSON.parse(b.apns.sent[0]!.payload.event!);
    expect(e.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(apnsBody(b.apns.sent[0]!.payload, b.apns.sent[0]!.req)))).toBeLessThanOrEqual(4096);
  });

  it("skips iPhones without the token the push type needs", async () => {
    const b = await app();
    await pairDevice(b, "voip only", { voip_token: "bb22" });
    await pairDevice(b, "alert only", { apns_token: "aa11" });
    await b.app.inject({ method: "POST", url: "/v1/messages", headers: AGENT, payload: { text: "hi" } });
    await b.app.inject({ method: "POST", url: "/v1/calls", headers: AGENT, payload: { reason: "r" } });
    await flush();
    expect(b.apns.sent.map((s) => [s.req.pushType, s.target.token])).toEqual([
      ["alert", "aa11"],
      ["voip", "bb22"],
    ]);
  });

  it("call.end, call.missed and call.accept go as background pushes; the joiner gets no accept", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const b = await app({ ringTimeoutS: 30 });
    const one = await pairDevice(b, "one", { apns_token: "a1", voip_token: "b1" });
    const two = await pairDevice(b, "two", { apns_token: "a2", voip_token: "b2" });
    const place = async () => (await b.app.inject({ method: "POST", url: "/v1/calls", headers: AGENT, payload: { reason: "r" } })).json().call;

    let call = await place();
    await b.app.inject({ method: "POST", url: `/v1/calls/${call.call_id}/accept`, headers: one.headers });
    await flush();
    const accepts = b.apns.sent.filter((s) => JSON.parse(s.payload.event!).type === "call.accept");
    expect(accepts.map((s) => s.target.deviceId)).toEqual([two.device_id]);
    expect(accepts[0]!.target.token).toBe("a2");
    expect(accepts[0]!.req).toMatchObject({ pushType: "background", priority: 5, aps: { "content-available": 1 } });
    expect(accepts[0]!.req.expiration).toBe(Math.floor(Date.now() / 1000) + 3600);

    b.apns.sent = [];
    await b.app.inject({ method: "POST", url: `/v1/calls/${call.call_id}/end`, headers: AGENT });
    await flush();
    expect(b.apns.sent.map((s) => [JSON.parse(s.payload.event!).type, s.req.pushType, s.target.token]).sort()).toEqual([
      ["call.end", "background", "a1"],
      ["call.end", "background", "a2"],
    ]);
    expect(b.apns.sent[0]!.req.expiration).toBe(Math.floor(Date.now() / 1000) + 30);

    call = await place();
    b.apns.sent = [];
    vi.advanceTimersByTime(31_000);
    await flush();
    expect(b.ctx.calls!.get(call.call_id)!.state).toBe("missed");
    expect(b.apns.sent.map((s) => [JSON.parse(s.payload.event!).type, s.req.pushType])).toEqual([
      ["call.missed", "background"],
      ["call.missed", "background"],
    ]);
  });

  it("a targeted call only reaches the targeted iPhone", async () => {
    const b = await app();
    const one = await pairDevice(b, "one", { voip_token: "b1" });
    await pairDevice(b, "two", { voip_token: "b2" });
    await b.app.inject({ method: "POST", url: "/v1/calls", headers: AGENT, payload: { reason: "r", device_ids: [one.device_id] } });
    await flush();
    expect(b.apns.sent.map((s) => s.target.token)).toEqual(["b1"]);
  });

  it("an unregistered response clears only the token that was used", async () => {
    const b = await app();
    const d = await pairDevice(b);
    b.apns.next = { ok: false, unregistered: true, error: "410 Unregistered" };
    await b.app.inject({ method: "POST", url: "/v1/calls", headers: AGENT, payload: { reason: "r" } });
    await flush();
    await flush();
    expect(tokensOf(b, d.device_id)).toMatchObject({ apns_token: "aa11", voip_token: null });
    expect((await devices(b))[0]!.has_push_token).toBe(false);

    await b.app.inject({ method: "POST", url: "/v1/messages", headers: AGENT, payload: { text: "hi" } });
    await flush();
    await flush();
    expect(tokensOf(b, d.device_id)).toMatchObject({ apns_token: null, voip_token: null });
  });

  it("without APNs configured nothing is pushed and push_provider is none", async () => {
    const b = await buildApp(testConfig(), { logger: false, livekit: new FakeLiveKit() });
    cleanup.push(() => b.app.close());
    await pairDevice(b);
    expect((await b.app.inject({ method: "POST", url: "/v1/messages", headers: AGENT, payload: { text: "hi" } })).statusCode).toBe(201);
    expect((await b.app.inject({ url: "/v1/status", headers: AGENT })).json().push_provider).toBe("none");
    const withApns = await app();
    expect((await withApns.app.inject({ url: "/v1/status", headers: AGENT })).json().push_provider).toBe("apns");
  });
});

describe("APNs payload fixtures", () => {
  it("protocol/examples/push/apns-*.json match what the relay sends", () => {
    const files = readdirSync(join(PROTOCOL, "examples/push")).filter((f) => f.startsWith("apns-"));
    expect(files.sort()).toEqual(["apns-call-accept.json", "apns-call-end.json", "apns-call-invite.json", "apns-msg-new.json"]);
    for (const f of files) {
      const fx = JSON.parse(readFileSync(join(PROTOCOL, "examples/push", f), "utf8"));
      const event = JSON.parse(fx.payload.event);
      vi.useFakeTimers({ toFake: ["Date"], now: event.ts });
      const req = apnsRequestFor(event, () => ({ direction: "agent_to_user" }))!;
      const payload = buildPayload(fx.payload.relay_id, fx.push_secret, event);
      expect(apnsHeaders(fx.bundle_id, req), f).toEqual(fx.headers);
      expect(apnsBody(payload, req), f).toEqual(fx.payload);
      vi.useRealTimers();
    }
  });
});

describe("migration", () => {
  const ANDROID = `INSERT INTO devices (device_id, name, platform, push_secret, fcm_token, created_at)
                   VALUES ('dev_01JB0000000000000000000009', 'Pixel', 'android', 'c2VjcmV0', 'fcm-old', 1)`;
  const cols = (db: DatabaseSync) => (db.prepare("PRAGMA table_info(devices)").all() as Array<{ name: string }>).map((c) => c.name);

  /** A database file with the schema as of `version`, built by undoing the later migrations. */
  function databaseAt(version: 4 | 5, setupSql: string): string {
    const dir = mkdtempSync(join(tmpdir(), "agentring-mig-"));
    const fresh = openDatabase(join(dir, "relay.db"));
    fresh.exec("ALTER TABLE devices ADD COLUMN fcm_token TEXT;");
    if (version === 4) {
      fresh.exec(`ALTER TABLE devices DROP COLUMN apns_env; ALTER TABLE devices DROP COLUMN voip_token;
                  ALTER TABLE devices DROP COLUMN apns_token;`);
    }
    fresh.exec(`UPDATE schema_version SET version = ${version}; ${setupSql}`);
    fresh.close();
    return dir;
  }

  it("upgrades a database from before iOS: APNs columns added, fcm_token and Android devices gone", async () => {
    const dir = databaseAt(4, ANDROID);
    const raw = new DatabaseSync(join(dir, "relay.db"));
    expect(cols(raw)).toContain("fcm_token");
    expect(cols(raw)).not.toContain("voip_token");
    raw.close();

    const b = await app({ dataDir: dir });
    expect(cols(b.ctx.db)).toEqual(expect.arrayContaining(["apns_token", "voip_token", "apns_env"]));
    expect(cols(b.ctx.db)).not.toContain("fcm_token");
    expect(b.ctx.db.prepare("SELECT version FROM schema_version").get()).toEqual({ version: 6 });
    expect(await devices(b)).toEqual([]);
  });

  it("keeps the iPhones and their tokens when it drops fcm_token", async () => {
    const dir = databaseAt(
      5,
      `${ANDROID};
       INSERT INTO devices (device_id, name, platform, push_secret, voip_token, apns_env, created_at)
       VALUES ('dev_01JB0000000000000000000010', 'iPhone', 'ios', 'c2VjcmV0', 'bb22', 'sandbox', 2);`,
    );
    const b = await app({ dataDir: dir });
    expect(cols(b.ctx.db)).not.toContain("fcm_token");
    expect(await devices(b)).toEqual([expect.objectContaining({ name: "iPhone", platform: "ios", has_push_token: true })]);
    expect(tokensOf(b, "dev_01JB0000000000000000000010")).toEqual({ apns_token: null, voip_token: "bb22", apns_env: "sandbox" });
    expect(() => b.ctx.db.prepare("UPDATE devices SET apns_env = 'staging'").run()).toThrow(/CHECK/);
  });
});
