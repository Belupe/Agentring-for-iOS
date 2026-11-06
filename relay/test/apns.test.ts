import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeProtectedHeader, jwtVerify } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApnsConfig } from "../src/config.js";
import { ApnsProvider, type ApnsRequest, type ApnsTiming } from "../src/push/apns.js";

interface Received {
  headers: http2.IncomingHttpHeaders;
  body: string;
  session: http2.Http2Session;
}

type Responder = (r: Received) => { status: number; body?: string } | "destroy" | "hang";

/** Cleartext HTTP/2 stand-in for APNs; `respond` decides each answer. */
async function fakeApns(respond: Responder = () => ({ status: 200 })) {
  const received: Received[] = [];
  const sessions = new Set<http2.ServerHttp2Session>();
  const server = http2.createServer();
  server.on("session", (s) => sessions.add(s));
  server.on("stream", (stream, headers) => {
    const chunks: Buffer[] = [];
    stream.on("data", (c: Buffer) => chunks.push(c));
    stream.on("end", () => {
      const r = { headers, body: Buffer.concat(chunks).toString("utf8"), session: stream.session! };
      received.push(r);
      const out = respond(r);
      if (out === "hang") return;
      if (out === "destroy") {
        stream.session!.destroy();
        return;
      }
      stream.respond({ ":status": out.status, "apns-id": "00000000-0000-0000-0000-000000000000" });
      stream.end(out.body ?? "");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () =>
    new Promise<void>((r) => {
      for (const s of sessions) s.destroy();
      server.close(() => r());
    });
  return { origin, received, sessions, close };
}

function keyFile(): { file: string; publicKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const dir = mkdtempSync(join(tmpdir(), "apns-"));
  const file = join(dir, "AuthKey_ABC123DEFG.p8");
  writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }));
  return { file, publicKey };
}

const VOIP: ApnsRequest = { pushType: "voip", priority: 10, expiration: 1761200030 };
const ALERT: ApnsRequest = {
  pushType: "alert",
  priority: 10,
  expiration: 1763619200,
  aps: { alert: { title: "agentring", body: "New message" }, "mutable-content": 1 },
};
const PAYLOAD = { v: "1", relay_id: "rly_1", event: "{}", sig: "s" };
const target = (token = "aa11", env: "sandbox" | "production" = "production") => ({ deviceId: "dev_1", token, env });

let cleanup: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

const FAST: ApnsTiming = { requestTimeoutMs: 100, pingIntervalMs: 20, pingTimeoutMs: 40 };
const NO_PINGS: ApnsTiming = { ...FAST, pingIntervalMs: 60_000 };

async function provider(respond?: Responder, timing?: ApnsTiming) {
  const srv = await fakeApns(respond);
  const key = keyFile();
  const p = new ApnsProvider(
    { keyFile: key.file, keyId: "ABC123DEFG", teamId: "TEAM123456", bundleId: "dev.agentring.ios", apiBase: srv.origin },
    timing,
  );
  cleanup.push(() => srv.close(), () => p.close());
  return { p, srv, key };
}

describe("ApnsProvider", () => {
  it("sends a VoIP push with the provider JWT and the APNs headers", async () => {
    const { p, srv, key } = await provider();
    expect(await p.send(target(), PAYLOAD, VOIP)).toEqual({ ok: true });

    const r = srv.received[0]!;
    expect(r.headers[":method"]).toBe("POST");
    expect(r.headers[":path"]).toBe("/3/device/aa11");
    expect(r.headers).toMatchObject({
      "apns-push-type": "voip",
      "apns-topic": "dev.agentring.ios.voip",
      "apns-priority": "10",
      "apns-expiration": "1761200030",
      "content-type": "application/json",
    });
    expect(JSON.parse(r.body)).toEqual({ aps: {}, ...PAYLOAD });

    const jwt = String(r.headers.authorization).replace(/^bearer /, "");
    expect(decodeProtectedHeader(jwt)).toEqual({ alg: "ES256", kid: "ABC123DEFG" });
    const { payload } = await jwtVerify(jwt, key.publicKey, { issuer: "TEAM123456", algorithms: ["ES256"] });
    expect(Math.abs(payload.iat! - Date.now() / 1000)).toBeLessThan(5);
  });

  it("puts aps next to the signed keys and uses the bare bundle id for alert pushes", async () => {
    const { p, srv } = await provider();
    await p.send(target(), PAYLOAD, ALERT);
    const r = srv.received[0]!;
    expect(r.headers["apns-topic"]).toBe("dev.agentring.ios");
    expect(r.headers["apns-push-type"]).toBe("alert");
    expect(JSON.parse(r.body)).toEqual({ aps: ALERT.aps, ...PAYLOAD });
  });

  it("reuses one session and one JWT, and signs a new JWT after 40 minutes", async () => {
    const { p, srv } = await provider();
    await Promise.all([p.send(target("a1"), PAYLOAD, VOIP), p.send(target("a2"), PAYLOAD, VOIP), p.send(target("a3"), PAYLOAD, VOIP)]);
    await p.send(target("a4"), PAYLOAD, VOIP);
    const auth = srv.received.map((r) => r.headers.authorization);
    expect(new Set(auth).size).toBe(1);
    expect(srv.sessions.size).toBe(1);

    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 41 * 60_000);
    await p.send(target("a5"), PAYLOAD, VOIP);
    expect(srv.received[4]!.headers.authorization).not.toBe(auth[0]);
  });

  it("re-signs after ExpiredProviderToken and retries that push", async () => {
    let n = 0;
    const { p, srv } = await provider(() => (n++ === 0 ? { status: 403, body: '{"reason":"ExpiredProviderToken"}' } : { status: 200 }));
    expect(await p.send(target(), PAYLOAD, VOIP)).toEqual({ ok: true });
    expect(srv.received).toHaveLength(2);
    expect(srv.received[1]!.headers.authorization).not.toBe(srv.received[0]!.headers.authorization);
  });

  it("signs one new JWT when pushes fanned out at once all hit ExpiredProviderToken", async () => {
    let stale: unknown;
    const { p, srv } = await provider((r) => {
      stale ??= r.headers.authorization;
      return r.headers.authorization === stale ? { status: 403, body: '{"reason":"ExpiredProviderToken"}' } : { status: 200 };
    });
    await p.prepare();
    const results = await Promise.all([p.send(target("a1"), PAYLOAD, VOIP), p.send(target("a2"), PAYLOAD, VOIP), p.send(target("a3"), PAYLOAD, VOIP)]);
    expect(results).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    expect(new Set(srv.received.map((r) => r.headers.authorization)).size).toBe(2);
  });

  it("retries once on 5xx, and gives up after the second one", async () => {
    let n = 0;
    const { p, srv } = await provider(() => (n++ === 0 ? { status: 503, body: '{"reason":"ServiceUnavailable"}' } : { status: 200 }));
    expect(await p.send(target(), PAYLOAD, ALERT)).toEqual({ ok: true });
    expect(srv.received).toHaveLength(2);

    const down = await provider(() => ({ status: 500, body: '{"reason":"InternalServerError"}' }));
    expect(await down.p.send(target(), PAYLOAD, VOIP)).toMatchObject({ ok: false, unregistered: false, error: "500 InternalServerError" });
    expect(down.srv.received).toHaveLength(2);
  });

  it("does not retry a 4xx", async () => {
    const { p, srv } = await provider(() => ({ status: 400, body: '{"reason":"BadExpirationDate"}' }));
    await p.send(target(), PAYLOAD, ALERT);
    expect(srv.received).toHaveLength(1);
  });

  it("reports 410 and BadDeviceToken / DeviceTokenNotForTopic as unregistered, other errors not", async () => {
    const answers: Record<string, { status: number; body?: string }> = {
      gone: { status: 410, body: '{"reason":"Unregistered","timestamp":1761200000000}' },
      bad: { status: 400, body: '{"reason":"BadDeviceToken"}' },
      topic: { status: 400, body: '{"reason":"DeviceTokenNotForTopic"}' },
      big: { status: 413, body: '{"reason":"PayloadTooLarge"}' },
      expired: { status: 400, body: '{"reason":"BadExpirationDate"}' },
      down: { status: 503, body: "not json" },
    };
    const { p } = await provider((r) => answers[String(r.headers[":path"]).split("/").pop()!]!);
    const res = async (t: string) => p.send(target(t), PAYLOAD, VOIP);
    expect(await res("gone")).toMatchObject({ ok: false, unregistered: true, error: "410 Unregistered" });
    expect(await res("bad")).toMatchObject({ ok: false, unregistered: true });
    expect(await res("topic")).toMatchObject({ ok: false, unregistered: true });
    expect(await res("big")).toMatchObject({ ok: false, unregistered: false, error: "413 PayloadTooLarge" });
    expect(await res("expired")).toMatchObject({ ok: false, unregistered: false });
    expect(await res("down")).toMatchObject({ ok: false, unregistered: false, error: "503 not json" });
  });

  it("opens a new session after GOAWAY", async () => {
    const { p, srv } = await provider();
    await p.send(target(), PAYLOAD, VOIP);
    const first = srv.received[0]!.session;
    first.goaway();
    await new Promise((r) => setTimeout(r, 50));
    expect(await p.send(target(), PAYLOAD, VOIP)).toEqual({ ok: true });
    expect(srv.received[1]!.session === first).toBe(false);
  });

  it("retries once on a new session when the connection drops before a response", async () => {
    let n = 0;
    const { p, srv } = await provider(() => (n++ === 0 ? "destroy" : { status: 200 }));
    expect(await p.send(target(), PAYLOAD, VOIP)).toEqual({ ok: true });
    expect(srv.received).toHaveLength(2);
    expect(srv.received[1]!.session === srv.received[0]!.session).toBe(false);
  });

  it("gives up after the retry fails too", async () => {
    const { p, srv } = await provider(() => "destroy");
    expect(await p.send(target(), PAYLOAD, VOIP)).toMatchObject({ ok: false, unregistered: false });
    expect(srv.received).toHaveLength(2);
  });

  it("after a timeout drops the session and retries a VoIP push on a new one", async () => {
    let n = 0;
    const { p, srv } = await provider(() => (n++ === 0 ? "hang" : { status: 200 }), NO_PINGS);
    expect(await p.send(target(), PAYLOAD, VOIP)).toEqual({ ok: true });
    expect(srv.received).toHaveLength(2);
    expect(srv.received[1]!.session === srv.received[0]!.session).toBe(false);
  });

  it("does not repeat a timed-out alert, which could show twice, but the next push gets a new session", async () => {
    let n = 0;
    const { p, srv } = await provider(() => (n++ === 0 ? "hang" : { status: 200 }), NO_PINGS);
    expect(await p.send(target(), PAYLOAD, ALERT)).toMatchObject({ ok: false, unregistered: false, error: expect.stringContaining("timed out") });
    expect(srv.received).toHaveLength(1);
    expect(await p.send(target(), PAYLOAD, ALERT)).toEqual({ ok: true });
    expect(srv.received[1]!.session === srv.received[0]!.session).toBe(false);
  });

  it("pings an idle session and keeps it while the pings are answered", async () => {
    const { p, srv } = await provider(undefined, FAST);
    await p.send(target(), PAYLOAD, VOIP);
    await new Promise((r) => srv.received[0]!.session.once("ping", r));
    await new Promise((r) => setTimeout(r, 80));
    expect(await p.send(target(), PAYLOAD, VOIP)).toEqual({ ok: true });
    expect(srv.received[1]!.session === srv.received[0]!.session).toBe(true);
  });

  it("drops a session whose ping is never answered", async () => {
    const real = http2.connect;
    let silent = true;
    vi.spyOn(http2, "connect").mockImplementation(((...args: Parameters<typeof http2.connect>) => {
      const s = real(...args);
      if (silent) vi.spyOn(s, "ping").mockReturnValue(true);
      return s;
    }) as typeof http2.connect);
    const { p, srv } = await provider(undefined, FAST);
    await p.send(target(), PAYLOAD, VOIP);
    silent = false;
    await new Promise((r) => setTimeout(r, 150));
    expect(await p.send(target(), PAYLOAD, VOIP)).toEqual({ ok: true });
    expect(srv.received[1]!.session === srv.received[0]!.session).toBe(false);
  });

  it("picks the sandbox or production host per device, one session each", async () => {
    const srv = await fakeApns();
    cleanup.push(() => srv.close());
    const real = http2.connect;
    const origins: string[] = [];
    vi.spyOn(http2, "connect").mockImplementation(((origin: string) => {
      origins.push(origin);
      return real(srv.origin);
    }) as typeof http2.connect);
    const p = new ApnsProvider({ keyFile: keyFile().file, keyId: "ABC123DEFG", teamId: "TEAM123456", bundleId: "dev.agentring.ios" });
    cleanup.push(() => p.close());
    await p.send(target("s1", "sandbox"), PAYLOAD, VOIP);
    await p.send(target("p1", "production"), PAYLOAD, VOIP);
    await p.send(target("s2", "sandbox"), PAYLOAD, VOIP);
    expect(origins).toEqual(["https://api.sandbox.push.apple.com", "https://api.push.apple.com"]);
  });

  it("rejects a key file that is not a .p8", () => {
    const dir = mkdtempSync(join(tmpdir(), "apns-"));
    writeFileSync(join(dir, "k.p8"), "nope");
    expect(
      () => new ApnsProvider({ keyFile: join(dir, "k.p8"), keyId: "ABC123DEFG", teamId: "TEAM123456", bundleId: "x" }),
    ).toThrow(/not a \.p8/);
  });
});
