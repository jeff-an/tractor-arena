import { faceRank, InvalidMove, printedSuit } from "./game.js";
import type { TableSeat } from "./game.js";
import type { Declaration, MatchAction } from "./full-match.js";

export const DRAW_MS = 15_000;
const dealtCards = 100;

export function turnOverKitty(deck: readonly number[]): number[] {
  const kitty = deck.slice(dealtCards);
  return kitty.slice(0, kitty.findIndex(card => printedSuit(card) !== null) + 1);
}

export type DrawDecision<S extends TableSeat = TableSeat> = {
  seat: S;
  drawn: number;
  elapsedMs: number;
  action: "pass" | "declare";
  cards?: number[];
  timedOut?: true;
};
export type DrawProgress<S extends TableSeat> = {
  first: S;
  drawn: number;
  closing: number;
  decisions: DrawDecision<S>[];
};
export type DrawTiming = { elapsedMs: number; timedOut?: boolean; forfeited?: boolean };

export function beginDraw<S extends TableSeat>(round: Declaration<S>, first: S): Declaration<S> {
  return { ...round, actor: first, draw: { first, drawn: 1, closing: 0, decisions: [] } };
}

export function drawnHand<S extends TableSeat>(round: Declaration<S>, seat: S, seats: readonly S[]): number[] {
  const { first, drawn } = round.draw!;
  const offset = (seats.indexOf(seat) - seats.indexOf(first) + seats.length) % seats.length;
  const hand: number[] = [];
  for (let index = offset; index < drawn; index += seats.length) hand.push(round.deck[index]);
  return hand;
}

export function drawView<S extends TableSeat>(round: Declaration<S>, seats: readonly S[]) {
  return {
    draw: { drawn: round.draw!.drawn, total: dealtCards, seats: seats.length, closing: Boolean(round.draw!.closing),
      decisions: round.draw!.decisions },
    handSizes: seats.map(seat => drawnHand(round, seat, seats).length),
  };
}

export type DrawBidView = { hand: { id: number }[]; seat: TableSeat; level: Declaration["level"];
  bid: { seat: TableSeat; cards: number[] } | null; draw: { seats: number; decisions: DrawDecision[] } };

export function drawBids({ hand, seat, level, bid, draw }: DrawBidView): number[][] {
  const levelCards = hand.map(({ id }) => id).filter(id => faceRank(id) === level);
  if (!bid) return levelCards.map(id => [id]);
  if (bid.cards.length === 2) return [];
  const opening = draw.decisions.findLast(decision => decision.action === "declare");
  return levelCards.flatMap((id, index) => {
    const second = levelCards.findIndex(other => other === (id + 54) % 108);
    if (second <= index) return [];
    const pair = [id, levelCards[second]];
    if (seat === bid.seat) {
      if (!pair.includes(bid.cards[0]) || !opening) return [];
      const cardsDrawnAtBid = Math.ceil(opening.drawn / draw.seats);
      // This seat was the most recent recipient when it opened the bid, or the deal was already complete.
      if (hand.findIndex(card => card.id === pair.find(card => card !== bid.cards[0])) < cardsDrawnAtBid) return [];
    }
    return [pair];
  });
}

export function advanceDraw<S extends TableSeat>(round: Declaration<S>, seats: readonly S[], action: MatchAction,
  timing?: DrawTiming): Declaration<S> & { draw: DrawProgress<S> } {
  const draw = round.draw!;
  if (action.type !== "pass" && action.type !== "declare") throw new InvalidMove("Declare trump or pass during the draw.");
  let { bid } = round;
  if (action.type === "declare") {
    const hand = drawnHand(round, round.actor, seats).map(id => ({ id }));
    const cards = [...action.cards].sort((a, b) => a - b);
    const eligible = drawBids({ hand, seat: round.actor, level: round.level, bid, draw: { ...draw, seats: seats.length } });
    if (!eligible.some(option => option.length === cards.length && option.every(card => cards.includes(card)))) {
      throw new InvalidMove("Declare a drawn level card, overcall with a matching pair, or pass.");
    }
    bid = { seat: round.actor, cards, suit: printedSuit(cards[0])! };
  }

  const decision: DrawDecision<S> = { seat: round.actor, drawn: draw.drawn, elapsedMs: timing?.elapsedMs ?? 0,
    action: action.type, ...(action.type === "declare" ? { cards: bid!.cards } : {}),
    ...(timing?.timedOut ? { timedOut: true } : {}) };
  const decisions = [...draw.decisions, decision];
  const next = seats[(seats.indexOf(round.actor) + 1) % seats.length];
  if (draw.drawn < dealtCards) return { ...round, actor: next, bid, draw: { ...draw, drawn: draw.drawn + 1, decisions } };

  const closing = round.level === "Joker" || bid?.cards.length === 2 ? 0
    : !draw.closing || action.type === "declare" ? seats.length - 1 : draw.closing - 1;
  return { ...round, actor: next, bid, remaining: closing, draw: { ...draw, closing, decisions } };
}
