import { cardFace, cardPoints, effectiveSuit, strength, SUITS, trickWinner } from "./game.js";
import type { Competition, Play, TableSeat, Trick, Trump } from "./game.js";

// Card counting and trick bookkeeping that a careful human would track at the table. Everything here is
// derived from the acting seat's own view (its hand plus public play), so it reveals nothing hidden.

type EffectiveSuit = (typeof SUITS)[number] | "trump";
type Friend = { face: string; occurrence: number; seen: number; seat: number | null };
export type FactsView = {
  ruleset: string;
  seat: number;
  phase: string;
  hand: { id: number; face: string }[];
  trump?: Trump;
  dealer?: number;
  trick?: Play<TableSeat>[];
  tricks?: Trick<TableSeat>[];
  attackingPoints?: number;
  defendingSeats?: number[];
  friend?: Friend | null;
  handSizes?: number[];
  competition?: Competition;
};
type Option = { type: string; cards?: number[] };
export type OptionNote = {
  points?: number;
  trumps?: number;
  breaksPairs?: number;
  winsTrickNow?: boolean;
  certainToWin?: boolean;
  noHigherUnseen?: boolean;
  ruffRiskSeats?: number[];
};

const DECK = Array.from({ length: 108 }, (_, card) => card);
const TOTAL_POINTS = 200;
const ATTACK_TARGET = 80;
const twin = (card: number) => (card + 54) % 108;
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const points = (cards: readonly number[]) => sum(cards.map(cardPoints));
const faces = (cards: readonly number[]) => cards.map(cardFace).join(" ");

/** One compact line per completed trick, so a model can read the whole deal without nested JSON. */
export function trickLog(tricks: readonly Trick<TableSeat>[]) {
  return tricks.map(({ plays, winner, points }, index) =>
    `${index + 1}. ` + plays.map(({ seat, cards }) => `s${seat}: ${faces(cards)}`).join(" | ") +
    ` -> won by s${winner}, ${points} pts`);
}

function seatCount(view: FactsView) {
  return view.handSizes?.length ?? (view.ruleset.includes("5p") ? 5 : 4);
}

/** Seats known to be on the actor's side, and whether the sides are settled yet. */
function sides(view: FactsView) {
  const seats = Array.from({ length: seatCount(view) }, (_, seat) => seat);
  const dealer = view.dealer ?? 0;
  if (seats.length === 4) {
    const defenders = seats.filter(seat => seat % 2 === dealer % 2);
    return { settled: true, defenders, attackers: seats.filter(seat => !defenders.includes(seat)) };
  }
  const defenders = view.defendingSeats ?? [dealer];
  const settled = view.friend?.seat != null || view.phase === "finished";
  return { settled, defenders, attackers: settled ? seats.filter(seat => !defenders.includes(seat)) : [] };
}

export function tableFacts(view: FactsView, options: readonly Option[]): { facts?: Record<string, unknown>; optionNotes: OptionNote[] } {
  const trump = view.trump;
  if (!trump || !["bury", "friend", "play"].includes(view.phase)) return { optionNotes: options.map(() => ({})) };
  const suit = (card: number): EffectiveSuit => effectiveSuit(card, trump);
  const rank = (card: number) => strength(card, trump);
  const hand = view.hand.map(card => card.id);
  const held = new Set(hand);
  const tricks = view.tricks ?? [];
  const trick = view.trick ?? [];
  const exposed = (view.competition?.exposed ?? []).flatMap((cards, seat) => seat === view.seat ? [] : cards);
  const played = [...tricks.flatMap(({ plays }) => plays.flatMap(play => play.cards)), ...trick.flatMap(play => play.cards)];
  const known = new Set([...hand, ...played, ...exposed]);
  const unseen = DECK.filter(card => !known.has(card));
  const unseenSet = new Set(unseen);
  const order = (cards: number[]) => [...cards].sort((a, b) => rank(b) - rank(a) || a - b);
  const suits: EffectiveSuit[] = ["trump", ...SUITS.filter(value => trump.suit !== value)];

  // A seat that did not follow the led effective suit has none left; that stays true for the rest of the deal.
  const voids = new Map<number, Set<EffectiveSuit>>();
  for (const plays of [...tricks.map(({ plays }) => plays), trick]) {
    const led = plays[0] && suit(plays[0].cards[0]);
    for (const { seat, cards } of plays.slice(1)) {
      if (cards.some(card => suit(card) !== led)) (voids.get(seat) ?? voids.set(seat, new Set()).get(seat)!).add(led);
    }
  }
  const isVoid = (seat: number, value: EffectiveSuit) => voids.get(seat)?.has(value) ?? false;

  const higherSingleUnseen = (card: number) => unseen.some(other => suit(other) === suit(card) && rank(other) > rank(card));
  const higherPairUnseen = (card: number) => unseen.some(other => suit(other) === suit(card) && rank(other) > rank(card) &&
    unseenSet.has(twin(other)));
  // Each pair component must outrank every pair still out, and each single every single still out.
  const unbeatable = (cards: number[]) => cards.every(card => cards.includes(twin(card)) && twin(card) !== card
    ? !higherPairUnseen(card) : !higherSingleUnseen(card));

  const { settled, defenders, attackers } = sides(view);
  const defending = defenders.includes(view.seat);
  const partners = defending ? defenders.filter(seat => seat !== view.seat)
    : settled ? attackers.filter(seat => seat !== view.seat) : [];
  const opponents = defending ? (settled ? attackers : []) : defenders;

  const bySuit = Object.fromEntries(suits.map(value => {
    const cards = order(hand.filter(card => suit(card) === value));
    const pairs = cards.filter(card => held.has(twin(card)) && card < twin(card));
    return [value, { cards: faces(cards), count: cards.length, pairs: faces(pairs), points: points(cards) }];
  }).filter(([, entry]) => (entry as { count: number }).count > 0));

  const unseenBySuit = Object.fromEntries(suits.map(value => {
    const cards = order(unseen.filter(card => suit(card) === value));
    const top = [...new Set(cards.slice(0, 4).map(cardFace))];
    return [value, { count: cards.length, points: points(cards), highest: top.join(" ") }];
  }));
  const bossSingles = order(hand.filter(card => !higherSingleUnseen(card)));
  const bossPairs = order(hand.filter(card => held.has(twin(card)) && card < twin(card) && !higherPairUnseen(card)));

  const capturedByAll = sum(tricks.map(({ points }) => points));
  const attack = view.attackingPoints ?? 0;
  const facts: Record<string, unknown> = {
    role: defending ? "defender" : settled ? "attacker" : "attacker unless you are the called friend",
    partnerSeats: partners,
    opponentSeats: opponents,
    ...(settled ? {} : { friendStatus: friendStatus(view, hand) }),
    score: { attackPoints: attack, attackNeeds: Math.max(0, ATTACK_TARGET - attack),
      pointsNotYetCaptured: TOTAL_POINTS - capturedByAll, pointsInYourHand: points(hand) },
    handBySuit: bySuit,
  };
  const total = seatCount(view);
  const later = Array.from({ length: Math.max(0, total - trick.length - 1) }, (_, offset) => (view.seat + 1 + offset) % total);
  // Whether a play now winning the trick stays ahead of every opponent who has yet to play after the actor.
  // A side-suit winner is safe only from seats known to hold no trumps: any other seat may be void in the led suit.
  function staysAhead(cards: number[]) {
    const threats = later.filter(seat => !partners.includes(seat));
    const value = suit(cards[0]);
    if (!threats.length) return true;
    return cards.length <= 2 && cards.every(card => suit(card) === value) && unbeatable(cards) &&
      (value === "trump" || threats.every(seat => isVoid(seat, "trump")));
  }
  if (view.phase === "play") {
    Object.assign(facts, {
      unseenBySuit,
      unseenNote: "Unseen cards are in other hands or buried in the kitty.",
      confirmedVoids: Object.fromEntries([...voids].sort(([a], [b]) => a - b).map(([seat, values]) => ["s" + seat, [...values]])),
      sureWinners: { singles: faces(bossSingles.filter(card => !bossPairs.includes(card) && !bossPairs.includes(twin(card)))),
        pairs: faces(bossPairs) },
    });
    if (trick.length) {
      const winner = trickWinner(trick, trump);
      const winnerIs = partners.includes(winner) ? "partner" : opponents.includes(winner) ? "opponent" : "unknown side";
      const winning = trick.find(play => play.seat === winner)!.cards;
      facts.currentTrick = { ledSuit: suit(trick[0].cards[0]), winningSeat: winner, winnerIs,
        ...(winnerIs === "partner" ? { winnerCertain: staysAhead(winning) } : {}),
        points: points(trick.flatMap(play => play.cards)), seatsStillToPlay: later };
    }
  }

  const optionNotes = options.map((option): OptionNote => {
    if (view.phase !== "play" || option.type !== "play" || !option.cards?.length) return {};
    const cards = option.cards;
    const note: OptionNote = { points: points(cards), trumps: cards.filter(card => suit(card) === "trump").length,
      breaksPairs: cards.filter(card => held.has(twin(card)) && !cards.includes(twin(card))).length };
    const value = suit(cards[0]);
    if (!trick.length) {
      note.noHigherUnseen = unbeatable(cards);
      if (value !== "trump") {
        const risk = (settled ? opponents : Array.from({ length: seatCount(view) }, (_, seat) => seat).filter(seat => seat !== view.seat))
          .filter(seat => isVoid(seat, value) && !isVoid(seat, "trump"));
        if (risk.length) note.ruffRiskSeats = risk;
      }
      return note;
    }
    const wins = trickWinner([...trick, { seat: view.seat as TableSeat, cards }], trump) === view.seat;
    note.winsTrickNow = wins;
    if (wins && staysAhead(cards)) note.certainToWin = true;
    return note;
  });
  return { facts, optionNotes };
}

type Described = Record<string, unknown>;

/** Trick history, facts and option notes for a model observation. Replaces a truncated recentTricks list. */
export function modelTableContext<T extends Option>(view: FactsView, options: readonly T[], describe: (option: T) => Described) {
  const { facts, optionNotes } = tableFacts(view, options);
  return {
    tricks: trickLog(view.tricks ?? []),
    ...(facts ? { facts } : {}),
    options: options.map((option, index) => {
      const note = Object.fromEntries(Object.entries(optionNotes[index]).filter(([, value]) => value !== undefined));
      return Object.keys(note).length ? { ...describe(option), note } : describe(option);
    }),
  };
}

function friendStatus(view: FactsView, hand: number[]) {
  const friend = view.friend;
  if (!friend) return "The dealer has not called a friend yet.";
  const copies = hand.filter(card => cardFace(card) === friend.face).length;
  const ordinal = friend.occurrence === 1 ? "first" : "second";
  return `Called: the ${ordinal} ${friend.face} played. ${friend.seen} copy(ies) played so far. You hold ${copies}.`;
}
