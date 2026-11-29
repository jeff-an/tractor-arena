import assert from "node:assert/strict";
import test from "node:test";
import { applyMatchAction, chooseMatchAction, matchSeatView, newQuickDraw } from "../src/full-match.js";
import { deal, newCompetition, playCards, publicView, ruleTrick, scoreTricks, SEATS } from "../src/game.js";
import type { Game } from "../src/game.js";
import { TIMED_INFERENCE } from "../src/gateway-model.js";
import { PILOT_PROTOCOLS, pilotSchedule, pilotTurn, replayPilotAction, scorePilot, startPilot } from "../src/model-match-benchmark.js";
import type { PilotRecord } from "../src/model-match-benchmark.js";
import { replayEvents } from "../src/replay.js";
import { planAction, planTimeout, turnMs } from "../src/room-state.js";
import type { RoomSnapshot } from "../src/room-state.js";

function position(partnerCanBeat = false): Game {
  return { ...deal("failed-throw-fixture"), phase: "play", trump: { level: "2", suit: "H" },
    actor: 0, dealer: 0, hands: [[3, 5, 12, 14], [9, 15, 16, 17], [partnerCanBeat ? 8 : 2, 18, 19, 20], [1, 21, 22, 23]],
    competition: newCompetition(SEATS) };
}

test("failed throws charge per beatable component, let the next seat pick, and expose the remainder", () => {
  for (const partner of [false, true]) {
    const round = position(partner);
    const { game, failedThrow, played } = playCards(round, 0, [3, 5, 12]);
    assert.deepEqual(played, []);
    assert.deepEqual(failedThrow, { leader: 0, cards: [3, 5, 12], penalty: 20 });
    assert.equal(publicView(game).attackingPoints, 20);
    assert.deepEqual(game.competition?.ruling?.options, partner ? [[12], [5], [3]] : [[5], [3]]);
    assert.equal(game.actor, 1);
    assert.throws(() => playCards(game, 1, [9]), /waiting for a ruling/);
    const { played: forced } = ruleTrick(game, SEATS, partner ? 1 : 0);
    assert.deepEqual(forced, [5]);
    assert.deepEqual(game.trick, [{ seat: 0, cards: [5] }]);
    assert.deepEqual(game.competition?.exposed[0], [3, 12]);
    assert.equal(game.actor, 1);
    assert.equal(round.competition?.penalties[0], 0);
  }
  const legacy = position();
  delete legacy.competition;
  const old = playCards(legacy, 0, [3, 5, 12]);
  assert.deepEqual(old.played, [3]);
  assert.equal(old.failedThrow, undefined);
  assert.equal(publicView(old.game).attackingPoints, 0);
});

test("exposed cards must follow when legal and the next seat can prohibit their suit on a lead", () => {
  const round = position();
  round.competition!.exposed[0] = [3, 12];
  round.trick = [{ seat: 1, cards: [9] }, { seat: 2, cards: [2] }, { seat: 3, cards: [1] }];
  round.hands[1].shift();
  round.hands[2].shift();
  round.hands[3].shift();
  assert.throws(() => playCards(round, 0, [5]), /exposed penalty cards/);
  const next = playCards(round, 0, [12]).game;
  assert.deepEqual(next.competition?.exposed[0], [3]);
  assert.equal(next.competition?.ruling?.kind, "lead");
  assert.equal(next.actor, 1);
  ruleTrick(next, SEATS, 2);
  assert.equal(next.actor, 0);
  assert.throws(() => playCards(next, 0, [3]), /ruling on which suit/);
  assert.deepEqual(playCards(next, 0, [14]).played, [14]);
  assert.equal(scoreTricks(round.trump, [], 0, next.tricks.at(-1)!, false, -40).levelsGained, 4);
});

test("competition clocks open the 20-second lead, 10-second follow, and timed ruling in the same room", () => {
  const match = { ...newQuickDraw("competition-fixture", true), active: position() };
  const now = new Date(2026, 10, 29);
  const room: RoomSnapshot = { id: "fixture", status: "playing", version: 1, game: match, invite_expires_at: now,
    turn_deadline: new Date(now.getTime() + turnMs(match)), ready_id: null, ready_deadline: null, extended: false,
    seats: SEATS.map(seat => ({ slot: seat, game_seat: seat, agent_id: "fixture-" + seat, agent_version: null,
      ready_id: null, token_hash: "", join_id_hash: "", chips: 1, forfeited: false })) };
  assert.equal(turnMs(match), 20_000);
  assert.throws(() => planAction(room, room.seats[0], { type: "extend", submissionId: "fixture", turnVersion: 1 }, now), /time chip/);
  const thrown = planAction(room, room.seats[0], { type: "play", cards: [3, 5, 12], submissionId: "fixture", turnVersion: 1 }, now);
  const pendingDeadline = thrown.room.turn_deadline!;
  assert.equal(pendingDeadline.getTime() - now.getTime(), 10_000);
  const ruled = planTimeout(thrown.room, pendingDeadline)!;
  assert.equal(ruled.changedSeat, undefined);
  assert.equal(ruled.payload.action, "rule");
  assert.equal(ruled.room.turn_deadline!.getTime() - pendingDeadline.getTime(), 10_000);
  const publicEvents = replayEvents(match, [thrown, ruled].map(update => ({ version: update.room.version,
    recorded_at: now, kind: update.kind, payload: update.payload })));
  assert.ok("failedThrow" in publicEvents[0]);
  assert.ok("action" in publicEvents[1] && "cards" in publicEvents[1]);
  assert.deepEqual(publicEvents[0].failedThrow, { leader: 0, cards: [3, 5, 12], penalty: 20 });
  assert.equal(publicEvents[1].action, "rule");
  assert.deepEqual(publicEvents[1].cards, [3]);
  const later = applyMatchAction(ruled.room.game as typeof match, 1,
    chooseMatchAction(matchSeatView(ruled.room.game as typeof match, 1)));
  assert.deepEqual(later.played, [9]);
});

test("a complete new competition campaign scores on the existing four-player standings", () => {
  const seed = "54".repeat(32);
  const schedule = pilotSchedule("quick", seed, 72);
  const record: PilotRecord = { protocol: PILOT_PROTOCOLS.quick, seed, competition: true, matches: [] };
  for (const round of schedule) {
    let match = startPilot("quick", round.seed, true);
    const picks: number[] = [];
    const turnDurationsMs: number[] = [];
    const measurements = round.models.map(() => ({ cost: 0, ms: 0, turns: 0 }));
    while (!match.result) {
      const { options, reference } = pilotTurn(match, picks.length);
      picks.push(options.indexOf(reference));
      turnDurationsMs.push(1);
      if (options.length > 1) measurements[match.active.actor].turns++;
      match = replayPilotAction(match, reference, 1);
    }
    record.matches.push({ picks, turnDurationsMs, measurements });
  }
  const first = scorePilot(record);
  assert.equal(first.mode, "quick");
  assert.equal(first.rounds, 72);
  let outcomes = 0;
  const appended = scorePilot(record, first, () => outcomes++);
  assert.equal(outcomes, 72);
  assert.equal(appended.rounds, 144);
  assert.deepEqual(appended.history.slice(0, first.history.length), first.history);
  record.matches[0].turnDurationsMs![0] = 15_001;
  assert.throws(() => scorePilot(record), /turn duration/);
});

test("a timed campaign with frequent reference moves stays replayable and fails publication", () => {
  const seed = "7a".repeat(32);
  const schedule = pilotSchedule("quick", seed, 12);
  const slowModel = schedule[0].models[0];
  const record: PilotRecord = { protocol: PILOT_PROTOCOLS.quick, seed, competition: true, inference: TIMED_INFERENCE,
    matches: schedule.map(round => {
      let match = startPilot("quick", round.seed, true);
      const picks: number[] = [];
      const turnDurationsMs: number[] = [];
      const measurements = round.models.map(() => ({ cost: 0, ms: 0, turns: 0 }));
      while (!match.result) {
        const { options, reference } = pilotTurn(match, picks.length);
        const actor = match.active.actor;
        const fallback = options.length > 1 && round.models[actor] === slowModel;
        picks.push(fallback ? -1 : options.indexOf(reference));
        turnDurationsMs.push(1);
        if (options.length > 1 && !fallback) measurements[actor].turns++;
        match = replayPilotAction(match, reference, 1, fallback);
      }
      return { picks, measurements, turnDurationsMs };
    }),
  };
  assert.ok(scorePilot(record).pilot!.fallbackTurns > 0);
  assert.throws(() => scorePilot(record, undefined, undefined, true), /at most 5%/);
  const { inference: _, ...legacy } = record;
  assert.equal(scorePilot(legacy, undefined, undefined, true).rounds, 12);
});
