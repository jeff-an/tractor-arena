import { randomBytes } from "node:crypto";
import {
  cardFace, faceRank, FULL_RULESET, houseMove, InvalidMove, playCards, playerHands, prepareDeal, printedSuit,
  publicView, randomSource, SEATS, shuffleDeck,
} from "./game.js";
import type { Game, Level, Rank, Result, Seat, Suit, TableSeat, Trump } from "./game.js";

type Bid<S extends TableSeat> = { seat: S; cards: number[]; suit: Suit };
export type Declaration<S extends TableSeat = Seat> = {
  phase: "declare";
  seed: string;
  deck: number[];
  level: Rank;
  dealer: S;
  actor: S;
  attempts: number;
  remaining: number;
  bid: Bid<S> | null;
};
type DealResult = { deal: number; dealer: Seat; trump: Trump; result: Result };
type Placement = { seat: Seat; team: 0 | 1; level: Level; place: 1 | 3 };

export type FullMatch = {
  ruleset: typeof FULL_RULESET;
  seed: string;
  levels: [Level, Level];
  deals: DealResult[];
  active: Declaration | Game;
  result: { winningTeam: 0 | 1; placements: Placement[] } | null;
};

export type MatchAction =
  | { type: "pass" }
  | { type: "declare"; cards: number[] }
  | { type: "play"; cards: number[] };

const teamOf = (seat: Seat): 0 | 1 => seat % 2 === 0 ? 0 : 1;
const nextSeat = (seat: Seat, offset = 1) => SEATS[(seat + offset) % 4];

function startDeal(
  seed: string, levels: [Level, Level], dealNumber: number, dealer: Seat, attempts = 0,
): Declaration | Game {
  const dealSeed = [seed, "full", dealNumber, attempts].join(":");
  const deck = shuffleDeck(randomSource(dealSeed));
  const level = levels[teamOf(dealer)];
  if (level === "Joker") return prepareDeal(FULL_RULESET, dealSeed, deck, dealer, { level, suit: null }, levels);
  return {
    phase: "declare", seed: dealSeed, deck, level, dealer, actor: dealNumber === 1 ? dealer : nextSeat(dealer, 2),
    attempts, remaining: 4, bid: null,
  };
}

export function newFullMatch(seed = randomBytes(32).toString("hex")): FullMatch {
  const levels: FullMatch["levels"] = ["2", "2"];
  const firstSeat = SEATS[randomSource(seed + ":first-seat")(4)];
  return { ruleset: FULL_RULESET, seed, levels, deals: [], active: startDeal(seed, levels, 1, firstSeat), result: null };
}

export function declareTrump<S extends TableSeat>(round: Declaration<S>, hand: number[], action: MatchAction): Bid<S> | null {
  if (action.type === "play") throw new InvalidMove("You must declare trump or pass.");
  if (action.type === "pass") return round.bid;
  const cards = [...action.cards].sort((a, b) => a - b);
  const suit = cards.length ? printedSuit(cards[0]) : null;
  if (!suit || cards.length > 2 || new Set(cards).size !== cards.length ||
      !cards.every((card) => hand.includes(card) && faceRank(card) === round.level && printedSuit(card) === suit)) {
    throw new InvalidMove("Declare one or two identical cards of the current level.");
  }
  if (round.bid && cards.length <= round.bid.cards.length) throw new InvalidMove("The declaration must overcall the current bid.");
  return { seat: round.actor, cards, suit };
}

function declare(match: FullMatch, round: Declaration, action: MatchAction): FullMatch {
  const bid = declareTrump(round, playerHands(round.deck)[round.actor], action);
  if (round.remaining > 1) {
    return { ...match, active: { ...round, bid, remaining: round.remaining - 1, actor: nextSeat(round.actor) } };
  }

  const opening = match.deals.length === 0;
  if (opening && !bid) {
    return { ...match, active: startDeal(match.seed, match.levels, 1, nextSeat(round.dealer), round.attempts + 1) };
  }
  const dealer = opening ? bid!.seat : round.dealer;
  const suit = bid?.suit ?? printedSuit(round.deck.slice(100).find((card) => printedSuit(card) !== null)!)!;
  return {
    ...match,
    active: prepareDeal(FULL_RULESET, round.seed, round.deck, dealer, { level: round.level, suit }, match.levels),
  };
}

export function applyMatchAction(
  match: FullMatch, seat: Seat, action: MatchAction,
): { match: FullMatch; played?: number[] } {
  if (match.result || seat !== match.active.actor) throw new InvalidMove("This seat has no pending turn.");
  if (match.active.phase === "declare") return { match: declare(match, match.active, action) };
  if (action.type !== "play") throw new InvalidMove("Submit the cards to play.");
  const { game, played } = playCards(match.active, seat, action.cards);
  if (!game.result) return { match: { ...match, active: game }, played };

  const levels = game.result.finalLevels;
  const deals = [...match.deals, { deal: match.deals.length + 1, dealer: game.dealer, trump: game.trump, result: game.result }];
  const defendersWon = game.result.winner === "defenders";
  if (defendersWon && game.trump.level === "Joker") {
    const winningTeam = teamOf(game.dealer);
    const placements: Placement[] = SEATS.map((player) => ({
      seat: player, team: teamOf(player), level: levels[teamOf(player)], place: teamOf(player) === winningTeam ? 1 : 3,
    }));
    return { match: { ...match, levels, deals, active: game, result: { winningTeam, placements } }, played };
  }
  const dealer = nextSeat(game.dealer, defendersWon ? 2 : 1);
  return { match: { ...match, deals, levels, active: startDeal(match.seed, levels, deals.length + 1, dealer) }, played };
}

export function matchPublicView(match: FullMatch) {
  const round = match.active;
  const progress = { ruleset: match.ruleset, deal: match.result ? match.deals.length : match.deals.length + 1,
    levels: match.levels, completedDeals: match.deals, matchResult: match.result };
  if (round.phase === "declare") {
    return { ...progress, phase: round.phase, actor: round.actor, level: round.level, bid: round.bid };
  }
  return { ...publicView(round), ...progress };
}

export function matchSeatView(match: FullMatch, seat: Seat) {
  const round = match.active;
  const cards = round.phase === "declare" ? playerHands(round.deck)[seat] : round.hands[seat];
  return { ...matchPublicView(match), seat, hand: cards.map((id) => ({ id, face: cardFace(id) })) };
}

export function chooseDeclaration(view: { hand: { id: number; face: string }[]; level: Rank; bid: { cards: number[] } | null }): MatchAction {
  const held = view.hand.filter(({ id }) => faceRank(id) === view.level);
  for (const { face } of held) {
    const copies = held.filter((card) => card.face === face).map((card) => card.id);
    if (copies.length === 2 && (view.bid?.cards.length ?? 0) < 2) return { type: "declare", cards: copies };
  }
  return !view.bid && held.length ? { type: "declare", cards: [held[0].id] } : { type: "pass" };
}

export function chooseMatchAction(view: ReturnType<typeof matchSeatView>): MatchAction {
  if (view.phase === "declare") return chooseDeclaration(view);
  return {
    type: "play",
    cards: houseMove({ actor: view.actor, phase: view.phase, trump: view.trump, trick: view.trick,
      hands: SEATS.map((seat) => seat === view.seat ? view.hand.map(({ id }) => id) : []) }),
  };
}
