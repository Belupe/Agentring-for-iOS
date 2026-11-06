import Anthropic from "@anthropic-ai/sdk";
import { blockedEvent, errorEvent, EVENT, toolEvent } from "../detect/events.js";
import { m } from "../i18n/index.js";
import { maskText } from "./masks.js";
import { MODEL, type Effort } from "./config.js";
import { CACHE_READ_USD_PER_TOKEN, CACHE_WRITE_USD_PER_TOKEN, OUTPUT_USD_PER_TOKEN, addTally, emptyTally, priceUsage, type Tally, type TokenUsage } from "./pricing.js";
import { AnswerTimeout, Interrupted } from "./questions.js";
import type { Verdict } from "./guard.js";
import type { Outcome } from "./store.js";
import { TOOLS } from "./tools.js";
import { trimOutput } from "./trim.js";

type Message = Anthropic.Beta.BetaMessage;
type MessageParam = Anthropic.Beta.BetaMessageParam;
type ContentBlock = Anthropic.Beta.BetaContentBlock;
type ToolResult = Anthropic.Beta.BetaToolResultBlockParam;
type ToolUse = Anthropic.Beta.BetaToolUseBlock;
export type StreamParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

const MAX_TOKENS = 64_000;
/** Below this a turn can't do useful work: thinking alone would use it up. */
const MIN_TURN_TOKENS = 2_048;
export const MIN_TURN_USD = MIN_TURN_TOKENS * OUTPUT_USD_PER_TOKEN;
const MIN_TASK_BUDGET = 20_000;
const MAX_ROUNDS = 2;
const MAX_JSON_RETRIES = 2;
/** A rough ceiling for sizing the next turn. The real count comes back in usage. */
const CHARS_PER_TOKEN = 3;
/** Past this the 5-minute cache has gone, and the whole context is written again. */
const CACHE_COLD_MS = 270_000;
const MAX_ACTION_CHARS = 300;

const BETAS = [
  "server-side-fallback-2026-07-01",
  "task-budgets-2026-03-13",
  "thinking-display-updates-2026-08-18",
  "mid-conversation-output-config-2026-07-01",
];
const SKILLS_BETA = "code-execution-2025-08-25";
const DIAGNOSTICS_BETA = "cache-diagnosis-2026-04-07";

export interface StreamClient {
  stream(params: StreamParams, options: { signal: AbortSignal }): { finalMessage(): Promise<Message> };
}

export interface Room {
  usd: number;
  limit: "budget" | "monthly_budget";
}

export interface SessionBudget {
  /** What this repair may still spend. */
  room(): Room;
  /** Writes down the worst case before the turn starts, so a crash can't hide what it cost. */
  reserve(usd: number): void;
  /** The API refused before running anything: nothing was billed. */
  release(): void;
  /** The turn died halfway and its usage is lost: the worst case stands. */
  forfeit(): void;
  charge(t: Tally): Promise<void>;
}

export interface FinishInput {
  repaired: boolean;
  title: string;
  found: string;
  changed: string;
  verified: string;
}

export interface Verification {
  ok: boolean;
  detail: string;
  /** How much of the incident the probes could see: `external` resources report nothing. */
  coverage: "full" | "partial" | "none";
}

/** Kept by the caller, so an exception doesn't lose what was already done on the server. */
export interface Trail {
  actions: string[];
  notes: string[];
}

export interface SessionDeps {
  client: StreamClient;
  system: Anthropic.Beta.BetaTextBlockParam[];
  brief: string;
  /** The operator's words, as a system message: the data before it can't imitate that channel. */
  request: string;
  trail: Trail;
  effort: Effort;
  skills: string[];
  maxTurns: number;
  maxMinutes: number;
  cacheDiagnostics: boolean;
  now(): number;
  signal: AbortSignal;
  budget: SessionBudget;
  guard: { check(name: string, input: unknown): Promise<Verdict> };
  /** `approval` is the guard's reason when the tool needs the operator's signature first. */
  run(name: string, input: Record<string, unknown>, approval: string | undefined): Promise<string>;
  verify(): Promise<Verification>;
  /** Whether a container is the affected service's, or something it can read. */
  inScope(container: string): Promise<boolean>;
  /** Goes to the journal and the incident log. */
  cacheNote(detail: string): void;
  /** Writes one line to the incident log: every command and its result stay on record. */
  record(action: string, detail: string): void;
  /** Time spent waiting for the user doesn't count against the time limit. */
  pausedMs(): number;
  /** False once the incident is closed: nothing left to repair, so nothing more to spend. */
  stillOpen(): boolean;
  /** True while a call waits for `ask_user` or `no_doubts`. */
  doubtsOpen(): boolean;
}

export interface SessionEnd {
  outcome: Outcome;
  title?: string;
  found?: string;
  changed?: string;
  verified?: string;
  probes?: string;
  detail?: string;
  notes: string[];
  actions: string[];
  tally: Tally;
}

/** The log's own line for a call: the target, without file contents. */
function actionLine(name: string, input: unknown): string {
  const { container, unit, path, name: variable } = (input ?? {}) as Record<string, unknown>;
  const target = [container, unit, path, variable].find((v) => typeof v === "string");
  return target !== undefined ? `${name} ${target}` : `${name} ${maskText(JSON.stringify(input)).slice(0, MAX_ACTION_CHARS)}`;
}

function divergence(turn: number, reason: Anthropic.Beta.BetaCacheMissReason): string {
  return m().session.cacheMiss(turn, reason.type, "cache_missed_input_tokens" in reason ? reason.cache_missed_input_tokens : undefined);
}

/** After a mid-output fallback, only text from before the last switch of model may be sent back or acted on. */
export function echoable(content: ContentBlock[]): ContentBlock[] {
  const boundary = content.map((b) => b.type).lastIndexOf("fallback");
  if (boundary < 0) return content;
  return content.filter((b, i) => i > boundary || b.type === "text");
}

function reason(err: unknown): string {
  const t = m().session;
  if (err instanceof Anthropic.AuthenticationError) return t.apiKeyRejected;
  if (err instanceof Anthropic.RateLimitError) return t.apiRateLimited;
  if (err instanceof Anthropic.APIConnectionError) return t.apiUnreachable;
  if (err instanceof Anthropic.APIError) return t.apiFailed(err.status, err.message);
  return (err as Error).message;
}

function requestTemplate(d: SessionDeps): Omit<StreamParams, "max_tokens" | "messages"> {
  const taskBudget = Math.max(MIN_TASK_BUDGET, Math.round(d.budget.room().usd / OUTPUT_USD_PER_TOKEN));
  const skills = d.skills.length > 0;
  return {
    model: MODEL,
    betas: [...BETAS, ...(skills ? [SKILLS_BETA] : [])],
    system: d.system,
    tools: skills ? [...TOOLS, { type: "code_execution_20260521", name: "code_execution" }] : TOOLS,
    thinking: { type: "adaptive", display: "updates" },
    // The budget is set once: changing it mid-task would invalidate the cache.
    output_config: { effort: d.effort, task_budget: { type: "tokens", total: taskBudget } },
    fallbacks: "default",
    // On top of the two explicit breakpoints in `system`, this one follows the growing tail.
    cache_control: { type: "ephemeral" },
  };
}

export async function runSession(d: SessionDeps): Promise<SessionEnd> {
  const template = requestTemplate(d);
  const messages: MessageParam[] = [
    { role: "user", content: d.brief },
    { role: "system", content: d.request },
  ];
  const { notes, actions } = d.trail;
  let tally = emptyTally();
  const end = (outcome: Outcome, extra: Partial<SessionEnd> = {}): SessionEnd => ({ outcome, notes, actions, tally, ...extra });

  const started = d.now();
  let round = 1;
  let turn = 0;
  let jsonRetries = 0;
  let nudged = false;
  let containerId: string | undefined;
  let lastPromptTokens = 0;
  let lastRequestAt: number | undefined;
  let diagnostics = d.cacheDiagnostics;
  let previousId: string | null = null;
  // The first turn writes the whole prefix to the cache.
  let newChars = d.brief.length + d.request.length + JSON.stringify(d.system).length + JSON.stringify(TOOLS).length;

  const execute = async (call: ToolUse): Promise<ToolResult> => {
    const verdict = await d.guard.check(call.name, call.input);
    const shown = JSON.stringify(call.input);
    if (!verdict.allow) {
      d.record(blockedEvent(call.name), `${shown}: ${verdict.reason}`);
      const content = verdict.invalid ? JSON.stringify({ INVALID_JSON: shown }) : m().session.blocked(verdict.reason);
      return { type: "tool_result", tool_use_id: call.id, is_error: true, content };
    }
    try {
      const input = call.input as Record<string, unknown>;
      const output = await trimOutput(call.name, input, maskText(await d.run(call.name, input, verdict.approval)), d.inScope);
      d.record(toolEvent(call.name), `${shown}\n${output}`);
      actions.push(actionLine(call.name, call.input));
      return { type: "tool_result", tool_use_id: call.id, content: output };
    } catch (err) {
      if (err instanceof Interrupted || err instanceof AnswerTimeout) throw err;
      const message = maskText((err as Error).message);
      d.record(errorEvent(call.name), `${shown}: ${message}`);
      return { type: "tool_result", tool_use_id: call.id, is_error: true, content: message };
    }
  };

  const verifyFinish = async (call: ToolUse, results: ToolResult[]): Promise<SessionEnd | undefined> => {
    const verdict = await d.guard.check(call.name, call.input);
    if (!verdict.allow) {
      const content = verdict.invalid ? JSON.stringify({ INVALID_JSON: JSON.stringify(call.input) }) : m().session.blocked(verdict.reason);
      results.push({ type: "tool_result", tool_use_id: call.id, is_error: true, content });
      return undefined;
    }
    const input = call.input as FinishInput;
    const check = await d.verify();
    d.record(EVENT.verification, check.detail);
    const report = { title: input.title, found: input.found, changed: input.changed, verified: input.verified, probes: check.detail };
    if (!input.repaired) return end("not_repaired", report);
    // Another round can't help when no probe can see the service.
    if (check.coverage === "none") return end("not_verified", report);
    if (check.ok) return end(check.coverage === "full" ? "repaired" : "partially_verified", report);
    if (round >= MAX_ROUNDS) return end("not_verified", report);
    round++;
    results.push({ type: "tool_result", tool_use_id: call.id, is_error: true, content: m().session.stillDown(check.detail) });
    return undefined;
  };

  for (;;) {
    if (d.signal.aborted) throw new Interrupted();
    if (!d.stillOpen()) return end("closed_during");
    const elapsed = d.now() - started - d.pausedMs();
    if (turn >= d.maxTurns || elapsed > d.maxMinutes * 60_000) return end("time_limit");
    turn++;

    const room = d.budget.room();
    const cold = lastRequestAt !== undefined && d.now() - lastRequestAt > CACHE_COLD_MS;
    const contextRate = cold ? CACHE_WRITE_USD_PER_TOKEN : CACHE_READ_USD_PER_TOKEN;
    const inputCost = lastPromptTokens * contextRate + (newChars / CHARS_PER_TOKEN) * CACHE_WRITE_USD_PER_TOKEN;
    const affordable = Math.floor((room.usd - inputCost) / OUTPUT_USD_PER_TOKEN);
    if (affordable < MIN_TURN_TOKENS) return end(room.limit);
    const maxTokens = Math.min(MAX_TOKENS, affordable);
    d.budget.reserve(inputCost + maxTokens * OUTPUT_USD_PER_TOKEN);
    lastRequestAt = d.now();

    let message: Message;
    try {
      const stream = d.client.stream(
        {
          ...template,
          // Not part of the prompt: the id changes every turn without moving the cached prefix.
          ...(diagnostics ? { betas: [...(template.betas ?? []), DIAGNOSTICS_BETA], diagnostics: { previous_message_id: previousId } } : {}),
          max_tokens: maxTokens,
          messages,
          ...(d.skills.length > 0
            ? { container: { ...(containerId ? { id: containerId } : {}), skills: d.skills.map((id) => ({ type: "custom" as const, skill_id: id, version: "latest" })) } }
            : {}),
        },
        { signal: d.signal },
      );
      message = await stream.finalMessage();
      jsonRetries = 0;
    } catch (err) {
      // Left reserved: the next boot turns it into spend.
      if (d.signal.aborted) throw new Interrupted();
      // A 400 bills nothing, so one retry without the beta costs a request and no money.
      if (diagnostics && err instanceof Anthropic.APIError && err.status === 400) {
        diagnostics = false;
        d.budget.release();
        d.cacheNote(m().session.cacheDiagnosticsOff(reason(err)));
        turn--;
        continue;
      }
      // A status means the API answered with an error. Anything else died mid-stream, and those tokens were billed.
      if (err instanceof Anthropic.APIError && err.status !== undefined) d.budget.release();
      else d.budget.forfeit();
      // Only an unparseable tool input is retried; a turn that never completed left no tool_use to answer.
      if (err instanceof Anthropic.APIError || jsonRetries >= MAX_JSON_RETRIES) return end("failed", { detail: reason(err) });
      jsonRetries++;
      continue;
    }

    const cost = priceUsage(message.usage as TokenUsage, message.model);
    tally = addTally(tally, cost);
    await d.budget.charge(cost);
    containerId = message.container?.id ?? containerId;
    previousId = message.id;
    const miss = message.diagnostics?.cache_miss_reason;
    if (miss) d.cacheNote(divergence(turn, miss));
    const usage = message.usage;
    lastPromptTokens = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + usage.output_tokens;
    newChars = 0;

    if (message.stop_reason === "refusal") {
      const category = message.stop_details?.category;
      const explanation = message.stop_details?.explanation;
      d.record(EVENT.apiRefusal, m().session.refusal(category, explanation));
      return end("refused", { detail: m().session.refused(category, explanation) });
    }

    const content = echoable(message.content);
    for (const block of content) {
      const note = block.type === "thinking" ? block.thinking : block.type === "text" ? block.text : "";
      if (note.trim()) {
        notes.push(note.trim());
        d.record(EVENT.claudeNote, note.trim());
      }
    }
    const calls = content.filter((b): b is ToolUse => b.type === "tool_use");

    if (message.stop_reason === "max_tokens") {
      // A cut tool input can still look complete, so that turn's tools never run.
      if (maxTokens < MAX_TOKENS) return end(room.limit);
      return end("failed", { detail: m().session.cutByLength });
    }
    if (message.stop_reason === "pause_turn") {
      messages.push({ role: "assistant", content });
      continue;
    }

    if (calls.length === 0) {
      const text = content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
      // auto never guarantees a tool call. One reminder, then the text stands as the report.
      if (!nudged) {
        nudged = true;
        messages.push({ role: "assistant", content });
        messages.push({ role: "user", content: d.doubtsOpen() ? m().session.decideDoubts : m().session.closeWithFinish });
        continue;
      }
      const check = await d.verify();
      d.record(EVENT.verification, check.detail);
      return end("not_verified", { found: text, probes: check.detail });
    }

    messages.push({ role: "assistant", content });
    const results: ToolResult[] = [];
    const finish = calls.find((c) => c.name === "finish_repair");
    for (const call of calls) if (call !== finish) results.push(await execute(call));
    const roundBefore = round;
    const done = finish ? await verifyFinish(finish, results) : undefined;
    if (done) return done;

    newChars = results.reduce((sum, r) => sum + (typeof r.content === "string" ? r.content.length : 0), 0);
    if (round > roundBefore) {
      // Escalates to `high` only if the first round didn't fix it, without losing the cache.
      messages.push({ role: "user", content: [...results, { type: "text", text: m().session.keepGoing }] });
      if (d.effort === "medium" || d.effort === "low") messages.push({ role: "system", content: [], output_config: { effort: "high" } });
    } else {
      messages.push({ role: "user", content: results });
    }
  }
}
