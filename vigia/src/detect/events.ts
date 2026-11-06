import { m } from "../i18n/index.js";

/** Stored in incident_events.action. Stable identifiers: the words people read come from i18n. */
export const EVENT = {
  incidentOpened: "incident_opened",
  incidentClosed: "incident_closed",
  stoppedByHand: "stopped_by_hand",
  mergedInto: "merged_into",
  serviceJoined: "service_joined",
  fellAgain: "fell_again",
  repairRequested: "repair_requested",
  messageSent: "message_sent",
  messageFailed: "message_failed",
  emailSent: "email_sent",
  emailFailed: "email_failed",
  call: "call",
  calendarUnavailable: "calendar_unavailable",
  decision: "decision",
  repairQueued: "repair_queued",
  repairStarted: "repair_started",
  answerToClaude: "answer_to_claude",
  questionToOperator: "question_to_operator",
  approvalRequested: "approval_requested",
  approvalSigned: "approval_signed",
  cacheDiagnostics: "cache_diagnostics",
  repairReport: "repair_report",
  verification: "verification",
  apiRefusal: "api_refusal",
  claudeNote: "claude_note",
} as const;

export const toolEvent = (name: string) => `tool:${name}`;
export const blockedEvent = (name: string) => `blocked:${name}`;
export const errorEvent = (name: string) => `error:${name}`;

/** Actor names stored in incident_events.by. */
export const ACTOR = { vigia: "vigia", claude: "claude", user: "user" } as const;

/** Rows written before the identifiers were stable carry Spanish labels; they are read as the identifier. */
const LEGACY: Record<string, string> = {
  "incidencia abierta": EVENT.incidentOpened,
  "incidencia cerrada": EVENT.incidentClosed,
  "parado a mano": EVENT.stoppedByHand,
  agrupada: EVENT.mergedInto,
  agrupado: EVENT.serviceJoined,
  "ha vuelto a caer": EVENT.fellAgain,
  "reparación pedida": EVENT.repairRequested,
  "mensaje enviado": EVENT.messageSent,
  "mensaje fallido": EVENT.messageFailed,
  "correo enviado": EVENT.emailSent,
  "correo fallido": EVENT.emailFailed,
  llamada: EVENT.call,
  "agenda no disponible": EVENT.calendarUnavailable,
  decisión: EVENT.decision,
  "reparación en cola": EVENT.repairQueued,
  "reparación iniciada": EVENT.repairStarted,
  "respuesta a Claude": EVENT.answerToClaude,
  "pide aprobación": EVENT.approvalRequested,
  "aprobación firmada": EVENT.approvalSigned,
  "diagnóstico de caché": EVENT.cacheDiagnostics,
  "informe de reparación": EVENT.repairReport,
  verificación: EVENT.verification,
  "rechazo de la API": EVENT.apiRefusal,
  "nota de Claude": EVENT.claudeNote,
};
const LEGACY_PREFIX: Array<[string, string]> = [
  ["herramienta: ", "tool:"],
  ["bloqueado: ", "blocked:"],
  ["error: ", "error:"],
];
const LEGACY_ACTOR: Record<string, string> = { vigía: ACTOR.vigia, usuario: ACTOR.user };

export function normalizeAction(action: string): string {
  const exact = LEGACY[action];
  if (exact) return exact;
  for (const [old, now] of LEGACY_PREFIX) if (action.startsWith(old)) return `${now}${action.slice(old.length)}`;
  return action;
}

export const normalizeActor = (by: string) => LEGACY_ACTOR[by] ?? by;

/** What a person reads for a stored action; unknown identifiers show as they are. */
export function actionLabel(action: string): string {
  const t = m().events;
  const [kind, rest] = [action.slice(0, action.indexOf(":")), action.slice(action.indexOf(":") + 1)];
  if (action.includes(":")) {
    if (kind === "tool") return t.tool(rest);
    if (kind === "blocked") return t.blocked(rest);
    if (kind === "error") return t.error(rest);
  }
  return t.labels[action] ?? action;
}
