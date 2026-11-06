import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GraphBrain } from "../src/brain/brain.js";
import { brainRoutes } from "../src/brain/routes.js";
import { SqliteGraphStore } from "../src/brain/sqlite-store.js";

const headers = { authorization: "Bearer tok" };

describe("/v1/brain", () => {
  let app: FastifyInstance;
  let store: SqliteGraphStore;

  async function post(url: string, payload: object) {
    return app.inject({ method: "POST", url, headers, payload });
  }

  beforeEach(async () => {
    store = new SqliteGraphStore(":memory:");
    const brain = new GraphBrain(store);
    app = Fastify();
    await app.register(brainRoutes, { prefix: "/v1/brain", token: "tok", brain: async () => brain });
    await post("/v1/brain/nodes", { name: "postgresql@18-main", type: "service", tier: "P1", check: "systemctl is-active x" });
    await post("/v1/brain/nodes", { name: "web", type: "service", notes: ["public web"] });
    await post("/v1/brain/relations", { from: "web", to: "postgresql@18-main", type: "depends_on" });
  });

  afterEach(async () => {
    await app.close();
    await store.close();
  });

  it("needs the token even to read", async () => {
    expect((await app.inject({ url: "/v1/brain/search?q=web" })).statusCode).toBe(401);
    const wrong = await app.inject({ url: "/v1/brain/search?q=web", headers: { authorization: "Bearer nope" } });
    expect(wrong.statusCode).toBe(401);
  });

  it("is closed when no token is configured", async () => {
    const closed = Fastify();
    await closed.register(brainRoutes, { prefix: "/v1/brain", token: undefined, brain: async () => new GraphBrain(store) });
    expect((await closed.inject({ url: "/v1/brain/search?q=web", headers })).statusCode).toBe(503);
    await closed.close();
  });

  it("reads a service, its impact and a path", async () => {
    const service = await app.inject({ url: `/v1/brain/service/${encodeURIComponent("postgresql@18-main")}`, headers });
    expect(service.json().service.tier).toBe("P1");
    expect(service.json().node.facts.check).toBe("systemctl is-active x");

    const impact = await app.inject({ url: `/v1/brain/impact/${encodeURIComponent("postgresql@18-main")}`, headers });
    expect(impact.json().affected.map((info: { name: string }) => info.name)).toEqual(["web"]);

    const path = await app.inject({ url: `/v1/brain/path?from=web&to=${encodeURIComponent("postgresql@18-main")}`, headers });
    expect(path.json().steps).toHaveLength(1);
  });

  it("searches nodes and services", async () => {
    const found = await app.inject({ url: "/v1/brain/search?q=public", headers });
    expect(found.json().services[0].name).toBe("web");
    expect((await app.inject({ url: "/v1/brain/search", headers })).statusCode).toBe(400);
  });

  it("answers 404 for what doesn't exist", async () => {
    expect((await app.inject({ url: "/v1/brain/service/ghost", headers })).statusCode).toBe(404);
    expect((await app.inject({ url: "/v1/brain/impact/ghost", headers })).statusCode).toBe(404);
    expect((await app.inject({ url: "/v1/brain/path?from=web&to=ghost", headers })).statusCode).toBe(404);
    expect((await post("/v1/brain/remember", { name: "ghost", fact: "x" })).statusCode).toBe(404);
  });

  it("rejects bad input and secrets", async () => {
    expect((await post("/v1/brain/nodes", { name: "x", type: "banana" })).statusCode).toBe(400);
    expect((await post("/v1/brain/nodes", { name: "x", type: "service", tier: "P9" })).statusCode).toBe(400);
    expect((await post("/v1/brain/relations", { from: "web", to: "ghost", type: "depends_on" })).statusCode).toBe(404);
    expect((await post("/v1/brain/remember", { name: "web", fact: "token=abcdef123456" })).statusCode).toBe(422);
  });

  it("remembers, then removes relations and nodes", async () => {
    expect((await post("/v1/brain/remember", { name: "web", fact: "incident inc-1: down" })).statusCode).toBe(201);
    const removed = await app.inject({ method: "DELETE", url: `/v1/brain/relations?from=web&to=${encodeURIComponent("postgresql@18-main")}&type=depends_on`, headers });
    expect(removed.statusCode).toBe(200);
    expect((await app.inject({ method: "DELETE", url: "/v1/brain/nodes/web", headers })).statusCode).toBe(200);
    expect((await app.inject({ method: "DELETE", url: "/v1/brain/nodes/web", headers })).statusCode).toBe(404);
  });
});
