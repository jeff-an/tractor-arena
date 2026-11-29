import { createHash } from "node:crypto";
import { cardFace, deal, houseMove, playCards, randomSource, SEATS, seatView, shuffled } from "./game.js";
import type { Game } from "./game.js";
import { modelOptions } from "./model-agent.js";
import { BENCHMARK_VERSION, EXPANDED_BENCHMARK_VERSION, VARIANT_BENCHMARK_VERSION, benchmarkModels } from "./gateway-model.js";
import { TURN_MS } from "./room-state.js";
import type { RoomMode } from "./room-state.js";
import { ratingChanges, START_RATING } from "./rating.js";

type PerformanceSample = { cost: number; ms: number };

export type BenchmarkRound = {
  seed: string;
  models: string[];
  actions: number[][];
  decisions: number[];
  retries: number;
  cost: number;
  measurements?: (PerformanceSample | null)[];
  turnDurationsMs?: number[];
};
export type BenchmarkRecord = { protocol: string; seed: string; rounds: BenchmarkRound[]; appendModelTurns?: true };

export function validCampaign(protocol: string, rounds: number): boolean {
  const blockSize = { [BENCHMARK_VERSION]: 12, [EXPANDED_BENCHMARK_VERSION]: 60,
    [VARIANT_BENCHMARK_VERSION]: 72 }[protocol] ?? 0;
  return blockSize > 0 && Number.isSafeInteger(rounds) && rounds >= blockSize && rounds <= 144 && rounds % blockSize === 0;
}

const arrangements = <T>([a, b, c, d]: T[]) => [[a, b, c, d], [a, c, b, d], [a, b, d, c]];

function expandedMatchups(models: string[], next: (size: number) => number): string[][] {
  // Every group of four plays four rotations. Each pair partners in two
  // groups and opposes each other in the other four shared groups.
  const groups = models.flatMap((one, a) => models.slice(a + 1).flatMap((two, offset) => {
    const b = a + 1 + offset;
    return models.slice(b + 1).flatMap((three, offset) =>
      models.slice(b + 2 + offset).map(four => [one, two, three, four]));
  }));
  const candidates = shuffled(groups, next).map(group => shuffled(arrangements(group), next));
  const count = new Map<string, number>();
  const pair = (one: string, two: string) => [one, two].sort().join("|");
  const schedule: string[][] = [];
  function choose(block: number): boolean {
    if (block === candidates.length) return true;
    for (const lineup of candidates[block]) {
      const pairs = [pair(lineup[0], lineup[2]), pair(lineup[1], lineup[3])];
      if (pairs.some(key => (count.get(key) ?? 0) >= 2)) continue;
      for (const key of pairs) count.set(key, (count.get(key) ?? 0) + 1);
      schedule.push(lineup);
      if (choose(block + 1)) return true;
      schedule.pop();
      for (const key of pairs) count.set(key, count.get(key)! - 1);
    }
    return false;
  }
  if (!choose(0)) throw new Error("Could not schedule balanced partnerships.");
  return schedule;
}

function variantMatchups(models: string[], next: (size: number) => number): string[][] {
  // Opposite seats in these templates span the four cyclic distances on nine
  // indices. Translating both lineups gives every pair one partnership.
  const templates = [[0, 1, 2, 4], [0, 1, 5, 2]];
  return shuffled(templates.flatMap(template => models.map((_, offset) =>
    template.map(index => models[(index + offset) % models.length]))), next);
}

export function schedule(seed: string, blocks: number, protocol = BENCHMARK_VERSION) {
  const next = randomSource(seed + ":initial-order");
  const models = shuffled(benchmarkModels(protocol).map(model => model.id), next);
  const matchups = protocol === VARIANT_BENCHMARK_VERSION ? variantMatchups(models, next)
    : protocol === EXPANDED_BENCHMARK_VERSION ? expandedMatchups(models, next) : arrangements(models);
  return Array.from({ length: blocks }, (_, block) => {
    const deck = createHash("sha256").update(seed + ":deck:" + block).digest("hex");
    const seats = matchups[block % matchups.length];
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
  mode: RoomMode;
  rounds: number;
  entries: { modelId: string; name: string; lab: string; rating: number; matches: number; wins: number; rank: number }[];
  history: { round: number; ratings: Record<string, number> }[];
  performance?: Record<string, (PerformanceSample & { turns?: number })[]>;
  ratingRefit?: "team-logistic-v1";
  pilot?: { decisions: number; fallbackTurns: number };
};

export type BenchmarkOutcome = { models: string[]; winningParity: number };

export function rankEntries(entries: Omit<ModelBoard["entries"][number], "rank">[]): ModelBoard["entries"] {
  return entries.sort((a, b) => b.rating - a.rating || a.name.localeCompare(b.name))
    .map((entry, _, list) => ({ ...entry, rank: list.findIndex(other => other.rating === entry.rating) + 1 }));
}

export function refitBenchmarkRatings(board: ModelBoard, outcomes: BenchmarkOutcome[]): ModelBoard {
  if (outcomes.length !== board.rounds) throw new Error("The refit requires one outcome per archived round.");
  const indices = new Map(board.entries.map((entry, index) => [entry.modelId, index]));
  const lineups = outcomes.map(({ models, winningParity }) => models.map((id, seat) => {
    const index = indices.get(id);
    if (index === undefined) throw new Error("Archived outcome contains a model missing from the leaderboard.");
    return { index, weight: seat % 2 === winningParity ? 0.5 : -0.5 };
  }));
  // Fit one Bernoulli observation per round on the difference of team averages.
  // A 200 Elo standard deviation around 1500 keeps sparse histories from taking extreme values.
  const scale = 400 / Math.log(10);
  const precision = (scale / 200) ** 2;
  const step = 1 / (precision + lineups.length / 4);
  let strengths = board.entries.map(() => 0);
  for (let iteration = 0; iteration < 10_000; iteration++) {
    const gradient = strengths.map(strength => -precision * strength);
    for (const lineup of lineups) {
      const margin = lineup.reduce((sum, { index, weight }) => sum + weight * strengths[index], 0);
      const residual = 1 / (1 + Math.exp(margin));
      for (const { index, weight } of lineup) gradient[index] += weight * residual;
    }
    if (gradient.every(value => Math.abs(value) < 1e-8)) {
      const entries = rankEntries(board.entries.map((entry, index) => ({
        ...entry, rating: Math.round(START_RATING + 100 * scale * strengths[index]) / 100,
      })));
      const ratings = Object.fromEntries(entries.map(entry => [entry.modelId, entry.rating]));
      return { ...board, entries, ratingRefit: "team-logistic-v1",
        history: [...board.history.slice(0, -1), { round: board.rounds, ratings }] };
    }
    strengths = strengths.map((strength, index) => strength + step * gradient[index]);
  }
  throw new Error("The benchmark rating refit did not converge.");
}

export function scoreBenchmark(record: BenchmarkRecord, previous?: ModelBoard,
  onOutcome?: (outcome: BenchmarkOutcome) => void): ModelBoard & { cost: number } {
  if (!record || !/^[a-f0-9]{64}$/.test(record.seed) ||
      !Array.isArray(record.rounds) || !validCampaign(record.protocol, record.rounds.length)) {
    throw new Error("Expected complete balanced blocks for the current benchmark protocol.");
  }
  const expected = schedule(record.seed, record.rounds.length / 4, record.protocol);
  const catalogue = benchmarkModels(record.protocol);
  const ratings = new Map<string, number>();
  const wins = new Map<string, number>();
  const matches = new Map<string, number>();
  for (const entry of previous?.entries ?? []) {
    ratings.set(entry.modelId, Math.round(entry.rating * 100));
    wins.set(entry.modelId, entry.wins);
    matches.set(entry.modelId, entry.matches);
  }
  const roundsBefore = previous?.rounds ?? 0;
  let cost = 0;
  const performance = new Map(Object.entries(previous?.performance ?? {}).map(([id, samples]) => [id, [...samples]]));
  const point = (round: number) => ({ round, ratings: Object.fromEntries([...ratings].map(([id, rating]) => [id, rating / 100])) });
  if (previous?.entries.some(entry => !catalogue.some(model => model.id === entry.modelId))) {
    throw new Error("Campaign protocol does not contain the existing field.");
  }
  const history = previous ? [...previous.history] : [{
    round: 0, ratings: Object.fromEntries(catalogue.map(model => [model.id, START_RATING / 100])),
  }];
  for (const [index, round] of record.rounds.entries()) {
    const pair = expected[index];
    if (!round || round.seed !== pair.seed || JSON.stringify(round.models) !== JSON.stringify(pair.models) ||
        !Array.isArray(round.actions) || round.actions.length < 1 || round.actions.length > 101 ||
        !Number.isSafeInteger(round.retries) || round.retries < 0 || !Number.isFinite(round.cost) || round.cost < 0) {
      throw new Error("Unexpected benchmark round.");
    }
    if (round.turnDurationsMs !== undefined && (!Array.isArray(round.turnDurationsMs) ||
      round.turnDurationsMs.length !== round.actions.length || round.turnDurationsMs.some(ms =>
        !Number.isFinite(ms) || ms < 0 || ms >= TURN_MS))) {
      throw new Error("Benchmark turn timing must be complete and under 60 seconds per move.");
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
    onOutcome?.({ models: round.models, winningParity: winner });
    const players = round.models.map((id, seat) => ({ id, place: seat % 2 === winner ? 1 : 3, forfeited: false }));
    for (const { id, place, after } of ratingChanges(players, ratings)) {
      ratings.set(id, after);
      wins.set(id, (wins.get(id) ?? 0) + Number(place === 1));
      matches.set(id, (matches.get(id) ?? 0) + 1);
    }
    if (round.measurements) {
      if (round.measurements.length !== round.models.length || round.measurements.some(sample => sample !== null &&
        (!Number.isFinite(sample.cost) || sample.cost < 0 || !Number.isFinite(sample.ms) || sample.ms <= 0))) {
        throw new Error("Unexpected benchmark measurements.");
      }
      const sum = round.measurements.reduce((total, sample) => total + (sample?.cost ?? 0), 0);
      if (sum - round.cost > 0.000001) throw new Error("Benchmark measurements exceed the round cost.");
      for (const [seat, sample] of round.measurements.entries()) {
        if (!sample) continue;
        const id = round.models[seat];
        const samples = performance.get(id) ?? [];
        samples.push({ ...sample, turns: decisions[seat] });
        performance.set(id, samples);
      }
    }
    cost += round.cost;
    history.push(point(roundsBefore + index + 1));
  }
  const entries = rankEntries(catalogue.map(({ id, name, lab }) => ({ modelId: id, name, lab,
    rating: ratings.get(id)! / 100, matches: matches.get(id)!, wins: wins.get(id)! })));
  return { mode: "quick", rounds: roundsBefore + record.rounds.length, entries, history,
    ...(performance.size ? { performance: Object.fromEntries(performance) } : {}), cost };
}
