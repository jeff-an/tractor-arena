import { randomBytes } from "node:crypto";
import { advanceDraw, beginDraw, drawBids, drawnHand, drawView, turnOverKitty } from "./draw.js";
import type { DrawBidView, DrawDecision, DrawProgress, DrawTiming } from "./draw.js";
import {
  cardFace, deal, defaultRuling, faceRank, FULL_RULESET, houseMove, InvalidMove, newCompetition, playCards, playerHands,
  prepareDeal, printedSuit, ruleTrick, RULESET,
  publicView, randomSource, SEATS, shuffleDeck,
} from "./game.js";
import type { FailedThrow, Game, Level, Result, RuleAction, Seat, Suit, TableSeat, Trump } from "./game.js";

type Bid<S extends TableSeat> = { seat: S; cards: number[]; suit: Suit };
export const FULL_DRAW_RULESET = "tractor-4p-full-v2";
export const QUICK_DRAW_RULESET = "tractor-4p-quick-v2";
export type Declaration<S extends TableSeat = Seat> = {
  phase: "declare";
  seed: string;
  deck: number[];
  level: Level;
  dealer: S;
  actor: S;
  attempts: number;
  remaining: number;
  bid: Bid<S> | null;
  draw?: DrawProgress<S>;
};
type DealResult = { deal: number; dealer: Seat; trump: Trump; result: Result };
type Placement = { seat: Seat; team: 0 | 1; level: Level; place: 1 | 3 };

export type FullMatch = {
  ruleset: typeof FULL_RULESET | typeof FULL_DRAW_RULESET | typeof QUICK_DRAW_RULESET;
  seed: string;
  levels: [Level, Level];
  deals: DealResult[];
  active: Declaration | Game;
  result: { winningTeam: 0 | 1; placements: Placement[] } | null;
  drawDecisions?: DrawDecision<Seat>[];
  revealedKitty?: number[];
  competitionRules?: true;
};

export type MatchAction =
  | { type: "pass" }
  | { type: "declare"; cards: number[] }
  | { type: "play"; cards: number[] }
  | RuleAction;

const teamOf = (seat: Seat): 0 | 1 => seat % 2 === 0 ? 0 : 1;
const nextSeat = (seat: Seat, offset = 1) => SEATS[(seat + offset) % 4];

function startDeal(
  seed: string, levels: [Level, Level], dealNumber: number, dealer: Seat, attempts = 0, progressive = false,
): Declaration | Game {
  const dealSeed = [seed, "full", dealNumber, attempts].join(":");
  const deck = shuffleDeck(randomSource(dealSeed));
  const level = levels[teamOf(dealer)];
  if (level === "Joker" && !progressive) return prepareDeal(FULL_RULESET, dealSeed, deck, dealer, { level, suit: null }, levels);
  const round: Declaration = {
    phase: "declare", seed: dealSeed, deck, level, dealer, actor: dealNumber === 1 ? dealer : nextSeat(dealer, 2),
    attempts, remaining: 4, bid: null,
  };
  return progressive ? beginDraw(round, dealer) : round;
}

export function newFullMatch(seed = randomBytes(32).toString("hex"), progressive = false, competition = false): FullMatch {
  const levels: FullMatch["levels"] = ["2", "2"];
  const firstSeat = SEATS[randomSource(seed + ":first-seat")(4)];
  return { ruleset: progressive ? FULL_DRAW_RULESET : FULL_RULESET, seed, levels, deals: [],
    active: startDeal(seed, levels, 1, firstSeat, 0, progressive), result: null,
    ...(competition ? { competitionRules: true } : {}) };
}

export function newQuickDraw(seed = randomBytes(32).toString("hex"), competition = false): FullMatch {
  const { dealer, levels } = deal(seed);
  return { ruleset: QUICK_DRAW_RULESET, seed, levels, deals: [], active: startDeal(seed, levels, 1, dealer, 0, true), result: null,
    ...(competition ? { competitionRules: true } : {}) };
}

export function declareTrump<S extends TableSeat>(round: Declaration<S>, hand: number[], action: MatchAction): Bid<S> | null {
  if (action.type !== "pass" && action.type !== "declare") throw new InvalidMove("You must declare trump or pass.");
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

function declare(match: FullMatch, round: Declaration, action: MatchAction, timing?: DrawTiming): FullMatch {
  const progress = round.draw && advanceDraw(round, SEATS, action, timing);
  if (progress && progress.remaining > 0) return { ...match, active: progress };
  const bid = progress ? progress.bid : declareTrump(round, playerHands(round.deck)[round.actor], action);
  if (!progress && round.remaining > 1) {
    return { ...match, active: { ...round, bid, remaining: round.remaining - 1, actor: nextSeat(round.actor) } };
  }

  const singleRound = match.ruleset === QUICK_DRAW_RULESET;
  const opening = !singleRound && match.deals.length === 0;
  if (opening && !bid) {
    return { ...match, active: startDeal(match.seed, match.levels, 1, nextSeat(round.dealer), round.attempts + 1, Boolean(progress)),
      ...(progress ? { drawDecisions: progress.draw.decisions } : {}) };
  }
  const dealer = opening ? bid!.seat : round.dealer;
  const turned = !bid && round.level !== "Joker" ? turnOverKitty(round.deck) : [];
  const trump: Trump = round.level === "Joker" ? { level: round.level, suit: null }
    : { level: round.level, suit: bid?.suit ?? printedSuit(turned.at(-1)!)! };
  const game = prepareDeal(singleRound ? RULESET : FULL_RULESET, round.seed, round.deck, dealer, trump, match.levels);
  if (match.competitionRules) game.competition = newCompetition(SEATS);
  if (progress) {
    game.hands = SEATS.map(seat => drawnHand(progress, seat, SEATS));
    game.hands[dealer].push(...round.deck.slice(100));
  }
  return {
    ...match,
    active: game, ...(progress ? { drawDecisions: progress.draw.decisions } : {}),
    ...(progress && turned.length ? { revealedKitty: turned } : {}),
  };
}

export function applyMatchAction(
  match: FullMatch, seat: Seat, action: MatchAction, timing?: DrawTiming,
): { match: FullMatch; played?: number[]; failedThrow?: FailedThrow } {
  if (match.result || seat !== match.active.actor) throw new InvalidMove("This seat has no pending turn.");
  if (match.active.phase === "declare") return { match: declare(match, match.active, action, timing) };
  if (action.type === "rule" && match.active.phase === "play") {
    const active = structuredClone(match.active);
    const { played } = ruleTrick(active, SEATS, action.option);
    return { match: { ...match, active }, played };
  }
  if (action.type !== "play") throw new InvalidMove("Submit the cards to play.");
  const { game, played, failedThrow } = playCards(match.active, seat, action.cards);
  if (!game.result) return { match: { ...match, active: game }, played, ...(failedThrow ? { failedThrow } : {}) };

  const levels = game.result.finalLevels;
  const deals = [...match.deals, { deal: match.deals.length + 1, dealer: game.dealer, trump: game.trump, result: game.result }];
  const defendersWon = game.result.winner === "defenders";
  if (match.ruleset === QUICK_DRAW_RULESET || (defendersWon && game.trump.level === "Joker")) {
    const winner = teamOf(game.dealer);
    const winningTeam = defendersWon ? winner : winner === 0 ? 1 : 0;
    const placements: Placement[] = SEATS.map((player) => ({
      seat: player, team: teamOf(player), level: levels[teamOf(player)], place: teamOf(player) === winningTeam ? 1 : 3,
    }));
    return { match: { ...match, levels, deals, active: game, result: { winningTeam, placements } }, played };
  }
  const dealer = nextSeat(game.dealer, defendersWon ? 2 : 1);
  return { match: { ...match, ...(match.drawDecisions ? { drawDecisions: undefined } : {}), deals, levels,
    ...(match.revealedKitty ? { revealedKitty: undefined } : {}),
    active: startDeal(match.seed, levels, deals.length + 1, dealer, 0, match.ruleset === FULL_DRAW_RULESET) }, played };
}

export function matchPublicView(match: FullMatch) {
  const round = match.active;
  const progress = { ruleset: match.ruleset, deal: match.result ? match.deals.length : match.deals.length + 1,
    levels: match.levels, completedDeals: match.deals, matchResult: match.result,
    ...(match.competitionRules ? { competitionRules: true } : {}),
    ...(match.drawDecisions ? { drawDecisions: match.drawDecisions } : {}),
    ...(match.revealedKitty ? { revealedKitty: match.revealedKitty } : {}) };
  if (round.phase === "declare") {
    return { ...progress, phase: round.phase, actor: round.actor, level: round.level, bid: round.bid,
      ...(round.draw ? drawView(round, SEATS) : {}) };
  }
  return { ...publicView(round), ...progress };
}

export function matchSeatView(match: FullMatch, seat: Seat) {
  const round = match.active;
  const cards = round.phase === "declare" ? round.draw ? drawnHand(round, seat, SEATS) : playerHands(round.deck)[seat] : round.hands[seat];
  return { ...matchPublicView(match), seat, hand: cards.map((id) => ({ id, face: cardFace(id) })) };
}

export function chooseDeclaration(view: Omit<DrawBidView, "draw" | "hand"> & { hand: { id: number; face: string }[];
  draw?: DrawBidView["draw"] }): MatchAction {
  if (view.draw) {
    const [cards] = drawBids({ ...view, draw: view.draw });
    return cards ? { type: "declare", cards } : { type: "pass" };
  }
  const held = view.hand.filter(({ id }) => faceRank(id) === view.level);
  for (const { face } of held) {
    const copies = held.filter((card) => card.face === face).map((card) => card.id);
    if (copies.length === 2 && (view.bid?.cards.length ?? 0) < 2) return { type: "declare", cards: copies };
  }
  return !view.bid && held.length ? { type: "declare", cards: [held[0].id] } : { type: "pass" };
}

export function chooseMatchAction(view: ReturnType<typeof matchSeatView>): MatchAction {
  if (view.phase === "declare") return chooseDeclaration(view);
  if (view.competition?.ruling) return defaultRuling(view.competition.ruling);
  return {
    type: "play",
    cards: houseMove({ actor: view.actor, phase: view.phase, trump: view.trump, trick: view.trick, competition: view.competition,
      hands: SEATS.map((seat) => seat === view.seat ? view.hand.map(({ id }) => id) : []) }),
  };
}
