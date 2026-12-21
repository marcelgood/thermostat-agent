/** What the MCP server reports about the thermostat, whatever the backend. Temperatures in °C. */
export type ThermostatMode = "HEAT" | "COOL" | "HEATCOOL" | "OFF";

export interface ThermostatStatus {
  deviceId: string;
  displayName: string | null;
  connectivity: "ONLINE" | "OFFLINE" | "UNKNOWN";
  mode: ThermostatMode;
  /** "MANUAL_ECO" when Eco is on, "OFF" when it is off, "UNKNOWN" when there is no Eco switch. */
  eco: "MANUAL_ECO" | "OFF" | "UNKNOWN";
  heatSetpointCelsius: number | null;
  coolSetpointCelsius: number | null;
  ambientCelsius: number | null;
  humidityPercent: number | null;
  /** HEATING, COOLING or OFF: whether the system is running right now. */
  hvacStatus: "HEATING" | "COOLING" | "OFF" | null;
  fetchedAt: string;
}
