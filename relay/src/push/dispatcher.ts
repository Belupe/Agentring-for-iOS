import { createHmac } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import type { Db } from "../db/database.js";
import type { Event } from "../protocol.js";
import type { ApnsRequest, ApnsSender, PushPayload } from "./apns.js";

/**
 * APNs alert payloads are capped at 4096 bytes; leave room for `aps` and the other keys. Counted
 * as sent: the event is a JSON string inside the JSON body, so its escapes are escaped again.
 */
const MAX_ENCODED_EVENT_BYTES = 3700;
const MESSAGE_TTL_S = 28 * 24 * 3600;
/** Call state changes only matter while a phone may still be ringing or on the call. */
const CALL_UPDATE_TTL_S = 30;
/** "Someone is on the call, you can join": long enough for a phone that was offline; the app re-checks the call. */
const CALL_JOINABLE_TTL_S = 3600;

/** Just enough of a call for push routing; `device_ids` = the phones a targeted call rings. */
export type CallLookup = (callId: string) => { direction: string; device_ids?: string[] } | undefined;

export function signEvent(pushSecret: string, eventJson: string): string {
  return createHmac("sha256", Buffer.from(pushSecret, "base64url")).update(eventJson, "utf8").digest("base64url");
}

const encodedBytes = (json: string) => Buffer.byteLength(JSON.stringify(json));

export function buildPayload(relayId: string, pushSecret: string, event: Event): PushPayload {
  let json = JSON.stringify(event);
  if (event.type === "msg.new" && encodedBytes(json) > MAX_ENCODED_EVENT_BYTES) {
    // Cut by code points so we never split a surrogate pair.
    const chars = Array.from(event.text);
    const cut = (n: number) => JSON.stringify({ ...event, text: chars.slice(0, n).join(""), truncated: true });
    // Bytes per character vary a lot once escaped, so search for the longest text that fits.
    let fits = 0;
    let tooLong = chars.length;
    while (tooLong - fits > 1) {
      const middle = Math.floor((fits + tooLong) / 2);
      if (encodedBytes(cut(middle)) > MAX_ENCODED_EVENT_BYTES) tooLong = middle;
      else fits = middle;
    }
    json = cut(fits);
  }
  return { v: "1", relay_id: relayId, event: json, sig: signEvent(pushSecret, json) };
}

const background = (expiration: number): ApnsRequest => ({
  pushType: "background",
  priority: 5,
  expiration,
  aps: { "content-available": 1 },
});

/**
 * Which events wake the phone and how (the payload table in docs/ios-port.md).
 * Everything else is delivered over the WebSocket only.
 */
export function apnsRequestFor(event: Event, getCall: CallLookup): ApnsRequest | undefined {
  const now = Math.floor(Date.now() / 1000);
  switch (event.type) {
    case "msg.new":
      if (event.from !== "agent") return undefined;
      return {
        pushType: "alert",
        priority: 10,
        expiration: now + MESSAGE_TTL_S,
        // Placeholder only: the Notification Service Extension shows the text after verifying `sig`.
        aps: {
          alert: { title: "agentring", body: "New message" },
          "mutable-content": 1,
          sound: "default",
          "thread-id": "messages",
          category: "MSG_REPLY",
        },
      };
    case "call.invite":
      // Never deliver an invite after it expired.
      return event.direction === "agent_to_user"
        ? { pushType: "voip", priority: 10, expiration: Math.ceil(event.expires_at / 1000) }
        : undefined;
    case "call.accept":
      // Lets the other phones offer "join the call" (also those whose ring ended or
      // that never got the invite).
      return event.by === "user" && getCall(event.call_id)?.direction === "agent_to_user"
        ? background(now + CALL_JOINABLE_TTL_S)
        : undefined;
    // call.decline is not pushed: in a group call one phone declining doesn't affect the others.
    case "call.end":
    case "call.missed":
      // Stops the ringing on every device (or tears down the call screen).
      return getCall(event.call_id)?.direction === "agent_to_user" ? background(now + CALL_UPDATE_TTL_S) : undefined;
    default:
      return undefined;
  }
}

interface DeviceRow {
  device_id: string;
  push_secret: string;
  apns_token: string | null;
  voip_token: string | null;
  apns_env: string | null;
}

export class PushDispatcher {
  constructor(
    private readonly db: Db,
    private readonly apns: ApnsSender,
    private readonly relayId: string,
    private readonly log: FastifyBaseLogger,
    private readonly getCall: CallLookup = () => undefined,
  ) {}

  handle(event: Event): void {
    const req = apnsRequestFor(event, this.getCall);
    if (!req) return;
    // VoIP pushes need the PushKit token; alert and background pushes the regular one.
    const column = req.pushType === "voip" ? "voip_token" : "apns_token";
    const devices = this.db
      .prepare(
        `SELECT device_id, push_secret, apns_token, voip_token, apns_env FROM devices
         WHERE revoked_at IS NULL AND ${column} IS NOT NULL`,
      )
      .all() as unknown as DeviceRow[];
    // A targeted call's pushes only go to the phones it targets.
    const targets = event.type.startsWith("call.") ? this.getCall((event as { call_id: string }).call_id)?.device_ids : undefined;
    for (const d of devices) {
      if (targets && !targets.includes(d.device_id)) continue;
      // The phone that joined already knows.
      if (event.type === "call.accept" && event.device_id === d.device_id) continue;

      const token = d[column]!;
      const env = d.apns_env === "sandbox" ? "sandbox" : "production";
      void this.apns
        .send({ deviceId: d.device_id, token, env }, buildPayload(this.relayId, d.push_secret, event), req)
        .then((res) => {
          if (res.ok) {
            this.log.debug({ device: d.device_id, event: event.type }, "push sent");
            return;
          }
          this.log.warn({ device: d.device_id, event: event.type, error: res.error }, "push failed");
          if (res.unregistered) {
            this.db.prepare(`UPDATE devices SET ${column} = NULL WHERE device_id = ? AND ${column} = ?`).run(d.device_id, token);
          }
        })
        .catch((e: unknown) => this.log.error({ err: e, device: d.device_id }, "push error"));
    }
  }
}
