/**
 * The AI part: asks Claude how far to move the setpoint from the baseline, given the current
 * readings. Claude only proposes an offset; guard() in policy.ts decides what is actually set.
 *
 * The graph calls a Decider (a plain async function), so tests can use a fake one
 * (graph.test.ts) and check the real one's requests without calling the API (decider.test.ts).
 */
import { ChatAnthropic } from "@langchain/anthropic";
import { createAgent, providerStrategy } from "langchain";
import { z } from "zod";
import type { Config } from "./config.js";
import type { HeatingResponse } from "./heating.js";
import { systemPrompt } from "./prompt.js";
import type { ToolPort } from "./tools.js";
import type { TemperatureUnit } from "./units.js";

type ChatAnthropicFields = NonNullable<ConstructorParameters<typeof ChatAnthropic>[0]>;

/**
 * The shape of Claude's answer. It is sent to the API as a JSON schema, so Claude's reply is
 * guaranteed to match; the descriptions tell it what each field means.
 */
export const DecisionSchema = z.object({
  offsetCelsius: z.number().describe("Offset from the baseline setpoint in °C, a multiple of 0.5"),
  reasoning: z.string().describe("One or two sentences explaining the decision"),
  factors: z
    .array(
      z.object({
        factor: z.enum(["wind", "rain", "overcast", "sun", "outdoor_temperature", "indoor", "forecast", "night"]),
        effectCelsius: z.number().describe("This factor's share of the offset in °C"),
      }),
    )
    .describe("The conditions that mattered, with their effect"),
});
export type Decision = z.infer<typeof DecisionSchema>;

/** Everything the model needs for one decision, gathered by the graph beforehand. */
export interface Situation {
  localTime: string;
  location: string;
  latitude: number;
  longitude: number;
  thermostat: unknown;
  currentWeather: unknown;
  forecast: unknown;
  /**
   * How fast the heating has recently warmed the house (heating.ts); absent until it has been
   * measured. The decider puts it into the system prompt, not the message.
   */
  heatingResponse?: HeatingResponse;
  /** The household's unit, for the reasoning; absent for °C. It goes into the system prompt too. */
  temperatureUnit?: TemperatureUnit;
  /**
   * The model's last answer, if it is recent, with the readings it was made for. With it, the
   * model keeps its offset when the readings have barely changed, instead of deciding a
   * borderline case afresh (and differently) each time.
   */
  previousDecision?: {
    minutesAgo: number;
    offsetCelsius: number;
    reasoning: string;
    basedOn: unknown;
  };
}

/** Returns the model's decision for a situation. */
export type Decider = (situation: Situation) => Promise<Decision>;

/**
 * A LangChain agent (createAgent: the model/tool loop is LangChain's) with Claude and the
 * read-only MCP tools. The structured answer uses Claude's native structured outputs
 * (providerStrategy): the default tool strategy forces tool_choice, which Claude Opus 5.5 rejects.
 *
 * @param opts.createClient replaces the Anthropic API client; tests use it to capture requests.
 */
export function claudeDecider(
  cfg: Config,
  tools: ToolPort,
  opts: { createClient?: ChatAnthropicFields["createClient"] } = {},
): Decider {
  const model = new ChatAnthropic({
    model: cfg.model,
    ...(opts.createClient ? { createClient: opts.createClient } : {}),
    maxTokens: 16000,
    // Effort sets how much the model thinks (adaptive thinking is on by default on these models).
    // No temperature: the current models reject sampling parameters.
    outputConfig: { effort: cfg.effort },
    // On a safety refusal, the API retries on a fallback model it picks by refusal category.
    // Only these model families support it; others would reject the parameter.
    ...(/^claude-(opus-5|sonnet-5-5|fable-5)/.test(cfg.model)
      ? { betas: ["server-side-fallback-2026-07-01"], invocationKwargs: { fallbacks: "default" } }
      : {}),
  });
  // One agent per system prompt, reused for every tick with that prompt; each invoke() is an
  // independent conversation. The prompt only changes when the measured heating response does.
  const agents = new Map<string, ReturnType<typeof createAgent>>();
  const agentFor = (prompt: string) => {
    let agent = agents.get(prompt);
    if (!agent) {
      agent = createAgent({ model, tools: tools.readTools(), systemPrompt: prompt, responseFormat: providerStrategy(DecisionSchema) });
      agents.set(prompt, agent);
    }
    return agent;
  };
  return async ({ heatingResponse, temperatureUnit, ...data }) => {
    // How fast the heating warms the house goes into the prompt's own sentence about it, not the
    // message: given to the model as data, the numbers shifted borderline answers in the eval.
    const result = await agentFor(systemPrompt(cfg, heatingResponse, temperatureUnit)).invoke({
      messages: [
        {
          role: "user",
          content:
            "Decide the setpoint offset for now. Current data:\n\n```json\n" +
            JSON.stringify(data, null, 2) +
            "\n```",
        },
      ],
    });
    // Parse again rather than trust the type: a malformed answer fails the tick loudly,
    // and the setpoint stays as it is.
    return DecisionSchema.parse(result.structuredResponse);
  };
}
