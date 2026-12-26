/**
 * The eval harness's pure parts: the case format, the tools the model gets during an eval, and
 * the scoring. run.ts (npm run eval) and capture.ts (npm run eval:capture) are the command lines
 * around them; test/eval.test.ts tests them.
 *
 * A case is one situation the model is asked about, several times, because the same input can get
 * different answers. Its optional `expect` is a range for the offset. Without one, the case only
 * shows whether the answers agree with each other. A check compares two cases, e.g. "more wind
 * doesn't give a lower offset".
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tool, type StructuredToolInterface } from "@langchain/core/tools";
import { z } from "zod";
import type { Decision, Situation, Usage } from "../src/decider.js";
import type { Location } from "../src/graph.js";
import type { ToolPort } from "../src/tools.js";

/** This directory (packages/agent/eval), from the source file or its tsx-loaded copy. */
export const evalDir = fileURLToPath(new URL(".", import.meta.url));
export const casesDir = join(evalDir, "cases");
export const checksFile = join(evalDir, "checks.json");
/** The settings the cases' expected ranges were written for (baseline, heating system, model). */
export const evalConfigFile = join(evalDir, "config.json");

/**
 * A case file, eval/cases/<name>.json. The situation is what the model is sent, without the home's
 * location: run.ts adds that from the config, so the files hold no coordinates.
 */
export const CaseSchema = z.object({
  description: z.string(),
  /** The offsets that count as right, inclusive. Either end may be left open. */
  expect: z.object({ min: z.number().optional(), max: z.number().optional() }).optional(),
  situation: z.object({
    localTime: z.string(),
    thermostat: z.unknown(),
    currentWeather: z.unknown(),
    forecast: z.unknown(),
    heatingResponse: z.unknown().optional(),
    temperatureUnit: z.enum(["CELSIUS", "FAHRENHEIT"]).optional(),
    previousDecision: z
      .object({
        minutesAgo: z.number(),
        offsetCelsius: z.number(),
        reasoning: z.string(),
        basedOn: z.unknown(),
      })
      .optional(),
  }),
});
export type EvalCase = z.infer<typeof CaseSchema> & { name: string };

/** eval/checks.json: comparisons between two cases. */
export const ChecksSchema = z.array(
  z.object({
    description: z.string(),
    /** same: a and b get the same offset. notLower: b's offset is at least a's. */
    kind: z.enum(["same", "notLower"]),
    a: z.string(),
    b: z.string(),
  }),
);
export type Check = z.infer<typeof ChecksSchema>[number];

/** Reads every case in a directory; the file name (without .json) is the case's name. */
export function loadCases(dir = casesDir): EvalCase[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => {
      const parsed = CaseSchema.safeParse(JSON.parse(readFileSync(join(dir, f), "utf8")));
      if (!parsed.success) throw new Error(`Invalid case ${f}:\n${z.prettifyError(parsed.error)}`);
      return { name: f.slice(0, -".json".length), ...parsed.data };
    });
}

export function loadChecks(file = checksFile): Check[] {
  return ChecksSchema.parse(JSON.parse(readFileSync(file, "utf8")));
}

/** The case's situation as the graph would send it, with the home's location added. */
export function toSituation(c: EvalCase, location: Location): Situation {
  return {
    localTime: c.situation.localTime,
    location: location.displayName,
    latitude: location.latitude,
    longitude: location.longitude,
    thermostat: c.situation.thermostat,
    currentWeather: c.situation.currentWeather,
    forecast: c.situation.forecast,
    ...(c.situation.heatingResponse !== undefined && {
      heatingResponse: c.situation.heatingResponse as Situation["heatingResponse"],
    }),
    ...(c.situation.temperatureUnit && { temperatureUnit: c.situation.temperatureUnit }),
    ...(c.situation.previousDecision && { previousDecision: c.situation.previousDecision }),
  };
}

/**
 * Turns a situation from the decision log into a case's situation: drops the location and the
 * thermostat's device id, which don't belong in the repository.
 */
export function caseSituation(logged: Record<string, unknown>): EvalCase["situation"] {
  const { location: _l, latitude: _la, longitude: _lo, thermostat, ...rest } = logged;
  const { deviceId: _d, ...t } = (thermostat ?? {}) as Record<string, unknown>;
  return CaseSchema.shape.situation.parse({ ...rest, thermostat: t });
}

/**
 * The model's tools for one case: the real MCP tools' names, descriptions and input schemas, so
 * the request is the same as in production, but answering from the case's data. The real ones
 * would return today's weather, not the case's. Each call is recorded in `calls`.
 */
export function caseTools(
  definitions: StructuredToolInterface[],
  s: EvalCase["situation"],
  calls: string[],
): ToolPort {
  const data: Record<string, unknown> = {
    get_thermostat_status: s.thermostat,
    get_current_weather: s.currentWeather,
    get_weather_forecast: s.forecast,
  };
  const tools = definitions.map((d) =>
    tool(
      async (args: unknown) => {
        calls.push(d.name);
        return JSON.stringify(
          data[d.name] ?? { error: `${d.name} has no data in this eval case` },
          null,
          2,
        );
      },
      // The adapter's schema is the MCP tool's JSON schema; tool() accepts that as it is.
      { name: d.name, description: d.description, schema: d.schema as Record<string, unknown> },
    ),
  );
  return {
    call: async (name) => {
      throw new Error(`The eval only runs the decider; the graph's tool ${name} isn't available`);
    },
    readTools: () => tools,
  };
}

/** One answer to a case: the decision and the tools the model called, or the error. */
export type Run = { decision: Decision; toolCalls: string[] } | { error: string };

export interface CaseResult {
  name: string;
  description: string;
  expect?: EvalCase["expect"];
  runs: Run[];
}

export const signed = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : "±"}${Math.abs(n)}`;

export function offsets(r: CaseResult): number[] {
  return r.runs.flatMap((run) => ("decision" in run ? [run.decision.offsetCelsius] : []));
}

export function inRange(offset: number, expect: EvalCase["expect"]): boolean {
  return (
    (expect?.min === undefined || offset >= expect.min) &&
    (expect?.max === undefined || offset <= expect.max)
  );
}

/** The middle answer (for an even number, the mean of the two middle ones); NaN without answers. */
export function median(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** The answers and how often each came, e.g. "+0.5 ×3, ±0 ×2", most frequent first. */
export function distribution(xs: number[]): string {
  const counts = new Map<number, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .map(([x, n]) => `${signed(x)} ×${n}`)
    .join(", ");
}

export type Status = "ok" | "varies" | "fail";

export interface Summary {
  status: Status;
  answers: string;
  median: number;
  errors: number;
  /** How many answers were in the expected range; undefined without an expectation. */
  inRange?: number;
}

/**
 * fail: an error, or an answer outside the expected range. varies: in range (or no range), but
 * the answers differ. ok: one answer every time, in range.
 */
export function summarize(r: CaseResult): Summary {
  const xs = offsets(r);
  const errors = r.runs.length - xs.length;
  const hits = r.expect ? xs.filter((x) => inRange(x, r.expect)).length : undefined;
  const status: Status =
    errors || (hits !== undefined && hits < xs.length)
      ? "fail"
      : new Set(xs).size > 1
        ? "varies"
        : "ok";
  return {
    status,
    answers: distribution(xs),
    median: median(xs),
    errors,
    ...(hits !== undefined && { inRange: hits }),
  };
}

/** The expected range in words, e.g. "+0.5 to +1", "at most ±0". */
export function describeExpect(e: EvalCase["expect"]): string {
  if (!e || (e.min === undefined && e.max === undefined)) return "no expectation";
  if (e.min !== undefined && e.max !== undefined)
    return e.min === e.max
      ? `expected ${signed(e.min)}`
      : `expected ${signed(e.min)} to ${signed(e.max)}`;
  return e.min !== undefined
    ? `expected at least ${signed(e.min)}`
    : `expected at most ${signed(e.max!)}`;
}

export interface CheckResult {
  check: Check;
  pass: boolean;
  /** Why it can't be judged (a case missing or without answers), if it can't. */
  skipped?: string;
  a: number;
  b: number;
}

/** Compares the two cases' median answers. */
export function runCheck(check: Check, results: CaseResult[]): CheckResult {
  const find = (name: string) => results.find((r) => r.name === name);
  const ra = find(check.a);
  const rb = find(check.b);
  if (!ra || !rb)
    return { check, pass: true, skipped: `not run: ${!ra ? check.a : check.b}`, a: NaN, b: NaN };
  const a = median(offsets(ra));
  const b = median(offsets(rb));
  if (Number.isNaN(a) || Number.isNaN(b))
    return { check, pass: false, skipped: "no answers", a, b };
  return { check, pass: check.kind === "same" ? a === b : b >= a, a, b };
}

/** What an eval run saves to data/eval/<time>.json. */
export interface Report {
  at: string;
  model: string;
  effort: string;
  /** The first 12 hex digits of the system prompt's SHA-256: whether two reports used the same prompt. */
  promptSha: string;
  runsPerCase: number;
  cases: CaseResult[];
  /** What the run used; absent from older reports. */
  usage?: Usage;
}

/**
 * US dollars per million tokens (list prices, 2026-12-10). Haiku's are for prompts up to 100K
 * tokens; the agent's are far shorter.
 */
const PRICES: Record<string, { input: number; cacheRead: number; output: number }> = {
  "claude-opus-5-6": { input: 4, cacheRead: 0.2, output: 20 },
  "claude-opus-5-5": { input: 4, cacheRead: 0.2, output: 20 },
  "claude-sonnet-5-6": { input: 2, cacheRead: 0.1, output: 10 },
  "claude-sonnet-5-5": { input: 2, cacheRead: 0.1, output: 10 },
  "claude-haiku-5-5": { input: 0.1, cacheRead: 0.01, output: 0.5 },
};
/** Writing to the 1-hour cache, which decider.ts uses, costs twice the input price. */
const CACHE_WRITE_FACTOR = 2;

export const NO_USAGE: Usage = {
  calls: 0,
  inputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
};

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    calls: a.calls + b.calls,
    inputTokens: a.inputTokens + b.inputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
}

/** The usage in words, with the estimated cost if the model's price is known. */
export function describeUsage(u: Usage, model: string): string {
  const n = (x: number) => x.toLocaleString("en-US");
  const price = PRICES[model];
  const uncached = u.inputTokens - u.cacheReadTokens - u.cacheWriteTokens;
  const cost =
    price &&
    ((uncached + u.cacheWriteTokens * CACHE_WRITE_FACTOR) * price.input +
      u.cacheReadTokens * price.cacheRead +
      u.outputTokens * price.output) /
      1e6;
  return (
    `${n(u.calls)} API calls, ${n(u.inputTokens)} input tokens (${n(u.cacheReadTokens)} read from the cache, ` +
    `${n(u.cacheWriteTokens)} written to it) + ${n(u.outputTokens)} output tokens, ` +
    (cost === undefined
      ? `cost unknown (no price for ${model} in eval/lib.ts)`
      : `about $${cost.toFixed(2)}`)
  );
}

/** The cases whose answers or status changed since an earlier report, as lines of text. */
export function changesSince(prev: Report, cur: Report): string[] {
  const lines: string[] = [];
  for (const c of cur.cases) {
    const p = prev.cases.find((x) => x.name === c.name);
    if (!p) continue;
    const before = summarize({ ...p, expect: c.expect });
    const now = summarize(c);
    if (before.answers !== now.answers || before.status !== now.status) {
      lines.push(
        `${c.name}: ${before.answers || "no answers"} (${before.status}) → ${now.answers || "no answers"} (${now.status})`,
      );
    }
  }
  return lines;
}
