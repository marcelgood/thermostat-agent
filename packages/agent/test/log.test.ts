import { describe, expect, it } from "vitest";
import type { GraphState } from "../src/graph.js";
import { tickRecord } from "../src/log.js";

const status = { deviceId: "t1", displayName: "x", connectivity: "ONLINE", mode: "HEAT", eco: "OFF", occupancy: "OCCUPIED", heatSetpointCelsius: 21, ambientCelsius: 21, humidityPercent: 52, hvacStatus: "OFF" };
const decision = { offsetCelsius: 1, reasoning: "windy", factors: [], at: "", inputsKey: "" };
const state = (tick: Partial<GraphState["tick"]>): GraphState => ({
  lastAgentSetpoint: 21,
  lastChangeAt: null,
  holdUntil: null,
  lastDecision: null,
  tick: { now: "2026-12-21T06:09:01.659Z", localTime: "Sun 22:09", status, ...tick },
});

describe("tickRecord", () => {
  it("says what the agent would set, separately from the current setpoint", () => {
    const r = tickRecord(state({ decision, decisionReused: true, guard: { action: "set", targetCelsius: 21.5, reason: "" }, applied: { celsius: 21.5, dryRun: true } }));
    expect(r.outcome).toBe("would-set");
    expect(r.summary).toBe("would set 21 → 21.5 °C (dry run) (offset +1 °C, reused)");
    expect(r.thermostat).toMatchObject({ currentSetpoint: 21 });
  });
  it("summarizes set, kept and paused ticks", () => {
    expect(tickRecord(state({ decision, applied: { celsius: 21.5, dryRun: false } })).summary).toBe("set 21 → 21.5 °C (offset +1 °C)");
    expect(tickRecord(state({ decision: { ...decision, offsetCelsius: 0 }, guard: { action: "keep", targetCelsius: 20.5, reason: "last change 10 min ago" } })).summary).toBe("kept 21 °C: last change 10 min ago (offset +0 °C)");
    expect(tickRecord(state({ paused: "outside the schedule" })).summary).toBe("paused: outside the schedule");
    const eco = { paused: "somebody is home: turning Eco off", exitEco: true };
    expect(tickRecord(state({ ...eco, ecoTurnedOff: { dryRun: false } }))).toMatchObject({ outcome: "eco-off", summary: "turned Eco off: somebody is home" });
    expect(tickRecord(state({ ...eco, ecoTurnedOff: { dryRun: true } })).outcome).toBe("would-turn-eco-off");
  });
});
