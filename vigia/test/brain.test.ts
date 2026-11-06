import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { GraphBrain } from "../src/brain/brain.js";
import { decodeObservation, encodeObservation, McpMemoryStore, toWireGraph } from "../src/brain/mcp-memory-store.js";
import { SecretRejected, findSecret } from "../src/brain/secrets.js";
import { exportSnapshot, importSnapshot } from "../src/brain/snapshot.js";
import { SqliteGraphStore } from "../src/brain/sqlite-store.js";
import type { GraphStore, NodeType, Relation, RelationType } from "../src/brain/store.js";
import { FakeMcpMemory } from "./brain-fake-mcp.js";

const FIXED_DAY = new Date("2026-10-31T10:00:00Z");

async function seed(brain: GraphBrain): Promise<void> {
  const nodes: [string, NodeType][] = [
    ["server", "vm"],
    ["proxmox", "host"],
    ["docker", "service"],
    ["sr-db", "service"],
    ["sr-rest", "service"],
    ["sr-gateway", "service"],
    ["web-app", "service"],
    ["other-app", "service"],
    ["container:sr-db", "container"],
    ["unit:web-app.service", "systemd_unit"],
    ["db:sr-db", "database"],
    ["https://app.example.com", "url"],
    ["dns:app.example.com", "dns_record"],
  ];
  for (const [name, type] of nodes) await brain.upsertNode(name, type);
  await brain.setFact("sr-db", "tier", "P1", "collector");
  await brain.setFact("web-app", "tier", "P3", "collector");
  await brain.addNote("web-app", "Serves the public examples site", "manual");
  const edges: [string, string, RelationType, boolean?][] = [
    ["server", "proxmox", "runs_on"],
    ["docker", "server", "runs_on"],
    ["sr-db", "docker", "runs_on"],
    ["sr-rest", "sr-db", "depends_on"],
    ["sr-gateway", "sr-rest", "depends_on"],
    ["web-app", "sr-gateway", "depends_on", true],
    ["other-app", "docker", "runs_on"],
    ["container:sr-db", "sr-db", "part_of"],
    ["unit:web-app.service", "web-app", "part_of"],
    ["db:sr-db", "sr-db", "part_of"],
    ["web-app", "https://app.example.com", "exposed_by"],
    ["https://app.example.com", "dns:app.example.com", "exposed_by"],
  ];
  for (const [from, to, type, inferred] of edges) {
    await brain.link({ from, to, type, inferred: inferred === true, evidence: "test", source: "collector" });
  }
}

describe.each(["sqlite", "sqlite without fts", "mcp-memory", "mcp-memory over sse"])("Brain on %s", (backend) => {
  let store: GraphStore;
  let brain: GraphBrain;
  let fake: FakeMcpMemory | undefined;

  beforeEach(async () => {
    if (backend.startsWith("mcp-memory")) {
      fake = new FakeMcpMemory({ sse: backend.endsWith("sse") });
      store = new McpMemoryStore(await fake.start(), undefined);
    } else {
      store = new SqliteGraphStore(":memory:", { fts: backend === "sqlite" });
    }
    brain = new GraphBrain(store, () => FIXED_DAY);
    await seed(brain);
  });

  afterEach(async () => {
    await store.close();
    await fake?.stop();
  });

  it("finds a service with its resources, dependencies and notes", async () => {
    const info = await brain.service("web-app");
    expect(info?.tier).toBe("P3");
    expect(info?.resources).toEqual(["web-app.service", "https://app.example.com"]);
    expect(info?.dependsOn).toEqual(["sr-gateway"]);
    expect(info?.notes).toEqual(["Serves the public examples site"]);
    expect(await brain.service("container:sr-db")).toBeUndefined();
    expect(await brain.service("nope")).toBeUndefined();
  });

  it("finds the owner of a container, unit, URL or hostname", async () => {
    expect((await brain.ownerOf("sr-db"))?.name).toBe("sr-db");
    expect((await brain.ownerOf("web-app.service"))?.name).toBe("web-app");
    expect((await brain.ownerOf("https://app.example.com/login?x=1"))?.name).toBe("web-app");
    expect((await brain.ownerOf("app.example.com"))?.name).toBe("web-app");
    expect((await brain.ownerOf("dns:app.example.com"))?.name).toBe("web-app");
    expect(await brain.ownerOf("nothing-here")).toBeUndefined();
  });

  it("finds the owner of a LAN address with a path, by its origin", async () => {
    await brain.upsertNode("http://10.0.0.1:8430", "url");
    await brain.link({ from: "web-app", to: "http://10.0.0.1:8430", type: "exposed_by", inferred: false, evidence: "manual", source: "manual" });
    expect((await brain.ownerOf("http://10.0.0.1:8430/functions/v1/health?check=bd"))?.name).toBe("web-app");
  });

  it("walks depends_on backwards only, transitively", async () => {
    const names = (await brain.impactOf("sr-db")).map(({ name }) => name);
    expect(names.sort()).toEqual(["sr-gateway", "sr-rest", "web-app"]);
    expect(await brain.impactOf("web-app")).toEqual([]);
  });

  it("carries what runs on a dead host, tier first", async () => {
    const affected = await brain.impactOf("proxmox");
    expect(affected.map(({ name }) => name)).toContain("other-app");
    expect(affected[0]?.name).toBe("sr-db");
  });

  it("resolves impact from a resource", async () => {
    expect((await brain.impactOf("sr-db")).length).toBe((await brain.impactOf("container:sr-db")).length);
  });

  it("searches names and observations, mapping hits to their service", async () => {
    expect((await brain.search("examples")).map(({ name }) => name)).toEqual(["web-app"]);
    expect((await brain.searchNodes("nothing-matches-this")).length).toBe(0);
  });

  it("remembers dated incidents on the owning service", async () => {
    await brain.remember("container:sr-db", "incident inc-1: disco lleno");
    const entity = await store.getEntity("sr-db");
    expect(entity?.observations.at(-1)).toEqual({ text: "incident inc-1: disco lleno", at: "2026-10-31", source: "incident" });
    expect((await brain.service("sr-db"))?.notes).toEqual(["incident inc-1: disco lleno"]);
    await expect(brain.remember("ghost", "x")).rejects.toThrow("Unknown node");
  });

  it("refuses secrets in every write path", async () => {
    await expect(brain.remember("sr-db", "POSTGRES_PASSWORD=hunter2hunter2")).rejects.toBeInstanceOf(SecretRejected);
    await expect(brain.addNote("sr-db", "postgres://app:s3cret@db:5432/x", "manual")).rejects.toBeInstanceOf(SecretRejected);
    await expect(brain.setFact("sr-db", "check", "curl -H 'token: abcdef123456'", "manual")).rejects.toBeInstanceOf(SecretRejected);
    await expect(brain.upsertNode("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abc", "service")).rejects.toBeInstanceOf(SecretRejected);
  });

  it("finds a path between nodes and reports its steps", async () => {
    const steps = await brain.path("sr-db", "app.example.com");
    expect(steps?.at(-1)).toMatchObject({ from: "web-app", to: "https://app.example.com" });
    expect(steps?.some(({ inferred }) => inferred)).toBe(true);
    expect(await brain.path("sr-db", "sr-db")).toEqual([]);
  });

  it("keeps a single current value per fact, and its date when unchanged", async () => {
    await brain.setFact("sr-db", "status", "running", "collector", "2026-01-01");
    await brain.setFact("sr-db", "status", "running", "collector", "2026-02-02");
    await brain.setFact("sr-db", "tier", "P2", "manual");
    const entity = await store.getEntity("sr-db");
    expect(entity?.observations.filter(({ text }) => text.startsWith("status: "))).toEqual([
      { text: "status: running", at: "2026-01-01", source: "collector" },
    ]);
    expect((await brain.service("sr-db"))?.tier).toBe("P2");
  });

  it("removes a node with its relations", async () => {
    expect(await brain.remove("sr-rest")).toBe(true);
    expect(await brain.remove("sr-rest")).toBe(false);
    expect(await store.relations({ to: "sr-rest" })).toEqual([]);
    expect(await store.relations({ from: "sr-rest" })).toEqual([]);
  });

  it("keeps inferred, evidence and source on relations", async () => {
    const [relation] = await store.relations({ from: "web-app", to: "sr-gateway" });
    expect(relation).toEqual({ from: "web-app", to: "sr-gateway", type: "depends_on", inferred: true, evidence: "test", source: "collector" });
    await brain.link({ from: "web-app", to: "sr-gateway", type: "depends_on", inferred: false, source: "manual" });
    const [replaced] = await store.relations({ from: "web-app", to: "sr-gateway" });
    expect(replaced).toEqual({ from: "web-app", to: "sr-gateway", type: "depends_on", inferred: false, source: "manual" });
    expect(await brain.unlink("web-app", "sr-gateway", "depends_on")).toBe(true);
    expect(await brain.unlink("web-app", "sr-gateway", "depends_on")).toBe(false);
  });

  it("round-trips through the neutral snapshot", async () => {
    await brain.remember("sr-db", "incident inc-2: reinicio");
    const snapshot = await exportSnapshot(store);
    const fresh = new SqliteGraphStore(":memory:");
    await importSnapshot(new GraphBrain(fresh), snapshot);
    expect(await exportSnapshot(fresh)).toEqual(snapshot);
    await fresh.close();
  });
});

describe("snapshot import modes", () => {
  it("replace drops the rest but keeps incidents; merge only adds", async () => {
    const store = new SqliteGraphStore(":memory:");
    const brain = new GraphBrain(store, () => FIXED_DAY);
    await seed(brain);
    await brain.remember("sr-db", "incident inc-3: corte");
    const snapshot = { entities: [{ name: "sr-db", type: "service" as const, observations: [] }], relations: [] as Relation[] };

    await importSnapshot(brain, snapshot, "merge");
    expect(await store.getEntity("web-app")).toBeDefined();

    await importSnapshot(brain, snapshot, "replace");
    expect((await store.listEntities()).map(({ name }) => name)).toEqual(["sr-db"]);
    expect((await store.getEntity("sr-db"))?.observations.map(({ text }) => text)).toEqual(["incident inc-3: corte"]);
    await store.close();
  });
});

describe("mcp-memory adapter", () => {
  let fake: FakeMcpMemory;
  let url: string;

  beforeEach(async () => {
    fake = new FakeMcpMemory({ token: "good" });
    url = await fake.start();
  });

  afterEach(() => fake.stop());

  it("leaves readable facts in the plain graph and reads what Claude writes directly", async () => {
    const store = new McpMemoryStore(url, "good");
    const brain = new GraphBrain(store, () => FIXED_DAY);
    await brain.upsertNode("a", "service");
    await brain.upsertNode("b", "service");
    await brain.setFact("a", "tier", "P1", "manual");
    await brain.link({ from: "a", to: "b", type: "depends_on", inferred: true, evidence: "env name", source: "collector" });
    expect(fake.entities.get("a")?.observations[0]).toBe("[2026-10-31 manual] tier: P1");
    expect(fake.relations).toEqual([{ from: "a", to: "b", relationType: "depends_on" }]);

    fake.entities.get("b")?.observations.push("tier: P3");
    fake.relations.push({ from: "b", to: "a", relationType: "part_of" });
    expect((await brain.service("b"))?.tier).toBe("P3");
    expect(await store.relations({ from: "b" })).toEqual([{ from: "b", to: "a", type: "part_of", inferred: false, source: "manual" }]);
    expect((await store.getEntity("a"))?.observations.map(({ text }) => text)).toEqual(["tier: P1"]);
  });

  it("walks its own direction: the reverse edge doesn't count as impact", async () => {
    const brain = new GraphBrain(new McpMemoryStore(url, "good"));
    for (const name of ["app", "db"]) await brain.upsertNode(name, "service");
    await brain.link({ from: "app", to: "db", type: "depends_on", inferred: false, source: "manual" });
    expect((await brain.impactOf("db")).map(({ name }) => name)).toEqual(["app"]);
    expect(await brain.impactOf("app")).toEqual([]);
    expect(fake.calls).not.toContain("get_neighbors");
  });

  it("splits a bulk load to respect the per-request limit", async () => {
    const store = new McpMemoryStore(url, "good");
    const observations = Array.from({ length: 2 }, (_, index) => ({ text: `note: ${index}`, at: "2026-10-31", source: "manual" as const }));
    const entities = Array.from({ length: 1500 }, (_, index) => ({ name: `n${index}`, type: "service" as const, observations }));
    await store.load(entities, []);
    expect(fake.entities.size).toBe(1500);
    expect(fake.calls.filter((call) => call === "upsert_entities").length).toBe(3);
  });

  it("recovers from a lost session and reports bad tokens", async () => {
    const store = new McpMemoryStore(url, "good");
    await store.upsertEntity("a", "service");
    fake.sessions.clear();
    expect((await store.getEntity("a"))?.name).toBe("a");
    await expect(new McpMemoryStore(url, "bad").getEntity("a")).rejects.toThrow("HTTP 401");
  });

  it("refuses to retype, which mcp-memory can't do", async () => {
    const store = new McpMemoryStore(url, "good");
    await store.upsertEntity("a", "service");
    await expect(store.upsertEntity("a", "host")).rejects.toThrow("can't retype");
  });

  it("encodes the file for its own tools, hiding nothing a reader needs", () => {
    const observation = { text: "tier: P1", at: "2026-10-31", source: "collector" as const };
    expect(decodeObservation(encodeObservation(observation))).toEqual(observation);
    const wire = toWireGraph(
      [{ name: "a", type: "service", observations: [observation] }],
      [{ from: "a", to: "b", type: "depends_on", inferred: true, source: "collector" }],
    );
    expect(wire.entities[0]?.entityType).toBe("service");
    expect(wire.entities[0]?.observations[1]).toContain('"inferred":true');
    expect(wire.relations).toEqual([{ from: "a", to: "b", relationType: "depends_on" }]);
  });
});

describe("secret detection", () => {
  it("allows naming variables and normal facts", () => {
    for (const text of [
      "env name POSTGRES_PASSWORD + red compartida",
      "AUTHELIA_STORAGE_POSTGRES_PASSWORD_FILE",
      "Tunnel 2cb6c1ca-fb70-49b9-b662-4edf1f96255f.",
      "repo_path: /etc/dokploy/compose/administracion-ssh-reverse-proxy-aiiqlm/code",
      "check: sudo docker inspect -f '{{.State.Status}}' grafana",
    ]) {
      expect(findSecret(text)).toBeUndefined();
    }
  });

  it("catches values", () => {
    for (const text of ["ghp_abcdefghijklmnopqrstuvwxyz", "api_key: 12345678", "-----BEGIN RSA PRIVATE KEY-----", `blob ${"aB3".repeat(20)}`]) {
      expect(findSecret(text)).toBeDefined();
    }
  });
});
