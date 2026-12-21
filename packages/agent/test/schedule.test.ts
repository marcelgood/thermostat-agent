import { describe, expect, it } from "vitest";
import { ScheduleSchema } from "../src/config.js";
import { isWithinSchedule, localTime } from "../src/schedule.js";

const LA = "America/Los_Angeles";
const daily = ScheduleSchema.parse({ default: [{ start: "08:00", end: "23:45" }] });

// 2027-01-13 is a Wednesday. PST is UTC-8, so 08:00 local is 16:00Z.
const winter = (hhmm: string, day = 13) => {
  const [h, m] = hhmm.split(":").map(Number);
  return new Date(Date.UTC(2027, 0, day, h! + 8, m!));
};

describe("isWithinSchedule", () => {
  it("starts at 08:00 and ends before 23:45 local time", () => {
    expect(isWithinSchedule(winter("07:59"), daily, LA)).toBe(false);
    expect(isWithinSchedule(winter("08:00"), daily, LA)).toBe(true);
    expect(isWithinSchedule(winter("23:44"), daily, LA)).toBe(true);
    expect(isWithinSchedule(winter("23:45"), daily, LA)).toBe(false);
  });

  it("uses the location's time zone, including daylight saving time", () => {
    // 2027-07-14 (Wednesday) is PDT, UTC-7: 15:00Z is 08:00 local.
    expect(isWithinSchedule(new Date("2027-07-14T15:00:00Z"), daily, LA)).toBe(true);
    expect(isWithinSchedule(new Date("2027-07-14T14:59:00Z"), daily, LA)).toBe(false);
    // The same UTC time in winter is 07:00 local.
    expect(isWithinSchedule(new Date("2027-01-13T15:00:00Z"), daily, LA)).toBe(false);
    expect(localTime(new Date("2027-07-14T15:00:00Z"), LA).label).toBe("Wed 08:00");
  });

  it("lets a weekday override replace the default windows", () => {
    const s = ScheduleSchema.parse({
      default: [{ start: "08:00", end: "23:45" }],
      overrides: { sat: [{ start: "09:30", end: "23:45" }], sun: [] },
    });
    // 2027-01-16 is a Saturday, 2027-01-17 a Sunday.
    expect(isWithinSchedule(winter("09:00", 16), s, LA)).toBe(false);
    expect(isWithinSchedule(winter("09:30", 16), s, LA)).toBe(true);
    expect(isWithinSchedule(winter("12:00", 17), s, LA)).toBe(false);
    expect(isWithinSchedule(winter("09:00", 13), s, LA)).toBe(true);
  });

  it("handles a window past midnight", () => {
    const s = ScheduleSchema.parse({ default: [{ start: "18:00", end: "01:00" }] });
    expect(isWithinSchedule(winter("23:30"), s, LA)).toBe(true);
    expect(isWithinSchedule(winter("00:30"), s, LA)).toBe(true);
    expect(isWithinSchedule(winter("01:00"), s, LA)).toBe(false);
    expect(isWithinSchedule(winter("12:00"), s, LA)).toBe(false);
  });
});
