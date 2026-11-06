import { mkdtempSync, rmSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DockerClient, DockerEventSource, DockerInterpreter, DockerProbes, containerState, demuxLogs, dockerEventStream, type DockerEvent, type EventStream } from "../src/detect/docker.js";
import { parseGeneric, parseKuma } from "../src/detect/hooks.js";
import { httpIsUp, parseMemAvailablePct } from "../src/detect/probes.js";
import { errorLines } from "../src/detect/triage.js";
import { scrub, scrubLine } from "../src/detect/scrub.js";
import { SystemdProbes, SystemdSource, parseUnitShow } from "../src/detect/systemd.js";
import { CompositeWanCheck, OutboundWanCheck, parseUnifiHealth } from "../src/detect/wan.js";
import type { Signal } from "../src/detect/types.js";

const ev = (Action: string, name: string, time: number, extra: Record<string, string> = {}): DockerEvent => ({
  Type: "container",
  Action,
  Actor: { ID: "abc", Attributes: { name, ...extra } },
  time,
});

const interpreter = () => new DockerInterpreter({ restartWindowMs: 600_000, restartThreshold: 3 });

describe("Docker events", () => {
  it("reports a crash with its exit code", () => {
    const [s] = interpreter().interpret(ev("die", "api", 100, { exitCode: "1" }));
    expect(s).toMatchObject({ state: "down", resource: "api", kind: "container", at: 100_000 });
    expect(s!.detail).toContain("code 1");
  });

  it("reports a stop done on purpose as stopped, never as a fall", () => {
    const i = interpreter();
    expect(i.interpret(ev("kill", "api", 100))).toEqual([]);
    const signals = i.interpret(ev("die", "api", 101, { exitCode: "143" }));
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ state: "stopped", resource: "api" });
    expect(i.interpret(ev("stop", "api", 101))).toEqual([]);
  });

  it("does not excuse a crash long after an old stop", () => {
    const i = interpreter();
    i.interpret(ev("stop", "api", 100));
    expect(i.interpret(ev("die", "api", 500, { exitCode: "1" }))).toHaveLength(1);
  });

  it("ignores a clean exit, like an init container", () => {
    expect(interpreter().interpret(ev("die", "supabase-init", 100, { exitCode: "0" }))).toEqual([]);
  });

  it("reports OOM and health transitions", () => {
    const i = interpreter();
    expect(i.interpret(ev("oom", "api", 100))[0]).toMatchObject({ state: "down", oom: true });
    expect(i.interpret(ev("health_status: unhealthy", "api", 100))[0]).toMatchObject({ state: "down" });
    expect(i.interpret(ev("health_status: healthy", "api", 100))[0]).toMatchObject({ state: "up" });
    expect(i.interpret(ev("start", "api", 100))[0]).toMatchObject({ state: "up" });
  });

  it("counts restart loops over the window", () => {
    const i = interpreter();
    expect(i.interpret(ev("die", "api", 100, { exitCode: "1" }))[0]!.loop).toBeUndefined();
    expect(i.interpret(ev("die", "api", 200, { exitCode: "1" }))[0]!.loop).toBeUndefined();
    expect(i.interpret(ev("die", "api", 300, { exitCode: "1" }))[0]!.loop).toBe(true);
  });

  it("forgets deaths older than the window", () => {
    const i = interpreter();
    i.interpret(ev("die", "api", 100, { exitCode: "1" }));
    i.interpret(ev("die", "api", 200, { exitCode: "1" }));
    expect(i.interpret(ev("die", "api", 2000, { exitCode: "1" }))[0]!.loop).toBeUndefined();
  });

  it("counts clean exits towards a loop", () => {
    const i = interpreter();
    i.interpret(ev("die", "api", 100, { exitCode: "0" }));
    i.interpret(ev("die", "api", 200, { exitCode: "0" }));
    expect(i.interpret(ev("die", "api", 300, { exitCode: "0" }))[0]!.loop).toBe(true);
  });

  it("reads container state", () => {
    expect(containerState({ State: { Running: true, Health: { Status: "healthy" } } }).status).toBe("up");
    expect(containerState({ State: { Running: true, Health: { Status: "unhealthy" } } })).toMatchObject({ status: "down", health: "unhealthy" });
    expect(containerState({ RestartCount: 4, State: { Restarting: true } })).toMatchObject({ status: "down", restartCount: 4 });
    expect(containerState({ State: { Running: false, Status: "exited", ExitCode: 137, OOMKilled: true } })).toMatchObject({ status: "down", oomKilled: true, exitCode: 137 });
  });

  it("demultiplexes framed logs and leaves TTY logs alone", () => {
    const frame = (stream: number, text: string) => {
      const header = Buffer.alloc(8);
      header[0] = stream;
      header.writeUInt32BE(Buffer.byteLength(text), 4);
      return Buffer.concat([header, Buffer.from(text)]);
    };
    expect(demuxLogs(Buffer.concat([frame(1, "uno\n"), frame(2, "dos\n")]))).toBe("uno\ndos\n");
    expect(demuxLogs(Buffer.from("texto plano\n"))).toBe("texto plano\n");
  });

  it("reconnects from the cursor after the stream drops", async () => {
    const opens: number[] = [];
    let drop: ((err?: Error) => void) | undefined;
    const stream: EventStream = {
      open(since, onEvent, onOpen, onEnd) {
        opens.push(since);
        onOpen();
        onEvent(ev("die", "api", 500, { exitCode: "1" }));
        drop = onEnd;
        return () => undefined;
      },
    };
    let cursor = 400;
    const source = new DockerEventSource(stream, interpreter(), { get: () => cursor, set: (s) => (cursor = s) });
    const signals: Signal[] = [];
    source.start((s) => signals.push(s));
    expect(source.health().ok).toBe(true);
    drop!(new Error("EOF"));
    expect(source.health()).toMatchObject({ ok: false, detail: "EOF" });
    await new Promise((r) => setTimeout(r, 1100));
    source.stop();
    expect(opens).toEqual([400, 500]);
  });
});

describe("Docker over its unix socket", () => {
  let server: Server | undefined;
  let dir = "";
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise((r) => (server ? server.close(r) : r(undefined)));
    server = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const listen = async (handler: Parameters<typeof createServer>[1]) => {
    dir = mkdtempSync(join(tmpdir(), "vigia-sock-"));
    const socket = join(dir, "docker.sock");
    server = createServer(handler);
    await new Promise<void>((r) => server!.listen(socket, r));
    return new DockerClient(socket);
  };

  it("inspects, finds tunnels by image and only ever sends GET", async () => {
    const methods: string[] = [];
    const client = await listen((req, res) => {
      methods.push(req.method ?? "");
      if (req.url === "/containers/gone/json") return void res.writeHead(404).end("{}");
      if (req.url?.startsWith("/containers/json")) {
        return void res.end(
          JSON.stringify([
            { Names: ["/eager_turing"], Image: "cloudflare/cloudflared:latest", State: "running", Status: "Up 4 days" },
            { Names: ["/cloudflared-stt"], Image: "sha256:abc", Command: "cloudflared --no-autoupdate tunnel run", State: "exited", Status: "Exited (1)" },
            { Names: ["/tunel-viejo"], Image: "cloudflare/cloudflared:2024.1.0", State: "exited", Status: "Exited (0) 2 weeks ago" },
            { Names: ["/api"], Image: "node:24", State: "running" },
          ]),
        );
      }
      if (req.url === "/containers/tunel-viejo/json") return void res.end(JSON.stringify({ State: { FinishedAt: "2024-01-01T00:00:00Z" } }));
      if (req.url === "/containers/cloudflared-stt/json") return void res.end(JSON.stringify({ State: { FinishedAt: new Date().toISOString() } }));
      res.end(JSON.stringify({ RestartCount: 2, State: { Running: true, Health: { Status: "healthy" } } }));
    });
    const probes = new DockerProbes(client);
    expect(await probes.state({ kind: "container", resource: "api" })).toMatchObject({ status: "up", restartCount: 2 });
    expect((await probes.state({ kind: "container", resource: "gone" })).status).toBe("gone");
    expect(await probes.tunnels()).toEqual([
      { name: "eager_turing", up: true, summary: "Up 4 days" },
      { name: "cloudflared-stt", up: false, summary: "Exited (1)" },
    ]);
    expect(new Set(methods)).toEqual(new Set(["GET"]));
  });

  it("stops reading a log larger than the bound", async () => {
    const client = await listen((_req, res) => {
      res.write(Buffer.alloc(600 * 1024, "a"));
      res.end();
    });
    const { body } = await client.get("/containers/x/logs");
    expect(body.length).toBeLessThanOrEqual(512 * 1024);
  });

  it("streams events split across chunks", async () => {
    const client = await listen((req, res) => {
      expect(req.url).toContain("since=123");
      expect(decodeURIComponent(req.url ?? "")).toContain('"health_status"');
      res.writeHead(200);
      res.write('{"Type":"container","Action":"die","time":1,"Actor":{"Attributes":{"na');
      res.write('me":"api","exitCode":"1"}}}\nnot json\n{"Type":"container","Action":"start","time":2,"Actor":{"Attributes":{"name":"api"}}}\n');
      res.end();
    });
    const seen: string[] = [];
    await new Promise<void>((resolve) => {
      dockerEventStream(client).open(123, (e) => seen.push(e.Action ?? ""), () => undefined, () => resolve());
    });
    expect(seen).toEqual(["die", "start"]);
  });
});

describe("systemd", () => {
  const polled = (outputs: string[]) => {
    const signals: Signal[] = [];
    const source = new SystemdSource(async () => outputs.shift() ?? "[]", { pollMs: 1000, now: () => 5 });
    return { source, signals, emit: (s: Signal) => signals.push(s) };
  };

  it("emits down once and up when the unit leaves the failed set", async () => {
    const row = JSON.stringify([{ unit: "billing.service", load: "loaded", active: "failed", sub: "failed" }]);
    const { source, signals, emit } = polled([row, row, "[]"]);
    await source.poll(emit);
    await source.poll(emit);
    await source.poll(emit);
    expect(signals.map((s) => [s.state, s.resource])).toEqual([["down", "billing.service"], ["up", "billing.service"]]);
    expect(source.health().ok).toBe(true);
  });

  it("reports a broken poll in health instead of treating it as recovery", async () => {
    const row = JSON.stringify([{ unit: "billing.service", active: "failed", sub: "failed" }]);
    const calls = [row];
    const signals: Signal[] = [];
    const source = new SystemdSource(
      async () => {
        const next = calls.shift();
        if (next === undefined) throw new Error("systemctl failed");
        return next;
      },
      { pollMs: 1000, now: () => 5 },
    );
    await source.poll((s) => signals.push(s));
    await source.poll((s) => signals.push(s));
    expect(signals).toHaveLength(1);
    expect(source.health().ok).toBe(false);
  });

  it("parses unit state", () => {
    const show = (active: string, result: string, load = "loaded") =>
      parseUnitShow(`LoadState=${load}\nActiveState=${active}\nSubState=x\nResult=${result}\nNRestarts=2\nExecMainStatus=1\n`);
    expect(show("active", "success").status).toBe("up");
    expect(show("failed", "exit-code")).toMatchObject({ status: "down", restartCount: 2, result: "exit-code" });
    expect(show("activating", "exit-code").status).toBe("down");
    expect(show("inactive", "success").status).toBe("up");
    expect(show("inactive", "success", "not-found").status).toBe("gone");
  });

  it("refuses unit names that are not unit names", async () => {
    let ran = false;
    const p = new SystemdProbes(async () => {
      ran = true;
      return "";
    });
    expect((await p.state({ kind: "unit", resource: "x; rm -rf /" })).status).toBe("unknown");
    expect(await p.logs({ kind: "unit", resource: "--help" }, 10)).toEqual([]);
    expect(ran).toBe(false);
  });
});

describe("Kuma", () => {
  const monitor = { name: "Authelia", url: "https://auth.example.com", type: "http" };

  it("maps down and up heartbeats", () => {
    expect(parseKuma({ heartbeat: { status: 0, msg: "timeout" }, monitor, msg: "x" }, 1)).toMatchObject({
      state: "down",
      kind: "url",
      resource: "Authelia",
      url: monitor.url,
    });
    expect(parseKuma({ heartbeat: { status: 1 }, monitor }, 1)).toMatchObject({ state: "up" });
  });

  it("ignores pending, maintenance and the test button", () => {
    expect(parseKuma({ heartbeat: { status: 2 }, monitor }, 1)).toBeUndefined();
    expect(parseKuma({ heartbeat: { status: 3 }, monitor }, 1)).toBeUndefined();
    expect(parseKuma({ heartbeat: null, monitor: null, msg: "Testing" }, 1)).toBeUndefined();
  });

  it("turns an expiry warning into a notice", () => {
    expect(parseKuma({ heartbeat: null, monitor, msg: "Certificate will expire in 13 days" }, 1)).toMatchObject({ state: "notice" });
  });

  it("does not re-check keyword monitors by URL", () => {
    expect(parseKuma({ heartbeat: { status: 0 }, monitor: { ...monitor, type: "keyword" } }, 1)).toMatchObject({ kind: "external", url: monitor.url });
    expect(parseKuma({ heartbeat: { status: 0 }, monitor: { name: "ping", type: "ping", url: "https://" } }, 1)).toMatchObject({ kind: "external" });
  });

  it("scrubs the message", () => {
    const s = parseKuma({ heartbeat: { status: 0, msg: "failed token=abcdefghijkl" }, monitor }, 1);
    expect(s!.detail).not.toContain("abcdefghijkl");
  });
});

describe("generic webhook", () => {
  it("accepts the plain shape", () => {
    expect(parseGeneric({ resource: "disco", status: "down", message: "lleno" }, 1)).toMatchObject([{ state: "down", resource: "disco", source: "webhook" }]);
    expect(parseGeneric({ resource: "disco", status: "raro" }, 1)).toEqual([]);
  });

  it("accepts Grafana alerts", () => {
    const body = {
      alerts: [
        { status: "firing", labels: { alertname: "DiskFull", instance: "server" }, annotations: { summary: "97 %" } },
        { status: "resolved", labels: { alertname: "Ram" } },
      ],
    };
    expect(parseGeneric(body, 1).map((s) => [s.state, s.resource])).toEqual([["down", "server"], ["up", "Ram"]]);
  });
});

describe("WAN", () => {
  it("is fine if any target answers, whatever the status", async () => {
    const fetchFn = (async (url: string) => {
      if (url.includes("a.test")) throw new Error("no route");
      return new Response(null, { status: 403 });
    }) as unknown as typeof fetch;
    expect((await new OutboundWanCheck(["https://a.test", "https://b.test"], fetchFn).check()).ok).toBe(true);
  });

  it("is down if every target fails", async () => {
    const fetchFn = (async () => {
      throw new Error("no route");
    }) as unknown as typeof fetch;
    const facts = await new OutboundWanCheck(["https://a.test", "https://b.test"], fetchFn).check();
    expect(facts.ok).toBe(false);
    expect(facts.detail).toContain("a.test");
  });

  it("reads UniFi's health shape", () => {
    const health = { data: [{ subsystem: "wlan", status: "ok" }, { subsystem: "wan", status: "ok", isp_name: "Example ISP", uptime_stats: { WAN1: { availability: 98 } } }] };
    expect(parseUnifiHealth(health, "WAN1")).toEqual({ status: "ok", availability: 98, isp: "Example ISP" });
    expect(() => parseUnifiHealth({ data: [] }, undefined)).toThrow();
  });

  it("names the line with UniFi but survives without it", async () => {
    const outbound = { check: async () => ({ ok: false, detail: "no egress" }) };
    const up = await new CompositeWanCheck(outbound, { wan: async () => ({ status: "error", isp: "Example ISP" }) }).check();
    expect(up).toMatchObject({ ok: false });
    expect(up.detail).toContain("Example ISP");
    const broken = { wan: async () => { throw new Error("unreachable"); } };
    expect(await new CompositeWanCheck(outbound, broken).check()).toEqual({ ok: false, detail: "no egress" });
  });
});

describe("secret scrubbing", () => {
  const cases: Array<[string, string]> = [
    ["password=hunter2secret", "hunter2secret"],
    ["POSTGRES_PASSWORD: s3cr3tvalue", "s3cr3tvalue"],
    ['{"api_key":"abcd1234efgh"}', "abcd1234efgh"],
    ["Authorization: Bearer abc.def.ghijklmnop", "abc.def.ghijklmnop"],
    ["curl -H 'authorization: basic dXNlcjpwYXNz'", "dXNlcjpwYXNz"],
    ["postgres://admin:hunter2@db:5432/app", "hunter2"],
    ["token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N", "eyJhbGciOiJIUzI1NiJ9"],
    ["key ak_0123456789abcdef0123456789", "ak_0123456789abcdef0123456789"],
    ["ghp_abcdefghijklmnopqrstuvwxyz0123456789", "ghp_abcdefghijklmnopqrst"],
    ["sent api-1234567890ABCDEF1234567890", "api-1234567890ABCDEF"],
    ["hash 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", "9f86d081884c7d659a2f"],
    ["opaque aGVsbG8gd29ybGQxMjM0NTY3ODkwQUJDREVGR0hJSktM", "aGVsbG8gd29ybGQx"],
    ["-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----", "MIIEvQIBADANBg"],
    ["cookie: session=abcd1234", "abcd1234"],
  ];

  it.each(cases)("removes the secret in %s", (input, secret) => {
    expect(scrub(input)).not.toContain(secret);
  });

  it("leaves ordinary log lines readable", () => {
    const line = "ERROR connection refused to 192.168.1.10:5432 after 3 retries";
    expect(scrub(line)).toBe(line);
    expect(scrub("/var/lib/postgresql/data/pg_wal is full")).toBe("/var/lib/postgresql/data/pg_wal is full");
  });

  it("scrubs before truncating so half a secret cannot survive", () => {
    const line = `${"x ".repeat(148)}password=hunter2secretlongvalue`;
    expect(scrubLine(line)).not.toContain("hunter2");
  });

  it("bounds what is kept from the logs", () => {
    const many = Array.from({ length: 200 }, (_, n) => `error ${n}: ${"y".repeat(2000)}`);
    const kept = errorLines(many);
    expect(kept).toHaveLength(12);
    expect(kept[0]!.length).toBeLessThanOrEqual(301);
  });
});

describe("HTTP and host helpers", () => {
  it("treats a Cloudflare error as down and an auth wall as up", () => {
    expect(httpIsUp(530)).toBe(false);
    expect(httpIsUp(502)).toBe(false);
    expect(httpIsUp(401)).toBe(true);
    expect(httpIsUp(302)).toBe(true);
  });

  it("reads available memory", () => {
    expect(parseMemAvailablePct("MemTotal: 1000 kB\nMemFree: 10 kB\nMemAvailable: 250 kB\n")).toBe(25);
  });
});
