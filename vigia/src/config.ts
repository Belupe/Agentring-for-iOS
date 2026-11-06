import { loadWatchConfig, type WatchConfig } from "./detect/config.js";
import { flag } from "./flags.js";

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  watch: WatchConfig;
  /** Off leaves the calendar's web page and API unmounted; alerts then follow the default rule. */
  calendarEnabled: boolean;
  /** Off runs without the knowledge graph: every failure stands alone as P2 and repairs have nothing to act on. */
  cerebroEnabled: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const host = env.HOST;
  if (!host) throw new Error("Set HOST to the machine's IP (services never bind localhost or 0.0.0.0)");
  return {
    host,
    port: Number(env.VIGIA_PORT || 8097),
    dataDir: env.VIGIA_DATA_DIR || "./data",
    watch: loadWatchConfig(env, host),
    calendarEnabled: flag(env, "VIGIA_CALENDAR_ENABLED", true),
    cerebroEnabled: flag(env, "CEREBRO_ENABLED", true),
  };
}
