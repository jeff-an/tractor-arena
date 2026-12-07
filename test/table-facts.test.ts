import assert from "node:assert/strict";
import test from "node:test";
import { cardFace, deal, effectiveSuit, houseMove, playCards, seatView, strength, trickWinner } from "../src/game.js";
import type { TableSeat } from "../src/game.js";
import { applyFriendsAction, chooseFriendsAction, friendsSeatView, newFriendsMatch } from "../src/finding-friends.js";
import type { FriendSeat, FriendsMatch } from "../src/finding-friends.js";
import { modelOptions } from "../src/model-agent.js";
import { modelTableContext, tableFacts, trickLog } from "../src/table-facts.js";
import type { FactsView } from "../src/table-facts.js";

type Table = { trump: Parameters<typeof effectiveSuit>[1]; hands: number[][]; kitty: number[];
  trick: { seat: TableSeat; cards: number[] }[] };

// Check every claim the facts make against the hidden hands the engine knows.
function checkClaims(view: FactsView, table: Table, options: { type: string; cards?: number[] }[]) {
  const { facts, optionNotes } = tableFacts(view, options);
  assert.ok(facts);
  const { trump, hands, kitty, trick } = table;
  const suit = (card: number) => effectiveSuit(card, trump);
  const elsewhere = hands.flatMap((hand, seat) => seat === view.seat ? [] : hand).concat(kitty);

  const voids = facts.confirmedVoids as Record<string, string[]> | undefined;
  for (const [seat, values] of Object.entries(voids ?? {})) {
    for (const value of values) {
      assert.ok(!hands[Number(seat.slice(1))].some(card => suit(card) === value), `${seat} is not void in ${value}`);
    }
  }
  const unseen = facts.unseenBySuit as Record<string, { count: number }> | undefined;
  if (unseen) {
    const total = Object.values(unseen).reduce((sum, { count }) => sum + count, 0);
    const exposed = view.competition?.exposed.flatMap((cards, seat) => seat === view.seat ? [] : cards).length ?? 0;
    assert.equal(total, elsewhere.length - exposed);
  }
  const winners = facts.sureWinners as { singles: string } | undefined;
  for (const face of winners?.singles.split(" ").filter(Boolean) ?? []) {
    const card = hands[view.seat].find(id => cardFace(id) === face)!;
    assert.ok(!elsewhere.some(other => suit(other) === suit(card) && strength(other, trump) > strength(card, trump)),
      `${face} is not a sure winner`);
  }
  const current = facts.currentTrick as { winningSeat: number; winnerCertain?: boolean } | undefined;
  const later = Array.from({ length: hands.length - trick.length - 1 }, (_, offset) => (view.seat + 1 + offset) % hands.length);
  const winning = current && trick.find(play => play.seat === current.winningSeat)!.cards;
  if (current?.winnerCertain && winning?.length === 1) {
    const led = suit(trick[0].cards[0]);
    for (const seat of later.filter(other => !(facts.partnerSeats as number[]).includes(other))) {
      const followsSuit = hands[seat].some(card => suit(card) === led);
      for (const reply of hands[seat].filter(card => !followsSuit || suit(card) === led)) {
        assert.equal(trickWinner([...trick, { seat: seat as TableSeat, cards: [reply] }], trump), current.winningSeat,
          `partner's ${cardFace(winning[0])} was not certain against ${cardFace(reply)}`);
      }
    }
  }
  for (const [index, note] of optionNotes.entries()) {
    const cards = options[index].cards;
    if (!note.certainToWin || !cards || cards.length !== 1) continue;
    const led = suit(trick[0].cards[0]);
    const order = Array.from({ length: hands.length - trick.length - 1 }, (_, offset) => (view.seat + 1 + offset) % hands.length);
    const partners = (facts.partnerSeats as number[]);
    for (const seat of order.filter(other => !partners.includes(other))) {
      const followsSuit = hands[seat].some(card => suit(card) === led);
      for (const reply of hands[seat].filter(card => !followsSuit || suit(card) === led)) {
        const plays: { seat: TableSeat; cards: number[] }[] = [...trick, { seat: view.seat as TableSeat, cards }, { seat: seat as TableSeat, cards: [reply] }];
        assert.equal(trickWinner(plays, trump), view.seat, `${cardFace(cards[0])} was not certain against ${cardFace(reply)}`);
      }
    }
  }
}

test("table facts never contradict the hidden hands in four-player deals", () => {
  for (let index = 0; index < 60; index++) {
    let game = deal("table-facts:" + index);
    while (game.phase !== "finished") {
      const reference = houseMove(game);
      if (game.phase === "play") {
        const view = seatView(game, game.actor);
        const options = modelOptions(view, { type: "play", cards: reference });
        checkClaims(view, game, options);
      }
      game = playCards(game, game.actor, reference).game;
    }
  }
});

test("table facts never contradict the hidden hands in Finding Friends deals", () => {
  for (let index = 0; index < 30; index++) {
    let match: FriendsMatch = newFriendsMatch(false, "table-facts-friends:" + index);
    while (!match.result) {
      const round = match.active;
      const actor = round.actor as FriendSeat;
      const view = friendsSeatView(match, actor);
      const reference = chooseFriendsAction(view);
      if (round.phase === "play" && !("competition" in view && view.competition?.ruling)) {
        checkClaims(view, round as unknown as Table, modelOptions(view, reference));
      }
      match = applyFriendsAction(match, actor, reference).match;
    }
  }
});

test("model context lists every completed trick and annotates play options", () => {
  let game = deal("table-facts-context");
  for (let turn = 0; turn < 4 * 6 + 1; turn++) game = playCards(game, game.actor, houseMove(game)).game;
  const view = seatView(game, game.actor);
  const options = modelOptions(view, { type: "play", cards: houseMove(game) });
  const context = modelTableContext(view, options, option => ({ type: option.type }));
  assert.equal(context.tricks.length, game.tricks.length);
  assert.deepEqual(context.tricks, trickLog(game.tricks));
  assert.match(context.tricks[0], /^1\. s\d: .* -> won by s\d, \d+ pts$/);
  assert.equal(context.options.length, options.length);
  assert.ok(context.options.every(option => "note" in option && typeof (option.note as { points?: unknown }).points === "number"));
  const facts = context.facts as { score: { attackPoints: number; attackNeeds: number }; role: string };
  assert.equal(facts.score.attackPoints, game.attackingPoints);
  assert.equal(facts.score.attackNeeds, Math.max(0, 80 - game.attackingPoints));
  assert.equal(facts.role, game.actor % 2 === game.dealer % 2 ? "defender" : "attacker");
});

test("declaration turns carry no facts or notes", () => {
  const { facts, optionNotes } = tableFacts({ ruleset: "tractor-4p-quick-v2", seat: 0, phase: "declare", hand: [] },
    [{ type: "pass" }]);
  assert.equal(facts, undefined);
  assert.deepEqual(optionNotes, [{}]);
});
