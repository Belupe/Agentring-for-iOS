import { createHash } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import type { RepairConfig } from "../src/repair/config.js";
import type { ApprovalGate, ApprovalRequest, Grant } from "../src/repair/approvals.js";
import type { GraphFacts } from "../src/repair/graph.js";
import { RepairHost, type HelperAnswer, type HelperCaller } from "../src/repair/host.js";
import type { VoiceBridge } from "../src/repair/questions.js";
import type { StreamClient, StreamParams } from "../src/repair/session.js";
import { RepairStore } from "../src/repair/store.js";
import { ClaudeRepairWorker } from "../src/repair/worker.js";
import { WAIT, down, harness, quietLog } from "./detect-fakes.js";

type Message = Anthropic.Beta.BetaMessage;
type Usage = Partial<Pick<Message["usage"], "input_tokens" | "output_tokens" | "cache_read_input_tokens" | "cache_creation_input_tokens" | "iterations">>;

let ids = 0;

export function msg(content: unknown[], stop: string = "tool_use", usage: Usage = {}, extra: object = {}): Message {
  return {
    id: `msg_${++ids}`,
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content,
    stop_reason: stop,
    stop_details: null,
    container: null,
    usage: { input_tokens: 100, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, iterations: null, ...usage },
    ...extra,
  } as unknown as Message;
}

export const use = (name: string, input: object = {}) => ({ type: "tool_use", id: `toolu_${++ids}`, name, input });

export const finish = (repaired = true, title = "Repaired api: restart after OOM") =>
  msg([use("finish_repair", { repaired, title, found: "It ran out of memory.", changed: "Restarted the container.", verified: "It answers on its port." })]);

type Step = Message | Error | Promise<Message> | ((params: StreamParams) => Message | Promise<Message>);

export class FakeClaude implements StreamClient {
  readonly requests: StreamParams[] = [];
  readonly steps: Step[] = [];

  script(...steps: Step[]): this {
    this.steps.push(...steps);
    return this;
  }

  stream(params: StreamParams, options: { signal: AbortSignal }) {
    this.requests.push(structuredClone(params));
    const step = this.steps.shift();
    const finalMessage = (): Promise<Message> => {
      if (step === undefined) return Promise.reject(new Error("the script ran out"));
      if (step instanceof Error) return Promise.reject(step);
      const value = typeof step === "function" ? step(params) : step;
      return new Promise((resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        void Promise.resolve(value).then(resolve, reject);
      });
    };
    return { finalMessage };
  }
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** Answers as the helper would: what it refuses is tested against the real one in deploy/native/tests. */
export class FakeHelper implements HelperCaller {
  readonly calls: Array<{ verb: string; args: Record<string, unknown> }> = [];
  files = new Map<string, string>([["/home/agentring/api/app.yml", "image: api:1\nmem_limit: 1g\n"]]);
  /** Verbs that answer a fixed result. */
  answers = new Map<string, HelperAnswer>();

  readonly approvals: object[] = [];

  async call(verb: string, args: object = {}, approval?: object): Promise<HelperAnswer> {
    const a = args as Record<string, unknown>;
    this.calls.push({ verb, args: a });
    if (approval) this.approvals.push(approval);
    const fixed = this.answers.get(verb);
    if (fixed) return fixed;
    if (verb === "read_file") {
      const content = this.files.get(a.path as string);
      return content === undefined ? { ok: false, error: "no existe" } : { ok: true, content, sha256: sha(content) };
    }
    if (verb === "write_file") {
      this.files.set(a.path as string, a.content as string);
      return { ok: true, backup: "/var/lib/vigia-repair/backups/x" };
    }
    return { ok: true, text: "ok" };
  }

  verbs(): string[] {
    return this.calls.map((c) => c.verb);
  }
}

export class FakeGraph implements GraphFacts {
  project = async () => ({ root: "/home/agentring/api", editable: ["app.yml"] });
  search = async (text: string) => [{ name: text }];
  read = async (names: string[]) => names.map((name) => ({ name }));
}

/** Says yes to everything, unless a test says otherwise. The real one is tested on its own. */
export class FakeGate implements ApprovalGate {
  readonly asked: ApprovalRequest[] = [];
  answer: (ask: ApprovalRequest) => Promise<Grant> = async () => ({ helper: { kind: "test" }, by: "user" });

  request(ask: ApprovalRequest): Promise<Grant> {
    this.asked.push(ask);
    return this.answer(ask);
  }
}

export const CONFIG: RepairConfig = {
  apiKey: "test",
  effort: "medium",
  helperSocket: "/run/vigia-repair.sock",
  approversFile: "/etc/agentring/approvers.json",
  publicUrl: "https://calendario.test",
  approvalTtlMs: 60_000,
  cacheDiagnostics: true,
  skills: [],
  maxMinutes: 30,
  maxTurns: 60,
  answerTimeoutMs: 60_000,
  liveCallHoldMs: 60_000,
  verifyDelayMs: 1,
  retryMs: 300_000,
};

export function rig(options: { cfg?: Partial<RepairConfig>; voice?: VoiceBridge; dependsOn?: string[]; disabled?: string } = {}) {
  const h = harness();
  h.brain.add("api", "P1", ["api", "api-worker", "api.service", "https://api.test"], options.dependsOn ?? ["db"]);
  h.brain.add("db", "P1", ["db"]);
  h.brain.add("grafana", "P2", ["grafana", "grafana.service"]);
  const claude = new FakeClaude();
  const helper = new FakeHelper();
  const graph = new FakeGraph();
  const gate = new FakeGate();
  const settings = { repairBudgetUsd: 2, monthlyBudgetUsd: 15 };
  const budget = { getSettings: () => settings };

  const build = () =>
    new ClaudeRepairWorker({
      client: options.disabled ? undefined : claude,
      disabledReason: options.disabled,
      cfg: { ...CONFIG, ...options.cfg },
      store,
      bitacora: h.bitacora,
      brain: h.brain,
      probes: h.probes,
      host: new RepairHost(helper),
      graph,
      approvals: gate,
      notifier: h.notifier,
      availability: h.availability,
      settings: budget,
      ...(options.voice ? { voice: options.voice } : {}),
      voiceAi: true,
      timeZone: "Europe/Madrid",
      clock: h.clock,
      log: quietLog,
    });

  const store = new RepairStore(h.dir);
  const worker = build();

  const incident = async (name = "api") => {
    h.probes.set(name, "down");
    h.watcher.ingest(down(name));
    await h.step(WAIT);
    const found = h.bitacora.open().find((i) => i.service === name);
    if (!found) throw new Error(`no incident for ${name}`);
    return found;
  };

  const request = async (name = "api", note = "repair it yourself", target = worker, by = "user") => {
    const record = h.bitacora.open().find((i) => i.service === name) ?? (await incident(name));
    h.notifier.calls.length = 0;
    h.notifier.messages.length = 0;
    h.notifier.emails.length = 0;
    const { request: req } = h.bitacora.requestRepair(record.id, by, note, h.clock.now());
    await target.start(req, record);
    return { record, req };
  };

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    store.close();
    h.cleanup();
  };

  return { h, claude, helper, graph, gate, settings, store, worker, build, incident, request, cleanup };
}

/** Waits until the background queue has done what the test is about to check. */
export async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("condition never held");
}
