import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tool } from "@langchain/core/tools";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  casesDir,
  caseSituation,
  caseTools,
  changesSince,
  describeExpect,
  describeUsage,
  distribution,
  evalConfigFile,
  loadCases,
  loadChecks,
  median,
  runCheck,
  summarize,
  toSituation,
  type CaseResult,
  type Report,
  type Run,
} from "../eval/lib.js";
import { loadConfig } from "../src/config.js";

const answer = (offsetCelsius: number): Run => ({
  decision: { offsetCelsius, reasoning: "r", factors: [] },
  toolCalls: [],
});
const result = (
  name: string,
  xs: (number | "error")[],
  expect?: CaseResult["expect"],
): CaseResult => ({
  name,
  description: "",
  ...(expect && { expect }),
  runs: xs.map((x) => (x === "error" ? { error: "boom" } : answer(x))),
});

describe("the eval cases in the repository", () => {
  it("parse, and the checks name cases that exist", () => {
    const names = loadCases().map((c) => c.name);
    expect(names.length).toBeGreaterThan(0);
    for (const c of loadChecks()) {
      expect(names).toContain(c.a);
      expect(names).toContain(c.b);
    }
  });
  it("have a valid config of their own", () => {
    expect(loadConfig(evalConfigFile)).toMatchObject({ baselineCelsius: 20.5, dryRun: true });
  });
  it("hold no location or device id", () => {
    // The raw files: parsing would drop unknown keys and hide them.
    for (const f of readdirSync(casesDir)) {
      const text = readFileSync(join(casesDir, f), "utf8");
      for (const key of ['"latitude"', '"longitude"', '"location"', '"deviceId"'])
        expect(text, f).not.toContain(key);
    }
  });
});

describe("scoring", () => {
  it("counts the answers, most frequent first", () => {
    expect(distribution([0.5, 0, 0.5, 1, 0.5])).toBe("+0.5 ×3, ±0 ×1, +1 ×1");
    expect(distribution([-1, -1])).toBe("−1 ×2");
  });
  it("takes the middle answer", () => {
    expect(median([1, 0, 0.5])).toBe(0.5);
    expect(median([0, 1])).toBe(0.5);
    expect(median([])).toBeNaN();
  });
  it("fails a case with an answer out of range or an error, and flags answers that differ", () => {
    expect(summarize(result("a", [0, 0, 0], { min: 0, max: 0 }))).toMatchObject({
      status: "ok",
      inRange: 3,
    });
    expect(summarize(result("a", [0, 0.5, 0], { min: 0, max: 0 }))).toMatchObject({
      status: "fail",
      inRange: 2,
    });
    expect(summarize(result("a", [0, 0.5], { min: 0, max: 0.5 })).status).toBe("varies");
    expect(summarize(result("a", [0, 0.5])).status).toBe("varies");
    expect(summarize(result("a", [0, "error"])).status).toBe("fail");
    expect(summarize(result("a", [1, 1.5], { min: 1 })).status).toBe("varies");
  });
  it("describes the expected range", () => {
    expect(describeExpect({ min: 0.5, max: 1 })).toBe("expected +0.5 to +1");
    expect(describeExpect({ min: 0, max: 0 })).toBe("expected ±0");
    expect(describeExpect({ max: 0.5 })).toBe("expected at most +0.5");
    expect(describeExpect(undefined)).toBe("no expectation");
  });
  it("compares two cases' median answers", () => {
    const results = [result("calm", [0, 0, 0.5]), result("windy", [1, 1, 0.5])];
    expect(
      runCheck({ description: "", kind: "notLower", a: "calm", b: "windy" }, results),
    ).toMatchObject({ pass: true, a: 0, b: 1 });
    expect(
      runCheck({ description: "", kind: "notLower", a: "windy", b: "calm" }, results).pass,
    ).toBe(false);
    expect(runCheck({ description: "", kind: "same", a: "calm", b: "windy" }, results).pass).toBe(
      false,
    );
    expect(
      runCheck({ description: "", kind: "same", a: "calm", b: "other" }, results).skipped,
    ).toBe("not run: other");
  });
  it("lists the cases that changed since the previous report", () => {
    const report = (cases: CaseResult[]): Report => ({
      at: "",
      model: "m",
      effort: "low",
      promptSha: "x",
      runsPerCase: 3,
      cases,
    });
    const prev = report([result("a", [0, 0.5, 0]), result("b", [1, 1, 1])]);
    const cur = report([result("a", [0, 0, 0]), result("b", [1, 1, 1]), result("new", [0])]);
    expect(changesSince(prev, cur)).toEqual(["a: ±0 ×2, +0.5 ×1 (varies) → ±0 ×3 (ok)"]);
  });
});

describe("cases from the decision log", () => {
  const logged = {
    localTime: "Sun 22:05",
    location: "Somewhere",
    latitude: 45.52,
    longitude: -122.68,
    thermostat: { deviceId: "secret", mode: "HEAT", heatSetpointCelsius: 21 },
    currentWeather: { temperatureCelsius: 9 },
    forecast: { hours: [] },
  };

  it("drop the location and the device id", () => {
    const s = caseSituation(logged);
    expect(s).toEqual({
      localTime: "Sun 22:05",
      thermostat: { mode: "HEAT", heatSetpointCelsius: 21 },
      currentWeather: { temperatureCelsius: 9 },
      forecast: { hours: [] },
    });
  });
  it("get the home's location back when they are run", () => {
    const c = { name: "x", description: "", situation: caseSituation(logged) };
    const s = toSituation(c, { latitude: 1, longitude: 2, timezone: "UTC", displayName: "Home" });
    expect(s).toMatchObject({
      location: "Home",
      latitude: 1,
      longitude: 2,
      localTime: "Sun 22:05",
    });
    expect(s).not.toHaveProperty("previousDecision");
  });
});

describe("describeUsage", () => {
  const usage = {
    calls: 1200,
    inputTokens: 4_000_000,
    cacheReadTokens: 2_500_000,
    cacheWriteTokens: 500_000,
    outputTokens: 100_000,
  };
  it("estimates the cost from the model's prices", () => {
    // 1M uncached at $4, 0.5M written at $8, 2.5M read at $0.20, 0.1M output at $20.
    expect(describeUsage(usage, "claude-opus-5-5")).toBe(
      "1,200 API calls, 4,000,000 input tokens (2,500,000 read from the cache, 500,000 written to it) + 100,000 output tokens, about $10.50",
    );
  });
  it("says so when it has no price for the model", () => {
    expect(describeUsage(usage, "claude-new")).toContain("cost unknown (no price for claude-new");
  });
});

describe("caseTools", () => {
  it("keeps the real tools' definitions but answers from the case", async () => {
    const real = tool(async () => "live data", {
      name: "get_weather_forecast",
      description: "The forecast",
      schema: z.object({ latitude: z.number(), longitude: z.number(), hours: z.number() }),
    });
    const calls: string[] = [];
    const [t] = caseTools(
      [real],
      { localTime: "", thermostat: {}, currentWeather: {}, forecast: { hours: [{ time: "x" }] } },
      calls,
    ).readTools();
    expect(t!.name).toBe("get_weather_forecast");
    expect(t!.description).toBe("The forecast");
    expect(JSON.parse(String(await t!.invoke({ latitude: 0, longitude: 0, hours: 6 })))).toEqual({
      hours: [{ time: "x" }],
    });
    expect(calls).toEqual(["get_weather_forecast"]);
  });
});
