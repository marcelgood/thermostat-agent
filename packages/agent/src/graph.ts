import { Annotation, END, START, StateGraph, type BaseCheckpointSaver } from "@langchain/langgraph";
import type { Config } from "./config.js";
import type { Decider, Decision } from "./decider.js";
import { gate, guard, inputsKey, isManualOverride, type GuardResult } from "./policy.js";
import { localTime } from "./schedule.js";
import type { ToolPort } from "./tools.js";

export interface Location {
  latitude: number;
  longitude: number;
  timezone: string;
  displayName: string;
}

/** What get_thermostat_status returns (the MCP server's ThermostatStatus). */
export interface ThermostatStatus {
  deviceId: string;
  displayName: string | null;
  connectivity: string;
  mode: string;
  eco: string;
  heatSetpointCelsius: number | null;
  ambientCelsius: number | null;
  humidityPercent: number | null;
  hvacStatus: string | null;
}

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

export interface StoredDecision extends Decision {
  at: string;
  inputsKey: string;
}

/** One tick's working data and outcome; replaced at the start of every tick. */
export interface Tick {
  now: string;
  localTime?: string;
  status?: ThermostatStatus;
  paused?: string;
  manualOverride?: boolean;
  weather?: CurrentWeather;
  forecast?: unknown;
  decision?: StoredDecision;
  decisionReused?: boolean;
  guard?: GuardResult;
  applied?: { celsius: number; dryRun: boolean };
}

const last = <T>(initial: T) => Annotation<T>({ reducer: (_prev, next) => next, default: () => initial });

export const State = Annotation.Root({
  // Kept across ticks by the checkpointer.
  /** The setpoint the agent last set, or adopted from the thermostat. */
  lastAgentSetpoint: last<number | null>(null),
  lastChangeAt: last<string | null>(null),
  holdUntil: last<string | null>(null),
  lastDecision: last<StoredDecision | null>(null),
  // This tick only.
  tick: last<Tick>({ now: new Date(0).toISOString() }),
});
export type GraphState = typeof State.State;

export interface GraphDeps {
  config: Config;
  location: Location;
  tools: ToolPort;
  decide: Decider;
  checkpointer?: BaseCheckpointSaver;
}

/**
 * One tick, as a LangGraph StateGraph:
 * readThermostat → gate ─(paused)→ END
 *                       └→ readWeather ─(unchanged)→ guard
 *                                      └→ decide → guard ─(keep)→ END
 *                                                       └→ apply → END
 */
export function buildGraph({ config, location, tools, decide, checkpointer }: GraphDeps) {
  const now = (s: GraphState) => new Date(s.tick.now);

  const readThermostat = async (s: GraphState) => {
    const status = await tools.call<ThermostatStatus>("get_thermostat_status");
    return { tick: { ...s.tick, status, localTime: localTime(now(s), location.timezone).label } };
  };

  const checkGate = (s: GraphState) => {
    const status = s.tick.status!;
    const current = status.heatSetpointCelsius;
    const result = gate(status, now(s), config, location.timezone, s.holdUntil);
    const update: Partial<GraphState> = {};
    if (result.paused) {
      // While paused, whatever the thermostat is set to becomes the reference, so the first
      // adjustment after a pause isn't mistaken for a manual change.
      if (current !== null && !s.holdUntil) update.lastAgentSetpoint = current;
      return { ...update, tick: { ...s.tick, paused: result.reason } };
    }
    if (s.holdUntil) update.holdUntil = null; // the hold has run out
    if (current !== null && isManualOverride(current, s.lastAgentSetpoint, config.baselineCelsius)) {
      const until = new Date(now(s).getTime() + config.manualOverrideHoldMinutes * 60_000).toISOString();
      return {
        lastAgentSetpoint: current, // adopt it: once the hold ends, this is no longer "a change"
        holdUntil: until,
        tick: { ...s.tick, manualOverride: true, paused: `manual change to ${current} °C, holding until ${until}` },
      };
    }
    if (s.lastAgentSetpoint === null && current !== null) update.lastAgentSetpoint = current;
    return update;
  };

  const readWeather = async (s: GraphState) => {
    const coords = { latitude: location.latitude, longitude: location.longitude };
    const [weather, forecast] = await Promise.all([
      tools.call<CurrentWeather>("get_current_weather", coords),
      tools.call("get_weather_forecast", { ...coords, hours: config.forecastHours }),
    ]);
    return { tick: { ...s.tick, weather, forecast } };
  };

  const key = (s: GraphState) =>
    inputsKey({
      weather: s.tick.weather!,
      indoorCelsius: s.tick.status!.ambientCelsius,
      indoorHumidityPercent: s.tick.status!.humidityPercent,
    });

  /** Reuse the last decision when nothing it depends on has changed and it isn't too old. */
  const reuseOrDecide = (s: GraphState) => {
    const d = s.lastDecision;
    if (!d) return "decide";
    const ageMinutes = (now(s).getTime() - new Date(d.at).getTime()) / 60_000;
    return d.inputsKey === key(s) && ageMinutes < config.maxDecisionAgeMinutes ? "reuse" : "decide";
  };

  const reuse = (s: GraphState) => ({ tick: { ...s.tick, decision: s.lastDecision!, decisionReused: true } });

  const decideNode = async (s: GraphState) => {
    const decision = await decide({
      localTime: s.tick.localTime!,
      location: location.displayName,
      latitude: location.latitude,
      longitude: location.longitude,
      thermostat: s.tick.status,
      currentWeather: s.tick.weather,
      forecast: s.tick.forecast,
    });
    const stored: StoredDecision = { ...decision, at: s.tick.now, inputsKey: key(s) };
    return { lastDecision: stored, tick: { ...s.tick, decision: stored, decisionReused: false } };
  };

  const guardNode = (s: GraphState) => ({
    tick: {
      ...s.tick,
      guard: guard(
        { offsetCelsius: s.tick.decision!.offsetCelsius, currentCelsius: s.tick.status!.heatSetpointCelsius!, lastChangeAt: s.lastChangeAt, now: now(s) },
        config,
      ),
    },
  });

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

  return new StateGraph(State)
    .addNode("readThermostat", readThermostat)
    .addNode("gate", checkGate)
    .addNode("readWeather", readWeather)
    .addNode("reuse", reuse)
    .addNode("decide", decideNode)
    .addNode("guard", guardNode)
    .addNode("apply", apply)
    .addEdge(START, "readThermostat")
    .addEdge("readThermostat", "gate")
    .addConditionalEdges("gate", (s) => (s.tick.paused ? END : "readWeather"), ["readWeather", END])
    .addConditionalEdges("readWeather", reuseOrDecide, { reuse: "reuse", decide: "decide" })
    .addEdge("reuse", "guard")
    .addEdge("decide", "guard")
    .addConditionalEdges("guard", (s) => (s.tick.guard!.action === "set" ? "apply" : END), ["apply", END])
    .addEdge("apply", END)
    .compile({ checkpointer });
}

export type TickGraph = ReturnType<typeof buildGraph>;

export const THREAD = { configurable: { thread_id: "thermostat" } };

/** Runs one tick and returns its outcome. */
export async function runTick(graph: TickGraph, at = new Date()): Promise<GraphState> {
  return (await graph.invoke({ tick: { now: at.toISOString() } }, THREAD)) as GraphState;
}
