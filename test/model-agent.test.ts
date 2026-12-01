import assert from "node:assert/strict";
import test from "node:test";
import { applyFriendsAction, chooseFriendsAction, friendsSeatView, newFriendsMatch } from "../src/finding-friends.js";
import { applyMatchAction, chooseMatchAction, matchSeatView, newFullMatch } from "../src/full-match.js";
import { deal, houseMove, playCards, seatView } from "../src/game.js";
import { COMPACT_TIMED_INFERENCE, gatewayChoice, gatewayPrompt, serializeObservation, timedGatewayModel,
  TIMED_INFERENCE } from "../src/gateway-model.js";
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

test("both observation shapes put the shared draw history ahead of turn-specific fields", () => {
  const decision = { seat: 1 as const, drawn: 3, elapsedMs: 919, action: "pass" as const };
  const position = { phase: "draw", draw: { drawn: 3, decisions: [decision] } };
  const flat = serializeObservation({ ...position, options: ["pass"] });
  const nested = serializeObservation({ position, options: ["pass"] });
  const drawHistory = { columns: ["seat", "drawn", "elapsedMs", "action", "cards", "timedOut"],
    rows: [[1, 3, 919, "pass", [], false]] };
  assert.ok(flat.startsWith(JSON.stringify({ drawHistory }).slice(0, -1)));
  assert.ok(nested.startsWith(JSON.stringify({ drawHistory }).slice(0, -1)));
  assert.deepEqual(JSON.parse(flat), { drawHistory, phase: "draw", options: ["pass"], draw: { drawn: 3 } });
  assert.deepEqual(JSON.parse(nested), { drawHistory, position: { phase: "draw", draw: { drawn: 3 } }, options: ["pass"] });
  const finished = serializeObservation({ phase: "play", drawDecisions: [decision], options: ["play"] });
  assert.ok(finished.startsWith(JSON.stringify({ drawHistory }).slice(0, -1)));
});

test("Gemini prefers Vertex and keeps affinity within a table while other models share stable rules", async (t) => {
  const requests: { affinity: string | null; payload: { model: string;
    providerOptions: { gateway: { order?: string[] } } } }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const payload = JSON.parse(String(init.body));
    requests.push({ affinity: new Headers(init.headers).get("x-session-affinity"), payload });
    return Response.json({ model: payload.model, usage: { cost: 0.01, prompt_tokens: 6_000,
      prompt_tokens_details: { cached_tokens: 4_200 } }, choices: [{ finish_reason: "stop", message: { content: '{"option":0}' } }] });
  });
  const signal = new AbortController().signal;
  const ask = (model: string, table: string, choice: string) =>
    gatewayChoice(model, "fixture-key", "Play Tractor.", { options: [choice] }, signal, "low", table);
  const gemini = "google/gemini-4-neon";
  const answer = await ask(gemini, "private-table-a", "pass");
  await ask(gemini, "private-table-a", "another-pass");
  await ask(gemini, "private-table-b", "pass");
  await ask("anthropic/claude-fable-5.2", "private-table-a", "pass");
  await ask("anthropic/claude-fable-5.2", "private-table-b", "another-pass");
  assert.equal(answer.cachedInputTokens, 4_200);
  assert.deepEqual(requests[0].payload.providerOptions.gateway.order, ["vertex", "google"]);
  assert.match(requests[0].affinity!, /^tractor-[a-f0-9]{32}$/);
  assert.equal(requests[0].affinity, requests[1].affinity);
  assert.notEqual(requests[0].affinity, requests[2].affinity);
  assert.equal(requests[3].payload.providerOptions.gateway.order, undefined);
  assert.equal(requests[3].affinity, requests[4].affinity);
});

test("timed turns use the requested model family and keep Luna High's effort", async (t) => {
  let served = "openai/gpt-6-luna";
  const mock = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    assert.ok(body.messages[0].content.includes("choose immediately"));
    assert.equal(body.reasoning_effort, undefined);
    return Response.json({ model: served, choices: [{ finish_reason: "stop", message: { content: '{"option":0}' } }] });
  });
  const signal = new AbortController().signal;
  const request = (model: string, effort: "low" | "high") =>
    gatewayChoice(timedGatewayModel(model, effort), "fixture-key", "Play Tractor.", { options: ["play"] },
      signal, effort, "table", TIMED_INFERENCE);
  assert.equal((await request("openai/gpt-6-luna", "high")).index, 0);
  const sent = (index: number) => JSON.parse(String(mock.mock.calls[index].arguments[1]?.body));
  assert.equal(sent(0).model, "openai/gpt-6-luna-fast");
  assert.equal(sent(0).reasoning.effort, "high");
  served = "anthropic/claude-fable-5.2";
  assert.equal((await request(served, "low")).index, 0);
  assert.equal(sent(1).model, "anthropic/claude-fable-5.2-fast");
  served = "google/gemini-4-carbon";
  assert.equal((await request(served, "low")).index, 0);
  assert.equal(sent(2).reasoning.effort, "minimal");
  assert.equal(sent(2).reasoning.exclude, true);
  assert.equal(sent(0).reasoning.exclude, undefined);
  assert.equal(sent(1).reasoning.exclude, undefined);
  await assert.rejects(request("openai/gpt-6-luna", "high"), /different model/);
});

test("Gemini timed prompts compact draw rows while retaining passes, declarations and elapsed time", () => {
  const decisions = [
    { seat: 1 as const, drawn: 7, elapsedMs: 919, action: "pass" as const },
    { seat: 2 as const, drawn: 8, elapsedMs: 421, action: "declare" as const, cards: [22] },
    { seat: 3 as const, drawn: 9, elapsedMs: 15_000, action: "pass" as const, timedOut: true as const },
  ];
  const gemini = "google/gemini-4-carbon";
  const draw = gatewayPrompt(gemini, "Play Tractor.", { phase: "draw", draw: { drawn: 9, decisions }, options: ["pass"] },
    COMPACT_TIMED_INFERENCE);
  const play = gatewayPrompt(gemini, "Play Tractor.", { position: { phase: "play", drawDecisions: decisions }, options: ["play"] },
    COMPACT_TIMED_INFERENCE);
  const rows = [[1, 7, 919], [2, 8, 421, [22]], [3, 9, 15_000, "timeout"]];
  assert.deepEqual(JSON.parse(draw.content).drawHistory, rows);
  assert.deepEqual(JSON.parse(play.content).drawHistory, rows);
  assert.deepEqual(JSON.parse(draw.content).draw, { drawn: 9 });
  assert.match(draw.system, /Three fields means pass/);
  const saved = gatewayPrompt(gemini, "Play Tractor.", { drawDecisions: decisions, options: [] }, TIMED_INFERENCE);
  assert.deepEqual(JSON.parse(saved.content).drawHistory.rows, [
    [1, 7, 919, "pass", [], false], [2, 8, 421, "declare", [22], false], [3, 9, 15_000, "pass", [], true],
  ]);
});

test("Claude Gateway turns retain the exact prefix and append only the new public history", async t => {
  const requests: { messages: { role: string; content: string; reasoning_details?: unknown[] }[] }[] = [];
  const reasoning = [{ type: "reasoning.encrypted", data: "fixture-signed-reasoning" }];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    requests.push(request);
    return Response.json({ model: request.model, choices: [{ finish_reason: "stop",
      message: { content: '{"option":0}', reasoning_details: reasoning } }] });
  });
  const model = "anthropic/claude-opus-5.5";
  const signal = new AbortController().signal;
  const pass = { seat: 0 as const, drawn: 1, elapsedMs: 100, action: "pass" as const };
  const declare = { seat: 1 as const, drawn: 2, elapsedMs: 400, action: "declare" as const, cards: [9] };
  const first = await gatewayChoice(model, "fixture-key", "Play Tractor.",
    { drawDecisions: [pass], options: ["pass"], hand: ["private-seat-zero"] }, signal, "low", "seat-0", undefined, { tricks: [] });
  assert.ok(first.conversation);
  const trick = { plays: [{ seat: 0 as const, cards: [7] }], winner: 0 as const, points: 5 };
  const second = await gatewayChoice(model, "fixture-key", "Play Tractor.",
    { drawDecisions: [pass, declare], options: ["play"], recentTricks: [trick], hand: ["current-seat-zero"] },
    signal, "low", "seat-0", undefined, { previous: first.conversation, tricks: [trick] });
  assert.ok(second.conversation);
  assert.deepEqual(requests[1].messages.slice(0, 2), requests[0].messages);
  assert.deepEqual(requests[1].messages[2], { role: "assistant", content: '{"option":0}', reasoning_details: reasoning });
  assert.deepEqual(JSON.parse(requests[1].messages[3].content), {
    drawHistory: { rows: [[1, 2, 400, "declare", [9], false]] },
    completedTricks: [{ winner: 0, points: 5, plays: [{ seat: 0, cards: ["9C"] }] }],
    options: ["play"], hand: ["current-seat-zero"],
  });
  await gatewayChoice(model, "fixture-key", "Play Tractor.", { options: ["play"], hand: ["private-seat-one"] },
    signal, "low", "seat-1", undefined, { tricks: [] });
  assert.equal(requests[2].messages.length, 2);
  assert.ok(!JSON.stringify(requests[2]).includes("private-seat-zero"));
  assert.equal(first.conversation.messages.length, 2);
});

test("direct OpenAI keeps prior messages only within the same runner round", async t => {
  const game = deal("direct-conversation");
  const view = seatView(game, game.actor);
  const reference = { type: "play" as const, cards: houseMove(game) };
  assert.ok(modelOptions(view, reference).length > 1);
  const sent: { role: string; content: string }[][] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    assert.equal(request.store, false);
    sent.push(request.input);
    return Response.json({ status: "completed", output: [
      { content: [{ type: "output_text", text: '{"option":0}' }] },
    ] });
  });
  const model = new ModelAgent("gpt-6-luna", "fixture-key");
  for (const deal of [1, 1, 2]) await model.choose({ ...view, deal }, reference, Date.now() + 30_000);
  assert.deepEqual(sent.map(messages => messages.length), [1, 3, 1]);
  assert.deepEqual(sent[1][0], sent[0][0]);
  assert.deepEqual(sent[1][1], { role: "assistant", content: '{"option":0}' });
});
