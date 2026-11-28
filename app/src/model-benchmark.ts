import { createHash } from "node:crypto";
import { cardFace, deal, houseMove, playCards, randomSource, SEATS, seatView, shuffled } from "./game.js";
import type { Game } from "./game.js";
import { modelOptions } from "./model-agent.js";
import { BENCHMARK_MODELS, BENCHMARK_VERSION } from "./gateway-model.js";
import { ratingChanges, START_RATING } from "./rating.js";

export type BenchmarkRound = {
  seed: string;
  models: string[];
  actions: number[][];
  decisions: number[];
  retries: number;
  cost: number;
};
export type BenchmarkRecord = { protocol: string; seed: string; rounds: BenchmarkRound[] };

export function schedule(seed: string, blocks: number) {
  const next = randomSource(seed + ":initial-order");
  const [a, b, c, d] = shuffled(BENCHMARK_MODELS.map(model => model.id), next);
  const matchups = [[a, b, c, d], [a, c, b, d], [a, b, d, c]];
  return Array.from({ length: blocks }, (_, block) => {
    const deck = createHash("sha256").update(seed + ":deck:" + block).digest("hex");
    const seats = matchups[block % 3];
    return SEATS.map(rotation => ({ seed: deck, models: SEATS.map(seat => seats[(seat + rotation) % 4]) }));
  }).flat();
}

export function choices(game: Game) {
  const legal = modelOptions(seatView(game, game.actor), { type: "play", cards: houseMove(game) })
    .flatMap(action => action.type === "play" ? [action.cards] : []);
  const seed = game.seed + ":choices:" + game.phase + ":" + game.actor + ":" + game.tricks.length + ":" + game.trick.length;
  return shuffled(legal, randomSource(seed));
}

export function observation(game: Game, options: number[][]) {
  const play = (item: Game["trick"][number]) => ({ seat: item.seat, cards: item.cards.map(cardFace) });
  return { phase: game.phase, seat: game.actor, dealer: game.dealer, trump: game.trump,
    hand: game.hands[game.actor].map(cardFace).sort(), handSizes: game.hands.map(hand => hand.length),
    attackingPoints: game.attackingPoints, trick: game.trick.map(play), tricks: game.tricks.map(trick => ({
      plays: trick.plays.map(play), winner: trick.winner, points: trick.points,
    })), options: options.map(cards => cards.map(cardFace).sort()) };
}

export type ModelBoard = {
  mode: "quick";
  rounds: number;
  entries: { modelId: string; name: string; lab: string; rating: number; matches: number; wins: number; rank: number }[];
  history: { round: number; ratings: Record<string, number> }[];
};

export function scoreBenchmark(record: BenchmarkRecord, previous?: ModelBoard): ModelBoard & { cost: number } {
  if (!record || record.protocol !== BENCHMARK_VERSION || !/^[a-f0-9]{64}$/.test(record.seed) ||
      !Array.isArray(record.rounds) || record.rounds.length < 12 || record.rounds.length > 144 || record.rounds.length % 12 !== 0) {
    throw new Error("Expected complete balanced blocks for the current benchmark protocol.");
  }
  const expected = schedule(record.seed, record.rounds.length / 4);
  const ratings = new Map<string, number>(BENCHMARK_MODELS.map(model => [model.id, START_RATING]));
  const wins = new Map<string, number>();
  for (const entry of previous?.entries ?? []) {
    ratings.set(entry.modelId, Math.round(entry.rating * 100));
    wins.set(entry.modelId, entry.wins);
  }
  const roundsBefore = previous?.rounds ?? 0;
  let cost = 0;
  const point = (round: number) => ({ round, ratings: Object.fromEntries([...ratings].map(([id, rating]) => [id, rating / 100])) });
  const history = previous ? [...previous.history] : [point(0)];
  for (const [index, round] of record.rounds.entries()) {
    const pair = expected[index];
    if (!round || round.seed !== pair.seed || JSON.stringify(round.models) !== JSON.stringify(pair.models) ||
        !Array.isArray(round.actions) || round.actions.length < 1 || round.actions.length > 101 ||
        !Number.isSafeInteger(round.retries) || round.retries < 0 || !Number.isFinite(round.cost) || round.cost < 0) {
      throw new Error("Unexpected benchmark round.");
    }
    let game = deal(round.seed);
    const decisions = [0, 0, 0, 0];
    for (const cards of round.actions) {
      if (game.phase === "finished") throw new Error("Benchmark contains actions after the round.");
      const options = choices(game);
      if (!options.some(option => JSON.stringify(option) === JSON.stringify(cards))) throw new Error("Move is outside the benchmark shortlist.");
      if (options.length > 1) decisions[game.actor]++;
      game = playCards(game, game.actor, cards).game;
    }
    if (!game.result || JSON.stringify(decisions) !== JSON.stringify(round.decisions) || decisions.some(count => count === 0)) {
      throw new Error("Benchmark round is incomplete.");
    }
    const winner = game.result.winner === "defenders" ? game.dealer % 2 : 1 - game.dealer % 2;
    const players = round.models.map((id, seat) => ({ id, place: seat % 2 === winner ? 1 : 3, forfeited: false }));
    for (const { id, place, after } of ratingChanges(players, ratings)) {
      ratings.set(id, after);
      wins.set(id, (wins.get(id) ?? 0) + Number(place === 1));
    }
    cost += round.cost;
    history.push(point(roundsBefore + index + 1));
  }
  const entries = BENCHMARK_MODELS.map(({ id, name, lab }) => ({ modelId: id, name, lab,
    rating: ratings.get(id)! / 100, matches: roundsBefore + record.rounds.length, wins: wins.get(id)! }))
    .sort((a, b) => b.rating - a.rating || a.name.localeCompare(b.name))
    .map((entry, _, list) => ({ ...entry, rank: list.findIndex(other => other.rating === entry.rating) + 1 }));
  return { mode: "quick", rounds: roundsBefore + record.rounds.length, entries, history, cost };
}
