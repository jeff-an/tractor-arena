import assert from "node:assert/strict";
import test from "node:test";
import { deal, playCards } from "../src/game.js";
import { BENCHMARK_MODELS, BENCHMARK_RULES, BENCHMARK_VERSION, gatewayChoice } from "../src/gateway-model.js";
import { choices, observation, schedule, scoreBenchmark } from "../src/model-benchmark.js";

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

  const championData = rounds.map(round => {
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
  const record = { seed, protocol: BENCHMARK_VERSION, rounds: championData };
  const board = scoreBenchmark(record);
  assert.equal(board.rounds, 12);
  assert.equal(board.history.length, 13);
  assert.ok(board.entries.every(entry => entry.matches === 12));
  assert.equal(board.entries.reduce((sum, entry) => sum + entry.wins, 0), 24);
  assert.equal(scoreBenchmark(record, board).history.at(-1)?.round, 24);
  record.rounds[0].actions.pop();
  assert.throws(() => scoreBenchmark(record), /incomplete/);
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
  }
  assert.deepEqual(requests, Array(4).fill(requests[0]));
});
