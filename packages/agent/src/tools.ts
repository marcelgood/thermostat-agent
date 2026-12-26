/**
 * The agent's connection to the MCP server (packages/mcp-server). The agent starts the server as
 * a child process and talks to it over stdio, through LangChain's MCP adapter, which turns each
 * MCP tool into a LangChain tool.
 *
 * Those tools are used in two ways:
 * - the graph's own nodes call them directly through a ToolPort (read the thermostat, read the
 *   weather, set the setpoint, turn Eco off);
 * - the model gets the read-only ones (readTools()) to look things up while it decides.
 */
import { MCPAdapter } from "@langchain/mcp-adapters";
import type { StructuredToolInterface } from "@langchain/core/tools";
import type { Config } from "./config.js";
import type { Location } from "./graph.js";
import { mcpServerEntry, repoRoot } from "./paths.js";

/**
 * The graph's view of the MCP tools: call one by name and get its parsed JSON result back. An
 * interface, so tests can replace the MCP server with a fake (graph.test.ts).
 */
export interface ToolPort {
  /** Calls a tool and parses its JSON result. Throws if the tool reports an error. */
  call<T = unknown>(name: string, args?: Record<string, unknown>): Promise<T>;
  /** The tools the model may use; never the one that writes the setpoint. */
  readTools(): StructuredToolInterface[];
}

/** Tools that change the thermostat. Only the graph's apply and exitEco nodes call these, never the model. */
export const WRITE_TOOLS = new Set(["set_heat_setpoint", "exit_eco_mode"]);
/** Tools the model may call while deciding. (resolve_location is only needed once, at startup.) */
const MODEL_TOOLS = new Set([
  "get_current_weather",
  "get_weather_forecast",
  "get_thermostat_status",
]);

/**
 * The text of a tool result. The adapter returns either a string or a list of content blocks,
 * depending on the result; the server always sends one JSON text block.
 */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) =>
        typeof b === "string" ? b : b && typeof b === "object" && "text" in b ? String(b.text) : "",
      )
      .join("");
  }
  return JSON.stringify(content);
}

/** Wraps the adapter's LangChain tools as a ToolPort. */
export function toolPort(tools: StructuredToolInterface[]): ToolPort {
  const byName = new Map(tools.map((t) => [t.name, t]));
  return {
    async call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      const tool = byName.get(name);
      if (!tool)
        throw new Error(`MCP tool ${name} not found (have: ${[...byName.keys()].join(", ")})`);
      // Called directly (not by the model), the adapter throws when the tool reports an error,
      // so errors from the server (Homebridge down, refused setpoint) reach the caller as exceptions.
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
    // Besides the Homebridge settings: what Node needs to run, on Linux and on Windows.
    if (
      v !== undefined &&
      (k.startsWith("HOMEBRIDGE_") ||
        [
          "PATH",
          "HOME",
          "TZ",
          "NODE_ENV",
          "SYSTEMROOT",
          "USERPROFILE",
          "APPDATA",
          "TEMP",
          "TMP",
        ].includes(k.toUpperCase()))
    ) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Starts the MCP server (packages/mcp-server/dist/index.js) as a child process over stdio and
 * loads its tools. close() stops the server.
 */
export async function connectMcp(): Promise<{ port: ToolPort; close: () => Promise<void> }> {
  const client = new MCPAdapter({
    servers: {
      thermostat: {
        type: "stdio",
        // The same Node that runs the agent.
        command: process.execPath,
        args: [mcpServerEntry],
        cwd: repoRoot,
        env: mcpServerEnv(),
        // The server logs to stderr (stdout is the MCP channel); pass it through to ours.
        stderr: "inherit",
        // If the server process dies, start it again (up to 3 times).
        restart: { enabled: true, maxAttempts: 3, delayMs: 2000 },
      },
    },
    // Keep the plain tool names ("get_thermostat_status", not "thermostat__get_thermostat_status").
    prefixToolNameWithServerName: false,
    // Fail at startup if the server can't be started, rather than running without tools.
    throwOnLoadError: true,
  });
  const tools = await client.listTools();
  return { port: toolPort(tools), close: () => client.close() };
}

/**
 * The home's coordinates and timezone: from locationOverride if set, otherwise by geocoding the
 * postal code through the MCP server (cached there, so this only goes online when it changes).
 * Either way the coordinates are rounded to two decimals (about 1 km): they go to Open-Meteo and
 * to the model, and the weather needs no more. The MCP server rounds the ones it finds.
 */
export async function resolveLocation(cfg: Config, tools: ToolPort): Promise<Location> {
  if (cfg.locationOverride) {
    const { latitude, longitude, timezone } = cfg.locationOverride;
    const coarse = (degrees: number) => Math.round(degrees * 100) / 100;
    return {
      latitude: coarse(latitude),
      longitude: coarse(longitude),
      timezone,
      displayName: "(location from locationOverride)",
    };
  }
  return tools.call<Location>("resolve_location", cfg.address);
}
