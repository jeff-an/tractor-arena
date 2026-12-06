import { createHash, randomBytes } from "node:crypto";

export const RULESET = "tractor-4p-quick-v1";
export const FULL_RULESET = "tractor-4p-full-v1";
export const RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"] as const;
export const LEVELS = [...RANKS, "Joker"] as const;
export const SUITS = ["C", "D", "H", "S"] as const;
export type Rank = typeof RANKS[number];
export type Level = typeof LEVELS[number];
export type Suit = typeof SUITS[number];
export type Seat = 0 | 1 | 2 | 3;
export type TableSeat = Seat | 4;
export const SEATS = [0, 1, 2, 3] as const;
export type Trump = { level: Rank; suit: Suit } | { level: "Joker"; suit: null };
type EffectiveSuit = Suit | "trump";
type Card = number;
type Pair = { cards: Card[]; strength: number };
type Component = { cards: Card[]; pairs: number; strength: number };

export type Play<S extends TableSeat = Seat> = { seat: S; cards: Card[] };
export type Trick<S extends TableSeat = Seat> = { plays: Play<S>[]; winner: S; points: number };
export type Ruling = { kind: "throw"; leader: TableSeat; cards: Card[]; options: Card[][] }
  | { kind: "lead"; leader: TableSeat; options: (LeadDirection | null)[] };
type LeadDirection = { suit: EffectiveSuit; require: boolean };
export type Competition = { exposed: Card[][]; penalties: number[]; ruling?: Ruling; direction?: LeadDirection };
export type FailedThrow = { leader: TableSeat; cards: Card[]; penalty: number };
export type RuleAction = { type: "rule"; option: number };
export const defaultRuling = (ruling: Ruling): RuleAction =>
  ({ type: "rule", option: ruling.kind === "throw" ? ruling.options.length - 1 : 0 });
type TrickTable<S extends TableSeat> = { actor: S; hands: Card[][]; trump: Trump; trick: Play<S>[]; competition?: Competition };
type TrickMove<S extends TableSeat> = { played: Card[]; completed?: Trick<S>; failedThrow?: FailedThrow };
export type Result = {
  winner: "defenders" | "attackers";
  attackingPoints: number;
  kittyPoints: number;
  levelsGained: number;
  jackReset: boolean;
  finalLevels: [Level, Level];
};
export type Game = {
  ruleset: typeof RULESET | typeof FULL_RULESET;
  seed: string;
  trump: Trump;
  dealer: Seat;
  levels: [Level, Level];
  hands: Card[][];
  kitty: Card[];
  actor: Seat;
  phase: "bury" | "play" | "finished";
  trick: Play[];
  tricks: Trick[];
  attackingPoints: number;
  competition?: Competition;
  result?: Result;
};

export class InvalidMove extends Error {}

export function randomSource(seed: string): (size: number) => number {
  let counter = 0;
  return (size) => {
    const limit = 2 ** 32 - (2 ** 32 % size);
    for (;;) {
      const value = createHash("sha256").update(seed).update(":" + counter++).digest().readUInt32BE();
      if (value < limit) return value % size;
    }
  };
}

export function shuffled<T>(values: readonly T[], next: (size: number) => number): T[] {
  const result = [...values];
  for (let i = result.length - 1; i > 0; i--) {
    const j = next(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

const face = (card: Card) => card % 54;
const rankIndex = (card: Card) => face(card) % 13;
const suitOf = (card: Card) => SUITS[Math.floor(face(card) / 13)];
const isJoker = (card: Card) => face(card) >= 52;
const partnerTeam = (seat: Seat) => seat % 2;

export function shuffleDeck(next: (size: number) => number): Card[] {
  return shuffled(Array.from({ length: 108 }, (_, index) => index), next);
}

export function playerHands(deck: readonly Card[]): Card[][] {
  return SEATS.map((seat) => deck.slice(seat * 25, (seat + 1) * 25));
}

export function faceRank(card: Card): Rank | null {
  return isJoker(card) ? null : RANKS[rankIndex(card)];
}

export function printedSuit(card: Card): Suit | null {
  return isJoker(card) ? null : suitOf(card);
}

export function cardFace(card: Card): string {
  if (isJoker(card)) return face(card) === 52 ? "LJ" : "HJ";
  return RANKS[rankIndex(card)] + suitOf(card);
}

export function deal(seed = randomBytes(32).toString("hex"), level?: Rank): Game {
  const next = randomSource(seed + ":deal");
  const deck = shuffleDeck(next);
  const dealer = SEATS[next(4)];
  const trumpLevel = level ?? RANKS[next(RANKS.length)];
  const eligible = SUITS.filter((suit) => deck.slice(0, 100).some((card) =>
    !isJoker(card) && suitOf(card) === suit && RANKS[rankIndex(card)] === trumpLevel));
  const kitty = deck.slice(100);
  const trump = { level: trumpLevel, suit: eligible.length
    ? eligible[next(eligible.length)] : suitOf(kitty.find((card) => !isJoker(card))!) };
  const levels: [Rank, Rank] = [RANKS[next(RANKS.length)], RANKS[next(RANKS.length)]];
  levels[partnerTeam(dealer)] = trumpLevel;
  return prepareDeal(RULESET, seed, deck, dealer, trump, levels);
}

export function prepareDeal(
  ruleset: Game["ruleset"], seed: string, deck: readonly Card[], dealer: Seat, trump: Trump, levels: [Level, Level],
): Game {
  const hands = playerHands(deck);
  hands[dealer].push(...deck.slice(100));
  return {
    ruleset, seed, trump, dealer, levels: [...levels], hands, kitty: [], actor: dealer,
    phase: "bury", trick: [], tricks: [], attackingPoints: 0,
  };
}

export function effectiveSuit(card: Card, trump: Trump): EffectiveSuit {
  if (isJoker(card) || RANKS[rankIndex(card)] === trump.level || suitOf(card) === trump.suit) return "trump";
  return suitOf(card);
}

export function strength(card: Card, trump: Trump): number {
  if (isJoker(card)) return face(card) === 52 ? 14 : 15;
  const rank = rankIndex(card);
  if (trump.level === "Joker") return rank;
  const level = RANKS.indexOf(trump.level);
  if (rank === level) return suitOf(card) === trump.suit ? 13 : 12;
  return rank - Number(rank > level);
}

function pairsIn(cards: readonly Card[], trump: Trump): Pair[] {
  const byFace = new Map<number, Card[]>();
  for (const card of cards) {
    const copies = byFace.get(face(card)) ?? [];
    copies.push(card);
    byFace.set(face(card), copies);
  }
  return [...byFace.values()].filter((copies) => copies.length === 2)
    .map((copies) => ({ cards: copies.sort((a, b) => a - b), strength: strength(copies[0], trump) }))
    .sort((a, b) => a.strength - b.strength || a.cards[0] - b.cards[0]);
}

// Seats can hold several different pairs at one trump strength. A tractor
// takes one pair per consecutive strength, so equal-strength pairs stay distinct.
function runsOfLength(pairs: Pair[], length: number, mask: number): number[] {
  const runs: number[] = [];
  function extend(index: number, left: number, run: number) {
    if (left === 0) {
      runs.push(run);
      return;
    }
    for (let next = index + 1; next < pairs.length; next++) {
      if (pairs[next].strength > pairs[index].strength + 1) break;
      if (pairs[next].strength === pairs[index].strength + 1 && (mask & (1 << next))) {
        extend(next, left - 1, run | (1 << next));
      }
    }
  }
  for (const [index] of pairs.entries()) {
    const bit = 1 << index;
    if (mask & bit) extend(index, length - 1, bit);
  }
  return runs;
}

const selectedPairs = (pairs: Pair[], mask: number) => pairs.filter((_, index) => mask & (1 << index));

export function tractorLeads(hand: number[], trump: Trump): number[][] {
  const leads: number[][] = [];
  for (const suit of [...SUITS, "trump"] as const) {
    const pairs = pairsIn(hand.filter(card => effectiveSuit(card, trump) === suit), trump);
    for (let length = 2; length <= pairs.length; length++) {
      for (const mask of runsOfLength(pairs, length, (1 << pairs.length) - 1)) {
        leads.push(selectedPairs(pairs, mask).flatMap(pair => pair.cards));
      }
    }
  }
  return leads;
}

function components(cards: readonly Card[], trump: Trump): Component[] {
  const pairs = pairsIn(cards, trump);
  let remaining = (1 << pairs.length) - 1;
  const result: Component[] = [];
  const used = new Set<Card>();
  for (let length = pairs.length; length > 0 && remaining; length--) {
    for (;;) {
      const mask = runsOfLength(pairs, length, remaining)[0];
      if (mask === undefined) break;
      const parts = selectedPairs(pairs, mask);
      const ids = parts.flatMap((pair) => pair.cards);
      result.push({ cards: ids, pairs: length, strength: parts.at(-1)!.strength });
      ids.forEach((card) => used.add(card));
      remaining &= ~mask;
    }
  }
  for (const card of cards) {
    if (!used.has(card)) result.push({ cards: [card], pairs: 0, strength: strength(card, trump) });
  }
  return result.sort((a, b) => b.pairs - a.pairs || b.strength - a.strength || a.cards[0] - b.cards[0]);
}

function compareScores(a: number[], b: number[]): number {
  for (const [index, value] of a.entries()) {
    if (value !== b[index]) return value - b[index];
  }
  return 0;
}

function followPlan(cards: Card[], lead: Component[], trump: Trump): { score: number[]; cards: Card[] } {
  const pairs = pairsIn(cards, trump);
  const demands = lead.filter((part) => part.pairs > 1).map((part) => part.pairs);
  const totalPairs = Math.min(pairs.length, lead.reduce((sum, part) => sum + part.pairs, 0));
  const memo = new Map<number, { score: number[]; mask: number }>();
  function allocate(index: number, available: number): { score: number[]; mask: number } {
    if (index === demands.length) return { score: [], mask: 0 };
    const key = (index << 13) | available;
    const cached = memo.get(key);
    if (cached) return cached;

    let best: { score: number[]; mask: number } | undefined;
    for (let length = demands[index]; length >= 2; length--) {
      for (const run of runsOfLength(pairs, length, available)) {
        const next = allocate(index + 1, available & ~run);
        const candidate = { score: [length, ...next.score], mask: run | next.mask };
        if (!best || compareScores(candidate.score, best.score) > 0) best = candidate;
      }
      if (best) break;
    }
    if (!best) {
      const next = allocate(index + 1, available);
      best = { score: [0, ...next.score], mask: next.mask };
    }
    memo.set(key, best);
    return best;
  }

  const plan = allocate(0, (1 << pairs.length) - 1);
  const matched = selectedPairs(pairs, plan.mask);
  const loose = pairs.filter((_, index) => !(plan.mask & (1 << index)));
  return {
    score: [...plan.score, totalPairs],
    cards: [...matched, ...loose.slice(0, totalPairs - matched.length)].flatMap((pair) => pair.cards),
  };
}

function hasStrongerPart(cards: Card[], part: Component, trump: Trump): boolean {
  if (!part.pairs) return cards.some((card) => strength(card, trump) > part.strength);
  const pairs = pairsIn(cards, trump);
  return runsOfLength(pairs, part.pairs, (1 << pairs.length) - 1).some((mask) =>
    selectedPairs(pairs, mask).at(-1)!.strength > part.strength);
}

function leadSuit(cards: Card[], trump: Trump): EffectiveSuit {
  const suit = effectiveSuit(cards[0], trump);
  if (!cards.every((card) => effectiveSuit(card, trump) === suit)) throw new InvalidMove("A lead must belong to one effective suit.");
  return suit;
}

function resolveLead<S extends TableSeat>(game: TrickTable<S>, cards: Card[]): Card[] {
  const suit = leadSuit(cards, game.trump);
  const parts = components(cards, game.trump);
  if (parts.length === 1) return cards;
  const beatable = parts.filter((part) => game.hands.some((hand, seat) =>
    seat !== game.actor && hasStrongerPart(hand.filter((card) => effectiveSuit(card, game.trump) === suit), part, game.trump)));
  // A failed throw is reduced to the smallest beatable component. The
  // submitted cards stay in hand except for the component actually led.
  return beatable.at(-1)?.cards ?? cards;
}

export function newCompetition(seats: readonly TableSeat[]): Competition {
  return { exposed: seats.map(() => []), penalties: seats.map(() => 0) };
}

export function penaltyAdjustment(competition: Competition | undefined, defender: (seat: TableSeat) => boolean): number {
  return competition?.penalties.reduce((points, penalty, seat) => points + penalty * (defender(seat as TableSeat) ? 1 : -1), 0) ?? 0;
}

function acceptsDirection(suit: EffectiveSuit, direction?: LeadDirection): boolean {
  return !direction || (suit === direction.suit) === direction.require;
}

function enforceLead<S extends TableSeat>(table: TrickTable<S>, cards: Card[], seats: readonly S[], allied: (seat: S) => boolean): TrickMove<S> | undefined {
  const rules = table.competition!;
  const suit = leadSuit(cards, table.trump);
  if (!acceptsDirection(suit, rules.direction)) throw new InvalidMove("Follow the ruling on which suit may be led.");
  delete rules.direction;
  const parts = components(cards, table.trump);
  if (parts.length === 1) return undefined;
  let partnerCanBeat = false;
  const beatable = parts.filter(part => {
    const opponents = seats.filter(seat => seat !== table.actor && hasStrongerPart(
      table.hands[seat].filter(card => effectiveSuit(card, table.trump) === suit), part, table.trump));
    if (opponents.some(allied)) partnerCanBeat = true;
    return opponents.length > 0;
  });
  if (!beatable.length) return undefined;

  // Article 34 permits either level 1 or 2. The automated referee uses the level 1 penalty per failed component.
  const leader = table.actor;
  const penalty = beatable.length * 10;
  rules.penalties[leader] += penalty;
  const failedThrow = { leader, cards, penalty };
  const options = (partnerCanBeat ? parts : beatable).map(part => part.cards);
  if (options.length === 1) {
    exposeRemainder(rules, leader, cards, options[0]);
    return { ...commitTrick(table, seats, options[0]), failedThrow };
  }
  rules.ruling = { kind: "throw", leader, cards, options };
  table.actor = seats[(leader + 1) % seats.length];
  return { played: [], failedThrow };
}

function exposeRemainder(rules: Competition, leader: TableSeat, cards: Card[], forced: Card[]): void {
  // Returned cards from the failed throw remain visibly exposed until played.
  rules.exposed[leader] = [...new Set([...rules.exposed[leader], ...cards.filter(card => !forced.includes(card))])];
}

export function ruleTrick<S extends TableSeat>(table: TrickTable<S>, seats: readonly S[], option: number): TrickMove<S> {
  const rules = table.competition;
  const ruling = rules?.ruling;
  if (!rules || !ruling || !Number.isInteger(option) || option < 0 || option >= ruling.options.length) {
    throw new InvalidMove("Choose an available ruling option.");
  }
  table.actor = seats[ruling.leader];
  delete rules.ruling;
  if (ruling.kind === "throw") {
    const played = ruling.options[option];
    exposeRemainder(rules, ruling.leader, ruling.cards, played);
    return commitTrick(table, seats, played);
  }
  const direction = ruling.options[option];
  if (direction) rules.direction = direction;
  return { played: [] };
}

function validateFollow<S extends TableSeat>(game: TrickTable<S>, cards: Card[], opening: Play<S>): void {
  const suit = effectiveSuit(opening.cards[0], game.trump);
  const available = game.hands[game.actor].filter((card) => effectiveSuit(card, game.trump) === suit);
  const selected = cards.filter((card) => effectiveSuit(card, game.trump) === suit);
  if (cards.length !== opening.cards.length || selected.length !== Math.min(available.length, opening.cards.length)) {
    throw new InvalidMove("Follow the led suit and play the required number of cards.");
  }
  if (available.length <= opening.cards.length) return;
  const shape = components(opening.cards, game.trump);
  const supplied = followPlan(selected, shape, game.trump);
  const possible = followPlan(available, shape, game.trump);
  if (compareScores(supplied.score, possible.score) < 0) {
    throw new InvalidMove("Follow the led pattern as closely as your hand allows.");
  }
}

function exposedFollow(hand: Card[], opening: Play<TableSeat>, trump: Trump, exposed: Card[]): Card[] {
  const visible = new Set(exposed);
  const prioritize = (cards: Card[]) => [...cards].sort((a, b) => Number(visible.has(b)) - Number(visible.has(a)));
  const suit = effectiveSuit(opening.cards[0], trump);
  const same = prioritize(hand.filter(card => effectiveSuit(card, trump) === suit));
  const count = opening.cards.length;
  if (same.length <= count) {
    const off = prioritize(hand.filter(card => effectiveSuit(card, trump) !== suit));
    return [...same, ...off.slice(0, count - same.length)];
  }

  const shape = components(opening.cards, trump);
  const bestPattern = followPlan(same, shape, trump);
  const pairCount = bestPattern.score.at(-1)!;
  const pairs = pairsIn(same, trump);
  const fill = (forced: Card[]) => [...forced, ...same.filter(card => !forced.includes(card)).slice(0, count - forced.length)];
  const countExposed = (cards: Card[]) => cards.filter(card => visible.has(card)).length;
  let best = fill(bestPattern.cards);
  let bestExposed = countExposed(best);
  const maxExposed = Math.min(count, countExposed(same));
  function search(start: number, left: number, forced: Card[]) {
    if (bestExposed === maxExposed) return;
    if (!left) {
      const candidate = fill(forced);
      const total = countExposed(candidate);
      if (total > bestExposed && compareScores(followPlan(candidate, shape, trump).score, bestPattern.score) === 0) {
        best = candidate;
        bestExposed = total;
      }
      return;
    }
    for (let index = start; index <= pairs.length - left; index++) {
      search(index + 1, left - 1, [...forced, ...pairs[index].cards]);
    }
  }
  search(0, pairCount, []);
  return best;
}

export function trickWinner<S extends TableSeat>(plays: Play<S>[], trump: Trump): S {
  const opening = plays[0];
  const ledSuit = effectiveSuit(opening.cards[0], trump);
  const shape = components(opening.cards, trump);
  let winner = opening.seat;
  let winningSuit = ledSuit;
  let winningParts = shape;
  for (const play of plays.slice(1)) {
    const suit = effectiveSuit(play.cards[0], trump);
    if (suit !== ledSuit && suit !== "trump") continue;
    if (winningSuit === "trump" && suit !== "trump") continue;
    if (!play.cards.every((card) => effectiveSuit(card, trump) === suit)) continue;
    const parts = components(play.cards, trump);
    if (parts.length !== shape.length || parts.some((part, index) => part.pairs !== shape[index].pairs)) continue;
    const allSingles = shape.every((part) => part.pairs === 0);
    const outranks = allSingles ? parts[0].strength > winningParts[0].strength
      : parts.every((part, index) => part.strength > winningParts[index].strength);
    if (suit !== winningSuit || outranks) {
      winner = play.seat;
      winningSuit = suit;
      winningParts = parts;
    }
  }
  return winner;
}

export function cardPoints(card: Card): number {
  if (isJoker(card)) return 0;
  const rank = RANKS[rankIndex(card)];
  return rank === "5" ? 5 : rank === "10" || rank === "K" ? 10 : 0;
}

const sumPoints = (cards: readonly Card[]) => cards.reduce((sum, card) => sum + cardPoints(card), 0);

export function scoreTricks<S extends TableSeat>(trump: Trump, kitty: Card[], previousPoints: number, last: Trick<S>,
  attackingLast: boolean, adjustment = 0): Omit<Result, "finalLevels"> {
  const finalShape = components(last.plays.find((play) => play.seat === last.winner)!.cards, trump);
  const longest = finalShape[0].cards.length;
  const multiplier = longest === 1 ? (finalShape.length === 1 ? 2 : 3) : longest + 2;
  const kittyPoints = attackingLast ? multiplier * sumPoints(kitty) : 0;
  const attackingPoints = previousPoints + kittyPoints + adjustment;
  const winner = attackingPoints >= 80 ? "attackers" : "defenders";
  const levelsGained = winner === "attackers" ? Math.floor((attackingPoints - 80) / 40)
    : attackingPoints <= 0 ? 3 + Math.floor(-attackingPoints / 40) : attackingPoints < 40 ? 2 : 1;
  const jack = trump.level === "J" ? SUITS.indexOf(trump.suit) * 13 + RANKS.indexOf("J") : -1;
  const jackReset = trump.level === "J" && attackingLast && winner === "attackers" &&
    finalShape.some((part) => part.cards.length === longest && part.cards.some((card) => face(card) === jack));
  return { winner, attackingPoints, kittyPoints, levelsGained, jackReset };
}

export function advanceLevel(level: Level, gain: number, winner: Result["winner"], fullMatch: boolean): Level {
  const start = LEVELS.indexOf(level);
  const mandatory = [LEVELS.indexOf("J"), LEVELS.indexOf("A")].find((index) =>
    start < index || (fullMatch && start === index && winner === "attackers"));
  const ceiling = fullMatch ? LEVELS.length - 1 : RANKS.length - 1;
  return LEVELS[Math.min(start + gain, mandatory ?? ceiling)];
}

export function scoreDeal(game: Game, last: Trick): Result {
  const defenders = partnerTeam(game.dealer);
  const attackers = 1 - defenders;
  const adjustment = penaltyAdjustment(game.competition, seat => seat % 2 === defenders);
  const score = scoreTricks(game.trump, game.kitty, game.attackingPoints, last, partnerTeam(last.winner) === attackers, adjustment);
  const finalLevels: [Level, Level] = [...game.levels];
  const advanced = score.winner === "attackers" ? attackers : defenders;
  finalLevels[advanced] = advanceLevel(finalLevels[advanced], score.levelsGained, score.winner, game.ruleset === FULL_RULESET);
  if (score.jackReset) finalLevels[defenders] = "2";
  return { ...score, finalLevels };
}

export function sortedSelection(hand: Card[], selection: Card[]): Card[] {
  if (!selection.length || new Set(selection).size !== selection.length || !selection.every((card) => hand.includes(card))) {
    throw new InvalidMove("Select distinct cards from your hand.");
  }
  return [...selection].sort((a, b) => a - b);
}

// The caller owns a copy of the table. The shared trick rules depend on the seat order, not team membership.
export function playTrick<S extends TableSeat>(table: TrickTable<S>, seats: readonly S[], cards: Card[],
  allied: (seat: S) => boolean = () => false): TrickMove<S> {
  const rules = table.competition;
  const opening = table.trick[0];
  if (rules?.ruling) throw new InvalidMove("The table is waiting for a ruling.");
  if (opening) {
    validateFollow(table, cards, opening);
    const exposed = rules?.exposed[table.actor];
    if (exposed?.length) {
      const required = exposedFollow(table.hands[table.actor], opening, table.trump, exposed);
      if (required.filter(card => exposed.includes(card)).length > cards.filter(card => exposed.includes(card)).length) {
        throw new InvalidMove("Play the exposed penalty cards as soon as they can legally follow.");
      }
    }
    return commitTrick(table, seats, cards);
  }
  if (rules) return enforceLead(table, cards, seats, allied) ?? commitTrick(table, seats, cards);
  return commitTrick(table, seats, resolveLead(table, cards));
}

function commitTrick<S extends TableSeat>(table: TrickTable<S>, seats: readonly S[], played: Card[]): TrickMove<S> {
  const actor = table.actor;
  const rules = table.competition;
  if (rules) rules.exposed[actor] = rules.exposed[actor].filter(card => !played.includes(card));
  table.hands[actor] = table.hands[actor].filter((card) => !played.includes(card));
  table.trick.push({ seat: actor, cards: played });
  if (table.trick.length !== seats.length) {
    table.actor = seats[(actor + 1) % seats.length];
    return { played };
  }
  const winner = trickWinner(table.trick, table.trump);
  const completed = { plays: table.trick, winner, points: sumPoints(table.trick.flatMap((play) => play.cards)) };
  table.actor = winner;
  table.trick = [];
  if (rules?.exposed[winner].length) {
    const hand = table.hands[winner];
    const suits = new Set(hand.map(card => effectiveSuit(card, table.trump)));
    if (suits.size > 1) {
      const exposedSuits = new Set(rules.exposed[winner].map(card => effectiveSuit(card, table.trump)));
      rules.ruling = { kind: "lead", leader: winner, options: [null,
        ...[...exposedSuits].flatMap(suit => [{ suit, require: true }, { suit, require: false }])] };
      table.actor = seats[(winner + 1) % seats.length];
    }
  }
  return { played, completed };
}

export function playCards(current: Game, seat: Seat, selection: Card[]): { game: Game; played: Card[]; failedThrow?: FailedThrow } {
  if (current.phase === "finished" || current.actor !== seat) throw new InvalidMove("This seat has no pending turn.");
  const cards = sortedSelection(current.hands[seat], selection);
  const game = structuredClone(current);
  if (game.phase === "bury") {
    if (cards.length !== 8) throw new InvalidMove("Bury exactly eight cards.");
    game.kitty = cards;
    game.hands[seat] = game.hands[seat].filter((card) => !cards.includes(card));
    game.phase = "play";
    return { game, played: cards };
  }
  const { played, completed, failedThrow } = playTrick(game, SEATS, cards, other => other % 2 === seat % 2);
  if (completed) {
    const { winner, points } = completed;
    if (partnerTeam(winner) !== partnerTeam(game.dealer)) game.attackingPoints += points;
    game.tricks.push(completed);
    if (!game.hands[winner].length) {
      game.result = scoreDeal(game, completed);
      game.phase = "finished";
    }
  }
  return { game, played, ...(failedThrow ? { failedThrow } : {}) };
}

export function houseMove<S extends TableSeat>(game: TrickTable<S> & { phase: Game["phase"] }): Card[] {
  const hand = [...game.hands[game.actor]].sort((a, b) =>
    cardPoints(a) - cardPoints(b) || strength(a, game.trump) - strength(b, game.trump) || a - b);
  if (game.phase === "bury") return hand.slice(0, 8);
  const opening = game.trick[0];
  if (!opening) return [hand.find(card => acceptsDirection(effectiveSuit(card, game.trump), game.competition?.direction))!];
  const exposed = game.competition?.exposed[game.actor];
  if (exposed?.length) return exposedFollow(hand, opening, game.trump, exposed);
  const suit = effectiveSuit(opening.cards[0], game.trump);
  const same = hand.filter((card) => effectiveSuit(card, game.trump) === suit);
  const other = hand.filter((card) => effectiveSuit(card, game.trump) !== suit);
  const count = opening.cards.length;
  if (same.length <= count) return [...same, ...other.slice(0, count - same.length)];
  const { cards } = followPlan(same, components(opening.cards, game.trump), game.trump);
  return [...cards, ...same.filter((card) => !cards.includes(card)).slice(0, count - cards.length)];
}

export function publicView(game: Game) {
  return {
    ruleset: game.ruleset, trump: game.trump, dealer: game.dealer, levels: game.levels,
    actor: game.actor, phase: game.phase, handSizes: game.hands.map((hand) => hand.length),
    trick: game.trick, tricks: game.tricks, attackingPoints: game.competition ? game.result?.attackingPoints ?? game.attackingPoints +
      penaltyAdjustment(game.competition, seat => seat % 2 === game.dealer % 2) : game.attackingPoints,
    ...(game.result ? { result: game.result } : {}),
    ...(game.competition ? { competition: game.competition } : {}),
  };
}

export function seatView(game: Game, seat: Seat) {
  return { ...publicView(game), seat, hand: game.hands[seat].map((id) => ({ id, face: cardFace(id) })) };
}
