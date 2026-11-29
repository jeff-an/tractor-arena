import { cardPoints, effectiveSuit, SEATS, strength, trickWinner } from "./game.js";
import type { seatView } from "./game.js";
import { modelOptions } from "./model-agent.js";

type View = ReturnType<typeof seatView>;
const DECK = Array.from({ length: 108 }, (_, card) => card);
const twin = (card: number) => (card + 54) % 108;
const points = (cards: number[]) => cards.reduce((total, card) => total + cardPoints(card), 0);

export function practiceBotMove(view: View, reference: number[]): number[] {
  const { trump, trick, seat, tricks } = view;
  const hand = view.hand.map(card => card.id);
  const suit = (card: number) => effectiveSuit(card, trump);
  const rank = (card: number) => strength(card, trump);
  const reserve = (card: number) => rank(card) * 0.35 + (suit(card) === "trump" ? 4 : 0);
  const breakPairs = (cards: number[]) => cards.filter(card => hand.includes(twin(card)) && !cards.includes(twin(card))).length;

  if (view.phase === "bury") {
    const sorted = [...hand].sort((a, b) =>
      (reserve(a) * 2 + Number(hand.includes(twin(a))) * 5 + cardPoints(a) / 4) -
      (reserve(b) * 2 + Number(hand.includes(twin(b))) * 5 + cardPoints(b) / 4));
    const sideSuits = new Set(hand.map(suit).filter(value => value !== "trump"));
    const candidates = [sorted.slice(0, 8)];
    for (const value of sideSuits) {
      const same = sorted.filter(card => suit(card) === value);
      if (same.length <= 8) candidates.push([...same, ...sorted.filter(card => suit(card) !== value)].slice(0, 8));
    }
    return best(candidates, cards => {
      const voids = [...sideSuits].filter(value => hand.every(card => suit(card) !== value || cards.includes(card))).length;
      return voids * 9 - cards.reduce((total, card) => total + reserve(card) * 2, 0) - breakPairs(cards) * 5 - points(cards) / 4;
    });
  }

  const seen = new Set([...hand, ...tricks.flatMap(trick => trick.plays.flatMap(play => play.cards)),
    ...trick.flatMap(play => play.cards)]);
  const unseen = DECK.filter(card => !seen.has(card));
  const voidIn = new Set(tricks.flatMap(({ plays }) => plays.slice(1)
    .filter(play => play.cards.some(card => suit(card) !== suit(plays[0].cards[0])))
    .map(play => `${play.seat}:${suit(plays[0].cards[0])}`)));
  const onTeam = (other: number) => seat % 2 === other % 2;
  const ahead = (cards: number[], ledSuit = suit(cards[0])) => {
    const value = suit(cards[0]);
    const weakest = Math.min(...cards.map(rank));
    const threats = unseen.filter(card => suit(card) === value && rank(card) > weakest &&
      (cards.length === 1 || !seen.has(twin(card)))).length;
    return threats === 0 || (value === "trump" && ledSuit !== "trump" && threats <= 2);
  };
  const options = modelOptions(view, { type: "play", cards: reference }).flatMap(option => option.type === "play" ? [option.cards] : []);
  const current = trick.length ? trickWinner(trick, trump) : seat;
  const last = trick.length === SEATS.length - 1;
  const closing = hand.length === (trick[0]?.cards.length ?? 0);
  const pot = trick.reduce((total, play) => total + points(play.cards), 0);
  return best(options, cards => {
    const value = suit(cards[0]);
    const cost = cards.reduce((total, card) => total + reserve(card), 0) + breakPairs(cards) * 4;
    const ownPoints = points(cards);
    if (!trick.length) {
      const risky = value !== "trump" && SEATS.some(other => !onTeam(other) && voidIn.has(`${other}:${value}`) && !voidIn.has(`${other}:trump`));
      const strong = ahead(cards) && !risky;
      return (strong ? 9 + cards.length * 3 + ownPoints * 0.5 : -ownPoints * 0.7) - cost;
    }

    const plays = [...trick, { seat, cards }];
    const winner = trickWinner(plays, trump);
    if (!onTeam(winner)) return -cost - ownPoints * 0.7;
    const winningCards = plays.find(play => play.seat === winner)!.cards;
    const safe = last || ahead(winningCards, suit(trick[0].cards[0]));
    const gain = 5 + pot * 0.65 + Number(closing) * 20;
    const canFeed = safe || closing;
    return (safe ? gain : gain * 0.45) + (canFeed ? ownPoints * 0.8 : -ownPoints * 0.45) - cost -
      Number(onTeam(current) && winner === seat) * 5;
  });
}

function best(options: number[][], score: (cards: number[]) => number): number[] {
  let choice = options[0];
  let choiceScore = score(choice);
  for (const cards of options.slice(1)) {
    const value = score(cards);
    if (value > choiceScore) {
      choice = cards;
      choiceScore = value;
    }
  }
  return choice;
}
