import { describe, expect, it } from "vitest";
import { RelayClient, callOutcome } from "../src/notify/relay.js";
import { Smtp2goClient } from "../src/notify/smtp2go.js";
import { FakeClock } from "./detect-fakes.js";

const KEY = "ak_test_key";

interface Scripted {
  calls?: Array<Record<string, unknown>>;
  events?: Array<Array<Record<string, unknown>>>;
  createStatus?: number;
}

function relay(script: Scripted, clock = new FakeClock()) {
  const seen: Array<{ method: string; url: string; body: unknown; auth: string | null }> = [];
  const rows = script.calls ?? [{ call_id: "call_1", state: "ringing" }];
  const pages = script.events ?? [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = url.replace("http://relay.test", "");
    seen.push({ method, url: path, body: init?.body ? JSON.parse(init.body as string) : undefined, auth: new Headers(init?.headers).get("authorization") });
    if (method === "POST" && path === "/v1/calls") {
      if (script.createStatus) return json({ error: { code: "busy" } }, script.createStatus);
      return json({ call: rows[0], join: {} }, 201);
    }
    if (method === "POST" && path === "/v1/messages") return json({ msg_id: "m" }, 201);
    if (path.startsWith("/v1/events?limit=1")) return json({ events: [], last_seq: 41, has_more: false });
    if (path.startsWith("/v1/events")) {
      const events = pages.shift() ?? [];
      return json({ events, last_seq: 42, has_more: false, next_after_seq: 42 });
    }
    if (path.startsWith("/v1/calls/")) return json(rows.length > 1 ? rows.shift() : rows[0]);
    return json({}, 404);
  }) as unknown as typeof fetch;
  const client = new RelayClient({
    url: "http://relay.test",
    apiKey: KEY,
    agentName: "Vigía",
    clock,
    fetchFn,
    pollMs: 2_000,
    sleep: async (ms) => clock.advance(ms),
  });
  return { client, seen };
}

const ringing = { call_id: "call_1", state: "ringing" };

describe("relay calls", () => {
  it("posts the reason with urgent priority and waits for the answer in the events", async () => {
    const { client, seen } = relay({
      calls: [{ call_id: "call_1", state: "active", answered_at: 1 }],
      events: [[], [{ seq: 43, type: "call.accept", call_id: "call_1", by: "user" }]],
    });
    expect(await client.call("X is down.", true)).toBe("answered");
    const post = seen.find((r) => r.method === "POST")!;
    expect(post.body).toEqual({ reason: "X is down.", priority: "urgent", agent_name: "Vigía" });
    expect(post.auth).toBe(`Bearer ${KEY}`);
    expect(seen.some((r) => r.url.includes("after_seq=41"))).toBe(true);
  });

  it("a normal call is not urgent", async () => {
    const { client, seen } = relay({
      calls: [{ call_id: "call_1", state: "missed" }],
      events: [[{ type: "call.missed", call_id: "call_1" }]],
    });
    expect(await client.call("x", false)).toBe("missed");
    expect((seen.find((r) => r.method === "POST")!.body as { priority: string }).priority).toBe("normal");
  });

  it("one phone declining out of several is not the end", async () => {
    const { client } = relay({
      calls: [ringing, { call_id: "call_1", state: "declined" }],
      events: [[{ type: "call.decline", call_id: "call_1", device_id: "dev_a" }], [{ type: "call.decline", call_id: "call_1", device_id: "dev_b" }]],
    });
    expect(await client.call("x", true)).toBe("declined");
  });

  it("ignores events from other calls", async () => {
    const clock = new FakeClock();
    const { client } = relay({ events: [[{ type: "call.accept", call_id: "call_other" }]] }, clock);
    expect(await client.call("x", true)).toBe("missed");
  });

  it("counts as missed when the relay never settles it", async () => {
    const clock = new FakeClock();
    const { client } = relay({}, clock);
    const start = clock.ms;
    expect(await client.call("x", true)).toBe("missed");
    expect(clock.ms - start).toBeGreaterThanOrEqual(90_000);
    expect(clock.ms - start).toBeLessThan(100_000);
  });

  it.each([409, 503])("a %i on create is a failed call", async (status) => {
    const { client } = relay({ createStatus: status });
    expect(await client.call("x", true)).toBe("failed");
  });

  it("an unreachable relay is a failed call, never a throw", async () => {
    const client = new RelayClient({
      url: "http://relay.test",
      apiKey: KEY,
      agentName: "Vigía",
      clock: new FakeClock(),
      fetchFn: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    expect(await client.call("x", true)).toBe("failed");
  });

  it("no key means a failed call", async () => {
    const client = new RelayClient({ url: "http://relay.test", apiKey: undefined, agentName: "V", clock: new FakeClock() });
    expect(await client.call("x", true)).toBe("failed");
    await expect(client.message("x")).rejects.toThrow("not configured");
  });

  it("maps every terminal state", () => {
    expect(callOutcome({ state: "ringing" })).toBeUndefined();
    expect(callOutcome({ state: "active" })).toBe("answered");
    expect(callOutcome({ state: "ended", answered_at: 1 })).toBe("answered");
    expect(callOutcome({ state: "ended" })).toBe("failed");
    expect(callOutcome({ state: "missed" })).toBe("missed");
    expect(callOutcome({ state: "declined" })).toBe("declined");
    expect(callOutcome({ state: "canceled" })).toBe("failed");
  });
});

describe("relay messages", () => {
  it("posts with an idempotency id and fits the relay's limit", async () => {
    const { client, seen } = relay({});
    await client.message("y".repeat(5000));
    const body = seen[0]!.body as { text: string; client_msg_id: string };
    expect(body.text.length).toBe(4000);
    expect(body.client_msg_id).toBeTruthy();
  });

  it("throws on rejection so the dispatcher can fall back", async () => {
    const client = new RelayClient({
      url: "http://relay.test",
      apiKey: KEY,
      agentName: "V",
      clock: new FakeClock(),
      fetchFn: (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch,
    });
    await expect(client.message("x")).rejects.toThrow("500");
  });
});

describe("SMTP2GO", () => {
  const API_KEY = "api-SECRETKEYVALUE";
  const mail = (response: Response, sent: Array<{ url: string; init: RequestInit }> = []) =>
    new Smtp2goClient({
      apiKey: API_KEY,
      from: "Vigía <vigia@example.com>",
      to: "admin@example.com",
      fetchFn: (async (url: string, init: RequestInit) => {
        sent.push({ url, init });
        return response;
      }) as unknown as typeof fetch,
    });

  it("sends through the API with the key in a header", async () => {
    const sent: Array<{ url: string; init: RequestInit }> = [];
    await mail(new Response(JSON.stringify({ data: { succeeded: 1, failed: 0 } })), sent).send("Subject", "Body");
    expect(sent[0]!.url).toBe("https://api.smtp2go.com/v3/email/send");
    expect(new Headers(sent[0]!.init.headers).get("x-smtp2go-api-key")).toBe(API_KEY);
    const body = JSON.parse(sent[0]!.init.body as string);
    expect(body).toEqual({ sender: "Vigía <vigia@example.com>", to: ["admin@example.com"], subject: "Subject", text_body: "Body" });
  });

  it("treats a 200 with a rejected email as a failure", async () => {
    await expect(mail(new Response(JSON.stringify({ data: { succeeded: 0, failed: 1 } }))).send("a", "b")).rejects.toThrow("rejected");
  });

  it("never puts the key in an error", async () => {
    const err = await mail(new Response(JSON.stringify({ data: { error_code: "E_ApiResponseCodes.API_KEY_INVALID" } }), { status: 401 }))
      .send("a", "b")
      .catch((e: Error) => e);
    expect((err as Error).message).toContain("401");
    expect((err as Error).message).not.toContain(API_KEY);
  });

  it("refuses without a key", async () => {
    await expect(new Smtp2goClient({ apiKey: undefined, from: "a", to: "b" }).send("a", "b")).rejects.toThrow("not configured");
  });
});
