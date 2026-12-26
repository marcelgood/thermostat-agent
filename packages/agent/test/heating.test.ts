import { describe, expect, it } from "vitest";
import type { GraphState } from "../src/graph.js";
import {
  HeatingHistory,
  findRuns,
  heatingResponse,
  sampleFromRecord,
  type Run,
  type Sample,
} from "../src/heating.js";
import { tickRecord } from "../src/log.js";

const T0 = Date.parse("2026-12-23T00:00:00Z");
const MIN = 60_000;

/**
 * Ticks every 20 minutes from `startMin` (minutes after T0): one letter per tick, H for heating
 * and . for off, with the indoor temperature of each tick.
 */
function ticks(startMin: number, pattern: string, indoor: number[], outdoor?: number): Sample[] {
  return [...pattern].map((c, i) => ({
    at: T0 + (startMin + 20 * i) * MIN,
    indoorCelsius: indoor[i]!,
    hvac: c === "H" ? "HEATING" : "OFF",
    ...(outdoor !== undefined && { outdoorCelsius: outdoor }),
  }));
}

/** Seven hours of heating off at 19 °C, then a morning warm-up: 19.5 at 1 h, 20 at 2 h 40 min. */
const night = ticks(0, ".".repeat(21), Array(21).fill(19));
const morning = ticks(
  420,
  "HHHHHHHHHH.",
  [19, 19, 19, 19.5, 19.5, 19.5, 19.5, 19.5, 20, 20, 20],
  4,
);

describe("findRuns", () => {
  it("measures a warm-up between the ticks where the reading goes up", () => {
    const [run, ...rest] = findRuns([...night, ...morning]);
    expect(rest).toEqual([]);
    // 19.5 at 08:00, 20 at 09:40: 0.5 °C in 100 minutes.
    expect(run!.hoursPerDegree).toBeCloseTo((100 / 60) * 2);
    expect(run!.afterLongOff).toBe(true);
    expect(run!.outdoorCelsius).toBe(4);
  });
  it("counts a run soon after the last one as the house being warm", () => {
    const earlier = ticks(300, "HH..", [19, 19, 19, 19]); // heating 2 hours before the morning run
    const runs = findRuns(
      [...night.slice(0, 15), ...earlier, ...morning.map((s) => ({ ...s }))].sort(
        (a, b) => a.at - b.at,
      ),
    );
    expect(runs.at(-1)!.afterLongOff).toBe(false);
  });
  it("needs two steps up", () => {
    expect(findRuns([...night, ...ticks(420, "HHH.", [19, 19, 19.5, 19.5])])).toEqual([]);
  });
  it("skips a run whose reading goes down, or with a gap in the ticks", () => {
    expect(findRuns([...night, ...ticks(420, "HHHH.", [19, 19.5, 19, 19.5, 20])])).toEqual([]);
    const gap = morning.map((s, i) => (i >= 5 ? { ...s, at: s.at + 60 * MIN } : s));
    expect(findRuns([...night, ...gap])).toEqual([]);
  });
  it("doesn't measure a run still going, or one it can't tell started cold", () => {
    expect(findRuns([...night, ...morning.slice(0, -1)])).toEqual([]);
    expect(findRuns([...night.slice(-3), ...morning])).toEqual([]); // the log doesn't reach 6 h back
  });
});

describe("heatingResponse", () => {
  const now = new Date(T0 + 100 * 86_400_000);
  const run = (daysAgo: number, hoursPerDegree: number, afterLongOff = true): Run => {
    const end = now.getTime() - daysAgo * 86_400_000;
    return { start: end - 3_600_000, end, hoursPerDegree, afterLongOff, outdoorCelsius: 5 };
  };

  it("needs two runs in a group", () => {
    expect(heatingResponse([run(1, 3)], now)).toBeUndefined();
    expect(heatingResponse([run(1, 3), run(2, 3), run(1, 1, false)], now)).toEqual({
      afterLongOff: {
        hoursPerDegree: 3,
        runs: 2,
        lastRun: new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10),
        outdoorCelsius: 5,
      },
    });
  });
  it("weighs recent runs more, so it follows a change in the equipment", () => {
    // Two old runs at 4 h/°C, two recent at 2 h/°C: the result is close to the recent ones.
    const r = heatingResponse([run(120, 4), run(119, 4), run(2, 2), run(1, 2)], now)!;
    expect(r.afterLongOff!.hoursPerDegree).toBeGreaterThan(2);
    expect(r.afterLongOff!.hoursPerDegree).toBeLessThan(2.4);
  });
  it("ignores runs older than 6 months and before heatingChangedOn", () => {
    expect(
      heatingResponse([run(200, 4), run(190, 4), run(2, 2), run(1, 2)], now)!.afterLongOff,
    ).toMatchObject({ hoursPerDegree: 2, runs: 2 });
    const changedOn = new Date(now.getTime() - 3 * 86_400_000).toISOString().slice(0, 10);
    expect(
      heatingResponse([run(10, 4), run(9, 4), run(2, 2), run(1, 2)], now, changedOn)!.afterLongOff,
    ).toMatchObject({ hoursPerDegree: 2, runs: 2 });
  });
});

describe("HeatingHistory", () => {
  /** A decision-log record as log.ts writes it, so a renamed field breaks this test. */
  const record = (s: Sample) => {
    const status = {
      deviceId: "t",
      displayName: "x",
      connectivity: "ONLINE",
      mode: "HEAT",
      eco: "OFF",
      occupancy: "OCCUPIED",
      heatSetpointCelsius: 21,
      ambientCelsius: s.indoorCelsius,
      humidityPercent: 48,
      hvacStatus: s.hvac,
    };
    const weather =
      s.outdoorCelsius === undefined
        ? undefined
        : {
            temperatureCelsius: s.outdoorCelsius,
            apparentTemperatureCelsius: 0,
            precipitationMm: 0,
            cloudCoverPercent: 0,
            windSpeedKmh: 0,
            windGustsKmh: 0,
            shortwaveRadiationWm2: 0,
            isDay: true,
          };
    const state = {
      lastAgentSetpoint: 21,
      lastChangeAt: null,
      holdUntil: null,
      lastDecision: null,
      tick: { now: new Date(s.at).toISOString(), status, ...(weather && { weather }) },
    } as GraphState;
    return JSON.parse(JSON.stringify(tickRecord(state)));
  };

  it("reads samples from the decision log's records", () => {
    expect(sampleFromRecord(record(morning[0]!))).toEqual(morning[0]);
    expect(
      sampleFromRecord({ at: "2026-12-23T00:00:00Z", outcome: "error", error: "fetch failed" }),
    ).toBeNull();
  });
  it("learns each run as its last tick is logged, the same as reading the whole log", () => {
    const h = new HeatingHistory();
    const series = [
      ...night,
      ...morning,
      ...ticks(640, ".".repeat(10), Array(10).fill(20)),
      ...night.map((s) => ({ ...s, at: s.at + 86_400_000 })),
      ...morning.map((s) => ({ ...s, at: s.at + 86_400_000 })),
    ];
    for (const s of series) h.add(record(s));
    expect(h.measuredRuns()).toEqual(findRuns(series));
    expect(h.measuredRuns()).toHaveLength(2);
    expect(h.response(new Date(T0 + 2 * 86_400_000))?.afterLongOff).toMatchObject({
      hoursPerDegree: 3.3,
      runs: 2,
      outdoorCelsius: 4,
    });
  });
});
