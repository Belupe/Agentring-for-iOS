import http2 from "node:http2";
import { readFileSync } from "node:fs";
import { SignJWT, importPKCS8 } from "jose";
import type { ApnsConfig } from "../config.js";

/** The signed string keys every push carries next to `aps`. See `PushData` in the OpenAPI. */
export type PushPayload = Record<string, string>;

export type PushResult = { ok: true } | { ok: false; unregistered: boolean; error: string };

export type ApnsEnv = "sandbox" | "production";
export type ApnsPushType = "voip" | "alert" | "background";

export interface ApnsTarget {
  deviceId: string;
  token: string;
  env: ApnsEnv;
}

export interface ApnsRequest {
  pushType: ApnsPushType;
  priority: 5 | 10;
  /** Unix seconds; APNs drops the push after this. */
  expiration: number;
  aps?: Record<string, unknown>;
}

/** What the dispatcher needs from an APNs provider (tests inject a fake). */
export interface ApnsSender {
  readonly name: string;
  send(target: ApnsTarget, payload: PushPayload, req: ApnsRequest): Promise<PushResult>;
  prepare?(): Promise<void>;
  close?(): void;
}

const HOSTS: Record<ApnsEnv, string> = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};
/** Apple accepts provider tokens for 1 h and rejects refreshes more often than every 20 min. */
const JWT_MAX_AGE_MS = 40 * 60_000;
const UNREGISTERED_REASONS = new Set(["BadDeviceToken", "DeviceTokenNotForTopic"]);
const TCP_KEEPALIVE_MS = 30_000;

export interface ApnsTiming {
  requestTimeoutMs: number;
  pingIntervalMs: number;
  pingTimeoutMs: number;
}

const TIMING: ApnsTiming = { requestTimeoutMs: 10_000, pingIntervalMs: 60_000, pingTimeoutMs: 10_000 };

class TransportError extends Error {
  constructor(
    message: string,
    readonly session?: http2.ClientHttp2Session,
    readonly timedOut = false,
  ) {
    super(message);
  }
}

/** One try at a push; `retry` = the single retry `send` allows may help. */
type Attempt = { result: PushResult; retry: boolean };

const failed = (error: string, retry: boolean, unregistered = false): Attempt => ({
  result: { ok: false, unregistered, error },
  retry,
});

/** The APNs headers that depend on the push (see protocol/examples/push/apns-*.json). */
export function apnsHeaders(bundleId: string, req: ApnsRequest): Record<string, string> {
  return {
    "apns-push-type": req.pushType,
    "apns-topic": req.pushType === "voip" ? `${bundleId}.voip` : bundleId,
    "apns-priority": String(req.priority),
    "apns-expiration": String(req.expiration),
  };
}

/** `aps` next to the signed keys; empty for VoIP, which has nothing for the system to show. */
export function apnsBody(payload: PushPayload, req: ApnsRequest): Record<string, unknown> {
  return { aps: req.aps ?? {}, ...payload };
}

/** APNs provider API over HTTP/2 (token-based auth), one session per host. */
export class ApnsProvider implements ApnsSender {
  readonly name = "apns";
  private readonly keyPem: string;
  private key?: CryptoKey;
  private jwt?: { value: string; issuedAt: number };
  private signing?: Promise<string>;
  private readonly sessions = new Map<string, http2.ClientHttp2Session>();

  constructor(
    private readonly cfg: ApnsConfig,
    private readonly timing: ApnsTiming = TIMING,
  ) {
    try {
      this.keyPem = readFileSync(cfg.keyFile, "utf8");
    } catch (e) {
      throw new Error(`APNS_KEY_FILE ${cfg.keyFile} can't be read: ${(e as Error).message}`);
    }
    if (!this.keyPem.includes("BEGIN PRIVATE KEY")) {
      throw new Error(`APNS_KEY_FILE ${cfg.keyFile} is not a .p8 private key`);
    }
  }

  async prepare(): Promise<void> {
    await this.token();
  }

  private token(): Promise<string> {
    if (this.jwt && Date.now() - this.jwt.issuedAt < JWT_MAX_AGE_MS) return Promise.resolve(this.jwt.value);
    // Pushes fanned out at once share one signature: APNs rejects frequent token changes.
    this.signing ??= this.sign().finally(() => {
      this.signing = undefined;
    });
    return this.signing;
  }

  private async sign(): Promise<string> {
    this.key ??= await importPKCS8(this.keyPem, "ES256");
    const issuedAt = Date.now();
    const value = await new SignJWT({})
      .setProtectedHeader({ alg: "ES256", kid: this.cfg.keyId })
      .setIssuer(this.cfg.teamId)
      .setIssuedAt(Math.floor(issuedAt / 1000))
      .sign(this.key);
    this.jwt = { value, issuedAt };
    return value;
  }

  private session(origin: string): http2.ClientHttp2Session {
    const existing = this.sessions.get(origin);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const s = http2.connect(origin);
    s.on("connect", (_session, socket) => socket.setKeepAlive(true, TCP_KEEPALIVE_MS));
    const drop = () => {
      if (this.sessions.get(origin) === s) this.sessions.delete(origin);
    };
    // After GOAWAY in-flight streams may finish, but new ones must use a fresh session.
    s.on("goaway", () => {
      drop();
      s.close();
    });
    s.on("error", drop);
    s.on("close", drop);
    this.sessions.set(origin, s);
    this.keepAlive(origin, s);
    return s;
  }

  /** A half-open connection only shows up when something is written to it, so ping while idle. */
  private keepAlive(origin: string, s: http2.ClientHttp2Session): void {
    const timer = setInterval(() => {
      if (s.destroyed) return;
      // A dead peer never acks: the callback alone would wait forever.
      const deadline = setTimeout(() => this.discard(origin, s), this.timing.pingTimeoutMs);
      deadline.unref();
      s.ping((err) => {
        clearTimeout(deadline);
        if (err) this.discard(origin, s);
      });
    }, this.timing.pingIntervalMs);
    timer.unref();
    s.once("close", () => clearInterval(timer));
  }

  private discard(origin: string, s: http2.ClientHttp2Session): void {
    if (this.sessions.get(origin) === s) this.sessions.delete(origin);
    s.destroy();
  }

  async send(target: ApnsTarget, payload: PushPayload, req: ApnsRequest): Promise<PushResult> {
    const body = JSON.stringify(apnsBody(payload, req));
    const first = await this.attempt(target, req, body);
    return first.retry ? (await this.attempt(target, req, body)).result : first.result;
  }

  private async attempt(target: ApnsTarget, req: ApnsRequest, body: string): Promise<Attempt> {
    let jwt: string;
    try {
      jwt = await this.token();
    } catch (e) {
      return failed(`APNs provider token: ${String(e)}`, false);
    }
    const origin = this.cfg.apiBase ?? HOSTS[target.env];
    const headers: http2.OutgoingHttpHeaders = {
      ":method": "POST",
      ":path": `/3/device/${target.token}`,
      authorization: `bearer ${jwt}`,
      ...apnsHeaders(this.cfg.bundleId, req),
      "content-type": "application/json",
    };
    let res: { status: number; body: string };
    try {
      res = await this.request(origin, headers, body);
    } catch (e) {
      if (!(e instanceof TransportError)) return failed(String(e), false);
      if (e.session) this.discard(origin, e.session);
      // A timed-out push may have been delivered: only the app de-duplicates, by call_id, for VoIP.
      return failed(String(e), !e.timedOut || req.pushType === "voip");
    }
    if (res.status === 200) return { result: { ok: true }, retry: false };
    let reason = "";
    try {
      reason = (JSON.parse(res.body) as { reason?: string }).reason ?? "";
    } catch {
      // Non-JSON body: keep the status only.
    }
    const expired = res.status === 403 && reason === "ExpiredProviderToken";
    // Pushes fanned out at once all fail together; only the first may drop the token they share.
    if (expired && this.jwt?.value === jwt) this.jwt = undefined;
    const unregistered = res.status === 410 || (res.status === 400 && UNREGISTERED_REASONS.has(reason));
    return failed(`${res.status} ${reason || res.body.slice(0, 200)}`, expired || res.status >= 500, unregistered);
  }

  private request(origin: string, headers: http2.OutgoingHttpHeaders, body: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const session = this.session(origin);
      let stream: http2.ClientHttp2Stream;
      try {
        stream = session.request(headers);
      } catch (e) {
        reject(new TransportError(String(e), session));
        return;
      }
      let status: number | undefined;
      const chunks: Buffer[] = [];
      stream.setTimeout(this.timing.requestTimeoutMs, () => {
        reject(new TransportError(`APNs request timed out after ${this.timing.requestTimeoutMs} ms`, session, true));
        stream.close(http2.constants.NGHTTP2_CANCEL);
      });
      stream.on("response", (h) => {
        status = Number(h[":status"]);
      });
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.on("end", () => {
        if (status === undefined) reject(new TransportError("APNs stream ended without a response", session));
        else resolve({ status, body: Buffer.concat(chunks).toString("utf8") });
      });
      stream.on("error", (e) => reject(status === undefined ? new TransportError(String(e), session) : e));
      stream.on("close", () => {
        if (status === undefined) reject(new TransportError(`APNs stream closed (code ${stream.rstCode})`, session));
      });
      stream.end(body);
    });
  }

  close(): void {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }
}
