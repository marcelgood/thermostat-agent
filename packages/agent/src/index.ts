/**
 * The smart thermostat agent's entry point (npm start, npm run once, the Docker container).
 *
 *   node dist/index.js            run on a schedule (every intervalMinutes)
 *   node dist/index.js --once     run a single tick and exit
 *   --dry-run / --live            override the config's dryRun for this run
 *
 * Startup: read .env and config/config.json, start the MCP server, find the home's location,
 * build the tick graph (graph.ts) with Claude as the decider and SQLite as the checkpointer.
 * Then it runs one tick straight away and the rest on a cron schedule. Each tick's outcome is
 * printed as a few lines of text and appended to data/decisions.log as one JSON line (log.ts).
 */
import { mkdirSync } from "node:fs";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";
import cron from "node-cron";
import { loadConfig } from "./config.js";
import { claudeDecider } from "./decider.js";
import { buildGraph, runTick, type TickGraph } from "./graph.js";
import { HeatingHistory } from "./heating.js";
import { describeTick, tickRecord, writeLog } from "./log.js";
import { checkpointFile, configFile, dataDir, decisionLogFile, loadEnv } from "./paths.js";
import { connectMcp, resolveLocation } from "./tools.js";

/**
 * Runs one tick and logs its outcome. A failing tick (Homebridge unreachable, an API error) is
 * logged and otherwise ignored: the thermostat stays as it is and the next tick tries again.
 */
async function tick(graph: TickGraph, heating: HeatingHistory): Promise<void> {
  try {
    const s = await runTick(graph);
    const record = tickRecord(s);
    writeLog(decisionLogFile, record, describeTick(s));
    heating.add(record);
  } catch (e) {
    const at = new Date().toISOString();
    const error = (e as Error).message;
    writeLog(decisionLogFile, { at, outcome: "error", error }, `${at}  error: ${error}`);
  }
}

async function main(): Promise<void> {
  loadEnv();
  const args = new Set(process.argv.slice(2));
  const config = loadConfig(configFile);
  if (args.has("--dry-run")) config.dryRun = true;
  if (args.has("--live")) config.dryRun = false;
  if (!process.env.ANTHROPIC_API_KEY)
    throw new Error("Set ANTHROPIC_API_KEY in .env (see .env.example).");

  const mcp = await connectMcp();
  const location = await resolveLocation(config, mcp.port);
  // Status lines go to stderr; stdout carries only the tick reports.
  console.error(
    `Location: ${location.displayName} (${location.latitude.toFixed(2)}, ${location.longitude.toFixed(2)}), ${location.timezone}`,
  );
  console.error(
    `Mode: ${config.dryRun ? "dry run (no changes)" : "live"}, model ${config.model}, every ${config.intervalMinutes} min`,
  );

  mkdirSync(dataDir, { recursive: true });
  const checkpointer = SqliteSaver.fromConnString(checkpointFile);
  // How fast the heating warms the house: learned from the log so far, then from each tick.
  const heating = HeatingHistory.fromLog(decisionLogFile);
  const graph = buildGraph({
    config,
    location,
    tools: mcp.port,
    decide: claudeDecider(config, mcp.port),
    checkpointer,
    heatingResponse: (now) => heating.response(now, config.heatingChangedOn),
  });

  if (args.has("--once")) {
    await tick(graph, heating);
    await mcp.close();
    return;
  }

  // A first tick now, then on the clock: every intervalMinutes from the top of the hour
  // (:00, :20, :40 for 20). noOverlap skips a tick if the previous one is still running.
  await tick(graph, heating);
  const task = cron.schedule(`*/${config.intervalMinutes} * * * *`, () => tick(graph, heating), {
    noOverlap: true,
    name: "thermostat-tick",
  });
  // Stop cleanly on Ctrl-C and on `docker stop`, so the MCP server process ends too.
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
