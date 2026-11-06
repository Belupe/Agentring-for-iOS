import { randomUUID } from "node:crypto";
import type { Clock } from "../detect/types.js";

const MAX_MESSAGE = 4000;
const MAX_REASON = 500;
const REQUEST_TIMEOUT_MS = 10_000;

export type CallOutcome = "answered" | "missed" | "declined" | "failed";
type FetchFn = typeof fetch;

export interface RelayOptions {
  url: string;
  apiKey: string | undefined;
  agentName: string;
  clock: Clock;
  fetchFn?: FetchFn;
  pollMs?: number;
  /** Safety net past the relay's ring timeout (AGENTRING_RING_TIMEOUT_S), which normally answers first with `call.missed`. */
  maxRingMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

interface CallBody {
  call_id?: string;
  state?: string;
  answered_at?: number;
}

interface EventsPage {
  events?: Array<{ seq?: number; type?: string; call_id?: string; by?: string }>;
  last_seq?: number;
  next_after_seq?: number;
}

const TERMINAL_EVENT = new Set(["call.accept", "call.decline", "call.missed", "call.end"]);

export function callOutcome(call: CallBody): CallOutcome | undefined {
  switch (call.state) {
    case "active":
      return "answered";
    case "ended":
      return call.answered_at ? "answered" : "failed";
    case "missed":
      return "missed";
    case "declined":
      return "declined";
    case "canceled":
      return "failed";
    default:
      return undefined;
  }
}

/**
 * Speaks to the relay as an agent, over REST only: a WebSocket with the agent key
 * would replace the daemon's connection (the relay keeps one, newest wins).
 */
export class RelayClient {
  private readonly fetchFn: FetchFn;
  private readonly pollMs: number;
  private readonly maxRingMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: RelayOptions) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.pollMs = opts.pollMs ?? 2_000;
    this.maxRingMs = opts.maxRingMs ?? 90_000;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private async request(method: string, path: string, body?: unknown): Promise<Response> {
    if (!this.opts.apiKey) throw new Error("relay API key is not configured");
    return this.fetchFn(`${this.opts.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.opts.apiKey}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }

  private async getJson<T>(path: string): Promise<T> {
    const res = await this.request("GET", path);
    if (!res.ok) throw new Error(`relay GET answered ${res.status}`);
    return (await res.json()) as T;
  }

  async message(text: string): Promise<void> {
    const res = await this.request("POST", "/v1/messages", {
      text: text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE - 1)}…` : text,
      client_msg_id: randomUUID(),
    });
    if (!res.ok) throw new Error(`relay rejected the message: ${res.status}`);
  }

  async call(reason: string, urgent: boolean): Promise<CallOutcome> {
    try {
      // Taken before creating the call so none of its events can fall before the cursor.
      const head = await this.getJson<EventsPage>("/v1/events?limit=1");
      const res = await this.request("POST", "/v1/calls", {
        reason: reason.slice(0, MAX_REASON),
        priority: urgent ? "urgent" : "normal",
        agent_name: this.opts.agentName,
      });
      if (!res.ok) return "failed"; // 409 busy or no_devices, 503 calls_unavailable.
      const created = (await res.json()) as { call?: CallBody };
      const callId = created.call?.call_id;
      if (!callId) return "failed";
      return await this.waitForOutcome(callId, head.last_seq ?? 0);
    } catch {
      return "failed";
    }
  }

  /**
   * Events tell when to look; the call row tells what happened. A single phone
   * declining is not terminal when several ring, and the row accounts for that.
   */
  private async waitForOutcome(callId: string, afterSeq: number): Promise<CallOutcome> {
    const { clock } = this.opts;
    const deadline = clock.now() + this.maxRingMs;
    let cursor = afterSeq;
    let errors = 0;
    for (;;) {
      if (clock.now() >= deadline) return "missed";
      await this.sleep(this.pollMs);
      try {
        const page = await this.getJson<EventsPage>(`/v1/events?after_seq=${cursor}&limit=200`);
        cursor = page.next_after_seq ?? page.last_seq ?? cursor;
        const relevant = page.events?.some((e) => e.call_id === callId && TERMINAL_EVENT.has(e.type ?? ""));
        if (relevant) {
          const outcome = callOutcome(await this.getJson<CallBody>(`/v1/calls/${callId}`));
          if (outcome) return outcome;
        }
        errors = 0;
      } catch {
        // The relay can restart mid-ring; give up only if it stays away.
        if (++errors >= 5) return "failed";
      }
    }
  }
}
