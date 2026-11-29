import assert from "node:assert/strict";
import test from "node:test";
import { FRIENDS_CLAUDE_PROTOCOL, MAX_PILOT_ACTIONS, PILOT_PROTOCOLS, pilotSchedule, pilotTurn, playPilot, scorePilot, startPilot } from "../src/model-match-benchmark.js";
import type { PilotMode } from "../src/model-match-benchmark.js";

for (const [mode, count, protocol] of [
  ["full", 12, PILOT_PROTOCOLS.full],
  ["friends", 5, PILOT_PROTOCOLS.friends],
  ["friends-full", 5, PILOT_PROTOCOLS["friends-full"]],
  ["friends", 5, FRIENDS_CLAUDE_PROTOCOL],
] as const satisfies readonly [PilotMode, number, string][]) {
  test(protocol + " replays scored games with all seats rotated", () => {
    const seed = "23".repeat(32);
    const schedule = pilotSchedule(mode, seed, count, protocol);
    for (const model of schedule[0].models) {
      const seats = schedule.map(game => game.models.indexOf(model));
      assert.equal(new Set(seats).size, schedule[0].models.length);
      if (mode === "full") {
        assert.equal(new Set(schedule.map((game, index) => game.models[(seats[index] + 2) % 4])).size, 3);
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
    assert.ok(board.entries.every(model => model.matches === count));
    assert.equal(board.pilot?.fallbackTurns, 0);
    assert.ok(board.pilot!.decisions > count);
    assert.equal(board.history.at(-1)?.round, count);
    if (protocol === FRIENDS_CLAUDE_PROTOCOL) {
      assert.equal(board.entries.filter(model => model.lab === "Anthropic").length, 2);
    }
    matches[0].picks[0] = -2;
    assert.throws(() => scorePilot({ protocol, seed, matches }), /legal shortlist/);
  });
}
