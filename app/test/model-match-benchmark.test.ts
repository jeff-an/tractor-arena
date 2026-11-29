import assert from "node:assert/strict";
import test from "node:test";
import { VARIANT_BENCHMARK_MODELS } from "../src/gateway-model.js";
import { FRIENDS_BALANCED_PROTOCOL, FRIENDS_CLAUDE_PROTOCOL, FRIENDS_CROSSOVER_PROTOCOL, FRIENDS_FRONTIER_PROTOCOL, MAX_PILOT_ACTIONS, PILOT_PROTOCOLS,
  pilotSchedule, pilotTurn, playPilot, scorePilot, startPilot } from "../src/model-match-benchmark.js";
import type { PilotMode } from "../src/model-match-benchmark.js";

for (const [mode, count, protocol] of [
  ["full", 12, PILOT_PROTOCOLS.full],
  ["friends", 5, PILOT_PROTOCOLS.friends],
  ["friends-full", 5, PILOT_PROTOCOLS["friends-full"]],
  ["friends", 5, FRIENDS_CLAUDE_PROTOCOL],
  ["friends", 15, FRIENDS_CROSSOVER_PROTOCOL],
  ["friends", 15, FRIENDS_BALANCED_PROTOCOL],
] as const satisfies readonly [PilotMode, number, string][]) {
  test(protocol + " replays scored games with all seats rotated", () => {
    const seed = "23".repeat(32);
    const schedule = pilotSchedule(mode, seed, count, protocol);
    const numSeats = schedule[0].models.length;
    for (let start = 0; start < schedule.length; start += numSeats) {
      const rotation = schedule.slice(start, start + numSeats);
      for (const model of rotation[0].models) {
        const seats = rotation.map(game => game.models.indexOf(model));
        assert.ok(seats.every(seat => seat >= 0));
        assert.equal(new Set(seats).size, numSeats);
      }
    }
    if (mode === "full") {
      for (const model of schedule[0].models) {
        assert.equal(new Set(schedule.map(game => game.models[(game.models.indexOf(model) + 2) % 4])).size, 3);
      }
    }
    const matches = schedule.map(game => {
      let match = startPilot(mode, game.seed);
      const picks: number[] = [];
      const measurements = game.models.map(() => ({ cost: 0, ms: 0, turns: 0 }));
      while (!match.result) {
        assert.ok(picks.length < MAX_PILOT_ACTIONS);
        const { options, reference } = pilotTurn(match, picks.length);
        picks.push(options.indexOf(reference));
        if (options.length > 1) measurements[match.active.actor].turns++;
        match = playPilot(match, reference);
      }
      assert.equal(match.deals.length === 1, mode === "friends");
      return { picks, measurements };
    });
    const board = scorePilot({ protocol, seed, matches });
    assert.equal(board.mode, mode);
    assert.equal(board.rounds, count);
    assert.ok(board.entries.every(model => model.matches === schedule.filter(game => game.models.includes(model.modelId)).length));
    assert.equal(board.pilot?.fallbackTurns, 0);
    assert.ok(board.pilot!.decisions > count);
    assert.equal(board.history.at(-1)?.round, count);
    if (protocol === FRIENDS_CLAUDE_PROTOCOL) {
      assert.equal(board.entries.filter(model => model.lab === "Anthropic").length, 2);
    }
    if (protocol === FRIENDS_CROSSOVER_PROTOCOL) {
      assert.equal(board.entries.length, 7);
      for (const id of ["anthropic/claude-fable-5.2", "openai/gpt-6-luna"]) {
        assert.equal(board.entries.find(model => model.modelId === id)?.matches, count);
      }
    }
    if (protocol === FRIENDS_BALANCED_PROTOCOL) {
      const matches = Object.fromEntries(board.entries.map(entry => [entry.modelId, entry.matches]));
      assert.deepEqual(matches, {
        "anthropic/claude-fable-5.2": 15, "anthropic/claude-opus-5.5": 15, "google/gemini-4-hydrogen": 15,
        "openai/gpt-6.2-astra": 10, "openai/gpt-6-luna": 10, "openai/gpt-6.2-sol": 5, "google/gemini-4-carbon": 5,
      });
    }
    matches[0].picks[0] = -2;
    assert.throws(() => scorePilot({ protocol, seed, matches }), /legal shortlist/);
  });
}

test("short competition campaigns rotate all seats and include the full frontier roster", () => {
  for (const [mode, count, protocol] of [
    ["quick", 12, PILOT_PROTOCOLS.quick], ["friends", 15, FRIENDS_FRONTIER_PROTOCOL],
  ] as const) {
    for (const byte of ["23", "48", "91"]) {
      const schedule = pilotSchedule(mode, byte.repeat(32), count, protocol);
      const seatCount = schedule[0].models.length;
      assert.equal(schedule.length, count);
      assert.equal(new Set(schedule.map(game => game.seed)).size, 3);
      assert.deepEqual(new Set(schedule.flatMap(game => game.models)), new Set(VARIANT_BENCHMARK_MODELS.map(model => model.id)));
      for (let start = 0; start < count; start += seatCount) {
        const rotations = schedule.slice(start, start + seatCount);
        for (const model of rotations[0].models) {
          const seats = rotations.map(game => game.models.indexOf(model));
          assert.ok(seats.every(seat => seat >= 0));
          assert.equal(new Set(seats).size, seatCount);
        }
      }
    }
  }
});
