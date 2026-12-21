/**
 * The Nest thermostat through Homebridge (homebridge-nest), via the Homebridge UI's REST API
 * (homebridge-config-ui-x). Controlling accessories through that API needs Homebridge's
 * insecure mode (-I). HomeKit temperatures are always °C, whatever the display unit.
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
}

export function readHomebridgeSettings(env: NodeJS.ProcessEnv = process.env): HomebridgeSettings {
  if (!env.HOMEBRIDGE_URL) throw new Error("Missing HOMEBRIDGE_URL in .env (see .env.example).");
  return {
    url: env.HOMEBRIDGE_URL.replace(/\/+$/, ""),
    username: env.HOMEBRIDGE_USERNAME || undefined,
    password: env.HOMEBRIDGE_PASSWORD || undefined,
    thermostatName: env.HOMEBRIDGE_THERMOSTAT_NAME || undefined,
    ecoSwitchName: env.HOMEBRIDGE_ECO_SWITCH_NAME || undefined,
  };
}

/** One service from GET /api/accessories. Only the fields used here. */
export interface HbService {
  uniqueId: string;
  aid: number;
  type: string;
  serviceName: string;
  values: Record<string, unknown>;
  accessoryInformation?: Record<string, unknown>;
  instance?: { name?: string; username?: string };
}

const MODES: Record<number, ThermostatMode> = { 0: "OFF", 1: "HEAT", 2: "COOL", 3: "HEATCOOL" };
const HVAC: Record<number, ThermostatStatus["hvacStatus"]> = { 0: "OFF", 1: "HEATING", 2: "COOLING" };

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function sameAccessory(a: HbService, b: HbService): boolean {
  return a.aid === b.aid && a.instance?.username === b.instance?.username;
}

/** The thermostat service: the one named in the settings, or the only one. */
export function findThermostat(services: HbService[], settings: HomebridgeSettings): HbService {
  const thermostats = services.filter((s) => s.type === "Thermostat");
  if (settings.thermostatName) {
    const named = thermostats.find((s) => s.serviceName === settings.thermostatName);
    if (!named) {
      throw new Error(`No thermostat named "${settings.thermostatName}" in Homebridge (have: ${thermostats.map((s) => s.serviceName).join(", ") || "none"}).`);
    }
    return named;
  }
  if (thermostats.length === 0) throw new Error("Homebridge has no thermostat accessory. Is homebridge-nest running?");
  if (thermostats.length > 1) {
    throw new Error(`Several thermostats in Homebridge; set HOMEBRIDGE_THERMOSTAT_NAME to one of: ${thermostats.map((s) => s.serviceName).join(", ")}`);
  }
  return thermostats[0]!;
}

/** homebridge-nest's Eco switch: a Switch named in the settings, else one with "eco" in its name on the thermostat's accessory. */
export function findEcoSwitch(services: HbService[], thermostat: HbService, settings: HomebridgeSettings): HbService | undefined {
  const switches = services.filter((s) => s.type === "Switch");
  if (settings.ecoSwitchName) return switches.find((s) => s.serviceName === settings.ecoSwitchName);
  const eco = (s: HbService) => /\beco\b/i.test(s.serviceName);
  return switches.find((s) => eco(s) && sameAccessory(s, thermostat)) ?? (switches.filter(eco).length === 1 ? switches.find(eco) : undefined);
}

export function toStatus(thermostat: HbService, eco: HbService | undefined, now = new Date()): ThermostatStatus {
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
    eco: eco ? (eco.values.On === true || eco.values.On === 1 ? "MANUAL_ECO" : "OFF") : "UNKNOWN",
    heatSetpointCelsius: mode === "HEATCOOL" ? heatThreshold : mode === "HEAT" ? target : null,
    coolSetpointCelsius: mode === "HEATCOOL" ? coolThreshold : mode === "COOL" ? target : null,
    ambientCelsius: num(v.CurrentTemperature),
    humidityPercent: num(v.CurrentRelativeHumidity),
    hvacStatus: HVAC[Number(v.CurrentHeatingCoolingState)] ?? null,
    fetchedAt: now.toISOString(),
  };
}

/** After a failed login, wait this long before trying again: Homebridge locks a user out after 10 failures. */
export const LOGIN_RETRY_MINUTES = 30;

export class HomebridgeClient {
  private token: string | undefined;
  private loginBlocked: { until: number; message: string } | undefined;

  constructor(
    private readonly settings: HomebridgeSettings,
    private readonly fetchFn: Fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  private async login(): Promise<string> {
    if (this.loginBlocked && this.now() < this.loginBlocked.until) {
      const at = new Date(this.loginBlocked.until).toISOString();
      throw new Error(`${this.loginBlocked.message} (Not trying again before ${at}, to avoid locking the user out.)`);
    }
    try {
      const token = await this.attemptLogin();
      this.loginBlocked = undefined;
      return token;
    } catch (e) {
      if (e instanceof LoginRejected) {
        this.loginBlocked = { until: this.now() + LOGIN_RETRY_MINUTES * 60_000, message: e.message };
      }
      throw e;
    }
  }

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
      throw new LoginRejected(`Homebridge rejected the login (${res.status}): check HOMEBRIDGE_USERNAME and HOMEBRIDGE_PASSWORD.`);
    }
    if (!res.ok) throw new Error(`Homebridge login failed (${res.status}): ${await res.text()}`);
    const body = (await res.json()) as { access_token?: string };
    if (!body.access_token) throw new Error("Homebridge login returned no access token.");
    return body.access_token;
  }

  private async request<R>(path: string, init?: { method: string; body: unknown }, retried = false): Promise<R> {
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
      const hint = res.status === 400 || res.status === 404 ? " Is Homebridge running in insecure mode (-I)? The accessories API needs it." : "";
      throw new Error(`Homebridge ${init?.method ?? "GET"} ${path} failed (${res.status}): ${text}${hint}`);
    }
    return (text ? JSON.parse(text) : {}) as R;
  }

  accessories(): Promise<HbService[]> {
    return this.request<HbService[]>("/api/accessories");
  }

  async thermostat(): Promise<{ thermostat: HbService; eco: HbService | undefined }> {
    const services = await this.accessories();
    const thermostat = findThermostat(services, this.settings);
    return { thermostat, eco: findEcoSwitch(services, thermostat, this.settings) };
  }

  async status(): Promise<ThermostatStatus> {
    const { thermostat, eco } = await this.thermostat();
    return toStatus(thermostat, eco);
  }

  async setTargetTemperature(uniqueId: string, celsius: number): Promise<void> {
    await this.request(`/api/accessories/${encodeURIComponent(uniqueId)}`, {
      method: "PUT",
      body: { characteristicType: "TargetTemperature", value: celsius },
    });
  }
}
