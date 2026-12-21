/**
 * Where the MCP server finds its files: relative to the repository root, worked out from this
 * file's own location, so they don't depend on the directory the server is started from.
 */
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Repository root: this file is packages/mcp-server/{src,dist}/paths.* */
export const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

/** Runtime data, shared with the agent (gitignored; a volume in Docker). */
export const dataDir = join(repoRoot, "data");
/** The geocoding cache (weather/location.ts). */
export const locationCacheFile = join(dataDir, "location.json");

/**
 * Loads the repository's .env (if any) into process.env, without overriding what is already set.
 * When the agent starts the server it passes the settings itself; this is for running the server
 * on its own (npm run accessories, the MCP Inspector).
 */
export function loadEnv(): void {
  const file = join(repoRoot, ".env");
  if (existsSync(file)) process.loadEnvFile(file);
}

/** Creates the directory a file will be written to, if it doesn't exist yet. */
export function ensureDirFor(file: string): void {
  mkdirSync(dirname(file), { recursive: true });
}
