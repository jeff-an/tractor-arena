import { createHash } from "node:crypto";
import type { DrawDecision } from "./draw.js";
import { appendModelTurn, CONVERSATION_GUIDE } from "./model-conversation.js";
import type { AssistantMessage, ConversationTurn, ModelConversation } from "./model-conversation.js";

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
export const GATEWAY_COMPLETION_LIMIT = 2_048;
export const TIMED_INFERENCE = "timed-v1";
export const COMPACT_TIMED_INFERENCE = "timed-v2";
type TimedInference = typeof TIMED_INFERENCE | typeof COMPACT_TIMED_INFERENCE;
type ReasoningEffort = "none" | "minimal" | "low" | "high";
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
Card faces use C, D, H, S for clubs, diamonds, hearts, and spades. Seat numbers and option indexes start at zero. Return the index of one listed option.
Arena facts. During play the position includes "tricks" (every completed trick of this deal, in order) and "facts", which the arena computes exactly from your hand and public play: your role, partner and opponent seats, the score and how many points the attack still needs, points won by each seat and points still unseen, your hand grouped by effective suit, unseen cards per suit (held by other players or buried) with their point cards and the pairs that could still be out, confirmed voids by seat, seats shown to have no pairs left in a suit, the kitty (its cards if you buried it, otherwise the most and the expected points it holds), your sure winners (no higher card or pair is unseen), and the current trick's winner and points. Play options carry notes: points in the play, trumps used, pairs broken, winsTrickNow, certainToWin (no later opponent can beat it), noHigherUnseen for a lead, and ruffRiskSeats (opponents known to be void in that suit who may still hold trumps). Trust the facts instead of recounting.
Strategy. Points decide the round, so every trick is about who collects the fives, tens and kings.
- Following: if your partner is winning and certain or likely to stay ahead, add points. If an opponent is winning and you cannot win, play your lowest non-point cards. Win a trick when it holds points or when you have a good lead to make next.
- Leading early: cash aces and other sure winners in side suits before opponents become void and can trump them. Lead pairs and tractors early so other leads do not break them up.
- Do not lead a side suit where an opponent is void and still has trumps. Lead a suit where your partner is void so they can trump or shed low cards.
- To pass the lead to your partner, lead a low card in a suit they are strong in, or a low trump when they hold high trumps.
- Defenders usually draw trumps once they control them, to protect point cards; attackers keep trumps to ruff point tricks.
- Throw (lead several components) only when every component is a sure winner; a failed throw costs a penalty.
- Keep strong trumps, especially trump pairs and tractors, for the final tricks: winning the last trick multiplies the kitty's points.
- When discarding, shed low cards first and avoid breaking pairs; keep point cards out of tricks the opponents will win.
- Burying (dealer): void one or two short side suits so you can trump them. Bury point cards only if your trumps are strong enough to win the last trick.
- Declaring: declare a suit where you already hold many cards and pairs; long trumps win rounds.
- Finding Friends: as dealer, call a high side card you do not hold (often an ace) so a strong hand joins you. Until the friend is revealed, watch who plays the called card; as the friend, help the dealer.`;

export const FRIENDS_BENCHMARK_RULES = BENCHMARK_RULES.replace(/^.*\n/,
  "Play five-player Tractor (Sheng Ji), Finding Friends. Seats play clockwise. " +
  "The dealer buries eight cards, calls the first or second played copy of a non-trump card, and leads first. " +
  "Whoever plays the called copy joins the dealer after that trick. Their earlier points stop counting for the attack. " +
  "The dealer defends alone if the call finds nobody or finds the dealer.\n");

const TURN_GUIDE = `Read the current position as the arena's authoritative account. The listed options are the only actions you may submit. The JSON reply should contain a single integer named option. The integer is the zero-based position in the current options array. The list is regenerated at each turn, so an option number from a previous turn has no meaning. Seats and option indexes are separate. Card faces in a hand can occur twice because the arena uses two decks. A card face such as 10H means ten of hearts, JS is jack of spades, and AD is ace of diamonds.

The hand is private to the seat acting. Public position fields can include the level, dealer, trump suit, current trick, recent completed tricks, points, and the defender roster. An absent field is not an extra action or permission. Do not attempt to act for another seat. Scores and levels shown in the current position take precedence over examples. Empty current trick means a lead is due unless the position has a pending ruling. Otherwise the opening play determines how many cards to follow with and which effective suit and pattern to match.

Declaration and burying. In a progressive draw, the hand contains the cards already drawn. The public drawHistory gives completed declarations and passes and how long each took. Pass if you do not want to declare now. A single current-level card can open a bid. A pair of identical level cards can overcall another seat's single, or the original bidder may reinforce it with a matching card drawn later. A closing draw window leaves the hand unchanged. Joker-level rounds have no suit declaration and only the jokers are trump. In a legacy post-deal declaration, trust the current list of legal declarations. The dealer exchanges exactly eight cards with the kitty before play. A bury option lists the cards to set aside, while a play option lists the cards to put into a trick. Buried cards do not appear in subsequent hands.

Effective suits. A card of the current level counts as trump even if its printed suit differs from the trump suit. For example, at level 6 with hearts as trump, 6S, 6H, and AH are all trumps. A player with 6S and 7S must follow a spade lead with 7S because 6S is a trump. The same player can follow a trump lead with 6S. Identical copies make a pair, but two level cards of different printed suits do not, even when they have equal strength. Two consecutive pairs in the same effective suit make a tractor. Removing the current level from a side suit makes the ranks on either side adjacent. At level 6, two 5S and two 7S make a spade tractor.

Trick examples. When a pair leads, a player who can match the suit and pair must do so. Two different cards in the led suit are not a pair. When the lead is a tractor, follow the led suit and match its pairs and runs as the legal options allow. A shortage does not permit holding back cards of the required suit. If three cards of the led suit remain and four are required, all three must be used with one card from another suit. A mixed play of trumps and side-suit cards does not trump a matching pattern. Equal-strength plays leave the earlier qualifying play in front. The seat shown as the winner of a completed trick leads the next trick, subject to any pending ruling.

Scoring examples. A trick with a five, a ten and a king contains 25 points. If the attackers currently have 70 points and capture a trick worth 10, they reach the 80-point target. If an attacking player captures the last trick with a pair and the buried cards contain 10 points, the kitty contributes 40 points. If a defending player takes that final trick, the kitty contributes no attacking points. The arena applies level progression and any Jack reset after scoring. A full match continues until it ends under the current ruleset.

Finding Friends. The dealer names a non-trump face and the first or second occurrence of that face before the first lead. The called copies count in order as they are played, and the matching player becomes the dealer's partner after that trick. When somebody joins the defense, points they captured earlier stop counting toward the attack. The actor, dealer, and friend can all be different seats. The visible friend field identifies the called face and the occurrence and, once resolved, the partner seat. In four-player play the seat across from the dealer is always their partner.

Competition rulings. If the position contains a pending ruling, the listed actions select the referee options by index. A throw ruling selects which component the original leader puts into the trick. A lead ruling chooses whether to require or prohibit the ruling's effective suit, or allows the leader to choose freely. Unplayed cards from a failed throw can remain visible in the competition state. The arena requires exposed cards on the first legal follow and applies penalty points to the round. When looking at points or the current actor, use the current public fields, since a penalty or a ruling can change them before the next trick.

A compound lead can contain several singles, pairs, or tractors of one effective suit. The components are submitted together as one throw. If a component is beatable, the arena cancels the compound lead, records the penalty, and forces one component. Until that choice is resolved, the attempted cards are public but the failed throw does not enter the trick. A forced component is played by the original leader even when the next seat selected it. To distinguish selecting a component from playing it as that seat, inspect the current actor, the ruling leader, and the action type. The index inside a rule action refers to the ruling list. Your answer still selects one entry in the outer options array, which may be in a different order. A lead ruling can change the suit of the upcoming lead without putting any cards into the trick.

The public exposed lists are per seat. An exposed card still belongs to that player's hand until it is played, so exposure does not change the number of cards owed on later tricks. The normal obligation to follow suit and match the lead pattern still applies. For example, a player following two hearts cannot substitute an exposed club for either heart when they hold two hearts. If an exposed card can be used within a legal follow, the arena may require it. The public penalty totals are separate from trick points. A defending seat's penalty helps the attack, and an attacking seat's penalty reduces the attack's score. A five-player friend call can change which side owns both the player's trick points and their assessed penalties.

When deadlines are provided, use the current one. A new draw decision has 15 seconds. In competition play a lead has 20 seconds and a follow or ruling has 10 seconds. A missing ruling response selects the server default. The public drawHistory lists completed choices in order. Read each row using its column names. Elapsed time is measured in milliseconds. These entries do not reveal the identities of cards drawn by other seats unless those cards were declared.`;

export const cachedRules = (rules: string) => rules + "\n\n" + TURN_GUIDE;

const fastModels = new Map([
  ["anthropic/claude-fable-5.2-fast", "anthropic/claude-fable-5.2"],
  ["openai/gpt-6-luna-fast", "openai/gpt-6-luna"],
]);

export function timedGatewayModel(model: string, effort: ReasoningEffort = BENCHMARK_REASONING_EFFORT) {
  if (model === "anthropic/claude-fable-5.2" || (model === "openai/gpt-6-luna" && effort === "high")) {
    return model + "-fast";
  }
  return model;
}

export function gatewayCompletionLimit(model: string, timed: boolean) {
  if (!timed || model === "openai/gpt-6-luna-fast") return GATEWAY_COMPLETION_LIMIT;
  return model === "anthropic/claude-fable-5.2-fast" ? 1_024 : 1_536;
}

function gatewaySystemPrompt(rules: string, timed: boolean, compactDraw: boolean) {
  const drawGuide = compactDraw
    ? "Each draw row starts with seat, total cards drawn, and elapsed milliseconds. Three fields means pass. " +
      "A fourth field of card IDs means declare. A fourth field of \"timeout\" means the clock expired. "
    : "Public draw rows list seat, number of drawn cards, elapsed milliseconds, action, shown cards, and timeout. ";
  return timed ? rules + "\nEach option is legal. On a live turn, choose immediately from the provided options. " +
    "Return only a JSON object with the zero-based option index. No explanation. " +
    "During the draw, pass or declare a single level card. A matching pair can overcall a single or reinforce it. " +
    drawGuide +
    "A lead may throw multiple components of one effective suit. A failed throw exposes returned cards, incurs a penalty, " +
    "and can require a referee choice. A rule option selects that choice. Follow with exposed cards when required. " +
    "At Jack, an attacking win with a qualifying trump-suit Jack on the final trick resets the defense to Two."
    : cachedRules(rules);
}

type Position = { [field: string]: unknown;
  drawDecisions?: DrawDecision[]; draw?: { [field: string]: unknown; decisions?: DrawDecision[] } };
type Observation = Position & { options: unknown[]; position?: Position };

export function serializeObservation(input: Observation, compactDraw = false): string {
  const { position, ...rest } = input;
  const { drawDecisions, draw, ...current } = position ?? rest;
  const { decisions, ...progress } = draw ?? {};
  const history = decisions ?? drawDecisions;
  if (!history) return JSON.stringify(input);
  // Keep the append-only public history ahead of the changing position and private hand.
  const drawHistory = compactDraw ? history.map(({ seat, drawn, elapsedMs, action, cards, timedOut }) => {
    if (action === "declare") return [seat, drawn, elapsedMs, cards ?? []];
    if (timedOut) return [seat, drawn, elapsedMs, "timeout"];
    return [seat, drawn, elapsedMs];
  }) : { columns: ["seat", "drawn", "elapsedMs", "action", "cards", "timedOut"],
    rows: history.map(({ seat, drawn, elapsedMs, action, cards, timedOut }) => [seat, drawn, elapsedMs, action, cards ?? [], Boolean(timedOut)]) };
  const compact = { ...current, ...(draw ? { draw: progress } : {}) };
  return JSON.stringify({ drawHistory, ...(position ? { position: compact, ...rest } : compact) });
}

export function gatewayPrompt(model: string, rules: string, observation: Observation, inference?: TimedInference) {
  const compactDraw = inference === COMPACT_TIMED_INFERENCE && model.startsWith("google/gemini-4-");
  return { system: gatewaySystemPrompt(rules, Boolean(inference), compactDraw),
    content: serializeObservation(observation, compactDraw) };
}

export function gatewayMessages(model: string, rules: string, observation: Observation, inference?: TimedInference,
  turn?: ConversationTurn) {
  const { system, content } = gatewayPrompt(model, rules, observation, inference);
  const conversation = turn ? appendModelTurn(content, turn) : undefined;
  return {
    messages: [
      { role: "system", content: conversation ? system + "\n\n" + CONVERSATION_GUIDE : system },
      ...(conversation?.messages ?? [{ role: "user", content }]),
    ],
    conversation,
  };
}

export async function gatewayChoice(
  model: string, key: string, rules: string, position: Observation, signal: AbortSignal,
  effort: ReasoningEffort = BENCHMARK_REASONING_EFFORT, session?: string, inference?: TimedInference, turn?: ConversationTurn,
): Promise<{ index: number; cost: number; metered: boolean; finish: string; outputTokens: number;
  inputTokens?: number; cachedInputTokens?: number; conversation?: ModelConversation }> {
  const { messages, conversation } = gatewayMessages(model, rules, position, inference, turn);
  const timed = Boolean(inference);
  const gemini = model.startsWith("google/gemini-4-");
  const requestedEffort = timed && model === "google/gemini-4-carbon" && effort === "low" ? "minimal" : effort;
  const affinity = createHash("sha256")
    .update(model + "\0" + messages[0].content + ((gemini || turn) && session ? "\0" + session : "")).digest("hex").slice(0, 32);
  const response = await fetch("https://ai-gateway.vercel.sh/v1/chat/completions", {
    method: "POST", redirect: "error", signal,
    headers: { authorization: "Bearer " + key, "content-type": "application/json", "x-session-affinity": "tractor-" + affinity },
    body: JSON.stringify({
      model,
      messages,
      providerOptions: { gateway: { caching: "auto", ...(gemini ? { order: ["vertex", "google"] } : {}) } },
      // Gemini only acts on the final JSON, so skip returning its thinking text on the clock.
      ...(timed ? { reasoning: { effort: requestedEffort, ...(gemini ? { exclude: true } : {}) } } : { reasoning_effort: effort }),
      max_completion_tokens: gatewayCompletionLimit(model, timed),
      response_format: { type: "json_schema", json_schema: { name: "tractor_action", strict: true,
        schema: { type: "object", properties: { option: { type: "integer" } },
          required: ["option"], additionalProperties: false } } },
    }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Gateway HTTP " + response.status);
  }
  const result = await response.json() as { model?: string; usage?: { cost?: number; completion_tokens?: number;
    prompt_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
    choices?: { message?: { content?: string; reasoning_details?: unknown[] }; finish_reason?: string }[] };
  const choice = result.choices?.[0];
  if (!result.model || (result.model !== model && result.model !== fastModels.get(model))) {
    throw new Error("Gateway reported a different model.");
  }
  const measuredCost = result.usage?.cost;
  const cost = typeof measuredCost === "number" && Number.isFinite(measuredCost) && measuredCost >= 0 ? measuredCost : null;
  let index = -1;
  if (choice?.finish_reason === "stop" && choice.message?.content) {
    try {
      const option: unknown = JSON.parse(choice.message.content)?.option;
      if (typeof option === "number" && Number.isSafeInteger(option) && option >= 0 && option < position.options.length) index = option;
    } catch {
      // Record billed malformed completions as invalid choices.
    }
  }
  if (conversation && index !== -1) {
    const message: AssistantMessage = { role: "assistant", content: choice!.message!.content! };
    if (Array.isArray(choice?.message?.reasoning_details)) message.reasoning_details = choice.message.reasoning_details;
    conversation.messages.push(message);
  }
  return { index, cost: cost ?? 0, metered: cost !== null, finish: choice?.finish_reason ?? "missing",
    outputTokens: result.usage?.completion_tokens ?? 0, inputTokens: result.usage?.prompt_tokens,
    cachedInputTokens: result.usage?.prompt_tokens_details?.cached_tokens,
    ...(conversation && index !== -1 ? { conversation } : {}) };
}
