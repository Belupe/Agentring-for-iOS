import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { Config } from "../config.js";
import type { Brain } from "../contracts.js";
import { GraphBrain } from "./brain.js";
import { mcpTokenFrom, openStore } from "./open-store.js";
import { brainRoutes } from "./routes.js";
import { importSnapshot, readSnapshot } from "./snapshot.js";

/** CEREBRO_ENABLED=false: nothing is known, so triage sees every failure on its own and repairs find no service to act on. */
export const NO_BRAIN: Brain = {
  service: async () => undefined,
  ownerOf: async () => undefined,
  impactOf: async () => [],
  search: async () => [],
  remember: async () => undefined,
};

/** Opens the live graph, seeding an empty one from the reviewed snapshot when one is configured. */
export async function openBrain(dataDir: string, env: NodeJS.ProcessEnv = process.env): Promise<GraphBrain> {
  mkdirSync(dataDir, { recursive: true });
  const store = openStore({
    db: join(dataDir, "cerebro.db"),
    mcpUrl: env.CEREBRO_MCP_URL,
    mcpToken: mcpTokenFrom(env),
  });
  const brain = new GraphBrain(store);
  const snapshotDir = env.CEREBRO_SNAPSHOT_DIR;
  if (snapshotDir && (await store.listEntities()).length === 0) {
    await importSnapshot(brain, await readSnapshot(snapshotDir));
  }
  return brain;
}

/**
 * Mounts the routes and returns the app's one Brain, to share with other modules.
 * It opens on first use and retries after a failure, so a broken graph never blocks boot;
 * one instance also means an empty database is seeded only once.
 * Register it before its users: onClose hooks run in reverse, so they stop before the store closes.
 */
export function registerBrain(app: FastifyInstance, cfg: Config, env: NodeJS.ProcessEnv = process.env): Brain {
  if (cfg.cerebroEnabled === false) return NO_BRAIN;
  let opened: Promise<GraphBrain> | undefined;
  const graph = () =>
    (opened ??= openBrain(cfg.dataDir, env).catch((error: unknown) => {
      opened = undefined;
      throw error;
    }));
  app.addHook("onClose", async () => {
    await (await opened?.catch(() => undefined))?.store.close();
  });
  void app.register(brainRoutes, { prefix: "/v1/brain", token: env.VIGIA_BRAIN_TOKEN, brain: graph });
  return {
    service: async (name) => (await graph()).service(name),
    ownerOf: async (resource) => (await graph()).ownerOf(resource),
    impactOf: async (name) => (await graph()).impactOf(name),
    search: async (text) => (await graph()).search(text),
    remember: async (name, fact) => (await graph()).remember(name, fact),
  };
}
