#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { ServiceInfo } from "../contracts.js";
import { GraphBrain } from "./brain.js";
import { applyCollected } from "./collect/apply.js";
import { m } from "../i18n/index.js";
import { loadRepairPolicy } from "../repair/policy.js";
import { buildGraph, layoutOf } from "./collect/build.js";
import { collectLocal } from "./collect/local.js";
import { renderReview } from "./collect/review.js";
import type { ExternalInventory, LocalInventory, RawInventory, Rules } from "./collect/types.js";
import { applyEdit, parseNodeType, parseRelationType, type NodeEdit } from "./edit.js";
import { factsOf } from "./facts.js";
import { exportSnapshot, importSnapshot, readSnapshot, writeSnapshot, type Snapshot } from "./snapshot.js";
import { toWireGraph } from "./mcp-memory-store.js";
import { mcpTokenFrom, openStore } from "./open-store.js";
import type { NodeType, RelationType } from "./store.js";

const ROOT = process.env.CEREBRO_DIR ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../../cerebro");

const OPTIONS = {
  type: { type: "string" },
  tier: { type: "string" },
  kind: { type: "string" },
  owner: { type: "string" },
  check: { type: "string" },
  restart: { type: "string" },
  repo: { type: "string" },
  status: { type: "string" },
  note: { type: "string", multiple: true },
  "runs-on": { type: "string", multiple: true },
  "depends-on": { type: "string", multiple: true },
  "part-of": { type: "string", multiple: true },
  "exposed-by": { type: "string", multiple: true },
  "stores-in": { type: "string", multiple: true },
  inferred: { type: "boolean" },
  evidence: { type: "string" },
  db: { type: "string" },
  mcp: { type: "string" },
  local: { type: "boolean" },
  help: { type: "boolean" },
} as const;

type Parsed = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];

const RELATION_FLAGS: [keyof Parsed, RelationType][] = [
  ["runs-on", "runs_on"],
  ["depends-on", "depends_on"],
  ["part-of", "part_of"],
  ["exposed-by", "exposed_by"],
  ["stores-in", "stores_data_in"],
];

/** Facts a service should have; the CLI warns so a new project isn't left half-registered. */
const REQUIRED_SERVICE_FACTS = ["tier", "owner_project", "check", "restart"] as const;

function editFrom(values: Parsed): NodeEdit {
  const edit: NodeEdit = {};
  if (values.tier !== undefined) edit.tier = values.tier;
  if (values.kind !== undefined) edit.kind = values.kind;
  if (values.owner !== undefined) edit.owner_project = values.owner;
  if (values.check !== undefined) edit.check = values.check;
  if (values.restart !== undefined) edit.restart = values.restart;
  if (values.repo !== undefined) edit.repo_path = values.repo;
  if (values.status !== undefined) edit.status = values.status;
  if (values.note !== undefined) edit.notes = values.note;
  return edit;
}

async function linkAll(brain: GraphBrain, name: string, values: Parsed): Promise<void> {
  const inferred = values.inferred === true;
  const evidence = values.evidence ?? (inferred ? m().cli.guessEvidence : m().cli.cliEvidence);
  for (const [flag, type] of RELATION_FLAGS) {
    for (const target of (values[flag] as string[] | undefined) ?? []) {
      const to = (await brain.resolve(target)) ?? target;
      await brain.link({ from: name, to, type, inferred, evidence, source: "manual" });
      if (type === "stores_data_in") {
        const owner = await brain.ownerOf(to);
        if (owner) await brain.link({ from: name, to: owner.name, type: "depends_on", inferred, evidence, source: "manual" });
      }
    }
  }
}

async function warnMissing(brain: GraphBrain, name: string): Promise<void> {
  const entity = await brain.store.getEntity(name);
  if (entity?.type !== "service") return;
  const facts = factsOf(entity.observations);
  const missing = REQUIRED_SERVICE_FACTS.filter((key) => facts[key] === undefined);
  if (missing.length > 0) console.error(m().cli.missingFacts(name, missing.join(", ")));
}

function printInfo(info: ServiceInfo): void {
  console.log(`  ${info.tier}  ${info.name}  (${info.kind})`);
}

async function show(brain: GraphBrain, name: string): Promise<void> {
  const node = await brain.describe(name);
  const t = m().cli;
  if (!node) throw new Error(t.unknownNode(name));
  console.log(`${node.name} [${node.type}]`);
  for (const [key, value] of Object.entries(node.facts)) console.log(`  ${key}: ${value}`);
  for (const note of node.notes) console.log(`  ${t.note}: ${note}`);
  for (const { to, type, inferred } of node.outgoing) console.log(`  -> ${type} ${to}${inferred ? ` (${t.inferred})` : ""}`);
  for (const { from, type, inferred } of node.incoming) console.log(`  <- ${type} ${from}${inferred ? ` (${t.inferred})` : ""}`);
  const owner = node.type === "service" ? undefined : await brain.ownerOf(node.name);
  if (owner) console.log(`  ${t.owner}: ${owner.name} (${owner.tier})`);
}

/** Your own rules.json (git-ignored); the tracked example only when you haven't written one yet. */
async function readRules(): Promise<string> {
  try {
    return await readFile(join(ROOT, "rules.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    console.error(m().cli.noRules);
    return readFile(join(ROOT, "rules.example.json"), "utf8");
  }
}

async function loadRaw(local: boolean, rules: Rules): Promise<RawInventory> {
  const external = JSON.parse(await readFile(join(ROOT, "raw/external.json"), "utf8")) as ExternalInventory;
  if (local) return { collectedAt: new Date().toISOString().slice(0, 10), ...external, ...(await collectLocal(rules.extraUnits, loadRepairPolicy().projectsDir)) };
  const host = JSON.parse(await readFile(join(ROOT, "raw/local.json"), "utf8")) as LocalInventory & { collectedAt: string };
  return { ...external, ...host };
}

async function writeOutputs(snapshot: Snapshot): Promise<void> {
  await writeSnapshot(join(ROOT, "snapshot"), snapshot);
  await writeFile(join(ROOT, "REVISION.md"), renderReview(snapshot));
  await mkdir(join(ROOT, "export"), { recursive: true });
  const wire = toWireGraph(snapshot.entities, snapshot.relations);
  await writeFile(join(ROOT, "export/mcp-memory.json"), `${JSON.stringify(wire, null, 1)}\n`);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ options: OPTIONS, allowPositionals: true });
  const [command, ...args] = positionals;
  const t = m().cli;
  if (!command || values.help) {
    console.log(t.usage);
    return;
  }

  const snapshotDir = join(ROOT, "snapshot");
  const live = values.db !== undefined || values.mcp !== undefined;
  const store = openStore({ db: values.db ?? ":memory:", mcpUrl: values.mcp, mcpToken: mcpTokenFrom(process.env) });
  const brain = new GraphBrain(store);
  const transfer = command === "import" || command === "export";
  if (!live && !transfer) {
    await importSnapshot(brain, await readSnapshot(snapshotDir).catch(() => ({ entities: [], relations: [] })));
  }

  let changed = false;
  const name = args[0];
  switch (command) {
    case "add": {
      if (!name) throw new Error(t.usageOf("add", "<name> --type <type>"));
      if (await store.getEntity(name)) throw new Error(t.alreadyExists(name));
      const type: NodeType = parseNodeType(values.type);
      await brain.upsertNode(name, type);
      if (type === "service" && values.tier === undefined) {
        await brain.setFact(name, "tier", "P2", "manual");
        await brain.setFact(name, "tier_source", "proposed", "manual");
      }
      await applyEdit(brain, name, editFrom(values));
      await linkAll(brain, name, values);
      await warnMissing(brain, name);
      changed = true;
      break;
    }
    case "update": {
      if (!name || !(await store.getEntity(name))) throw new Error(t.unknownNode(name ?? ""));
      await applyEdit(brain, name, editFrom(values));
      await linkAll(brain, name, values);
      changed = true;
      break;
    }
    case "remove":
      if (!name || !(await brain.remove(name))) throw new Error(t.unknownNode(name ?? ""));
      changed = true;
      break;
    case "show":
      if (!name) throw new Error(t.usageOf("show", "<name>"));
      await show(brain, name);
      break;
    case "impact": {
      if (!name) throw new Error(t.usageOf("impact", "<name>"));
      const owner = await brain.ownerOf(name);
      if (!owner) throw new Error(t.unknownNode(name));
      const affected = await brain.impactOf(name);
      console.log(t.impact(owner.name, owner.tier, affected.length));
      affected.forEach(printInfo);
      break;
    }
    case "search":
      if (args.length === 0) throw new Error(t.usageOf("search", "<text>"));
      for (const node of await brain.searchNodes(args.join(" "))) console.log(`  ${node.type}  ${node.name}`);
      break;
    case "path": {
      const steps = args[0] && args[1] ? await brain.path(args[0], args[1]) : undefined;
      if (!steps) throw new Error(t.noPath);
      for (const { from, type, to, inferred } of steps) console.log(`  ${from} -[${type}${inferred ? `, ${t.inferred}` : ""}]-> ${to}`);
      break;
    }
    case "link":
    case "unlink": {
      const [from, relation, to] = args;
      if (!from || !relation || !to) throw new Error(t.usageOf(command, "<from> <type> <to>"));
      const type = parseRelationType(relation);
      if (command === "unlink") {
        if (!(await brain.unlink(from, to, type))) throw new Error(t.noRelation);
      } else {
        await brain.link({
          from,
          to,
          type,
          inferred: values.inferred === true,
          evidence: values.evidence ?? t.cliEvidence,
          source: "manual",
        });
      }
      changed = true;
      break;
    }
    case "review":
      await writeFile(join(ROOT, "REVISION.md"), renderReview(await exportSnapshot(store)));
      break;
    case "collect": {
      const rules = JSON.parse(await readRules()) as Rules;
      const raw = await loadRaw(values.local === true, rules);
      await applyCollected(brain, buildGraph(raw, rules, layoutOf(raw, rules, process.env.VIGIA_HOST_NAME)), raw.collectedAt);
      changed = true;
      break;
    }
    case "export":
      if (!live) throw new Error(t.needsStore("export"));
      await writeOutputs(await exportSnapshot(store));
      break;
    case "import":
      if (!live) throw new Error(t.needsStore("import"));
      await importSnapshot(brain, await readSnapshot(snapshotDir), values.mcp ? "merge" : "replace");
      break;
    default:
      throw new Error(`${t.unknownCommand(command)}\n\n${t.usage}`);
  }

  if (changed && !live) {
    await writeOutputs(await exportSnapshot(store));
  }
  await store.close();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
