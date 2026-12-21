import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Repository root: this file is packages/agent/{src,dist}/paths.* */
export const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
export const dataDir = join(repoRoot, "data");
export const configFile = process.env.SMART_THERMOSTAT_CONFIG ?? join(repoRoot, "config", "config.json");
export const checkpointFile = join(dataDir, "agent.sqlite");
export const decisionLogFile = join(dataDir, "decisions.log");
export const mcpServerEntry = join(repoRoot, "packages", "mcp-server", "dist", "index.js");

export function loadEnv(): void {
  const file = join(repoRoot, ".env");
  if (existsSync(file)) process.loadEnvFile(file);
}
