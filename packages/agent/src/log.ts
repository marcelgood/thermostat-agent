/**
 * The decision log. Each tick appends one JSON line to data/decisions.log, recording what the
 * agent saw, what the model proposed, what the guard made of it and what was written: enough to
 * judge and tune the agent's behaviour afterwards. stdout (`docker compose logs`) gets the same
 * tick as a few lines of plain text (describeTick). The text, the record's summary included, is
 * in the thermostat's unit; the record's other fields are always in °C.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { GraphState } from "./graph.js";
import { difference, formatTemperature, type TemperatureUnit } from "./units.js";

const unitOf = (s: GraphState): TemperatureUnit => s.tick.status?.temperatureUnit ?? "CELSIUS";
const SYMBOL: Record<TemperatureUnit, string> = { CELSIUS: "°C", FAHRENHEIT: "°F" };

/** One readable line: what happened this tick, e.g. "would set 21 → 21.5 °C (dry run) (offset +1 °C)". */
export function summary(s: GraphState, outcome: string): string {
  const t = s.tick;
  const unit = unitOf(s);
  const show = (c: number | null | undefined) =>
    c === null || c === undefined ? `${c}` : formatTemperature(c, unit);
  const current = show(t.status?.heatSetpointCelsius);
  /** The current setpoint without its unit, for "21 → 21.5 °C". */
  const from = current.replace(/ °[CF]$/, "");
  const offset = t.decision
    ? ` (offset ${signed(difference(t.decision.offsetCelsius, unit))} ${SYMBOL[unit]}${t.decisionReused ? ", reused" : ""})`
    : "";
  // An offset of 0 that still changes the setpoint is a return to the baseline: say so, or the
  // headline reads like a change nothing asked for.
  const back = t.decision?.offsetCelsius === 0 ? ", back to the baseline" : "";
  switch (outcome) {
    case "paused":
      return `paused: ${t.paused}`;
    case "eco-off":
      return "turned Eco off: somebody is home";
    case "would-turn-eco-off":
      return "would turn Eco off: somebody is home (dry run)";
    case "lowered":
      return `lowered ${from} → ${show(t.applied!.celsius)}, the baseline: nobody is home`;
    case "would-lower":
      return `would lower ${from} → ${show(t.applied!.celsius)}, the baseline: nobody is home (dry run)`;
    case "set":
      return `set ${from} → ${show(t.applied!.celsius)}${back}${offset}`;
    case "would-set":
      return `would set ${from} → ${show(t.applied!.celsius)}${back} (dry run)${offset}`;
    default:
      return `kept ${current}: ${t.guard?.reason ?? "no change"}${offset}`;
  }
}

/**
 * eco-off / would-turn-eco-off: exitEco ran (live / dry run); lowered / would-lower:
 * lowerSetpoint ran (live / dry run); paused: the gate stopped the tick;
 * set / would-set: apply ran (live / dry run); kept: the guard decided not to change anything.
 */
export function outcomeOf(s: GraphState): string {
  const t = s.tick;
  return t.ecoTurnedOff
    ? t.ecoTurnedOff.dryRun
      ? "would-turn-eco-off"
      : "eco-off"
    : t.lowerTo !== undefined && t.applied
      ? t.applied.dryRun
        ? "would-lower"
        : "lowered"
      : t.paused
        ? "paused"
        : t.applied
          ? t.applied.dryRun
            ? "would-set"
            : "set"
          : "kept";
}

/** One JSON line per tick: what the agent saw, decided and did. */
export function tickRecord(s: GraphState): Record<string, unknown> {
  const t = s.tick;
  const outcome = outcomeOf(s);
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
    // Everything the model was sent, when it was asked: npm run eval:capture turns it into an eval case.
    situation: t.situation,
  };
}

const signed = (n: number) => `${n >= 0 ? "+" : ""}${n}`;
const known = <T>(v: T | null | undefined, f: (v: T) => string) =>
  v === null || v === undefined ? null : f(v);
const joined = (parts: (string | null)[]) => parts.filter((p) => p !== null).join(", ");

/** What the heating is doing, in words: the thermostat reports OFF, HEATING or COOLING. */
const HVAC_TEXT: Record<string, string> = {
  OFF: "heating off",
  HEATING: "heating on",
  COOLING: "cooling on",
};
const hvacText = (status: string) => HVAC_TEXT[status] ?? status.toLowerCase();

/**
 * The tick for people: a headline (the summary) and, indented below it, what the agent saw and
 * why it decided as it did. This is what stdout (`docker compose logs`) shows.
 */
export function describeTick(s: GraphState): string {
  const t = s.tick;
  const lines = [`${t.localTime ?? t.now}  ${summary(s, outcomeOf(s))}`];
  const th = t.status;
  const unit = unitOf(s);
  const show = (c: number) => formatTemperature(c, unit);
  if (th) {
    lines.push(
      "  Inside:  " +
        joined([
          known(th.ambientCelsius, show),
          known(th.humidityPercent, (h) => `${h} % humidity`),
          known(th.hvacStatus, hvacText),
          known(th.heatSetpointCelsius, (c) => `setpoint ${show(c)}`),
          `${th.mode}${th.eco !== "OFF" ? `, Eco ${th.eco}` : ""}`,
          th.occupancy.toLowerCase(),
        ]),
    );
  }
  const w = t.weather;
  if (w) {
    lines.push(
      "  Outside: " +
        joined([
          `${show(w.temperatureCelsius)} (feels like ${show(w.apparentTemperatureCelsius).replace(/ °[CF]$/, "")})`,
          `wind ${w.windSpeedKmh} km/h (gusts ${w.windGustsKmh})`,
          `${w.cloudCoverPercent} % cloud`,
          w.precipitationMm > 0 ? `${w.precipitationMm} mm rain` : "dry",
          w.isDay ? `sun ${w.shortwaveRadiationWm2} W/m²` : "night",
        ]),
    );
  }
  const d = t.decision;
  if (d) {
    lines.push(`  Claude${t.decisionReused ? " (earlier answer, reused)" : ""}: ${d.reasoning}`);
    if (d.factors.length)
      lines.push(
        "  Factors: " +
          d.factors
            .map(
              (f) =>
                `${f.factor.replaceAll("_", " ")} ${signed(difference(f.effectCelsius, unit))}`,
            )
            .join(", "),
      );
  }
  if (t.holdUntilLocal && !t.paused?.startsWith("manual change"))
    lines.push(`  Holding a manual change until ${t.holdUntilLocal}`);
  return lines.join("\n");
}

/** Prints `text` to stdout and appends the record to `file` as one JSON line. */
export function writeLog(file: string, record: Record<string, unknown>, text: string): void {
  console.log(text);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(record) + "\n", "utf8");
}
