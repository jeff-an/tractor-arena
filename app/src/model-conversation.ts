import { cardFace } from "./game.js";
import type { TableSeat, Trick } from "./game.js";

type UserMessage = { role: "user"; content: string };
export type AssistantMessage = { role: "assistant"; content: string; reasoning_details?: unknown[] };
export type ModelMessage = UserMessage | AssistantMessage;
export type ModelConversation = { messages: ModelMessage[]; drawCount: number; trickCount: number };
export type ConversationTurn = {
  previous?: ModelConversation;
  tricks: readonly Trick<TableSeat>[];
};

export const CONVERSATION_GUIDE = "Use the latest position, hand, and option list. Earlier recommendations may have been " +
  "superseded by the arena. Draw rows and completed tricks in later messages contain only newly observed entries.";

export function usesModelConversation(model: string) {
  return model.startsWith("openai/") || model.startsWith("anthropic/") || model.startsWith("gpt-");
}

export function appendModelTurn(content: string, { previous, tricks }: ConversationTurn): ModelConversation {
  const { drawHistory, recentTricks: _recent, tricks: _tricks, ...position } = JSON.parse(content) as {
    drawHistory?: { columns: string[]; rows: unknown[] }; [field: string]: unknown;
  };
  const drawCount = drawHistory?.rows.length ?? 0;
  // The caller scopes memory to a round. A regressed draw also detects an opening redeal.
  const prior = previous && previous.drawCount <= drawCount && previous.trickCount <= tricks.length ? previous : undefined;
  const drawRows = drawHistory?.rows.slice(prior?.drawCount ?? 0);
  const completedTricks = tricks.slice(prior?.trickCount ?? 0).map(({ winner, points, plays }) => ({
    winner, points, plays: plays.map(({ seat, cards }) => ({ seat, cards: cards.map(cardFace) })),
  }));
  const message: UserMessage = { role: "user", content: JSON.stringify({
    ...(drawRows?.length ? { drawHistory: {
      ...(prior?.drawCount ? {} : { columns: drawHistory!.columns }), rows: drawRows,
    } } : {}),
    ...(completedTricks.length ? { completedTricks } : {}),
    ...position,
  }) };
  return { messages: [...(prior?.messages ?? []), message], drawCount, trickCount: tricks.length };
}
