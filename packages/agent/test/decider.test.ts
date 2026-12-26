import { tool } from "@langchain/core/tools";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ConfigSchema } from "../src/config.js";
import { claudeDecider, type Situation, type Usage } from "../src/decider.js";
import { systemPrompt } from "../src/prompt.js";
import type { ToolPort } from "../src/tools.js";

const config = ConfigSchema.parse({ address: { postalCode: "97204", country: "US" } });
const situation: Situation = {
  localTime: "Wed 12:00",
  location: "Portland",
  latitude: 45.52,
  longitude: -122.68,
  thermostat: { mode: "HEAT", heatSetpointCelsius: 20.5 },
  currentWeather: { windGustsKmh: 60 },
  forecast: { hours: [] },
};

const answer = {
  offsetCelsius: 1,
  reasoning: "Strong gusts and rain.",
  factors: [{ factor: "wind", effectCelsius: 1 }],
};

let messages = 0;
/**
 * A canned API response. Each has its own id, as real ones do: LangChain merges messages with the
 * same id.
 */
function message(content: unknown[], stop_reason: string) {
  return {
    id: `msg_${++messages}`,
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content,
    stop_reason,
    stop_sequence: null,
    usage: {
      input_tokens: 10,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 5,
      output_tokens: 10,
    },
  };
}

/** A fake Anthropic client: records each request, replays canned responses. */
function fakeAnthropic(responses: unknown[]) {
  const requests: Record<string, any>[] = [];
  const create = async (req: Record<string, any>) => {
    requests.push(structuredClone(req));
    const next = responses.shift();
    if (!next) throw new Error("no more canned responses");
    return next;
  };
  const client = { messages: { create }, beta: { messages: { create } } };
  return { createClient: () => client as any, requests };
}

function fakeTools(calls: string[]): ToolPort {
  const forecastTool = tool(
    async ({ hours }) => {
      calls.push(`forecast:${hours}`);
      return JSON.stringify({ hours: [] });
    },
    {
      name: "get_weather_forecast",
      description: "forecast",
      schema: z.object({ latitude: z.number(), longitude: z.number(), hours: z.number() }),
    },
  );
  return { call: async () => ({}) as never, readTools: () => [forecastTool] };
}

describe("claudeDecider", () => {
  it("sends a request Claude Opus 5.5 accepts and parses the structured answer", async () => {
    const fake = fakeAnthropic([
      message([{ type: "text", text: JSON.stringify(answer) }], "end_turn"),
    ]);
    const decide = claudeDecider(config, fakeTools([]), { createClient: fake.createClient });
    expect(await decide(situation)).toEqual(answer);

    const req = fake.requests[0]!;
    expect(req.model).toBe("claude-opus-5-5");
    expect(req.output_config.effort).toBe("low");
    expect(req.output_config.format.type).toBe("json_schema");
    expect(req.output_config.format.schema.properties).toHaveProperty("offsetCelsius");
    // Opus 5.5 rejects forced tool use and sampling parameters.
    expect(req.tool_choice?.type ?? "auto").toBe("auto");
    expect(req).not.toHaveProperty("temperature");
    expect(req.thinking).toBeUndefined();
    // Server-side refusal fallback.
    expect(req.betas).toContain("server-side-fallback-2026-07-01");
    expect(req.fallbacks).toBe("default");
    // Only read tools reach the model.
    expect(req.tools.map((t: { name: string }) => t.name)).toEqual(["get_weather_forecast"]);
    // One system block, the prompt unchanged, cached for an hour (and the tools before it).
    expect(req.system).toEqual([
      { type: "text", text: systemPrompt(config), cache_control: { type: "ephemeral", ttl: "1h" } },
    ]);
    expect(JSON.stringify(req.system)).toContain("20.5 °C");
    expect(JSON.stringify(req.messages)).toContain("Wed 12:00");
  });

  it("lets the model call a tool first (LangChain runs the loop)", async () => {
    const calls: string[] = [];
    const fake = fakeAnthropic([
      message(
        [
          {
            type: "tool_use",
            id: "toolu_1",
            name: "get_weather_forecast",
            input: { latitude: 45.52, longitude: -122.68, hours: 6 },
          },
        ],
        "tool_use",
      ),
      message([{ type: "text", text: JSON.stringify(answer) }], "end_turn"),
    ]);
    const usage: Usage[] = [];
    const decide = claudeDecider(config, fakeTools(calls), {
      createClient: fake.createClient,
      onUsage: (u) => usage.push(u),
    });
    expect(await decide(situation)).toEqual(answer);
    expect(calls).toEqual(["forecast:6"]);
    expect(fake.requests).toHaveLength(2);
    // Both API calls count, and the input includes the cached tokens.
    expect(usage).toEqual([
      { calls: 2, inputTokens: 90, cacheReadTokens: 60, cacheWriteTokens: 10, outputTokens: 20 },
    ]);
    expect(JSON.stringify(fake.requests[1]!.messages)).toContain("tool_result");
  });

  it("puts the measured heating response into the prompt's sentence, not the message", async () => {
    const fake = fakeAnthropic([
      message([{ type: "text", text: JSON.stringify(answer) }], "end_turn"),
      message([{ type: "text", text: JSON.stringify(answer) }], "end_turn"),
    ]);
    const decide = claudeDecider(config, fakeTools([]), { createClient: fake.createClient });
    await decide(situation);
    await decide({
      ...situation,
      heatingResponse: { afterLongOff: { hoursPerDegree: 3.3, runs: 2, lastRun: "2026-12-23" } },
    });
    const [plain, measured] = fake.requests.map((r) => JSON.stringify(r.system));
    expect(plain).toContain(
      "about 2 to 3 hours to raise the room by 1 °C, and about 1 hour once the house is warm",
    );
    // Rounded to the half hour; the group without runs keeps its estimate.
    expect(measured).toContain(
      "about 3.5 hours to raise the room by 1 °C, and about 1 hour once the house is warm",
    );
    expect(JSON.stringify(fake.requests[1]!.messages)).not.toContain("heatingResponse");
  });

  it("asks for the reasoning in °F for a thermostat in °F, and leaves the prompt alone otherwise", async () => {
    const fake = fakeAnthropic([
      message([{ type: "text", text: JSON.stringify(answer) }], "end_turn"),
    ]);
    await claudeDecider(config, fakeTools([]), { createClient: fake.createClient })({
      ...situation,
      temperatureUnit: "FAHRENHEIT",
    });
    expect(JSON.stringify(fake.requests[0]!.system)).toContain("in °F only");
    expect(JSON.stringify(fake.requests[0]!.messages)).not.toContain("temperatureUnit");
    expect(systemPrompt(config)).not.toContain("°F");
  });

  it("names the kind of heating when the config does", () => {
    expect(systemPrompt(config)).toContain(
      "The heating: after a cold night it takes about 2 to 3 hours",
    );
    expect(systemPrompt({ ...config, heatingSystem: "a gas furnace with forced air" })).toContain(
      "The heating is a gas furnace with forced air: after a cold night it takes about 2 to 3 hours",
    );
  });

  it("doesn't send the fallback beta for models without server-side fallbacks", async () => {
    const fake = fakeAnthropic([
      message([{ type: "text", text: JSON.stringify(answer) }], "end_turn"),
    ]);
    await claudeDecider({ ...config, model: "claude-haiku-5-5" }, fakeTools([]), {
      createClient: fake.createClient,
    })(situation);
    expect(fake.requests[0]!.betas ?? []).not.toContain("server-side-fallback-2026-07-01");
    expect(fake.requests[0]).not.toHaveProperty("fallbacks");
  });
});
