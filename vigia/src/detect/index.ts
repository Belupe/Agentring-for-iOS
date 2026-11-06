import type { FastifyInstance } from "fastify";
import type { Availability, Brain, Notifier } from "../contracts.js";
import { buildNotifier } from "../notify/index.js";
import { Dispatcher } from "../notify/dispatch.js";
import { Bitacora } from "./bitacora.js";
import type { WatchConfig } from "./config.js";
import { DockerClient, DockerEventSource, DockerInterpreter, DockerProbes, dockerEventStream } from "./docker.js";
import { RealProbes } from "./probes.js";
import { registerWatchRoutes } from "./routes.js";
import { SystemdProbes, SystemdSource, execRunner } from "./systemd.js";
import { systemClock, type Logger, type Probes, type RepairWorker, type Source } from "./types.js";
import { Watcher } from "./watcher.js";
import { CompositeWanCheck, HttpUnifiWan, OutboundWanCheck } from "./wan.js";

export interface WatchDeps {
  brain: Brain;
  availability: Availability;
  dataDir: string;
  log: Logger;
  notifier?: Notifier;
  probes?: Probes;
  sources?: Source[];
  repairWorker?: RepairWorker;
}

const DOCKER_CURSOR = "docker_since";

/** Assembles the watcher and returns what the Fastify app needs to serve and to stop it. */
export function createWatch(cfg: WatchConfig, deps: WatchDeps) {
  const clock = systemClock;
  const bitacora = new Bitacora(deps.dataDir, cfg.timeZone);
  const dockerClient = new DockerClient(cfg.dockerSocket);
  const probes =
    deps.probes ??
    new RealProbes({
      docker: new DockerProbes(dockerClient),
      systemd: new SystemdProbes(execRunner),
      wanCheck: new CompositeWanCheck(new OutboundWanCheck(cfg.wanProbes), cfg.unifi ? new HttpUnifiWan(cfg.unifi) : undefined),
      diskPaths: cfg.diskPaths,
    });
  const sources =
    deps.sources ??
    [
      new DockerEventSource(
        dockerEventStream(dockerClient),
        new DockerInterpreter({ restartWindowMs: cfg.restartWindowMs, restartThreshold: cfg.restartThreshold }),
        {
          get: () => Number(bitacora.getMeta(DOCKER_CURSOR) ?? 0),
          set: (seconds) => bitacora.setMeta(DOCKER_CURSOR, String(seconds)),
        },
      ),
      new SystemdSource(execRunner, { pollMs: cfg.systemdPollMs, now: clock.now }),
    ];
  const dispatcher = new Dispatcher({
    notifier: deps.notifier ?? buildNotifier(cfg, clock),
    availability: deps.availability,
    bitacora,
    clock,
    log: deps.log,
    options: { voiceAi: cfg.voiceAi, retryMs: cfg.retryMs, timeZone: cfg.timeZone, digestHour: cfg.digestHour, callsEnabled: cfg.callsEnabled },
  });
  const watcher = new Watcher({ bitacora, probes, brain: deps.brain, alerts: dispatcher, clock, log: deps.log, options: { ...cfg } });

  let timer: NodeJS.Timeout | undefined;
  return {
    bitacora,
    watcher,
    dispatcher,
    routes(app: FastifyInstance) {
      registerWatchRoutes(app, {
        bitacora,
        ingest: (signal) => watcher.ingest(signal),
        openManual: (service, note, by) => watcher.openManual(service, note, by),
        sources,
        clock,
        hookSecret: cfg.hookSecret,
        apiKey: cfg.apiKey,
        ...(deps.repairWorker ? { repairWorker: deps.repairWorker } : {}),
      });
    },
    start() {
      for (const source of sources) source.start((signal) => watcher.ingest(signal));
      timer = setInterval(() => void watcher.tick(), cfg.tickMs);
      timer.unref();
    },
    async stop() {
      clearInterval(timer);
      await Promise.all(sources.map((s) => s.stop()));
      await dispatcher.idle();
      bitacora.close();
    },
  };
}

/** Wires the watcher into the app: routes now, sources after boot, a clean stop on close. */
export function mountWatch(app: FastifyInstance, cfg: WatchConfig, deps: { dataDir: string; availability: Availability; brain: Brain }) {
  const watch = createWatch(cfg, { ...deps, log: app.log });
  watch.routes(app);
  app.addHook("onReady", async () => watch.start());
  app.addHook("onClose", () => watch.stop());
  return watch;
}
