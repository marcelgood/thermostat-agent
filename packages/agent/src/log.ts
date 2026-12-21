import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { GraphState } from "./graph.js";

/** One readable line: what happened this tick. */
export function summary(s: GraphState, outcome: string): string {
  const t = s.tick;
  const current = t.status?.heatSetpointCelsius;
  const offset = t.decision ? ` (offset ${t.decision.offsetCelsius >= 0 ? "+" : ""}${t.decision.offsetCelsius} °C${t.decisionReused ? ", reused" : ""})` : "";
  switch (outcome) {
    case "paused":
      return `paused: ${t.paused}`;
    case "set":
      return `set ${current} → ${t.applied!.celsius} °C${offset}`;
    case "would-set":
      return `would set ${current} → ${t.applied!.celsius} °C (dry run)${offset}`;
    default:
      return `kept ${current} °C: ${t.guard?.reason ?? "no change"}${offset}`;
  }
}

/** One JSON line per tick: what the agent saw, decided and did. */
export function tickRecord(s: GraphState): Record<string, unknown> {
  const t = s.tick;
  const outcome = t.paused
    ? "paused"
    : t.applied
      ? t.applied.dryRun
        ? "would-set"
        : "set"
      : "kept";
  return {
    at: t.now,
    localTime: t.localTime,
    outcome,
    summary: summary(s, outcome),
    paused: t.paused,
    thermostat: t.status && {
      mode: t.status.mode,
      eco: t.status.eco,
      currentSetpoint: t.status.heatSetpointCelsius,
      indoor: t.status.ambientCelsius,
      humidity: t.status.humidityPercent,
      hvac: t.status.hvacStatus,
    },
    weather: t.weather && {
      temp: t.weather.temperatureCelsius,
      feelsLike: t.weather.apparentTemperatureCelsius,
      wind: t.weather.windSpeedKmh,
      gusts: t.weather.windGustsKmh,
      cloud: t.weather.cloudCoverPercent,
      precip: t.weather.precipitationMm,
      sun: t.weather.shortwaveRadiationWm2,
      isDay: t.weather.isDay,
    },
    decision: t.decision && {
      offset: t.decision.offsetCelsius,
      reasoning: t.decision.reasoning,
      factors: t.decision.factors,
      reused: t.decisionReused,
    },
    guard: t.guard,
    applied: t.applied,
    holdUntil: s.holdUntil,
  };
}

export function writeLog(file: string, record: Record<string, unknown>): void {
  const line = JSON.stringify(record);
  console.log(line);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, line + "\n", "utf8");
}
