import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Repository root: this file is packages/mcp-server/{src,dist}/paths.* */
export const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

export const dataDir = join(repoRoot, "data");
export const locationCacheFile = join(dataDir, "location.json");

/** Loads the repository's .env (if any) into process.env, without overriding what is already set. */
export function loadEnv(): void {
  const file = join(repoRoot, ".env");
  if (existsSync(file)) process.loadEnvFile(file);
}

export function ensureDirFor(file: string): void {
  mkdirSync(dirname(file), { recursive: true });
}
