import Fastify from "fastify";
import type { Config } from "./config.js";
import { mountCalendar } from "./calendar/index.js";
import { mountWatch } from "./detect/index.js";
import { registerBrain } from "./brain/index.js";
import { prepareRepair } from "./repair/index.js";

export function buildApp(cfg: Config) {
  const app = Fastify({ logger: true });
  app.get("/healthz", async () => ({ ok: true }));
  const brain = registerBrain(app, cfg);
  app.decorate("calendar", mountCalendar(app, cfg));
  const repair = prepareRepair(app, cfg, { brain, availability: app.calendar.availability, settings: app.calendar });
  repair.attach(mountWatch(app, cfg.watch, repair.deps({ dataDir: cfg.dataDir, availability: app.calendar.availability, brain })));
  return app;
}
