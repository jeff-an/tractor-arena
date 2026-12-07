import assert from "node:assert/strict";
import test from "node:test";
import { cardFace, cardPoints, deal, effectiveSuit, houseMove, playCards, seatView, strength, trickWinner } from "../src/game.js";
import type { TableSeat } from "../src/game.js";
import { applyFriendsAction, chooseFriendsAction, friendsSeatView, newFriendsMatch } from "../src/finding-friends.js";
import type { FriendSeat, FriendsMatch } from "../src/finding-friends.js";
import { modelOptions } from "../src/model-agent.js";
import { applyMatchAction, chooseMatchAction, matchSeatView, newQuickDraw } from "../src/full-match.js";
import type { FullMatch } from "../src/full-match.js";
import type { Game } from "../src/game.js";
import { practiceBotMove } from "../src/practice-bot.js";
import { modelTableContext, tableFacts, trickLog } from "../src/table-facts.js";
import type { FactsView } from "../src/table-facts.js";

type Table = { trump: Parameters<typeof effectiveSuit>[1]; hands: number[][]; kitty: number[];
  trick: { seat: TableSeat; cards: number[] }[] };

// Check every claim the facts make against the hidden hands the engine knows.
function checkClaims(view: FactsView, table: Table, options: { type: string; cards?: number[] }[]) {
  const { trump, hands, kitty, trick } = table;
  const dealer = view.seat === view.dealer;
  const { facts, optionNotes } = tableFacts(view, options, { kitty });
  assert.ok(facts);
  const suit = (card: number) => effectiveSuit(card, trump);
  const elsewhere = hands.flatMap((hand, seat) => seat === view.seat ? [] : hand).concat(dealer ? [] : kitty);
  const twin = (card: number) => (card + 54) % 108;
  const kittyPoints = kitty.reduce((total, card) => total + cardPoints(card), 0);

  const known = facts.kitty as { cards?: string; points?: number; pointsAtMost?: number };
  if (dealer) assert.equal(known.points, kittyPoints, "the dealer's kitty points are exact");
  else assert.ok(known.pointsAtMost! >= kittyPoints, `kitty holds ${kittyPoints}, above the stated maximum ${known.pointsAtMost}`);
  const score = facts.score as { pointsWonBySeat: Record<string, number>; pointsNotYetCaptured: number };
  assert.equal(Object.values(score.pointsWonBySeat).reduce((a, b) => a + b, 0), 200 - score.pointsNotYetCaptured);

  const noPairs = facts.noPairsLeft as Record<string, string[]>;
  for (const [seat, values] of Object.entries(noPairs)) {
    const cards = hands[Number(seat.slice(1))];
    for (const value of values) {
      assert.ok(!cards.some(card => suit(card) === value && cards.includes(twin(card))), `${seat} still holds a ${value} pair`);
    }
  }
  const possible = facts.unseenBySuit as Record<string, { possiblePairs: string }>;
  for (const place of [...hands.filter((_, seat) => seat !== view.seat), ...(dealer ? [] : [kitty])]) {
    for (const card of place.filter(card => card < twin(card) && place.includes(twin(card)))) {
      assert.ok(possible[suit(card)].possiblePairs.split(" ").includes(cardFace(card)), `${cardFace(card)} pair is held but not listed`);
    }
  }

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
  for (let index = 0; index < 80; index++) {
    let game = deal("table-facts:" + index);
    while (game.phase !== "finished") {
      const reference = houseMove(game);
      if (game.phase === "play") {
        const view = seatView(game, game.actor);
        const options = modelOptions(view, { type: "play", cards: reference });
        checkClaims(view, game, options);
      }
      // The practice bot leads pairs and tractors, which exercises the no-pair inference.
      const cards = game.phase === "play" ? practiceBotMove(seatView(game, game.actor), reference) : reference;
      game = playCards(game, game.actor, cards).game;
    }
  }
});

test("table facts hold under competition rules, where failed throws expose cards", () => {
  let exposures = 0;
  for (let index = 0; index < 60; index++) {
    let match: FullMatch = newQuickDraw("table-facts-competition:" + index, true);
    while (!match.result) {
      const view = matchSeatView(match, match.active.actor);
      let action = chooseMatchAction(view);
      if (match.active.phase === "play" && !match.active.competition?.ruling && action.type === "play") {
        const game = match.active as Game;
        checkClaims(seatView(game, game.actor), game, modelOptions(view, action));
        exposures += Number(game.competition?.exposed.some(cards => cards.length) ?? false);
        // On alternate deals, throw a whole side suit at once. Most such throws fail and expose cards.
        const hand = game.hands[game.actor];
        const sideSuits = ["C", "D", "H", "S"].map(value => hand.filter(card => effectiveSuit(card, game.trump) === value));
        const longest = sideSuits.reduce((a, b) => b.length > a.length ? b : a);
        action = !game.trick.length && index % 2 && longest.length >= 3 && longest.length < hand.length ? { type: "play", cards: longest }
          : { type: "play", cards: practiceBotMove(seatView(game, game.actor), action.cards) };
      }
      match = applyMatchAction(match, match.active.actor, action).match;
    }
  }
  assert.ok(exposures > 0, "no failed throw exposed cards, so the competition path went untested");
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
