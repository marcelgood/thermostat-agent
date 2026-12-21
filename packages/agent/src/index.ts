/**
 * The smart thermostat agent.
 *   node dist/index.js            run on a schedule (every intervalMinutes)
 *   node dist/index.js --once     run a single tick and exit
 *   --dry-run / --live            override the config's dryRun for this run
 */
import { mkdirSync } from "node:fs";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";
import cron from "node-cron";
import { loadConfig, type Config } from "./config.js";
import { claudeDecider } from "./decider.js";
import { buildGraph, runTick, type Location, type TickGraph } from "./graph.js";
import { tickRecord, writeLog } from "./log.js";
import { checkpointFile, configFile, dataDir, decisionLogFile, loadEnv } from "./paths.js";
import { connectMcp, type ToolPort } from "./tools.js";

async function resolveLocation(cfg: Config, tools: ToolPort): Promise<Location> {
  if (cfg.locationOverride) return { ...cfg.locationOverride, displayName: "(location from locationOverride)" };
  return tools.call<Location>("resolve_location", cfg.address);
}

async function tick(graph: TickGraph): Promise<void> {
  try {
    writeLog(decisionLogFile, tickRecord(await runTick(graph)));
  } catch (e) {
    writeLog(decisionLogFile, { at: new Date().toISOString(), outcome: "error", error: (e as Error).message });
  }
}

async function main(): Promise<void> {
  loadEnv();
  const args = new Set(process.argv.slice(2));
  const config = loadConfig(configFile);
  if (args.has("--dry-run")) config.dryRun = true;
  if (args.has("--live")) config.dryRun = false;
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("Set ANTHROPIC_API_KEY in .env (see .env.example).");

  const mcp = await connectMcp();
  const location = await resolveLocation(config, mcp.port);
  console.error(`Location: ${location.displayName} (${location.latitude.toFixed(4)}, ${location.longitude.toFixed(4)}), ${location.timezone}`);
  console.error(`Mode: ${config.dryRun ? "dry run (no changes)" : "live"}, model ${config.model}, every ${config.intervalMinutes} min`);

  mkdirSync(dataDir, { recursive: true });
  const checkpointer = SqliteSaver.fromConnString(checkpointFile);
  const graph = buildGraph({ config, location, tools: mcp.port, decide: claudeDecider(config, mcp.port), checkpointer });

  if (args.has("--once")) {
    await tick(graph);
    await mcp.close();
    return;
  }

  await tick(graph);
  const task = cron.schedule(`*/${config.intervalMinutes} * * * *`, () => tick(graph), { noOverlap: true, name: "thermostat-tick" });
  const stop = async () => {
    await task.stop();
    await mcp.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
