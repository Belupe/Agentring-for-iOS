import { m } from "../i18n/index.js";
import type { FastifyError, FastifyInstance } from "fastify";
import { authenticate, type CalendarAuthConfig } from "./auth.js";
import { ApiError } from "./errors.js";
import type { BlockInput, Calendar, OccurrencePatch, QuickInput } from "./service.js";
import type { CalendarSettings, Occurrence } from "./types.js";

const rule = { type: "string", enum: ["do_not_disturb", "important_only", "normal"] };
const calendarKind = { type: "string", enum: ["fixed", "variable"] };
const wall = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$" };
const title = { type: "string", minLength: 1, maxLength: 120 };
const recurrence = {
  type: ["object", "null"],
  additionalProperties: false,
  required: ["interval", "weekdays"],
  properties: {
    interval: { type: "integer", minimum: 1, maximum: 52 },
    weekdays: { type: "array", minItems: 1, items: { type: "integer", minimum: 1, maximum: 7 } },
    until: { type: "string" },
  },
};
const blockProps = { calendar: calendarKind, title, start: wall, end: wall, rule, recurrence, timezone: { type: "string" } };

const serialize = (o: Occurrence) => ({
  ...o,
  startAt: new Date(o.startAt).toISOString(),
  endAt: new Date(o.endAt).toISOString(),
});

export async function calendarRoutes(app: FastifyInstance, opts: { calendar: Calendar; auth: CalendarAuthConfig }) {
  const { calendar, auth } = opts;

  app.addHook("onRequest", (req) => authenticate(req, auth));

  app.setErrorHandler((err: FastifyError | ApiError, req, reply) => {
    if (err instanceof ApiError) {
      return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
    }
    if (err.statusCode !== undefined && err.statusCode < 500) {
      return reply.code(err.statusCode).send({ error: { code: "invalid_request", message: err.message } });
    }
    req.log.error(err);
    return reply.code(500).send({ error: { code: "internal", message: m().calendar.errors.internal } });
  });

  app.get("/v1/availability/now", async () => calendar.availability.now(calendar.now()));

  app.get("/v1/calendar/blocks", async () => ({ blocks: calendar.listBlocks() }));

  app.post<{ Body: BlockInput }>(
    "/v1/calendar/blocks",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["calendar", "title", "start", "end", "rule"],
          properties: blockProps,
        },
      },
    },
    async (req, reply) => reply.code(201).send(calendar.createBlock(req.body)),
  );

  app.get<{ Params: { id: string } }>("/v1/calendar/blocks/:id", async (req) => calendar.getBlock(req.params.id));

  app.patch<{ Params: { id: string }; Body: Partial<BlockInput> }>(
    "/v1/calendar/blocks/:id",
    { schema: { body: { type: "object", additionalProperties: false, properties: blockProps } } },
    async (req) => calendar.updateBlock(req.params.id, req.body),
  );

  app.delete<{ Params: { id: string } }>("/v1/calendar/blocks/:id", async (req, reply) => {
    calendar.deleteBlock(req.params.id);
    return reply.code(204).send();
  });

  app.put<{ Params: { id: string; date: string }; Body: OccurrencePatch }>(
    "/v1/calendar/blocks/:id/occurrences/:date",
    {
      schema: {
        body: { type: "object", additionalProperties: false, properties: { start: wall, end: wall, title, rule } },
      },
    },
    async (req) => calendar.overrideOccurrence(req.params.id, req.params.date, req.body),
  );

  app.delete<{ Params: { id: string; date: string } }>("/v1/calendar/blocks/:id/occurrences/:date", async (req) =>
    calendar.skipOccurrence(req.params.id, req.params.date),
  );

  app.delete<{ Params: { id: string; date: string } }>(
    "/v1/calendar/blocks/:id/occurrences/:date/exception",
    async (req) => calendar.restoreOccurrence(req.params.id, req.params.date),
  );

  app.get<{ Querystring: { from: string; to: string } }>(
    "/v1/calendar/occurrences",
    {
      schema: {
        querystring: {
          type: "object",
          required: ["from", "to"],
          properties: { from: { type: "string" }, to: { type: "string" } },
        },
      },
    },
    async (req) => ({ occurrences: calendar.occurrences(req.query.from, req.query.to).map(serialize) }),
  );

  app.get("/v1/calendar/settings", async () => calendar.getSettings());

  app.put<{ Body: Partial<CalendarSettings> }>(
    "/v1/calendar/settings",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            defaultRule: rule,
            repairBudgetUsd: { type: "number", minimum: 0 },
            monthlyBudgetUsd: { type: "number", minimum: 0 },
            p2CallThreshold: { type: "number", minimum: 0, maximum: 1 },
          },
        },
      },
    },
    async (req) => calendar.updateSettings(req.body),
  );

  app.get("/v1/calendar/quick-status", async () => ({ block: calendar.quickStatus() ?? null }));

  app.post<{ Body: QuickInput }>(
    "/v1/calendar/quick-status",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            minutes: { type: "integer", minimum: 1, maximum: 20160 },
            until: { type: "string" },
            preset: { type: "string", enum: ["tomorrow"] },
            title,
            rule,
            source: { type: "string", enum: ["quick", "voice"] },
          },
        },
      },
    },
    async (req, reply) => reply.code(201).send(calendar.setQuickStatus(req.body)),
  );

  app.delete("/v1/calendar/quick-status", async (_req, reply) => {
    calendar.endQuickStatus();
    return reply.code(204).send();
  });

  app.get("/v1/calendar/suggestions", async () => ({ suggestions: calendar.suggestions() }));

  app.post<{ Params: { id: string }; Body: { title?: string; rule?: CalendarSettings["defaultRule"] } | null }>(
    "/v1/calendar/suggestions/:id/accept",
    async (req, reply) => reply.code(201).send(calendar.acceptSuggestion(req.params.id, req.body ?? {})),
  );

  app.post<{ Params: { id: string } }>("/v1/calendar/suggestions/:id/dismiss", async (req, reply) => {
    calendar.dismissSuggestion(req.params.id);
    return reply.code(204).send();
  });

  app.get<{ Querystring: { limit?: string } }>("/v1/calendar/decisions", async (req) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 200);
    return {
      decisions: calendar.store.listDecisions(limit).map((d) => ({ ...d, at: new Date(d.at).toISOString() })),
    };
  });
}
