import assert from "node:assert/strict";
import test from "node:test";
import { applyFriendsAction, chooseFriendsAction, friendsSeatView, newFriendsMatch } from "../src/finding-friends.js";
import { applyMatchAction, chooseMatchAction, matchSeatView, newFullMatch } from "../src/full-match.js";
import { deal, houseMove, playCards, seatView } from "../src/game.js";
import { ModelAgent, modelOptions } from "../src/model-agent.js";

test("model shortlists contain legal moves throughout four- and five-seat deals", () => {
  let quick = deal("model-options-quick");
  let full = newFullMatch("model-options-full");
  let friends = newFriendsMatch(false, "model-options-friends");
  const phases = new Set<string>();
  while (quick.phase !== "finished") {
    const view = seatView(quick, quick.actor);
    const reference = { type: "play" as const, cards: houseMove(quick) };
    const options = modelOptions(view, reference);
    for (const option of options) {
      assert.equal(option.type, "play");
      playCards(quick, quick.actor, option.cards);
    }
    quick = playCards(quick, quick.actor, reference.cards).game;
  }
  while (!full.deals.length) {
    const view = matchSeatView(full, full.active.actor);
    phases.add(view.phase);
    const reference = chooseMatchAction(view);
    for (const option of modelOptions(view, reference)) {
      assert.notEqual(option.type, "call-friend");
      if (option.type !== "call-friend") applyMatchAction(full, full.active.actor, option);
    }
    full = applyMatchAction(full, full.active.actor, reference).match;
  }
  while (!friends.result) {
    const view = friendsSeatView(friends, friends.active.actor);
    phases.add(view.phase);
    const reference = chooseFriendsAction(view);
    for (const option of modelOptions(view, reference)) applyFriendsAction(friends, friends.active.actor, option);
    friends = applyFriendsAction(friends, friends.active.actor, reference).match;
  }
  assert.deepEqual([...phases].sort(), ["bury", "declare", "friend", "play"]);
});

test("runner applies a model-selected move and falls back if the provider returns a bad index", async (t) => {
  const game = deal("model-response");
  const view = seatView(game, game.actor);
  const reference = { type: "play" as const, cards: houseMove(game) };
  const options = modelOptions(view, reference);
  assert.ok(options.length > 1);
  let option = 1;
  const mock = t.mock.method(globalThis, "fetch", async (url: string, params: RequestInit) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    const payload = JSON.parse(String(params.body));
    const { position, hand } = JSON.parse(payload.input);
    assert.equal(payload.store, false);
    assert.deepEqual(hand, view.hand.map(card => card.face));
    for (const key of ["seed", "hands", "kitty", "deck"]) assert.ok(!(key in position));
    return Response.json({ status: "completed", output: [
      { content: [{ type: "output_text", text: JSON.stringify({ option }) }] },
    ] });
  });
  const model = new ModelAgent("local-model-test", "fixture-key");
  assert.deepEqual(await model.choose(view, reference, Date.now() + 30_000), options[1]);
  option = 1000;
  assert.deepEqual(await model.choose(view, reference, Date.now() + 30_000), reference);
  assert.deepEqual(await model.choose(view, reference, Date.now()), reference);
  assert.equal(mock.mock.callCount(), 2);
  assert.deepEqual(model.stats(), { model: "local-model-test", modelMoves: 1, forcedMoves: 0, fallbackMoves: 2, differentMoves: 1,
    inputTokens: 0, cachedInputTokens: 0 });
});
