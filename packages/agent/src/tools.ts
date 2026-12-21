import { MultiServerMCPClient } from "@langchain/mcp-adapters";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { mcpServerEntry, repoRoot } from "./paths.js";

/** The graph's view of the MCP tools: call one by name and get its parsed JSON result back. */
export interface ToolPort {
  call<T = unknown>(name: string, args?: Record<string, unknown>): Promise<T>;
  /** The tools the model may use; never the one that writes the setpoint. */
  readTools(): StructuredToolInterface[];
}

export const WRITE_TOOLS = new Set(["set_heat_setpoint"]);
const MODEL_TOOLS = new Set(["get_current_weather", "get_weather_forecast", "get_thermostat_status"]);

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === "string" ? b : b && typeof b === "object" && "text" in b ? String(b.text) : ""))
      .join("");
  }
  return JSON.stringify(content);
}

export function toolPort(tools: StructuredToolInterface[]): ToolPort {
  const byName = new Map(tools.map((t) => [t.name, t]));
  return {
    async call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      const tool = byName.get(name);
      if (!tool) throw new Error(`MCP tool ${name} not found (have: ${[...byName.keys()].join(", ")})`);
      const out = await tool.invoke(args);
      const text = textOf(out);
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new Error(`MCP tool ${name} returned non-JSON output: ${text.slice(0, 300)}`);
      }
    },
    readTools: () => tools.filter((t) => MODEL_TOOLS.has(t.name) && !WRITE_TOOLS.has(t.name)),
  };
}

/**
 * The environment for the MCP server process. The MCP SDK passes a child only a minimal
 * environment (PATH, HOME, ...), so the server's own settings are passed on explicitly:
 * the HOMEBRIDGE_* variables, never the Anthropic key, which it doesn't need.
 */
export function mcpServerEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && (k.startsWith("HOMEBRIDGE_") || ["PATH", "HOME", "TZ", "NODE_ENV", "SYSTEMROOT", "USERPROFILE", "APPDATA", "TEMP", "TMP"].includes(k.toUpperCase()))) {
      out[k] = v;
    }
  }
  return out;
}

/** Starts the MCP server (packages/mcp-server/dist/index.js) as a child process over stdio. */
export async function connectMcp(): Promise<{ port: ToolPort; close: () => Promise<void> }> {
  const client = new MultiServerMCPClient({
    mcpServers: {
      thermostat: {
        transport: "stdio",
        command: process.execPath,
        args: [mcpServerEntry],
        cwd: repoRoot,
        env: mcpServerEnv(),
        stderr: "inherit",
        restart: { enabled: true, maxAttempts: 3, delayMs: 2000 },
      },
    },
    prefixToolNameWithServerName: false,
    throwOnLoadError: true,
  });
  const tools = await client.getTools();
  return { port: toolPort(tools), close: () => client.close() };
}
