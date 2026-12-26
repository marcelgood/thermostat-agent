/**
 * The agent's workflow: one "tick" (run every intervalMinutes by index.ts) as a LangGraph
 * StateGraph. Each node is a small step; the edges between them, including the decisions to
 * stop early, are LangGraph's, so there is no hand-written control loop.
 *
 * A tick reads the thermostat, decides whether to act at all (gate), reads the weather, gets an
 * offset from Claude (or reuses the last one), makes it safe (guard), and writes it (apply).
 * When somebody is home but the Nest is in Eco, the tick turns Eco off instead (exitEco).
 * When everybody has just left, it lowers a raised setpoint to the baseline (lowerSetpoint).
 * The rules live in policy.ts and schedule.ts; this file wires them together and keeps the
 * state that has to survive from one tick to the next.
 */
import { Annotation, END, START, StateGraph, type BaseCheckpointSaver } from "@langchain/langgraph";
import type { Config } from "./config.js";
import type { Decider, Decision, Situation } from "./decider.js";
import type { HeatingResponse } from "./heating.js";
import {
  gate,
  guard,
  inputsKey,
  isManualOverride,
  leavingSetpoint,
  sameSetpoint,
  type GuardResult,
} from "./policy.js";
import { localTime } from "./schedule.js";
import type { ToolPort } from "./tools.js";
import { formatTemperature, type TemperatureUnit } from "./units.js";

/** The home's coordinates and IANA timezone, resolved from the configured address at startup. */
export interface Location {
  latitude: number;
  longitude: number;
  timezone: string;
  displayName: string;
}

/**
 * What get_thermostat_status returns (the MCP server's ThermostatStatus). Declared again here,
 * with only the fields the agent reads, because the agent and server are separate packages that
 * only share the MCP tool contract.
 */
export interface ThermostatStatus {
  deviceId: string;
  displayName: string | null;
  connectivity: string;
  mode: string;
  eco: string;
  /** OCCUPIED, UNOCCUPIED or UNKNOWN, from the occupancy switch in Homebridge. */
  occupancy: string;
  /** The unit the thermostat shows; the values here are in °C all the same. */
  temperatureUnit?: TemperatureUnit;
  heatSetpointCelsius: number | null;
  ambientCelsius: number | null;
  humidityPercent: number | null;
  hvacStatus: string | null;
}

/** What get_current_weather returns; the named fields are the ones the agent itself uses. */
export interface CurrentWeather {
  temperatureCelsius: number;
  apparentTemperatureCelsius: number;
  precipitationMm: number;
  cloudCoverPercent: number;
  windSpeedKmh: number;
  windGustsKmh: number;
  shortwaveRadiationWm2: number;
  isDay: boolean;
  [k: string]: unknown;
}

/** A decision from the model, with when it was made and the inputs it was made for. */
export interface StoredDecision extends Decision {
  at: string;
  /** inputsKey() of the readings at the time; a later tick with the same key can reuse it. */
  inputsKey: string;
  /** The readings it was made for, shown to the model with the next decision (absent in older state). */
  basedOn?: {
    weather: CurrentWeather;
    indoorCelsius: number | null;
    indoorHumidityPercent: number | null;
  };
}

/**
 * The last decision is shown to the model for this long. After a longer gap (overnight, a long
 * pause), the conditions it was made for say little about the current ones.
 */
const PREVIOUS_DECISION_MAX_AGE_MINUTES = 6 * 60;

/**
 * One tick's working data and outcome. runTick() passes a fresh one in every time, so nothing
 * from the previous tick leaks into this one. Each node adds its part; index.ts logs the result.
 */
export interface Tick {
  /** The tick's time, as an ISO string. All nodes use this instead of the clock, so tests can set it. */
  now: string;
  /** e.g. "Sun 22:05", in the home's timezone. */
  localTime?: string;
  /** When a manual change is being held: until when, like localTime. */
  holdUntilLocal?: string;
  status?: ThermostatStatus;
  /** Why the tick stopped without changing anything (off, Eco, schedule, hold, manual change). */
  paused?: string;
  /** Set on the tick that noticed a manual change and started a hold. */
  manualOverride?: boolean;
  weather?: CurrentWeather;
  forecast?: unknown;
  decision?: StoredDecision;
  /**
   * What the model was sent, on a tick that asked it (not when the last decision was reused).
   * It goes into the decision log, so the eval harness can replay the tick (packages/agent/eval).
   */
  situation?: Situation;
  /** True when the last decision was reused instead of asking the model. */
  decisionReused?: boolean;
  guard?: GuardResult;
  /** What was written, or in a dry run what would have been. */
  applied?: { celsius: number; dryRun: boolean };
  /**
   * Set by the gate when everybody has just left and the setpoint is above the baseline: what to
   * lower it to.
   */
  lowerTo?: number;
  /** Set by the gate when this tick should turn Eco off rather than adjust the setpoint. */
  exitEco?: boolean;
  /** Set when exitEco ran: Eco was turned off (or in a dry run, would have been). */
  ecoTurnedOff?: { dryRun: boolean };
}

/** A state field that keeps the last value written to it (no merging), starting at `initial`. */
const last = <T>(initial: T) =>
  Annotation<T>({ reducer: (_prev, next) => next, default: () => initial });

/**
 * The graph's state. The checkpointer saves it after every step under one fixed thread id, so
 * the fields above `tick` carry over from tick to tick, and across restarts.
 */
export const State = Annotation.Root({
  // Kept across ticks by the checkpointer.
  /**
   * The setpoint the agent last set, or adopted from the thermostat (on the first run, while
   * paused, or after a manual change); null while the thermostat is in Eco. Comparing it with the
   * current setpoint is how manual changes are noticed.
   */
  lastAgentSetpoint: last<number | null>(null),
  /**
   * When the agent last changed the setpoint; the guard's rate limit counts from here. Cleared
   * once the thermostat no longer shows that change.
   */
  lastChangeAt: last<string | null>(null),
  /** While set and in the future, a manual change is being left alone. */
  holdUntil: last<string | null>(null),
  /** The last tick's occupancy; comparing it with the current one is how everybody leaving is noticed. */
  lastOccupancy: last<string | null>(null),
  /** The model's last answer, for reuse while the weather hasn't changed. */
  lastDecision: last<StoredDecision | null>(null),
  // This tick only.
  tick: last<Tick>({ now: new Date(0).toISOString() }),
});
export type GraphState = typeof State.State;

/** Everything the graph needs from outside; tests pass fakes for tools and decide. */
export interface GraphDeps {
  config: Config;
  location: Location;
  /** The MCP tools (thermostat, weather). */
  tools: ToolPort;
  /** Asks the model for an offset (decider.ts). */
  decide: Decider;
  /** Where state is saved between ticks. index.ts uses SQLite; tests use memory. */
  checkpointer?: BaseCheckpointSaver;
  /** How fast the heating warms the house at a given time, learned from the decision log (heating.ts). */
  heatingResponse?: (now: Date) => HeatingResponse | undefined;
}

/**
 * Builds the graph for one tick:
 *
 * readThermostat → gate ─(paused)→ END
 *                       ├─(home, Eco on)→ exitEco → END
 *                       ├─(just left, above baseline)→ lowerSetpoint → END
 *                       └→ readWeather ─(unchanged)→ reuse ─┐
 *                                      └→ decide ───────────┴→ guard ─(keep)→ END
 *                                                                    └→ apply → END
 *
 * Each node gets the whole state and returns only the fields it changes.
 */
export function buildGraph({
  config,
  location,
  tools,
  decide,
  checkpointer,
  heatingResponse,
}: GraphDeps) {
  const now = (s: GraphState) => new Date(s.tick.now);
  const localLabel = (at: Date) => localTime(at, location.timezone).label;
  const unit = (s: GraphState) => s.tick.status?.temperatureUnit ?? "CELSIUS";

  /** Reads the thermostat through the MCP server. */
  const readThermostat = async (s: GraphState) => {
    const status = await tools.call<ThermostatStatus>("get_thermostat_status");
    const holding = s.holdUntil !== null && now(s) < new Date(s.holdUntil);
    return {
      tick: {
        ...s.tick,
        status,
        localTime: localLabel(now(s)),
        ...(holding && { holdUntilLocal: localLabel(new Date(s.holdUntil!)) }),
      },
    };
  };

  /**
   * Decides whether this tick may change anything (see gate() in policy.ts), and keeps track of
   * manual changes. When it pauses, the conditional edge after it ends the tick, or goes to
   * exitEco or lowerSetpoint.
   */
  const checkGate = (s: GraphState) => {
    const status = s.tick.status!;
    const current = status.heatSetpointCelsius;
    const result = gate(status, now(s), config, location.timezone, s.holdUntil);
    const lowerTo = leavingSetpoint(
      status,
      s.lastOccupancy,
      now(s),
      config,
      location.timezone,
      unit(s),
    );
    const update: Partial<GraphState> = {};
    // When lowering, lowerSetpoint records it once the write has worked, so that a failed one is
    // tried again at the next tick.
    if (lowerTo === null) update.lastOccupancy = status.occupancy;
    // The setpoint isn't what the agent last set: something else (usually the Nest's own
    // schedule) has undone that change, so the rate limit no longer counts from it.
    if (
      current !== null &&
      s.lastAgentSetpoint !== null &&
      s.lastChangeAt &&
      !sameSetpoint(current, s.lastAgentSetpoint)
    ) {
      update.lastChangeAt = null;
    }
    if (result.paused) {
      // While paused, whatever the thermostat is set to becomes the reference, so the first
      // adjustment after a pause isn't mistaken for a manual change. (Not during a hold: that
      // reference was set when the hold started.)
      // In Eco the thermostat shows Eco's own temperature, and leaving Eco brings back a setpoint
      // of the Nest's choosing. Neither is anyone's change, so there is no reference until Eco is
      // off: the first tick after it adopts what it finds, as on a first run.
      if (status.eco === "MANUAL_ECO") update.lastAgentSetpoint = null;
      else if (current !== null && !s.holdUntil) update.lastAgentSetpoint = current;
      return {
        ...update,
        tick: {
          ...s.tick,
          paused: result.reason,
          ...(result.exitEco && { exitEco: true }),
          ...(lowerTo !== null && { lowerTo }),
        },
      };
    }
    if (s.holdUntil) update.holdUntil = null; // gate() let us through, so the hold has run out
    if (
      current !== null &&
      isManualOverride(current, s.lastAgentSetpoint, config.baselineCelsius, unit(s))
    ) {
      // Someone changed the setpoint: start a hold and stop this tick.
      const until = new Date(
        now(s).getTime() + config.manualOverrideHoldMinutes * 60_000,
      ).toISOString();
      return {
        ...update,
        lastAgentSetpoint: current, // adopt it: once the hold ends, this is no longer "a change"
        holdUntil: until,
        tick: {
          ...s.tick,
          manualOverride: true,
          paused: `manual change to ${formatTemperature(current, unit(s))}, holding until ${localLabel(new Date(until))}`,
        },
      };
    }
    // First run: nothing to compare with yet, so the current setpoint becomes the reference.
    if (s.lastAgentSetpoint === null && current !== null) update.lastAgentSetpoint = current;
    return update;
  };

  /** Reads the current weather and the next few hours' forecast for the home. */
  const readWeather = async (s: GraphState) => {
    const coords = { latitude: location.latitude, longitude: location.longitude };
    const [weather, forecast] = await Promise.all([
      tools.call<CurrentWeather>("get_current_weather", coords),
      tools.call("get_weather_forecast", { ...coords, hours: config.forecastHours }),
    ]);
    return { tick: { ...s.tick, weather, forecast } };
  };

  /** The coarse fingerprint of this tick's readings (see inputsKey() in policy.ts). */
  const key = (s: GraphState) =>
    inputsKey({
      weather: s.tick.weather!,
      indoorCelsius: s.tick.status!.ambientCelsius,
      indoorHumidityPercent: s.tick.status!.humidityPercent,
      setpointCelsius: s.tick.status!.heatSetpointCelsius,
      baselineCelsius: config.baselineCelsius,
    });

  /**
   * Routing after readWeather: reuse the last decision when nothing it depends on has changed
   * and it isn't too old; otherwise ask the model. This keeps model calls (and cost) down.
   */
  const reuseOrDecide = (s: GraphState) => {
    const d = s.lastDecision;
    if (!d) return "decide";
    const ageMinutes = (now(s).getTime() - new Date(d.at).getTime()) / 60_000;
    return d.inputsKey === key(s) && ageMinutes < config.maxDecisionAgeMinutes ? "reuse" : "decide";
  };

  /** Uses the last decision for this tick. */
  const reuse = (s: GraphState) => ({
    tick: { ...s.tick, decision: s.lastDecision!, decisionReused: true },
  });

  /** Asks the model for an offset, giving it everything read so far, and remembers the answer. */
  const decideNode = async (s: GraphState) => {
    const prev = s.lastDecision;
    const prevAge = prev
      ? Math.round((now(s).getTime() - new Date(prev.at).getTime()) / 60_000)
      : Infinity;
    const basedOn = {
      weather: s.tick.weather!,
      indoorCelsius: s.tick.status!.ambientCelsius,
      indoorHumidityPercent: s.tick.status!.humidityPercent,
    };
    const response = heatingResponse?.(now(s));
    // The unit goes to the decider on its own (it words the prompt), not among the readings.
    const { temperatureUnit, ...thermostat } = s.tick.status!;
    const situation: Situation = {
      localTime: s.tick.localTime!,
      location: location.displayName,
      latitude: location.latitude,
      longitude: location.longitude,
      thermostat,
      currentWeather: s.tick.weather,
      forecast: s.tick.forecast,
      ...(temperatureUnit === "FAHRENHEIT" && { temperatureUnit }),
      ...(response && { heatingResponse: response }),
      ...(prev?.basedOn &&
        prevAge <= PREVIOUS_DECISION_MAX_AGE_MINUTES && {
          previousDecision: {
            minutesAgo: prevAge,
            offsetCelsius: prev.offsetCelsius,
            reasoning: prev.reasoning,
            basedOn: prev.basedOn,
          },
        }),
    };
    const decision = await decide(situation);
    const stored: StoredDecision = { ...decision, at: s.tick.now, inputsKey: key(s), basedOn };
    return {
      lastDecision: stored,
      tick: { ...s.tick, decision: stored, situation, decisionReused: false },
    };
  };

  /** Turns the offset into a safe target and decides whether to write it (see guard() in policy.ts). */
  const guardNode = (s: GraphState) => ({
    tick: {
      ...s.tick,
      guard: guard(
        {
          offsetCelsius: s.tick.decision!.offsetCelsius,
          currentCelsius: s.tick.status!.heatSetpointCelsius!,
          lastChangeAt: s.lastChangeAt,
          now: now(s),
          unit: unit(s),
        },
        config,
      ),
    },
  });

  /**
   * Turns Eco off through the MCP server, when somebody is home (see gate()). The Nest then
   * goes back to a setpoint of its own choosing, so the reference is cleared: the next tick adopts
   * that setpoint, as on a first run, rather than taking it for a manual change. The tick ends
   * here; the next one adjusts the setpoint. In a dry run it only records what it would have done.
   */
  const exitEco = async (s: GraphState) => {
    if (config.dryRun) return { tick: { ...s.tick, ecoTurnedOff: { dryRun: true } } };
    await tools.call("exit_eco_mode");
    return { lastAgentSetpoint: null, tick: { ...s.tick, ecoTurnedOff: { dryRun: false } } };
  };

  /**
   * Lowers the setpoint to the baseline through the MCP server, when everybody has just left (see
   * leavingSetpoint()). The rate limit neither holds this back nor counts from it, so the first
   * tick with somebody home again can raise the setpoint at once. A manual change that was being
   * held is gone now, so its hold ends too. In a dry run it only records what it would have set.
   */
  const lowerSetpoint = async (s: GraphState) => {
    const target = s.tick.lowerTo!;
    const lastOccupancy = s.tick.status!.occupancy;
    if (config.dryRun)
      return { lastOccupancy, tick: { ...s.tick, applied: { celsius: target, dryRun: true } } };
    await tools.call("set_heat_setpoint", { celsius: target });
    return {
      lastOccupancy,
      lastAgentSetpoint: target,
      lastChangeAt: null,
      holdUntil: null,
      tick: { ...s.tick, holdUntilLocal: undefined, applied: { celsius: target, dryRun: false } },
    };
  };

  /**
   * Writes the target through the MCP server: with exitEco and lowerSetpoint, the only places
   * anything is written.
   * In a dry run it only records what it would have set, and leaves lastAgentSetpoint alone,
   * because the thermostat didn't change.
   */
  const apply = async (s: GraphState) => {
    const target = s.tick.guard!.targetCelsius;
    if (config.dryRun) return { tick: { ...s.tick, applied: { celsius: target, dryRun: true } } };
    await tools.call("set_heat_setpoint", { celsius: target });
    return {
      lastAgentSetpoint: target,
      lastChangeAt: s.tick.now,
      tick: { ...s.tick, applied: { celsius: target, dryRun: false } },
    };
  };

  return (
    new StateGraph(State)
      .addNode("readThermostat", readThermostat)
      .addNode("gate", checkGate)
      .addNode("readWeather", readWeather)
      .addNode("reuse", reuse)
      .addNode("decide", decideNode)
      .addNode("guard", guardNode)
      .addNode("apply", apply)
      .addNode("exitEco", exitEco)
      .addNode("lowerSetpoint", lowerSetpoint)
      .addEdge(START, "readThermostat")
      .addEdge("readThermostat", "gate")
      // Paused (nobody home, off, Eco, schedule, hold, manual change): end the tick here, unless
      // somebody is home and Eco is to be turned off, or everybody has just left and the setpoint
      // is to be lowered.
      .addConditionalEdges(
        "gate",
        (s) =>
          s.tick.exitEco
            ? "exitEco"
            : s.tick.lowerTo !== undefined
              ? "lowerSetpoint"
              : s.tick.paused
                ? END
                : "readWeather",
        ["exitEco", "lowerSetpoint", "readWeather", END],
      )
      .addEdge("exitEco", END)
      .addEdge("lowerSetpoint", END)
      .addConditionalEdges("readWeather", reuseOrDecide, { reuse: "reuse", decide: "decide" })
      .addEdge("reuse", "guard")
      .addEdge("decide", "guard")
      // "keep" (too small a change, or too soon after the last one): end without writing.
      .addConditionalEdges("guard", (s) => (s.tick.guard!.action === "set" ? "apply" : END), [
        "apply",
        END,
      ])
      .addEdge("apply", END)
      .compile({ checkpointer })
  );
}

export type TickGraph = ReturnType<typeof buildGraph>;

/**
 * Every tick runs on the same checkpointer thread; that's what carries lastAgentSetpoint,
 * holdUntil, lastOccupancy and lastDecision from one tick to the next.
 */
export const THREAD = { configurable: { thread_id: "thermostat" } };

/**
 * Runs one tick and returns the resulting state. Passing a new `tick` resets the per-tick data;
 * the fields kept across ticks come from the checkpointer.
 */
export async function runTick(graph: TickGraph, at = new Date()): Promise<GraphState> {
  return (await graph.invoke({ tick: { now: at.toISOString() } }, THREAD)) as GraphState;
}
