/**
 * The schedule: whether a moment falls inside the configured windows, in the home's local time.
 * The timezone comes from the home's location, not from the machine the agent runs on, so the
 * schedule is right in a container running in UTC too, and across daylight saving changes.
 */
import { WEEKDAYS, type Schedule, type Weekday, type Window } from "./config.js";

/** A moment as the clock on the wall at home shows it. */
export interface LocalTime {
  weekday: Weekday;
  /** Minutes since local midnight. */
  minutes: number;
  /** e.g. "Sat 14:05". */
  label: string;
}

/**
 * Converts a moment to the weekday and time of day in `timeZone` (an IANA name, e.g.
 * "America/Los_Angeles").
 */
export function localTime(now: Date, timeZone: string): LocalTime {
  // Intl does the timezone and daylight saving arithmetic; we only pick the parts out.
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23", // 00–23, so midnight is "00", not "24"
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const weekday = get("weekday").toLowerCase().slice(0, 3) as Weekday;
  if (!WEEKDAYS.includes(weekday)) throw new Error(`Unexpected weekday "${get("weekday")}"`);
  const hour = Number(get("hour"));
  const minute = Number(get("minute"));
  return {
    weekday,
    minutes: hour * 60 + minute,
    label: `${get("weekday")} ${get("hour")}:${get("minute")}`,
  };
}

/** "HH:MM" to minutes since midnight. */
function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h! * 60 + m!;
}

/** The windows for a weekday: its override if it has one, else the default. */
function windowsFor(schedule: Schedule, day: Weekday): Window[] {
  return schedule.overrides[day] ?? schedule.default;
}

/**
 * Whether `now` is inside the schedule. Windows are start-inclusive, end-exclusive, in the
 * location's local time: 08:00–23:45 includes 08:00 and 23:44, not 23:45.
 *
 * A window whose end is before its start runs past midnight (e.g. 18:00–01:00). It belongs to
 * the day it starts on: Friday's 18:00–01:00 covers Friday evening and the first hour of
 * Saturday, even if Saturday has an override.
 */
export function isWithinSchedule(now: Date, schedule: Schedule, timeZone: string): boolean {
  const t = localTime(now, timeZone);
  // Today's windows; a window running past midnight only counts from its start until midnight here.
  const today = windowsFor(schedule, t.weekday).some((w) => {
    const start = toMinutes(w.start);
    const end = toMinutes(w.end);
    return start <= end ? t.minutes >= start && t.minutes < end : t.minutes >= start;
  });
  if (today) return true;
  // The early-morning part of yesterday's windows that run past midnight.
  const yesterday = WEEKDAYS[(WEEKDAYS.indexOf(t.weekday) + 6) % 7]!;
  return windowsFor(schedule, yesterday).some(
    (w) => toMinutes(w.start) > toMinutes(w.end) && t.minutes < toMinutes(w.end),
  );
}
