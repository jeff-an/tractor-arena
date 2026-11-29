import assert from "node:assert/strict";
import test from "node:test";
import { cardFace, deal, effectiveSuit, houseMove, playCards, RANKS, scoreDeal, seatView, SUITS, trickWinner } from "../src/game.js";
import type { Game, Rank, Suit } from "../src/game.js";
import { replayEvents } from "../src/replay.js";

const card = (rank: Rank, suit: Suit, copy = 0) => SUITS.indexOf(suit) * 13 + RANKS.indexOf(rank) + copy * 54;
const pair = (rank: Rank, suit: Suit) => [card(rank, suit), card(rank, suit, 1)];

function fixture(hands: number[][]): Game {
  return { ...deal("fixture", "9"), hands, phase: "play", actor: 0, dealer: 0, trump: { level: "9", suit: "H" } };
}

test("a seeded deal completes deterministically and conserves every card", () => {
  function run() {
    let game = deal("check-4p");
    for (let moves = 0; moves < 101 && game.phase !== "finished"; moves++) {
      game = playCards(game, game.actor, houseMove(game)).game;
    }
    assert.equal(game.phase, "finished");
    const cards = [...game.kitty, ...game.tricks.flatMap(({ plays }) => plays.flatMap((play) => play.cards))];
    assert.deepEqual(cards.sort((a, b) => a - b), Array.from({ length: 108 }, (_, i) => i));
    assert.equal(game.tricks.reduce((points, trick) => points + trick.points, 0) +
      game.kitty.filter((id) => cardFace(id).startsWith("5")).length * 5 +
      game.kitty.filter((id) => /^(10|K)/.test(cardFace(id))).length * 10, 200);
    return game;
  }
  assert.deepEqual(run(), run());
});

test("seat views omit other hands and the seed", () => {
  const game = deal("private", "J");
  const view = seatView(game, 1);
  assert.deepEqual(view.hand.map((c) => c.id), game.hands[1]);
  assert.ok(!("hands" in view) && !("seed" in view) && !("kitty" in view));
  assert.equal(effectiveSuit(card("J", "S"), game.trump), "trump");
});

test("a beatable component reduces a throw and returns its other cards", () => {
  const high = card("A", "S");
  const low = pair("Q", "S");
  const game = fixture([[high, ...low], pair("K", "S"), [card("2", "S")], [card("4", "S")]]);
  const move = playCards(game, 0, [high, ...low]);
  assert.deepEqual(move.played, low);
  assert.deepEqual(move.game.hands[0], [high]);
  assert.deepEqual(game.hands[0], [high, ...low]);
  const [event] = replayEvents(game, [{ version: 10, recorded_at: new Date(0), kind: "played",
    payload: { state: move.game, requested: [high, ...low], played: move.played } }]);
  assert.ok("cards" in event);
  assert.deepEqual(event.cards, low);
});

test("a highest-compound throw remains whole and a short follower exhausts the suit", () => {
  const high = card("A", "S");
  const leaders = [high, ...pair("K", "S")];
  const spade = card("2", "S");
  const off = [card("3", "C"), card("4", "C"), card("6", "C")];
  const game = fixture([leaders, [spade, ...off], [card("5", "S")], [card("8", "S")]]);
  const lead = playCards(game, 0, leaders);
  assert.equal(lead.played.length, 3);
  assert.throws(() => playCards(lead.game, 1, off), /led suit/);
  assert.doesNotThrow(() => playCards(lead.game, 1, [spade, ...off.slice(0, 2)]));
});

test("a tractor jumps the trump level and requires a tractor when available", () => {
  const lead = [...pair("8", "S"), ...pair("10", "S")];
  const follow = [...pair("Q", "S"), ...pair("K", "S")];
  const singles = [card("2", "S"), card("3", "S")];
  const game = fixture([lead, [...follow, ...singles], [card("A", "S")], [card("4", "S")]]);
  const state = playCards(game, 0, lead).game;
  assert.throws(() => playCards(state, 1, [...pair("Q", "S"), ...singles]), /led pattern/);
  assert.deepEqual(houseMove(state).sort((a, b) => a - b), follow.sort((a, b) => a - b));
  assert.equal(trickWinner([{ seat: 0, cards: lead }, { seat: 1, cards: follow }], game.trump), 1);
});

test("Jack-down-to-2 requires a suited Jack in a qualifying last trick", () => {
  const game: Game = { ...fixture([[], [], [], []]), levels: ["J", "8"],
    trump: { level: "J", suit: "H" }, attackingPoints: 80 };
  const last = { plays: [{ seat: 1 as const, cards: [card("J", "H")] }], winner: 1 as const, points: 0 };
  assert.equal(scoreDeal(game, last).jackReset, true);
  assert.deepEqual(scoreDeal(game, last).finalLevels, ["2", "8"]);
  assert.equal(scoreDeal({ ...game, attackingPoints: 75 }, last).jackReset, false);
  assert.equal(scoreDeal(game, { ...last, plays: [{ seat: 1, cards: [card("J", "C")] }] }).jackReset, false);
});

test("the two-deck competition kitty multiplier is six for a two-pair tractor", () => {
  const game = { ...fixture([[], [], [], []]), kitty: [card("K", "C")], attackingPoints: 20 };
  const last = { plays: [{ seat: 1 as const, cards: [...pair("J", "H"), ...pair("Q", "H")] }],
    winner: 1 as const, points: 0 };
  assert.equal(scoreDeal(game, last).kittyPoints, 60);
  assert.equal(scoreDeal(game, last).attackingPoints, 80);
});
