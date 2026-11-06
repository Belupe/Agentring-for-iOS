import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Bitacora } from "./bitacora.js";
import { ACTOR } from "./events.js";
import { parseGeneric, parseKuma } from "./hooks.js";
import { m } from "../i18n/index.js";
import { scrub } from "./scrub.js";
import type { Clock, IncidentRecord, RepairWorker, Signal, Source } from "./types.js";

const HOOK_BODY_LIMIT = 64 * 1024;
const MAX_LIST = 500;
const DAY_MS = 86_400_000;

export interface RoutesDeps {
  bitacora: Bitacora;
  ingest(signal: Signal): void;
  openManual(service: string, note: string, by: string): Promise<{ incident: IncidentRecord; created: boolean } | "no_resources" | undefined>;
  sources: Source[];
  clock: Clock;
  hookSecret: string | undefined;
  apiKey: string | undefined;
  repairWorker?: RepairWorker;
}

const digest = (s: string) => createHash("sha256").update(s).digest();

export function bearerMatches(header: string | undefined, secret: string): boolean {
  const token = /^Bearer\s+(\S+)$/i.exec(header ?? "")?.[1];
  return token !== undefined && timingSafeEqual(digest(token), digest(secret));
}

/** No secret configured means closed, never open. */
function guard(secret: string | undefined) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!secret) return reply.code(503).send({ error: { code: "not_configured", message: "Secret not configured" } });
    if (!bearerMatches(req.headers.authorization, secret)) {
      return reply.code(401).send({ error: { code: "unauthorized", message: "Missing or bad credentials" } });
    }
  };
}

function summary(r: IncidentRecord) {
  return {
    id: r.id,
    service: r.service,
    tier: r.tier,
    state: r.state,
    started_at: r.startedAt,
    closed_at: r.closedAt,
    outcome: r.state === "open" ? null : (r.outcome ?? (r.state === "closed" ? "recovered" : null)),
    resolution: r.resolution,
    cause: r.cause,
    affected: r.affected,
    occurrences: r.occurrences,
    recurrences: r.recurrences,
    told: r.told,
  };
}

function statusSentence(open: IncidentRecord[], broken: string[]): string {
  const t = m().status;
  const sources = broken.length > 0 ? t.brokenSources(broken.join(", ")) : "";
  if (open.length === 0) return `${t.allClear}${sources}`;
  const list = open.map((i) => `${i.service} (${i.tier}): ${i.cause}`).join(" ");
  return `${t.open(open.length)}. ${list}${sources}`;
}

export function registerWatchRoutes(app: FastifyInstance, deps: RoutesDeps): void {
  const { bitacora, clock } = deps;
  const hookAuth = guard(deps.hookSecret);
  const apiAuth = guard(deps.apiKey);

  app.post("/v1/hooks/kuma", { preHandler: hookAuth, bodyLimit: HOOK_BODY_LIMIT }, async (req) => {
    const signal = parseKuma(req.body, clock.now());
    if (signal) deps.ingest(signal);
    return { ok: true, accepted: signal ? 1 : 0 };
  });

  app.post("/v1/hooks/generic", { preHandler: hookAuth, bodyLimit: HOOK_BODY_LIMIT }, async (req) => {
    const signals = parseGeneric(req.body, clock.now());
    signals.forEach(deps.ingest);
    return { ok: true, accepted: signals.length };
  });

  app.get<{ Querystring: { state?: string; limit?: number } }>(
    "/v1/incidents",
    {
      preHandler: apiAuth,
      schema: {
        querystring: {
          type: "object",
          properties: {
            state: { type: "string", enum: ["open", "closed", "merged"] },
            limit: { type: "integer", minimum: 1, maximum: MAX_LIST, default: 100 },
          },
        },
      },
    },
    async (req) => ({ incidents: bitacora.list(req.query.limit ?? 100, req.query.state).map(summary) }),
  );

  app.get<{ Params: { id: string } }>("/v1/incidents/:id", { preHandler: apiAuth }, async (req, reply) => {
    const incident = bitacora.get(req.params.id);
    if (!incident) return reply.code(404).send({ error: { code: "not_found", message: "Incident not found" } });
    return {
      ...summary(incident),
      evidence: incident.evidence,
      resolution: incident.resolution,
      merged_into: incident.mergedInto,
      events: bitacora.events(incident.id),
      repairs: bitacora.repairs(incident.id),
      export_path: bitacora.exportPath(incident),
    };
  });

  // Opens, it doesn't repair: that stays one route, so nothing here can get around what guards it.
  app.post<{ Body: { service: string; note?: string; requested_by?: string } }>(
    "/v1/incidents",
    {
      preHandler: apiAuth,
      bodyLimit: HOOK_BODY_LIMIT,
      schema: {
        body: {
          type: "object",
          required: ["service"],
          additionalProperties: false,
          properties: {
            service: { type: "string", minLength: 1, maxLength: 128 },
            note: { type: "string", maxLength: 2000 },
            requested_by: { type: "string", minLength: 1, maxLength: 64 },
          },
        },
      },
    },
    async (req, reply) => {
      const { service, note, requested_by: by } = req.body;
      const opened = await deps.openManual(service, scrub(note ?? ""), by ?? ACTOR.user);
      if (!opened) return reply.code(404).send({ error: { code: "unknown_service", message: "The Brain does not know this service" } });
      if (opened === "no_resources") return reply.code(422).send({ error: { code: opened, message: "The Brain lists nothing to check for this service" } });
      return reply.code(opened.created ? 201 : 200).send(summary(opened.incident));
    },
  );

  app.post<{ Params: { id: string }; Body: { requested_by?: string; note?: string } | undefined }>(
    "/v1/incidents/:id/repair",
    {
      preHandler: apiAuth,
      bodyLimit: HOOK_BODY_LIMIT,
      schema: {
        body: {
          type: ["object", "null"],
          additionalProperties: false,
          properties: {
            requested_by: { type: "string", minLength: 1, maxLength: 64 },
            note: { type: "string", maxLength: 2000 },
          },
        },
      },
    },
    async (req, reply) => {
      const incident = bitacora.get(req.params.id);
      if (!incident) return reply.code(404).send({ error: { code: "not_found", message: "Incident not found" } });
      if (incident.state !== "open") {
        return reply.code(409).send({ error: { code: "not_open", message: "Incident is not open" } });
      }
      const by = req.body?.requested_by ?? ACTOR.user;
      const { request, created } = bitacora.requestRepair(incident.id, by, scrub(req.body?.note ?? ""), clock.now());
      if (created && deps.repairWorker) {
        deps.repairWorker.start(request, incident).catch((err: unknown) => {
          req.log.error({ err, repair: request.id }, "repair worker failed");
          bitacora.setRepairStatus(request.id, "failed");
        });
      }
      return reply.code(created ? 202 : 200).send({ repair: request });
    },
  );

  app.get("/v1/status", { preHandler: apiAuth }, async () => {
    const now = clock.now();
    const open = bitacora.open();
    const sources = deps.sources.map((s) => s.health());
    const broken = sources.filter((s) => !s.ok).map((s) => s.name);
    return {
      generated_at: now,
      status: open.length > 0 ? "incident" : broken.length > 0 ? "degraded" : "ok",
      summary: statusSentence(open, broken),
      open: open.map(summary),
      recently_closed: bitacora.list(20, "closed").slice(0, 5).map(summary),
      flaps_24h: bitacora.notes(now - DAY_MS, "flap").length,
      sources,
    };
  });
}
