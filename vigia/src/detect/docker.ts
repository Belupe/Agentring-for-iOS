import { request } from "node:http";
import type { ResourceRef, ResourceState, Signal, Source, SourceHealth, TunnelFacts } from "./types.js";
import { m } from "../i18n/index.js";

const MAX_BODY = 512 * 1024;
const REQUEST_TIMEOUT_MS = 5_000;
/** Long enough for `docker stop` to run past its 10 s grace period and SIGKILL. */
const OPERATOR_STOP_GRACE_MS = 30_000;
/** A tunnel stopped longer ago than this is a leftover, not an outage. */
const RETIRED_TUNNEL_MS = 86_400_000;
const WATCHED_EVENTS = ["die", "oom", "kill", "stop", "start", "health_status"];

export interface DockerEvent {
  Type?: string;
  Action?: string;
  Actor?: { ID?: string; Attributes?: Record<string, string> };
  time?: number;
  timeNano?: number;
}

/** Only GETs: the socket grants full control of Docker, so this client exposes no way to write. */
export class DockerClient {
  constructor(private readonly socketPath: string) {}

  get(path: string): Promise<{ status: number; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = request({ socketPath: this.socketPath, path, method: "GET", timeout: REQUEST_TIMEOUT_MS }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const finish = () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) });
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BODY) {
            res.removeAllListeners("data");
            res.removeAllListeners("error");
            res.destroy();
            finish();
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", finish);
        res.on("error", reject);
      });
      req.on("timeout", () => req.destroy(new Error("docker request timed out")));
      req.on("error", reject);
      req.end();
    });
  }

  /** Newline-delimited JSON stream. Returns the abort function; `onEnd` fires once. */
  stream(path: string, onLine: (line: string) => void, onOpen: () => void, onEnd: (err?: Error) => void): () => void {
    let ended = false;
    const end = (err?: Error) => {
      if (ended) return;
      ended = true;
      onEnd(err);
    };
    const req = request({ socketPath: this.socketPath, path, method: "GET" }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        end(new Error(`docker answered ${res.statusCode}`));
        return;
      }
      onOpen();
      let buffer = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buffer += chunk;
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line) onLine(line);
        }
      });
      res.on("end", () => end());
      res.on("error", end);
    });
    req.on("error", end);
    req.end();
    return () => req.destroy();
  }
}

/** Turns raw Docker events into signals. Owns the operator-stop and restart-loop memory. */
export class DockerInterpreter {
  private readonly stoppedAt = new Map<string, number>();
  private readonly deaths = new Map<string, number[]>();

  constructor(private readonly opts: { restartWindowMs: number; restartThreshold: number }) {}

  interpret(ev: DockerEvent): Signal[] {
    if (ev.Type !== undefined && ev.Type !== "container") return [];
    const action = ev.Action ?? "";
    const attrs = ev.Actor?.Attributes ?? {};
    const name = (attrs.name ?? ev.Actor?.ID ?? "").replace(/^\//, "");
    if (!name) return [];
    const at = ev.timeNano ? Math.floor(ev.timeNano / 1e6) : (ev.time ?? 0) * 1000;
    const base = { source: "docker", kind: "container", resource: name, at } as const;

    switch (action) {
      case "kill":
      case "stop":
        this.stoppedAt.set(name, at);
        return [];
      case "start":
        return [{ ...base, state: "up", detail: m().sources.containerStarted }];
      case "oom":
        return [{ ...base, state: "down", oom: true, detail: m().sources.dockerOom }];
      case "health_status: unhealthy":
        return [{ ...base, state: "down", detail: "health_status: unhealthy" }];
      case "health_status: healthy":
        return [{ ...base, state: "up", detail: "health_status: healthy" }];
      case "die":
        return this.onDie(name, at, attrs.exitCode ?? "?", base);
      default:
        return [];
    }
  }

  private onDie(name: string, at: number, exitCode: string, base: Pick<Signal, "source" | "kind" | "resource" | "at">): Signal[] {
    const stopped = this.stoppedAt.get(name);
    this.stoppedAt.delete(name);
    if (stopped !== undefined && at - stopped <= OPERATOR_STOP_GRACE_MS) {
      return [{ ...base, state: "stopped", detail: m().sources.stoppedByHand(exitCode) }];
    }

    const recent = (this.deaths.get(name) ?? []).filter((t) => at - t <= this.opts.restartWindowMs);
    recent.push(at);
    this.deaths.set(name, recent);
    if (recent.length >= this.opts.restartThreshold) {
      const minutes = Math.round(this.opts.restartWindowMs / 60_000);
      return [{ ...base, state: "down", loop: true, detail: m().sources.deathLoop(recent.length, minutes, exitCode) }];
    }
    // Compose init and migration containers finish with 0 on purpose.
    if (exitCode === "0") return [];
    return [{ ...base, state: "down", detail: m().sources.died(exitCode) }];
  }
}

interface InspectResult {
  RestartCount?: number;
  State?: {
    Status?: string;
    Running?: boolean;
    Restarting?: boolean;
    ExitCode?: number;
    OOMKilled?: boolean;
    Health?: { Status?: string };
  };
}

export function containerState(body: InspectResult): ResourceState {
  const s = body.State ?? {};
  const health = s.Health?.Status;
  const restartCount = body.RestartCount ?? 0;
  const facts = {
    restartCount,
    ...(s.OOMKilled ? { oomKilled: true } : {}),
    ...(s.ExitCode !== undefined ? { exitCode: s.ExitCode } : {}),
    ...(health ? { health } : {}),
  };
  const t = m().sources;
  const counted = restartCount > 0 ? t.restarts(restartCount) : "";
  if (s.Restarting) return { status: "down", summary: t.restarting(counted), ...facts };
  if (!s.Running) return { status: "down", summary: t.notRunning(s.Status, String(s.ExitCode ?? "?"), counted), ...facts };
  if (health === "unhealthy") return { status: "down", summary: t.runningUnhealthy(counted), ...facts };
  return { status: "up", summary: t.running(health, counted), ...facts };
}

/** Multiplexed log frames carry an 8-byte header; a TTY container sends plain text. */
export function demuxLogs(buf: Buffer): string {
  const framed = buf.length >= 8 && buf[0]! <= 2 && buf[1] === 0 && buf[2] === 0 && buf[3] === 0;
  if (!framed) return buf.toString("utf8");
  const parts: string[] = [];
  let offset = 0;
  while (offset + 8 <= buf.length) {
    const size = buf.readUInt32BE(offset + 4);
    parts.push(buf.toString("utf8", offset + 8, Math.min(offset + 8 + size, buf.length)));
    offset += 8 + size;
  }
  return parts.join("");
}

export class DockerProbes {
  constructor(private readonly client: DockerClient) {}

  async state(ref: ResourceRef): Promise<ResourceState> {
    const { status, body } = await this.client.get(`/containers/${encodeURIComponent(ref.resource)}/json`);
    if (status === 404) return { status: "gone", summary: m().sources.containerGone };
    if (status !== 200) return { status: "unknown", summary: m().sources.dockerAnswered(status) };
    return containerState(JSON.parse(body.toString("utf8")) as InspectResult);
  }

  async logs(ref: ResourceRef, tail: number): Promise<string[]> {
    const { status, body } = await this.client.get(
      `/containers/${encodeURIComponent(ref.resource)}/logs?stdout=1&stderr=1&tail=${tail}`,
    );
    if (status !== 200) return [];
    return demuxLogs(body).split("\n");
  }

  private async retired(name: string): Promise<boolean> {
    const { status, body } = await this.client.get(`/containers/${encodeURIComponent(name)}/json`);
    if (status !== 200) return false;
    const finished = Date.parse((JSON.parse(body.toString("utf8")) as { State?: { FinishedAt?: string } }).State?.FinishedAt ?? "");
    return Date.now() - finished > RETIRED_TUNNEL_MS;
  }

  /**
   * By image and command, not name: a cloudflared started by hand can get a random name like `eager_turing`.
   * The command may hold the tunnel token, so it is matched here and never kept.
   */
  async tunnels(): Promise<TunnelFacts[]> {
    const { status, body } = await this.client.get("/containers/json?all=1");
    if (status !== 200) return [];
    const rows = JSON.parse(body.toString("utf8")) as Array<{ Names?: string[]; Image?: string; Command?: string; State?: string; Status?: string }>;
    const facts: TunnelFacts[] = [];
    for (const c of rows) {
      if (!/cloudflared/i.test(c.Image ?? "") && !/cloudflared\b.*tunnel/i.test(c.Command ?? "")) continue;
      const name = (c.Names?.[0] ?? "cloudflared").replace(/^\//, "");
      const up = c.State === "running";
      if (!up && (await this.retired(name))) continue;
      facts.push({ name, up, summary: c.Status ?? c.State ?? "" });
    }
    return facts;
  }
}

export interface EventStream {
  open(since: number, onEvent: (ev: DockerEvent) => void, onOpen: () => void, onEnd: (err?: Error) => void): () => void;
}

export function dockerEventStream(client: DockerClient): EventStream {
  return {
    open(since, onEvent, onOpen, onEnd) {
      const filters = encodeURIComponent(JSON.stringify({ type: ["container"], event: WATCHED_EVENTS }));
      const path = `/events?filters=${filters}${since > 0 ? `&since=${since}` : ""}`;
      return client.stream(
        path,
        (line) => {
          try {
            onEvent(JSON.parse(line) as DockerEvent);
          } catch {
            // A malformed line is one lost event, not a reason to drop the stream.
          }
        },
        onOpen,
        onEnd,
      );
    },
  };
}

export class DockerEventSource implements Source {
  private abort?: () => void;
  private retry?: NodeJS.Timeout;
  private stopped = false;
  private connected = false;
  private backoffMs = 1_000;
  private lastError = m().sources.notConnected;

  constructor(
    private readonly events: EventStream,
    private readonly interpreter: DockerInterpreter,
    /** `since` cursor, in seconds, so a reconnect or restart replays what it missed. */
    private readonly cursor: { get(): number; set(seconds: number): void },
  ) {}

  start(emit: (signal: Signal) => void): void {
    if (this.stopped) return;
    this.abort = this.events.open(
      this.cursor.get(),
      (ev) => {
        if (ev.time) this.cursor.set(ev.time);
        this.interpreter.interpret(ev).forEach(emit);
      },
      () => {
        this.connected = true;
        this.backoffMs = 1_000;
        if (this.cursor.get() === 0) this.cursor.set(Math.floor(Date.now() / 1000));
      },
      (err) => {
        this.connected = false;
        this.lastError = err?.message ?? m().sources.streamClosed;
        if (this.stopped) return;
        this.retry = setTimeout(() => this.start(emit), this.backoffMs);
        this.retry.unref();
        this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
      },
    );
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retry);
    this.abort?.();
  }

  health(): SourceHealth {
    return { name: "docker", ok: this.connected, detail: this.connected ? m().sources.listening : this.lastError };
  }
}
