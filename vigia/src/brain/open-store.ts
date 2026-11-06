import { readFileSync } from "node:fs";
import { McpMemoryStore } from "./mcp-memory-store.js";
import { SqliteGraphStore } from "./sqlite-store.js";
import type { GraphStore } from "./store.js";

export interface StoreChoice {
  /** SQLite file, or `:memory:`. */
  db: string;
  /** When set, mcp-memory's Streamable HTTP endpoint is used instead of `db`. */
  mcpUrl?: string | undefined;
  mcpToken?: string | undefined;
}

/** Inline value first. An unreadable file throws: connecting without the token would only hide the problem. */
export function mcpTokenFrom(env: NodeJS.ProcessEnv): string | undefined {
  if (env.CEREBRO_MCP_TOKEN) return env.CEREBRO_MCP_TOKEN;
  const file = env.CEREBRO_MCP_TOKEN_FILE;
  return file ? readFileSync(file, "utf8").trim() : undefined;
}

/** The only place that picks a storage implementation. */
export function openStore({ db, mcpUrl, mcpToken }: StoreChoice): GraphStore {
  return mcpUrl ? new McpMemoryStore(mcpUrl, mcpToken) : new SqliteGraphStore(db);
}
