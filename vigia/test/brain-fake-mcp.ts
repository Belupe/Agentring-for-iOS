import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

interface WireEntity {
  name: string;
  entityType: string;
  observations: string[];
}

interface WireRelation {
  from: string;
  to: string;
  relationType: string;
}

/** Behaves as a real mcp-memory 5.2.1 was measured to: merge on upsert, no dedupe in add_observations, bare lists. */
export class FakeMcpMemory {
  readonly entities = new Map<string, WireEntity>();
  relations: WireRelation[] = [];
  sessions = new Set<string>();
  calls: string[] = [];
  private server: Server | undefined;

  constructor(private readonly options: { sse?: boolean; token?: string } = {}) {}

  private tool(name: string, args: Record<string, any>): unknown {
    const touching = (names: Set<string>) => this.relations.filter(({ from, to }) => names.has(from) || names.has(to));
    switch (name) {
      case "upsert_entities":
        for (const entity of args.entities as WireEntity[]) {
          const current = this.entities.get(entity.name);
          if (!current) this.entities.set(entity.name, { ...entity, observations: [...new Set(entity.observations)] });
          else current.observations = [...new Set([...current.observations, ...entity.observations])];
        }
        return {};
      case "add_observations":
        for (const { entityName, contents } of args.observations as { entityName: string; contents: string[] }[]) {
          const entity = this.entities.get(entityName);
          if (!entity) throw new Error(`Entity not found: ${entityName}`);
          entity.observations = [...entity.observations, ...contents];
        }
        return {};
      case "delete_observations":
        for (const { entityName, observations } of args.deletions as { entityName: string; observations: string[] }[]) {
          const entity = this.entities.get(entityName);
          if (entity) entity.observations = entity.observations.filter((text) => !observations.includes(text));
        }
        return {};
      case "delete_entities": {
        const names = new Set(args.entityNames as string[]);
        for (const entityName of names) this.entities.delete(entityName);
        this.relations = this.relations.filter(({ from, to }) => !names.has(from) && !names.has(to));
        return {};
      }
      case "create_relations":
        for (const relation of args.relations as WireRelation[]) {
          const same = (other: WireRelation) => JSON.stringify(other) === JSON.stringify(relation);
          if (!this.relations.some(same)) this.relations.push(relation);
        }
        return {};
      case "delete_relations": {
        const gone = (args.relations as WireRelation[]).map((relation) => JSON.stringify(relation));
        this.relations = this.relations.filter((relation) => !gone.includes(JSON.stringify(relation)));
        return {};
      }
      case "search_relations":
        return this.relations.filter(
          ({ from, to, relationType }) =>
            (!args.from || from === args.from) && (!args.to || to === args.to) && (!args.relationType || relationType === args.relationType),
        );
      case "open_nodes": {
        const names = new Set(args.names as string[]);
        return { entities: [...this.entities.values()].filter(({ name: own }) => names.has(own)), relations: touching(names) };
      }
      case "read_graph":
        return {
          entities: [...this.entities.values()].filter(({ entityType }) => !args.entityType || entityType === args.entityType),
          relations: this.relations,
        };
      case "search_nodes": {
        // Raw FTS5: a bare hyphen is a syntax error, which the real server answers with [].
        const raw = args.query as string;
        if (!raw.startsWith('"') && raw.includes("-")) return [];
        const query = raw.replaceAll('"', "").toLowerCase();
        return [...this.entities.values()].filter((entity) => [entity.name, ...entity.observations].join(" ").toLowerCase().includes(query));
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }

  async start(): Promise<string> {
    this.server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        if (this.options.token && request.headers.authorization !== `Bearer ${this.options.token}`) {
          response.writeHead(401).end();
          return;
        }
        const message = JSON.parse(body) as { id?: number; method: string; params: { name: string; arguments: Record<string, unknown> } };
        if (message.id === undefined) {
          response.writeHead(202).end();
          return;
        }
        const headers: Record<string, string> = {};
        if (message.method === "initialize") {
          const id = `session-${this.sessions.size + 1}`;
          this.sessions.add(id);
          headers["mcp-session-id"] = id;
        } else if (!this.sessions.has(request.headers["mcp-session-id"] as string)) {
          response.writeHead(404).end();
          return;
        }
        let result: unknown = {};
        if (message.method === "tools/call") {
          this.calls.push(message.params.name);
          try {
            const payload = this.tool(message.params.name, message.params.arguments);
            result = { content: [{ type: "text", text: JSON.stringify(payload) }] };
          } catch (error) {
            result = { isError: true, content: [{ type: "text", text: String(error) }] };
          }
        }
        const reply = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
        if (this.options.sse) {
          response.writeHead(200, { ...headers, "content-type": "text/event-stream" });
          response.end(`event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\nevent: message\ndata: ${reply}\n\n`);
        } else {
          response.writeHead(200, { ...headers, "content-type": "application/json" });
          response.end(reply);
        }
      });
    });
    await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/mcp`;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise((resolve) => this.server?.close(resolve));
  }
}
