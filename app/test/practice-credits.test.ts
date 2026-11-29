import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Credits } from "../src/credits.js";
import { makePool } from "../src/db.js";
import { houseMove } from "../src/game.js";
import type { Game } from "../src/game.js";
import type { gatewayChoice } from "../src/gateway-model.js";
import { Practice } from "../src/practice.js";
import { startLocalServer } from "./local-server.js";

const testDb = process.env.ARENA_TEST_DATABASE_URL;
const origin = "https://arena.example.test";

test("practice and prepaid credits protect owner access, restore existing runners, and charge metered turns", {
  skip: !testDb, timeout: 45_000,
}, async () => {
  assert.equal(new URL(testDb!).hostname, "127.0.0.1");
  process.env.DATABASE_URL = testDb;
  const pool = makePool();
  const key = randomBytes(32);
  const server = await startLocalServer(key, undefined, origin);
  const signal = new AbortController().signal;
  const stripeSecret = "whsec_isolated_practice_fixture";
  const stripeSession = "cs_test_" + randomBytes(8).toString("hex");
  const paymentIntent = "pi_" + randomBytes(8).toString("hex");
  const checkoutId = randomUUID();
  const hosted = "openai/gpt-6-luna";
  const credits = new Credits(pool, origin, "sk_test_fixture", stripeSecret, async (fields, _key, reference) => {
    assert.equal(reference, checkoutId);
    assert.equal(fields.get("line_items[0][price_data][unit_amount]"), "2500");
    assert.equal(fields.get("success_url"), origin + "/account?checkout=success");
    return { id: stripeSession, url: "https://checkout.stripe.com/c/pay/" + stripeSession };
  });
  let providerCalls = 0;
  let resumedFromMemory = false;
  const choose: typeof gatewayChoice = async (model, _key, _rules, input, _signal, _effort, session, _inference, turn) => {
    assert.equal(model, hosted);
    assert.ok(input.options.length > 1);
    assert.equal(Object.hasOwn(input, "hands"), false);
    assert.ok(turn);
    const marker = "private-model-conversation:" + session;
    if (turn.previous) {
      assert.ok(turn.previous.messages.every(message => message.content === marker || message.content === '{"option":0}'));
      resumedFromMemory = true;
    }
    providerCalls++;
    return { index: 0, cost: 0.01, metered: true, finish: "stop", outputTokens: 3, conversation: {
      drawCount: 0, trickCount: turn.tricks.length, messages: [
        ...(turn.previous?.messages ?? []), { role: "user", content: marker }, { role: "assistant", content: '{"option":0}' },
      ],
    } };
  };
  const practice = new Practice(pool, key, "isolated-gateway-fixture", choose);

  async function call(path: string, opts: { cookie?: string; data?: object; method?: string; bearer?: string; origin?: string } = {}) {
    return fetch(server.base + path, { method: opts.method ?? (opts.data ? "POST" : "GET"),
      headers: { origin: opts.origin ?? origin, ...(opts.cookie && { cookie: opts.cookie }),
        ...(opts.bearer && { authorization: "Bearer " + opts.bearer }),
        ...(opts.data && { "content-type": "application/json" }) }, body: opts.data && JSON.stringify(opts.data),
      signal: AbortSignal.timeout(5000) });
  }

  async function signUp() {
    const response = await call("/v1/auth/register", { data: {
      username: "practice-" + randomBytes(4).toString("hex"), password: "local fixture passphrase",
    } });
    assert.equal(response.status, 201);
    const cookie = response.headers.get("set-cookie")!.split(";")[0];
    const { id } = await (await call("/v1/account", { cookie })).json() as { id: string };
    return { cookie, id };
  }

  function signed(type: string, object: object) {
    const payload = Buffer.from(JSON.stringify({ type, livemode: false, data: { object } }));
    const seconds = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", stripeSecret).update(seconds + ".").update(payload).digest("hex");
    return { payload, signature: "t=" + seconds + ",v1=" + signature };
  }

  async function game(id: string): Promise<Game> {
    const { rows: [row] } = await pool.query<{ state: Game }>("SELECT state FROM arena.practice_games WHERE id = $1", [id]);
    return row.state;
  }

  try {
    const owner = await signUp();
    const guest = await signUp();
    assert.equal((await call("/plans")).status, 200);
    assert.equal((await call("/play")).status, 200);
    assert.equal((await call("/arena-assets/ibm-plex-sans-latin.woff2")).status, 200);
    assert.equal((await call("/v1/account/practice")).status, 401);
    const newTable = { requestId: randomUUID(), model: null, agentId: null };
    assert.equal((await call("/v1/account/practice", { cookie: owner.cookie, data: newTable, origin: "https://other.example" })).status, 403);
    const created = await call("/v1/account/practice", { cookie: owner.cookie, data: newTable });
    assert.equal(created.status, 201);
    const { id } = await created.json() as { id: string };
    const url = "/v1/account/practice/" + id;
    assert.equal((await call(url, { cookie: guest.cookie })).status, 404);
    assert.equal(await credits.balance(owner.id), 0);

    let verifiedRetry = false;
    for (let turn = 0; turn < 140; turn++) {
      const view = await (await call(url, { cookie: owner.cookie })).json();
      if (view.status === "finished") break;
      if (!view.canPlay) {
        await practice.step(false, signal);
        continue;
      }
      const state = await game(id);
      const move = { type: "play", submissionId: randomUUID(), turnVersion: view.version, cards: houseMove(state) };
      const play = await call(url + "/moves", { cookie: owner.cookie, data: move });
      assert.equal(play.status, 200);
      if (!verifiedRetry) {
        assert.deepEqual(await (await call(url + "/moves", { cookie: owner.cookie, data: move })).json(), await play.json());
        verifiedRetry = true;
      }
    }
    assert.equal((await game(id)).phase, "finished");
    assert.equal(await credits.balance(owner.id), 0);

    const registered = await call("/v1/account/agents", { cookie: owner.cookie, data: { agentId: "practice-fixture-runner" } });
    assert.equal(registered.status, 201);
    const agent = await registered.json() as { id: string; token: string };
    const runner = await practice.create(owner.id, randomUUID(), agent.id, null);
    const invite = { invite: runner.invite, agentId: "practice-fixture-runner", joinId: randomUUID(), agentVersion: "sample-v1" };
    assert.equal((await call("/v1/rooms/join", { data: invite })).status, 400);
    const joined = await call("/v1/rooms/registered-join", { bearer: agent.token, data: invite });
    assert.equal(joined.status, 200);
    const seat = await joined.json() as { seatToken: string };
    const runnerPath = "/v1/rooms/" + runner.id;
    let runnerView;
    for (let turn = 0; turn < 8; turn++) {
      runnerView = await (await call(runnerPath + "/state", { bearer: seat.seatToken })).json();
      if (runnerView.turn) break;
      await practice.step(false, signal);
      await delay(20);
    }
    assert.ok(runnerView?.turn);
    assert.equal((await call(runnerPath + "/actions", { bearer: seat.seatToken, data: {
      type: "play", submissionId: randomUUID(), turnVersion: runnerView.version, cards: houseMove(await game(runner.id)),
    } })).status, 200);
    await practice.end(owner.id, runner.id);
    await server.stop();
    assert.ok(practice.models.some(model => model.id === "anthropic/claude-sonnet-5.5"));
    await assert.rejects(() => practice.create(owner.id, randomUUID(), agent.id, hosted), { status: 402 });

    const session = { id: stripeSession, client_reference_id: checkoutId, metadata: { arena_topup: checkoutId },
      payment_status: "paid", mode: "payment", currency: "usd", payment_intent: paymentIntent, amount_total: 2500 };
    await credits.checkout(owner.id, checkoutId, 2500);
    const paid = signed("checkout.session.completed", session);
    await assert.rejects(() => credits.webhook(paid.payload, "t=1,v1=bad"), { status: 400 });
    const wrong = signed("checkout.session.completed", { ...session, amount_total: 100 });
    await credits.webhook(wrong.payload, wrong.signature);
    assert.equal(await credits.balance(owner.id), 0);
    await Promise.all([credits.webhook(paid.payload, paid.signature), credits.webhook(paid.payload, paid.signature)]);
    assert.equal(await credits.balance(owner.id), 25_000_000);
    assert.equal(await credits.balance(guest.id), 0);

    const billed = await practice.create(owner.id, randomUUID(), null, hosted);
    for (let turn = 0; turn < 8 && providerCalls === 0; turn++) {
      const view = await practice.view(owner.id, billed.id);
      if (view.canPlay) await practice.move(billed.id, { owner: owner.id }, {
        type: "play", submissionId: randomUUID(), turnVersion: view.version, cards: houseMove(await game(billed.id)),
      });
      else await practice.step(true, signal);
    }
    assert.equal(providerCalls, 1);
    assert.equal(await credits.balance(owner.id), 25_000_000 - 12_500);
    assert.ok(Object.hasOwn(await game(billed.id), "modelConversations"));
    const restarted = new Practice(pool, key, "isolated-gateway-fixture", choose);
    for (let turn = 0; turn < 24 && !resumedFromMemory; turn++) {
      const view = await restarted.view(owner.id, billed.id);
      assert.ok(!JSON.stringify(view).includes("private-model-conversation"));
      if (view.canPlay) await restarted.move(billed.id, { owner: owner.id }, {
        type: "play", submissionId: randomUUID(), turnVersion: view.version, cards: houseMove(await game(billed.id)),
      });
      else await restarted.step(true, signal);
    }
    assert.ok(resumedFromMemory);
    const refund = signed("charge.refunded", { payment_intent: paymentIntent, currency: "usd", amount_refunded: 500 });
    await credits.webhook(refund.payload, refund.signature);
    await credits.webhook(refund.payload, refund.signature);
    assert.equal(await credits.balance(owner.id), 20_000_000 - providerCalls * 12_500);
    await practice.end(owner.id, billed.id);
    assert.ok(!Object.hasOwn(await game(billed.id), "modelConversations"));
    const providerCallsBeforeBedrock = providerCalls;
    let bedrockCalls = 0;
    const migrated = new Practice(pool, key, "isolated-gateway-fixture", choose, async (model, input) => {
      assert.equal(model, "openai/gpt-6-luna");
      assert.ok(input.options.length > 1);
      bedrockCalls++;
      return { index: 0, cost: 0.01, metered: true };
    });
    assert.ok(migrated.models.every(model => model.lab !== "Google"));
    const bedrockTable = await migrated.create(owner.id, randomUUID(), null, "openai/gpt-6-luna");
    const before = await credits.balance(owner.id);
    const previous = process.env.ARENA_TEST_PREVIOUS_SERVER;
    if (previous) {
      const legacy = await startLocalServer(key, previous, origin);
      try {
        await delay(1200);
        const row = await pool.query("SELECT version, problem, bot_ready, claim_until FROM arena.practice_games WHERE id = $1", [bedrockTable.id]);
        assert.deepEqual(row.rows[0], { version: bedrockTable.version, problem: null, bot_ready: false, claim_until: null });
      } finally {
        await legacy.stop();
      }
    }
    for (let turn = 0; turn < 8 && !bedrockCalls; turn++) {
      const view = await migrated.view(owner.id, bedrockTable.id);
      if (view.canPlay) await migrated.move(bedrockTable.id, { owner: owner.id }, {
        type: "play", submissionId: randomUUID(), turnVersion: view.version, cards: houseMove(await game(bedrockTable.id)),
      });
      else await migrated.step(true, signal);
    }
    assert.equal(bedrockCalls, 1);
    assert.equal(providerCalls, providerCallsBeforeBedrock);
    assert.equal(await credits.balance(owner.id), before - 12_500);
    await migrated.end(owner.id, bedrockTable.id);
  } finally {
    await server.stop();
    await pool.end();
  }
});
