import { describe, expect, it } from "vitest";
import { GraphBrain } from "../src/brain/brain.js";
import { applyCollected } from "../src/brain/collect/apply.js";
import { buildGraph, type Collected } from "../src/brain/collect/build.js";
import { collectContainers, collectUnits, envNamesIn, type Exec } from "../src/brain/collect/local.js";
import { applyEdit } from "../src/brain/edit.js";
import { findSecret } from "../src/brain/secrets.js";
import { SqliteGraphStore } from "../src/brain/sqlite-store.js";

async function brainFrom(collected: Collected): Promise<GraphBrain> {
  const brain = new GraphBrain(new SqliteGraphStore(":memory:"));
  await applyCollected(brain, collected, "2026-10-31");
  return brain;
}

const SECRET = "s3cr3t-value-never-stored";

describe("local collection", () => {
  const inspect = [
    {
      Name: "/app",
      State: { Status: "running", Health: { Status: "healthy" } },
      Config: {
        Image: "ghcr.io/x/app:1@sha256:abc",
        Cmd: ["tunnel", "run", "--token", SECRET],
        Env: [`DATABASE_URL=postgres://u:${SECRET}@db/x`, `API_TOKEN=${SECRET}`, "PATH=/usr/bin"],
        Labels: {
          "com.docker.compose.project": "demo-abc123",
          "com.docker.compose.service": "app",
          "com.docker.compose.depends_on": "db:service_healthy:false,cache:service_started:false",
          "traefik.http.middlewares.auth.basicauth.users": `admin:${SECRET}`,
        },
      },
      HostConfig: { RestartPolicy: { Name: "always" } },
      NetworkSettings: { Networks: { net: {} }, Ports: { "80/tcp": [{ HostIp: "192.168.1.10", HostPort: "8080" }, { HostIp: "::", HostPort: "8080" }] } },
      Mounts: [{ Source: "/home/agentring/app", Destination: "/data" }, { Name: "a".repeat(64), Destination: "/anon" }],
    },
  ];
  const exec: Exec = async (command, args) => {
    if (command === "docker" && args[0] === "ps") return "abc\n";
    if (command === "docker") return JSON.stringify(inspect);
    throw new Error(`Unexpected ${command}`);
  };

  it("keeps env names and drops every value, the command line and foreign labels", async () => {
    const containers = await collectContainers(exec);
    expect(JSON.stringify(containers)).not.toContain(SECRET);
    expect(containers[0]).toMatchObject({
      name: "app",
      image: "ghcr.io/x/app:1",
      health: "healthy",
      composeDependsOn: ["db", "cache"],
      ports: ["192.168.1.10:8080->80/tcp"],
      mounts: ["/home/agentring/app>/data"],
      envNames: ["DATABASE_URL"],
    });
  });

  it("reads only variable names from a .env file", () => {
    expect(envNamesIn(`DATABASE_URL=${SECRET}\nexport OIDC_CLIENT_SECRET=${SECRET}\n# X=1\nFOO=bar\n`)).toEqual(["DATABASE_URL", "OIDC_CLIENT_SECRET"]);
  });

  it("keeps custom units and the extras, with dependencies and env names", async () => {
    const systemctl: Exec = async (_command, args) => {
      if (args[0] === "list-unit-files") return "mine.service enabled enabled\ncron.service enabled enabled\ngetty@.service static -\n";
      const fragment = args[1] === "mine.service" ? "/etc/systemd/system/mine.service" : "/usr/lib/systemd/system/x.service";
      return `Id=${args[1]}\nActiveState=active\nSubState=running\nUnitFileState=enabled\nWorkingDirectory=/home/agentring/mine\nRequires=postgresql.service -.mount\nAfter=docker.service sysinit.target\nFragmentPath=${fragment}\n`;
    };
    const units = await collectUnits(systemctl, async () => `DATABASE_URL=${SECRET}\n`, ["docker.service"]);
    expect(units.map(({ name }) => name)).toEqual(["mine.service", "docker.service"]);
    expect(units[0]).toMatchObject({ requires: ["postgresql.service"], after: ["docker.service"], envNames: ["DATABASE_URL"] });
    expect(JSON.stringify(units)).not.toContain(SECRET);
  });
});

describe("refresh", () => {
  const base: Collected = {
    nodes: [
      { name: "a", type: "service", facts: { tier: "P2", tier_source: "proposed", restart: "old", ports: "1" }, notes: [] },
      { name: "b", type: "service", facts: { tier: "P2", tier_source: "proposed" }, notes: [] },
    ],
    relations: [{ from: "a", to: "b", type: "depends_on", inferred: true, evidence: "guess" }],
  };

  it("keeps what a person set, marks what vanished and drops stale facts", async () => {
    const brain = await brainFrom(base);
    await applyEdit(brain, "a", { tier: "P1", restart: "new" });
    await brain.link({ from: "b", to: "a", type: "depends_on", inferred: false, source: "manual" });
    const next: Collected = {
      nodes: [{ name: "a", type: "service", facts: { tier: "P2", tier_source: "proposed", restart: "old" }, notes: [] }],
      relations: [],
    };
    await applyCollected(brain, next, "2026-11-01");
    const a = await brain.describe("a");
    expect(a?.facts).toMatchObject({ tier: "P1", tier_source: "user", restart: "new" });
    expect(a?.facts.ports).toBeUndefined();
    expect((await brain.describe("b"))?.facts.status).toBe("gone");
    expect((await brain.store.relations({ from: "a", to: "b" }))).toEqual([]);
    expect((await brain.store.relations({ from: "b", to: "a" }))).toHaveLength(1);
  });

  it("drops a collector note that no longer applies, keeping manual ones", async () => {
    const withNote: Collected = { ...base, nodes: [{ ...base.nodes[0]!, notes: ["Revisar: dudoso"] }, base.nodes[1]!] };
    const brain = await brainFrom(withNote);
    await brain.addNote("a", "escrita a mano", "manual");
    await applyCollected(brain, { ...base, nodes: [{ ...base.nodes[0]!, notes: ["Decidido"] }, base.nodes[1]!] }, "2026-11-01");
    expect((await brain.service("a"))?.notes.sort()).toEqual(["Decidido", "escrita a mano"]);
  });

  it("changes nothing when nothing changed", async () => {
    const brain = await brainFrom(base);
    const before = await brain.store.listEntities();
    await applyCollected(brain, base, "2026-12-01");
    expect(await brain.store.listEntities()).toEqual(before);
  });
});
