export const BENCHMARK_MODELS = [
  { id: "openai/gpt-6-luna", name: "GPT-6 Luna", lab: "OpenAI" },
  { id: "openai/gpt-6.2-astra", name: "GPT-6.2 Astra", lab: "OpenAI" },
  { id: "anthropic/claude-opus-5.5", name: "Claude Opus 5.5", lab: "Anthropic" },
  { id: "google/gemini-4-carbon", name: "Gemini 4 Carbon", lab: "Google" },
] as const;

export const EXPANDED_BENCHMARK_MODELS = [
  ...BENCHMARK_MODELS,
  { id: "anthropic/claude-fable-5.2", name: "Claude Fable 5.2", lab: "Anthropic" },
  { id: "openai/gpt-6.2-sol", name: "GPT-6.2 Sol", lab: "OpenAI" },
] as const;
export const BENCHMARK_VERSION = "tractor-model-quick-v1";
export const EXPANDED_BENCHMARK_VERSION = "tractor-model-quick-v2";
export const VARIANT_BENCHMARK_VERSION = "tractor-model-quick-v3";
export const BENCHMARK_REASONING_EFFORT = "low";
type ReasoningEffort = "low" | "high";
type BenchmarkModel = { id: string; name: string; lab: string; gatewayId?: string; effort?: ReasoningEffort };

export const VARIANT_BENCHMARK_MODELS: readonly BenchmarkModel[] = [
  ...EXPANDED_BENCHMARK_MODELS,
  { id: "openai/gpt-6-luna@high", name: "GPT-6 Luna", lab: "OpenAI", gatewayId: "openai/gpt-6-luna", effort: "high" },
  { id: "google/gemini-4-neon", name: "Gemini 4 Neon", lab: "Google" },
  { id: "google/gemini-4-hydrogen", name: "Gemini 4 Hydrogen", lab: "Google" },
];

export function benchmarkModels(protocol: string): readonly BenchmarkModel[] {
  if (protocol === VARIANT_BENCHMARK_VERSION) return VARIANT_BENCHMARK_MODELS;
  if (protocol === EXPANDED_BENCHMARK_VERSION) return EXPANDED_BENCHMARK_MODELS;
  return BENCHMARK_MODELS;
}

export const BENCHMARK_RULES = `Play a four-player Tractor (Sheng Ji) round. Seats play clockwise; opposite seats are partners. The dealer and their partner defend. The dealer buries eight cards and leads first.
Two decks are used. The jokers, all cards of the current level, and the named trump suit are trumps. From high to low: high joker (HJ), low joker (LJ), the level in the trump suit, the other level cards (equal), then the other cards of the trump suit. Normal ranks run from 2 to ace, skipping the level within each suit.
A lead is one suit: a single, a pair of identical cards, or a tractor of consecutive pairs. Follow with the same number of cards. Use as much of the led suit as you hold and match tractors and pairs as closely as possible. A higher matching pattern in the led suit, or a matching pattern played entirely in trump, wins. The winner leads next.
Fives are worth 5; tens and kings are worth 10. The attackers collect points in tricks they win. An attacking win on the final trick adds the buried points multiplied by the winning pattern (2 for a single, 4 for a pair, 6 for two pairs in a tractor). Attackers win the round at 80 or more points; otherwise defenders win.
Card faces use C, D, H, S for clubs, diamonds, hearts, and spades. Seat numbers and option indexes start at zero. Return the index of one listed option.`;

export async function gatewayChoice(
  model: string, key: string, rules: string, position: { options: unknown[] }, signal: AbortSignal,
  effort: ReasoningEffort = BENCHMARK_REASONING_EFFORT,
): Promise<{ index: number; cost: number; metered: boolean; finish: string; outputTokens: number }> {
  const response = await fetch("https://ai-gateway.vercel.sh/v1/chat/completions", {
    method: "POST", redirect: "error", signal,
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "system", content: rules }, { role: "user", content: JSON.stringify(position) }],
      reasoning_effort: effort, max_completion_tokens: 2_048,
      response_format: { type: "json_schema", json_schema: { name: "tractor_action", strict: true,
        schema: { type: "object", properties: { option: { type: "integer", minimum: 0, maximum: position.options.length - 1 } },
          required: ["option"], additionalProperties: false } } },
    }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Gateway HTTP " + response.status);
  }
  const result = await response.json() as { model?: string; usage?: { cost?: number; completion_tokens?: number };
    choices?: { message?: { content?: string }; finish_reason?: string }[] };
  const choice = result.choices?.[0];
  if (result.model !== model) throw new Error("Gateway reported a different model.");
  const measuredCost = result.usage?.cost;
  const cost = typeof measuredCost === "number" && Number.isFinite(measuredCost) && measuredCost >= 0 ? measuredCost : null;
  let index = -1;
  if (choice?.finish_reason === "stop" && choice.message?.content) {
    try {
      const option: unknown = JSON.parse(choice.message.content)?.option;
      if (typeof option === "number" && Number.isSafeInteger(option) && option >= 0) index = option;
    } catch {
      // Record billed malformed completions as invalid choices.
    }
  }
  return { index, cost: cost ?? 0, metered: cost !== null, finish: choice?.finish_reason ?? "missing", outputTokens: result.usage?.completion_tokens ?? 0 };
}
