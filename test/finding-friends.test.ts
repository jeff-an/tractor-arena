import assert from "node:assert/strict";
import test from "node:test";
import { applyFriendsAction, chooseFriendsAction, FRIENDS_SEATS, friendsPublicView, friendsSeatView, newFriendsMatch } from "../src/finding-friends.js";
import type { FriendSeat, FriendsMatch } from "../src/finding-friends.js";

test("the second copy recruits the player after the trick and removes their earlier points from the attack", () => {
  let match = newFriendsMatch(false, "friend-transfer");
  assert.ok(match.active.phase !== "declare");
  match.active = { ...match.active, actor: 0, dealer: 0, trump: { level: "2", suit: "H" }, phase: "friend",
    hands: [[40, 45], [43, 46], [41, 97], [42, 48], [47, 44]], pointsBySeat: [0, 0, 45, 0, 0] };
  assert.throws(() => applyFriendsAction(match, 0, { type: "call-friend", face: "AH", occurrence: 1 }), /non-trump/);
  assert.throws(() => applyFriendsAction(match, 4, { type: "call-friend", face: "6S", occurrence: 2 }), /no pending turn/);
  match = applyFriendsAction(match, 0, { type: "call-friend", face: "6S", occurrence: 2 }).match;
  const move = (seat: FriendSeat, card: number) => { match = applyFriendsAction(match, seat, { type: "play", cards: [card] }).match; };
  for (const [seat, card] of [40, 43, 41, 42, 47].entries()) move(FRIENDS_SEATS[seat], card);
  const first = friendsPublicView(match);
  assert.ok(first.phase === "play");
  assert.deepEqual(first.friend, { face: "6S", occurrence: 2, seen: 1, seat: null });
  assert.equal(first.attackingPoints, 60);
  move(4, 44);
  move(0, 45);
  move(1, 46);
  move(2, 97);
  const revealingTrick = friendsPublicView(match);
  assert.ok(revealingTrick.phase === "play");
  assert.deepEqual(revealingTrick.defendingSeats, [0]);
  move(3, 48);
  const resolved = friendsPublicView(match);
  assert.ok(resolved.phase === "finished");
  assert.deepEqual(resolved.defendingSeats, [0, 2]);
  assert.deepEqual(resolved.friend, { face: "6S", occurrence: 2, seen: 2, seat: 2 });
  assert.equal(resolved.attackingPoints, 15);
  assert.deepEqual(resolved.matchResult?.winningSeats, [0, 2]);
});

test("Jack-down-to-2 resets both current defenders and leaves other seats' levels independent", () => {
  const base = newFriendsMatch(false, "friend-jack-reset");
  assert.ok(base.active.phase !== "declare");
  const match: FriendsMatch = { ...base, levels: ["J", "A", "9", "8", "7"], active: {
    ...base.active, actor: 4, dealer: 0, trump: { level: "J", suit: "H" }, phase: "play", pointsBySeat: [0, 80, 0, 0, 0],
    friend: { face: "AS", occurrence: 1, seen: 1, seat: 2 }, hands: [[], [], [], [], [35]],
    trick: [27, 28, 29, 30].map((card, index) => ({ seat: FRIENDS_SEATS[index], cards: [card] })),
  } };
  const finished = applyFriendsAction(match, 4, { type: "play", cards: [35] }).match;
  assert.equal(finished.deals[0].result.jackReset, true);
  assert.deepEqual(finished.levels, ["2", "A", "2", "8", "7"]);
  assert.deepEqual(finished.result?.winningSeats, [1, 3, 4]);
});

test("five seat-scoped references complete a match through a defended Joker deal", () => {
  let match = newFriendsMatch(true, "friends-joker");
  assert.deepEqual(match.levels, ["2", "2", "2", "2", "2"]);
  assert.equal(friendsSeatView(match, 4).hand.length, 20);
  assert.ok(!("hand" in friendsPublicView(match)) && !("deck" in friendsPublicView(match)));
  let called = 0;
  for (let turn = 0; !match.result && turn < 10_000; turn++) {
    const actor = match.active.actor;
    const observation = friendsSeatView(match, actor);
    const action = chooseFriendsAction(observation);
    if (action.type === "call-friend") called++;
    match = applyFriendsAction(match, actor, action).match;
  }
  assert.ok(match.result);
  assert.ok(match.result.placements.length === 5 && called === match.deals.length);
  const last = match.deals.at(-1)!;
  assert.equal(last.trump.level, "Joker");
  assert.equal(last.result.winner, "defenders");
  assert.ok(match.result.winningSeats.includes(last.dealer));
  assert.ok(match.result.winningSeats.every((seat) => match.levels[seat] === "Joker"));
});
