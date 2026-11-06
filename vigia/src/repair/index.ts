import Anthropic from "@anthropic-ai/sdk";
import type { FastifyInstance, FastifyReply, FastifyRequest, onSendAsyncHookHandler, preHandlerAsyncHookHandler } from "fastify";
import type { Config } from "../config.js";
import type { Availability, Brain } from "../contracts.js";
import { openBrain } from "../brain/index.js";
import type { GraphBrain } from "../brain/brain.js";
import type { Bitacora } from "../detect/bitacora.js";
import { DockerClient, DockerProbes } from "../detect/docker.js";
import { RealProbes } from "../detect/probes.js";
import { bearerMatches } from "../detect/routes.js";
import { SystemdProbes, execRunner } from "../detect/systemd.js";
import { systemClock, type RepairRequest, type RepairWorker, type IncidentRecord } from "../detect/types.js";
import { CompositeWanCheck, OutboundWanCheck } from "../detect/wan.js";
import { buildNotifier } from "../notify/index.js";
import { Approvals, readApprovers } from "./approvals.js";
import { accessIdentity, approvalBodySchema, registerApprovalRoutes, type ApprovalBody, type FreshAccess } from "./approval-routes.js";
import { disabledReason, loadRepairConfig } from "./config.js";
import { BrainGraph, NO_GRAPH, type GraphFacts } from "./graph.js";
import { loadRepairPolicy } from "./policy.js";
import { ACTOR } from "../detect/events.js";
import { m } from "../i18n/index.js";
import { RepairHost, SocketHelper, type HelperCaller } from "./host.js";
import type { VoiceBridge } from "./questions.js";
import type { StreamClient } from "./session.js";
import { RepairStore } from "./store.js";
import { ClaudeRepairWorker, type BudgetSettings } from "./worker.js";

const BODY_LIMIT = 64 * 1024;

const realClient = (apiKey: string): StreamClient => {
  const anthropic = new Anthropic({ apiKey });
  return { stream: (params, options) => anthropic.beta.messages.stream(params, options) };
};

const asList = <T>(value: T | T[] | undefined): T[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

export interface RepairOptions {
  brain: Brain;
  availability: Availability;
  settings: BudgetSettings;
  voice?: VoiceBridge;
  client?: StreamClient;
  helper?: HelperCaller;
  graph?: GraphFacts;
  access?: FreshAccess;
  env?: NodeJS.ProcessEnv;
}

/**
 * Two steps, because the watcher owns the incident log and takes the worker as a dependency.
 * Call it before mountWatch: `onRoute` is how admission and the budget reach detect/'s routes.
 */
export function prepareRepair(app: FastifyInstance, cfg: Config, options: RepairOptions) {
  const env = options.env ?? process.env;
  const repairCfg = loadRepairConfig(env, cfg.watch.retryMs);
  // Read at boot: a malformed policy stops the vigía here instead of guarding with less than the operator wrote.
  const policy = loadRepairPolicy(env);
  let worker: ClaudeRepairWorker | undefined;
  let approvals: Approvals | undefined;

  const admit: preHandlerAsyncHookHandler = async (_req, reply) => {
    const refusal = worker?.refusal();
    if (refusal) await reply.code(refusal.code === "repair_disabled" ? 503 : 409).send({ error: refusal });
  };

  const addBudget: onSendAsyncHookHandler<unknown> = async (_req, reply, payload) => {
    if (reply.statusCode !== 200 || typeof payload !== "string" || !worker) return payload;
    return JSON.stringify({ ...(JSON.parse(payload) as object), repair: worker.status() });
  };

  app.addHook("onRoute", (route) => {
    const methods = asList(route.method);
    if (route.url === "/v1/incidents/:id/repair" && methods.includes("POST")) route.preHandler = [...asList(route.preHandler), admit] as typeof route.preHandler;
    if (route.url === "/v1/status" && methods.includes("GET")) route.onSend = [...asList(route.onSend), addBudget] as typeof route.onSend;
  });

  const answerAuth = async (req: FastifyRequest, reply: FastifyReply) => {
    // A signed decision carries its own proof, and the phone has no bearer key to send.
    if ((req.body as { approval?: unknown } | undefined)?.approval) return;
    const key = cfg.watch.apiKey;
    if (!key) return reply.code(503).send({ error: { code: "not_configured", message: "Secret not configured" } });
    if (!bearerMatches(req.headers.authorization, key)) return reply.code(401).send({ error: { code: "unauthorized", message: "Missing or bad credentials" } });
  };

  const { send } = registerApprovalRoutes(app, {
    approvals: () => approvals,
    access: options.access ?? (env.VIGIA_ACCESS_TEAM && env.VIGIA_ACCESS_AUD ? accessIdentity(env.VIGIA_ACCESS_TEAM, env.VIGIA_ACCESS_AUD) : undefined),
    allowedUsers: (env.VIGIA_ALLOWED_USERS ?? "").split(",").map((u) => u.trim().toLowerCase()).filter(Boolean),
    now: systemClock.now,
  });

  app.post<{ Params: { id: string }; Body: { answer?: string; answered_by?: string; approval?: ApprovalBody } }>(
    "/v1/incidents/:id/answer",
    {
      preHandler: answerAuth,
      bodyLimit: BODY_LIMIT,
      schema: {
        body: {
          type: "object",
          anyOf: [{ required: ["answer"] }, { required: ["approval"] }],
          additionalProperties: false,
          properties: { answer: { type: "string", minLength: 1, maxLength: 4000 }, answered_by: { type: "string", minLength: 1, maxLength: 64 }, approval: approvalBodySchema },
        },
      },
    },
    async (req, reply) => {
      const { approval, answer } = req.body;
      if (approval) return approvals ? send(reply, approvals.decideSigned(req.params.id, approval)) : send(reply, "not_found");
      if (answer !== undefined && worker?.answer(req.params.id, answer, req.body.answered_by ?? ACTOR.user)) return { ok: true };
      return reply.code(409).send({ error: { code: "no_question", message: m().repair.noQuestion } });
    },
  );

  const repairWorker: RepairWorker = {
    start: (request: RepairRequest, incident: IncidentRecord) => {
      if (!worker) throw new Error("repair worker not attached");
      return worker.start(request, incident);
    },
  };

  return {
    /** Adds the worker to what mountWatch receives; createWatch picks it up from there. */
    deps<T extends object>(watchDeps: T): T & { repairWorker: RepairWorker } {
      return { ...watchDeps, repairWorker };
    },
    /** After mountWatch, so `onClose` stops the worker before the incident log closes. */
    attach(watch: { bitacora: Bitacora }): void {
      const w = cfg.watch;
      const store = new RepairStore(cfg.dataDir);
      const reason = disabledReason(repairCfg);
      // Its own handle, without the snapshot seeding: the Brain's owns that. Opened on first use.
      let opened: Promise<GraphBrain> | undefined;
      const graph = () =>
        (opened ??= openBrain(cfg.dataDir, { ...env, CEREBRO_SNAPSHOT_DIR: undefined }).catch((err: unknown) => {
          opened = undefined;
          throw err;
        }));
      if (reason) app.log.warn(reason);
      const notifier = buildNotifier(w, systemClock);
      approvals = new Approvals({
        store,
        notifier,
        approvers: readApprovers(repairCfg.approversFile),
        publicUrl: repairCfg.publicUrl,
        ttlMs: repairCfg.approvalTtlMs,
        now: systemClock.now,
      });
      worker = new ClaudeRepairWorker({
        client: reason ? undefined : (options.client ?? realClient(repairCfg.apiKey as string)),
        disabledReason: reason,
        cfg: repairCfg,
        store,
        bitacora: watch.bitacora,
        brain: options.brain,
        probes: new RealProbes({
          docker: new DockerProbes(new DockerClient(w.dockerSocket)),
          systemd: new SystemdProbes(execRunner),
          wanCheck: new CompositeWanCheck(new OutboundWanCheck(w.wanProbes), undefined),
          diskPaths: w.diskPaths,
        }),
        host: new RepairHost(options.helper ?? new SocketHelper(repairCfg.helperSocket)),
        graph: options.graph ?? (cfg.cerebroEnabled === false ? NO_GRAPH : new BrainGraph(graph, policy.projectsDir)),
        policy,
        approvals,
        notifier,
        availability: options.availability,
        settings: options.settings,
        ...(options.voice ? { voice: options.voice } : {}),
        voiceAi: w.voiceAi,
        callsEnabled: w.callsEnabled,
        timeZone: w.timeZone,
        clock: systemClock,
        log: app.log,
      });
      const active = worker;
      // Not awaited: telling the user can ring for a minute, and that must not hold up boot.
      app.addHook("onReady", async () => {
        void active.recover().catch((err: unknown) => app.log.error({ err }, "repair recovery failed"));
      });
      app.addHook("onClose", async () => {
        await active.stop();
        store.close();
        await (await opened?.catch(() => undefined))?.store.close();
      });
    },
  };
}
