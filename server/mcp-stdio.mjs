/**
 * Zero-dependency MCP Stdio Server (JSON-RPC 2.0 over newline-delimited UTF-8 stdin/stdout).
 * Supports MCP protocol versions 2025-03-26 and 2024-11-05.
 * All diagnostics are strictly written to stderr so stdout stays valid JSON-RPC.
 */

import readline from "node:readline";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"];

export class McpStdioServer {
  constructor({ name, version }) {
    this.serverInfo = { name, version };
    this.tools = new Map();
    this.initialized = false;
  }

  registerTool(definition, handler) {
    if (!definition?.name) {
      throw new Error("Tool definition requires a name");
    }
    this.tools.set(definition.name, {
      definition: {
        name: definition.name,
        description: definition.description || "",
        inputSchema: definition.inputSchema || { type: "object", properties: {} },
      },
      handler,
    });
  }

  send(message) {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  }

  sendResult(id, result) {
    this.send({ jsonrpc: "2.0", id, result });
  }

  sendError(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    this.send({ jsonrpc: "2.0", id, error });
  }

  async handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      return;
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    try {
      if (method === "initialize") {
        const clientVersion = params?.protocolVersion;
        const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(clientVersion)
          ? clientVersion
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        this.initialized = true;
        this.sendResult(id, {
          protocolVersion: negotiated,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: this.serverInfo,
        });
        return;
      }

      if (method === "notifications/initialized" || method === "notifications/cancelled") {
        return;
      }

      if (method === "ping") {
        if (!isNotification) this.sendResult(id, {});
        return;
      }

      if (method === "tools/list") {
        const tools = Array.from(this.tools.values()).map((entry) => entry.definition);
        this.sendResult(id, { tools });
        return;
      }

      if (method === "tools/call") {
        const toolName = params?.name;
        const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
        const entry = this.tools.get(toolName);
        if (!entry) {
          this.sendError(id, -32602, `Unknown tool: ${toolName}`);
          return;
        }
        try {
          const raw = await entry.handler(args);
          if (raw && typeof raw === "object" && Array.isArray(raw.content)) {
            this.sendResult(id, raw);
          } else {
            const text = typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);
            this.sendResult(id, {
              content: [{ type: "text", text }],
              isError: false,
            });
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.sendResult(id, {
            content: [{ type: "text", text: JSON.stringify({ error: message }, null, 2) }],
            isError: true,
          });
        }
        return;
      }

      if (method === "resources/list") {
        if (!isNotification) this.sendResult(id, { resources: [] });
        return;
      }

      if (method === "prompts/list") {
        if (!isNotification) this.sendResult(id, { prompts: [] });
        return;
      }

      if (!isNotification) {
        this.sendError(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!isNotification) {
        this.sendError(id, -32603, message);
      }
    }
  }

  start() {
    process.stdin.setEncoding("utf8");
    const rl = readline.createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
    });

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        process.stderr.write(`[codex-bridge] Invalid JSON on stdin: ${err.message}\n`);
        return;
      }
      this.handleMessage(parsed).catch((err) => {
        process.stderr.write(`[codex-bridge] Unhandled error: ${err.stack || err.message}\n`);
      });
    });

    rl.on("close", () => {
      process.exit(0);
    });
  }
}
