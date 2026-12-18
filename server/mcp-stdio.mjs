/**
 * Zero-dependency MCP Stdio Server (JSON-RPC 2.0 over newline-delimited UTF-8 stdin/stdout).
 * Supports MCP protocol versions 2025-03-26 and 2024-11-05, including:
 * - tools/list & tools/call (with _meta, title, and structuredContent for MCP Apps)
 * - resources/list & resources/read (for ui:// MCP App resources)
 * All diagnostics are strictly written to stderr so stdout stays valid JSON-RPC.
 */

import readline from "node:readline";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"];

export class McpStdioServer {
  constructor({ name, version }) {
    this.serverInfo = { name, version };
    this.tools = new Map();
    this.resources = new Map();
    this.initialized = false;
  }

  registerTool(definition, handler) {
    if (!definition?.name) {
      throw new Error("Tool definition requires a name");
    }
    const def = {
      name: definition.name,
      description: definition.description || "",
      inputSchema: definition.inputSchema || { type: "object", properties: {} },
    };
    if (definition.title) def.title = definition.title;
    if (definition._meta && typeof definition._meta === "object") {
      def._meta = definition._meta;
    }
    if (definition.annotations && typeof definition.annotations === "object") {
      def.annotations = definition.annotations;
    }
    this.tools.set(definition.name, {
      definition: def,
      handler,
    });
  }

  registerResource(definition, handler) {
    if (!definition?.uri) {
      throw new Error("Resource definition requires a uri");
    }
    const def = {
      uri: definition.uri,
      name: definition.name || definition.uri,
      mimeType: definition.mimeType || "text/plain",
    };
    if (definition.description) def.description = definition.description;
    if (definition._meta && typeof definition._meta === "object") {
      def._meta = definition._meta;
    }
    this.resources.set(definition.uri, {
      definition: def,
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
            resources: { subscribe: false, listChanged: false },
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
            const payload = {
              content: raw.content,
              isError: Boolean(raw.isError),
            };
            if (raw.structuredContent !== undefined) {
              payload.structuredContent = raw.structuredContent;
            }
            if (raw._meta !== undefined) {
              payload._meta = raw._meta;
            }
            this.sendResult(id, payload);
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
        const resources = Array.from(this.resources.values()).map((entry) => entry.definition);
        if (!isNotification) this.sendResult(id, { resources });
        return;
      }

      if (method === "resources/read") {
        const uri = params?.uri;
        const entry = this.resources.get(uri);
        if (!entry) {
          this.sendError(id, -32002, `Resource not found: ${uri}`);
          return;
        }
        const raw = await entry.handler(uri);
        if (raw && typeof raw === "object" && Array.isArray(raw.contents)) {
          this.sendResult(id, raw);
        } else {
          const contentItem = {
            uri: entry.definition.uri,
            mimeType: entry.definition.mimeType,
            text: typeof raw === "string" ? raw : String(raw?.text ?? ""),
          };
          if (raw?._meta || entry.definition._meta) {
            contentItem._meta = raw?._meta || entry.definition._meta;
          }
          this.sendResult(id, { contents: [contentItem] });
        }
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
        process.stderr.write(`[multi-agent-bridge] Invalid JSON on stdin: ${err.message}\n`);
        return;
      }
      this.handleMessage(parsed).catch((err) => {
        process.stderr.write(`[multi-agent-bridge] Unhandled error: ${err.stack || err.message}\n`);
      });
    });

    rl.on("close", () => {
      process.exit(0);
    });
  }
}
