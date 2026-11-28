import assert from "node:assert/strict";
import test from "node:test";
import { MAX_PILOT_ACTIONS, PILOT_PROTOCOLS, pilotSchedule, pilotTurn, playPilot, scorePilot, startPilot } from "../src/model-match-benchmark.js";
import type { PilotMode } from "../src/model-match-benchmark.js";

for (const [mode, count] of [["full", 12], ["friends", 5], ["friends-full", 5]] as const satisfies readonly [PilotMode, number][]) {
  test(mode + " pilot replays scored games with all seats rotated", () => {
    const seed = "23".repeat(32);
    const schedule = pilotSchedule(mode, seed, count);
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
    const board = scorePilot({ protocol: PILOT_PROTOCOLS[mode], seed, matches });
    assert.equal(board.mode, mode);
    assert.equal(board.rounds, count);
    assert.ok(board.entries.every(model => model.matches === count));
    assert.equal(board.pilot?.fallbackTurns, 0);
    assert.ok(board.pilot!.decisions > count);
    assert.equal(board.history.at(-1)?.round, count);
    matches[0].picks[0] = -2;
    assert.throws(() => scorePilot({ protocol: PILOT_PROTOCOLS[mode], seed, matches }), /legal shortlist/);
  });
}
