import { execFile } from "node:child_process";
import type { ResourceRef, ResourceState, Signal, Source, SourceHealth } from "./types.js";
import { m } from "../i18n/index.js";

/** argv-based, never a shell: unit names reach this from webhooks and the inventory. */
export type Runner = (cmd: string, args: string[], timeoutMs: number) => Promise<string>;

const MAX_OUTPUT = 512 * 1024;

export const execRunner: Runner = (cmd, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: MAX_OUTPUT, encoding: "utf8" }, (err, stdout) => {
      if (err) reject(new Error(`${cmd} failed: ${err.message.split("\n")[0]}`));
      else resolve(stdout);
    });
  });

/** The leading character rule stops a name from being read as a flag. */
const UNIT_NAME = /^[A-Za-z0-9:_.\\@][A-Za-z0-9:_.\\@-]*$/;

/**
 * Polls instead of subscribing to D-Bus: Node has no built-in D-Bus client, and a
 * failure waits 60-90 s for its recheck anyway, so a 30 s poll adds little.
 * `auto-restart` is included because units with StartLimitIntervalSec=0 crash forever
 * without ever reaching `failed`.
 */
export class SystemdSource implements Source {
  private failing = new Set<string>();
  private timer?: NodeJS.Timeout;
  private lastPollOk = false;
  private lastError = m().sources.notPolled;

  constructor(
    private readonly run: Runner,
    private readonly opts: { pollMs: number; now: () => number },
  ) {}

  start(emit: (signal: Signal) => void): void {
    const loop = () => {
      void this.poll(emit).finally(() => {
        this.timer = setTimeout(loop, this.opts.pollMs);
        this.timer.unref();
      });
    };
    loop();
  }

  stop(): void {
    clearTimeout(this.timer);
  }

  async poll(emit: (signal: Signal) => void): Promise<void> {
    let rows: Array<{ unit?: string; active?: string; sub?: string }>;
    try {
      const out = await this.run("systemctl", ["list-units", "--all", "--state=failed,auto-restart", "--output=json", "--no-pager"], 10_000);
      rows = JSON.parse(out || "[]");
      this.lastPollOk = true;
    } catch (err) {
      this.lastPollOk = false;
      this.lastError = (err as Error).message;
      return;
    }
    const at = this.opts.now();
    const current = new Set<string>();
    for (const row of rows) {
      if (!row.unit) continue;
      current.add(row.unit);
      if (this.failing.has(row.unit)) continue;
      emit({ source: "systemd", state: "down", kind: "unit", resource: row.unit, detail: `systemd: ${row.active ?? "?"}/${row.sub ?? "?"}`, at });
    }
    for (const unit of this.failing) {
      if (!current.has(unit)) emit({ source: "systemd", state: "up", kind: "unit", resource: unit, detail: m().sources.noLongerFailing, at });
    }
    this.failing = current;
  }

  health(): SourceHealth {
    return { name: "systemd", ok: this.lastPollOk, detail: this.lastPollOk ? m().sources.polling : this.lastError };
  }
}

export function parseUnitShow(out: string): ResourceState {
  const props = Object.fromEntries(
    out.split("\n").flatMap((line) => {
      const eq = line.indexOf("=");
      return eq > 0 ? [[line.slice(0, eq), line.slice(eq + 1)]] : [];
    }),
  );
  const active = props.ActiveState ?? "unknown";
  const sub = props.SubState ?? "";
  const result = props.Result;
  const restarts = Number(props.NRestarts ?? 0);
  const exitCode = Number(props.ExecMainStatus ?? 0);
  const facts = { restartCount: restarts, exitCode, ...(result ? { result } : {}) };
  const summary = `${active}/${sub}${result && result !== "success" ? `, ${result}` : ""}${restarts ? m().sources.restarts(restarts) : ""}`;
  if (props.LoadState === "not-found") return { status: "gone", summary: m().sources.unitGone };
  if (active === "active" || active === "reloading") return { status: "up", summary, ...facts };
  // A oneshot that ended well, or a unit stopped on purpose, is `inactive` with Result=success.
  if (active === "inactive" && result === "success") return { status: "up", summary, ...facts };
  return { status: "down", summary, ...facts };
}

export class SystemdProbes {
  constructor(private readonly run: Runner) {}

  async state(ref: ResourceRef): Promise<ResourceState> {
    if (!UNIT_NAME.test(ref.resource)) return { status: "unknown", summary: m().sources.badUnitName };
    const props = "--property=LoadState,ActiveState,SubState,Result,NRestarts,ExecMainStatus";
    return parseUnitShow(await this.run("systemctl", ["show", ref.resource, props, "--no-pager"], 5_000));
  }

  async logs(ref: ResourceRef, lines: number): Promise<string[]> {
    if (!UNIT_NAME.test(ref.resource)) return [];
    const out = await this.run("journalctl", ["-u", ref.resource, "-n", String(lines), "-o", "cat", "--no-pager"], 5_000);
    return out.split("\n");
  }

  async oomLines(windowMinutes: number): Promise<string[]> {
    try {
      const out = await this.run(
        "journalctl",
        ["-k", `--since=-${windowMinutes}min`, "-g", "Out of memory|oom-kill", "-o", "short-iso", "-n", "10", "--no-pager"],
        5_000,
      );
      return out.split("\n").filter((l) => l && !l.startsWith("--"));
    } catch {
      // journalctl exits 1 when -g matches nothing.
      return [];
    }
  }
}
