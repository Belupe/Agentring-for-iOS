import { randomUUID } from "node:crypto";
import type { Notifier, Tier } from "../contracts.js";
import { m } from "../i18n/index.js";
import type { RepairStore } from "./store.js";

/** Three or more doubts, or a third round of them, stop being a chat and ask for a call. */
const MANY_QUESTIONS = 3;

export interface UserQuestion {
  id: string;
  repairId: string;
  incidentId: string;
  service: string;
  tier: Tier;
  questions: string[];
  /** Too much for a quick answer: the user should be called. */
  needsCall: boolean;
}

/**
 * What the voice side implements. Each method returns the user's words, or undefined
 * when it couldn't get them; the question then goes out in writing.
 */
export interface VoiceBridge {
  callOpen(incidentId: string): boolean;
  /** Puts the question to the user inside the call already open. */
  askInCall(question: UserQuestion): Promise<string | undefined>;
  /** Calls the user to ask. */
  callToAsk(question: UserQuestion): Promise<string | undefined>;
}

export class AnswerTimeout extends Error {}

export class Interrupted extends Error {}

export function writtenQuestion(q: UserQuestion): { subject: string; body: string } {
  const t = m().questions;
  const intro = q.needsCall ? t.needsCall(q.service) : t.needOne(q.service);
  const body = [intro, "", ...q.questions.map((text) => `- ${text}`), "", t.paused(q.incidentId)].join("\n");
  return { subject: t.subject(q.service), body };
}

export class UserQuestions {
  private readonly waiting = new Map<string, { id: string; resolve(answer: string): void }>();

  constructor(
    private readonly deps: {
      store: RepairStore;
      notifier: Notifier;
      voice: VoiceBridge | undefined;
      answerTimeoutMs: number;
      now(): number;
    },
  ) {}

  private async deliver(q: UserQuestion): Promise<string | undefined> {
    const { voice, notifier } = this.deps;
    const voiced = voice ? await (voice.callOpen(q.incidentId) ? voice.askInCall(q) : voice.callToAsk(q)) : undefined;
    if (voiced !== undefined) return voiced;
    const { subject, body } = writtenQuestion(q);
    const sent = await Promise.allSettled([notifier.message(body), notifier.email(subject, body)]);
    if (sent.every((s) => s.status === "rejected")) throw new Error(m().questions.undeliverable);
    return undefined;
  }

  /**
   * Resolves with the user's words, however long they take, up to the timeout. `holdMs` keeps the question
   * off every channel that long: the call is reading it out, and if that call is gone, silence is what says so.
   */
  async ask(q: Omit<UserQuestion, "id" | "needsCall">, askedBefore: number, signal: AbortSignal, holdMs = 0): Promise<string> {
    const question: UserQuestion = { ...q, id: `q_${randomUUID().replaceAll("-", "").slice(0, 16)}`, needsCall: askedBefore + q.questions.length >= MANY_QUESTIONS };
    const { store, answerTimeoutMs, now } = this.deps;
    store.addQuestion({ id: question.id, repairId: q.repairId, incidentId: q.incidentId, question: q.questions.join("\n"), askedAt: now() });

    let timer: NodeJS.Timeout | undefined;
    let hold: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    // Registered first: a fast answer must find the door open even before the message is sent.
    const answered = new Promise<string>((resolve, reject) => {
      this.waiting.set(q.incidentId, { id: question.id, resolve });
      timer = setTimeout(() => reject(new AnswerTimeout()), answerTimeoutMs);
      timer.unref();
      onAbort = () => reject(new Interrupted());
      signal.addEventListener("abort", onAbort, { once: true });
    });
    answered.catch(() => undefined);
    const held = new Promise<boolean>((resolve) => {
      if (holdMs <= 0) return resolve(false);
      hold = setTimeout(() => resolve(false), holdMs);
      hold.unref();
      void answered.then(
        () => resolve(true),
        () => resolve(true),
      );
    });
    const delivered = held.then((settled) =>
      settled
        ? answered
        : this.deliver(question).then((direct) => {
            if (direct === undefined) return answered;
            store.answerQuestion(question.id, direct, now());
            return direct;
          }),
    );
    try {
      // A voice call that hangs must not outlive the timeout or a shutdown.
      return await Promise.race([delivered, answered]);
    } finally {
      clearTimeout(timer);
      clearTimeout(hold);
      if (onAbort) signal.removeEventListener("abort", onAbort);
      this.waiting.delete(q.incidentId);
    }
  }

  /** False when nothing in this process is waiting: the answer has nowhere to go. */
  answer(incidentId: string, text: string): boolean {
    const waiter = this.waiting.get(incidentId);
    if (!waiter) return false;
    this.deps.store.answerQuestion(waiter.id, text, this.deps.now());
    waiter.resolve(text);
    return true;
  }
}
