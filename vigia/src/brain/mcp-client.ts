const PROTOCOL_VERSION = "2025-03-26";

interface RpcResponse {
  id?: number;
  result?: unknown;
  error?: { message: string };
}

interface ToolResult {
  content?: { type: string; text?: string }[];
  structuredContent?: unknown;
  isError?: boolean;
}

/** Just enough of the MCP Streamable HTTP client side to call tools: no dependency needed. */
export class McpClient {
  private sessionId: string | undefined;
  private initialized = false;
  private nextId = 1;

  constructor(
    private readonly url: string,
    private readonly token: string | undefined,
  ) {}

  private async post(body: object): Promise<Response> {
    return fetch(this.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  private static async readResponse(response: Response, id: number): Promise<RpcResponse> {
    const body = await response.text();
    if (!(response.headers.get("content-type") ?? "").includes("text/event-stream")) return JSON.parse(body) as RpcResponse;
    // A stream can carry notifications before the answer, so match on the request id.
    for (const event of body.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
      if (data) {
        const message = JSON.parse(data) as RpcResponse;
        if (message.id === id) return message;
      }
    }
    throw new Error("MCP stream ended without an answer");
  }

  private async request(method: string, params: object, retry = true): Promise<unknown> {
    const id = this.nextId++;
    const response = await this.post({ jsonrpc: "2.0", id, method, params });
    // Sessions die when the server restarts: 404 is the spec's way of asking for a new one.
    if (response.status === 404 && this.sessionId && retry) {
      this.sessionId = undefined;
      await this.initialize();
      return this.request(method, params, false);
    }
    if (!response.ok) throw new Error(`MCP ${method}: HTTP ${response.status}`);
    const session = response.headers.get("mcp-session-id");
    if (session) this.sessionId = session;
    const message = await McpClient.readResponse(response, id);
    if (message.error) throw new Error(`MCP ${method}: ${message.error.message}`);
    return message.result;
  }

  private async initialize(): Promise<void> {
    await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "vigia-brain", version: "0.1.0" },
    });
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
    this.initialized = true;
  }

  /** Calls a tool and returns its JSON payload, or the raw text if it isn't JSON. */
  async callTool(name: string, args: object): Promise<unknown> {
    // Not every server hands out a session id: mcp-memory doesn't.
    if (!this.initialized) await this.initialize();
    const result = (await this.request("tools/call", { name, arguments: args })) as ToolResult;
    const text = (result.content ?? []).map((part) => part.text ?? "").join("");
    if (result.isError) throw new Error(`MCP tool ${name}: ${text}`);
    if (result.structuredContent !== undefined) return result.structuredContent;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
}
