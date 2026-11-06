import { buildApp, type BuiltApp } from "../src/app.js";
import type { Config } from "../src/config.js";
import type { JoinInfo, LiveKitService } from "../src/livekit.js";
import type { ApnsRequest, ApnsSender, ApnsTarget, PushPayload, PushResult } from "../src/push/apns.js";

export class FakeApns implements ApnsSender {
  readonly name = "apns";
  sent: Array<{ target: ApnsTarget; payload: PushPayload; req: ApnsRequest }> = [];
  next: PushResult = { ok: true };
  async send(target: ApnsTarget, payload: PushPayload, req: ApnsRequest): Promise<PushResult> {
    this.sent.push({ target, payload, req });
    return this.next;
  }
}

/** Records room operations; webhooks are "signed" by passing authorization "ok". */
export class FakeLiveKit implements LiveKitService {
  created: string[] = [];
  deleted: string[] = [];
  async join(room: string, identity: string): Promise<JoinInfo> {
    return { livekit_url: "wss://lk.test", livekit_token: `tok:${room}:${identity}`, room, identity, expires_at: Date.now() + 120_000 };
  }
  async createRoom(room: string): Promise<void> {
    this.created.push(room);
  }
  async deleteRoom(room: string): Promise<void> {
    this.deleted.push(room);
  }
  async receiveWebhook(body: string, authorization: string | undefined) {
    if (authorization !== "ok") throw new Error("bad signature");
    return JSON.parse(body);
  }
}

export function testConfig(over: Partial<Config> = {}): Config {
  return {
    host: "127.0.0.1",
    port: 0,
    publicUrl: "https://relay.test",
    dataDir: ":memory:",
    agentName: "TestAgent",
    apiKey: "ak_test_key",
    ringTimeoutS: 30,
    insecureDev: false,
    ...over,
  };
}

export const AGENT = { authorization: "Bearer ak_test_key" };

export async function setup(
  over: Partial<Config> = {},
): Promise<BuiltApp & { apns: FakeApns; livekit: FakeLiveKit }> {
  const apns = new FakeApns();
  const livekit = new FakeLiveKit();
  const built = await buildApp(testConfig(over), { logger: false, apnsProvider: apns, livekit });
  return { ...built, apns, livekit };
}

/** Creates a pairing token and redeems it with `tokens` as is; returns the device credentials. */
export async function pairDevice(
  b: BuiltApp,
  name = "iPhone",
  // A token belongs to one phone: the relay takes it from any other row.
  tokens: { apns_token?: string; voip_token?: string; apns_env?: "sandbox" | "production" } = name === "iPhone"
    ? { apns_token: "aa11", voip_token: "bb22" }
    : { apns_token: `aa11${Buffer.from(name).toString("hex")}`, voip_token: `bb22${Buffer.from(name).toString("hex")}` },
) {
  const t = await b.app.inject({ method: "POST", url: "/v1/pairing-tokens", headers: AGENT });
  const { pairing_token } = t.json();
  const r = await b.app.inject({
    method: "POST",
    url: "/v1/pair",
    payload: { pairing_token, device_name: name, platform: "ios", ...tokens },
  });
  if (r.statusCode !== 201) throw new Error(`pair failed: ${r.body}`);
  const body = r.json();
  return { ...body, headers: { authorization: `Bearer ${body.device_jwt}` } } as {
    device_id: string;
    device_jwt: string;
    push_secret: string;
    relay_id: string;
    headers: { authorization: string };
  };
}
