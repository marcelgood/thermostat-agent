/**
 * How fast the heating warms the house, learned from the decision log: every tick logs the
 * indoor temperature and whether the heating is running, paused ticks included. The model gets
 * the result with each decision (Situation.heatingResponse), so it knows how slowly a change in
 * the setpoint takes effect.
 *
 * A warm-up run is a stretch of ticks with the heating running. The Nest reports the indoor
 * temperature in steps (0.5 °C or 1 °F), so a run is measured between the ticks where the reading goes up:
 * between the first and the last of those, the room warmed by exactly that many steps. That
 * leaves out the time before the first step, which depends on where in a step the room started.
 * A run needs at least two steps up to be measured, so short runs that only hold the temperature
 * don't count.
 *
 * Runs are averaged in two groups: after the heating has been off for a long time (usually the
 * night setback, when walls and furniture have cooled too) and the rest. The average weighs
 * recent runs more (a half-life of 6 weeks) and drops runs older than 6 months, so it follows
 * the equipment as it ages, and config.heatingChangedOn drops everything before a known change.
 */
import { existsSync, readFileSync } from "node:fs";

/** One tick's reading. */
export interface Sample {
  /** Milliseconds since the epoch. */
  at: number;
  indoorCelsius: number | null;
  /** OFF, HEATING or COOLING; null when unknown. */
  hvac: string | null;
  /** Outdoor temperature, when the tick read the weather (paused ticks don't). */
  outdoorCelsius?: number;
}

/** One measured warm-up run. */
export interface Run {
  /** When the heating started and stopped, ms since the epoch. */
  start: number;
  end: number;
  /** Hours it took to warm the room by 1 °C. */
  hoursPerDegree: number;
  /** The heating had been off for at least LONG_OFF_HOURS before it started. */
  afterLongOff: boolean;
  /** The mean outdoor temperature over the run, if known. */
  outdoorCelsius?: number;
}

/** The average of one group of runs, as the model gets it. */
export interface Band {
  /** Hours to warm the room by 1 °C, to 0.1 h. */
  hoursPerDegree: number;
  /** How many runs it is based on. */
  runs: number;
  /** The date of the latest run, YYYY-MM-DD (UTC). */
  lastRun: string;
  /** The mean outdoor temperature during those runs, to 1 °C. */
  outdoorCelsius?: number;
}

/** What the model gets; a group without enough runs is left out. */
export interface HeatingResponse {
  /** Warming up after the heating has been off for LONG_OFF_HOURS or more (usually the night). */
  afterLongOff?: Band;
  /** Warming up when the heating ran less than LONG_OFF_HOURS ago. */
  houseWarm?: Band;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/**
 * The least a measured run must rise: one step of the Nest's indoor temperature, 0.5 °C or 1 °F
 * (0.56 °C), less a little for readings rounded to 0.1 °C.
 */
const MIN_RISE_CELSIUS = 0.4;
/** Ticks are 20 minutes apart; a longer gap (a restart, an error) breaks a run. */
const MAX_GAP_MS = 45 * 60_000;
/** Off this long before a run counts as a cold start. The night setback is about 9 hours. */
export const LONG_OFF_HOURS = 6;
/** Recent runs count more: a run this many days old counts half as much as one from today. */
export const HALF_LIFE_DAYS = 42;
/** Runs older than this are ignored. */
export const MAX_AGE_DAYS = 183;
/** A group needs this many runs before the model gets its average. */
export const MIN_RUNS = 2;

/**
 * A sample from one line of the decision log (log.ts tickRecord), or null for a line without
 * a thermostat reading (an error).
 */
export function sampleFromRecord(record: unknown): Sample | null {
  const r = record as {
    at?: string;
    thermostat?: { indoor?: number | null; hvac?: string | null };
    weather?: { temp?: number };
  };
  if (!r?.at || !r.thermostat) return null;
  const at = Date.parse(r.at);
  if (Number.isNaN(at)) return null;
  return {
    at,
    indoorCelsius: r.thermostat.indoor ?? null,
    hvac: r.thermostat.hvac ?? null,
    ...(typeof r.weather?.temp === "number" && { outdoorCelsius: r.weather.temp }),
  };
}

/**
 * Measures one run: `run` is the ticks with the heating on, and `after` the first tick after
 * them. Null if it can't be measured (a gap, a reading going down, fewer than two steps up).
 */
function measure(run: Sample[], after: Sample, before: Sample[]): Run | null {
  const seq = [...run, after];
  // Steps up: when they were seen, and how far the room had risen by then.
  const steps: { at: number; rise: number }[] = [];
  let rise = 0;
  for (let i = 1; i < seq.length; i++) {
    const prev = seq[i - 1]!;
    const cur = seq[i]!;
    if (cur.at - prev.at > MAX_GAP_MS || prev.indoorCelsius === null || cur.indoorCelsius === null)
      return null;
    const d = cur.indoorCelsius - prev.indoorCelsius;
    if (d < 0) return null; // the reading hovering between two steps: not a clean warm-up
    if (d > 0) {
      rise += d;
      steps.push({ at: cur.at, rise });
    }
  }
  if (steps.length < 2) return null;
  const first = steps[0]!;
  const last = steps.at(-1)!;
  const degrees = last.rise - first.rise;
  if (degrees < MIN_RISE_CELSIUS) return null;

  // A cold start: no heating in the LONG_OFF_HOURS before, and the log goes back that far.
  const start = run[0]!.at;
  const since = start - LONG_OFF_HOURS * HOUR;
  const earlier = before.filter((s) => s.at < start);
  if (!earlier.length) return null;
  const heatedRecently = earlier.some((s) => s.at >= since && s.hvac === "HEATING");
  const reachesBack = earlier[0]!.at <= since;
  if (!heatedRecently && !reachesBack) return null; // can't tell

  const outdoor = seq.flatMap((s) => (s.outdoorCelsius === undefined ? [] : [s.outdoorCelsius]));
  return {
    start,
    end: after.at,
    hoursPerDegree: (last.at - first.at) / HOUR / degrees,
    afterLongOff: !heatedRecently,
    ...(outdoor.length && { outdoorCelsius: outdoor.reduce((a, b) => a + b, 0) / outdoor.length }),
  };
}

/** The finished warm-up runs in a series of samples, oldest first. A run still going isn't measured. */
export function findRuns(samples: Sample[]): Run[] {
  const runs: Run[] = [];
  let i = 0;
  while (i < samples.length) {
    if (samples[i]!.hvac !== "HEATING") {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < samples.length && samples[j + 1]!.hvac === "HEATING") j++;
    const after = samples[j + 1];
    if (after) {
      const r = measure(samples.slice(i, j + 1), after, samples.slice(0, i));
      if (r) runs.push(r);
    }
    i = j + 1;
  }
  return runs;
}

/** Rounds to `decimals` places, without the float noise of multiplying back (3.3000000000000003). */
const round = (x: number, decimals: number) => Math.round(x * 10 ** decimals) / 10 ** decimals;

/** One group's weighted average, or undefined with fewer than MIN_RUNS runs. */
function band(runs: Run[], now: number): Band | undefined {
  if (runs.length < MIN_RUNS) return undefined;
  // Average the rates (°C per hour), not the hours, so one slow outlier doesn't dominate.
  let weight = 0;
  let rate = 0;
  let outdoorWeight = 0;
  let outdoor = 0;
  for (const r of runs) {
    const w = 0.5 ** ((now - r.end) / DAY / HALF_LIFE_DAYS);
    weight += w;
    rate += w / r.hoursPerDegree;
    if (r.outdoorCelsius !== undefined) {
      outdoorWeight += w;
      outdoor += w * r.outdoorCelsius;
    }
  }
  return {
    hoursPerDegree: round(weight / rate, 1),
    runs: runs.length,
    lastRun: new Date(Math.max(...runs.map((r) => r.end))).toISOString().slice(0, 10),
    ...(outdoorWeight && { outdoorCelsius: round(outdoor / outdoorWeight, 0) }),
  };
}

/**
 * The model's view of the runs at `now`: the recent ones (MAX_AGE_DAYS, and none before
 * `changedOn`, a YYYY-MM-DD date), averaged per group. Undefined when no group has enough runs.
 */
export function heatingResponse(
  runs: Run[],
  now: Date,
  changedOn?: string,
): HeatingResponse | undefined {
  const from = Math.max(
    now.getTime() - MAX_AGE_DAYS * DAY,
    changedOn ? Date.parse(changedOn) : -Infinity,
  );
  const recent = runs.filter((r) => r.start >= from && r.end <= now.getTime());
  const afterLongOff = band(
    recent.filter((r) => r.afterLongOff),
    now.getTime(),
  );
  const houseWarm = band(
    recent.filter((r) => !r.afterLongOff),
    now.getTime(),
  );
  if (!afterLongOff && !houseWarm) return undefined;
  return { ...(afterLongOff && { afterLongOff }), ...(houseWarm && { houseWarm }) };
}

/**
 * The agent's running record: the samples from the decision log, read once at startup, and each
 * new tick's added as it is logged. Only the last MAX_AGE_DAYS are kept.
 */
export class HeatingHistory {
  private samples: Sample[] = [];
  private runs: Run[] = [];

  /** Reads a decision log (one JSON line per tick); a missing file is an empty history. */
  static fromLog(file: string): HeatingHistory {
    const h = new HeatingHistory();
    if (!existsSync(file)) return h;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        h.add(JSON.parse(line));
      } catch {
        // A damaged line (a crash mid-write) is skipped.
      }
    }
    return h;
  }

  /** Adds one decision-log record. */
  add(record: unknown): void {
    const s = sampleFromRecord(record);
    if (!s) return;
    const prev = this.samples.at(-1);
    if (prev && s.at <= prev.at) return; // out of order or repeated
    this.samples.push(s);
    // A run ends with the first tick without heating: measure it then.
    if (prev?.hvac === "HEATING" && s.hvac !== "HEATING") {
      const last = findRuns(this.samples.slice(this.lastRunStart()));
      const run = last.at(-1);
      if (run && run.end === s.at) this.runs.push(run);
    }
    const keepFrom = s.at - MAX_AGE_DAYS * DAY;
    if (this.samples[0]!.at < keepFrom) this.samples = this.samples.filter((x) => x.at >= keepFrom);
    if (this.runs[0] && this.runs[0].start < keepFrom)
      this.runs = this.runs.filter((r) => r.start >= keepFrom);
  }

  /**
   * Where to start looking for the run that just ended: far enough back to include it and the
   * LONG_OFF_HOURS before it.
   */
  private lastRunStart(): number {
    let i = this.samples.length - 2;
    while (i > 0 && this.samples[i - 1]!.hvac === "HEATING") i--;
    const start = this.samples[i]?.at ?? 0;
    const from = start - (LONG_OFF_HOURS + 1) * HOUR;
    const idx = this.samples.findIndex((x) => x.at >= from);
    return Math.max(0, idx - 1);
  }

  response(now: Date, changedOn?: string): HeatingResponse | undefined {
    return heatingResponse(this.runs, now, changedOn);
  }

  /** The measured runs, oldest first (for the tests and for checking the numbers). */
  measuredRuns(): readonly Run[] {
    return this.runs;
  }
}
