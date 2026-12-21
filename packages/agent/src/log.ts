/**
 * The decision log: one JSON line per tick, to stdout (so `docker compose logs` shows it) and to
 * data/decisions.log. It records what the agent saw, what the model proposed, what the guard
 * made of it and what was written: enough to judge and tune the agent's behaviour afterwards.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { GraphState } from "./graph.js";

/** One readable line: what happened this tick, e.g. "would set 21 → 21.5 °C (dry run) (offset +1 °C)". */
export function summary(s: GraphState, outcome: string): string {
  const t = s.tick;
  const current = t.status?.heatSetpointCelsius;
  const offset = t.decision ? ` (offset ${t.decision.offsetCelsius >= 0 ? "+" : ""}${t.decision.offsetCelsius} °C${t.decisionReused ? ", reused" : ""})` : "";
  switch (outcome) {
    case "paused":
      return `paused: ${t.paused}`;
    case "eco-off":
      return "turned Eco off: somebody is home";
    case "would-turn-eco-off":
      return "would turn Eco off: somebody is home (dry run)";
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
  // eco-off / would-turn-eco-off: exitEco ran (live / dry run); paused: the gate stopped the
  // tick; set / would-set: apply ran (live / dry run); kept: the guard decided not to change anything.
  const outcome = t.ecoTurnedOff
    ? t.ecoTurnedOff.dryRun
      ? "would-turn-eco-off"
      : "eco-off"
    : t.paused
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
      occupancy: t.status.occupancy,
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

/** Prints the record as one JSON line and appends it to `file`. */
export function writeLog(file: string, record: Record<string, unknown>): void {
  const line = JSON.stringify(record);
  console.log(line);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, line + "\n", "utf8");
}
