import { readFile, statfs } from "node:fs/promises";
import { connect } from "node:net";
import { cpus, loadavg } from "node:os";
import type { DockerProbes } from "./docker.js";
import type { SystemdProbes } from "./systemd.js";
import type { FetchFn, WanCheck } from "./wan.js";
import type { HostFacts, Probes, ResourceRef, ResourceState, TunnelFacts, WanFacts } from "./types.js";
import { m } from "../i18n/index.js";

const LOG_TAIL = 200;
const OOM_WINDOW_MIN = 15;
const REACH_TIMEOUT_MS = 8_000;

/** Cloudflare 502/530 mean the origin or the tunnel failed; 401 or 302 from Access mean the app path is alive. */
export function httpIsUp(status: number): boolean {
  return status < 500;
}

export function parseMemAvailablePct(meminfo: string): number {
  const read = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(meminfo)?.[1] ?? 0);
  const total = read("MemTotal");
  return total > 0 ? Math.round((read("MemAvailable") / total) * 100) : 100;
}

function tcpReach(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: REACH_TIMEOUT_MS });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.on("connect", () => done(true));
    socket.on("timeout", () => done(false));
    socket.on("error", () => done(false));
  });
}

export class RealProbes implements Probes {
  constructor(
    private readonly deps: {
      docker: DockerProbes;
      systemd: SystemdProbes;
      wanCheck: WanCheck;
      diskPaths: string[];
      fetchFn?: FetchFn;
    },
  ) {}

  private async http(url: string): Promise<boolean> {
    const fetchFn = this.deps.fetchFn ?? fetch;
    try {
      const res = await fetchFn(url, { redirect: "manual", signal: AbortSignal.timeout(REACH_TIMEOUT_MS) });
      await res.body?.cancel();
      return httpIsUp(res.status);
    } catch {
      return false;
    }
  }

  async resource(ref: ResourceRef): Promise<ResourceState> {
    switch (ref.kind) {
      case "container":
        return this.deps.docker.state(ref);
      case "unit":
        return this.deps.systemd.state(ref);
      case "url": {
        const up = ref.url ? await this.http(ref.url) : false;
        return ref.url
          ? { status: up ? "up" : "down", summary: up ? m().sources.urlUp : m().sources.urlDown }
          : { status: "unknown", summary: m().sources.noUrl };
      }
      case "external":
        return { status: "unknown", summary: m().sources.onlySource };
    }
  }

  async logs(ref: ResourceRef): Promise<string[]> {
    if (ref.kind === "container") return this.deps.docker.logs(ref, LOG_TAIL);
    if (ref.kind === "unit") return this.deps.systemd.logs(ref, LOG_TAIL);
    return [];
  }

  async host(): Promise<HostFacts> {
    const disks = await Promise.all(
      this.deps.diskPaths.map(async (path) => {
        const s = await statfs(path);
        // Same formula as df: blocks reserved for root do not count as available.
        const used = s.blocks - s.bfree;
        const usable = used + s.bavail;
        return { path, usedPct: usable > 0 ? Math.round((used / usable) * 100) : 0 };
      }),
    );
    return {
      disks,
      memAvailablePct: parseMemAvailablePct(await readFile("/proc/meminfo", "utf8")),
      load1: loadavg()[0] ?? 0,
      cpus: cpus().length,
      oomLines: await this.deps.systemd.oomLines(OOM_WINDOW_MIN),
    };
  }

  wan(): Promise<WanFacts> {
    return this.deps.wanCheck.check();
  }

  tunnels(): Promise<TunnelFacts[]> {
    return this.deps.docker.tunnels();
  }

  async reach(target: string): Promise<boolean> {
    if (/^https?:\/\//.test(target)) return this.http(target);
    const m = /^([^:]+):(\d+)$/.exec(target);
    return m ? tcpReach(m[1]!, Number(m[2])) : false;
  }
}
