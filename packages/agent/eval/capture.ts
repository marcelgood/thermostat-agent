/**
 * npm run eval:capture: turns a tick from the decision log into an eval case.
 *
 *   npm run eval:capture                                  list the ticks that asked the model
 *   npm run eval:capture 2026-12-23T06:05 windy-evening   save that tick as eval/cases/windy-evening.json
 *   npm run eval:capture data/pi-decisions.log ...        read another log (any argument ending in .log)
 *
 * The tick is found by the start of its "at" time (UTC, as in the log). Only ticks logged since
 * the log started recording the model's input have one; reused decisions don't. The case gets no
 * expected range: add "expect" once you know what the offset should be.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decisionLogFile } from "../src/paths.js";
import { casesDir, caseSituation, signed } from "./lib.js";

interface LogRecord {
  at: string;
  localTime?: string;
  summary?: string;
  decision?: { offset: number; reasoning: string };
  situation?: Record<string, unknown>;
}

function main(): void {
  const args = process.argv.slice(2);
  const logFile = args.find((a) => a.endsWith(".log")) ?? decisionLogFile;
  const [at, name] = args.filter((a) => !a.endsWith(".log"));
  const records = readFileSync(logFile, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as LogRecord)
    .filter((r) => r.situation && r.decision);

  if (!at) {
    if (!records.length) console.log(`No tick in ${logFile} has the model's input yet.`);
    for (const r of records) console.log(`${r.at}  ${r.localTime ?? ""}  ${r.summary ?? ""}`);
    return;
  }
  if (!name || !/^[a-z0-9-]+$/.test(name))
    throw new Error("Give the case a name in lower case, digits and hyphens, e.g. windy-evening.");
  const matches = records.filter((r) => r.at.startsWith(at));
  if (matches.length !== 1)
    throw new Error(
      `${matches.length} ticks with the model's input start at ${at}; give more of the time.`,
    );
  const file = join(casesDir, `${name}.json`);
  if (existsSync(file)) throw new Error(`${file} exists already.`);

  const r = matches[0]!;
  const content = {
    description:
      `Captured from the tick at ${r.at} (${r.localTime}). ` +
      `Claude answered ${signed(r.decision!.offset)}: ${r.decision!.reasoning}`,
    situation: caseSituation(r.situation!),
  };
  writeFileSync(file, JSON.stringify(content, null, 2) + "\n", "utf8");
  console.log(
    `Saved ${file}. Add "expect": { "min": ..., "max": ... } once you know what the offset should be.`,
  );
}

try {
  main();
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
