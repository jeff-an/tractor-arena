import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { advanceDraw, beginDraw, DRAW_MS, drawnHand } from "../src/draw.js";
import { applyFriendsAction, chooseFriendsAction, friendsSeatView, isFriendsView, newFriendsMatch } from "../src/finding-friends.js";
import { applyMatchAction, chooseMatchAction, matchSeatView, newFullMatch, newQuickDraw } from "../src/full-match.js";
import type { Declaration } from "../src/full-match.js";
import { SEATS } from "../src/game.js";
import type { Seat } from "../src/game.js";
import { planTimeout } from "../src/room-state.js";
import type { RoomSnapshot } from "../src/room-state.js";

test("progressive draws expose one card at a time and allow only legal bids on drawn cards", () => {
  const firstCards = [0, 13, 1, 2, 54, 67];
  const deck = [...firstCards, ...Array.from({ length: 108 }, (_, id) => id).filter(id => !firstCards.includes(id))];
  const round: Declaration<Seat> = { phase: "declare", seed: "fixture", deck, level: "2", dealer: 0,
    actor: 0, attempts: 0, remaining: 4, bid: null };
  const start = beginDraw(round, 0);
  assert.deepEqual(drawnHand(start, 0, SEATS), [0]);
  assert.deepEqual(drawnHand(start, 1, SEATS), []);
  assert.throws(() => advanceDraw(start, SEATS, { type: "declare", cards: [0, 54] }), /drawn level card/);
  const opened = advanceDraw(start, SEATS, { type: "declare", cards: [0] }, { elapsedMs: 1111 });
  assert.deepEqual(opened.draw.decisions[0], { seat: 0, drawn: 1, action: "declare", cards: [0], elapsedMs: 1111 });
  assert.deepEqual(drawnHand(opened, 1, SEATS), [13]);
  assert.throws(() => advanceDraw(opened, SEATS, { type: "declare", cards: [13, 67] }), /drawn level card/);
  const later = [1, 2, 3].reduce(state => advanceDraw(state, SEATS, { type: "pass" }), opened);
  assert.deepEqual(drawnHand(later, 0, SEATS), [0, 54]);
  assert.throws(() => advanceDraw(later, SEATS, { type: "declare", cards: [54, 54] }), /drawn level card/);
  assert.deepEqual(advanceDraw(later, SEATS, { type: "declare", cards: [0, 54] }).bid?.cards, [0, 54]);
  const paused = advanceDraw(later, SEATS, { type: "pass" });
  assert.deepEqual(advanceDraw(paused, SEATS, { type: "declare", cards: [13, 67] }).bid?.cards, [13, 67]);
});

test("drawn hands carry into play and the versioned four-player formats reach their intended finish", () => {
  for (const start of [newQuickDraw("draw-quick-fixture"), newFullMatch("draw-full-fixture", true)]) {
    let match = start;
    let turns = 0;
    while (!match.result) {
      assert.ok(++turns < 25_000);
      const { actor } = match.active;
      const view = matchSeatView(match, actor);
      const next = applyMatchAction(match, actor, chooseMatchAction(view)).match;
      if (match.active.phase === "declare" && next.active.phase === "bury") {
        const drawn = SEATS.flatMap(seat => drawnHand(match.active as Declaration, seat, SEATS));
        assert.equal(new Set(drawn).size, 100);
        assert.equal(new Set(next.active.hands.flat()).size, 108);
        const hands = next.active.hands;
        for (const seat of SEATS) assert.deepEqual(hands[seat].slice(0, 25), drawnHand(match.active as Declaration, seat, SEATS));
      }
      match = next;
    }
    assert.equal(match.deals.length === 1, start.ruleset.includes("quick"));
    if (start.ruleset.includes("full")) assert.equal(match.deals.at(-1)?.trump.level, "Joker");
  }
  let friends = newFriendsMatch(true, "friends-draw-full-fixture", true);
  let actions = 0;
  while (!friends.result) {
    assert.ok(++actions < 25_000);
    const { actor } = friends.active;
    friends = applyFriendsAction(friends, actor, chooseFriendsAction(friendsSeatView(friends, actor))).match;
  }
  assert.equal(friends.deals.at(-1)?.trump.level, "Joker");
});

test("four expired draw choices give a disconnected seat to the house", () => {
  const start = newQuickDraw("timeout-fixture");
  const turn = start.active;
  assert.ok(turn.phase === "declare" && turn.draw);
  const now = new Date(2026, 10, 29);
  const room: RoomSnapshot = { id: randomUUID(), status: "playing", version: 7, game: { ...start,
    active: { ...turn, draw: { ...turn.draw, drawn: 13, decisions: [1, 5, 9].map(drawn => ({
      seat: turn.actor, action: "pass", drawn, elapsedMs: DRAW_MS, timedOut: true,
    })) } } }, invite_expires_at: now, ready_id: null, ready_deadline: null, turn_deadline: now, extended: false,
    seats: SEATS.map(seat => ({ slot: seat, game_seat: seat, agent_id: "local-draw-test-" + seat,
      agent_version: null, ready_id: null, token_hash: "", join_id_hash: "", chips: 1, forfeited: false })) };
  const expired = planTimeout(room, now);
  assert.equal(expired?.changedSeat?.game_seat, turn.actor);
  assert.equal(expired?.changedSeat?.forfeited, true);
  assert.deepEqual(expired?.payload.drawTiming, { elapsedMs: DRAW_MS, timedOut: true, forfeited: true });
});
