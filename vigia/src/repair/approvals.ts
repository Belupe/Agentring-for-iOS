import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { m } from "../i18n/index.js";
import type { Notifier, Tier } from "../contracts.js";
import { Interrupted } from "./questions.js";
import type { ApprovalRow, RepairStore } from "./store.js";

const PREFIX = "vigia-approval-v1";
const REQUIRES_USER_VALUE = "user";

export interface ApproverDevice {
  id: string;
  name?: string;
  /** Base64 of the P-256 key in SPKI DER, as the phone shows it at enrolment. */
  public_key: string;
}

export interface ApproverFile {
  devices: ApproverDevice[];
  /** Root's switch for the temporary path through the Access page. */
  allow_access_page: boolean;
}

export const readApprovers = (path: string) => (): ApproverFile => {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ApproverFile>;
  return { devices: parsed.devices ?? [], allow_access_page: parsed.allow_access_page === true };
};

/** What the tool wants done. `lines` and `title` come from code, `why` from Claude: the phone keeps them apart. */
export interface ApprovalAsk {
  verb: string;
  args: Record<string, string>;
  title: string;
  lines: string[];
  hazards: string[];
  why: string;
}

export interface ApprovalRequest extends ApprovalAsk {
  repairId: string;
  incidentId: string;
  service: string;
  tier: Tier;
}

export interface Grant {
  /** Handed to the helper, which verifies it again. */
  helper: object;
  by: string;
  /** Typed on the phone. It never reaches Claude, the incident log or a log line. */
  value?: string;
}

export interface ApprovalGate {
  request(ask: ApprovalRequest, signal: AbortSignal): Promise<Grant>;
}

export class ApprovalDenied extends Error {}

export type Decision = "approve" | "reject";

export interface SignedDecision {
  approval_id: string;
  decision: Decision;
  device_id: string;
  signature: string;
  /** Only when the action asks the operator to type the value. */
  value?: string;
}

export type DecisionResult = "ok" | "not_found" | "expired" | "bad_signature" | "value_required" | "access_disabled";

export const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");

/** The exact bytes the phone signs. Binding the action's hash means the text on screen is what gets approved. */
export const signedMessage = (decision: Decision, actionJson: string, valueHash: string) => `${PREFIX}\n${decision}\n${sha256Hex(actionJson)}\n${valueHash}`;

function validSignature(device: ApproverDevice, message: string, signature: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(device.public_key, "base64"), format: "der", type: "spki" });
    return verify("sha256", Buffer.from(message), { key, dsaEncoding: "der" }, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

interface Waiter {
  resolve(grant: Grant): void;
  reject(err: Error): void;
}

/** The app finds the id by matching `/aprobar/<id>` in the message, so the path stays as it is. */
export const approvalLink = (publicUrl: string, id: string) => `${publicUrl}/aprobar/${id}`;

/**
 * The only way a risky action gets its yes. An answer to ask_user is text that Claude reads,
 * so nothing here looks at text: only a signature made with a key that isn't on this machine.
 */
export class Approvals implements ApprovalGate {
  private readonly waiting = new Map<string, Waiter>();

  constructor(
    private readonly deps: {
      store: RepairStore;
      notifier: Notifier;
      approvers: () => ApproverFile;
      publicUrl: string;
      ttlMs: number;
      now(): number;
    },
  ) {}

  async request(ask: ApprovalRequest, signal: AbortSignal): Promise<Grant> {
    const { store, notifier, publicUrl, ttlMs, now } = this.deps;
    const approvers = this.deps.approvers();
    if (approvers.devices.length === 0 && !approvers.allow_access_page) {
      throw new ApprovalDenied(m().approvals.noPhone);
    }
    const id = randomBytes(16).toString("hex");
    const expiresAt = now() + ttlMs;
    // Built once and kept as a string: what is signed, stored and shown are the same bytes.
    const actionJson = JSON.stringify({
      v: 1,
      approval_id: id,
      nonce: randomBytes(16).toString("hex"),
      incident_id: ask.incidentId,
      repair_id: ask.repairId,
      service: ask.service,
      tier: ask.tier,
      verb: ask.verb,
      args: ask.args,
      expires_at: expiresAt,
      title: ask.title,
      lines: ask.lines,
      hazards: ask.hazards,
      claude_says: ask.why.slice(0, 300),
    });
    store.addApproval({ id, repairId: ask.repairId, incidentId: ask.incidentId, actionJson, expiresAt });

    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const answered = new Promise<Grant>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      timer = setTimeout(() => {
        store.decideApproval(id, "expired", "", now());
        reject(new ApprovalDenied(m().approvals.expired));
      }, ttlMs);
      timer.unref();
      onAbort = () => reject(new Interrupted());
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      // Only the link: the details are read after signing in, not on a lock screen.
      const link = approvalLink(publicUrl, id);
      const sent = await Promise.allSettled([notifier.message(m().approvals.pending(link)), notifier.email(m().approvals.pendingSubject, link)]);
      if (sent.every((s) => s.status === "rejected")) throw new ApprovalDenied(m().approvals.unreachable);
      return await answered;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener("abort", onAbort);
      this.waiting.delete(id);
    }
  }

  view(id: string): ApprovalRow | undefined {
    return this.deps.store.approval(id);
  }

  private open(id: string): ApprovalRow | "not_found" | "expired" {
    const row = this.deps.store.approval(id);
    if (!row || !this.waiting.has(id)) return "not_found";
    return row.state !== "pending" || row.expiresAt < this.deps.now() ? "expired" : row;
  }

  private settle(row: ApprovalRow, decision: Decision, by: string, grant: Grant): void {
    const waiter = this.waiting.get(row.id);
    this.deps.store.decideApproval(row.id, decision === "approve" ? "approved" : "rejected", by, this.deps.now());
    if (decision === "approve") waiter?.resolve(grant);
    else waiter?.reject(new ApprovalDenied(m().approvals.rejected));
  }

  private valueProblem(row: ApprovalRow, decision: Decision, value: string | undefined): boolean {
    const action = JSON.parse(row.actionJson) as { args: Record<string, string> };
    return decision === "approve" && action.args.value_source === REQUIRES_USER_VALUE && !value;
  }

  decideSigned(incidentId: string, d: SignedDecision): DecisionResult {
    const row = this.open(d.approval_id);
    if (typeof row === "string") return row;
    if (row.incidentId !== incidentId) return "not_found";
    if (this.valueProblem(row, d.decision, d.value)) return "value_required";
    const device = this.deps.approvers().devices.find((x) => x.id === d.device_id);
    const valueHash = d.value ? sha256Hex(d.value) : "";
    if (!device || !validSignature(device, signedMessage(d.decision, row.actionJson, valueHash), d.signature)) return "bad_signature";
    const grant: Grant = {
      helper: { kind: "device", action_json: row.actionJson, device_id: d.device_id, signature: d.signature },
      by: device.name ?? device.id,
      ...(d.value ? { value: d.value } : {}),
    };
    this.settle(row, d.decision, device.name ?? device.id, grant);
    return "ok";
  }

  /** The temporary path. Weaker: a browser session instead of a key and Face ID per action. */
  decideByAccess(id: string, decision: Decision, email: string, value: string | undefined): DecisionResult {
    if (!this.deps.approvers().allow_access_page) return "access_disabled";
    const row = this.open(id);
    if (typeof row === "string") return row;
    if (this.valueProblem(row, decision, value)) return "value_required";
    const grant: Grant = { helper: { kind: "access", action_json: row.actionJson }, by: email, ...(value ? { value } : {}) };
    this.settle(row, decision, email, grant);
    return "ok";
  }
}
