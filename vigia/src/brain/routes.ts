import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { GraphBrain } from "./brain.js";
import { applyEdit, parseNodeType, parseRelationType, type NodeEdit } from "./edit.js";
import { SecretRejected } from "./secrets.js";

export interface BrainRouteOptions {
  /** Read and write bearer token. Without it every route answers 503. */
  token: string | undefined;
  brain: () => Promise<GraphBrain>;
}

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

class BadRequest extends Error {}

function required(source: unknown, field: string): string {
  const value = text((source as Record<string, unknown> | undefined)?.[field]);
  if (!value) throw new BadRequest(`Missing ${field}`);
  return value;
}

function parseEdit(body: Record<string, unknown>): NodeEdit {
  const { notes } = body;
  if (notes !== undefined && !(Array.isArray(notes) && notes.every((note) => typeof note === "string"))) {
    throw new BadRequest("notes must be an array of strings");
  }
  const edit: NodeEdit = {};
  if (notes) edit.notes = notes as string[];
  for (const key of ["tier", "kind", "owner_project", "check", "restart", "repo_path", "status"] as const) {
    const value = text(body[key]);
    if (value) edit[key] = value;
  }
  return edit;
}

export async function brainRoutes(app: FastifyInstance, options: BrainRouteOptions): Promise<void> {
  const { token, brain } = options;

  // The graph maps the whole infrastructure, so reads need the token too.
  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!token) return reply.code(503).send({ error: "VIGIA_BRAIN_TOKEN is not set" });
    const header = request.headers.authorization ?? "";
    if (!header.startsWith("Bearer ") || !sameToken(header.slice(7), token)) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    if (error instanceof SecretRejected) return reply.code(422).send({ error: error.message });
    if (error instanceof BadRequest || /^(Invalid|Unknown node)/.test(error.message)) {
      return reply.code(/^Unknown/.test(error.message) ? 404 : 400).send({ error: error.message });
    }
    if (error.statusCode !== undefined && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ error: error.message });
    }
    app.log.error(error);
    return reply.code(500).send({ error: "Internal error" });
  });

  app.get("/search", async (request) => {
    const q = required(request.query, "q");
    const graph = await brain();
    return { services: await graph.search(q), nodes: await graph.searchNodes(q) };
  });

  app.get("/service/:name", async (request, reply) => {
    const name = required(request.params, "name");
    const graph = await brain();
    const node = await graph.describe(name);
    if (!node) return reply.code(404).send({ error: `Unknown node: ${name}` });
    return { service: (await graph.ownerOf(name)) ?? null, node };
  });

  app.get("/impact/:name", async (request, reply) => {
    const name = required(request.params, "name");
    const graph = await brain();
    const owner = await graph.ownerOf(name);
    if (!owner) return reply.code(404).send({ error: `Unknown node: ${name}` });
    return { service: owner.name, affected: await graph.impactOf(name) };
  });

  app.get("/path", async (request, reply) => {
    const from = required(request.query, "from");
    const to = required(request.query, "to");
    const steps = await (await brain()).path(from, to);
    if (!steps) return reply.code(404).send({ error: "No path between those nodes" });
    return { steps };
  });

  app.post("/nodes", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const name = required(body, "name");
    const type = parseNodeType(body.type);
    const edit = parseEdit(body);
    const graph = await brain();
    await graph.upsertNode(name, type);
    await applyEdit(graph, name, edit);
    return reply.code(201).send(await graph.describe(name));
  });

  app.delete("/nodes/:name", async (request, reply) => {
    const name = required(request.params, "name");
    const removed = await (await brain()).remove(name);
    return removed ? { removed: name } : reply.code(404).send({ error: `Unknown node: ${name}` });
  });

  app.post("/relations", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const evidence = text(body.evidence);
    await (await brain()).link({
      from: required(body, "from"),
      to: required(body, "to"),
      type: parseRelationType(body.type),
      inferred: body.inferred === true,
      ...(evidence ? { evidence } : {}),
      source: "manual",
    });
    return reply.code(201).send({ ok: true });
  });

  app.delete("/relations", async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const removed = await (await brain()).unlink(required(query, "from"), required(query, "to"), parseRelationType(query.type));
    return removed ? { ok: true } : reply.code(404).send({ error: "No such relation" });
  });

  app.post("/remember", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    await (await brain()).remember(required(body, "name"), required(body, "fact"));
    return reply.code(201).send({ ok: true });
  });
}
