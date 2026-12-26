#!/usr/bin/env node
/**
 * MCP server (stdio) for the smart thermostat agent: the Nest thermostat through Homebridge
 * (homebridge-nest), and weather and geocoding through Open-Meteo and Nominatim.
 *
 * The agent starts this as a child process (packages/agent/src/tools.ts) and calls its tools;
 * any other MCP client can use it too. stdout is the MCP channel, so this process must never
 * print anything else there.
 *
 * Every tool returns its result as one JSON text block. A failure comes back as an MCP error
 * result (isError) with a message saying what to fix, rather than crashing the server.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { HomebridgeClient, readHomebridgeSettings, toStatus } from "./homebridge/client.js";
import { loadEnv } from "./paths.js";
import { currentWeather, forecast } from "./weather/openMeteo.js";
import { AddressSchema, resolveLocation } from "./weather/location.js";

loadEnv();

/**
 * Lowest and highest heat setpoint the server accepts, whatever the caller asks for. A safety net
 * of its own, independent of the agent's (narrower) limits, for any client of this server.
 */
const MIN_SETPOINT = 15;
const MAX_SETPOINT = 25;

let homebridgeClient: HomebridgeClient | undefined;

/**
 * The Homebridge client, created on first use, so a missing setting shows up as a tool error
 * rather than a crash. It lives as long as the server, so its login token is reused across calls.
 */
function homebridge(): HomebridgeClient {
  homebridgeClient ??= new HomebridgeClient(readHomebridgeSettings());
  return homebridgeClient;
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

/** A successful tool result: the value as JSON text. */
function json(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/** A failed tool result: the caller sees the message. */
function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** Runs a tool's work and turns its result, or the error it throws, into a tool result. */
async function run(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return json(await fn());
  } catch (e) {
    return fail((e as Error).message);
  }
}

const server = new McpServer({ name: "smart-thermostat", version: "0.1.0" });

// The tools. Each has a description for the model (it reads them to choose a tool) and hints
// for MCP clients: readOnlyHint says whether it changes anything, openWorldHint that it talks
// to outside systems.

/** The input of the weather tools. */
const coords = {
  latitude: z.number().min(-90).max(90).describe("Latitude in degrees"),
  longitude: z.number().min(-180).max(180).describe("Longitude in degrees"),
};

server.registerTool(
  "get_thermostat_status",
  {
    title: "Thermostat status",
    description:
      "Reads the Nest thermostat: mode (HEAT/COOL/HEATCOOL/OFF), eco (MANUAL_ECO or OFF), heat setpoint, " +
      "indoor temperature and humidity, whether the heating is running, and connectivity. " +
      "Temperatures in °C; temperatureUnit is what the thermostat shows. " +
      "Also occupancy (OCCUPIED, UNOCCUPIED or UNKNOWN): whether anybody is home.",
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  () => run(() => homebridge().status()),
);

server.registerTool(
  "set_heat_setpoint",
  {
    title: "Set heat setpoint",
    description: `Sets the Nest's heat setpoint in °C (${MIN_SETPOINT}–${MAX_SETPOINT}). Only works in HEAT mode with Eco off.`,
    inputSchema: { celsius: z.number().describe("Heat setpoint in °C") },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async ({ celsius }) => {
    if (!Number.isFinite(celsius) || celsius < MIN_SETPOINT || celsius > MAX_SETPOINT) {
      return fail(`Refused: ${celsius} °C is outside ${MIN_SETPOINT}–${MAX_SETPOINT} °C.`);
    }
    // Read the thermostat first and refuse in the states where the agent would pause anyway:
    // whoever calls this tool, it never changes a thermostat that is off, in Eco or offline.
    return run(async () => {
      const client = homebridge();
      const home = await client.home();
      const before = toStatus(home);
      if (before.connectivity === "OFFLINE") throw new Error("Refused: the thermostat is offline.");
      if (before.mode !== "HEAT")
        throw new Error(`Refused: the thermostat is in ${before.mode} mode, not HEAT.`);
      if (before.eco === "MANUAL_ECO") throw new Error("Refused: the thermostat is in Eco mode.");
      await client.setTargetTemperature(home.thermostat.uniqueId, celsius);
      return { previousCelsius: before.heatSetpointCelsius, newCelsius: celsius };
    });
  },
);

server.registerTool(
  "exit_eco_mode",
  {
    title: "Turn Eco off",
    description:
      "Turns the Nest's Eco mode off, so it goes back to its normal setpoint. Refused while the occupancy switch " +
      "says nobody is home. Does nothing if Eco is already off.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  () =>
    // Like set_heat_setpoint, it checks the state itself, whoever calls it: it never takes an
    // empty home out of Eco.
    run(async () => {
      const client = homebridge();
      const home = await client.home();
      const before = toStatus(home);
      if (!home.eco)
        throw new Error(
          "Refused: no Eco switch found in Homebridge (set HOMEBRIDGE_ECO_SWITCH_NAME).",
        );
      if (before.connectivity === "OFFLINE") throw new Error("Refused: the thermostat is offline.");
      if (before.occupancy === "UNOCCUPIED") throw new Error("Refused: nobody is home.");
      if (before.eco !== "MANUAL_ECO") return { ecoWasOn: false };
      await client.setSwitch(home.eco.uniqueId, false);
      return { ecoWasOn: true };
    }),
);

server.registerTool(
  "resolve_location",
  {
    title: "Resolve postal code",
    description:
      "Geocodes a postal code to approximate coordinates (about 1 km), the city's name and the IANA timezone. " +
      "Cached per postal code.",
    inputSchema: AddressSchema.shape,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  (address) => run(() => resolveLocation(address)),
);

server.registerTool(
  "get_current_weather",
  {
    title: "Current weather",
    description:
      "Current outdoor conditions from Open-Meteo: temperature and feels-like (°C), humidity, rain/showers/snow, " +
      "cloud cover (%), wind speed and gusts (km/h), solar radiation (W/m²), and whether it is daytime.",
    inputSchema: coords,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  ({ latitude, longitude }) => run(() => currentWeather(latitude, longitude)),
);

server.registerTool(
  "get_weather_forecast",
  {
    title: "Hourly forecast",
    description:
      "Hourly forecast from Open-Meteo for the next hours: temperature, feels-like, precipitation probability and " +
      "amount, cloud cover, wind and gusts, solar radiation. Times are local to the location.",
    inputSchema: {
      ...coords,
      hours: z.number().int().min(1).max(48).default(3).describe("How many hours ahead"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  ({ latitude, longitude, hours }) => run(() => forecast(latitude, longitude, hours)),
);

// Serve over stdin/stdout until the client closes the connection.
await server.connect(new StdioServerTransport());
