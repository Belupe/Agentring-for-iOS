import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { actionLabel, normalizeAction, normalizeActor } from "../src/detect/events.js";
import type { IncidentRecord } from "../src/detect/types.js";
import { en } from "../src/i18n/en.js";
import { es } from "../src/i18n/es.js";
import { language, parseLanguage, setLanguage } from "../src/i18n/index.js";
import { alertEmail, missedCallMessage, recoveredMessage } from "../src/notify/compose.js";
import { composeDigest } from "../src/notify/dispatch.js";
import { liveCallRule, operatorRequest, staticSystem } from "../src/repair/brief.js";
import { loadRepairConfig } from "../src/repair/config.js";
import { ToolGuard } from "../src/repair/guard.js";
import { buildPolicy, loadRepairPolicy } from "../src/repair/policy.js";
import { FakeBrain, WAIT, down, harness } from "./detect-fakes.js";

afterEach(() => setLanguage("en"));

const incident = (extra: Partial<IncidentRecord> = {}): IncidentRecord =>
  ({
    id: "inc_1",
    service: "api",
    tier: "P1",
    startedAt: Date.UTC(2026, 10, 5, 8, 11),
    cause: "api is down.",
    evidence: ["api: exited"],
    affected: ["api", "web"],
    state: "open",
    resolution: null,
    ...extra,
  }) as IncidentRecord;

/** Every key path of a dictionary, with the arity of each function. */
function shape(value: unknown, path = ""): string[] {
  if (typeof value === "function") return [`${path}(${value.length})`];
  if (Array.isArray(value)) return [`${path}[${value.length}]`];
  if (typeof value === "object" && value !== null) return Object.entries(value).flatMap(([k, v]) => shape(v, `${path}.${k}`));
  return [path];
}

describe("language", () => {
  it("reads LANGUAGE tolerantly and falls back to English", () => {
    expect(parseLanguage("es")).toBe("es");
    expect(parseLanguage("es_ES:es:en")).toBe("es");
    expect(parseLanguage("ES")).toBe("es");
    expect(parseLanguage("en_US:en")).toBe("en");
    expect(parseLanguage("fr")).toBe("en");
    expect(parseLanguage("")).toBe("en");
    expect(parseLanguage(undefined)).toBe("en");
    expect(language()).toBe("en");
  });

  it("has the same keys, arities and list lengths in both dictionaries", () => {
    expect(shape(es).sort()).toEqual(shape(en).sort());
  });
});

describe("Spanish output", () => {
  it("writes alerts, missed calls and recoveries in Spanish", () => {
    setLanguage("es");
    expect(missedCallMessage(incident(), "missed")).toContain("Te he llamado y no lo has cogido.");
    expect(missedCallMessage(incident(), "missed")).toContain("Afecta a: web.");
    expect(alertEmail(incident(), "Europe/Madrid").subject).toBe("[P1] Ha caído api");
    expect(recoveredMessage(incident({ state: "closed", resolution: "Recuperado solo tras 3 min" }))).toBe("Resuelto: api vuelve a funcionar. Recuperado solo tras 3 min");
    expect(composeDigest([], [{ at: 0, kind: "notice", resource: "cert", text: "caduca" }], "2026-11-05").subject).toBe("Resumen diario del vigía, 2026-11-05: 1 aviso");
  });

  it("triages and closes in Spanish", async () => {
    setLanguage("es");
    const h = harness();
    try {
      h.brain.add("api", "P2", ["api"]);
      h.probes.set("api", "down");
      h.watcher.ingest(down("api"));
      await h.step(WAIT);
      const open = h.bitacora.open()[0]!;
      expect(open.cause).toBe("El contenedor api está caído (exited, code 1).");
      expect(h.bitacora.events(open.id)[0]!.action).toBe("incident_opened");
      expect(actionLabel("incident_opened")).toBe("incidencia abierta");
    } finally {
      h.cleanup();
    }
  });

  it("gives the repair model a Spanish prompt that names no one", () => {
    setLanguage("es");
    const prompt = staticSystem();
    expect(prompt).toContain("Escribe en español");
    expect(prompt).toContain("no autoriza nada");
    expect(operatorRequest({ note: "" } as never)).toBe("Petición del operador: Repáralo tú.");
    expect(liveCallRule()).toContain("El operador sigue al teléfono");
    setLanguage("en");
    expect(staticSystem()).toContain("Write in English");
    for (const text of [staticSystem(), en.repair.liveCallRule, es.repair.system, es.repair.liveCallRule]) {
      expect(text).not.toMatch(/192\.168/);
    }
  });

  it("explains a blocked tool in Spanish", async () => {
    setLanguage("es");
    const brain = new FakeBrain().add("api", "P2", ["api"]);
    const guard = new ToolGuard({ brain, scope: { service: "api", info: brain.services.get("api"), readable: new Set(["api"]), projectRoot: undefined, editable: new Set() } });
    expect(await guard.check("restart_container", { container: "cerebro" })).toEqual({ allow: false, reason: "cerebro no se reinicia desde aquí: lo decide el operador." });
  });
});

describe("stored event names", () => {
  it("reads old Spanish rows as the stable identifiers", () => {
    expect(normalizeAction("informe de reparación")).toBe("repair_report");
    expect(normalizeAction("herramienta: docker_logs")).toBe("tool:docker_logs");
    expect(normalizeAction("bloqueado: restart_unit")).toBe("blocked:restart_unit");
    expect(normalizeAction("incident_opened")).toBe("incident_opened");
    expect(normalizeActor("vigía")).toBe("vigia");
    expect(normalizeActor("usuario")).toBe("user");
    expect(actionLabel("tool:docker_logs")).toBe("tool: docker_logs");
    expect(actionLabel("something_new")).toBe("something_new");
  });
});

describe("site rules and repair policy", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("appends the operator's rules file to the system prompt", () => {
    dir = mkdtempSync(join(tmpdir(), "vigia-rules-"));
    const file = join(dir, "rules.txt");
    writeFileSync(file, "Services bind to 10.0.0.2, never localhost.\n");
    const cfg = loadRepairConfig({ VIGIA_REPAIR_RULES_FILE: file }, 1);
    expect(staticSystem(cfg.siteRules)).toContain("Site rules, written by the operator:\nServices bind to 10.0.0.2, never localhost.");
    expect(staticSystem()).not.toContain("Site rules");
    expect(() => loadRepairConfig({ VIGIA_REPAIR_RULES_FILE: join(dir, "missing") }, 1)).toThrow("VIGIA_REPAIR_RULES_FILE");
  });

  it("uses the built-in protections without a file and only adds to them with one", () => {
    dir = mkdtempSync(join(tmpdir(), "vigia-policy-"));
    const defaults = loadRepairPolicy({ VIGIA_REPAIR_POLICY_FILE: join(dir, "absent.json"), AGENTRING_CHECKOUT: "/home/agentring/agentring-ios" });
    expect(defaults.runAs).toBe("agentring");
    expect(defaults.projectsDir).toBe("/home/agentring");
    expect(defaults.protectedUnit("vigia-repair@3.service")).toBe(true);
    expect(defaults.protectedUnit("private-mcp.service")).toBe(false);
    expect(defaults.protectedContainer("dokploy-traefik")).toBe(true);
    expect(defaults.excludedPath("/home/agentring/agentring-ios/deploy/x")).toBe(true);
    expect(defaults.excludedPath("/etc/dokploy/compose/authelia-abc/code/x.yml")).toBe(true);
    expect(defaults.excludedPath("/home/agentring/vaultwarden/x.yml")).toBe(false);

    const file = join(dir, "policy.json");
    writeFileSync(file, JSON.stringify({ projects_dir: "/srv/apps", protected: { units: ["private-mcp"], containers: ["vault.*"], paths: ["/srv/apps/vaultwarden"] } }));
    const custom = loadRepairPolicy({ VIGIA_REPAIR_POLICY_FILE: file, AGENTRING_CHECKOUT: "/srv/apps/agentring-ios" });
    expect(custom.protectedUnit("private-mcp.service")).toBe(true);
    expect(custom.protectedUnit("docker.service")).toBe(true);
    expect(custom.protectedContainer("vaultwarden")).toBe(true);
    expect(custom.excludedPath("/srv/apps/vaultwarden/config.yml")).toBe(true);
    expect(custom.excludedPath("/srv/apps/vaultwarden2/config.yml")).toBe(false);
    expect(custom.excludedPath("/srv/apps/agentring-ios/vigia/src")).toBe(true);
  });

  it("refuses a malformed policy instead of guarding with less", () => {
    dir = mkdtempSync(join(tmpdir(), "vigia-policy-"));
    const file = join(dir, "policy.json");
    for (const bad of ["{", "[]", '{"protected":{"units":"ssh"}}', '{"protected":{"units":["("]}}', '{"projects_dir":"relative"}', '{"protected":{"paths":["etc"]}}']) {
      writeFileSync(file, bad);
      expect(() => loadRepairPolicy({ VIGIA_REPAIR_POLICY_FILE: file })).toThrow("not a valid repair policy");
    }
    expect(() => buildPolicy({ run_as: "" })).toThrow("run_as");
  });
});
