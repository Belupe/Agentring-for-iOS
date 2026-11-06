import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Availability, Brain, Notifier } from "../contracts.js";
import type { Bitacora } from "../detect/bitacora.js";
import { scrub } from "../detect/scrub.js";
import type { Clock, IncidentRecord, Logger, Probes, RepairRequest, RepairWorker } from "../detect/types.js";
import type { ApprovalAsk, ApprovalGate, Grant } from "./approvals.js";
import { ACTOR, EVENT } from "../detect/events.js";
import { m } from "../i18n/index.js";
import { liveCallRule, loadSheet, operatorRequest, systemBlocks, userBrief } from "./brief.js";
import { MODEL, type RepairConfig } from "./config.js";
import { maskConfig, maskText } from "./masks.js";
import { ToolGuard } from "./guard.js";
import type { GraphFacts } from "./graph.js";
import type { RepairPolicy } from "./policy.js";
import type { EnvTarget, RepairHost } from "./host.js";
import { emptyTally, money, savedPct } from "./pricing.js";
import { AnswerTimeout, Interrupted, UserQuestions, type VoiceBridge } from "./questions.js";
import { composeReport, memoryLine, tellUser } from "./report.js";
import { MIN_TURN_USD, runSession, type SessionBudget, type SessionEnd, type StreamClient, type Trail, type Verification } from "./session.js";
import type { Outcome, RepairStore } from "./store.js";

const CLAUDE = ACTOR.claude;
const ALERT_THRESHOLDS = [50, 80, 100];
const LOCAL_WORDS = 5;
const LOCAL_RESULTS = 8;
const STOP_WAIT_MS = 5_000;
/** What the voice agent sends as `requested_by` ("llamada" from older daemons). Only a call that can still be there counts as live. */
const CALL_REQUESTERS: ReadonlySet<string> = new Set(["call", "llamada"]);
const LIVE_CALL_WINDOW_MS = 30_000;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

type Gate = (ask: ApprovalAsk) => Promise<Grant>;

/** Open from the start of a repair asked for on a call until Claude says it has no more doubts. */
interface Doubts {
  open: boolean;
}

export type RepairPhase = "checking_doubts" | "question" | "working";

export interface BudgetSettings {
  getSettings(): { repairBudgetUsd: number; monthlyBudgetUsd: number };
}

export interface WorkerDeps {
  /** Undefined leaves the worker disabled, and `disabledReason` says why. */
  client: StreamClient | undefined;
  disabledReason: string | undefined;
  cfg: RepairConfig;
  store: RepairStore;
  bitacora: Bitacora;
  brain: Brain;
  probes: Probes;
  host: RepairHost;
  graph: GraphFacts;
  /** Protected units, containers and paths for the guard; the built-in defaults when absent. */
  policy?: RepairPolicy;
  approvals: ApprovalGate;
  notifier: Notifier;
  availability: Availability;
  settings: BudgetSettings;
  voice?: VoiceBridge;
  voiceAi: boolean;
  /** False: the report is never a call. Absent counts as true. */
  callsEnabled?: boolean;
  timeZone: string;
  clock: Clock;
  log: Logger;
}

interface Current {
  repairId: string;
  incidentId: string;
  abort: AbortController;
  doubts: Doubts;
  done: Promise<void>;
}

export class ClaudeRepairWorker implements RepairWorker {
  private readonly queue: RepairRequest[] = [];
  private readonly questions: UserQuestions;
  private current: Current | undefined;
  private stopping = false;
  private flushing = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: WorkerDeps) {
    this.questions = new UserQuestions({
      store: deps.store,
      notifier: deps.notifier,
      voice: deps.voice,
      answerTimeoutMs: deps.cfg.answerTimeoutMs,
      now: deps.clock.now,
    });
  }

  private month(at = this.deps.clock.now()): string {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: this.deps.timeZone, year: "numeric", month: "2-digit" }).format(at).slice(0, 7);
  }

  private monthLeft(): number {
    return this.deps.settings.getSettings().monthlyBudgetUsd - this.deps.store.monthSpend(this.month());
  }

  /** Too little left for even one turn counts as nothing left. */
  private monthExhausted(): boolean {
    return this.monthLeft() < MIN_TURN_USD;
  }

  /** Why a new repair can't be accepted, for the route to answer before anything is recorded. */
  refusal(): { code: string; message: string } | undefined {
    if (this.deps.disabledReason) return { code: "repair_disabled", message: this.deps.disabledReason };
    if (this.monthExhausted()) return { code: "monthly_budget_exhausted", message: m().worker.monthlyExhausted };
    return undefined;
  }

  status() {
    const { settings, store, disabledReason } = this.deps;
    const { repairBudgetUsd, monthlyBudgetUsd } = settings.getSettings();
    const month = this.month();
    const tally = store.monthTally(month);
    const spent = tally.usd;
    const run = this.current && store.run(this.current.repairId);
    const question = this.current && store.openQuestion(this.current.incidentId);
    const phase: RepairPhase = question ? "question" : this.current?.doubts.open ? "checking_doubts" : "working";
    return {
      enabled: !disabledReason,
      ...(disabledReason ? { disabled_reason: disabledReason } : {}),
      model: MODEL,
      month,
      month_spent_usd: Number(spent.toFixed(4)),
      month_uncached_usd: Number(tally.uncachedUsd.toFixed(4)),
      month_saved_pct: savedPct(tally),
      month_tokens: { input: tally.inputTokens, cache_write: tally.cacheWriteTokens, cache_read: tally.cacheReadTokens, output: tally.outputTokens },
      month_budget_usd: monthlyBudgetUsd,
      month_pct: monthlyBudgetUsd > 0 ? Math.round((spent / monthlyBudgetUsd) * 100) : null,
      repair_budget_usd: repairBudgetUsd,
      current: run
        ? { repair_id: run.repairId, incident_id: run.incidentId, state: run.state, phase, spent_usd: Number(run.tally.usd.toFixed(4)), question: question?.question ?? null }
        : null,
      queued: this.queue.length,
    };
  }

  async start(request: RepairRequest, incident: IncidentRecord): Promise<void> {
    const { store, bitacora, clock } = this.deps;
    store.addRun(request.id, incident.id, request.requestedAt);
    if (this.current) bitacora.addEvent(incident.id, CLAUDE, EVENT.repairQueued, m().worker.queued, clock.now());
    this.queue.push(request);
    this.pump();
  }

  /** One at a time: two agents restarting things on the same host would read each other as causes. */
  private pump(): void {
    if (this.current || this.stopping) return;
    const request = this.queue.shift();
    if (!request) return;
    const abort = new AbortController();
    const doubts = { open: CALL_REQUESTERS.has(request.requestedBy) && this.deps.clock.now() - request.requestedAt < LIVE_CALL_WINDOW_MS };
    const current: Current = { repairId: request.id, incidentId: request.incidentId, abort, doubts, done: Promise.resolve() };
    this.current = current;
    current.done = this.execute(request, abort.signal, doubts)
      .catch((err: unknown) => this.deps.log.error({ err, repair: request.id }, "repair failed outside the session"))
      .finally(() => {
        this.current = undefined;
        this.pump();
      });
  }

  answer(incidentId: string, text: string, by: string): boolean {
    const { bitacora, clock } = this.deps;
    const clean = scrub(text);
    const taken = this.questions.answer(incidentId, clean);
    if (taken) bitacora.addEvent(incidentId, by, EVENT.answerToClaude, clean, clock.now());
    return taken;
  }

  private async execute(request: RepairRequest, signal: AbortSignal, doubts: Doubts): Promise<void> {
    const { bitacora, store, clock } = this.deps;
    const incident = bitacora.get(request.incidentId);
    if (!incident || incident.state !== "open") {
      if (incident) await this.conclude(request, incident, this.emptyEnd("already_closed"));
      else store.finish(request.id, "already_closed", clock.now(), "", "");
      if (!incident) store.emailSent(request.id);
      return;
    }
    if (this.monthExhausted()) return this.conclude(request, incident, this.emptyEnd("monthly_budget"));

    store.setState(request.id, "running", clock.now());
    bitacora.setRepairStatus(request.id, "running");
    bitacora.addEvent(incident.id, CLAUDE, EVENT.repairStarted, m().worker.started(MODEL, this.deps.cfg.effort), clock.now());

    const trail: Trail = { actions: [], notes: [] };
    let end: SessionEnd;
    try {
      end = await this.session(request, incident, signal, trail, doubts);
    } catch (err) {
      // The row stays `running` on purpose: the next boot finds it and reports it.
      if (this.stopping || err instanceof Interrupted) return;
      end = { ...this.emptyEnd(err instanceof AnswerTimeout ? "unanswered" : "failed"), ...trail };
      if (!(err instanceof AnswerTimeout)) end.detail = scrub((err as Error).message);
    }
    await this.conclude(request, incident, end);
  }

  private emptyEnd(outcome: Outcome): SessionEnd {
    return { outcome, notes: [], actions: [], tally: emptyTally() };
  }

  private async session(request: RepairRequest, incident: IncidentRecord, signal: AbortSignal, trail: Trail, doubts: Doubts): Promise<SessionEnd> {
    const { brain, graph, bitacora, store, clock, cfg } = this.deps;
    if (!this.deps.client) throw new Error(this.deps.disabledReason);
    const project = await graph.project(incident.service).catch((err: unknown) => {
      this.deps.log.warn({ err }, "no project facts from the graph");
      return { root: undefined, editable: [] };
    });
    const projectRoot = project.root;
    const sheet = await loadSheet(brain, incident.service, projectRoot, project.editable);
    const readable = new Set([incident.service, ...(sheet.service?.dependsOn ?? []), ...incident.affected]);
    const guard = new ToolGuard({
      brain,
      scope: {
        service: incident.service,
        info: sheet.service,
        readable,
        projectRoot,
        editable: new Set(project.editable),
      },
      doubtsOpen: () => doubts.open,
      ...(this.deps.policy ? { policy: this.deps.policy } : {}),
    });

    let asked = 0;
    let paused = 0;
    const askUser = async (questions: string[]): Promise<string> => {
      const since = clock.now();
      store.setState(request.id, "waiting_user");
      bitacora.addEvent(incident.id, CLAUDE, EVENT.questionToOperator, questions.join("\n"), since);
      try {
        const answer = await this.questions.ask(
          { repairId: request.id, incidentId: incident.id, service: incident.service, tier: incident.tier, questions },
          asked,
          signal,
          doubts.open ? cfg.liveCallHoldMs : 0,
        );
        return m().worker.operatorAnswers(answer);
      } finally {
        asked += questions.length;
        paused += clock.now() - since;
        store.setState(request.id, "running");
      }
    };

    const gate: Gate = async (ask) => {
      const since = clock.now();
      store.setState(request.id, "waiting_user");
      bitacora.addEvent(incident.id, CLAUDE, EVENT.approvalRequested, `${ask.title}\n${ask.lines.join("\n")}`, since);
      try {
        const grant = await this.deps.approvals.request({ ...ask, repairId: request.id, incidentId: incident.id, service: incident.service, tier: incident.tier }, signal);
        bitacora.addEvent(incident.id, grant.by, EVENT.approvalSigned, ask.title, clock.now());
        return grant;
      } finally {
        paused += clock.now() - since;
        store.setState(request.id, "running");
      }
    };

    return runSession({
      client: this.deps.client,
      system: systemBlocks(incident.service, sheet, cfg.siteRules),
      brief: userBrief(bitacora, incident, clock.now()),
      request: doubts.open ? `${operatorRequest(request)}\n\n${liveCallRule()}` : operatorRequest(request),
      trail,
      effort: cfg.effort,
      skills: cfg.skills,
      cacheDiagnostics: cfg.cacheDiagnostics,
      maxTurns: cfg.maxTurns,
      maxMinutes: cfg.maxMinutes,
      now: clock.now,
      signal,
      budget: this.budget(request.id),
      guard,
      run: (name, input, approval) => {
        if (name !== "no_doubts") return this.runTool(name, input, askUser, gate, approval);
        doubts.open = false;
        return Promise.resolve(m().worker.noted);
      },
      inScope: async (container) => {
        const owner = await brain.ownerOf(container).catch(() => undefined);
        return owner !== undefined && readable.has(owner.name);
      },
      cacheNote: (detail) => {
        const clean = scrub(detail);
        this.deps.log.warn({ repair: request.id, cache: clean }, "repair cache diagnostics");
        bitacora.addEvent(incident.id, CLAUDE, EVENT.cacheDiagnostics, clean, clock.now());
      },
      verify: () => this.verify(incident.id, signal),
      record: (action, detail) => bitacora.addEvent(incident.id, CLAUDE, action, scrub(detail).slice(0, 2_000), clock.now()),
      pausedMs: () => paused,
      stillOpen: () => bitacora.get(incident.id)?.state === "open",
      doubtsOpen: () => doubts.open,
    });
  }

  private budget(repairId: string): SessionBudget {
    const { store, settings } = this.deps;
    return {
      room: () => {
        const { repairBudgetUsd } = settings.getSettings();
        const repairLeft = repairBudgetUsd - (store.run(repairId)?.tally.usd ?? 0);
        const monthLeft = this.monthLeft();
        return repairLeft <= monthLeft ? { usd: repairLeft, limit: "budget" } : { usd: monthLeft, limit: "monthly_budget" };
      },
      reserve: (usd) => store.reserve(repairId, usd),
      release: () => store.release(repairId),
      forfeit: () => store.forfeit(repairId, this.month()),
      charge: async (cost) => {
        store.charge(repairId, this.month(), cost);
        await this.budgetAlerts();
      },
    };
  }

  private async budgetAlerts(): Promise<void> {
    const { store, settings, notifier } = this.deps;
    const { monthlyBudgetUsd } = settings.getSettings();
    if (monthlyBudgetUsd <= 0) return;
    const month = this.month();
    const spent = store.monthSpend(month);
    for (const pct of ALERT_THRESHOLDS) {
      if ((spent / monthlyBudgetUsd) * 100 < pct || !store.claimAlert(month, pct)) continue;
      const text = m().worker.budgetAlert(money(spent), money(monthlyBudgetUsd), pct);
      await Promise.allSettled([notifier.message(text), notifier.email(m().worker.budgetSubject(pct), text)]);
    }
  }

  private async askLocal(question: string): Promise<string> {
    const { brain, bitacora } = this.deps;
    const words = [...new Set(question.toLowerCase().match(/[\p{L}\p{N}_@.-]{4,}/gu) ?? [])].slice(0, LOCAL_WORDS);
    const found = new Map((await Promise.all(words.map((w) => brain.search(w)))).flat().map((s) => [s.name, s]));
    const incidents = bitacora
      .list(200)
      .filter((i) => words.some((w) => `${i.service} ${i.cause}`.toLowerCase().includes(w)))
      .slice(0, LOCAL_RESULTS)
      .map((i) => ({ service: i.service, at: new Date(i.startedAt).toISOString(), cause: i.cause, resolution: i.resolution }));
    return JSON.stringify({ services: [...found.values()].slice(0, LOCAL_RESULTS), incidents });
  }

  private async editCompose(input: Record<string, unknown>, gate: Gate): Promise<string> {
    const { host } = this.deps;
    const container = input.container as string;
    const plan = await host.planCompose(container, input.old_text as string, input.new_text as string);
    const grant = await gate({
      verb: "compose_apply",
      args: { container, file: plan.path, expected_sha256: plan.expected, content_sha256: sha256(plan.content) },
      title: m().worker.composeTitle(container),
      lines: [m().worker.composeFile(plan.path), m().worker.composeChanges(plan.check.changes.join(", ")), `- ${maskConfig(input.old_text as string)}`, `+ ${maskConfig(input.new_text as string)}`],
      hazards: plan.check.hazards,
      why: input.why as string,
    });
    return host.applyCompose(plan, grant.helper);
  }

  private async composeUp(input: Record<string, unknown>, gate: Gate): Promise<string> {
    const { host } = this.deps;
    const container = input.container as string;
    const state = await host.composeState(container);
    const grant = await gate({
      verb: "compose_up",
      args: { container, config_sha256: state.config_sha256 },
      title: m().worker.composeUpTitle(container),
      lines: [m().worker.composeUpChanges(state.changes.join(", ")), m().worker.composeUpScope],
      hazards: state.hazards,
      why: input.why as string,
    });
    return host.composeUp(container, state.config_sha256, grant.helper);
  }

  private async setEnv(input: Record<string, unknown>, gate: Gate): Promise<string> {
    const name = input.name as string;
    const value = input.value as string | undefined;
    const target: EnvTarget = typeof input.container === "string" ? { container: input.container } : { unit: input.unit as string };
    const label = "container" in target ? target.container : target.unit;
    const grant = await gate({
      verb: "set_env_var",
      args: { ...target, name, ...(value === undefined ? { value_source: "user" } : { value_sha256: sha256(value) }) },
      title: m().worker.envTitle(name, label),
      lines: [value === undefined ? m().worker.envUserValue : m().worker.envProposed(maskText(value))],
      hazards: [],
      why: input.why as string,
    });
    const final = value ?? grant.value;
    if (final === undefined) throw new Error(m().worker.noValue);
    return this.deps.host.setEnvVar(target, name, final, grant.helper);
  }

  /** Signed by the operator but checked here only: the helper can't know a tier or an editable list. */
  private async approved<T>(gate: Gate, reason: string | undefined, verb: string, args: Record<string, string>, title: string, run: () => Promise<T>): Promise<T> {
    if (reason) await gate({ verb, args, title, lines: [m().worker.whyAsked(reason)], hazards: [], why: "" });
    return run();
  }

  private runTool(
    name: string,
    input: Record<string, unknown>,
    askUser: (questions: string[]) => Promise<string>,
    gate: Gate,
    approval: string | undefined,
  ): Promise<string> {
    const { host, graph } = this.deps;
    const s = (key: string) => input[key] as string;
    const n = (key: string) => input[key] as number | undefined;
    switch (name) {
      case "ask_local":
        return this.askLocal(s("question"));
      case "ask_user":
        return askUser(input.questions as string[]);
      case "cerebro_read":
        return graph.read(input.names as string[]).then((r) => JSON.stringify(r));
      case "cerebro_search":
        return graph.search(s("text")).then((r) => JSON.stringify(r));
      case "disk_usage":
        return host.diskUsage();
      case "docker_inspect":
        return host.dockerInspect(s("container"));
      case "docker_logs":
        return host.dockerLogs(s("container"), n("tail"));
      case "docker_ps":
        return host.dockerPs();
      case "compose_up":
        return this.composeUp(input, gate);
      case "edit_compose":
        return this.editCompose(input, gate);
      case "edit_config":
        return this.approved(gate, approval, "edit_config", { path: s("path"), content_sha256: sha256(s("new_text")) }, m().worker.editTitle(s("path")), () =>
          host.editConfig(s("path"), s("old_text"), s("new_text")),
        );
      case "read_config":
        return host.readConfig(s("path")).then(maskConfig);
      case "restart_container":
        return this.approved(gate, approval, "restart_container", { container: s("container") }, m().worker.restartTitle(s("container")), () => host.dockerRestart(s("container")));
      case "restart_unit":
        return this.approved(gate, approval, "restart_unit", { unit: s("unit") }, m().worker.restartTitle(s("unit")), () => host.systemdRestart(s("unit")));
      case "set_env_var":
        return this.setEnv(input, gate);
      case "systemd_logs":
        return host.systemdLogs(s("unit"), n("lines"));
      case "systemd_status":
        return host.systemdStatus(s("unit"));
      default:
        throw new Error(`no implementation for ${name}`);
    }
  }

  private async probeOnce(incidentId: string): Promise<Verification> {
    const incident = this.deps.bitacora.get(incidentId);
    const refs = incident?.resources ?? [];
    if (refs.length === 0) return { ok: false, detail: m().worker.noResources, coverage: "none" };
    const states = await Promise.all(
      refs.map(async (ref) => {
        const state = await this.deps.probes.resource(ref).catch((err: unknown) => ({ status: "unknown" as const, summary: (err as Error).message }));
        return { ref, state };
      }),
    );
    const detail = states.map(({ ref, state }) => `${ref.resource}: ${state.status}, ${state.summary}`).join("; ");
    const known = states.filter(({ state }) => state.status !== "unknown");
    const coverage = known.length === 0 ? "none" : known.length === states.length ? "full" : "partial";
    return { ok: known.length > 0 && known.every(({ state }) => state.status === "up"), detail, coverage };
  }

  /** Twice, apart: what crashes on start looks up for a few seconds after a restart. */
  private async verify(incidentId: string, signal: AbortSignal): Promise<Verification> {
    const first = await this.probeOnce(incidentId);
    if (!first.ok) return first;
    await delay(this.deps.cfg.verifyDelayMs, undefined, { signal, ref: false }).catch(() => {
      throw new Interrupted();
    });
    return this.probeOnce(incidentId);
  }

  private async conclude(request: RepairRequest, incident: IncidentRecord, end: SessionEnd): Promise<void> {
    const { store, bitacora, brain, clock, log } = this.deps;
    const now = clock.now();
    const cost = store.run(request.id)?.tally ?? emptyTally();
    const report = composeReport(end, incident, cost);
    store.finish(request.id, end.outcome, now, report.subject, report.body);
    store.dropQuestions(request.id, now);
    bitacora.setRepairStatus(request.id, end.outcome === "repaired" ? "done" : "failed");
    bitacora.addEvent(incident.id, CLAUDE, EVENT.repairReport, `${report.subject}\n${report.body}`, now);
    if (end.outcome === "already_closed") {
      store.emailSent(request.id);
      return;
    }
    const day = new Date(now).toISOString().slice(0, 10);
    await brain.remember(incident.service, scrub(memoryLine(end, incident, day))).catch((err: unknown) => log.warn({ err }, "repair not remembered"));
    await tellUser({ ...this.deps, now: clock.now }, incident, report);
    await this.flushEmails();
  }

  /** The report goes by email whatever else happened, so a failed send is retried until it leaves. */
  async flushEmails(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      for (const mail of this.deps.store.emailsOwed()) {
        try {
          await this.deps.notifier.email(mail.subject, mail.body);
          this.deps.store.emailSent(mail.repairId);
        } catch (err) {
          this.deps.log.warn({ err, repair: mail.repairId }, "repair report email failed, will retry");
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  /** Runs at boot. Nothing that was in flight is dropped: it restarts if unspent, and is reported if not. */
  async recover(): Promise<void> {
    const { store, bitacora, clock } = this.deps;
    store.expirePendingApprovals(clock.now());
    for (const incident of bitacora.open()) {
      for (const repair of bitacora.repairs(incident.id)) {
        // A request taken before this worker existed has no row, and no one is working on it.
        if ((repair.status === "pending" || repair.status === "running") && !store.run(repair.id)) {
          store.addRun(repair.id, incident.id, repair.requestedAt);
          store.setState(repair.id, "running", clock.now());
        }
      }
    }
    for (const run of store.unfinished()) {
      // A turn cut by the crash was billed by the API, and its usage never came back.
      store.forfeit(run.repairId, this.month());
      const incident = bitacora.get(run.incidentId);
      const request = bitacora.repairs(run.incidentId).find((r) => r.id === run.repairId);
      if (!incident || !request) {
        store.finish(run.repairId, "already_closed", clock.now(), "", "");
        store.emailSent(run.repairId);
      } else if (run.state === "queued" && !this.deps.disabledReason) {
        this.queue.push(request);
      } else {
        const events = bitacora.events(incident.id);
        const mine = events.filter((e) => e.by === CLAUDE && e.at >= run.requestedAt);
        const actions = mine.filter((e) => e.action.startsWith("tool:")).map((e) => `${e.action.slice("tool:".length)} ${e.detail.split("\n")[0] ?? ""}`);
        const notes = mine.filter((e) => e.action === EVENT.claudeNote).map((e) => e.detail);
        await this.conclude(request, incident, { ...this.emptyEnd("interrupted"), actions, notes });
      }
    }
    this.pump();
    this.timer = setInterval(() => void this.flushEmails(), this.deps.cfg.retryMs);
    this.timer.unref();
    await this.flushEmails();
  }

  /** The running repair is left marked, not finished: its report goes out from `recover`, when the notifier is whole again. */
  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    const current = this.current;
    if (!current) return;
    current.abort.abort();
    await Promise.race([current.done, delay(STOP_WAIT_MS, undefined, { ref: false })]);
  }
}
