import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { Config } from "../config.js";
import { authConfigured, loadAuthConfig, type CalendarAuthConfig } from "./auth.js";
import { calendarRoutes } from "./routes.js";
import { Calendar } from "./service.js";
import { CalendarStore } from "./store.js";
import { webRoutes } from "./web.js";

export { Calendar } from "./service.js";
export { CalendarStore } from "./store.js";
export { CalendarAvailability } from "./availability.js";

/**
 * Opens the calendar database, mounts its API and web, and returns the service the other modules use.
 * With the calendar off the store still opens: the default rule, budgets and call statistics live there.
 */
export function mountCalendar(
  app: FastifyInstance,
  cfg: Pick<Config, "dataDir"> & { calendarEnabled?: boolean },
  auth: CalendarAuthConfig = loadAuthConfig(),
): Calendar {
  const store = new CalendarStore(join(cfg.dataDir, "calendar.db"));
  const calendar = new Calendar(store);
  app.addHook("onClose", async () => store.close());
  if (cfg.calendarEnabled === false) return calendar;
  if (!authConfigured(auth)) {
    app.log.warn("calendar: neither VIGIA_API_KEY nor Cloudflare Access is set, the API answers 503");
  }
  void app.register(calendarRoutes, { calendar, auth });
  void app.register(webRoutes);
  return calendar;
}

declare module "fastify" {
  interface FastifyInstance {
    /** `calendar.availability` is the contracts.ts Availability the notifier asks before reaching the user. */
    calendar: Calendar;
  }
}
