import { MemorySaver } from "@langchain/langgraph";
import { beforeEach, describe, expect, it } from "vitest";
import { describeTick } from "../src/log.js";
import { ConfigSchema } from "../src/config.js";
import type { Decision, Situation } from "../src/decider.js";
import { buildGraph, runTick, type ThermostatStatus } from "../src/graph.js";
import type { ToolPort } from "../src/tools.js";

const location = {
  latitude: 45.52,
  longitude: -122.68,
  timezone: "America/Los_Angeles",
  displayName: "Portland",
};
const baseConfig = ConfigSchema.parse({
  address: { postalCode: "97204", country: "US" },
  dryRun: false,
});
const calm = {
  temperatureCelsius: 12,
  apparentTemperatureCelsius: 11,
  precipitationMm: 0,
  cloudCoverPercent: 20,
  windSpeedKmh: 5,
  windGustsKmh: 10,
  shortwaveRadiationWm2: 200,
  isDay: true,
};
const stormy = {
  ...calm,
  windSpeedKmh: 35,
  windGustsKmh: 60,
  precipitationMm: 2.5,
  cloudCoverPercent: 100,
  shortwaveRadiationWm2: 20,
};

/** A fake MCP server: a thermostat whose setpoint the agent (or a "person") can change. */
function fakeHome() {
  const home = {
    thermostat: {
      deviceId: "t1",
      displayName: "Living Room",
      connectivity: "ONLINE",
      mode: "HEAT",
      eco: "OFF",
      occupancy: "OCCUPIED",
      heatSetpointCelsius: 20.5,
      ambientCelsius: 20.3,
      humidityPercent: 45,
      hvacStatus: "OFF",
    } as ThermostatStatus,
    weather: calm as Record<string, unknown>,
    calls: [] as string[],
    sets: [] as number[],
    /** The setpoint the Nest goes back to when Eco is turned off (its own schedule). */
    afterEcoCelsius: 21,
  };
  const tools: ToolPort = {
    async call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      home.calls.push(name);
      if (name === "get_thermostat_status") return { ...home.thermostat } as T;
      if (name === "get_current_weather") return home.weather as T;
      if (name === "get_weather_forecast") return { hours: [] } as T;
      if (name === "set_heat_setpoint") {
        home.sets.push(args.celsius as number);
        home.thermostat.heatSetpointCelsius = args.celsius as number;
        return {} as T;
      }
      if (name === "exit_eco_mode") {
        if (home.thermostat.occupancy === "UNOCCUPIED") throw new Error("Refused: nobody is home.");
        const ecoWasOn = home.thermostat.eco === "MANUAL_ECO";
        if (ecoWasOn)
          home.thermostat = {
            ...home.thermostat,
            eco: "OFF",
            heatSetpointCelsius: home.afterEcoCelsius,
          };
        return { ecoWasOn } as T;
      }
      throw new Error(`unexpected tool ${name}`);
    },
    readTools: () => [],
  };
  return { home, tools };
}

/** A fake model decision: +1 °C in wind and rain, 0 otherwise. */
function fakeDecider() {
  const seen: Situation[] = [];
  const decide = async (s: Situation): Promise<Decision> => {
    seen.push(s);
    const w = s.currentWeather as typeof calm;
    const offsetCelsius = w.windGustsKmh > 40 ? 1 : 0;
    return { offsetCelsius, reasoning: offsetCelsius ? "windy and wet" : "calm", factors: [] };
  };
  return { decide, seen };
}

// 2027-01-13 (Wednesday), local times in PST (UTC-8).
const at = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return new Date(Date.UTC(2027, 0, 13, h! + 8, m!));
};

describe("tick graph", () => {
  let f: ReturnType<typeof fakeHome>;
  let d: ReturnType<typeof fakeDecider>;
  const graph = (config = baseConfig) =>
    buildGraph({
      config,
      location,
      tools: f.tools,
      decide: d.decide,
      checkpointer: new MemorySaver(),
    });

  beforeEach(() => {
    f = fakeHome();
    d = fakeDecider();
  });

  it("pauses without reading the weather when the thermostat is off", async () => {
    f.home.thermostat.mode = "OFF";
    const s = await runTick(graph(), at("12:00"));
    expect(s.tick.paused).toBe("thermostat is off");
    expect(f.home.calls).toEqual(["get_thermostat_status"]);
    expect(d.seen).toHaveLength(0);
  });

  it("pauses outside the schedule", async () => {
    const s = await runTick(graph(), at("07:00"));
    expect(s.tick.paused).toBe("outside the schedule");
    expect(d.seen).toHaveLength(0);
  });

  it("gives the model how fast the heating warms the house, when it has been measured", async () => {
    const response = { houseWarm: { hoursPerDegree: 1.3, runs: 2, lastRun: "2027-01-12" } };
    const asked: Date[] = [];
    const g = buildGraph({
      config: baseConfig,
      location,
      tools: f.tools,
      decide: d.decide,
      checkpointer: new MemorySaver(),
      heatingResponse: (now) => (asked.push(now), response),
    });
    await runTick(g, at("12:00"));
    expect(d.seen[0]!.heatingResponse).toEqual(response);
    expect(asked).toEqual([at("12:00")]); // the tick's time, not the clock
    // Without a measurement, the field is left out.
    await runTick(graph(), at("12:00"));
    expect(d.seen[1]).not.toHaveProperty("heatingResponse");
  });

  it("follows a thermostat in °F: whole degrees, and no step mistaken for a manual change", async () => {
    // The baseline, 20.5 °C, is 69 °F (20.6 °C) on this thermostat.
    f.home.thermostat = {
      ...f.home.thermostat,
      temperatureUnit: "FAHRENHEIT",
      heatSetpointCelsius: 20.6,
    };
    f.home.weather = stormy;
    const g = graph();
    const first = await runTick(g, at("12:00"));
    expect(f.home.sets).toEqual([21.7]); // +1 °C is two steps: 71 °F
    expect(first.tick.guard!.reason).toBe("69 °F → 71 °F");
    expect(d.seen[0]).toMatchObject({ temperatureUnit: "FAHRENHEIT" });
    expect(d.seen[0]!.thermostat).not.toHaveProperty("temperatureUnit");

    // Reported back with more decimals: still the agent's own setpoint.
    f.home.thermostat.heatSetpointCelsius = 21.67;
    expect((await runTick(g, at("12:20"))).tick).toMatchObject({ guard: { action: "keep" } });
    // Someone turns it down by one step.
    f.home.thermostat.heatSetpointCelsius = 21.1;
    expect((await runTick(g, at("12:40"))).tick.paused).toContain("manual change to 70 °F");
    expect(f.home.sets).toHaveLength(1);
  });

  it("raises the setpoint in a storm, then reuses the decision while nothing changes", async () => {
    f.home.weather = stormy;
    const g = graph();
    const first = await runTick(g, at("12:00"));
    expect(f.home.sets).toEqual([21.5]);
    expect(first.tick.applied).toEqual({ celsius: 21.5, dryRun: false });
    expect(first.lastAgentSetpoint).toBe(21.5);
    expect(d.seen[0]).toMatchObject({ localTime: "Wed 12:00", location: "Portland" });
    // The tick keeps what the model was sent, for the decision log (and the eval harness).
    expect(first.tick.situation).toEqual(d.seen[0]);

    const second = await runTick(g, at("12:20"));
    expect(d.seen).toHaveLength(1); // no second model call
    expect(second.tick.decisionReused).toBe(true);
    expect(second.tick.situation).toBeUndefined();
    expect(second.tick.guard?.action).toBe("keep");
    expect(f.home.sets).toEqual([21.5]);
  });

  it("asks the model again when the weather changes, and goes back down", async () => {
    f.home.weather = stormy;
    const g = graph();
    await runTick(g, at("12:00"));
    f.home.weather = calm;
    const s = await runTick(g, at("13:00"));
    expect(d.seen).toHaveLength(2);
    expect(s.tick.decisionReused).toBe(false);
    expect(f.home.sets).toEqual([21.5, 20.5]);
  });

  it("shows the model its previous answer and the readings it was based on, while recent", async () => {
    f.home.weather = stormy;
    const g = graph();
    await runTick(g, at("12:00"));
    expect(d.seen[0]!.previousDecision).toBeUndefined();
    f.home.weather = calm;
    await runTick(g, at("12:40"));
    expect(d.seen[1]!.previousDecision).toEqual({
      minutesAgo: 40,
      offsetCelsius: 1,
      reasoning: "windy and wet",
      basedOn: { weather: stormy, indoorCelsius: 20.3, indoorHumidityPercent: 45 },
    });
    // Too long ago to say much about the current conditions.
    f.home.weather = stormy;
    await runTick(g, at("19:00"));
    expect(d.seen[2]!.previousDecision).toBeUndefined();
  });

  it("asks the model again once the last decision is too old", async () => {
    const g = graph();
    await runTick(g, at("12:00"));
    await runTick(g, at("13:00"));
    expect(d.seen).toHaveLength(1);
    await runTick(g, at("14:01"));
    expect(d.seen).toHaveLength(2);
  });

  it("only logs what it would do in a dry run", async () => {
    f.home.weather = stormy;
    const s = await runTick(graph({ ...baseConfig, dryRun: true }), at("12:00"));
    expect(s.tick.applied).toEqual({ celsius: 21.5, dryRun: true });
    expect(f.home.sets).toEqual([]);
    expect(f.home.calls).not.toContain("set_heat_setpoint");
  });

  it("holds off after a manual change, then resumes", async () => {
    f.home.weather = stormy;
    const g = graph();
    await runTick(g, at("12:00")); // agent sets 21.5
    f.home.thermostat.heatSetpointCelsius = 22.5; // someone turns it up

    const detected = await runTick(g, at("12:20"));
    expect(detected.tick.manualOverride).toBe(true);
    expect(detected.holdUntil).toBe(new Date(at("12:20").getTime() + 180 * 60_000).toISOString());
    // Shown in the home's local time, not UTC.
    expect(detected.tick.paused).toBe("manual change to 22.5 °C, holding until Wed 15:20");

    const holding = await runTick(g, at("14:00"));
    expect(holding.tick.paused).toBe("manual change, holding until Wed 15:20");
    expect(f.home.sets).toEqual([21.5]);

    f.home.thermostat.mode = "OFF"; // paused for another reason meanwhile
    expect(describeTick(await runTick(g, at("14:20")))).toContain(
      "\n  Holding a manual change until Wed 15:20",
    );
    f.home.thermostat.mode = "HEAT";

    const resumed = await runTick(g, at("15:21"));
    expect(resumed.tick.paused).toBeUndefined();
    expect(resumed.holdUntil).toBeNull();
    expect(f.home.sets).toEqual([21.5, 21.5]); // back to the agent's target
  });

  it("doesn't treat a return to the baseline as a manual change", async () => {
    f.home.weather = stormy;
    const g = graph();
    await runTick(g, at("12:00"));
    f.home.thermostat.heatSetpointCelsius = 20.5; // e.g. the Nest's own schedule
    const s = await runTick(g, at("13:00"));
    expect(s.tick.manualOverride).toBeUndefined();
    expect(f.home.sets).toEqual([21.5, 21.5]);
  });

  it("sets the setpoint again at once when the Nest's schedule undoes the agent's change", async () => {
    f.home.weather = stormy;
    const g = graph();
    await runTick(g, at("08:00")); // agent sets 21.5
    f.home.thermostat.heatSetpointCelsius = 20.5; // the Nest's own 08:00 change lands just after
    const s = await runTick(g, at("08:20"));
    expect(s.tick.guard?.action).toBe("set"); // not held back by the rate limit
    expect(f.home.sets).toEqual([21.5, 21.5]);
    expect(s.lastChangeAt).toBe(at("08:20").toISOString());
  });

  it("still rate-limits the agent's own changes", async () => {
    f.home.weather = stormy;
    const g = graph();
    await runTick(g, at("12:00")); // 21.5, still on the thermostat
    f.home.weather = calm; // the model now wants 20.5
    const s = await runTick(g, at("12:20"));
    expect(s.tick.guard).toMatchObject({
      action: "keep",
      reason: expect.stringContaining("the last change was 20 min ago"),
    });
    expect(f.home.sets).toEqual([21.5]);
  });

  it("adopts the setpoint while paused, so the next morning isn't a manual change", async () => {
    const g = graph();
    await runTick(g, at("12:00"));
    f.home.thermostat.heatSetpointCelsius = 18; // overnight setting
    const night = await runTick(g, at("07:00"));
    expect(night.lastAgentSetpoint).toBe(18);
    const morning = await runTick(g, at("08:00"));
    expect(morning.tick.manualOverride).toBeUndefined();
    expect(f.home.sets).toEqual([20.5]);
  });

  describe("everybody leaving", () => {
    /** A tick at 12:00 that raised the setpoint to 21.5 °C; then everybody leaves. */
    const raisedThenLeft = async (g: ReturnType<typeof graph>) => {
      f.home.weather = stormy;
      await runTick(g, at("12:00"));
      f.home.thermostat.occupancy = "UNOCCUPIED";
    };

    it("lowers a raised setpoint to the baseline once, and raises it again when somebody is back", async () => {
      const g = graph();
      await raisedThenLeft(g);
      const left = await runTick(g, at("12:20")); // the rate limit (40 min) doesn't hold it back
      expect(left.tick).toMatchObject({
        paused: "nobody is home",
        applied: { celsius: 20.5, dryRun: false },
      });
      expect(f.home.sets).toEqual([21.5, 20.5]);
      expect(d.seen).toHaveLength(1); // the model isn't asked

      // Only on the first tick: a setpoint raised while nobody is home is left alone.
      f.home.thermostat.heatSetpointCelsius = 22;
      expect((await runTick(g, at("12:40"))).tick.applied).toBeUndefined();
      f.home.thermostat.heatSetpointCelsius = 20.5;
      await runTick(g, at("13:00"));

      f.home.thermostat.occupancy = "OCCUPIED";
      const back = await runTick(g, at("13:20"));
      expect(back.tick.manualOverride).toBeUndefined();
      expect(f.home.sets).toEqual([21.5, 20.5, 21.5]);
    });

    it("can raise it at the very next tick", async () => {
      const g = graph();
      await raisedThenLeft(g);
      await runTick(g, at("12:20"));
      f.home.thermostat.occupancy = "OCCUPIED";
      await runTick(g, at("12:40"));
      expect(f.home.sets).toEqual([21.5, 20.5, 21.5]);
    });

    it("leaves a setpoint below the baseline alone", async () => {
      const g = graph();
      await runTick(g, at("12:00"));
      f.home.thermostat = {
        ...f.home.thermostat,
        occupancy: "UNOCCUPIED",
        heatSetpointCelsius: 19,
      };
      expect((await runTick(g, at("12:20"))).tick.applied).toBeUndefined();
      expect(f.home.sets).toEqual([]);
    });

    it("does nothing when the Nest is already in Eco", async () => {
      const g = graph();
      await raisedThenLeft(g);
      f.home.thermostat.eco = "MANUAL_ECO";
      await runTick(g, at("12:20"));
      expect(f.home.sets).toEqual([21.5]);
    });

    it("lowers a manual change too, and ends its hold", async () => {
      const g = graph();
      f.home.weather = stormy;
      await runTick(g, at("12:00"));
      f.home.thermostat.heatSetpointCelsius = 22.5;
      expect((await runTick(g, at("12:20"))).holdUntil).not.toBeNull();
      f.home.thermostat.occupancy = "UNOCCUPIED";
      const left = await runTick(g, at("12:40"));
      expect(left.holdUntil).toBeNull();
      expect(describeTick(left)).not.toContain("Holding a manual change");
      f.home.thermostat.occupancy = "OCCUPIED";
      await runTick(g, at("13:00"));
      expect(f.home.sets).toEqual([21.5, 20.5, 21.5]);
    });

    it("tries again at the next tick when the write fails", async () => {
      let fail = false;
      const call: ToolPort["call"] = async (name, args) => {
        if (fail && name === "set_heat_setpoint") throw new Error("Homebridge unreachable");
        return f.tools.call(name, args);
      };
      const g = buildGraph({
        config: baseConfig,
        location,
        tools: { ...f.tools, call },
        decide: d.decide,
        checkpointer: new MemorySaver(),
      });
      await raisedThenLeft(g);
      fail = true;
      await expect(runTick(g, at("12:20"))).rejects.toThrow("Homebridge unreachable");
      fail = false;
      await runTick(g, at("12:40"));
      expect(f.home.sets).toEqual([21.5, 20.5]);
    });

    it("only logs that it would lower it in a dry run", async () => {
      const g = graph({ ...baseConfig, dryRun: true });
      f.home.thermostat.heatSetpointCelsius = 21.5;
      await raisedThenLeft(g);
      const left = await runTick(g, at("12:20"));
      expect(left.tick.applied).toEqual({ celsius: 20.5, dryRun: true });
      expect(f.home.sets).toEqual([]);
      expect((await runTick(g, at("12:40"))).tick.applied).toBeUndefined();
    });
  });

  describe("occupancy and Eco", () => {
    /** The Nest's own presence sensing (motion near it): Eco at 16 °C. */
    const nestGoesEco = () =>
      (f.home.thermostat = { ...f.home.thermostat, eco: "MANUAL_ECO", heatSetpointCelsius: 16 });

    it("pauses without reading the weather when nobody is home", async () => {
      f.home.thermostat.occupancy = "UNOCCUPIED";
      const s = await runTick(graph(), at("12:00"));
      expect(s.tick.paused).toBe("nobody is home");
      expect(f.home.calls).toEqual(["get_thermostat_status"]);
      expect(d.seen).toHaveLength(0);
    });

    it("turns Eco off when somebody comes home to a Nest still in Eco, then adjusts from the Nest's own setpoint", async () => {
      const g = graph();
      await runTick(g, at("12:00"));
      f.home.thermostat.occupancy = "UNOCCUPIED"; // everybody leaves
      await runTick(g, at("12:20"));
      nestGoesEco();
      await runTick(g, at("12:40"));
      f.home.thermostat.occupancy = "OCCUPIED"; // somebody is back; the Nest is still in Eco

      const back = await runTick(g, at("13:00"));
      expect(back.tick.ecoTurnedOff).toEqual({ dryRun: false });
      expect(f.home.calls.at(-1)).toBe("exit_eco_mode");
      expect(f.home.sets).toEqual([]);
      expect(back.lastAgentSetpoint).toBeNull();

      // The Nest is back at 21 °C: not a manual change; the agent takes it from there.
      const next = await runTick(g, at("13:20"));
      expect(next.tick.manualOverride).toBeUndefined();
      expect(f.home.sets).toEqual([20.5]);
    });

    it("doesn't take the setpoint the Nest returns to after Eco for a manual change", async () => {
      f.home.weather = stormy;
      const g = graph();
      await runTick(g, at("12:00")); // agent sets 21.5
      f.home.thermostat.occupancy = "UNOCCUPIED";
      nestGoesEco();
      expect((await runTick(g, at("12:20"))).lastAgentSetpoint).toBeNull();
      // Somebody walks past the Nest: it leaves Eco by itself, back at a setpoint of its own.
      f.home.thermostat = {
        ...f.home.thermostat,
        occupancy: "OCCUPIED",
        eco: "OFF",
        heatSetpointCelsius: 22,
      };
      const back = await runTick(g, at("12:40"));
      expect(back.tick.manualOverride).toBeUndefined();
      expect(back.holdUntil).toBeNull();
      expect(f.home.sets).toEqual([21.5, 21.5]);

      f.home.thermostat.heatSetpointCelsius = 22.5; // a change after that is a person's
      expect((await runTick(g, at("13:00"))).tick.manualOverride).toBe(true);
    });

    it("turns Eco off when the Nest goes into Eco while somebody is home", async () => {
      const g = graph();
      await runTick(g, at("12:00"));
      nestGoesEco(); // nobody walked past the Nest for a while
      const s = await runTick(g, at("12:20"));
      expect(s.tick.ecoTurnedOff).toEqual({ dryRun: false });
      expect(f.home.calls.at(-1)).toBe("exit_eco_mode");
    });

    it("leaves Eco on when occupancy is unknown", async () => {
      f.home.thermostat.occupancy = "UNKNOWN";
      nestGoesEco();
      const s = await runTick(graph(), at("12:00"));
      expect(s.tick.paused).toContain("left on");
      expect(f.home.calls).not.toContain("exit_eco_mode");
    });

    it("waits for the schedule to turn Eco off", async () => {
      const g = graph();
      f.home.thermostat.occupancy = "UNOCCUPIED";
      await runTick(g, at("22:00"));
      nestGoesEco();
      f.home.thermostat.occupancy = "OCCUPIED";
      expect((await runTick(g, at("07:00"))).tick.paused).toBe("outside the schedule");
      expect(f.home.calls).not.toContain("exit_eco_mode");
      expect((await runTick(g, at("08:00"))).tick.ecoTurnedOff).toEqual({ dryRun: false });
    });

    it("only logs that it would turn Eco off in a dry run", async () => {
      const g = graph({ ...baseConfig, dryRun: true });
      f.home.thermostat.occupancy = "UNOCCUPIED";
      await runTick(g, at("12:00"));
      nestGoesEco();
      f.home.thermostat.occupancy = "OCCUPIED";
      const s = await runTick(g, at("12:20"));
      expect(s.tick.ecoTurnedOff).toEqual({ dryRun: true });
      expect(f.home.calls).not.toContain("exit_eco_mode");
    });
  });
});
