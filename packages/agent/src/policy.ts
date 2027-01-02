/**
 * The agent's rules, as plain functions with no I/O, so they are easy to test (policy.test.ts):
 *
 * - gate():             whether a tick may change anything at all;
 * - leavingSetpoint():  what to lower the setpoint to when everybody has just left;
 * - isManualOverride(): whether someone changed the setpoint by hand;
 * - guard():            how the model's proposed offset becomes a safe setpoint;
 * - inputsKey():        when the readings have changed enough to ask the model again.
 *
 * graph.ts calls them from its nodes.
 */
import type { Config } from "./config.js";
import { isWithinSchedule, localTime } from "./schedule.js";
import {
  addOffset,
  formatTemperature,
  MIN_CHANGE,
  roundToStep,
  roundWithin,
  type TemperatureUnit,
} from "./units.js";

/**
 * Setpoints closer than this count as the same. Half a Nest step: it absorbs rounding in the
 * reported value (e.g. 21.4999) without hiding a real change of 0.5 °C or 1 °F.
 */
const SAME = 0.25;

export function sameSetpoint(a: number, b: number): boolean {
  return Math.abs(a - b) < SAME;
}

/**
 * A manual change: the setpoint isn't the one the agent last set (or adopted), and it isn't the
 * baseline either. A return to the baseline is taken to be the Nest's own schedule, not a person.
 * With no reference yet (the first run), nothing counts as a manual change. The baseline is
 * compared as the thermostat would show it, rounded to its steps.
 */
export function isManualOverride(
  current: number,
  lastAgentSetpoint: number | null,
  baseline: number,
  unit: TemperatureUnit = "CELSIUS",
): boolean {
  if (lastAgentSetpoint === null) return false;
  return (
    !sameSetpoint(current, lastAgentSetpoint) && !sameSetpoint(current, roundToStep(baseline, unit))
  );
}

/** The parts of the thermostat status that gate() looks at. */
export interface ThermostatView {
  connectivity: string;
  mode: string;
  eco: string;
  occupancy: string;
  heatSetpointCelsius: number | null;
}

/** paused: don't adjust the setpoint this tick. exitEco: turn Eco off instead (see gate()). */
export type GateResult = { paused: false } | { paused: true; reason: string; exitEco?: true };

/**
 * Whether this tick may adjust the thermostat. It pauses if any one of these holds: nobody is
 * home (the occupancy switch is off); the thermostat is offline, off or not in HEAT mode; it has
 * no heat setpoint; the time is outside the schedule; or a manual change is being held. The
 * reason is logged.
 *
 * Eco is handled on its own. The Nest goes into Eco when it hasn't sensed motion for a while,
 * so it can do that while somebody is home but hasn't walked past it, and it notices people
 * coming back later than the occupancy switch does. So whenever the occupancy switch says
 * somebody is home and the Nest is in Eco, the result asks for Eco to be turned off (`exitEco`).
 * Within the schedule only, like everything else.
 *
 * An unknown occupancy (no occupancy switch found) doesn't pause by itself, but then nothing says
 * the Nest is wrong about Eco: the agent leaves it on and pauses.
 */
export function gate(
  status: ThermostatView,
  now: Date,
  cfg: Pick<Config, "schedule">,
  timeZone: string,
  holdUntil: string | null,
): GateResult {
  const inSchedule = isWithinSchedule(now, cfg.schedule, timeZone);
  if (status.connectivity === "OFFLINE") return { paused: true, reason: "thermostat offline" };
  if (status.occupancy === "UNOCCUPIED") return { paused: true, reason: "nobody is home" };
  // Before the mode checks: in Eco the Nest may report its mode differently.
  if (status.eco === "MANUAL_ECO") {
    if (!inSchedule) return { paused: true, reason: "outside the schedule" };
    if (status.occupancy === "OCCUPIED")
      return { paused: true, exitEco: true, reason: "somebody is home: turning Eco off" };
    return { paused: true, reason: "thermostat is in Eco mode (occupancy unknown, so left on)" };
  }
  if (status.mode === "OFF") return { paused: true, reason: "thermostat is off" };
  if (status.mode !== "HEAT")
    return { paused: true, reason: `thermostat is in ${status.mode} mode (only HEAT is handled)` };
  if (status.heatSetpointCelsius === null)
    return { paused: true, reason: "thermostat reports no heat setpoint" };
  if (!inSchedule) return { paused: true, reason: "outside the schedule" };
  if (holdUntil && now < new Date(holdUntil))
    return {
      paused: true,
      reason: `manual change, holding until ${localTime(new Date(holdUntil), timeZone).label}`,
    };
  return { paused: false };
}

/**
 * The setpoint to leave behind when everybody has just left: the baseline, if the setpoint is
 * above it, or null to leave the thermostat alone. The Nest goes into Eco by itself later; until
 * then there is no point in heating an empty house beyond the baseline. That goes for a setpoint
 * someone chose by hand too.
 *
 * Only on the first tick that finds nobody home after one that found somebody home
 * (`lastOccupancy`), and only when the agent would otherwise be running: online, in HEAT mode,
 * not in Eco, within the schedule.
 */
export function leavingSetpoint(
  status: ThermostatView,
  lastOccupancy: string | null,
  now: Date,
  cfg: Pick<Config, "schedule" | "baselineCelsius" | "minCelsius" | "maxCelsius">,
  timeZone: string,
  unit: TemperatureUnit = "CELSIUS",
): number | null {
  if (lastOccupancy !== "OCCUPIED" || status.occupancy !== "UNOCCUPIED") return null;
  // Would anything else have paused this tick?
  if (gate({ ...status, occupancy: "OCCUPIED" }, now, cfg, timeZone, null).paused) return null;
  const baseline = roundWithin(cfg.baselineCelsius, cfg.minCelsius, cfg.maxCelsius, unit);
  return status.heatSetpointCelsius! - baseline >= MIN_CHANGE[unit] ? baseline : null;
}

/**
 * Ticks run on the clock, but each one records the moment it actually started, a few
 * milliseconds late or early. Without this slack, a change two 20-minute ticks after the last
 * one can measure 39.99 minutes and miss a 40-minute limit.
 */
const RATE_LIMIT_SLACK_MINUTES = 1;

export interface GuardInput {
  /** The model's proposed offset from the baseline, in °C. */
  offsetCelsius: number;
  /** The thermostat's setpoint right now. */
  currentCelsius: number;
  /** When the agent last changed the setpoint, if ever. */
  lastChangeAt: string | null;
  now: Date;
  /** The thermostat's unit: which steps it moves in, and how the reason is worded. */
  unit?: TemperatureUnit;
}

/** "set": write targetCelsius. "keep": leave the thermostat as it is; reason says why. */
export type GuardResult =
  | { action: "set"; targetCelsius: number; reason: string }
  | { action: "keep"; targetCelsius: number; reason: string };

/**
 * Turns the model's offset into a safe setpoint. Whatever the model returns, the result:
 *
 * 1. is at most ±maxOffsetCelsius from the baseline (a non-number counts as 0);
 * 2. lies within [minCelsius, maxCelsius];
 * 3. is rounded to the Nest's steps: 0.5 °C, or whole °F if it is set to Fahrenheit.
 *
 * It is only written if it differs from the current setpoint by at least one step (so the setpoint
 * doesn't flip back and forth), and if the last change was at least minChangeIntervalMinutes ago.
 * lastChangeAt is null when there was no change, or when the last one was undone (see graph.ts).
 */
export function guard(
  input: GuardInput,
  cfg: Pick<
    Config,
    | "baselineCelsius"
    | "maxOffsetCelsius"
    | "minCelsius"
    | "maxCelsius"
    | "minChangeIntervalMinutes"
  >,
): GuardResult {
  const unit = input.unit ?? "CELSIUS";
  const show = (celsius: number) => formatTemperature(celsius, unit);
  const offset = Number.isFinite(input.offsetCelsius) ? input.offsetCelsius : 0;
  const clampedOffset = Math.max(-cfg.maxOffsetCelsius, Math.min(cfg.maxOffsetCelsius, offset));
  const raw = Math.max(
    cfg.minCelsius,
    Math.min(cfg.maxCelsius, addOffset(cfg.baselineCelsius, clampedOffset, unit)),
  );
  const target = roundWithin(raw, cfg.minCelsius, cfg.maxCelsius, unit);
  // Hysteresis: ignore changes smaller than one Nest step.
  if (Math.abs(target - input.currentCelsius) < MIN_CHANGE[unit]) {
    return {
      action: "keep",
      targetCelsius: target,
      reason:
        unit === "FAHRENHEIT"
          ? `target ${show(target)} is what is set now`
          : `target ${show(target)} is within 0.5 °C of the current ${show(input.currentCelsius)}`,
    };
  }
  // Rate limit: at most one change per minChangeIntervalMinutes, give or take RATE_LIMIT_SLACK_MINUTES.
  if (input.lastChangeAt) {
    const minutesSince = (input.now.getTime() - new Date(input.lastChangeAt).getTime()) / 60_000;
    if (minutesSince < cfg.minChangeIntervalMinutes - RATE_LIMIT_SLACK_MINUTES) {
      return {
        action: "keep",
        targetCelsius: target,
        // Rounded down, so the minutes shown are always fewer than the limit (rounding once gave
        // "last change 40 min ago, less than 40 min"), whatever the slack.
        // Names the target, or the headline ("kept 21 °C") and the model's reasoning (which
        // argues for the target) seem to contradict each other.
        reason:
          `would be ${show(target)}, but the last change was ${Math.floor(minutesSince)} min ago, ` +
          `less than ${cfg.minChangeIntervalMinutes} min`,
      };
    }
  }
  return {
    action: "set",
    targetCelsius: target,
    reason: `${show(input.currentCelsius)} → ${show(target)}`,
  };
}

/**
 * The thresholds the prompt names (prompt.ts quotes these values). inputsKey() puts a step edge
 * on each of them, so crossing one always asks the model again instead of reusing an answer
 * given on the other side of it.
 */
export const THRESHOLDS = {
  /** Wind has little effect below this (km/h). */
  windLittleKmh: 15,
  /** Wind is noticeable from this (km/h). */
  windNoticeableKmh: 25,
  /** Gusts are strong from this (km/h). */
  gustsStrongKmh: 40,
  /** Outdoor temperatures below this are cold (°C). */
  coldCelsius: 5,
  /**
   * From this outdoor temperature up (°C), overcast or darkness alone is no reason to raise the
   * offset: a mild overcast winter day in the San Francisco Bay Area is 14 to 17 °C.
   */
  overcastHarmlessCelsius: 14,
  /** Outdoor temperatures above this are mild (°C). */
  mildCelsius: 15,
  /** Solar radiation above this is strong sun (W/m²). */
  strongSunWm2: 300,
  /**
   * A room this much above both the setpoint and the baseline (°C) is warmed by something other
   * than the heating. The setpoint alone isn't enough: after the night setback it is so low that a
   * room still holding yesterday's heat is well above it.
   */
  warmRoomCelsius: 1,
} as const;

/** The readings a decision depends on, for inputsKey(). */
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
  /** The thermostat's current setpoint, for the warm-room rule. */
  setpointCelsius: number | null;
  /** The configured baseline, for the warm-room rule. */
  baselineCelsius: number;
}

/** Precipitation in four bands: none, drizzle (< 0.5 mm), rain (< 2 mm), heavy rain. */
function precipBucket(mm: number): number {
  return mm <= 0 ? 0 : mm < 0.5 ? 1 : mm < 2 ? 2 : 3;
}

/**
 * The step `x` falls in, on a grid of `step` with an edge at `anchor`: [anchor, anchor + step)
 * is one step, and so on both ways. With the anchor on a threshold, every threshold that is a
 * whole number of steps from it is an edge too.
 */
export function step(x: number, size: number, anchor = 0): number {
  return Math.floor((x - anchor) / size);
}

/**
 * Coarse fingerprint of what the decision depends on. Small changes (a degree of outdoor
 * temperature, a few km/h of wind) give the same key, so the model is only asked again
 * when something it would care about has changed.
 *
 * The steps are laid out so that every threshold in THRESHOLDS is an edge:
 * - outdoor temperature: 2 °C, from 5 °C (so 15 °C is an edge too), plus an edge at 14 °C, where
 *   overcast stops counting;
 * - wind and gusts: 5 km/h (15, 25 and 40 are edges);
 * - sun: 100 W/m² (300 is an edge);
 * - whether the room is warm enough for the warm-room rule.
 * The rest have no threshold in the prompt: cloud in 25 % steps, precipitation in bands,
 * day/night, indoor temperature 0.5 °C, indoor humidity 10 %.
 */
export function inputsKey({
  weather: w,
  indoorCelsius,
  indoorHumidityPercent,
  setpointCelsius,
  baselineCelsius,
}: HashInputs): string {
  const warmRoom =
    indoorCelsius !== null &&
    setpointCelsius !== null &&
    indoorCelsius - Math.max(setpointCelsius, baselineCelsius) >= THRESHOLDS.warmRoomCelsius;
  return [
    step(w.temperatureCelsius, 2, THRESHOLDS.coldCelsius),
    w.temperatureCelsius >= THRESHOLDS.overcastHarmlessCelsius ? "mild" : "",
    step(w.windSpeedKmh, 5),
    step(w.windGustsKmh, 5),
    step(w.cloudCoverPercent, 25, 12.5),
    precipBucket(w.precipitationMm),
    step(w.shortwaveRadiationWm2, 100),
    w.isDay ? 1 : 0,
    indoorCelsius === null ? "-" : step(indoorCelsius, 0.5, 0.25),
    indoorHumidityPercent === null ? "-" : step(indoorHumidityPercent, 10, 5),
    warmRoom ? "warm" : "",
  ].join("|");
}
