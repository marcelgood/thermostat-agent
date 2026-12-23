import { describe, expect, it } from "vitest";
import { ScheduleSchema } from "../src/config.js";
import { gate, guard, inputsKey, isManualOverride, roundToHalf } from "../src/policy.js";

const cfg = {
  baselineCelsius: 20.5,
  maxOffsetCelsius: 1.5,
  minCelsius: 18,
  maxCelsius: 22.5,
  minChangeIntervalMinutes: 40,
  schedule: ScheduleSchema.parse({ default: [{ start: "08:00", end: "23:45" }] }),
};
const LA = "America/Los_Angeles";
const noon = new Date("2027-01-13T20:00:00Z"); // 12:00 PST
const night = new Date("2027-01-14T07:00:00Z"); // 23:00 PST on the 13th
const heating = { connectivity: "ONLINE", mode: "HEAT", eco: "OFF", occupancy: "OCCUPIED", heatSetpointCelsius: 20.5 };

describe("roundToHalf", () => {
  it("rounds to Nest's 0.5 °C steps", () => {
    expect(roundToHalf(20.74)).toBe(20.5);
    expect(roundToHalf(20.75)).toBe(21);
    expect(roundToHalf(21.2)).toBe(21);
  });
});

describe("guard", () => {
  const base = { currentCelsius: 20.5, lastChangeAt: null, now: noon };

  it("clamps the offset to ±maxOffset and rounds", () => {
    expect(guard({ ...base, offsetCelsius: 5 }, cfg)).toMatchObject({ action: "set", targetCelsius: 22 });
    expect(guard({ ...base, offsetCelsius: -5 }, cfg)).toMatchObject({ action: "set", targetCelsius: 19 });
    expect(guard({ ...base, offsetCelsius: 0.8 }, cfg)).toMatchObject({ action: "set", targetCelsius: 21.5 });
  });

  it("clamps to minCelsius/maxCelsius", () => {
    const tight = { ...cfg, maxCelsius: 21 };
    expect(guard({ ...base, offsetCelsius: 1.5 }, tight)).toMatchObject({ targetCelsius: 21 });
  });

  it("keeps the setpoint for changes under 0.5 °C", () => {
    expect(guard({ ...base, offsetCelsius: 0.2 }, cfg)).toMatchObject({ action: "keep", targetCelsius: 20.5 });
    expect(guard({ ...base, currentCelsius: 21, offsetCelsius: 0.5 }, cfg)).toMatchObject({ action: "keep" });
  });

  it("limits how often the setpoint changes", () => {
    const recent = new Date(noon.getTime() - 20 * 60_000).toISOString();
    const older = new Date(noon.getTime() - 41 * 60_000).toISOString();
    expect(guard({ ...base, offsetCelsius: 1, lastChangeAt: recent }, cfg)).toMatchObject({ action: "keep" });
    expect(guard({ ...base, offsetCelsius: 1, lastChangeAt: older }, cfg)).toMatchObject({ action: "set", targetCelsius: 21.5 });
  });

  it("lets a change through two ticks later even if this tick started a little early", () => {
    // 08:00:00.020 to 08:40:00.005: 39.99 minutes, from cron jitter.
    const twoTicksAgo = new Date(noon.getTime() - 40 * 60_000 + 15).toISOString();
    expect(guard({ ...base, offsetCelsius: 1, lastChangeAt: twoTicksAgo }, cfg)).toMatchObject({ action: "set" });
    const tooSoon = new Date(noon.getTime() - 38 * 60_000).toISOString();
    expect(guard({ ...base, offsetCelsius: 1, lastChangeAt: tooSoon }, cfg)).toMatchObject({ action: "keep" });
  });

  it("says how long ago the last change was in whole minutes, rounded down", () => {
    const almost39 = new Date(noon.getTime() - 38.9 * 60_000).toISOString();
    expect(guard({ ...base, offsetCelsius: 1, lastChangeAt: almost39 }, cfg)).toMatchObject({ action: "keep", reason: "would be 21.5 °C, but the last change was 38 min ago, less than 40 min" });
  });

  it("treats a non-number offset as 0", () => {
    expect(guard({ ...base, offsetCelsius: Number.NaN }, cfg)).toMatchObject({ action: "keep", targetCelsius: 20.5 });
  });
});

describe("isManualOverride", () => {
  it("is a change away from what the agent set", () => {
    expect(isManualOverride(22, 21, 20.5)).toBe(true);
  });
  it("isn't when the setpoint is what the agent set", () => {
    expect(isManualOverride(21, 21, 20.5)).toBe(false);
  });
  it("isn't a return to the baseline (the Nest's own schedule)", () => {
    expect(isManualOverride(20.5, 21.5, 20.5)).toBe(false);
  });
  it("isn't on the first run, with nothing to compare", () => {
    expect(isManualOverride(23, null, 20.5)).toBe(false);
  });
});

describe("gate", () => {
  it("runs when somebody is home, heating, online, Eco off and inside the schedule", () => {
    expect(gate(heating, noon, cfg, LA, null)).toEqual({ paused: false });
  });
  it.each([
    [{ ...heating, mode: "OFF" }, "off"],
    [{ ...heating, eco: "MANUAL_ECO" }, "Eco"],
    [{ ...heating, mode: "COOL" }, "COOL"],
    [{ ...heating, mode: "HEATCOOL" }, "HEATCOOL"],
    [{ ...heating, connectivity: "OFFLINE" }, "offline"],
    [{ ...heating, occupancy: "UNOCCUPIED" }, "nobody is home"],
    [{ ...heating, occupancy: "UNOCCUPIED", eco: "MANUAL_ECO" }, "nobody is home"],
  ])("pauses for %o", (status, reason) => {
    const r = gate(status, noon, cfg, LA, null);
    expect(r.paused).toBe(true);
    expect(r.paused && r.reason).toContain(reason);
  });
  it("pauses outside the schedule", () => {
    const lateNight = new Date("2027-01-14T08:00:00Z"); // 00:00 PST
    expect(gate(heating, lateNight, cfg, LA, null)).toMatchObject({ paused: true, reason: "outside the schedule" });
    expect(gate(heating, night, cfg, LA, null)).toEqual({ paused: false }); // 23:00 PST
  });
  it("pauses during a manual-change hold, and resumes after it", () => {
    const until = new Date(noon.getTime() + 60_000).toISOString();
    expect(gate(heating, noon, cfg, LA, until).paused).toBe(true);
    expect(gate(heating, new Date(noon.getTime() + 120_000), cfg, LA, until).paused).toBe(false);
  });
  it("doesn't pause when the Eco state or occupancy is unknown", () => {
    expect(gate({ ...heating, eco: "UNKNOWN" }, noon, cfg, LA, null)).toEqual({ paused: false });
    expect(gate({ ...heating, occupancy: "UNKNOWN" }, noon, cfg, LA, null)).toEqual({ paused: false });
  });
  describe("Eco while somebody is home", () => {
    // In Eco the Nest may report a mode other than HEAT, or no setpoint; Eco is decided first.
    const eco = { ...heating, eco: "MANUAL_ECO", mode: "OFF", heatSetpointCelsius: null };
    it("turns Eco off", () => {
      expect(gate(eco, noon, cfg, LA, null)).toEqual({ paused: true, exitEco: true, reason: "somebody is home: turning Eco off" });
    });
    it("waits for the schedule", () => {
      const lateNight = new Date("2027-01-14T08:00:00Z"); // 00:00 PST
      expect(gate(eco, lateNight, cfg, LA, null)).toEqual({ paused: true, reason: "outside the schedule" });
    });
    it("never turns Eco off when nobody is home, or occupancy is unknown", () => {
      expect(gate({ ...eco, occupancy: "UNOCCUPIED" }, noon, cfg, LA, null)).toEqual({ paused: true, reason: "nobody is home" });
      const unknown = gate({ ...eco, occupancy: "UNKNOWN" }, noon, cfg, LA, null);
      expect(unknown).toMatchObject({ paused: true, reason: expect.stringContaining("left on") });
      expect(unknown).not.toHaveProperty("exitEco");
    });
  });
});

describe("inputsKey", () => {
  const w = { temperatureCelsius: 9.4, windSpeedKmh: 14.5, windGustsKmh: 39.6, cloudCoverPercent: 100, precipitationMm: 0.1, shortwaveRadiationWm2: 0, isDay: false };
  const k = (over = {}) => inputsKey({ weather: { ...w, ...over }, indoorCelsius: 20.4, indoorHumidityPercent: 45 });
  it("ignores small changes", () => {
    expect(k({ temperatureCelsius: 9.8, windSpeedKmh: 15.5 })).toBe(k());
  });
  it("changes when rain starts or the wind picks up", () => {
    expect(k({ precipitationMm: 1 })).not.toBe(k());
    expect(k({ windGustsKmh: 60 })).not.toBe(k());
  });
});
