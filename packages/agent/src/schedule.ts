import { WEEKDAYS, type Schedule, type Weekday, type Window } from "./config.js";

export interface LocalTime {
  weekday: Weekday;
  /** Minutes since local midnight. */
  minutes: number;
  /** e.g. "Sat 14:05". */
  label: string;
}

export function localTime(now: Date, timeZone: string): LocalTime {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const weekday = get("weekday").toLowerCase().slice(0, 3) as Weekday;
  if (!WEEKDAYS.includes(weekday)) throw new Error(`Unexpected weekday "${get("weekday")}"`);
  const hour = Number(get("hour"));
  const minute = Number(get("minute"));
  return { weekday, minutes: hour * 60 + minute, label: `${get("weekday")} ${get("hour")}:${get("minute")}` };
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h! * 60 + m!;
}

function windowsFor(schedule: Schedule, day: Weekday): Window[] {
  return schedule.overrides[day] ?? schedule.default;
}

/**
 * Windows are start-inclusive, end-exclusive, in the location's local time. A window whose end
 * is before its start runs past midnight; its early-morning part counts for the next day.
 */
export function isWithinSchedule(now: Date, schedule: Schedule, timeZone: string): boolean {
  const t = localTime(now, timeZone);
  const today = windowsFor(schedule, t.weekday).some((w) => {
    const start = toMinutes(w.start);
    const end = toMinutes(w.end);
    return start <= end ? t.minutes >= start && t.minutes < end : t.minutes >= start;
  });
  if (today) return true;
  const yesterday = WEEKDAYS[(WEEKDAYS.indexOf(t.weekday) + 6) % 7]!;
  return windowsFor(schedule, yesterday).some((w) => toMinutes(w.start) > toMinutes(w.end) && t.minutes < toMinutes(w.end));
}
