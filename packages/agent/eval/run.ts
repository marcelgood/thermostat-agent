/**
 * npm run eval: asks the real model about every case in eval/cases, several times each, and
 * reports how the answers compare with the expected ranges, how much they vary, and the checks
 * in eval/checks.json. It costs API calls; it isn't part of npm test.
 *
 *   npm run eval                  every case, 5 times
 *   npm run eval 10               every case, 10 times
 *   npm run eval borderline 3     the cases whose name contains "borderline", 3 times
 *
 * While changing the prompt, run only the cases it affects, and all of them once at the end. The
 * last lines say how many tokens the run used and about what it cost.
 *
 * It uses eval/config.json (the baseline, heating system, model and effort that the cases were
 * written for) unless SMART_THERMOSTAT_CONFIG names another file, and the MCP server's tool
 * definitions, but the tools answer from the case, so nothing reads Homebridge or the live
 * weather. The report is saved to data/eval/, and compared with the previous one there.
 *
 * Exits with 1 when a case fails (an error, or an answer out of range) or a check fails.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { claudeDecider, type Usage } from "../src/decider.js";
import { dataDir, loadEnv } from "../src/paths.js";
import { systemPrompt } from "../src/prompt.js";
import { connectMcp, resolveLocation } from "../src/tools.js";
import {
  NO_USAGE,
  addUsage,
  caseTools,
  changesSince,
  describeExpect,
  describeUsage,
  evalConfigFile,
  loadCases,
  loadChecks,
  runCheck,
  signed,
  summarize,
  toSituation,
  type CaseResult,
  type Report,
  type Run,
} from "./lib.js";

/** How many model calls run at the same time. */
const CONCURRENCY = 4;
const reportsDir = join(dataDir, "eval");

/** Runs `jobs` with at most `limit` at a time. */
async function pool<T>(jobs: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const out: T[] = new Array(jobs.length);
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++;
      out[i] = await jobs[i]!();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
  return out;
}

/** The newest earlier report, if any. */
function previousReport(): Report | undefined {
  try {
    const last = readdirSync(reportsDir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .at(-1);
    return last ? (JSON.parse(readFileSync(join(reportsDir, last), "utf8")) as Report) : undefined;
  } catch {
    return undefined;
  }
}

const LABEL = { ok: "ok    ", varies: "VARIES", fail: "FAIL  " } as const;

async function main(): Promise<void> {
  loadEnv();
  const args = process.argv.slice(2);
  const runs = Number(args.find((a) => /^\d+$/.test(a)) ?? 5);
  const filters = args.filter((a) => !/^\d+$/.test(a));
  const config = loadConfig(process.env.SMART_THERMOSTAT_CONFIG ?? evalConfigFile);
  if (!process.env.ANTHROPIC_API_KEY)
    throw new Error("Set ANTHROPIC_API_KEY in .env (see .env.example).");

  const cases = loadCases().filter(
    (c) => !filters.length || filters.some((f) => c.name.includes(f)),
  );
  if (!cases.length) throw new Error(`No case matches ${filters.join(", ")}.`);
  const checks = loadChecks();

  // The MCP server only supplies the tool definitions; the location comes from the config.
  const mcp = await connectMcp();
  const location = await resolveLocation(config, mcp.port);
  const definitions = mcp.port.readTools();
  await mcp.close();

  console.error(
    `${cases.length} cases × ${runs} runs on ${config.model} (effort ${config.effort})`,
  );
  let usage = NO_USAGE;
  const onUsage = (u: Usage) => void (usage = addUsage(usage, u));
  const jobs = cases.flatMap((c) =>
    Array.from({ length: runs }, () => async (): Promise<Run> => {
      const toolCalls: string[] = [];
      try {
        const decision = await claudeDecider(
          config,
          caseTools(definitions, c.situation, toolCalls),
          { onUsage },
        )(toSituation(c, location));
        process.stderr.write(".");
        return { decision, toolCalls };
      } catch (e) {
        process.stderr.write("x");
        return { error: (e as Error).message };
      }
    }),
  );
  // The first call alone, so that it writes the prompt cache and the parallel ones read it.
  const answers = [await jobs[0]!(), ...(await pool(jobs.slice(1), CONCURRENCY))];
  console.error("\n");

  const results: CaseResult[] = cases.map((c, i) => ({
    name: c.name,
    description: c.description,
    ...(c.expect && { expect: c.expect }),
    runs: answers.slice(i * runs, (i + 1) * runs),
  }));

  // The cases.
  let failed = false;
  const width = Math.max(...results.map((r) => r.name.length));
  for (const r of results) {
    const s = summarize(r);
    failed ||= s.status === "fail";
    const range = r.expect
      ? `${describeExpect(r.expect)} (${s.inRange}/${r.runs.length - s.errors} in range)`
      : describeExpect(r.expect);
    console.log(
      `${LABEL[s.status]}  ${r.name.padEnd(width)}  ${(s.answers || "no answers").padEnd(24)}  ${range}`,
    );
    const tools = r.runs.flatMap((run) => ("toolCalls" in run ? run.toolCalls : []));
    if (tools.length)
      console.log(
        `        called ${[...new Set(tools)].map((t) => `${t} ×${tools.filter((x) => x === t).length}`).join(", ")}`,
      );
    // For a case that isn't ok, one reasoning per distinct answer, and the errors.
    if (s.status !== "ok") {
      const seen = new Set<number>();
      for (const run of r.runs) {
        if ("error" in run) console.log(`        error: ${run.error.split("\n")[0]}`);
        else if (!seen.has(run.decision.offsetCelsius)) {
          seen.add(run.decision.offsetCelsius);
          console.log(`        ${signed(run.decision.offsetCelsius)}: ${run.decision.reasoning}`);
        }
      }
    }
  }

  // The checks.
  console.log("\nChecks");
  for (const c of checks.map((check) => runCheck(check, results))) {
    if (c.skipped?.startsWith("not run")) continue;
    failed ||= !c.pass;
    const values = c.skipped ?? `${c.check.a} ${signed(c.a)}, ${c.check.b} ${signed(c.b)}`;
    console.log(`  ${c.pass ? "ok  " : "FAIL"}  ${c.check.description} (${values})`);
  }

  // Save, and compare with the previous report.
  const report: Report = {
    at: new Date().toISOString(),
    model: config.model,
    effort: config.effort,
    promptSha: createHash("sha256").update(systemPrompt(config)).digest("hex").slice(0, 12),
    runsPerCase: runs,
    cases: results,
    usage,
  };
  const prev = previousReport();
  if (prev) {
    const same =
      prev.promptSha === report.promptSha &&
      prev.model === report.model &&
      prev.effort === report.effort;
    const changes = changesSince(prev, report);
    console.log(
      `\nSince ${prev.at} (${same ? "same prompt, model and effort" : "prompt, model or effort changed"}):`,
    );
    console.log(changes.length ? changes.map((l) => `  ${l}`).join("\n") : "  no case changed");
  }
  mkdirSync(reportsDir, { recursive: true });
  const file = join(reportsDir, `${report.at.replace(/[:.]/g, "-")}.json`);
  writeFileSync(file, JSON.stringify(report, null, 2) + "\n", "utf8");
  const errors = results.reduce((n, r) => n + summarize(r).errors, 0);
  console.log(
    `\nUsage: ${describeUsage(usage, config.model)}${errors ? ` (failed runs, ${errors} here, may be missing)` : ""}`,
  );
  console.log(`Report: ${file}`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
