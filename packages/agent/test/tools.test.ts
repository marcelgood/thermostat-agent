import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { mcpServerEnv, resolveLocation, type ToolPort } from "../src/tools.js";

describe("mcpServerEnv", () => {
  it("passes the Homebridge settings to the MCP server, but not the Anthropic key", () => {
    const env = mcpServerEnv({
      HOMEBRIDGE_URL: "http://hb:8581",
      HOMEBRIDGE_PASSWORD: "pw",
      ANTHROPIC_API_KEY: "sk-ant-x",
      PATH: "/usr/bin",
      OTHER: "x",
    });
    expect(env).toEqual({
      HOMEBRIDGE_URL: "http://hb:8581",
      HOMEBRIDGE_PASSWORD: "pw",
      PATH: "/usr/bin",
    });
  });
});

describe("resolveLocation", () => {
  const calls: unknown[] = [];
  const port = {
    call: async (name: string, args: unknown) => (calls.push([name, args]), {}),
    readTools: () => [],
  } as unknown as ToolPort;

  it("passes on only the postal code and country, whatever else the config has", async () => {
    const config = ConfigSchema.parse({
      address: {
        street: "100 Example St",
        city: "Portland",
        state: "OR",
        postalCode: "97204",
        country: "US",
      },
    });
    await resolveLocation(config, port);
    expect(calls).toEqual([["resolve_location", { postalCode: "97204", country: "US" }]]);
  });
  it("rounds the coordinates of locationOverride", async () => {
    const config = ConfigSchema.parse({
      address: { postalCode: "97204", country: "US" },
      locationOverride: {
        latitude: 45.5188879,
        longitude: -122.6751772,
        timezone: "America/Los_Angeles",
      },
    });
    expect(await resolveLocation(config, port)).toMatchObject({
      latitude: 45.52,
      longitude: -122.68,
    });
  });
});
