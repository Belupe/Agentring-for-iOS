import type { GraphBrain } from "../brain/brain.js";
import type { Observation } from "../brain/store.js";
import { buildPolicy } from "./policy.js";

export interface ProjectFacts {
  root: string | undefined;
  editable: string[];
}

export interface GraphFacts {
  project(service: string): Promise<ProjectFacts>;
  search(text: string): Promise<unknown>;
  read(names: string[]): Promise<unknown>;
}

const latest = (observations: Observation[], key: string, sources: ReadonlySet<string>): string | undefined =>
  observations
    .filter((o) => sources.has(o.source) && o.text.startsWith(`${key}: `))
    .at(-1)
    ?.text.slice(key.length + 2);

/** Written by the collector or by hand. Never `incident`: that text comes from a repair. */
const COLLECTED = new Set(["collector", "manual"]);
/** A list of what may be changed unattended is a decision, and a collector doesn't make those. */
const BY_HAND = new Set(["manual"]);

/** Used with CEREBRO_ENABLED=false: no project root, so no file is in reach. */
export const NO_GRAPH: GraphFacts = {
  project: async () => ({ root: undefined, editable: [] }),
  search: async () => [],
  read: async (names) => names.map((name) => ({ name, unknown: true })),
};

/** Read-only view of the Cerebro for repairs, through the same graph the Brain uses. */
export class BrainGraph implements GraphFacts {
  constructor(
    private readonly open: () => Promise<GraphBrain>,
    private readonly projectsDir = buildPolicy().projectsDir,
  ) {}

  async project(service: string): Promise<ProjectFacts> {
    const entity = await (await this.open()).store.getEntity(service);
    const observations = entity?.observations ?? [];
    const root = latest(observations, "repo_path", COLLECTED)?.trim().replace(/\/+$/, "");
    const editable = (latest(observations, "editable_files", BY_HAND) ?? "").split(",").map((f) => f.trim()).filter(Boolean);
    // A root of /etc or of the projects directory itself would put everything in scope.
    const tooWide = !root || root.split("/").length < 4 || `${this.projectsDir}/`.startsWith(`${root}/`);
    return { root: tooWide ? undefined : root, editable };
  }

  async search(text: string): Promise<unknown> {
    return (await this.open()).searchNodes(text);
  }

  async read(names: string[]): Promise<unknown> {
    const brain = await this.open();
    return Promise.all(names.map(async (name) => (await brain.describe(name)) ?? { name, unknown: true }));
  }
}
