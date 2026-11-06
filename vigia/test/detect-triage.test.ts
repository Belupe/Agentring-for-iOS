import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { WAIT, down, harness } from "./detect-fakes.js";

let h: ReturnType<typeof harness>;
afterEach(() => h?.cleanup());

const open = () => h.bitacora.open();

describe("flap filter", () => {
  it("only notes a failure that recovers before the recheck", async () => {
    h = harness();
    h.brain.add("gitlab", "P2", ["gitlab"]);
    h.watcher.ingest(down("gitlab"));
    h.probes.set("gitlab", "up");
    await h.step(WAIT);
    expect(open()).toHaveLength(0);
    expect(h.notifier.messages).toHaveLength(0);
    expect(h.notifier.calls).toHaveLength(0);
    expect(h.bitacora.notes(0, "flap")).toHaveLength(1);
  });

  it("does not decide before the recheck has passed", async () => {
    h = harness();
    h.watcher.ingest(down("gitlab"));
    h.probes.set("gitlab", "down");
    await h.step(WAIT - 1);
    expect(open()).toHaveLength(0);
    await h.step(1);
    expect(open()).toHaveLength(1);
  });

  it("treats a removed container as deliberate", async () => {
    h = harness();
    h.watcher.ingest(down("old"));
    h.probes.set("old", "gone");
    await h.step(WAIT);
    expect(open()).toHaveLength(0);
    expect(h.bitacora.notes(0, "stop")).toHaveLength(1);
  });

  it("does not let a restart loop pass as a flap", async () => {
    h = harness();
    h.brain.add("api", "P2", ["api"]);
    h.watcher.ingest(down("api", { loop: true, detail: "3 deaths in 10 min" }));
    h.probes.set("api", "up", { restartCount: 7 });
    await h.step(WAIT);
    expect(open()).toHaveLength(1);
    expect(open()[0]!.cause).toContain("restart loop");
    expect(open()[0]!.resources[0]!.stableMs).toBe(600_000);
  });
});

describe("one-shot containers", () => {
  it("notes the exit of an unmonitored container instead of alerting", async () => {
    h = harness();
    h.brain.add("pf_preflight", "P2", ["pf_preflight"]);
    h.brain.services.get("pf_preflight")!.monitored = false;
    h.watcher.ingest(down("pf_preflight", { detail: "die, code 1" }));
    h.probes.set("pf_preflight", "down");
    await h.step(WAIT);
    expect(h.bitacora.list()).toHaveLength(0);
    expect(h.bitacora.notes(0, "stop")).toHaveLength(1);
  });

  it("still alerts on a failed unit marked unmonitored, like a backup", async () => {
    h = harness();
    h.brain.add("mdm-backup", "P2", ["mdm-backup.service"]);
    h.brain.services.get("mdm-backup")!.monitored = false;
    h.watcher.ingest(down("mdm-backup.service", { source: "systemd", kind: "unit" }));
    h.probes.set("mdm-backup.service", "down");
    await h.step(WAIT);
    expect(open()).toHaveLength(1);
  });
});

describe("Kuma monitors checked from the LAN", () => {
  const url = (check: string) => `http://192.168.1.10:8430/functions/v1/health?check=${check}`;

  it("groups them under the service behind the URL and doesn't blame the network", async () => {
    h = harness();
    h.brain.add("envoy", "P2", ["envoy", url("bd"), url("auth")]);
    for (const check of ["bd", "auth"]) {
      h.watcher.ingest(down(check, { source: "kuma", kind: "external", url: url(check), detail: "Kuma: keyword not found" }));
    }
    await h.step(WAIT);
    expect(open()).toHaveLength(1);
    expect(open()[0]!.service).toBe("envoy");
    expect(open()[0]!.cause).toContain("local check (bd, auth)");
  });

  it("prefers the URL to a name that happens to match a resource", async () => {
    h = harness();
    h.brain.add("system-cron", "P1", ["cron"]);
    h.brain.add("envoy", "P2", [url("cron")]);
    h.watcher.ingest(down("cron", { source: "kuma", kind: "external", url: url("cron") }));
    await h.step(WAIT);
    expect(open()[0]!.service).toBe("envoy");
  });
});

describe("repeated flaps", () => {
  it("turns short falls that keep coming into an incident", async () => {
    h = harness();
    h.brain.add("billing", "P2", ["billing.service"]);
    h.probes.set("billing.service", "up");
    const fall = async () => {
      h.watcher.ingest(down("billing.service", { source: "systemd", kind: "unit" }));
      await h.step(WAIT);
    };
    await fall();
    await fall();
    expect(open()).toHaveLength(0);
    await fall();
    expect(open()).toHaveLength(1);
    expect(open()[0]!.cause).toContain("restart loop");
  });

  it("forgets flaps older than the window", async () => {
    h = harness();
    h.probes.set("api", "up");
    for (let n = 0; n < 4; n++) {
      h.watcher.ingest(down("api"));
      await h.step(WAIT);
      await h.step(400_000);
    }
    expect(open()).toHaveLength(0);
  });
});

describe("single failure", () => {
  it("opens one incident with plain cause, evidence and the owning project", async () => {
    h = harness();
    h.brain.add("invoices", "P2", ["invoices.service"]);
    h.probes.set("invoices.service", "down", { summary: "failed/failed, exit-code", result: "exit-code" });
    h.probes.logLines = ["boot ok", "FATAL: cannot connect"];
    h.watcher.ingest(down("invoices.service", { source: "systemd", kind: "unit", detail: "systemd: failed/failed" }));
    await h.step(WAIT);
    const [i] = open();
    expect(i!.service).toBe("invoices");
    expect(i!.tier).toBe("P2");
    expect(i!.cause).toContain("has failed");
    expect(i!.evidence.join("\n")).toContain("FATAL: cannot connect");
    expect(i!.evidence.join("\n")).not.toContain("boot ok");
    expect(i!.affected).toEqual(["invoices"]);
  });

  it("names an OOM and the host pressure", async () => {
    h = harness();
    h.brain.add("api", "P2", ["api"]);
    h.probes.set("api", "down", { oomKilled: true });
    h.probes.hostFacts = { ...h.probes.hostFacts, disks: [{ path: "/", usedPct: 96 }], oomLines: ["oom-kill: api"] };
    h.watcher.ingest(down("api"));
    await h.step(WAIT);
    expect(open()[0]!.cause).toContain("ran out of memory");
    expect(open()[0]!.cause).toContain("96 %");
  });

  it("treats a resource outside the inventory as P2 and says so", async () => {
    h = harness();
    h.probes.set("nuevo", "down");
    h.watcher.ingest(down("nuevo"));
    await h.step(WAIT);
    expect(open()[0]!.tier).toBe("P2");
    expect(open()[0]!.evidence.join("\n")).toContain("Not in the inventory");
  });

  it("still alerts when the brain is broken", async () => {
    h = harness();
    h.brain.ownerOf = async () => {
      throw new Error("db locked");
    };
    h.probes.set("api", "down");
    h.watcher.ingest(down("api"));
    await h.step(WAIT);
    expect(open()).toHaveLength(1);
  });
});

describe("mass failure", () => {
  it("groups many unrelated failures into one incident", async () => {
    h = harness();
    for (const n of ["a", "b", "c", "d", "e"]) {
      h.brain.add(n, n === "c" ? "P1" : "P3", [n]);
      h.probes.set(n, "down");
      h.watcher.ingest(down(n));
    }
    await h.step(WAIT);
    expect(open()).toHaveLength(1);
    const [i] = open();
    expect(i!.mass).toBe(true);
    expect(i!.service).toBe("server");
    expect(i!.tier).toBe("P1");
    expect(i!.cause).toContain("Many down at once");
    expect(i!.affected.sort()).toEqual(["a", "b", "c", "d", "e"]);
    expect(h.notifier.calls).toHaveLength(1);
  });

  it("keeps failures far apart as separate incidents", async () => {
    h = harness();
    h.probes.set("a", "down");
    h.probes.set("b", "down");
    h.watcher.ingest(down("a"));
    await h.step(WAIT);
    h.watcher.ingest(down("b"));
    await h.step(WAIT);
    expect(open()).toHaveLength(2);
  });

  it("adds a late failure to an open mass incident without another alert", async () => {
    h = harness();
    for (const n of ["a", "b", "c", "d"]) {
      h.probes.set(n, "down");
      h.watcher.ingest(down(n));
    }
    await h.step(WAIT);
    const before = h.notifier.messages.length + h.notifier.emails.length;
    h.probes.set("late", "down");
    h.watcher.ingest(down("late"));
    await h.step(WAIT);
    expect(open()).toHaveLength(1);
    expect(open()[0]!.affected).toContain("late");
    expect(h.notifier.messages.length + h.notifier.emails.length).toBe(before);
  });
});

describe("tunnel versus app", () => {
  const publicDown = () =>
    down("Public web", { source: "kuma", kind: "url", url: "https://app.example.com", detail: "Kuma: 530" });

  it("says the app works and the tunnel does not", async () => {
    h = harness();
    h.brain.add("app", "P2", ["Public web", "http://192.168.1.10:3000", "cloudflared-git"]);
    h.probes.set("Public web", "down");
    h.probes.reachable.set("http://192.168.1.10:3000", true);
    h.probes.tunnelFacts = [{ name: "cloudflared-git", up: false, summary: "Exited" }];
    h.watcher.ingest(publicDown());
    await h.step(WAIT);
    expect(open()).toHaveLength(1);
    expect(open()[0]!.cause).toContain("The app works, the tunnel doesn't");
    expect(open()[0]!.cause).toContain("cloudflared-git");
  });

  it("blames the app when it does not answer locally either", async () => {
    h = harness();
    h.brain.add("app", "P2", ["Public web", "http://192.168.1.10:3000"]);
    h.probes.set("Public web", "down");
    h.probes.reachable.set("http://192.168.1.10:3000", false);
    h.watcher.ingest(publicDown());
    await h.step(WAIT);
    expect(open()[0]!.cause).toContain("does not answer even locally");
  });

  it("points at DNS or Cloudflare when app and tunnels are fine", async () => {
    h = harness();
    h.brain.add("app", "P2", ["Public web", "192.168.1.10:3000"]);
    h.probes.set("Public web", "down");
    h.probes.reachable.set("192.168.1.10:3000", true);
    h.watcher.ingest(publicDown());
    await h.step(WAIT);
    expect(open()[0]!.cause).toContain("check DNS or Cloudflare");
  });

  it("judges the app by its container when it has no local URL", async () => {
    h = harness();
    h.brain.add("app", "P2", ["Public web", "app-web", "https://app.example.com"]);
    h.probes.set("Public web", "down");
    h.probes.set("app-web", "up");
    h.probes.tunnelFacts = [{ name: "eager_turing", up: false, summary: "Exited" }];
    h.watcher.ingest(publicDown());
    await h.step(WAIT);
    expect(open()[0]!.cause).toContain("The app works, the tunnel doesn't");
  });

  it("folds a fallen tunnel and the URLs behind it into one incident", async () => {
    h = harness();
    h.brain.add("tunel", "P1", ["cloudflared-git"]);
    h.brain.add("app", "P2", ["Public web", "http://192.168.1.10:3000"]);
    h.probes.set("cloudflared-git", "down");
    h.probes.set("Public web", "down");
    h.probes.reachable.set("http://192.168.1.10:3000", true);
    h.probes.tunnelFacts = [{ name: "cloudflared-git", up: false, summary: "Exited" }];
    h.watcher.ingest(down("cloudflared-git"));
    h.watcher.ingest(publicDown());
    await h.step(WAIT);
    expect(open()).toHaveLength(1);
    expect(open()[0]!.service).toBe("tunel");
    expect(open()[0]!.tier).toBe("P1");
  });

  it("reports no internet rather than a broken app", async () => {
    h = harness();
    h.brain.add("app", "P3", ["Public web", "http://192.168.1.10:3000"]);
    h.probes.set("Public web", "down");
    h.probes.reachable.set("http://192.168.1.10:3000", true);
    h.probes.wanFacts = { ok: false, detail: "no internet egress" };
    h.watcher.ingest(publicDown());
    await h.step(WAIT);
    expect(open()[0]!.service).toBe("internet");
    expect(open()[0]!.tier).toBe("P1");
    expect(open()[0]!.cause).toContain("No internet");
  });
});

describe("dependents", () => {
  const graph = () => {
    h.brain.add("app-supabase", "P1", ["app-supabase-db"]);
    h.brain.add("sr-auth", "P2", ["sr-auth"], ["app-supabase"]);
    h.brain.add("sr-api", "P2", ["sr-api"], ["sr-auth"]);
    h.brain.add("sr-web", "P3", ["sr-web"], ["sr-api"]);
  };

  it("groups dependents under the root cause", async () => {
    h = harness();
    graph();
    for (const n of ["sr-api", "app-supabase-db", "sr-auth"]) {
      h.probes.set(n, "down");
      h.watcher.ingest(down(n));
    }
    await h.step(WAIT);
    expect(open()).toHaveLength(1);
    const [i] = open();
    expect(i!.service).toBe("app-supabase");
    expect(i!.tier).toBe("P1");
    expect(i!.affected).toEqual(expect.arrayContaining(["sr-auth", "sr-api", "sr-web"]));
    expect(i!.evidence.join("\n")).toContain("Grouped under this cause");
    expect(h.notifier.calls).toHaveLength(1);
  });

  it("does not count dependents towards a mass failure", async () => {
    h = harness();
    graph();
    h.brain.add("sr-extra", "P3", ["sr-extra"], ["app-supabase"]);
    for (const n of ["sr-api", "app-supabase-db", "sr-auth", "sr-web", "sr-extra"]) {
      h.probes.set(n, "down");
      h.watcher.ingest(down(n));
    }
    await h.step(WAIT);
    expect(open()).toHaveLength(1);
    expect(open()[0]!.mass).toBe(false);
  });

  it("adds a dependent that falls later to the open incident", async () => {
    h = harness();
    graph();
    h.probes.set("app-supabase-db", "down");
    h.watcher.ingest(down("app-supabase-db"));
    await h.step(WAIT);
    h.notifier.calls.length = 0;
    h.probes.set("sr-api", "down");
    h.watcher.ingest(down("sr-api"));
    await h.step(WAIT);
    expect(open()).toHaveLength(1);
    expect(open()[0]!.resources.map((r) => r.resource)).toContain("sr-api");
    expect(h.notifier.calls).toHaveLength(0);
  });

  it("alerts again when a dependent raises the incident's level", async () => {
    h = harness();
    h.brain.add("base", "P3", ["base"]);
    h.brain.add("vault", "P3", ["vault"], ["base"]);
    h.probes.set("base", "down");
    h.watcher.ingest(down("base"));
    await h.step(WAIT);
    expect(h.notifier.calls).toHaveLength(0);
    h.brain.services.get("vault")!.tier = "P1";
    h.probes.set("vault", "down");
    h.watcher.ingest(down("vault"));
    await h.step(WAIT);
    expect(open()[0]!.tier).toBe("P1");
    expect(h.notifier.calls).toHaveLength(1);
  });

  it("merges an open dependent into a root cause that shows up later", async () => {
    h = harness();
    graph();
    h.probes.set("sr-api", "down");
    h.watcher.ingest(down("sr-api"));
    await h.step(WAIT);
    const first = open()[0]!;
    h.probes.set("app-supabase-db", "down");
    h.watcher.ingest(down("app-supabase-db"));
    await h.step(WAIT);
    expect(open()).toHaveLength(1);
    expect(open()[0]!.service).toBe("app-supabase");
    expect(h.bitacora.get(first.id)!.state).toBe("merged");
    expect(h.bitacora.get(first.id)!.mergedInto).toBe(open()[0]!.id);
    expect(open()[0]!.resources.map((r) => r.resource)).toContain("sr-api");
  });
});

describe("dedupe, cooldown and recovery", () => {
  const failed = async () => {
    h = harness();
    h.brain.add("vault", "P1", ["vaultwarden"]);
    h.probes.set("vaultwarden", "down");
    h.watcher.ingest(down("vaultwarden"));
    await h.step(WAIT);
  };

  it("does not alert twice for signals on an open incident", async () => {
    await failed();
    for (let n = 0; n < 5; n++) h.watcher.ingest(down("vaultwarden"));
    await h.step(WAIT);
    expect(open()).toHaveLength(1);
    expect(open()[0]!.occurrences).toBe(6);
    expect(h.notifier.calls).toHaveLength(1);
  });

  it("closes only after staying up for the stable time, and tells the user", async () => {
    await failed();
    h.probes.set("vaultwarden", "up");
    await h.step(30_000);
    await h.step(60_000);
    expect(open()).toHaveLength(1);
    await h.run(120_000);
    expect(open()).toHaveLength(0);
    const closed = h.bitacora.list(1)[0]!;
    expect(closed.state).toBe("closed");
    expect(h.notifier.messages.at(-1)).toContain("Resolved: vault");
    expect(h.brain.remembered).toHaveLength(1);
    expect(h.brain.remembered[0]!.name).toBe("vault");
    expect(h.brain.remembered[0]!.fact).toMatch(/^2026-10-31: /);
  });

  it("a blip during recovery restarts the stable time", async () => {
    await failed();
    h.probes.set("vaultwarden", "up");
    await h.run(90_000);
    h.probes.set("vaultwarden", "down");
    await h.step(30_000);
    h.probes.set("vaultwarden", "up");
    await h.run(90_000);
    expect(open()).toHaveLength(1);
  });

  it("does not tell about a recovery the user never heard of", async () => {
    h = harness();
    h.brain.add("it-tools", "P3", ["it-tools"]);
    h.probes.set("it-tools", "down");
    h.watcher.ingest(down("it-tools"));
    await h.step(WAIT);
    h.probes.set("it-tools", "up");
    await h.run(180_000);
    expect(open()).toHaveLength(0);
    expect(h.notifier.messages).toHaveLength(0);
  });

  it("a relapse in the cooldown reopens without calling, and warns once", async () => {
    await failed();
    const id = open()[0]!.id;
    const relapse = async () => {
      h.probes.set("vaultwarden", "up");
      await h.run(180_000);
      expect(open()).toHaveLength(0);
      h.probes.set("vaultwarden", "down");
      h.watcher.ingest(down("vaultwarden"));
      await h.step(WAIT);
    };
    await relapse();
    expect(open()[0]!.id).toBe(id);
    expect(open()[0]!.recurrences).toBe(1);
    expect(h.notifier.calls).toHaveLength(1);
    const warnings = () => h.notifier.messages.filter((m) => m.includes("went down again")).length;
    expect(warnings()).toBe(1);
    await relapse();
    expect(open()[0]!.recurrences).toBe(2);
    expect(h.notifier.calls).toHaveLength(1);
    expect(warnings()).toBe(1);
  });

  it("puts a relapsed P3 back in the digest", async () => {
    h = harness();
    h.brain.add("it-tools", "P3", ["it-tools"]);
    h.probes.set("it-tools", "down");
    h.watcher.ingest(down("it-tools"));
    await h.step(WAIT);
    h.bitacora.patch(open()[0]!.id, (i) => (i.digestPending = false));
    h.probes.set("it-tools", "up");
    await h.run(180_000);
    h.probes.set("it-tools", "down");
    h.watcher.ingest(down("it-tools"));
    await h.step(WAIT);
    expect(h.bitacora.digestPending()).toHaveLength(1);
    expect(h.notifier.messages).toHaveLength(0);
  });

  it("calls again once the cooldown has passed", async () => {
    await failed();
    h.probes.set("vaultwarden", "up");
    await h.run(180_000);
    await h.step(1_800_001);
    h.probes.set("vaultwarden", "down");
    h.watcher.ingest(down("vaultwarden"));
    await h.step(WAIT);
    expect(h.bitacora.list()).toHaveLength(2);
    expect(h.notifier.calls).toHaveLength(2);
  });

  it("closes on Kuma's own UP for a monitor nothing else can check", async () => {
    h = harness();
    h.brain.add("ts", "P2", ["TeamSpeak"]);
    h.watcher.ingest(down("TeamSpeak", { source: "kuma", kind: "external", detail: "Kuma: timeout" }));
    await h.step(WAIT);
    expect(open()).toHaveLength(1);
    await h.run(150_000);
    expect(open()).toHaveLength(1);
    h.watcher.ingest(down("TeamSpeak", { source: "kuma", kind: "external", state: "up" }));
    await h.run(150_000);
    expect(open()).toHaveLength(0);
  });

  it("Kuma's UP cancels a failure still waiting for its recheck", async () => {
    h = harness();
    h.watcher.ingest(down("TeamSpeak", { source: "kuma", kind: "external" }));
    h.watcher.ingest(down("TeamSpeak", { source: "kuma", kind: "external", state: "up" }));
    await h.step(WAIT);
    expect(h.bitacora.list()).toHaveLength(0);
  });

  it("closes when the container was removed while the incident was open", async () => {
    await failed();
    h.probes.set("vaultwarden", "gone");
    await h.run(180_000);
    expect(open()).toHaveLength(0);
  });

  it("says a removed container was removed, not that it recovered", async () => {
    await failed();
    h.probes.set("vaultwarden", "gone");
    await h.run(180_000);
    const [closed] = h.bitacora.list(1);
    expect(closed!.outcome).toBe("removed");
    expect(closed!.resolution).toContain("vaultwarden was removed");
    expect(closed!.resolution).not.toContain("Recuperado");
  });

  it("says a recovered container recovered", async () => {
    await failed();
    h.probes.set("vaultwarden", "up");
    await h.run(180_000);
    const [closed] = h.bitacora.list(1);
    expect(closed!.outcome).toBe("recovered");
    expect(closed!.resolution).toContain("Recovered on its own");
  });

  it("closes as stopped by hand when someone stops it during the incident", async () => {
    await failed();
    h.watcher.ingest(down("vaultwarden", { state: "stopped", detail: "stopped by hand (code 137)" }));
    await h.run(180_000);
    expect(open()).toHaveLength(0);
    const [closed] = h.bitacora.list(1);
    expect(closed!.outcome).toBe("stopped");
    expect(closed!.resolution).toContain("vaultwarden was stopped by hand");
  });

  it("keeps the incident open if a hand-stopped container is started and still fails", async () => {
    await failed();
    h.watcher.ingest(down("vaultwarden", { state: "stopped", detail: "stopped by hand" }));
    h.watcher.ingest(down("vaultwarden", { state: "up", detail: "contenedor arrancado" }));
    await h.run(180_000);
    expect(open()).toHaveLength(1);
  });

  it("drops a failure still waiting for its recheck when it is stopped on purpose", async () => {
    h = harness();
    h.brain.add("vault", "P1", ["vaultwarden"]);
    h.probes.set("vaultwarden", "down");
    h.watcher.ingest(down("vaultwarden", { detail: "health_status: unhealthy" }));
    h.watcher.ingest(down("vaultwarden", { state: "stopped", detail: "stopped by hand" }));
    await h.step(WAIT);
    expect(h.bitacora.list()).toHaveLength(0);
    expect(h.notifier.calls).toHaveLength(0);
    expect(h.bitacora.notes(0, "stop")).toHaveLength(1);
  });
});

describe("incident log", () => {
  it("scrubs logs before storing and exports markdown with who did what", async () => {
    h = harness();
    h.brain.add("api", "P2", ["api"]);
    h.probes.set("api", "down");
    h.probes.logLines = ["error: connect failed postgres://admin:hunter2secret@db:5432/app", "fatal: password=SuperSecreta123"];
    h.watcher.ingest(down("api"));
    await h.step(WAIT);
    const [i] = open();
    const raw = JSON.stringify(i);
    expect(raw).not.toContain("hunter2secret");
    expect(raw).not.toContain("SuperSecreta123");
    const md = readFileSync(h.bitacora.exportPath(i!), "utf8");
    expect(md).not.toContain("hunter2secret");
    expect(md).toContain("## What went down");
    expect(md).toContain("## What was seen");
    expect(md).toContain("## What was done");
    expect(md).toMatch(/vigia: incident opened/);
  });

  it("keeps open incidents across a restart of the service", async () => {
    h = harness();
    h.probes.set("api", "down");
    h.watcher.ingest(down("api"));
    await h.step(WAIT);
    h.probes.set("api", "up");
    const { Watcher } = await import("../src/detect/watcher.js");
    const restarted = new Watcher({
      bitacora: h.bitacora,
      probes: h.probes,
      brain: h.brain,
      alerts: h.dispatcher,
      clock: h.clock,
      log: { info() {}, warn() {}, error() {} },
      options: (await import("./detect-fakes.js")).OPTIONS,
    });
    for (let n = 0; n < 6; n++) {
      h.clock.advance(30_000);
      await restarted.tick();
    }
    await h.dispatcher.idle();
    expect(h.bitacora.open()).toHaveLength(0);
  });
});
