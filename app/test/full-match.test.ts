import assert from "node:assert/strict";
import test from "node:test";
import { applyMatchAction, chooseMatchAction, matchSeatView, newFullMatch } from "../src/full-match.js";
import { effectiveSuit, faceRank, FULL_RULESET, scoreDeal, SEATS } from "../src/game.js";
import type { Game } from "../src/game.js";

test("four seat-scoped agents play from Two through a defended Joker deal", () => {
  let match = newFullMatch("tractor-full-checkpoint");
  let dealCards: number[] = [];
  let actions = 0;
  assert.deepEqual(match.levels, ["2", "2"]);
  while (!match.result) {
    assert.ok(actions++ < 3000, "full match must finish");
    const seat = match.active.actor;
    const view = matchSeatView(match, seat);
    assert.ok(!("deck" in view) && !("hands" in view) && !("seed" in view) && !("kitty" in view));
    if (view.phase === "declare") assert.equal(view.hand.length, 25);
    const previousDeals = match.deals.length;
    const update = applyMatchAction(match, seat, chooseMatchAction(view));
    dealCards.push(...(update.played ?? []));
    match = update.match;
    if (match.deals.length > previousDeals) {
      assert.deepEqual(dealCards.sort((a, b) => a - b), Array.from({ length: 108 }, (_, index) => index));
      dealCards = [];
    }
  }
  assert.equal(match.deals[0].trump.level, "2");
  const last = match.deals.at(-1)!;
  assert.deepEqual(last.trump, { level: "Joker", suit: null });
  assert.equal(last.result.winner, "defenders");
  assert.equal(match.result.winningTeam, last.dealer % 2);
  assert.deepEqual(match.result.placements.map(({ seat }) => seat), SEATS);
  for (const player of match.result.placements) {
    assert.equal(player.level, match.levels[player.team]);
    assert.equal(player.place, player.team === match.result.winningTeam ? 1 : 3);
  }
});

test("an unclaimed opening dealer redeals without advancing either team", () => {
  let match = newFullMatch("opening-redeal");
  assert.equal(match.active.phase, "declare");
  const opening = match.active;
  for (let i = 0; i < 4; i++) match = applyMatchAction(match, match.active.actor, { type: "pass" }).match;
  assert.equal(match.active.phase, "declare");
  assert.notEqual(match.active.seed, opening.seed);
  assert.equal(match.active.actor, (opening.actor + 1) % 4);
  assert.deepEqual(match.levels, ["2", "2"]);
  assert.equal(match.deals.length, 0);
});

test("Jack-down-to-2 occurs in a full match that still reaches Joker", () => {
  let match = newFullMatch("jack-reset-29");
  let actions = 0;
  while (!match.result) {
    assert.ok(actions++ < 3000, "full match must finish after the reset");
    const seat = match.active.actor;
    match = applyMatchAction(match, seat, chooseMatchAction(matchSeatView(match, seat))).match;
  }
  const reset = match.deals.find((deal) => deal.result.jackReset);
  assert.ok(reset);
  assert.equal(reset.trump.level, "J");
  assert.equal(reset.result.finalLevels[reset.dealer % 2], "2");
  assert.equal(match.deals.at(-1)?.trump.level, "Joker");
});

test("Ace and Joker cannot be passed by an attacking team's level gain", () => {
  const clubKing = 11;
  const last = { winner: 1 as const, plays: [{ seat: 1 as const, cards: [clubKing] }], points: 10 };
  const game: Game = {
    ruleset: FULL_RULESET, seed: "promotion-fixture", trump: { level: "K", suit: "C" }, dealer: 0,
    levels: ["K", "A"], hands: [[], [], [], []], kitty: [], actor: 1,
    phase: "finished", trick: [], tricks: [last], attackingPoints: 200,
  };
  assert.deepEqual(scoreDeal(game, last).finalLevels, ["K", "A"]);
  const defence = { ...last, winner: 0 as const, plays: [{ seat: 0 as const, cards: [clubKing] }] };
  assert.deepEqual(scoreDeal({ ...game, levels: ["A", "Joker"], trump: { level: "A", suit: "C" },
    attackingPoints: 0 }, defence).finalLevels, ["Joker", "Joker"]);
  const joker = { level: "Joker", suit: null } as const;
  assert.equal(effectiveSuit(clubKing, joker), "C");
  assert.equal(effectiveSuit(52, joker), "trump");
  assert.equal(faceRank(52), null);
});
