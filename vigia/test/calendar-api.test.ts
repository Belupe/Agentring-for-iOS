import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mountCalendar } from "../src/calendar/index.js";
import type { CalendarAuthConfig } from "../src/calendar/auth.js";

const KEY = "test-key";
const bearer = { authorization: `Bearer ${KEY}` };
const noAuth: CalendarAuthConfig = { allowedUsers: [] };

let dir: string;
let app: FastifyInstance;

async function start(auth: CalendarAuthConfig) {
  app = Fastify();
  mountCalendar(app, { dataDir: dir }, auth);
  await app.ready();
}

const fixedBlock = {
  calendar: "fixed",
  title: "Class",
  start: "2026-11-02T09:00",
  end: "2026-11-02T10:00",
  rule: "do_not_disturb",
  recurrence: { interval: 1, weekdays: [1] },
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vigia-calendar-"));
});

afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("auth", () => {
  it("never opens the API without configured auth", async () => {
    await start(noAuth);
    const res = await app.inject({ url: "/v1/calendar/blocks", headers: { "cf-access-jwt-assertion": "x" } });
    expect(res.statusCode).toBe(503);
    expect((await app.inject({ url: "/v1/availability/now" })).statusCode).toBe(503);
  });

  it("requires the right bearer key", async () => {
    await start({ ...noAuth, apiKey: KEY });
    expect((await app.inject({ url: "/v1/calendar/blocks" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/v1/calendar/blocks", headers: { authorization: "Bearer nope" } })).statusCode).toBe(401);
    expect((await app.inject({ url: "/v1/calendar/blocks", headers: bearer })).statusCode).toBe(200);
  });
});

describe("REST", () => {
  beforeEach(() => start({ ...noAuth, apiKey: KEY }));

  const post = (url: string, payload: unknown) => app.inject({ method: "POST", url, headers: bearer, payload: payload as object });
  const get = (url: string) => app.inject({ url, headers: bearer });

  it("creates, reads, edits and deletes a block", async () => {
    const created = await post("/v1/calendar/blocks", fixedBlock);
    expect(created.statusCode).toBe(201);
    const { id } = created.json();
    expect(created.json().timezone).toBe("Europe/Madrid");

    expect((await get(`/v1/calendar/blocks/${id}`)).json().title).toBe("Class");
    const edited = await app.inject({
      method: "PATCH",
      url: `/v1/calendar/blocks/${id}`,
      headers: bearer,
      payload: { title: "Mates", rule: "normal" },
    });
    expect(edited.json()).toMatchObject({ title: "Mates", rule: "normal", start: fixedBlock.start });

    const deleted = await app.inject({ method: "DELETE", url: `/v1/calendar/blocks/${id}`, headers: bearer });
    expect(deleted.statusCode).toBe(204);
    expect((await get(`/v1/calendar/blocks/${id}`)).statusCode).toBe(404);
  });

  it("answers bad input with a 400 and a stable shape", async () => {
    const bad = await post("/v1/calendar/blocks", { ...fixedBlock, start: "ayer" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe("invalid_request");
    const reversed = await post("/v1/calendar/blocks", { ...fixedBlock, end: "2026-11-02T08:00" });
    expect(reversed.statusCode).toBe(400);
    expect(reversed.json().error.message).toContain("must end after it starts");
    const zone = await post("/v1/calendar/blocks", { ...fixedBlock, timezone: "UTC" });
    expect(zone.statusCode).toBe(400);
  });

  it("lists occurrences in a range, with one edited and one skipped", async () => {
    const { id } = (await post("/v1/calendar/blocks", fixedBlock)).json();
    await app.inject({
      method: "PUT",
      url: `/v1/calendar/blocks/${id}/occurrences/2026-11-09`,
      headers: bearer,
      payload: { start: "2026-11-09T12:00", end: "2026-11-09T13:00" },
    });
    await app.inject({ method: "DELETE", url: `/v1/calendar/blocks/${id}/occurrences/2026-11-16`, headers: bearer });
    const { occurrences } = (await get("/v1/calendar/occurrences?from=2026-11-02&to=2026-11-22")).json();
    expect(occurrences.map((o: { start: string }) => o.start)).toEqual(["2026-11-02T09:00", "2026-11-09T12:00"]);
    expect(occurrences[0].startAt).toBe("2026-11-02T08:00:00.000Z");
    expect((await get("/v1/calendar/occurrences?from=2026-01-01&to=2026-12-31")).statusCode).toBe(400);
  });

  it("reads and writes settings with the plan's defaults", async () => {
    expect((await get("/v1/calendar/settings")).json()).toEqual({
      defaultRule: "normal",
      repairBudgetUsd: 2,
      monthlyBudgetUsd: 15,
      p2CallThreshold: 0.4,
    });
    const saved = await app.inject({
      method: "PUT",
      url: "/v1/calendar/settings",
      headers: bearer,
      payload: { defaultRule: "important_only", monthlyBudgetUsd: 20 },
    });
    expect(saved.json()).toMatchObject({ defaultRule: "important_only", monthlyBudgetUsd: 20, repairBudgetUsd: 2 });
    const bad = await app.inject({ method: "PUT", url: "/v1/calendar/settings", headers: bearer, payload: { p2CallThreshold: 3 } });
    expect(bad.statusCode).toBe(400);
  });

  it("sets and clears the quick status, and availability follows", async () => {
    expect((await post("/v1/calendar/quick-status", { minutes: 30 })).statusCode).toBe(201);
    const now = (await get("/v1/availability/now")).json();
    expect(now.rule).toBe("do_not_disturb");
    expect(now.block.title).toBe("Busy, I'll call back");
    expect(now.label).toContain("do not disturb until");
    expect((await get("/v1/calendar/quick-status")).json().block.source).toBe("quick");
    await app.inject({ method: "DELETE", url: "/v1/calendar/quick-status", headers: bearer });
    expect((await get("/v1/calendar/quick-status")).json().block).toBeNull();
    expect((await post("/v1/calendar/quick-status", {})).statusCode).toBe(400);
  });

  it("returns logged decisions", async () => {
    const { decisions } = (await get("/v1/calendar/decisions")).json();
    expect(decisions).toEqual([]);
  });

  it("reports an unknown suggestion", async () => {
    expect((await get("/v1/calendar/suggestions")).json()).toEqual({ suggestions: [] });
    expect((await post("/v1/calendar/suggestions/4-30-33/accept", {})).statusCode).toBe(404);
    expect((await post("/v1/calendar/suggestions/4-30-33/dismiss", {})).statusCode).toBe(204);
  });
});

describe("web", () => {
  beforeEach(() => start({ ...noAuth, apiKey: KEY }));

  it("rejects paths outside the web folder", async () => {
    expect((await app.inject({ url: "/calendario/..%2Fpackage.json" })).statusCode).toBe(404);
    expect((await app.inject({ url: "/calendario/nope.txt" })).statusCode).toBe(404);
  });
});
