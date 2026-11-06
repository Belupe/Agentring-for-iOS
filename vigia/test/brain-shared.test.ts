import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { registerBrain } from "../src/brain/index.js";
import { mcpTokenFrom } from "../src/brain/open-store.js";
import { writeSnapshot } from "../src/brain/snapshot.js";

describe("registerBrain", () => {
  let dir: string;
  let snapshotDir: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "cerebro-"));
    snapshotDir = join(dir, "snapshot");
    env = { CEREBRO_SNAPSHOT_DIR: snapshotDir, VIGIA_BRAIN_TOKEN: "tok" };
    await writeSnapshot(snapshotDir, {
      entities: [{ name: "web", type: "service", observations: [{ text: "tier: P1", at: "2026-10-31", source: "manual" }] }],
      relations: [],
    });
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("seeds an empty database once, whoever asks first and however many at a time", async () => {
    const app = Fastify();
    const brain = registerBrain(app, { dataDir: join(dir, "data") } as Config, env);
    const [direct, routed] = await Promise.all([
      brain.service("web"),
      app.inject({ url: "/v1/brain/service/web", headers: { authorization: "Bearer tok" } }),
      brain.ownerOf("web"),
    ]);
    expect(direct?.tier).toBe("P1");
    expect(routed.json().node.facts.tier).toBe("P1");
    await brain.remember("web", "incident inc-1: down");
    const after = await app.inject({ url: "/v1/brain/search?q=down", headers: { authorization: "Bearer tok" } });
    expect(after.json().services[0].name).toBe("web");
    await app.close();
  });

  it("retries after a failed open instead of keeping the failure", async () => {
    const blocked = join(dir, "blocked");
    writeFileSync(blocked, "not a directory");
    const app = Fastify();
    const brain = registerBrain(app, { dataDir: blocked } as Config, env);
    await expect(brain.service("web")).rejects.toThrow();
    rmSync(blocked);
    expect((await brain.service("web"))?.name).toBe("web");
    await app.close();
  });

  it("stays open for modules that stop during close", async () => {
    const app = Fastify();
    const brain = registerBrain(app, { dataDir: join(dir, "data") } as Config, env);
    await brain.service("web");
    let lastWrite: Promise<void> | undefined;
    app.addHook("onClose", async () => {
      lastWrite = brain.remember("web", "incident inc-2: cerrada al parar");
      await lastWrite;
    });
    await app.close();
    await expect(lastWrite).resolves.toBeUndefined();
  });

  it("closes without having opened", async () => {
    const app = Fastify();
    registerBrain(app, { dataDir: join(dir, "data") } as Config, env);
    await expect(app.close()).resolves.toBeUndefined();
  });
});

describe("mcpTokenFrom", () => {
  it("prefers the inline token, then the file, and fails on an unreadable file", () => {
    const dir = mkdtempSync(join(tmpdir(), "vigia-token-"));
    const file = join(dir, "auth-token");
    writeFileSync(file, "desde-archivo\n");
    expect(mcpTokenFrom({ CEREBRO_MCP_TOKEN: "en-linea", CEREBRO_MCP_TOKEN_FILE: file })).toBe("en-linea");
    expect(mcpTokenFrom({ CEREBRO_MCP_TOKEN_FILE: file })).toBe("desde-archivo");
    expect(mcpTokenFrom({})).toBeUndefined();
    expect(() => mcpTokenFrom({ CEREBRO_MCP_TOKEN_FILE: join(dir, "falta") })).toThrow();
    rmSync(dir, { recursive: true, force: true });
  });
});
