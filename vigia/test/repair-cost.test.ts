import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import Anthropic from "@anthropic-ai/sdk";
import { staticSystem, userBrief } from "../src/repair/brief.js";
import { loadRepairConfig } from "../src/repair/config.js";
import { emptyTally, money, priceUsage, savedPct } from "../src/repair/pricing.js";
import { composeReport } from "../src/repair/report.js";
import { RepairStore } from "../src/repair/store.js";
import { collapseLines, compactLogs, trimOutput } from "../src/repair/trim.js";
import { finish, msg, rig, until, use } from "./repair-fakes.js";

type Rig = ReturnType<typeof rig>;

let r: Rig;
afterEach(() => r?.cleanup());

const setup = (options?: Parameters<typeof rig>[0]) => {
  r = rig(options);
  r.h.probes.set("api", "up");
  return r;
};

async function repair() {
  const { record, req } = await r.request("api");
  r.h.probes.set("api", "up");
  await until(() => r.store.run(req.id)?.state === "finished");
  await until(() => r.h.notifier.emails.length > 0);
  return { record, req };
}

async function attempt(name: string, input: object) {
  const call = use(name, input);
  r.claude.script(msg([call]), finish());
  await repair();
  const results = r.claude.requests[1]?.messages.at(-1)?.content as Array<{ tool_use_id: string; content: string }>;
  return results.find((b) => b.tool_use_id === call.id)!.content;
}

/** Field order is random in these, as in the real Grafana log. */
const routine = (i: number) =>
  i % 2
    ? `logger=plugin.prometheus t=2026-10-31T19:36:${String(10 + i).padStart(2, "0")}.012081463Z level=info msg="Plugin Request Completed" endpoint=query duration=1.${i}s`
    : `logger=plugin.prometheus t=2026-10-31T19:36:${String(10 + i).padStart(2, "0")}.675433621Z level=info msg="Plugin Request Completed" duration=2.${i}s status=ok endpoint=query`;

describe("log compaction", () => {
  it("collapses routine lines whose fields come in any order", () => {
    const lines = Array.from({ length: 30 }, (_, i) => routine(i));
    const out = collapseLines(lines);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("[×30]");
    expect(out[0]).toContain(lines[29]);
  });

  it("keeps an error line that sits among near-identical ones", () => {
    const failed = 'logger=plugin.prometheus t=2026-10-31T19:36:20.1Z level=info msg="Plugin Request Completed" status=error endpoint=query';
    const out = collapseLines([routine(0), routine(1), failed, routine(2), routine(3)]);
    expect(out).toHaveLength(3);
    expect(out[1]).toBe(failed);
  });

  it("doesn't merge errors that say different things", () => {
    const line = (why: string) => `level=error msg="query failed" err="${why}"`;
    expect(collapseLines([line("disk full"), line("no such table")])).toHaveLength(2);
    expect(collapseLines([line("disk full"), line("disk full")])).toEqual([`${line("disk full")} [×2]`]);
  });

  it("doesn't merge status codes that differ", () => {
    expect(collapseLines(["GET /a 200 12ms", "GET /a 404 9ms"])).toHaveLength(2);
  });

  it("past its budget prefers warnings, errors and the last lines, and says so", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `linea distinta ${i} ${"x".repeat(60)} ${"abcdefghij"[i % 10]!.repeat(i % 40)}`);
    lines[50] = "ValueError: no such column";
    lines[51] = '  File "app.py", line 3, in main';
    const out = compactLogs(lines.join("\n"));
    expect(out.length).toBeLessThan(lines.join("\n").length);
    expect(out.split("\n")[0]).toContain("full: true");
    expect(out).toContain("ValueError: no such column");
    expect(out).toContain('File "app.py", line 3');
    expect(out).toContain("linea distinta 199");
    expect(out).toContain("lines omitted]");
    expect(out).not.toContain("linea distinta 100 ");
  });

  it("returns short distinct logs untouched", () => {
    expect(compactLogs("uno\ndos\ntres\n")).toBe("uno\ndos\ntres\n");
  });
});

describe("tool outputs", () => {
  const never = async () => false;

  it("caps any result and says how to get the rest", async () => {
    const out = await trimOutput("disk_usage", {}, "x".repeat(20_000), never);
    expect(out.split("\n")[0]).toContain("last 8000 of 20000");
    expect(out.length).toBeLessThan(8_200);
  });

  it("gives the whole log on full: true", async () => {
    const text = Array.from({ length: 50 }, (_, i) => routine(i)).join("\n");
    expect(await trimOutput("docker_logs", { full: true }, text, never)).toBe(text);
  });

  it("leaves a config file whole, since edit_config has to match its text", async () => {
    const text = "a: 1\n".repeat(4_000);
    expect(await trimOutput("read_config", {}, text, never)).toBe(text);
  });

  it("scrubs what it trims, keeps the error, and logs the same thing it sends", async () => {
    setup();
    const secret = "hunter2hunter2hunter2";
    const noise = Array.from({ length: 300 }, (_, i) => routine(i)).join("\n");
    const lines = [`level=error msg="auth failed" password=${secret}`, ...Array.from({ length: 400 }, (_, i) => `linea ${i} ${"z".repeat(50 + (i % 50))}`), noise];
    r.helper.answers.set("docker_logs", { ok: true, text: lines.join("\n") });
    const content = await attempt("docker_logs", { container: "api" });
    expect(content).toContain("trimmed");
    expect(content).toContain("auth failed");
    expect(content).not.toContain(secret);
    expect(content).toContain("[×300]");
    const logged = r.h.bitacora.events(r.h.bitacora.list(1)[0]!.id).find((e) => e.action === "tool:docker_logs")!;
    expect(logged.detail).toContain("trimmed");
    expect(logged.detail).not.toContain(secret);
    expect(r.h.notifier.emails.length).toBeGreaterThan(0);
  });

  it("shows the service, its dependencies and what's down in docker_ps, and counts the rest", async () => {
    setup();
    const pad = (a: string, b: string, c: string, d = "") => `${a.padEnd(30)}   ${b.padEnd(30)}   ${c.padEnd(30)}   ${d}`;
    const table = [
      pad("NAMES", "IMAGE", "STATUS", "PORTS"),
      pad("api", "api:1", "Up 2 hours (healthy)", "192.168.1.10:80->80/tcp"),
      pad("db", "postgres:16", "Up 2 hours"),
      pad("grafana", "grafana:13", "Up 2 hours"),
      pad("old-job", "job:1", "Exited (1) 3 hours ago"),
      pad("sick", "sick:1", "Up 5 minutes (unhealthy)"),
      pad("other", "other:1", "Up 2 hours", "5432/tcp"),
    ].join("\n");
    r.helper.answers.set("docker_ps", { ok: true, text: table });
    const content = await attempt("docker_ps", {});
    const shown = content.split("\n");
    expect(shown.slice(0, -1).map((l) => l.split("\t")[0])).toEqual(["api", "db", "old-job", "sick"]);
    expect(shown[0]).toBe("api\tapi:1\tUp 2 hours (healthy)");
    expect(shown.at(-1)).toContain("2 more containers");
    expect(shown.at(-1)).toContain("full: true");
    r.cleanup();
    setup();
    r.helper.answers.set("docker_ps", { ok: true, text: table });
    expect(await attempt("docker_ps", { full: true })).toContain("5432/tcp");
  });

  it("passes on a docker_ps it can't read", async () => {
    expect(await trimOutput("docker_ps", {}, "Cannot connect to the Docker daemon", never)).toContain("Cannot connect");
  });
});

describe("the brief", () => {
  it("collapses the evidence, and the volatile data stays out of the system prompt", async () => {
    setup();
    const incident = await r.incident();
    r.h.bitacora.patch(incident.id, (i) => {
      i.evidence = ["api: exited, code 137", ...Array.from({ length: 12 }, (_, n) => `Log of api: ${routine(n)}`)];
    });
    const brief = userBrief(r.h.bitacora, r.h.bitacora.get(incident.id)!, r.h.clock.now(), "abc");
    expect(brief.match(/Plugin Request Completed/g)).toHaveLength(1);
    expect(brief).toContain("[×12]");
    expect(brief).toContain("code 137");
    expect(staticSystem()).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });
});

describe("cache diagnostics", () => {
  const prefix = ({ system, tools, thinking, output_config }: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming) => ({ system, tools, thinking, output_config });
  const events = () => r.h.bitacora.events(r.h.bitacora.list(1)[0]!.id).filter((e) => e.action === "cache_diagnostics");

  it("threads the previous id through every turn, without touching the prefix", async () => {
    setup();
    const first = msg([use("docker_ps")]);
    r.claude.script(first, finish());
    await repair();
    const [one, two] = r.claude.requests;
    expect(one!.betas).toContain("cache-diagnosis-2026-04-07");
    expect(one!.diagnostics).toEqual({ previous_message_id: null });
    expect(two!.diagnostics).toEqual({ previous_message_id: first.id });
    expect(JSON.stringify(prefix(two!))).toBe(JSON.stringify(prefix(one!)));
    expect(events()).toEqual([]);
    const plain = rig({ cfg: { cacheDiagnostics: false } });
    plain.h.probes.set("api", "up");
    plain.claude.script(finish());
    const { req } = await plain.request("api");
    await until(() => plain.store.run(req.id)?.state === "finished");
    const off = plain.claude.requests[0]!;
    plain.cleanup();
    expect(off.diagnostics).toBeUndefined();
    expect(off.betas).not.toContain("cache-diagnosis-2026-04-07");
    expect(JSON.stringify(off.system)).toBe(JSON.stringify(one!.system));
    expect(JSON.stringify(off.tools)).toBe(JSON.stringify(one!.tools));
  });

  it("writes where the prefix diverged to the incident log, and goes on", async () => {
    setup();
    const diagnostics = { cache_miss_reason: { type: "system_changed", cache_missed_input_tokens: 41_850 } };
    r.claude.script(msg([use("docker_ps")]), msg([use("docker_ps")], "tool_use", {}, { diagnostics }), msg([use("docker_ps")], "tool_use", {}, { diagnostics: { cache_miss_reason: null } }), finish());
    const { req } = await repair();
    expect(r.store.run(req.id)?.outcome).toBe("repaired");
    expect(events().map((e) => e.detail)).toEqual(["Turn 2: system_changed, about 41850 tokens behind."]);
  });

  it("falls back without the beta on a 400, at no cost and with no turn lost", async () => {
    setup({ cfg: { maxTurns: 1 } });
    r.claude.script(new Anthropic.BadRequestError(400, {}, "unexpected field diagnostics", new Headers()), finish());
    const { req } = await repair();
    expect(r.store.run(req.id)?.outcome).toBe("repaired");
    const [rejected, retried] = r.claude.requests;
    expect(rejected!.diagnostics).toBeDefined();
    expect(retried!.diagnostics).toBeUndefined();
    expect(retried!.betas).not.toContain("cache-diagnosis-2026-04-07");
    expect(r.store.run(req.id)?.reservedUsd).toBe(0);
    expect(events()[0]!.detail).toContain("turned off");
  });

  it("keeps it off for the rest of the repair, and a second 400 fails as any other", async () => {
    setup();
    const bad = () => new Anthropic.BadRequestError(400, {}, "no", new Headers());
    r.claude.script(bad(), bad());
    const { req } = await repair();
    expect(r.claude.requests).toHaveLength(2);
    expect(r.store.run(req.id)?.outcome).toBe("failed");
    expect(r.store.run(req.id)?.tally.usd).toBe(0);
  });

  it("is on by default and can be turned off", () => {
    expect(loadRepairConfig({}, 1).cacheDiagnostics).toBe(true);
    expect(loadRepairConfig({ VIGIA_REPAIR_CACHE_DIAGNOSTICS: "1" }, 1).cacheDiagnostics).toBe(true);
    expect(loadRepairConfig({ VIGIA_REPAIR_CACHE_DIAGNOSTICS: "off" }, 1).cacheDiagnostics).toBe(false);
    expect(loadRepairConfig({ VIGIA_REPAIR_CACHE_DIAGNOSTICS: "0" }, 1).cacheDiagnostics).toBe(false);
  });
});

describe("savings", () => {
  const measured = { input_tokens: 174, cache_creation_input_tokens: 18_385, cache_read_input_tokens: 88_657, output_tokens: 2_114 };

  it("matches the first real repair", () => {
    const t = priceUsage(measured, "claude-opus-5-5");
    expect(money(t.usd)).toBe("0.15 $");
    expect(money(t.uncachedUsd)).toBe("0.47 $");
    expect(savedPct(t)).toBe(68);
  });

  it("says so in one line of the report", () => {
    const t = priceUsage(measured, "claude-opus-5-5");
    const end = { outcome: "repaired" as const, notes: [], actions: [], tally: t };
    const { body } = composeReport(end, { id: "inc_1", service: "api" } as never, t);
    const line = body.split("\n").find((l) => l.startsWith("Cost:"))!;
    expect(line).toBe("Cost: 0.15 $, 0.47 $ without cache (68 % saved). Tokens: 174 input, 18385 written to cache, 88657 read from cache and 2114 output.");
  });

  it("can't divide by nothing, and a run that only wrote shows a negative saving", () => {
    expect(savedPct(emptyTally())).toBe(0);
    expect(savedPct(priceUsage({ input_tokens: 0, cache_creation_input_tokens: 1_000, output_tokens: 0 }, "claude-opus-5-5"))).toBe(-25);
  });

  it("adds up in runs and in the month, and a forfeited turn claims no saving", async () => {
    setup();
    r.claude.script(msg([use("docker_ps")], "tool_use", measured), finish());
    const { req } = await repair();
    const run = r.store.run(req.id)!.tally;
    expect(run.uncachedUsd).toBeGreaterThan(0.47);
    expect(run.cacheWriteTokens).toBe(18_385);
    const month = r.worker.status();
    expect(month.month_uncached_usd).toBeCloseTo(run.uncachedUsd, 3);
    expect(month.month_saved_pct).toBe(savedPct(run));
    expect(month.month_tokens).toEqual({ input: run.inputTokens, cache_write: 18_385, cache_read: 88_657, output: run.outputTokens });

    r.store.reserve(req.id, 1);
    r.store.forfeit(req.id, month.month);
    const after = r.store.run(req.id)!.tally;
    expect(after.uncachedUsd - run.uncachedUsd).toBeCloseTo(after.usd - run.usd);
  });

  it("adds its columns to a database from before, and fills in past runs", () => {
    const dir = mkdtempSync(join(tmpdir(), "repair-old-"));
    const db = new DatabaseSync(join(dir, "repair.db"));
    db.exec(`CREATE TABLE runs (repair_id TEXT PRIMARY KEY, incident_id TEXT NOT NULL, state TEXT NOT NULL, outcome TEXT, usd REAL NOT NULL DEFAULT 0, reserved_usd REAL NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      requested_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER, report_subject TEXT, report_body TEXT, email_owed INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE spend (month TEXT PRIMARY KEY, usd REAL NOT NULL);
      INSERT INTO runs (repair_id, incident_id, state, usd, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, requested_at) VALUES ('r', 'i', 'finished', 0.1526324, 174, 2114, 88657, 18385, 1);
      INSERT INTO spend VALUES ('2026-10', 0.1526324);`);
    db.close();
    for (let open = 0; open < 2; open++) {
      const store = new RepairStore(dir);
      expect(money(store.run("r")!.tally.uncachedUsd)).toBe("0.47 $");
      expect(store.monthSpend("2026-10")).toBeCloseTo(0.1526324);
      store.charge("r", "2026-11", { ...emptyTally(), usd: 0, uncachedUsd: 0 });
      store.close();
    }
    rmSync(dir, { recursive: true, force: true });
  });
});
