import type { Config } from "./config.js";
import { isWithinSchedule } from "./schedule.js";

/** Nest setpoints move in 0.5 °C steps. */
export function roundToHalf(celsius: number): number {
  return Math.round(celsius * 2) / 2;
}

const SAME = 0.25; // closer than this counts as the same setpoint

export function sameSetpoint(a: number, b: number): boolean {
  return Math.abs(a - b) < SAME;
}

/**
 * A manual change: the setpoint isn't the one the agent last set (or adopted), and it isn't the
 * baseline either. A return to the baseline is taken to be the Nest's own schedule, not a person.
 */
export function isManualOverride(current: number, lastAgentSetpoint: number | null, baseline: number): boolean {
  if (lastAgentSetpoint === null) return false;
  return !sameSetpoint(current, lastAgentSetpoint) && !sameSetpoint(current, baseline);
}

export interface ThermostatView {
  connectivity: string;
  mode: string;
  eco: string;
  heatSetpointCelsius: number | null;
}

export type GateResult = { paused: false } | { paused: true; reason: string };

/** Pause if any one of these holds: offline, OFF, Eco, not HEAT, outside the schedule, manual-change hold. */
export function gate(
  status: ThermostatView,
  now: Date,
  cfg: Pick<Config, "schedule">,
  timeZone: string,
  holdUntil: string | null,
): GateResult {
  if (status.connectivity === "OFFLINE") return { paused: true, reason: "thermostat offline" };
  if (status.mode === "OFF") return { paused: true, reason: "thermostat is off" };
  if (status.eco === "MANUAL_ECO") return { paused: true, reason: "thermostat is in Eco mode" };
  if (status.mode !== "HEAT") return { paused: true, reason: `thermostat is in ${status.mode} mode (only HEAT is handled)` };
  if (status.heatSetpointCelsius === null) return { paused: true, reason: "thermostat reports no heat setpoint" };
  if (!isWithinSchedule(now, cfg.schedule, timeZone)) return { paused: true, reason: "outside the schedule" };
  if (holdUntil && now < new Date(holdUntil)) return { paused: true, reason: `manual change, holding until ${holdUntil}` };
  return { paused: false };
}

export interface GuardInput {
  offsetCelsius: number;
  currentCelsius: number;
  lastChangeAt: string | null;
  now: Date;
}

export type GuardResult =
  | { action: "set"; targetCelsius: number; reason: string }
  | { action: "keep"; targetCelsius: number; reason: string };

/** Turns the model's offset into a safe setpoint: clamped, rounded, with hysteresis and a rate limit. */
export function guard(
  input: GuardInput,
  cfg: Pick<Config, "baselineCelsius" | "maxOffsetCelsius" | "minCelsius" | "maxCelsius" | "minChangeIntervalMinutes">,
): GuardResult {
  const offset = Number.isFinite(input.offsetCelsius) ? input.offsetCelsius : 0;
  const clampedOffset = Math.max(-cfg.maxOffsetCelsius, Math.min(cfg.maxOffsetCelsius, offset));
  const raw = Math.max(cfg.minCelsius, Math.min(cfg.maxCelsius, cfg.baselineCelsius + clampedOffset));
  const target = roundToHalf(raw);
  if (Math.abs(target - input.currentCelsius) < 0.5) {
    return { action: "keep", targetCelsius: target, reason: `target ${target} °C is within 0.5 °C of the current ${input.currentCelsius} °C` };
  }
  if (input.lastChangeAt) {
    const minutesSince = (input.now.getTime() - new Date(input.lastChangeAt).getTime()) / 60_000;
    if (minutesSince < cfg.minChangeIntervalMinutes) {
      return {
        action: "keep",
        targetCelsius: target,
        reason: `last change ${Math.round(minutesSince)} min ago, less than ${cfg.minChangeIntervalMinutes} min`,
      };
    }
  }
  return { action: "set", targetCelsius: target, reason: `${input.currentCelsius} → ${target} °C` };
}

export interface HashInputs {
  weather: {
    temperatureCelsius: number;
    windSpeedKmh: number;
    windGustsKmh: number;
    cloudCoverPercent: number;
    precipitationMm: number;
    shortwaveRadiationWm2: number;
    isDay: boolean;
  };
  indoorCelsius: number | null;
  indoorHumidityPercent: number | null;
}

function precipBucket(mm: number): number {
  return mm <= 0 ? 0 : mm < 0.5 ? 1 : mm < 2 ? 2 : 3;
}

/**
 * Coarse fingerprint of what the decision depends on. Small changes (a degree of outdoor
 * temperature, a few km/h of wind) give the same key, so the model is only asked again
 * when something it would care about has changed.
 */
export function inputsKey({ weather: w, indoorCelsius, indoorHumidityPercent }: HashInputs): string {
  const r = (x: number, step: number) => Math.round(x / step) * step;
  return [
    r(w.temperatureCelsius, 2),
    r(w.windSpeedKmh, 5),
    r(w.windGustsKmh, 10),
    r(w.cloudCoverPercent, 25),
    precipBucket(w.precipitationMm),
    r(w.shortwaveRadiationWm2, 100),
    w.isDay ? 1 : 0,
    indoorCelsius === null ? "-" : roundToHalf(indoorCelsius),
    indoorHumidityPercent === null ? "-" : r(indoorHumidityPercent, 10),
  ].join("|");
}
