import { describe, expect, it } from "vitest";
import {
  HomebridgeClient,
  findEcoSwitch,
  findOccupancySwitch,
  findThermostat,
  toStatus,
  type HbService,
} from "../src/homebridge/client.js";

const bridge = { name: "Homebridge", username: "0E:AA:BB:CC:DD:EE" };
const thermostat: HbService = {
  uniqueId: "abc123",
  aid: 7,
  type: "Thermostat",
  serviceName: "Living Room Thermostat",
  instance: bridge,
  values: {
    CurrentHeatingCoolingState: 1,
    TargetHeatingCoolingState: 1,
    CurrentTemperature: 20.1,
    TargetTemperature: 20.5,
    CurrentRelativeHumidity: 48,
    TemperatureDisplayUnits: 1,
  },
};
const eco: HbService = {
  uniqueId: "eco1",
  aid: 7,
  type: "Switch",
  serviceName: "Living Room Eco Mode",
  instance: bridge,
  values: { On: false },
};
const otherSwitch: HbService = {
  uniqueId: "sw2",
  aid: 9,
  type: "Switch",
  serviceName: "Porch Light",
  instance: bridge,
  values: { On: true },
};
/** A homebridge-dummy switch with its mirroring occupancy sensor, as in a real setup. */
const occupied: HbService = {
  uniqueId: "occ1",
  aid: 78,
  type: "Switch",
  serviceName: "Home Occupied",
  instance: bridge,
  values: { On: 1 },
};
const dummySensor: HbService = {
  uniqueId: "occ1s",
  aid: 78,
  type: "OccupancySensor",
  serviceName: "Home Occupied",
  instance: bridge,
  values: { OccupancyDetected: 1 },
};
/** homebridge-nest's own Home/Away sensor, which can have the same name. */
const nestSensor: HbService = {
  uniqueId: "nest-away",
  aid: 14,
  type: "OccupancySensor",
  serviceName: "Home Occupied",
  instance: bridge,
  values: { OccupancyDetected: 0 },
};

describe("toStatus", () => {
  it("maps the HomeKit thermostat to the agent's status", () => {
    expect(
      toStatus({ thermostat, eco, occupancy: occupied }, new Date("2027-01-13T20:00:00Z")),
    ).toEqual({
      deviceId: "abc123",
      displayName: "Living Room Thermostat",
      connectivity: "UNKNOWN",
      mode: "HEAT",
      eco: "OFF",
      occupancy: "OCCUPIED",
      temperatureUnit: "FAHRENHEIT",
      heatSetpointCelsius: 20.5,
      coolSetpointCelsius: null,
      ambientCelsius: 20.1,
      humidityPercent: 48,
      hvacStatus: "HEATING",
      fetchedAt: "2027-01-13T20:00:00.000Z",
    });
  });

  it("reads the unit the thermostat is set to", () => {
    const unit = (TemperatureDisplayUnits: number) =>
      toStatus({
        thermostat: { ...thermostat, values: { ...thermostat.values, TemperatureDisplayUnits } },
        eco,
        occupancy: undefined,
      }).temperatureUnit;
    expect(unit(0)).toBe("CELSIUS");
    expect(unit(1)).toBe("FAHRENHEIT");
  });

  it("reads Eco from the switch, and OFF/HEATCOOL modes", () => {
    const occupancy = undefined;
    expect(toStatus({ thermostat, eco: { ...eco, values: { On: true } }, occupancy }).eco).toBe(
      "MANUAL_ECO",
    );
    expect(toStatus({ thermostat, eco: undefined, occupancy }).eco).toBe("UNKNOWN");
    expect(
      toStatus({
        thermostat: {
          ...thermostat,
          values: { ...thermostat.values, TargetHeatingCoolingState: 0 },
        },
        eco,
        occupancy,
      }).mode,
    ).toBe("OFF");
    const auto = toStatus({
      thermostat: {
        ...thermostat,
        values: {
          ...thermostat.values,
          TargetHeatingCoolingState: 3,
          HeatingThresholdTemperature: 19,
          CoolingThresholdTemperature: 24,
        },
      },
      eco,
      occupancy,
    });
    expect(auto).toMatchObject({
      mode: "HEATCOOL",
      heatSetpointCelsius: 19,
      coolSetpointCelsius: 24,
    });
  });

  it("reports a StatusFault as offline", () => {
    expect(
      toStatus({
        thermostat: { ...thermostat, values: { ...thermostat.values, StatusFault: 1 } },
        eco,
        occupancy: undefined,
      }).connectivity,
    ).toBe("OFFLINE");
  });

  it("reads occupancy from the switch", () => {
    expect(
      toStatus({ thermostat, eco, occupancy: { ...occupied, values: { On: 0 } } }).occupancy,
    ).toBe("UNOCCUPIED");
    expect(
      toStatus({ thermostat, eco, occupancy: { ...occupied, values: { On: false } } }).occupancy,
    ).toBe("UNOCCUPIED");
    expect(toStatus({ thermostat, eco, occupancy: undefined }).occupancy).toBe("UNKNOWN");
  });
});

describe("finding the services", () => {
  const all = [otherSwitch, thermostat, eco];
  it("finds the only thermostat and its Eco switch", () => {
    expect(findThermostat(all, { url: "x" }).uniqueId).toBe("abc123");
    expect(findEcoSwitch(all, thermostat, { url: "x" })?.uniqueId).toBe("eco1");
  });
  it("needs a name when there are several thermostats", () => {
    const two = [...all, { ...thermostat, uniqueId: "t2", aid: 8, serviceName: "Bedroom" }];
    expect(() => findThermostat(two, { url: "x" })).toThrow(/HOMEBRIDGE_THERMOSTAT_NAME/);
    expect(findThermostat(two, { url: "x", thermostatName: "Bedroom" }).uniqueId).toBe("t2");
  });
  it("uses the configured Eco switch name", () => {
    expect(
      findEcoSwitch(all, thermostat, { url: "x", ecoSwitchName: "Porch Light" })?.uniqueId,
    ).toBe("sw2");
  });
  it("finds the occupancy switch, not the occupancy sensors with the same name", () => {
    const home = [...all, nestSensor, dummySensor, occupied];
    expect(findOccupancySwitch(home, { url: "x" })?.uniqueId).toBe("occ1");
    expect(findOccupancySwitch(all, { url: "x" })).toBeUndefined();
    expect(
      findOccupancySwitch(home, { url: "x", occupancySwitchName: "Porch Light" })?.uniqueId,
    ).toBe("sw2");
    expect(() =>
      findOccupancySwitch([...home, { ...occupied, uniqueId: "occ2", aid: 79 }], { url: "x" }),
    ).toThrow(/Several switches named "Home Occupied"/);
  });
});

describe("HomebridgeClient", () => {
  function fakeHomebridge() {
    const requests: { method: string; path: string; auth?: string; body?: unknown }[] = [];
    let tokens = 0;
    let expireNext = false;
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      requests.push({
        method,
        path: url.pathname,
        auth,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url.pathname === "/api/auth/login") {
        const body = JSON.parse(String(init?.body));
        if (body.username === "me" && !body.otp)
          return Response.json({ message: "2FA Code Required", statusCode: 412 }, { status: 412 });
        if (body.password !== "secret") return new Response("bad", { status: 401 });
        return Response.json({
          access_token: `token${++tokens}`,
          token_type: "Bearer",
          expires_in: 28800,
        });
      }
      if (expireNext) {
        expireNext = false;
        return new Response("expired", { status: 401 });
      }
      if (url.pathname === "/api/accessories" && method === "GET")
        return Response.json([thermostat, eco, occupied]);
      if (url.pathname === "/api/accessories/abc123" && method === "PUT")
        return Response.json({ ...thermostat });
      if (url.pathname === "/api/accessories/eco1" && method === "PUT")
        return Response.json({ ...eco });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    return { fetchFn, requests, expire: () => (expireNext = true) };
  }

  it("logs in, reads the thermostat and sets the target temperature", async () => {
    const hb = fakeHomebridge();
    const client = new HomebridgeClient(
      { url: "http://hb:8581", username: "admin", password: "secret" },
      hb.fetchFn,
    );
    expect((await client.status()).heatSetpointCelsius).toBe(20.5);
    await client.setTargetTemperature("abc123", 21.5);
    expect(hb.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /api/auth/login",
      "GET /api/accessories",
      "PUT /api/accessories/abc123",
    ]);
    expect(hb.requests[2]).toMatchObject({
      auth: "Bearer token1",
      body: { characteristicType: "TargetTemperature", value: 21.5 },
    });
  });

  it("reads occupancy and turns a switch off", async () => {
    const hb = fakeHomebridge();
    const client = new HomebridgeClient(
      { url: "http://hb:8581", username: "admin", password: "secret" },
      hb.fetchFn,
    );
    expect((await client.status()).occupancy).toBe("OCCUPIED");
    await client.setSwitch("eco1", false);
    expect(hb.requests.at(-1)).toMatchObject({
      method: "PUT",
      path: "/api/accessories/eco1",
      body: { characteristicType: "On", value: false },
    });
  });

  it("logs in again once when the token has expired", async () => {
    const hb = fakeHomebridge();
    const client = new HomebridgeClient(
      { url: "http://hb:8581", username: "admin", password: "secret" },
      hb.fetchFn,
    );
    await client.status();
    hb.expire();
    await client.status();
    expect(hb.requests.filter((r) => r.path === "/api/auth/login")).toHaveLength(2);
    expect(hb.requests.at(-1)?.auth).toBe("Bearer token2");
  });

  it("explains a failed login", async () => {
    const hb = fakeHomebridge();
    const client = new HomebridgeClient(
      { url: "http://hb:8581", username: "admin", password: "wrong" },
      hb.fetchFn,
    );
    await expect(client.status()).rejects.toThrow(/HOMEBRIDGE_USERNAME and HOMEBRIDGE_PASSWORD/);
  });

  it("explains that a user with 2FA can't be used", async () => {
    const hb = fakeHomebridge();
    const client = new HomebridgeClient(
      { url: "http://hb:8581", username: "me", password: "secret" },
      hb.fetchFn,
    );
    await expect(client.status()).rejects.toThrow(/has 2FA turned on.*separate Homebridge UI user/);
  });

  it("waits before logging in again after a rejected login, so the user isn't locked out", async () => {
    const hb = fakeHomebridge();
    let now = Date.parse("2027-01-13T20:00:00Z");
    const client = new HomebridgeClient(
      { url: "http://hb:8581", username: "admin", password: "wrong" },
      hb.fetchFn,
      () => now,
    );
    const logins = () => hb.requests.filter((r) => r.path === "/api/auth/login").length;
    await expect(client.status()).rejects.toThrow(/check HOMEBRIDGE_USERNAME/);
    now += 20 * 60_000;
    await expect(client.status()).rejects.toThrow(
      /Not trying again before 2027-01-13T20:30:00.000Z/,
    );
    expect(logins()).toBe(1);
    now += 11 * 60_000;
    await expect(client.status()).rejects.toThrow(/check HOMEBRIDGE_USERNAME/);
    expect(logins()).toBe(2);
  });

  it("doesn't wait after a network error", async () => {
    let calls = 0;
    const down = (async () => {
      calls++;
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const client = new HomebridgeClient(
      { url: "http://hb:8581", username: "admin", password: "secret" },
      down,
    );
    await expect(client.status()).rejects.toThrow();
    await expect(client.status()).rejects.toThrow();
    expect(calls).toBe(2);
  });

  it("points at insecure mode when the accessory API isn't there", async () => {
    const hb = fakeHomebridge();
    const client = new HomebridgeClient(
      { url: "http://hb:8581", username: "admin", password: "secret" },
      hb.fetchFn,
    );
    await expect(client.setTargetTemperature("nope", 21)).rejects.toThrow(/insecure mode/);
  });
});
