import { randomBytes } from "node:crypto";
import { advanceDraw, beginDraw, drawnHand, drawView, turnOverKitty } from "./draw.js";
import type { DrawDecision, DrawTiming } from "./draw.js";
import { chooseDeclaration, declareTrump } from "./full-match.js";
import type { Declaration, MatchAction } from "./full-match.js";
import {
  advanceLevel, cardFace, defaultRuling, effectiveSuit, houseMove, InvalidMove, LEVELS, newCompetition, penaltyAdjustment,
  playTrick, printedSuit, randomSource, RANKS, ruleTrick, scoreTricks, shuffleDeck, sortedSelection, SUITS,
} from "./game.js";
import type { Competition, FailedThrow, Level, Play, Result, Trick, Trump } from "./game.js";

export const FRIENDS_QUICK = "tractor-5p-friends-quick-v1";
export const FRIENDS_FULL = "tractor-5p-friends-full-v1";
export const FRIENDS_QUICK_DRAW = "tractor-5p-friends-quick-v2";
export const FRIENDS_FULL_DRAW = "tractor-5p-friends-full-v2";
export const friendsRuleset = (ruleset: string) =>
  [FRIENDS_QUICK, FRIENDS_FULL, FRIENDS_QUICK_DRAW, FRIENDS_FULL_DRAW].includes(ruleset);
export const FRIENDS_SEATS = [0, 1, 2, 3, 4] as const;
export type FriendSeat = typeof FRIENDS_SEATS[number];
const HAND_SIZE = 20;
const DEALT_CARDS = HAND_SIZE * FRIENDS_SEATS.length;
const faces = Array.from({ length: 52 }, (_, id) => cardFace(id));

export type CallFriend = { type: "call-friend"; face: string; occurrence: 1 | 2 };
export type FriendsAction = MatchAction | CallFriend;
type Friend = Omit<CallFriend, "type"> & { seen: number; seat: FriendSeat | null };
type FriendsScore = Omit<Result, "finalLevels"> & { finalLevels: Level[]; defendingSeats: FriendSeat[] };
type FriendsDeal = {
  seed: string;
  dealer: FriendSeat;
  actor: FriendSeat;
  trump: Trump;
  phase: "bury" | "friend" | "play" | "finished";
  hands: number[][];
  kitty: number[];
  friend: Friend | null;
  trick: Play<FriendSeat>[];
  tricks: Trick<FriendSeat>[];
  pointsBySeat: number[];
  competition?: Competition;
  result?: FriendsScore;
};
type FriendsPlacement = { seat: FriendSeat; level: Level; place: number };

export type FriendsMatch = {
  ruleset: typeof FRIENDS_QUICK | typeof FRIENDS_FULL | typeof FRIENDS_QUICK_DRAW | typeof FRIENDS_FULL_DRAW;
  seed: string;
  active: Declaration<FriendSeat> | FriendsDeal;
  levels: Level[];
  deals: { deal: number; dealer: FriendSeat; trump: Trump; result: FriendsScore }[];
  result: { winningSeats: FriendSeat[]; placements: FriendsPlacement[] } | null;
  drawDecisions?: DrawDecision<FriendSeat>[];
  revealedKitty?: number[];
  competitionRules?: true;
};

const nextSeat = (seat: FriendSeat, offset = 1) => FRIENDS_SEATS[(seat + offset) % FRIENDS_SEATS.length];
const initialHands = (deck: readonly number[]) => FRIENDS_SEATS.map((seat) => deck.slice(seat * HAND_SIZE, (seat + 1) * HAND_SIZE));
const defendersOf = ({ dealer, friend }: FriendsDeal): FriendSeat[] =>
  friend?.seat == null || friend.seat === dealer ? [dealer] : [dealer, friend.seat];
const attackPoints = (deal: FriendsDeal, defenders = defendersOf(deal)) => deal.pointsBySeat.reduce(
  (sum, points, seat) => defenders.some((defender) => defender === seat) ? sum : sum + points, 0);
const throwAdjustment = (deal: FriendsDeal, defenders = defendersOf(deal)) =>
  penaltyAdjustment(deal.competition, seat => defenders.some(defender => defender === seat));

function prepare(seed: string, deck: number[], dealer: FriendSeat, trump: Trump): FriendsDeal {
  const hands = initialHands(deck);
  hands[dealer].push(...deck.slice(DEALT_CARDS));
  return { seed, dealer, actor: dealer, trump, phase: "bury", hands, kitty: [], friend: null,
    trick: [], tricks: [], pointsBySeat: FRIENDS_SEATS.map(() => 0) };
}

function startDeal(seed: string, dealer: FriendSeat, levels: Level[], deal: number, attempts = 0, progressive = false) {
  const dealSeed = [seed, "friends", deal, attempts].join(":");
  const deck = shuffleDeck(randomSource(dealSeed));
  const level = levels[dealer];
  if (level === "Joker" && !progressive) return prepare(dealSeed, deck, dealer, { level, suit: null });
  const declaration: Declaration<FriendSeat> = { phase: "declare", seed: dealSeed, deck, level, dealer,
    actor: deal === 1 ? dealer : nextSeat(dealer), attempts, remaining: FRIENDS_SEATS.length, bid: null };
  return progressive ? beginDraw(declaration, dealer) : declaration;
}

export function newFriendsMatch(full: boolean, seed = randomBytes(32).toString("hex"), progressive = false, competition = false): FriendsMatch {
  const next = randomSource(seed + ":friends-start");
  const dealer = FRIENDS_SEATS[next(FRIENDS_SEATS.length)];
  const levels = FRIENDS_SEATS.map(() => full ? "2" as const : RANKS[next(RANKS.length)]);
  const ruleset = progressive ? full ? FRIENDS_FULL_DRAW : FRIENDS_QUICK_DRAW : full ? FRIENDS_FULL : FRIENDS_QUICK;
  const deck = full || progressive ? null : shuffleDeck(randomSource(seed + ":friends-quick"));
  const active = deck ? prepare(seed, deck, dealer, { level: levels[dealer], suit: SUITS[next(SUITS.length)] })
    : startDeal(seed, dealer, levels, 1, 0, progressive);
  return { ruleset, seed, active, levels, deals: [], result: null, ...(competition ? { competitionRules: true } : {}) };
}

function scoreDeal(match: FriendsMatch, deal: FriendsDeal, last: Trick<FriendSeat>): FriendsMatch {
  const defendingSeats = defendersOf(deal);
  const score = scoreTricks(deal.trump, deal.kitty, attackPoints(deal, defendingSeats), last,
    !defendingSeats.includes(last.winner), throwAdjustment(deal, defendingSeats));
  const winners = FRIENDS_SEATS.filter((seat) => defendingSeats.includes(seat) === (score.winner === "defenders"));
  const full = match.ruleset === FRIENDS_FULL || match.ruleset === FRIENDS_FULL_DRAW;
  const gain = score.winner === "defenders" && defendingSeats.length === 1 ? score.levelsGained * 2 : score.levelsGained;
  const levels = match.levels.map((level, seat) => {
    if (score.jackReset && defendingSeats.some((defender) => defender === seat)) return "2";
    return winners.some((winner) => winner === seat) ? advanceLevel(level, gain, score.winner, full) : level;
  });
  const result = { ...score, levelsGained: gain, finalLevels: levels, defendingSeats };
  const deals = [...match.deals, { deal: match.deals.length + 1, dealer: deal.dealer, trump: deal.trump, result }];
  if (!full || (deal.trump.level === "Joker" && score.winner === "defenders")) {
    const winningSeats = full ? winners.filter((seat) => match.levels[seat] === "Joker") : winners;
    const placements = FRIENDS_SEATS.map((seat) => ({ seat, level: levels[seat], place: winningSeats.includes(seat) ? 1
      : 1 + winningSeats.length + (full ? FRIENDS_SEATS.filter((other) => !winningSeats.includes(other) &&
        LEVELS.indexOf(levels[other]) > LEVELS.indexOf(levels[seat])).length : 0) }));
    return { ...match, deals, levels, active: { ...deal, phase: "finished", result }, result: { winningSeats, placements } };
  }
  const dealer = FRIENDS_SEATS.map((seat) => nextSeat(deal.dealer, seat + 1)).find((seat) => winners.includes(seat))!;
  return { ...match, ...(match.drawDecisions ? { drawDecisions: undefined } : {}), deals, levels,
    ...(match.revealedKitty ? { revealedKitty: undefined } : {}),
    active: startDeal(match.seed, dealer, levels, deals.length + 1, 0, match.ruleset === FRIENDS_FULL_DRAW) };
}

export function applyFriendsAction(match: FriendsMatch, seat: FriendSeat, action: FriendsAction, timing?: DrawTiming): {
  match: FriendsMatch; played?: number[]; failedThrow?: FailedThrow;
} {
  const round = match.active;
  if (match.result || seat !== round.actor) throw new InvalidMove("This seat has no pending turn.");
  if (round.phase === "declare") {
    if (action.type === "call-friend") throw new InvalidMove("You must declare trump or pass.");
    const progress = round.draw && advanceDraw(round, FRIENDS_SEATS, action, timing);
    if (progress && progress.remaining > 0) return { match: { ...match, active: progress } };
    const bid = progress ? progress.bid : declareTrump(round, initialHands(round.deck)[seat], action);
    if (!progress && round.remaining > 1) {
      return { match: { ...match, active: { ...round, bid, remaining: round.remaining - 1, actor: nextSeat(seat) } } };
    }
    const opening = match.ruleset !== FRIENDS_QUICK_DRAW && match.deals.length === 0;
    const finishedDraw = progress ? { drawDecisions: progress.draw.decisions } : {};
    if (opening && !bid) return { match: { ...match, ...finishedDraw,
      active: startDeal(match.seed, nextSeat(round.dealer), match.levels, 1, round.attempts + 1, Boolean(progress)) } };
    const dealer = opening ? bid!.seat : round.dealer;
    const turned = !bid && round.level !== "Joker" ? turnOverKitty(round.deck) : [];
    const trump: Trump = round.level === "Joker" ? { level: round.level, suit: null }
      : { level: round.level, suit: bid?.suit ?? printedSuit(turned.at(-1)!)! };
    const active = prepare(round.seed, round.deck, dealer, trump);
    if (match.competitionRules) active.competition = newCompetition(FRIENDS_SEATS);
    if (progress) {
      active.hands = FRIENDS_SEATS.map(player => drawnHand(progress, player, FRIENDS_SEATS));
      active.hands[dealer].push(...round.deck.slice(DEALT_CARDS));
    }
    return { match: { ...match, ...finishedDraw, ...(progress && turned.length ? { revealedKitty: turned } : {}), active } };
  }
  if (action.type === "rule" && round.phase === "play") {
    const active = structuredClone(round);
    const { played } = ruleTrick(active, FRIENDS_SEATS, action.option);
    return { match: { ...match, active }, played };
  }
  if (round.phase === "friend") {
    if (action.type !== "call-friend") throw new InvalidMove("Call a non-trump card to find your partner.");
    const id = faces.indexOf(action.face);
    if (id < 0 || effectiveSuit(id, round.trump) === "trump" || (action.occurrence !== 1 && action.occurrence !== 2)) {
      throw new InvalidMove("Call the first or second copy of a non-trump card.");
    }
    return { match: { ...match, active: { ...round, phase: "play", friend: { face: action.face, occurrence: action.occurrence, seen: 0, seat: null } } } };
  }
  if (action.type !== "play") throw new InvalidMove("Submit the cards to play.");
  const cards = sortedSelection(round.hands[seat], action.cards);
  const deal = structuredClone(round);
  if (deal.phase === "bury") {
    if (cards.length !== 8) throw new InvalidMove("Bury exactly eight cards.");
    deal.hands[seat] = deal.hands[seat].filter((card) => !cards.includes(card));
    deal.kitty = cards;
    deal.phase = "friend";
    return { match: { ...match, active: deal }, played: cards };
  }

  const defending = defendersOf(deal);
  const { played, completed, failedThrow } = playTrick(deal, FRIENDS_SEATS, cards,
    other => defending.includes(other) === defending.includes(seat));
  if (!completed) return { match: { ...match, active: deal }, played, ...(failedThrow ? { failedThrow } : {}) };
  const friend = deal.friend!;
  for (const play of completed.plays) {
    for (const card of play.cards) {
      if (cardFace(card) === friend.face && ++friend.seen === friend.occurrence) friend.seat = play.seat;
    }
  }
  deal.pointsBySeat[completed.winner] += completed.points;
  deal.tricks.push(completed);
  return { match: deal.hands[completed.winner].length ? { ...match, active: deal } : scoreDeal(match, deal, completed), played };
}

export function friendsPublicView(match: FriendsMatch) {
  const round = match.active;
  const progress = { ruleset: match.ruleset, deal: match.result ? match.deals.length : match.deals.length + 1,
    levels: match.levels, completedDeals: match.deals, matchResult: match.result, actor: round.actor, dealer: round.dealer,
    ...(match.competitionRules ? { competitionRules: true } : {}),
    ...(match.drawDecisions ? { drawDecisions: match.drawDecisions } : {}),
    ...(match.revealedKitty ? { revealedKitty: match.revealedKitty } : {}) };
  if (round.phase === "declare") return { ...progress, phase: round.phase, level: round.level, bid: round.bid,
    ...(round.draw ? drawView(round, FRIENDS_SEATS) : {}) };
  return { ...progress, phase: round.phase, trump: round.trump, friend: round.friend, defendingSeats: defendersOf(round),
    handSizes: round.hands.map((hand) => hand.length), trick: round.trick, tricks: round.tricks, pointsBySeat: round.pointsBySeat,
    attackingPoints: round.result?.attackingPoints ?? attackPoints(round) + throwAdjustment(round),
    ...(round.result ? { result: round.result } : {}),
    ...(round.competition ? { competition: round.competition } : {}) };
}

export function friendsSeatView(match: FriendsMatch, seat: FriendSeat) {
  const round = match.active;
  const cards = round.phase === "declare" ? round.draw ? drawnHand(round, seat, FRIENDS_SEATS) : initialHands(round.deck)[seat] : round.hands[seat];
  return { ...friendsPublicView(match), seat, hand: cards.map((id) => ({ id, face: cardFace(id) })) };
}

export function isFriendsView(view: { ruleset: string }): view is ReturnType<typeof friendsSeatView> {
  return friendsRuleset(view.ruleset);
}

export function chooseFriendsAction(view: ReturnType<typeof friendsSeatView>): FriendsAction {
  if (view.phase === "declare") return chooseDeclaration(view);
  if (view.competition?.ruling) return defaultRuling(view.competition.ruling);
  if (view.phase === "friend") {
    const legal = faces.filter((_, id) => effectiveSuit(id, view.trump) !== "trump");
    const face = legal.find((face) => face.startsWith("A") && !view.hand.some((card) => card.face === face)) ?? legal.at(-1)!;
    return { type: "call-friend", face, occurrence: 1 };
  }
  return { type: "play", cards: houseMove({ actor: view.actor, phase: view.phase, trick: view.trick, trump: view.trump,
    competition: view.competition,
    hands: FRIENDS_SEATS.map((seat) => seat === view.seat ? view.hand.map(({ id }) => id) : []) }) };
}
