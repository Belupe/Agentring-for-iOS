import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { language, m } from "../i18n/index.js";
import type { Approvals, Decision, DecisionResult, SignedDecision } from "./approvals.js";

const CLOCK_TOLERANCE_S = 5;
/** Access sessions last hours. An approval needs someone who has just signed in. */
const MAX_SESSION_AGE_S = 900;
const STATUS: Record<Exclude<DecisionResult, "ok">, number> = { not_found: 404, expired: 410, bad_signature: 403, value_required: 400, access_disabled: 403 };

export interface AccessIdentity {
  email: string;
  issuedAt: number;
}

export type FreshAccess = (token: string) => Promise<AccessIdentity>;

export function accessIdentity(team: string, aud: string, keys?: JWTVerifyGetKey): FreshAccess {
  const issuer = `https://${team}.cloudflareaccess.com`;
  const jwks = keys ?? createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
  return async (token) => {
    const { payload } = await jwtVerify(token, jwks, { algorithms: ["RS256"], issuer, audience: aud, requiredClaims: ["exp", "iat"], clockTolerance: CLOCK_TOLERANCE_S });
    if (typeof payload.email !== "string" || !payload.email) throw new Error("no email claim");
    return { email: payload.email.toLowerCase(), issuedAt: payload.iat as number };
  };
}

const page = (nonce: string) => {
  const t = m().approvals.page;
  // JSON.stringify keeps every string a literal inside the script, whatever the language.
  const text = JSON.stringify(t).replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="${language()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${t.title}</title>
<style nonce="${nonce}">
body{font:16px/1.5 system-ui,sans-serif;margin:0 auto;max-width:36rem;padding:16px;background:#fff;color:#111}
pre{white-space:pre-wrap;word-break:break-word;background:#f3f3f3;padding:12px;border-radius:8px}
.warn{color:#a30000}.said{border-left:3px solid #999;padding-left:12px;color:#444}
button{font:inherit;padding:10px 16px;margin-right:8px}input{font:inherit;width:100%;box-sizing:border-box;padding:8px;margin:8px 0}
@media (prefers-color-scheme:dark){body{background:#111;color:#eee}pre{background:#222}.warn{color:#ff8080}.said{color:#bbb}}
</style></head><body><main id="main">${t.loading}</main>
<script nonce="${nonce}">
const t = ${text};
const id = location.pathname.split("/").pop();
const main = document.getElementById("main");
const add = (tag, text, cls) => { const el = document.createElement(tag); el.textContent = text; if (cls) el.className = cls; main.append(el); return el; };
async function decide(decision, input) {
  const res = await fetch(location.pathname + "/decision", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision, ...(input?.value ? { value: input.value } : {}) }) });
  main.textContent = res.ok ? t.done : t.failed + res.status;
}
(async () => {
  const res = await fetch(location.pathname + "/data");
  if (!res.ok) { main.textContent = t.gone; return; }
  const { action_json, state } = await res.json();
  const action = JSON.parse(action_json);
  main.textContent = "";
  add("h1", action.title);
  add("p", action.service + " (" + action.tier + ")");
  add("pre", action.lines.join("\\n"));
  if (action.hazards.length) add("p", t.hazards + action.hazards.join(", "), "warn");
  if (action.claude_says) { add("p", t.claudeSays); add("p", action.claude_says, "said"); }
  if (state !== "pending") { add("p", t.state + state); return; }
  let input;
  if (action.args.value_source === "user") { input = add("input"); input.type = "password"; input.placeholder = t.value; input.autocomplete = "off"; }
  add("button", t.approve).addEventListener("click", () => decide("approve", input));
  add("button", t.reject).addEventListener("click", () => decide("reject"));
})();
</script></body></html>`;
};

/** Nothing here is reachable by Claude. The bearer key isn't accepted either: it sits on this machine. */
export function registerApprovalRoutes(app: FastifyInstance, deps: { approvals: () => Approvals | undefined; access: FreshAccess | undefined; allowedUsers: string[]; now(): number }) {
  const send = (reply: FastifyReply, result: DecisionResult) =>
    result === "ok" ? reply.send({ ok: true }) : reply.code(STATUS[result]).send({ error: { code: result, message: m().approvals.decisionFailed } });

  /** For the phone. The id is a 128-bit capability delivered by push, and it expires. */
  app.get<{ Params: { id: string } }>("/v1/approvals/:id", async (req, reply) => {
    const row = deps.approvals()?.view(req.params.id);
    if (!row) return reply.code(404).send({ error: { code: "not_found", message: m().approvals.notFound } });
    return { action_json: row.actionJson, state: row.state, expires_at: row.expiresAt };
  });

  const identity = async (req: FastifyRequest, reply: FastifyReply) => {
    const token = req.headers["cf-access-jwt-assertion"];
    if (!deps.access || typeof token !== "string") return reply.code(401).send({ error: { code: "unauthorized", message: m().approvals.noAccessSession } });
    let who: AccessIdentity;
    try {
      who = await deps.access(token);
    } catch {
      return reply.code(401).send({ error: { code: "unauthorized", message: m().approvals.badSession } });
    }
    if (deps.allowedUsers.length === 0 || !deps.allowedUsers.includes(who.email)) return reply.code(403).send({ error: { code: "forbidden", message: m().approvals.notApprover } });
    if (deps.now() / 1000 - who.issuedAt > MAX_SESSION_AGE_S) return reply.code(401).send({ error: { code: "stale_session", message: m().approvals.staleSession } });
    (req as FastifyRequest & { approver?: string }).approver = who.email;
  };

  app.get("/aprobar/:id", async (_req, reply) => {
    const nonce = randomBytes(16).toString("base64");
    return reply
      .header("content-security-policy", `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`)
      .header("cache-control", "no-store")
      .type("text/html; charset=utf-8")
      .send(page(nonce));
  });

  app.get<{ Params: { id: string } }>("/aprobar/:id/data", { preHandler: identity }, async (req, reply) => {
    const row = deps.approvals()?.view(req.params.id);
    if (!row) return reply.code(404).send({ error: { code: "not_found", message: m().approvals.notFound } });
    return { action_json: row.actionJson, state: row.state };
  });

  app.post<{ Params: { id: string }; Body: { decision: Decision; value?: string } }>(
    "/aprobar/:id/decision",
    {
      preHandler: identity,
      bodyLimit: 16 * 1024,
      schema: {
        body: {
          type: "object",
          required: ["decision"],
          additionalProperties: false,
          properties: { decision: { type: "string", enum: ["approve", "reject"] }, value: { type: "string", minLength: 1, maxLength: 4096 } },
        },
      },
    },
    async (req, reply) => {
      // Stricter than the calendar: no header means no browser proved where this came from.
      if (req.headers["sec-fetch-site"] !== "same-origin") return reply.code(403).send({ error: { code: "forbidden", message: m().approvals.crossOrigin } });
      const approvals = deps.approvals();
      if (!approvals) return reply.code(404).send({ error: { code: "not_found", message: m().approvals.notFound } });
      const by = (req as FastifyRequest & { approver?: string }).approver as string;
      return send(reply, approvals.decideByAccess(req.params.id, req.body.decision, by, req.body.value));
    },
  );

  return { send };
}

export const approvalBodySchema = {
  type: "object",
  required: ["approval_id", "decision", "device_id", "signature"],
  additionalProperties: false,
  properties: {
    approval_id: { type: "string", pattern: "^[0-9a-f]{32}$" },
    decision: { type: "string", enum: ["approve", "reject"] },
    device_id: { type: "string", minLength: 1, maxLength: 128 },
    signature: { type: "string", minLength: 1, maxLength: 512 },
    value: { type: "string", minLength: 1, maxLength: 4096 },
  },
};

export type ApprovalBody = SignedDecision;
