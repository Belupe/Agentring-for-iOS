import { request } from "node:https";
import type { WanFacts } from "./types.js";
import { m } from "../i18n/index.js";

const TIMEOUT_MS = 5_000;

export type FetchFn = typeof fetch;

export interface WanCheck {
  check(): Promise<WanFacts>;
}

/** Any answer proves the path out works; the status code does not matter. */
export class OutboundWanCheck implements WanCheck {
  constructor(
    private readonly targets: string[],
    private readonly fetchFn: FetchFn = fetch,
  ) {}

  async check(): Promise<WanFacts> {
    const attempts = this.targets.map(async (url) => {
      await this.fetchFn(url, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
      return url;
    });
    try {
      const url = await Promise.any(attempts);
      return { ok: true, detail: m().sources.wanOk(new URL(url).host) };
    } catch {
      return { ok: false, detail: m().sources.wanDown(m().list(this.targets.map((t) => new URL(t).host))) };
    }
  }
}

export interface UnifiWan {
  wan(): Promise<{ status: string; availability?: number; isp?: string }>;
}

interface UnifiConfig {
  url: string;
  apiKey: string;
  site: string;
  wan: string | undefined;
  insecureTls: boolean;
}

/** Reads the same `stat/health` the controller shows. Gateways ship a self-signed certificate. */
export class HttpUnifiWan implements UnifiWan {
  constructor(private readonly cfg: UnifiConfig) {}

  wan(): Promise<{ status: string; availability?: number; isp?: string }> {
    return new Promise((resolve, reject) => {
      const url = new URL(`${this.cfg.url}/proxy/network/api/s/${encodeURIComponent(this.cfg.site)}/stat/health`);
      const req = request(
        url,
        { headers: { "X-API-KEY": this.cfg.apiKey }, rejectUnauthorized: !this.cfg.insecureTls, timeout: TIMEOUT_MS },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (c: string) => (text += c));
          res.on("end", () => {
            if (res.statusCode !== 200) return reject(new Error(`UniFi answered ${res.statusCode}`));
            try {
              resolve(parseUnifiHealth(JSON.parse(text), this.cfg.wan));
            } catch (err) {
              reject(err as Error);
            }
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("UniFi timed out")));
      req.on("error", reject);
      req.end();
    });
  }
}

export function parseUnifiHealth(body: unknown, wanName: string | undefined): { status: string; availability?: number; isp?: string } {
  const list = (body as { data?: unknown }).data ?? body;
  const rows = (Array.isArray(list) ? list : []) as Array<{
    subsystem?: string;
    status?: string;
    isp_name?: string;
    uptime_stats?: Record<string, { availability?: number }>;
  }>;
  const wan = rows.find((r) => r.subsystem === "wan");
  if (!wan) throw new Error("UniFi health has no wan subsystem");
  const availability = wanName ? wan.uptime_stats?.[wanName]?.availability : undefined;
  return {
    status: wan.status ?? "unknown",
    ...(availability !== undefined ? { availability } : {}),
    ...(wan.isp_name ? { isp: wan.isp_name } : {}),
  };
}

/** The outbound probe decides; UniFi only names the line, since it may be unreachable or unset. */
export class CompositeWanCheck implements WanCheck {
  constructor(
    private readonly outbound: WanCheck,
    private readonly unifi?: UnifiWan,
  ) {}

  async check(): Promise<WanFacts> {
    const facts = await this.outbound.check();
    if (!this.unifi) return facts;
    try {
      const w = await this.unifi.wan();
      const extra = `UniFi: WAN ${w.status}${w.availability !== undefined ? `, ${w.availability} %` : ""}${w.isp ? ` (${w.isp})` : ""}`;
      return { ok: facts.ok, detail: `${facts.detail}; ${extra}` };
    } catch {
      return facts;
    }
  }
}
