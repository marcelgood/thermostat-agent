import { describe, expect, it } from "vitest";
import type { GraphState } from "../src/graph.js";
import { describeTick, tickRecord } from "../src/log.js";

const status = {
  deviceId: "t1",
  displayName: "x",
  connectivity: "ONLINE",
  mode: "HEAT",
  eco: "OFF",
  occupancy: "OCCUPIED",
  heatSetpointCelsius: 21,
  ambientCelsius: 21,
  humidityPercent: 52,
  hvacStatus: "OFF",
};
const decision = { offsetCelsius: 1, reasoning: "windy", factors: [], at: "", inputsKey: "" };
const state = (tick: Partial<GraphState["tick"]>): GraphState => ({
  lastAgentSetpoint: 21,
  lastChangeAt: null,
  holdUntil: null,
  lastOccupancy: null,
  lastDecision: null,
  tick: { now: "2026-12-21T06:09:01.659Z", localTime: "Sun 22:09", status, ...tick },
});

describe("tickRecord", () => {
  it("says what the agent would set, separately from the current setpoint", () => {
    const r = tickRecord(
      state({
        decision,
        decisionReused: true,
        guard: { action: "set", targetCelsius: 21.5, reason: "" },
        applied: { celsius: 21.5, dryRun: true },
      }),
    );
    expect(r.outcome).toBe("would-set");
    expect(r.summary).toBe("would set 21 → 21.5 °C (dry run) (offset +1 °C, reused)");
    expect(r.thermostat).toMatchObject({ currentSetpoint: 21 });
  });
  it("summarizes set, kept and paused ticks", () => {
    expect(tickRecord(state({ decision, applied: { celsius: 21.5, dryRun: false } })).summary).toBe(
      "set 21 → 21.5 °C (offset +1 °C)",
    );
    expect(
      tickRecord(
        state({
          decision: { ...decision, offsetCelsius: 0 },
          guard: {
            action: "keep",
            targetCelsius: 20.5,
            reason: "would be 20.5 °C, but the last change was 10 min ago, less than 40 min",
          },
        }),
      ).summary,
    ).toBe(
      "kept 21 °C: would be 20.5 °C, but the last change was 10 min ago, less than 40 min (offset +0 °C)",
    );
    expect(tickRecord(state({ paused: "outside the schedule" })).summary).toBe(
      "paused: outside the schedule",
    );
    const zero = { ...decision, offsetCelsius: 0 };
    expect(
      tickRecord(state({ decision: zero, applied: { celsius: 20.5, dryRun: false } })).summary,
    ).toBe("set 21 → 20.5 °C, back to the baseline (offset +0 °C)");
    expect(
      tickRecord(state({ decision: zero, applied: { celsius: 20.5, dryRun: true } })).summary,
    ).toBe("would set 21 → 20.5 °C, back to the baseline (dry run) (offset +0 °C)");
    const left = { paused: "nobody is home", lowerTo: 20.5 };
    expect(tickRecord(state({ ...left, applied: { celsius: 20.5, dryRun: false } }))).toMatchObject(
      { outcome: "lowered", summary: "lowered 21 → 20.5 °C, the baseline: nobody is home" },
    );
    expect(tickRecord(state({ ...left, applied: { celsius: 20.5, dryRun: true } }))).toMatchObject({
      outcome: "would-lower",
      summary: "would lower 21 → 20.5 °C, the baseline: nobody is home (dry run)",
    });
    const eco = { paused: "somebody is home: turning Eco off", exitEco: true };
    expect(tickRecord(state({ ...eco, ecoTurnedOff: { dryRun: false } }))).toMatchObject({
      outcome: "eco-off",
      summary: "turned Eco off: somebody is home",
    });
    expect(tickRecord(state({ ...eco, ecoTurnedOff: { dryRun: true } })).outcome).toBe(
      "would-turn-eco-off",
    );
  });
});

describe("describeTick", () => {
  const weather = {
    temperatureCelsius: 3.5,
    apparentTemperatureCelsius: -1.2,
    precipitationMm: 0.4,
    cloudCoverPercent: 90,
    windSpeedKmh: 28,
    windGustsKmh: 45,
    shortwaveRadiationWm2: 0,
    isDay: false,
  };
  it("prints the summary, what the agent saw and Claude's reasoning as plain text", () => {
    const factors = [
      { factor: "wind" as const, effectCelsius: 0.5 },
      { factor: "outdoor_temperature" as const, effectCelsius: 0.5 },
    ];
    const text = describeTick(
      state({
        weather,
        decision: { ...decision, factors },
        applied: { celsius: 21.5, dryRun: true },
      }),
    );
    expect(text).toBe(
      [
        "Sun 22:09  would set 21 → 21.5 °C (dry run) (offset +1 °C)",
        "  Inside:  21 °C, 52 % humidity, heating off, setpoint 21 °C, HEAT, occupied",
        "  Outside: 3.5 °C (feels like -1.2), wind 28 km/h (gusts 45), 90 % cloud, 0.4 mm rain, night",
        "  Claude: windy",
        "  Factors: wind +0.5, outdoor temperature +0.5",
      ].join("\n"),
    );
    expect(text).not.toContain("{");
  });
  it("uses °F for a thermostat in °F", () => {
    const f = {
      ...status,
      temperatureUnit: "FAHRENHEIT" as const,
      heatSetpointCelsius: 20.6,
      ambientCelsius: 20,
    };
    const factors = [
      { factor: "wind" as const, effectCelsius: 1 },
      { factor: "sun" as const, effectCelsius: -0.5 },
    ];
    const s = state({
      status: f,
      weather,
      decision: { ...decision, offsetCelsius: 0.5, factors },
      applied: { celsius: 21.1, dryRun: false },
    });
    expect(describeTick(s)).toBe(
      [
        "Sun 22:09  set 69 → 70 °F (offset +1 °F)",
        "  Inside:  68 °F, 52 % humidity, heating off, setpoint 69 °F, HEAT, occupied",
        "  Outside: 38 °F (feels like 30), wind 28 km/h (gusts 45), 90 % cloud, 0.4 mm rain, night",
        "  Claude: windy",
        "  Factors: wind +2, sun -1",
      ].join("\n"),
    );
    // The record's own fields stay in °C: heating.ts and the eval read them.
    expect(tickRecord(s)).toMatchObject({
      thermostat: { indoor: 20, currentSetpoint: 20.6 },
      decision: { offset: 0.5 },
    });
  });
  it("prints only what a paused tick has", () => {
    expect(describeTick(state({ paused: "outside the schedule" }))).toBe(
      "Sun 22:09  paused: outside the schedule\n  Inside:  21 °C, 52 % humidity, heating off, setpoint 21 °C, HEAT, occupied",
    );
  });
  it("says whether the heating is on in words", () => {
    const inside = (hvacStatus: string) =>
      describeTick(state({ status: { ...status, hvacStatus } })).split("\n")[1];
    expect(inside("HEATING")).toContain(", heating on, ");
    expect(inside("COOLING")).toContain(", cooling on, ");
    expect(inside("OFF")).toContain(", heating off, ");
  });
});
