import { describe, expect, it } from "vitest";
import { mcpServerEnv } from "../src/tools.js";

describe("mcpServerEnv", () => {
  it("passes the Homebridge settings to the MCP server, but not the Anthropic key", () => {
    const env = mcpServerEnv({ HOMEBRIDGE_URL: "http://hb:8581", HOMEBRIDGE_PASSWORD: "pw", ANTHROPIC_API_KEY: "sk-ant-x", PATH: "/usr/bin", OTHER: "x" });
    expect(env).toEqual({ HOMEBRIDGE_URL: "http://hb:8581", HOMEBRIDGE_PASSWORD: "pw", PATH: "/usr/bin" });
  });
});
