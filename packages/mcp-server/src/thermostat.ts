/**
 * What the MCP server reports about the thermostat (get_thermostat_status), whatever the
 * backend behind it. Today that is Homebridge (homebridge/client.ts). Temperatures are in °C,
 * whatever unit the thermostat itself shows (temperatureUnit).
 * It also says whether anybody is home, because the agent reads both in one go.
 */
export type ThermostatMode = "HEAT" | "COOL" | "HEATCOOL" | "OFF";

export interface ThermostatStatus {
  /** The backend's id for the thermostat (Homebridge: the service's uniqueId). */
  deviceId: string;
  displayName: string | null;
  /** UNKNOWN when the backend doesn't report it. */
  connectivity: "ONLINE" | "OFFLINE" | "UNKNOWN";
  mode: ThermostatMode;
  /** "MANUAL_ECO" when Eco is on, "OFF" when it is off, "UNKNOWN" when there is no Eco switch. */
  eco: "MANUAL_ECO" | "OFF" | "UNKNOWN";
  /**
   * Whether somebody is at home, from the occupancy switch in Homebridge ("Home Occupied" by
   * default). UNKNOWN when there is no such switch.
   */
  occupancy: "OCCUPIED" | "UNOCCUPIED" | "UNKNOWN";
  /** The unit the thermostat is set to show. Its setpoints move in 0.5 °C or whole °F steps. */
  temperatureUnit: "CELSIUS" | "FAHRENHEIT";
  heatSetpointCelsius: number | null;
  coolSetpointCelsius: number | null;
  ambientCelsius: number | null;
  humidityPercent: number | null;
  /** HEATING, COOLING or OFF: whether the system is running right now. */
  hvacStatus: "HEATING" | "COOLING" | "OFF" | null;
  fetchedAt: string;
}
