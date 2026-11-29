import { readFileSync } from "node:fs";
import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import type { ConverseCommandOutput, Message } from "@aws-sdk/client-bedrock-runtime";
import { BENCHMARK_RULES, COMPACT_TIMED_INFERENCE, FRIENDS_BENCHMARK_RULES, gatewayMessages } from "./gateway-model.js";
import { friendsRuleset } from "./finding-friends.js";
import type { ConversationTurn, ModelConversation } from "./model-conversation.js";

type Rates = { input: number; output: number; read: number; write: number };

// USD per million tokens, Standard tier, US geographic cross-Region inference.
const catalog = [
  { id: "openai/gpt-6-luna", name: "GPT-6 Luna", lab: "OpenAI", profile: "us.openai.gpt-6-luna",
    rates: { input: 0.11, output: 0.55, read: 0.011, write: 0.1375 } },
  { id: "openai/gpt-6.2-sol", name: "GPT-6.2 Sol", lab: "OpenAI", profile: "us.openai.gpt-6.2-sol",
    rates: { input: 2.2, output: 11, read: 0.11, write: 2.75 } },
  { id: "anthropic/claude-sonnet-5.5", name: "Claude Sonnet 5.5", lab: "Anthropic", profile: "us.anthropic.claude-sonnet-5-5",
    rates: { input: 2.2, output: 11, read: 0.11, write: 2.75 } },
  { id: "anthropic/claude-opus-5.5", name: "Claude Opus 5.5", lab: "Anthropic", profile: "us.anthropic.claude-opus-5-5",
    rates: { input: 4.4, output: 22, read: 0.22, write: 5.5 } },
] satisfies { id: string; name: string; lab: string; profile: string; rates: Rates }[];

export const BEDROCK_MODELS = catalog.map(({ id, name, lab }) => ({ id, name, lab }));

type Observation = Parameters<typeof gatewayMessages>[2];
type Invocation = Pick<ConverseCommandOutput, "output" | "stopReason"> & { usage?: ConverseCommandOutput["usage"] };
type Invoke = (command: ConverseCommand, signal: AbortSignal) => Promise<Invocation>;
export type BedrockChoice = (id: string, observation: Observation, signal: AbortSignal, turn: ConversationTurn) =>
  Promise<{ index: number; cost: number; metered: boolean; conversation?: ModelConversation }>;

function usageCost(usage: ConverseCommandOutput["usage"], rates: Rates): number | null {
  if (!usage) return null;
  // Converse reports the ordinary input and each cache bucket separately.
  const { inputTokens, outputTokens, cacheReadInputTokens = 0, cacheWriteInputTokens = 0 } = usage;
  if (inputTokens === undefined || outputTokens === undefined ||
      ![inputTokens, outputTokens, cacheReadInputTokens, cacheWriteInputTokens].every(v => Number.isSafeInteger(v) && v >= 0)) {
    return null;
  }
  return (inputTokens * rates.input + outputTokens * rates.output +
    cacheReadInputTokens * rates.read + cacheWriteInputTokens * rates.write) / 1_000_000;
}

const choiceSchema = JSON.stringify({
  type: "object", properties: { option: { type: "integer" } }, required: ["option"], additionalProperties: false,
});

export function bedrockChoice(invoke: Invoke): BedrockChoice {
  return async (id, observation, signal, turn) => {
    const model = catalog.find(entry => entry.id === id);
    if (!model) throw new Error("Unsupported hosted model.");
    const format = observation.position?.ruleset;
    const rules = typeof format === "string" && friendsRuleset(format) ? FRIENDS_BENCHMARK_RULES : BENCHMARK_RULES;
    const { messages: [system, ...history], conversation } =
      gatewayMessages(id, rules, observation, COMPACT_TIMED_INFERENCE, turn);
    const claude = model.lab === "Anthropic";
    const messages: Message[] = history.map(message => ({
      role: message.role === "assistant" ? "assistant" : "user",
      content: [{ text: message.content }],
    }));
    if (claude) messages.at(-1)!.content!.push({ cachePoint: { type: "default" } });
    const response = await invoke(new ConverseCommand({
      modelId: model.profile, system: [{ text: system.content }], messages,
      inferenceConfig: { maxTokens: 1024 },
      additionalModelRequestFields: claude
        ? { thinking: { type: "adaptive", display: "omitted" }, output_config: { effort: "low" } }
        : { reasoning: { effort: "low" }, text: { format: { strict: true } } },
      outputConfig: { textFormat: { type: "json_schema", structure: {
        jsonSchema: { name: "tractor_turn", schema: choiceSchema },
      } } },
    }), signal);
    const cost = usageCost(response.usage, model.rates);
    const answer = response.output?.message?.content?.flatMap(block => "text" in block && block.text ? [block.text] : []).join("");
    let index = -1;
    if (response.stopReason === "end_turn" && answer) {
      try {
        const option: unknown = JSON.parse(answer)?.option;
        if (typeof option === "number" && Number.isSafeInteger(option) && option >= 0 && option < observation.options.length) {
          index = option;
          conversation?.messages.push({ role: "assistant", content: answer });
        }
      } catch {
        // The caller pauses this table when the model response is invalid.
      }
    }
    return { index, cost: cost ?? 0, metered: cost !== null, ...(index >= 0 ? { conversation } : {}) };
  };
}

export function configuredBedrock(): BedrockChoice | undefined {
  const region = process.env.ARENA_HOSTED_BEDROCK_REGION;
  if (!region) return undefined;
  const file = process.env.ARENA_BEDROCK_CREDENTIALS_FILE;
  const client = new BedrockRuntimeClient({ region, maxAttempts: 1, ...(file ? { credentials: async () => {
    const { AccessKeyId: accessKeyId, SecretAccessKey: secretAccessKey, SessionToken: sessionToken, Expiration } =
      JSON.parse(readFileSync(file, "utf8"));
    const expiration = new Date(Expiration);
    if (!accessKeyId || !secretAccessKey || !sessionToken || !(expiration.getTime() > Date.now())) {
      throw new Error("Bedrock role credentials are unavailable.");
    }
    return { accessKeyId, secretAccessKey, sessionToken, expiration };
  } } : {}) });
  return bedrockChoice((command, abortSignal) => client.send(command, { abortSignal }));
}
