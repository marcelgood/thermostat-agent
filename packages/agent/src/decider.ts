import { ChatAnthropic } from "@langchain/anthropic";

type ChatAnthropicFields = NonNullable<ConstructorParameters<typeof ChatAnthropic>[0]>;
import { createAgent, providerStrategy } from "langchain";
import { z } from "zod";
import type { Config } from "./config.js";
import { systemPrompt } from "./prompt.js";
import type { ToolPort } from "./tools.js";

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
}

export type Decider = (situation: Situation) => Promise<Decision>;

/**
 * A LangChain agent (createAgent: the model/tool loop is LangChain's) with Claude and the
 * read-only MCP tools. The structured answer uses Claude's native structured outputs
 * (providerStrategy): the default tool strategy forces tool_choice, which Claude Opus 5.5 rejects.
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
    outputConfig: { effort: cfg.effort },
    // On a safety refusal, the API retries on a fallback model it picks by refusal category.
    ...(/^claude-(opus-5|sonnet-5-5|fable-5)/.test(cfg.model)
      ? { betas: ["server-side-fallback-2026-07-01"], invocationKwargs: { fallbacks: "default" } }
      : {}),
  });
  const agent = createAgent({
    model,
    tools: tools.readTools(),
    systemPrompt: systemPrompt(cfg),
    responseFormat: providerStrategy(DecisionSchema),
  });
  return async (situation) => {
    const result = await agent.invoke({
      messages: [
        {
          role: "user",
          content:
            "Decide the setpoint offset for now. Current data:\n\n```json\n" +
            JSON.stringify(situation, null, 2) +
            "\n```",
        },
      ],
    });
    return DecisionSchema.parse(result.structuredResponse);
  };
}
