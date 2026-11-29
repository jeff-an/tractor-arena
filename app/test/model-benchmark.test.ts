import assert from "node:assert/strict";
import test from "node:test";
import { deal, playCards } from "../src/game.js";
import { BENCHMARK_MODELS, BENCHMARK_RULES, BENCHMARK_VERSION, EXPANDED_BENCHMARK_MODELS, EXPANDED_BENCHMARK_VERSION,
  VARIANT_BENCHMARK_MODELS, VARIANT_BENCHMARK_VERSION, gatewayChoice } from "../src/gateway-model.js";
import type { BenchmarkOutcome, BenchmarkRecord } from "../src/model-benchmark.js";
import { choices, observation, refitBenchmarkRatings, schedule, scoreBenchmark } from "../src/model-benchmark.js";

test("model benchmark balances seats and partners, and scores only complete replayable rounds", () => {
  const seed = "a".repeat(64);
  const rounds = schedule(seed, 3);
  assert.equal(new Set(rounds.map(round => round.seed)).size, 3);
  for (const model of BENCHMARK_MODELS) {
    const seats = rounds.map(round => round.models.indexOf(model.id));
    for (let seat = 0; seat < 4; seat++) assert.equal(seats.filter(value => value === seat).length, 3);
    const partners = new Set(rounds.map((round, index) => round.models[(seats[index] + 2) % 4]));
    assert.equal(partners.size, 3);
  }

  const record = replayFixture(seed, BENCHMARK_VERSION, rounds);
  const board = scoreBenchmark(record);
  assert.equal(board.rounds, 12);
  assert.equal(board.history.length, 13);
  assert.ok(board.entries.every(entry => entry.matches === 12));
  assert.equal(board.entries.reduce((sum, entry) => sum + entry.wins, 0), 24);
  assert.equal(scoreBenchmark(record, board).history.at(-1)?.round, 24);
  record.rounds[0].actions.pop();
  assert.throws(() => scoreBenchmark(record), /incomplete/);
});

function replayFixture(seed: string, protocol: string, rounds: ReturnType<typeof schedule>): BenchmarkRecord {
  const fixture = rounds.map(round => {
    const decisions = [0, 0, 0, 0];
    const actions = [];
    let game = deal(round.seed);
    while (game.phase !== "finished") {
      const options = choices(game);
      if (options.length > 1) decisions[game.actor]++;
      actions.push(options[0]);
      game = playCards(game, game.actor, options[0]).game;
    }
    return { ...round, actions, decisions, cost: 0, retries: 0 };
  });
  return { seed, protocol, rounds: fixture };
}

test("the team refit uses one outcome per round and seeds the next Elo update", () => {
  const seed = "f".repeat(64);
  const record = replayFixture(seed, BENCHMARK_VERSION, schedule(seed, 3));
  const outcomes: BenchmarkOutcome[] = [];
  const board = scoreBenchmark(record, undefined, outcome => outcomes.push(outcome));
  assert.throws(() => refitBenchmarkRatings(board, outcomes.slice(1)), /one outcome per archived round/);
  const refitted = refitBenchmarkRatings(board, outcomes);
  assert.deepEqual(refitted, refitBenchmarkRatings(board, [...outcomes].reverse()));
  assert.deepEqual(refitted.history.slice(0, -1), board.history.slice(0, -1));
  assert.equal(refitted.rounds, board.rounds);
  for (const entry of refitted.entries) {
    const original = board.entries.find(item => item.modelId === entry.modelId)!;
    assert.equal(entry.matches, original.matches);
    assert.equal(entry.wins, original.wins);
    assert.equal(refitted.history.at(-1)?.ratings[entry.modelId], entry.rating);
  }

  const models = BENCHMARK_MODELS.map(item => item.id);
  const unanimous = refitBenchmarkRatings(board, Array.from({ length: board.rounds }, () => ({ models, winningParity: 0 })));
  assert.deepEqual(unanimous.entries.map(entry => entry.rank), [1, 1, 3, 3]);
  assert.ok(unanimous.entries[0].rating > 1500 && unanimous.entries.at(-1)!.rating < 1500);
  assert.equal(unanimous.entries.reduce((sum, entry) => sum + entry.rating, 0), 6000);

  const next = scoreBenchmark(record, refitted);
  assert.equal(next.rounds, 24);
  assert.deepEqual(next.history.slice(0, refitted.history.length), refitted.history);
  assert.notDeepEqual(next.entries, scoreBenchmark(record, board).entries);
  assert.equal(next.ratingRefit, undefined);
});

test("expanded campaigns rotate all seats and balance every teammate pair", () => {
  const seed = "b".repeat(64);
  const rounds = schedule(seed, 15, EXPANDED_BENCHMARK_VERSION);
  assert.equal(rounds.length, 60);
  assert.equal(new Set(rounds.map(round => round.seed)).size, 15);
  for (const model of EXPANDED_BENCHMARK_MODELS) {
    const played = rounds.filter(round => round.models.includes(model.id));
    assert.equal(played.length, 40);
    for (let seat = 0; seat < 4; seat++) assert.equal(played.filter(round => round.models[seat] === model.id).length, 10);
    for (const other of EXPANDED_BENCHMARK_MODELS.filter(other => other.id !== model.id)) {
      assert.equal(played.filter(round => round.models[(round.models.indexOf(model.id) + 2) % 4] === other.id).length, 8);
      assert.equal(played.filter(round => round.models.includes(other.id)).length, 24);
    }
  }
  const earlierSeed = "c".repeat(64);
  const earlier = scoreBenchmark(replayFixture(earlierSeed, BENCHMARK_VERSION, schedule(earlierSeed, 3)));
  const expanded = replayFixture(seed, EXPANDED_BENCHMARK_VERSION, rounds);
  for (const round of expanded.rounds) {
    round.cost = 0.01;
    round.measurements = round.models.map((_, seat) => ({ cost: (seat + 1) / 1000, ms: 1000 + seat }));
  }
  const board = scoreBenchmark(expanded, earlier);
  assert.equal(board.rounds, 72);
  assert.equal(board.history.length, 73);
  assert.deepEqual(board.history.slice(0, 13), earlier.history);
  assert.equal(board.entries.length, 6);
  for (const entry of board.entries) {
    assert.equal(entry.matches, earlier.entries.some(old => old.modelId === entry.modelId) ? 52 : 40);
    const measurements = board.performance![entry.modelId];
    assert.equal(measurements.length, 40);
    assert.equal(measurements.filter(sample => sample.cost === 0.003).length, 10);
  }
  const first = expanded.rounds[0];
  first.turnDurationsMs = first.actions.map(() => 2_000);
  assert.equal(scoreBenchmark(expanded, earlier).rounds, 72);
  first.turnDurationsMs[0] = 60_000;
  assert.throws(() => scoreBenchmark(expanded, earlier), /turn timing/);
  first.turnDurationsMs[0] = 2_000;
  first.measurements![0]!.ms = -1;
  assert.throws(() => scoreBenchmark(expanded, earlier), /measurements/);
  assert.equal(board.entries.reduce((sum, entry) => sum + entry.wins, 0), 144);
});

test("variant campaigns run every partnership and preserve historical ratings under separate variant IDs", () => {
  const seed = "d".repeat(64);
  const rounds = schedule(seed, 18, VARIANT_BENCHMARK_VERSION);
  assert.equal(rounds.length, 72);
  assert.equal(new Set(rounds.map(round => round.seed)).size, 18);
  for (const model of VARIANT_BENCHMARK_MODELS) {
    const played = rounds.filter(round => round.models.includes(model.id));
    assert.equal(played.length, 32);
    for (let seat = 0; seat < 4; seat++) assert.equal(played.filter(round => round.models[seat] === model.id).length, 8);
    for (const other of VARIANT_BENCHMARK_MODELS.filter(other => other.id !== model.id)) {
      assert.equal(played.filter(round => round.models[(round.models.indexOf(model.id) + 2) % 4] === other.id).length, 4);
      assert.ok(played.filter(round => round.models.includes(other.id)).length >= 8);
    }
  }
  const earlierSeed = "e".repeat(64);
  const earlier = scoreBenchmark(replayFixture(earlierSeed, EXPANDED_BENCHMARK_VERSION,
    schedule(earlierSeed, 15, EXPANDED_BENCHMARK_VERSION)));
  const board = scoreBenchmark(replayFixture(seed, VARIANT_BENCHMARK_VERSION, rounds), earlier);
  assert.deepEqual(board.history.slice(0, earlier.history.length), earlier.history);
  assert.equal(board.entries.find(model => model.modelId === "openai/gpt-6-luna")?.matches, 72);
  assert.equal(board.entries.find(model => model.modelId === "openai/gpt-6-luna@high")?.matches, 32);
  assert.throws(() => scoreBenchmark(replayFixture(earlierSeed, EXPANDED_BENCHMARK_VERSION,
    schedule(earlierSeed, 15, EXPANDED_BENCHMARK_VERSION)), board), /existing field/);
});

test("gateway requests expose only one seat and use the same rules and limits for each model", async t => {
  const game = deal("gateway-position");
  const position = observation(game, choices(game));
  assert.deepEqual(Object.keys(position).sort(), [
    "attackingPoints", "dealer", "hand", "handSizes", "options", "phase", "seat", "trick", "tricks", "trump",
  ]);
  const requests: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://ai-gateway.vercel.sh/v1/chat/completions");
    const { model, ...request } = JSON.parse(String(init.body));
    requests.push(request);
    return Response.json({ model, choices: [{ finish_reason: "stop", message: { content: '{"option":1}' } }],
      usage: { cost: 0.01 } });
  });
  for (const model of BENCHMARK_MODELS) {
    const result = await gatewayChoice(model.id, "fixture-key", BENCHMARK_RULES, position, new AbortController().signal);
    assert.equal(result.index, 1);
    assert.equal(result.cost, 0.01);
    assert.equal(result.metered, true);
  }
  assert.equal(requests[0].reasoning_effort, "low");
  assert.deepEqual(requests, BENCHMARK_MODELS.map(model => model.lab === "Google"
    ? { ...requests[0], providerOptions: { gateway: { caching: "auto", order: ["vertex", "google"] } } }
    : requests[0]));
  await gatewayChoice("openai/gpt-6-luna", "fixture-key", BENCHMARK_RULES, position, new AbortController().signal, "high");
  assert.deepEqual(requests[4], { ...requests[0], reasoning_effort: "high" });
});
