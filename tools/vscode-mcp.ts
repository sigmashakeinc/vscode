#!/usr/bin/env bun
/**
 * sigmashake-vscode — stdio MCP server.
 *
 * A Model Context Protocol server (JSON-RPC 2.0 over newline-delimited stdio)
 * that exposes the VS Code extension's own surface to AI agents: the commands
 * it contributes, its configuration schema, and manifest metadata. Zero
 * dependencies — node:fs + stdin only; fully read-only.
 *
 * This is the extension PROJECT's MCP server (introspection of the extension
 * itself) — distinct from the `ssg` MCP server the extension is compatible
 * with.
 *
 * Run:  bun tools/vscode-mcp.ts
 * Register (.mcp.json):
 *   { "mcpServers": { "sigmashake-vscode":
 *       { "command": "bun", "args": ["tools/vscode-mcp.ts"] } } }
 *
 * Tools (read-only):
 *   extension_info   — manifest metadata (name, version, publisher, engines)
 *   list_commands    — every command the extension contributes
 *   list_config_keys — the extension's configuration settings
 */

import {readFileSync} from "node:fs";
import {join} from "node:path";
import {fileURLToPath} from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const MANIFEST = join(HERE, "..", "package.json");

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = {name: "sigmashake-vscode", version: "0.1.0"};

interface RpcRequest {
  jsonrpc?: string;
  id?: number | string | null;
  method: string;
  params?: Record<string, unknown>;
}

interface VsixManifest {
  name?: string;
  displayName?: string;
  version?: string;
  publisher?: string;
  description?: string;
  engines?: Record<string, string>;
  contributes?: {
    commands?: Array<{command?: string; title?: string; category?: string}>;
    configuration?:
      | {properties?: Record<string, {description?: string; type?: string}>}
      | Array<{properties?: Record<string, {description?: string; type?: string}>}>;
  };
}

function manifest(): VsixManifest {
  try {
    return JSON.parse(readFileSync(MANIFEST, "utf8")) as VsixManifest;
  } catch {
    return {};
  }
}

function configProps(
  m: VsixManifest,
): Record<string, {description?: string; type?: string}> {
  const cfg = m.contributes?.configuration;
  if (!cfg) return {};
  if (Array.isArray(cfg)) {
    const merged: Record<string, {description?: string; type?: string}> = {};
    for (const block of cfg) Object.assign(merged, block.properties ?? {});
    return merged;
  }
  return cfg.properties ?? {};
}

const TOOLS = [
  {
    name: "extension_info",
    description:
      "VS Code extension manifest metadata — id, displayName, version, publisher, engines.",
    inputSchema: {type: "object", properties: {}, additionalProperties: false},
  },
  {
    name: "list_commands",
    description: "Every command the extension contributes (id + title + category).",
    inputSchema: {type: "object", properties: {}, additionalProperties: false},
  },
  {
    name: "list_config_keys",
    description: "The extension's configuration settings (key, type, description).",
    inputSchema: {type: "object", properties: {}, additionalProperties: false},
  },
];

function callTool(name: string): unknown {
  const m = manifest();
  if (name === "extension_info") {
    return {
      name: m.name,
      displayName: m.displayName,
      version: m.version,
      publisher: m.publisher,
      description: m.description,
      engines: m.engines,
    };
  }
  if (name === "list_commands") {
    const commands = m.contributes?.commands ?? [];
    return {count: commands.length, commands};
  }
  if (name === "list_config_keys") {
    const props = configProps(m);
    return {
      count: Object.keys(props).length,
      settings: Object.entries(props).map(([key, v]) => ({
        key,
        type: v.type,
        description: v.description,
      })),
    };
  }
  return null;
}

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id: RpcRequest["id"], value: unknown): void {
  send({jsonrpc: "2.0", id, result: value});
}

function rpcError(id: RpcRequest["id"], code: number, message: string): void {
  send({jsonrpc: "2.0", id, error: {code, message}});
}

function toolText(value: unknown): Record<string, unknown> {
  return {content: [{type: "text", text: JSON.stringify(value, null, 2)}]};
}

async function handle(req: RpcRequest): Promise<void> {
  switch (req.method) {
    case "initialize":
      result(req.id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {tools: {}},
        serverInfo: SERVER_INFO,
      });
      return;
    case "notifications/initialized":
      return;
    case "tools/list":
      result(req.id, {tools: TOOLS});
      return;
    case "tools/call": {
      const name = (req.params?.name as string) ?? "";
      if (!TOOLS.some((t) => t.name === name)) {
        rpcError(req.id, -32602, `unknown tool: ${name}`);
        return;
      }
      result(req.id, toolText(callTool(name)));
      return;
    }
    default:
      if (req.id !== undefined && req.id !== null) {
        rpcError(req.id, -32601, `unknown method: ${req.method}`);
      }
  }
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, {stream: true});
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let req: RpcRequest;
      try {
        req = JSON.parse(line) as RpcRequest;
      } catch {
        continue;
      }
      await handle(req);
    }
  }
}

main().catch((err) => {
  process.stderr.write(
    `vscode-mcp fatal: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
