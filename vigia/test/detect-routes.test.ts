import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { registerWatchRoutes } from "../src/detect/routes.js";
import type { Source } from "../src/detect/types.js";
import { OPTIONS, WAIT, down, harness } from "./detect-fakes.js";

const SECRET = "hook-secret-value";
const KEY = "api-key-value";
const auth = (s: string) => ({ authorization: `Bearer ${s}` });

let h: ReturnType<typeof harness>;
afterEach(() => h?.cleanup());

function server(extra: Partial<Parameters<typeof registerWatchRoutes>[1]> = {}) {
  h = harness();
  const app = Fastify();
  const source: Source = { start: () => undefined, stop: () => undefined, health: () => ({ name: "docker", ok: true, detail: "" }) };
  registerWatchRoutes(app, {
    bitacora: h.bitacora,
    ingest: (s) => h.watcher.ingest(s),
    openManual: (service, note, by) => h.watcher.openManual(service, note, by),
    sources: [source],
    clock: h.clock,
    hookSecret: SECRET,
    apiKey: KEY,
    ...extra,
  });
  return app;
}

const kumaDown = { heartbeat: { status: 0, msg: "timeout" }, monitor: { name: "Web", url: "https://x.test", type: "http" }, msg: "m" };

async function withIncident(app: ReturnType<typeof server>) {
  h.probes.set("api", "down");
  h.watcher.ingest(down("api"));
  await h.step(WAIT);
  return (await app.inject({ url: "/v1/incidents", headers: auth(KEY) })).json().incidents[0];
}

const open = (app: ReturnType<typeof server>, payload: object) => app.inject({ method: "POST", url: "/v1/incidents", payload, headers: auth(KEY) });

describe("manual incidents", () => {
  it("demands the API key and a service the Brain knows", async () => {
    const app = server();
    expect((await app.inject({ method: "POST", url: "/v1/incidents", payload: { service: "api" } })).statusCode).toBe(401);
    const res = await open(app, { service: "nada" });
    expect(res.statusCode).toBe(404);
    expect(h.bitacora.open()).toEqual([]);
    await app.close();
  });

  it("opens one with the Brain's tier, alerts nobody and starts no repair", async () => {
    const started: string[] = [];
    const app = server({ repairWorker: { start: async (r) => void started.push(r.id) } });
    h.brain.add("grafana", "P2", ["grafana", "grafana.service", "https://g.test"]).add("panel", "P3", ["panel"], ["grafana"]);
    const res = await open(app, { service: "grafana", note: "restart it, token=abc123", requested_by: "dev_1" });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ service: "grafana", tier: "P2", state: "open", affected: ["panel"] });
    expect(res.json().cause).not.toContain("abc123");
    const record = h.bitacora.get(res.json().id)!;
    expect(record.resources.map((r) => r.kind)).toEqual(["container", "unit", "url"]);
    expect(h.bitacora.events(record.id)[0]?.by).toBe("dev_1");
    await h.dispatcher.idle();
    expect(h.notifier.calls).toEqual([]);
    expect(h.notifier.messages).toEqual([]);
    expect(started).toEqual([]);
    await app.close();
  });

  it("reuses the open incident that covers the service", async () => {
    const app = server();
    h.brain.add("db", "P1", ["db"]).add("api", "P2", ["api"], ["db"]);
    const first = await open(app, { service: "db" });
    const second = await open(app, { service: "api" });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect(second.json().id).toBe(first.json().id);
    expect(h.bitacora.open()).toHaveLength(1);
    await app.close();
  });

  it("refuses a service with nothing to check", async () => {
    const app = server();
    h.brain.add("vacio", "P3", []);
    expect((await open(app, { service: "vacio" })).statusCode).toBe(422);
    expect(h.bitacora.open()).toEqual([]);
    await app.close();
  });

  it("stays open while its repair is alive, and closes after", async () => {
    const app = server({ repairWorker: { start: async () => undefined } });
    h.brain.add("grafana", "P2", ["grafana"]);
    h.probes.set("grafana", "up");
    const { id } = (await open(app, { service: "grafana", note: "restart it" })).json();
    await app.inject({ method: "POST", url: `/v1/incidents/${id}/repair`, payload: { note: "restart it" }, headers: auth(KEY) });
    await h.run(OPTIONS.recoveryStableMs * 3);
    expect(h.bitacora.get(id)?.state).toBe("open");
    h.bitacora.setRepairStatus(h.bitacora.repairs(id)[0]!.id, "done");
    await h.run(OPTIONS.recoveryStableMs);
    expect(h.bitacora.get(id)).toMatchObject({ state: "closed", resolution: expect.stringContaining("Repaired by Claude") });
    expect(h.brain.remembered).toHaveLength(1);
    await app.close();
  });

  it("does not credit a repair that failed", async () => {
    const app = server({ repairWorker: { start: async () => undefined } });
    h.brain.add("grafana", "P2", ["grafana"]);
    h.probes.set("grafana", "up");
    const { id } = (await open(app, { service: "grafana", note: "restart it" })).json();
    await app.inject({ method: "POST", url: `/v1/incidents/${id}/repair`, payload: { note: "restart it" }, headers: auth(KEY) });
    h.bitacora.setRepairStatus(h.bitacora.repairs(id)[0]!.id, "failed");
    await h.run(OPTIONS.recoveryStableMs * 2);
    expect(h.bitacora.get(id)).toMatchObject({ state: "closed", resolution: expect.stringContaining("Manual request") });
    await app.close();
  });

  it("closes by itself when no repair ever came", async () => {
    const app = server();
    h.brain.add("grafana", "P2", ["grafana"]);
    h.probes.set("grafana", "up");
    const { id } = (await open(app, { service: "grafana" })).json();
    await h.run(OPTIONS.recoveryStableMs * 3);
    expect(h.bitacora.get(id)?.state).toBe("closed");
    await app.close();
  });
});

describe("webhooks", () => {
  it("demands the shared secret", async () => {
    const app = server();
    expect((await app.inject({ method: "POST", url: "/v1/hooks/kuma", payload: kumaDown })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/v1/hooks/kuma", payload: kumaDown, headers: auth("nope") })).statusCode).toBe(401);
    await app.close();
  });

  it("stays closed when no secret is configured", async () => {
    const app = server({ hookSecret: undefined });
    expect((await app.inject({ method: "POST", url: "/v1/hooks/kuma", payload: kumaDown, headers: auth("") })).statusCode).toBe(503);
    await app.close();
  });

  it("feeds Kuma failures into triage", async () => {
    const app = server();
    h.probes.set("Web", "down");
    const res = await app.inject({ method: "POST", url: "/v1/hooks/kuma", payload: kumaDown, headers: auth(SECRET) });
    expect(res.json()).toEqual({ ok: true, accepted: 1 });
    await h.step(WAIT);
    expect(h.bitacora.open()).toHaveLength(1);
    await app.close();
  });

  it("accepts Kuma's test button", async () => {
    const app = server();
    const res = await app.inject({ method: "POST", url: "/v1/hooks/kuma", payload: { heartbeat: null, monitor: null, msg: "Testing" }, headers: auth(SECRET) });
    expect(res.json()).toEqual({ ok: true, accepted: 0 });
    await app.close();
  });

  it("takes generic alerts", async () => {
    const app = server();
    const res = await app.inject({ method: "POST", url: "/v1/hooks/generic", payload: { resource: "disco", status: "firing" }, headers: auth(SECRET) });
    expect(res.json().accepted).toBe(1);
    await app.close();
  });
});

describe("incident API", () => {
  it("demands the API key", async () => {
    const app = server();
    for (const url of ["/v1/incidents", "/v1/incidents/x", "/v1/status"]) {
      expect((await app.inject({ url })).statusCode).toBe(401);
    }
    expect((await app.inject({ method: "POST", url: "/v1/incidents/x/repair" })).statusCode).toBe(401);
    await app.close();
  });

  it("lists, filters and shows incidents", async () => {
    const app = server();
    const listed = await withIncident(app);
    expect(listed).toMatchObject({ service: "api", state: "open", tier: "P2" });
    expect((await app.inject({ url: "/v1/incidents?state=closed", headers: auth(KEY) })).json().incidents).toEqual([]);
    const detail = (await app.inject({ url: `/v1/incidents/${listed.id}`, headers: auth(KEY) })).json();
    expect(detail.evidence.length).toBeGreaterThan(0);
    expect(detail.events.map((e: { action: string }) => e.action)).toContain("incident_opened");
    expect((await app.inject({ url: "/v1/incidents/none", headers: auth(KEY) })).statusCode).toBe(404);
    await app.close();
  });

  it("persists a repair request once, and calls the worker", async () => {
    const started: string[] = [];
    const app = server({ repairWorker: { start: async (r) => void started.push(r.id) } });
    const { id } = await withIncident(app);
    const post = () =>
      app.inject({ method: "POST", url: `/v1/incidents/${id}/repair`, payload: { requested_by: "admin", note: "repair it yourself" }, headers: auth(KEY) });
    const first = await post();
    expect(first.statusCode).toBe(202);
    expect(first.json().repair).toMatchObject({ incidentId: id, requestedBy: "admin", status: "pending" });
    const second = await post();
    expect(second.statusCode).toBe(200);
    expect(second.json().repair.id).toBe(first.json().repair.id);
    expect(started).toHaveLength(1);
    expect(h.bitacora.repairs(id)).toHaveLength(1);
    const detail = (await app.inject({ url: `/v1/incidents/${id}`, headers: auth(KEY) })).json();
    expect(detail.events.find((e: { by: string }) => e.by === "admin").action).toBe("repair_requested");
    await app.close();
  });

  it("works with no body and no worker", async () => {
    const app = server();
    const { id } = await withIncident(app);
    const res = await app.inject({ method: "POST", url: `/v1/incidents/${id}/repair`, headers: auth(KEY) });
    expect(res.statusCode).toBe(202);
    expect(res.json().repair.requestedBy).toBe("user");
    await app.close();
  });

  it("refuses repairs on closed incidents", async () => {
    const app = server();
    const { id } = await withIncident(app);
    h.bitacora.patch(id, (i) => (i.state = "closed"));
    expect((await app.inject({ method: "POST", url: `/v1/incidents/${id}/repair`, headers: auth(KEY) })).statusCode).toBe(409);
    await app.close();
  });

  it("gives a status the small AI can read", async () => {
    const app = server();
    const calm = (await app.inject({ url: "/v1/status", headers: auth(KEY) })).json();
    expect(calm).toMatchObject({ status: "ok", open: [], flaps_24h: 0 });
    expect(calm.summary).toContain("All clear");
    await withIncident(app);
    const busy = (await app.inject({ url: "/v1/status", headers: auth(KEY) })).json();
    expect(busy.status).toBe("incident");
    expect(busy.summary).toContain("There is 1 open incident");
    await app.close();
  });

  it("flags a blind source in the status", async () => {
    const blind: Source = { start: () => undefined, stop: () => undefined, health: () => ({ name: "docker", ok: false, detail: "EACCES" }) };
    const app = server({ sources: [blind] });
    const res = (await app.inject({ url: "/v1/status", headers: auth(KEY) })).json();
    expect(res.status).toBe("degraded");
    expect(res.summary).toContain("docker");
    await app.close();
  });
});
