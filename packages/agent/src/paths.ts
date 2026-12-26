/**
 * Where the agent finds its files. Paths are relative to the repository root, worked out from
 * this file's own location, so they are the same whatever directory the agent is started from
 * (npm scripts, the Docker container's /app).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Repository root: this file is packages/agent/{src,dist}/paths.* */
export const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
/** Runtime data (gitignored; a volume in Docker). */
export const dataDir = join(repoRoot, "data");
/** The settings file; SMART_THERMOSTAT_CONFIG can point elsewhere. */
export const configFile =
  process.env.SMART_THERMOSTAT_CONFIG ?? join(repoRoot, "config", "config.json");
/** The LangGraph checkpoint database: the state kept between ticks (graph.ts). */
export const checkpointFile = join(dataDir, "agent.sqlite");
/** One JSON line per tick (log.ts). */
export const decisionLogFile = join(dataDir, "decisions.log");
/** The built MCP server, started by tools.ts. */
export const mcpServerEntry = join(repoRoot, "packages", "mcp-server", "dist", "index.js");

/**
 * Loads the repository's .env into process.env, if there is one. Variables already set win, so
 * in Docker (no .env file; the variables come from compose's env_file) nothing changes.
 */
export function loadEnv(): void {
  const file = join(repoRoot, ".env");
  if (existsSync(file)) process.loadEnvFile(file);
}
