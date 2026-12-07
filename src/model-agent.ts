import { randomUUID } from "node:crypto";
import { cardFace, cardPoints, effectiveSuit, faceRank, InvalidMove, playTrick, SEATS, tractorLeads } from "./game.js";
import { drawBids } from "./draw.js";
import type { Play, TableSeat, Trump } from "./game.js";
import { FRIENDS_SEATS, isFriendsView } from "./finding-friends.js";
import type { FriendsAction } from "./finding-friends.js";
import { BENCHMARK_RULES, cachedRules, COMPACT_TIMED_INFERENCE, FRIENDS_BENCHMARK_RULES, gatewayChoice,
  serializeObservation, timedGatewayModel } from "./gateway-model.js";
import { appendModelTurn, CONVERSATION_GUIDE, usesModelConversation } from "./model-conversation.js";
import type { ConversationTurn, ModelConversation } from "./model-conversation.js";
import type { gameSeatView } from "./room-state.js";
import { modelTableContext } from "./table-facts.js";

type View = ReturnType<typeof gameSeatView>;
type CardGroup = { cards: number[] };
const MAX_OPTIONS = 24;
const MAX_REQUEST_MS = 12_000;

function groups(hand: number[]): CardGroup[] {
  const byFace = new Map<string, CardGroup>();
  for (const card of hand) {
    const face = cardFace(card);
    const group = byFace.get(face) ?? { cards: [] };
    group.cards.push(card);
    byFace.set(face, group);
  }
  return [...byFace.values()];
}

export function modelOptions(view: View, reference: FriendsAction): FriendsAction[] {
  const options = [reference];
  function add(action: FriendsAction) {
    const key = JSON.stringify(describe(action));
    if (options.length < MAX_OPTIONS && !options.some(option => JSON.stringify(describe(option)) === key)) options.push(action);
  }
  const hand = view.hand.map(card => card.id);
  const held = groups(hand);
  if (view.phase === "declare") {
    add({ type: "pass" });
    if (view.draw) {
      for (const cards of drawBids({ ...view, draw: view.draw })) add({ type: "declare", cards });
      return options;
    }
    const min = (view.bid?.cards.length ?? 0) + 1;
    for (const { cards } of held) {
      if (faceRank(cards[0]) !== view.level) continue;
      for (let count = min; count <= cards.length; count++) add({ type: "declare", cards: cards.slice(0, count) });
    }
  } else if (view.phase === "friend") {
    const names = Array.from({ length: 52 }, (_, card) => card)
      .filter(card => effectiveSuit(card, view.trump) !== "trump" && ["A", "K", "Q"].includes(faceRank(card)!))
      .sort((a, b) => Number(hand.some(card => cardFace(card) === cardFace(a))) -
        Number(hand.some(card => cardFace(card) === cardFace(b))));
    for (const card of names) for (const occurrence of [1, 2] as const) add({ type: "call-friend", face: cardFace(card), occurrence });
  } else if (view.phase === "bury" && reference.type === "play") {
    const trump = view.trump;
    const low = [...hand].sort((a, b) => Number(effectiveSuit(a, trump) === "trump") -
      Number(effectiveSuit(b, trump) === "trump") || cardPoints(a) - cardPoints(b) || (a % 13) - (b % 13));
    // Offer a void in each short side suit and both point-preserving and point-burying choices.
    for (const suit of ["C", "D", "H", "S"]) {
      const same = low.filter(card => effectiveSuit(card, trump) === suit);
      if (same.length && same.length <= 8) add({ type: "play", cards: [...same, ...low.filter(card => !same.includes(card))].slice(0, 8) });
    }
    add({ type: "play", cards: low.slice(0, 8) });
    add({ type: "play", cards: [...low].sort((a, b) => cardPoints(b) - cardPoints(a)).slice(0, 8) });
  } else if (view.phase === "play" && reference.type === "play") {
    playOptions(view, hand, held, reference.cards, cards => add({ type: "play", cards }), () => options.length >= MAX_OPTIONS);
    if (view.competition) {
      const seats = view.handSizes.length === 5 ? FRIENDS_SEATS : SEATS;
      return options.filter(option => {
        if (option.type !== "play") return false;
        try {
          playTrick({ actor: view.actor, hands: seats.map(seat => seat === view.actor ? hand : []),
            trump: view.trump, trick: [...view.trick], competition: structuredClone(view.competition) }, seats, option.cards);
          return true;
        } catch (error) {
          if (error instanceof InvalidMove) return false;
          throw error;
        }
      });
    }
  } else if (view.phase === "play" && view.competition?.ruling) {
    for (const option of view.competition.ruling.options.keys()) add({ type: "rule", option });
  }
  return options;
}

function playOptions(
  view: { handSizes: number[]; trump: Trump; trick: Play<TableSeat>[]; actor: TableSeat },
  hand: number[], held: CardGroup[], fallback: number[], add: (cards: number[]) => void, full: () => boolean,
) {
  const tableSeats: readonly TableSeat[] = view.handSizes.length === 5 ? FRIENDS_SEATS : SEATS;
  const { trump, trick, actor } = view;
  const lead = trick[0];
  if (!lead) {
    // A single component leads without relying on unknown opponent hands.
    for (const cards of tractorLeads(hand, trump).slice(0, 4)) add(cards);
    for (const { cards } of held) if (cards.length === 2) add(cards);
    for (const { cards } of orderedGroups(held, trump)) add(cards.slice(0, 1));
    return;
  }
  const legal = (cards: number[]) => {
    try {
      const table = { actor, trump, trick: [...trick], hands: tableSeats.map(seat => seat === actor ? hand : []) };
      playTrick(table, tableSeats, cards);
      add(cards);
    } catch (error) {
      if (!(error instanceof InvalidMove)) throw error;
    }
  };
  const count = lead.cards.length;
  const suit = effectiveSuit(lead.cards[0], trump);
  const sorted = orderedGroups(held, trump).flatMap(group => group.cards);
  const same = sorted.filter(card => effectiveSuit(card, trump) === suit);
  const off = sorted.filter(card => effectiveSuit(card, trump) !== suit);
  if (count === 1) {
    for (const card of same.length ? same : off) add([card]);
    return;
  }
  if (same.length >= count) {
    legal(same.slice(0, count));
    legal(same.slice(-count));
    const pairs = groups(same).filter(group => group.cards.length === 2);
    for (let index = 0; index < pairs.length; index++) {
      const preferred = pairs.slice(index, index + Math.floor(count / 2)).flatMap(group => group.cards);
      legal([...preferred, ...same.filter(card => !preferred.includes(card))].slice(0, count));
    }
  } else {
    legal([...same, ...off.slice(0, count - same.length)]);
    legal([...same, ...off.slice(-(count - same.length))]);
  }
  for (const card of sorted.filter(card => !fallback.includes(card))) {
    for (const [index, previous] of fallback.entries()) {
      if (full()) return;
      if (effectiveSuit(previous, trump) !== effectiveSuit(card, trump) && same.length >= count) continue;
      const selection = [...fallback];
      selection[index] = card;
      legal(selection);
    }
  }
}

function orderedGroups(held: CardGroup[], trump: Trump): CardGroup[] {
  // Alternate between useful high and low cards so a bounded shortlist covers both.
  const sorted = [...held].sort((a, b) => {
    const left = a.cards[0];
    const right = b.cards[0];
    const value = (card: number) => (effectiveSuit(card, trump) === "trump" ? 20 : 0) +
      (faceRank(card) === null ? 14 + card % 54 - 52 : card % 13);
    return value(left) - value(right);
  });
  return Array.from({ length: sorted.length }, (_, index) =>
    sorted[index % 2 === 0 ? index / 2 : sorted.length - 1 - Math.floor(index / 2)]);
}

function describe(action: FriendsAction) {
  return "cards" in action ? { ...action, cards: action.cards.map(cardFace).sort() } : action;
}

export class ModelAgent {
  private readonly session = randomUUID();
  private memory?: { round: string; conversation: ModelConversation };
  private modelMoves = 0;
  private forcedMoves = 0;
  private fallbackMoves = 0;
  private differentMoves = 0;
  private cachedInputTokens = 0;
  private inputTokens = 0;

  constructor(readonly model: string, private readonly key: string) {}

  stats() {
    return { model: this.model, modelMoves: this.modelMoves, forcedMoves: this.forcedMoves,
      fallbackMoves: this.fallbackMoves, differentMoves: this.differentMoves,
      inputTokens: this.inputTokens, cachedInputTokens: this.cachedInputTokens };
  }

  async choose(view: View, reference: FriendsAction, deadline: number, gameNumber = 1): Promise<FriendsAction> {
    const options = modelOptions(view, reference);
    if (options.length === 1) {
      this.forcedMoves++;
      return reference;
    }
    const timeout = Math.min(MAX_REQUEST_MS, deadline - Date.now() - 1000);
    if (timeout > 0) {
      try {
        const { hand, ...visible } = view;
        const { tricks, ...current } = "tricks" in visible ? visible : { ...visible, tricks: [] };
        const { completedDeals: _, ...position } = "completedDeals" in current ? current : { ...current, completedDeals: [] };
        const input = { position, hand: hand.map(card => card.face), ...modelTableContext(view, options, describe) };
        const signal = AbortSignal.timeout(timeout);
        const rules = isFriendsView(view) ? FRIENDS_BENCHMARK_RULES : BENCHMARK_RULES;
        const round = [gameNumber, view.ruleset, "deal" in view ? view.deal : 1, view.seat].join(":");
        const turn = usesModelConversation(this.model) ? {
          previous: this.memory?.round === round ? this.memory.conversation : undefined, tricks,
        } : undefined;
        if (this.model.includes("/")) {
          const { index, cachedInputTokens, inputTokens, conversation } = await gatewayChoice(
            timedGatewayModel(this.model), this.key, rules, input, signal, undefined, this.session, COMPACT_TIMED_INFERENCE, turn);
          this.cachedInputTokens += cachedInputTokens ?? 0;
          this.inputTokens += inputTokens ?? 0;
          if (!signal.aborted && options[index]) {
            if (conversation) this.memory = { round, conversation };
            return this.selected(options, index);
          }
        } else {
          const { index, conversation } = await this.openAIChoice(rules, input, signal, turn);
          if (!signal.aborted && options[index]) {
            if (conversation) this.memory = { round, conversation };
            return this.selected(options, index);
          }
        }
      } catch {
        // The reference action is available for timeout, provider failure, and invalid output.
      }
    }
    this.fallbackMoves++;
    return reference;
  }

  private selected(options: FriendsAction[], index: number): FriendsAction {
    this.modelMoves++;
    if (index !== 0) this.differentMoves++;
    return options[index];
  }

  private async openAIChoice(rules: string, input: Parameters<typeof serializeObservation>[0], signal: AbortSignal,
    turn?: ConversationTurn): Promise<{ index: number; conversation?: ModelConversation }> {
    const reasoning = this.model.startsWith("gpt-6") ? { effort: "low" }
      : /^gpt-5-(mini|nano)(-|$)/.test(this.model) ? { effort: "minimal" } : undefined;
    const content = serializeObservation(input);
    const conversation = turn && appendModelTurn(content, turn);
    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST", redirect: "error", signal,
      headers: { authorization: "Bearer " + this.key, "content-type": "application/json" },
      body: JSON.stringify({
        model: this.model, store: false, max_output_tokens: this.model.startsWith("gpt-6") ? 2_048 : 256,
        ...(reasoning ? { reasoning } : {}), instructions: cachedRules(rules) + (conversation ? "\n\n" + CONVERSATION_GUIDE : ""),
        input: conversation?.messages ?? content,
        text: { format: { type: "json_schema", name: "tractor_action", strict: true,
          schema: { type: "object", properties: { option: { type: "integer" } },
            required: ["option"], additionalProperties: false } } },
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { index: -1 };
    }
    const payload = await response.json() as { status?: string; output?: { content?: { type: string; text?: string }[] }[];
      usage?: { input_tokens?: number; input_tokens_details?: { cached_tokens?: number } } };
    this.inputTokens += payload.usage?.input_tokens ?? 0;
    this.cachedInputTokens += payload.usage?.input_tokens_details?.cached_tokens ?? 0;
    const output = payload.output?.flatMap(entry => entry.content ?? []).find(entry => entry.type === "output_text")?.text;
    const index: unknown = output ? JSON.parse(output).option : null;
    if (payload.status !== "completed" || typeof index !== "number" || !Number.isSafeInteger(index) || !output) {
      return { index: -1 };
    }
    conversation?.messages.push({ role: "assistant", content: output });
    return { index, conversation };
  }
}
