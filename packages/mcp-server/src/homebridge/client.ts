/**
 * The Nest thermostat through Homebridge (homebridge-nest), via the Homebridge UI's REST API
 * (homebridge-config-ui-x). Controlling accessories through that API needs Homebridge's
 * insecure mode (-I). HomeKit temperatures are always °C, whatever the display unit.
 *
 * How it works: log in with a UI user to get a token; GET /api/accessories lists every HomeKit
 * service Homebridge exposes, with its current characteristic values (TargetTemperature, ...);
 * PUT /api/accessories/{uniqueId} sets one characteristic. homebridge-nest shows the thermostat
 * as a "Thermostat" service and Eco mode as a separate "Switch". Whether anybody is home comes
 * from another Switch ("Home Occupied" by default, e.g. a homebridge-dummy switch).
 *
 * The functions that turn the accessory list into a thermostat status are exported on their
 * own, so they can be tested without a Homebridge (homebridge.test.ts).
 */
import type { ThermostatMode, ThermostatStatus } from "../thermostat.js";

export type Fetch = typeof fetch;

/** Homebridge refused the credentials (wrong password, or 2FA required). Not worth retrying soon. */
class LoginRejected extends Error {}

export interface HomebridgeSettings {
  /** e.g. http://homebridge.local:8581 */
  url: string;
  username?: string;
  password?: string;
  /** The thermostat service's name, if Homebridge has more than one thermostat. */
  thermostatName?: string;
  /** The Eco switch's name, if it can't be found next to the thermostat. */
  ecoSwitchName?: string;
  /** The switch that is on while somebody is home; DEFAULT_OCCUPANCY_SWITCH if not set. */
  occupancySwitchName?: string;
}

/** The occupancy switch's name when HOMEBRIDGE_OCCUPANCY_SWITCH_NAME isn't set. */
export const DEFAULT_OCCUPANCY_SWITCH = "Home Occupied";

/** The HOMEBRIDGE_* environment variables (see .env.example). Empty values count as unset. */
export function readHomebridgeSettings(env: NodeJS.ProcessEnv = process.env): HomebridgeSettings {
  if (!env.HOMEBRIDGE_URL) throw new Error("Missing HOMEBRIDGE_URL in .env (see .env.example).");
  return {
    url: env.HOMEBRIDGE_URL.replace(/\/+$/, ""),
    username: env.HOMEBRIDGE_USERNAME || undefined,
    password: env.HOMEBRIDGE_PASSWORD || undefined,
    thermostatName: env.HOMEBRIDGE_THERMOSTAT_NAME || undefined,
    ecoSwitchName: env.HOMEBRIDGE_ECO_SWITCH_NAME || undefined,
    occupancySwitchName: env.HOMEBRIDGE_OCCUPANCY_SWITCH_NAME || undefined,
  };
}

/** One service from GET /api/accessories. Only the fields used here. */
export interface HbService {
  /** Homebridge UI's id for the service; the PUT that sets a value uses it. */
  uniqueId: string;
  /** HomeKit accessory id; services of one accessory (thermostat, Eco switch) share it. */
  aid: number;
  /** HomeKit service type, e.g. "Thermostat", "Switch". */
  type: string;
  serviceName: string;
  /** Current characteristic values by name, e.g. { TargetTemperature: 20.5, On: false }. */
  values: Record<string, unknown>;
  accessoryInformation?: Record<string, unknown>;
  /** The bridge the accessory belongs to (main bridge or a child bridge). */
  instance?: { name?: string; username?: string };
}

/** HomeKit's TargetHeatingCoolingState values; 3 (AUTO) is the Nest's heat-cool range mode. */
const MODES: Record<number, ThermostatMode> = { 0: "OFF", 1: "HEAT", 2: "COOL", 3: "HEATCOOL" };
/** HomeKit's CurrentHeatingCoolingState: what the system is doing right now. */
const HVAC: Record<number, ThermostatStatus["hvacStatus"]> = {
  0: "OFF",
  1: "HEATING",
  2: "COOLING",
};

/** A finite number, or null for anything else (missing characteristic, null, text). */
function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Same HomeKit accessory: same accessory id on the same bridge (aids are only unique per bridge). */
function sameAccessory(a: HbService, b: HbService): boolean {
  return a.aid === b.aid && a.instance?.username === b.instance?.username;
}

/** The thermostat service: the one named in the settings, or the only one. */
export function findThermostat(services: HbService[], settings: HomebridgeSettings): HbService {
  const thermostats = services.filter((s) => s.type === "Thermostat");
  const names = thermostats.map((s) => s.serviceName).join(", ");
  if (settings.thermostatName) {
    const named = thermostats.find((s) => s.serviceName === settings.thermostatName);
    if (!named) {
      throw new Error(
        `No thermostat named "${settings.thermostatName}" in Homebridge (have: ${names || "none"}).`,
      );
    }
    return named;
  }
  if (thermostats.length === 0)
    throw new Error("Homebridge has no thermostat accessory. Is homebridge-nest running?");
  if (thermostats.length > 1) {
    throw new Error(
      `Several thermostats in Homebridge; set HOMEBRIDGE_THERMOSTAT_NAME to one of: ${names}`,
    );
  }
  return thermostats[0]!;
}

/**
 * homebridge-nest's Eco switch, found in this order:
 * 1. the Switch named in HOMEBRIDGE_ECO_SWITCH_NAME;
 * 2. a Switch with "eco" in its name on the thermostat's own accessory;
 * 3. the only Switch with "eco" in its name anywhere.
 * undefined if none matches; the status then reports Eco as UNKNOWN.
 */
export function findEcoSwitch(
  services: HbService[],
  thermostat: HbService,
  settings: HomebridgeSettings,
): HbService | undefined {
  const switches = services.filter((s) => s.type === "Switch");
  if (settings.ecoSwitchName) return switches.find((s) => s.serviceName === settings.ecoSwitchName);
  const eco = (s: HbService) => /\beco\b/i.test(s.serviceName);
  return (
    switches.find((s) => eco(s) && sameAccessory(s, thermostat)) ??
    (switches.filter(eco).length === 1 ? switches.find(eco) : undefined)
  );
}

/**
 * The occupancy switch: the Switch with the configured name. Only a Switch counts: other
 * accessories can share the name (homebridge-nest's own Home/Away occupancy sensor may be called
 * "Home Occupied" too, and is slower). undefined if there is none; occupancy is then UNKNOWN.
 */
export function findOccupancySwitch(
  services: HbService[],
  settings: HomebridgeSettings,
): HbService | undefined {
  const name = occupancySwitchName(settings);
  const named = services.filter((s) => s.type === "Switch" && s.serviceName === name);
  if (named.length > 1) {
    throw new Error(
      `Several switches named "${name}" in Homebridge; rename one, or set HOMEBRIDGE_OCCUPANCY_SWITCH_NAME.`,
    );
  }
  return named[0];
}

/** The occupancy switch's name: the configured one, or DEFAULT_OCCUPANCY_SWITCH. */
export function occupancySwitchName(settings: HomebridgeSettings): string {
  return settings.occupancySwitchName ?? DEFAULT_OCCUPANCY_SWITCH;
}

/** A HomeKit On value: Homebridge reports true/false or 1/0. */
function isOn(s: HbService): boolean {
  return s.values.On === true || s.values.On === 1;
}

/** The services the status is made from. */
export interface HomeServices {
  thermostat: HbService;
  eco: HbService | undefined;
  occupancy: HbService | undefined;
}

/**
 * Turns the HomeKit services into the thermostat status the MCP tools report. In heat-cool mode
 * the heat setpoint is the lower end of the range. Homebridge only reports connectivity if the
 * accessory has a StatusFault characteristic; without one it is UNKNOWN.
 */
export function toStatus(
  { thermostat, eco, occupancy }: HomeServices,
  now = new Date(),
): ThermostatStatus {
  const v = thermostat.values;
  const mode = MODES[Number(v.TargetHeatingCoolingState)] ?? "OFF";
  const target = num(v.TargetTemperature);
  const heatThreshold = num(v.HeatingThresholdTemperature);
  const coolThreshold = num(v.CoolingThresholdTemperature);
  const fault = num(v.StatusFault);
  return {
    deviceId: thermostat.uniqueId,
    displayName: thermostat.serviceName || null,
    connectivity: fault === 1 ? "OFFLINE" : fault === 0 ? "ONLINE" : "UNKNOWN",
    mode,
    eco: eco ? (isOn(eco) ? "MANUAL_ECO" : "OFF") : "UNKNOWN",
    occupancy: occupancy ? (isOn(occupancy) ? "OCCUPIED" : "UNOCCUPIED") : "UNKNOWN",
    // HomeKit: 0 is Celsius, 1 Fahrenheit. homebridge-nest passes on the Nest's own setting.
    temperatureUnit: num(v.TemperatureDisplayUnits) === 1 ? "FAHRENHEIT" : "CELSIUS",
    heatSetpointCelsius: mode === "HEATCOOL" ? heatThreshold : mode === "HEAT" ? target : null,
    coolSetpointCelsius: mode === "HEATCOOL" ? coolThreshold : mode === "COOL" ? target : null,
    ambientCelsius: num(v.CurrentTemperature),
    humidityPercent: num(v.CurrentRelativeHumidity),
    hvacStatus: HVAC[Number(v.CurrentHeatingCoolingState)] ?? null,
    fetchedAt: now.toISOString(),
  };
}

/**
 * After a failed login, wait this long before trying again: Homebridge locks a user out after 10
 * failures.
 */
export const LOGIN_RETRY_MINUTES = 30;

/**
 * Talks to the Homebridge UI. Logs in when it first needs a token, and again when the token has
 * expired (the UI's session timeout). fetchFn and now are parameters so tests can fake Homebridge
 * and the clock.
 */
export class HomebridgeClient {
  private token: string | undefined;
  /** Set after a rejected login: until when not to try again, and the error to report meanwhile. */
  private loginBlocked: { until: number; message: string } | undefined;

  constructor(
    private readonly settings: HomebridgeSettings,
    private readonly fetchFn: Fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Gets a token, unless a recent login was rejected: then it fails straight away until
   * LOGIN_RETRY_MINUTES have passed. Network errors don't count; those are retried next time.
   */
  private async login(): Promise<string> {
    if (this.loginBlocked && this.now() < this.loginBlocked.until) {
      const at = new Date(this.loginBlocked.until).toISOString();
      throw new Error(
        `${this.loginBlocked.message} (Not trying again before ${at}, to avoid locking the user out.)`,
      );
    }
    try {
      const token = await this.attemptLogin();
      this.loginBlocked = undefined;
      return token;
    } catch (e) {
      if (e instanceof LoginRejected) {
        this.loginBlocked = {
          until: this.now() + LOGIN_RETRY_MINUTES * 60_000,
          message: e.message,
        };
      }
      throw e;
    }
  }

  /** One login request. Throws LoginRejected when Homebridge refuses the credentials. */
  private async attemptLogin(): Promise<string> {
    const { url, username, password } = this.settings;
    // With the UI's authentication set to "none", /api/auth/noauth hands out a token.
    const res = username
      ? await this.fetchFn(`${url}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username, password }),
        })
      : await this.fetchFn(`${url}/api/auth/noauth`, { method: "POST" });
    if (res.status === 412) {
      // Homebridge UI: "2FA Code Required" / "2FA Code Invalid".
      throw new LoginRejected(
        `The Homebridge user "${username}" has 2FA turned on, and the agent can't enter codes. ` +
          "Create a separate Homebridge UI user for the agent without 2FA (it doesn't need to be an admin) " +
          "and put it in HOMEBRIDGE_USERNAME and HOMEBRIDGE_PASSWORD.",
      );
    }
    if (res.status === 401 || res.status === 403) {
      throw new LoginRejected(
        `Homebridge rejected the login (${res.status}): check HOMEBRIDGE_USERNAME and HOMEBRIDGE_PASSWORD.`,
      );
    }
    if (!res.ok) throw new Error(`Homebridge login failed (${res.status}): ${await res.text()}`);
    const body = (await res.json()) as { access_token?: string };
    if (!body.access_token) throw new Error("Homebridge login returned no access token.");
    return body.access_token;
  }

  /**
   * An authenticated API request, returning the parsed JSON response. On a 401 (expired token)
   * it logs in again and retries once.
   */
  private async request<R>(
    path: string,
    init?: { method: string; body: unknown },
    retried = false,
  ): Promise<R> {
    this.token ??= await this.login();
    let res: Response;
    try {
      res = await this.fetchFn(`${this.settings.url}${path}`, {
        method: init?.method ?? "GET",
        headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
        body: init ? JSON.stringify(init.body) : undefined,
      });
    } catch (e) {
      throw new Error(`Can't reach Homebridge at ${this.settings.url}: ${(e as Error).message}`);
    }
    if (res.status === 401 && !retried) {
      this.token = undefined; // expired: log in again once
      return this.request(path, init, true);
    }
    const text = await res.text();
    if (!res.ok) {
      const hint =
        res.status === 400 || res.status === 404
          ? " Is Homebridge running in insecure mode (-I)? The accessories API needs it."
          : "";
      throw new Error(
        `Homebridge ${init?.method ?? "GET"} ${path} failed (${res.status}): ${text}${hint}`,
      );
    }
    return (text ? JSON.parse(text) : {}) as R;
  }

  /** Every HomeKit service Homebridge exposes, with current values. */
  accessories(): Promise<HbService[]> {
    return this.request<HbService[]>("/api/accessories");
  }

  /** The thermostat, its Eco switch and the occupancy switch (if found), read fresh from Homebridge. */
  async home(): Promise<HomeServices> {
    const services = await this.accessories();
    const thermostat = findThermostat(services, this.settings);
    return {
      thermostat,
      eco: findEcoSwitch(services, thermostat, this.settings),
      occupancy: findOccupancySwitch(services, this.settings),
    };
  }

  async status(): Promise<ThermostatStatus> {
    return toStatus(await this.home());
  }

  /** Sets the thermostat's target temperature; homebridge-nest passes it on to the Nest. */
  async setTargetTemperature(uniqueId: string, celsius: number): Promise<void> {
    await this.request(`/api/accessories/${encodeURIComponent(uniqueId)}`, {
      method: "PUT",
      body: { characteristicType: "TargetTemperature", value: celsius },
    });
  }

  /** Turns a switch on or off; for the Eco switch, homebridge-nest passes it on to the Nest. */
  async setSwitch(uniqueId: string, on: boolean): Promise<void> {
    await this.request(`/api/accessories/${encodeURIComponent(uniqueId)}`, {
      method: "PUT",
      body: { characteristicType: "On", value: on },
    });
  }
}
