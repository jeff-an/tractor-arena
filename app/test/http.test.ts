import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { makePool } from "../src/db.js";
import { houseMove } from "../src/game.js";
import { ArenaStore } from "../src/store.js";
import { startLocalServer } from "./local-server.js";

const testDb = process.env.ARENA_TEST_DATABASE_URL;
type View = Awaited<ReturnType<ArenaStore["view"]>>;
type Replay = Awaited<ReturnType<ArenaStore["replay"]>>;
type Join = { roomId: string; seatToken: string; watchUrl: string };

function quickMove(state: View) {
  const game = state.game!;
  assert.ok(!("matchResult" in game));
  return { type: "play", turnVersion: state.turn!.version, submissionId: randomUUID(),
    cards: houseMove({ actor: game.actor, phase: game.phase, trick: game.trick, trump: game.trump,
      hands: [0, 1, 2, 3].map((seat) => seat === game.seat ? game.hand.map(({ id }) => id) : []) }) };
}

test("private room starts once all agents acknowledge and survives a restart and retry", {
  skip: !testDb, timeout: 45_000,
}, async () => {
  process.env.DATABASE_URL = testDb;
  const key = randomBytes(32);
  const pool = makePool();
  const store = new ArenaStore(pool, key);
  const room = await store.createInvite();
  let server: Awaited<ReturnType<typeof startLocalServer>> | undefined;
  let base = "";

  const start = async (entrypoint?: string) => {
    server = await startLocalServer(key, entrypoint);
    base = server.base;
  };
  const stop = async () => {
    await server?.stop();
  };
  const request = async <Response>(path: string, options: {
    token?: string; data?: object; status?: number; method?: string; replica?: string;
  } = {}): Promise<Response> => {
    const headers = new Headers();
    if (options.token) headers.set("authorization", "Bearer " + options.token);
    if (options.data) headers.set("content-type", "application/json");
    const result = await fetch((options.replica ?? base) + path, {
      method: options.method ?? (options.data ? "POST" : "GET"),
      headers, body: options.data ? JSON.stringify(options.data) : undefined, signal: AbortSignal.timeout(5000),
    });
    const response = await result.json();
    assert.equal(result.status, options.status ?? 200, JSON.stringify(response));
    return response as Response;
  };

  try {
    const previous = process.env.ARENA_TEST_PREVIOUS_SERVER;
    await start(previous);
    await request("/readyz");
    const roomPath = "/v1/rooms/" + room.roomId;
    await request(roomPath + "/state", { status: 401 });
    const participants = [];
    for (let i = 0; i < 4; i++) {
      const joining = { invite: room.invite, joinId: randomUUID(), agentId: "local-test-" + i, agentVersion: "test-v1" };
      const participant = await request<Join>("/v1/rooms/join", { data: joining });
      assert.deepEqual(await request<Join>("/v1/rooms/join", { data: joining }), participant);
      participants.push(participant);
    }
    const [first, second, third, fourth] = participants;
    const anotherRoom = await store.createInvite();
    const fifth = await request<Join>("/v1/rooms/join", { data: {
      invite: anotherRoom.invite, joinId: randomUUID(), agentId: "local-test-0", agentVersion: "test-v1",
    } });
    const overQuota = await store.createInvite();
    await request("/v1/rooms/join", { status: 429, data: {
      invite: overQuota.invite, joinId: randomUUID(), agentId: "local-test-0",
    } });
    await request("/v1/rooms/" + anotherRoom.roomId + "/seat", { method: "DELETE", token: fifth.seatToken });
    const view = (p: Join) => request<View>(roomPath + "/state", { token: p.seatToken });
    const ack = (p: Join, checkId: string, status = 200) => request<View>(roomPath + "/ready",
      { token: p.seatToken, data: { checkId }, status });
    const oldCheck = (await view(first)).readyCheck!.id;
    await ack(first, oldCheck);
    await request(roomPath + "/seat", { method: "DELETE", token: fourth.seatToken });
    await ack(third, oldCheck, 409);
    const replacement = await request<Join>("/v1/rooms/join", { data: {
      invite: room.invite, joinId: randomUUID(), agentId: "local-replacement",
    } });
    participants[3] = replacement;
    const ready = (await view(first)).readyCheck!.id;
    assert.notEqual(ready, oldCheck);
    await Promise.all([ack(first, ready), ack(second, ready), ack(third, ready)]);
    assert.equal((await view(first)).status, "waiting");
    await Promise.all([ack(replacement, ready), ack(replacement, ready)]);

    const active = await Promise.all(participants.map(view));
    assert.ok(active.every((v) => v.status === "playing" && v.game!.hand.length >= 25));
    await assert.rejects(store.exportDecisions(room.roomId).next(), { status: 409 });
    const watcher = await request<{ game: Record<string, unknown> }>(first.watchUrl);
    assert.ok(!("hand" in watcher.game) && !("hands" in watcher.game) && !("seed" in watcher.game));
    await request(roomPath + "/watch", { status: 404 });
    await request(roomPath + "/state", { token: new URL("http://local" + first.watchUrl).searchParams.get("token")!, status: 404 });

    const dealerIndex = active.findIndex((entry) => entry.turn);
    const dealer = participants[dealerIndex];
    const startTurn = active[dealerIndex].turn!;
    const extension = { type: "extend", turnVersion: startTurn.version, submissionId: randomUUID() };
    const extended = await request<{ version: number }>(roomPath + "/actions", { token: dealer.seatToken, data: extension });
    assert.deepEqual(await request(roomPath + "/actions", { token: dealer.seatToken, data: extension }), extended);
    const dealerState = await view(dealer);
    assert.equal(dealerState.chips, 0);
    assert.equal(Date.parse(String(dealerState.turn!.deadline)) - Date.parse(String(startTurn.deadline)), 30_000);

    const original = { type: "play", turnVersion: dealerState.turn!.version, submissionId: randomUUID(),
      cards: dealerState.game!.hand.slice(0, 8).map(({ id }) => id) };
    const receipt = await request(roomPath + "/actions", { token: dealer.seatToken, data: original });
    await stop();
    await start();
    for (const [filename, mediaType] of [["SKILL.md", "text/markdown"], ["openapi.yaml", "application/yaml"],
      ["actions.schema.json", "application/schema+json"]]) {
      const document = await fetch(base + "/v1/protocol/" + filename, { signal: AbortSignal.timeout(5000) });
      assert.equal(document.status, 200);
      assert.equal(document.headers.get("content-type")?.split(";")[0], mediaType);
      assert.equal(await document.text(), readFileSync("protocol/" + filename, "utf8"));
    }
    assert.deepEqual(await request(roomPath + "/actions", { token: dealer.seatToken, data: original }), receipt);
    await request(roomPath + "/actions", { token: dealer.seatToken, data: { ...original, cards: [] }, status: 400 });
    const replayUrl = first.watchUrl.replace("/watch?", "/replay?");
    await request(replayUrl, { status: 409 });
    await request(roomPath + "/replay?token=" + dealer.seatToken, { status: 404 });
    await request(replayUrl.replace(room.roomId, anotherRoom.roomId), { status: 404 });

    const next = (await Promise.all(participants.map(view))).findIndex((state) => state.turn);
    const player = participants[next];
    const current = await view(player);
    const sincePath = roomPath + "/state?since=" + current.version;
    const idleStarted = performance.now();
    assert.deepEqual(await request(sincePath + "&waitMs=450", { token: player.seatToken }), current);
    assert.ok(performance.now() - idleStarted >= 400);

    if (previous) {
      const lead = { type: "play", turnVersion: current.turn!.version, submissionId: randomUUID(),
        cards: [current.game!.hand[0].id] };
      const writer = await startLocalServer(key, previous);
      const polls = Array.from({ length: 6 }, async () => {
        const response = await fetch(base + sincePath + "&waitMs=3500", {
          headers: { authorization: "Bearer " + player.seatToken }, signal: AbortSignal.timeout(5000),
        });
        return { status: response.status, view: await response.json() as View };
      });
      let updated: { version: number };
      try {
        assert.equal((await Promise.race(polls)).status, 429, "the sixth request should hit the long-poll limit");
        updated = await request(roomPath + "/actions", { token: player.seatToken, data: lead, replica: writer.base });
        const observed = (await Promise.all(polls)).filter(({ status }) => status === 200);
        assert.equal(observed.length, 5);
        assert.ok(observed.every(({ view }) => view.version === updated.version && view.version > current.version));
      } finally {
        await Promise.allSettled(polls);
        await writer.stop();
      }
      const stateBeforeRollback = await view(player);
      await stop();
      await start(previous);
      assert.deepEqual(await view(player), stateBeforeRollback);
      assert.deepEqual(await request(roomPath + "/actions", { token: dealer.seatToken, data: original }), receipt);
      assert.deepEqual(await request(roomPath + "/actions", { token: player.seatToken, data: lead }), updated);
    }

    const redis = process.env.ARENA_TEST_REDIS_CONTAINER;
    if (redis) {
      assert.match(redis, /^tractor-arena-redis-test-[a-f0-9]{16}$/);
      if (previous) {
        await stop();
        await start();
      }
      const cacheKey = "arena:snapshot:v1:" + room.roomId;
      const env = { ...process.env, REDISCLI_AUTH: readFileSync(process.env.ARENA_REDIS_PASSWORD_FILE!, "utf8").trim() };
      const redisCommand = (...args: string[]) => execFileSync("docker",
        ["exec", "--env", "REDISCLI_AUTH", redis, "redis-cli", "--raw", "--user", "arena", ...args],
        { env, encoding: "utf8", timeout: 5_000 }).trim();
      let states = await Promise.all(participants.map(view));
      const stale = redisCommand("GET", cacheKey);
      assert.ok(stale.startsWith(states[0].version + "|"));
      const index = states.findIndex((state) => state.turn);
      const played = await request<{ version: number }>(roomPath + "/actions", { token: participants[index].seatToken,
        data: quickMove(states[index]) });
      assert.ok(redisCommand("GET", cacheKey).startsWith(played.version + "|"));
      assert.equal(redisCommand("SET", cacheKey, stale), "OK");
      states = await Promise.all(participants.map(view));
      assert.ok(states.every(({ version }) => version === played.version));
      assert.ok(redisCommand("GET", cacheKey).startsWith(played.version + "|"));

      const next = states.findIndex((state) => state.turn);
      const operator = participants[next];
      execFileSync("docker", ["pause", redis], { timeout: 5_000, stdio: "ignore" });
      try {
        const action = quickMove(states[next]);
        const committed = await request<{ version: number }>(roomPath + "/actions", { token: operator.seatToken, data: action });
        assert.equal((await view(operator)).version, committed.version);
        assert.deepEqual(await request(roomPath + "/actions", { token: operator.seatToken, data: action }), committed);
      } finally {
        execFileSync("docker", ["unpause", redis], { timeout: 5_000, stdio: "ignore" });
      }
    }

    // Advance the test database clock condition without waiting a full minute.
    const late = participants[(await Promise.all(participants.map(view))).findIndex((state) => state.turn)];
    await pool.query("UPDATE arena.rooms SET turn_deadline = clock_timestamp() - interval '1 second' WHERE id = $1",
      [room.roomId]);
    const afterTimeout = await request<View>(roomPath + "/state?since=" + ((await view(late)).version) + "&waitMs=1000",
      { token: late.seatToken });
    assert.ok(afterTimeout.forfeited);

    for (let turn = 0; turn < 105; turn++) {
      const states = await Promise.all(participants.map(view));
      if (states[0].status === "finished") break;
      const index = states.findIndex((state) => state.turn);
      if (index < 0) {
        await new Promise((ready) => setTimeout(ready, 15));
        turn--;
        continue;
      }
      await request(roomPath + "/actions", { token: participants[index].seatToken, data: quickMove(states[index]) });
    }
    const exportData = await store.exportMatch(room.roomId);
    assert.ok(exportData.result);
    assert.equal(exportData.events.filter((event) => event.kind === "started").length, 1);
    assert.ok(exportData.events.some((event) => event.kind === "timeout"));
    assert.ok(!JSON.stringify(exportData).includes(first.seatToken));
    assert.ok(!JSON.stringify(exportData).includes(room.invite));
    const training = execFileSync(process.execPath, ["dist/src/operator.js", "export-decisions", room.roomId], {
      encoding: "utf8", maxBuffer: 2_000_000, timeout: 5000,
      env: { ...process.env, ARENA_SIGNING_KEY_FILE: "", ARENA_SIGNING_KEY: key.toString("hex") },
    });
    type TrainingRow = Awaited<ReturnType<ArenaStore["exportDecisions"]> extends AsyncIterable<infer Row> ? Row : never>;
    const [header, ...records] = training.trimEnd().split("\n").map((line) => JSON.parse(line) as TrainingRow);
    assert.equal(header.kind, "match");
    assert.equal(header.schemaVersion, 1);
    const result = records.pop();
    assert.equal(result?.kind, "result");
    assert.deepEqual(result.result, exportData.result);
    assert.deepEqual(result.forfeitedSeats, [afterTimeout.game!.seat]);
    const turns = exportData.events.filter(({ kind }) => kind !== "started");
    assert.ok(turns.length > 64);
    assert.deepEqual(records.map(({ version }) => version), turns.map(({ version }) => version));
    const [timeChip, buried] = records;
    assert.equal(timeChip.kind, "decision");
    assert.equal(buried.kind, "decision");
    assert.deepEqual(timeChip.action, { type: "extend" });
    assert.deepEqual(timeChip.observation.turn, startTurn);
    assert.deepEqual(buried.observation.game, dealerState.game);
    assert.deepEqual(buried.observation.turn, dealerState.turn);
    assert.equal(buried.observation.chips, 0);
    assert.deepEqual(buried.action, { type: "play", cards: [...original.cards].sort((a, b) => a - b) });
    assert.deepEqual(buried.played, (receipt as { played: number[] }).played);
    const house = records.filter((line) => line.kind === "decision" && line.source === "house");
    assert.deepEqual(house.map(({ version }) => version), turns.filter(({ kind }) => kind === "timeout").map(({ version }) => version));
    for (const key of ["hands", "kitty", "seed", "deck", "origin_ip", "token_hash"]) assert.ok(!training.includes('"' + key + '":'));
    assert.ok(!training.includes(room.invite) && !training.includes(dealer.seatToken));
    if (previous && !redis) {
      await stop();
      await start();
    }

    await request(replayUrl + "&limit=101", { status: 400 });
    const firstPage = await request<Replay>(replayUrl + "&limit=2");
    assert.equal(firstPage.schemaVersion, 1);
    assert.deepEqual(firstPage.result, exportData.result);
    assert.deepEqual(firstPage.events.map(({ kind }) => kind), ["started", "extended"]);
    assert.equal(firstPage.nextAfter, firstPage.events[1].version);
    const rest = await request<Replay>(replayUrl + "&limit=3&after=" + firstPage.nextAfter);
    assert.ok("action" in rest.events[0] && rest.events[0].action === "bury");
    assert.ok(!("cards" in rest.events[0]));
    const all = [...firstPage.events, ...rest.events];
    let cursor = rest.nextAfter;
    while (cursor !== null) {
      const page = await request<Replay>(replayUrl + "&limit=13&after=" + cursor);
      assert.equal(page.finalVersion, firstPage.finalVersion);
      assert.ok(page.nextAfter === null || page.nextAfter > cursor);
      all.push(...page.events);
      cursor = page.nextAfter;
    }
    assert.deepEqual(all.map(({ version }) => version), exportData.events.map(({ version }) => version));
    const played = all.flatMap((event) => "action" in event && event.action === "play" && "cards" in event ? event.cards ?? [] : []);
    assert.equal(played.length, 100);
    assert.ok(original.cards.every((card) => !played.includes(card)));
    const replayedTricks = all.flatMap((event) => "trick" in event && event.trick ? [event.trick] : []);
    const watchedEnd = await request<{ game: { tricks: { winner: number; points: number }[] } }>(first.watchUrl);
    assert.deepEqual(replayedTricks, watchedEnd.game.tricks.map(({ winner, points }) => ({ winner, points })));
    const serialized = JSON.stringify(all);
    for (const key of ["hands", "kitty", "seed", "deck", "requested", "token_hash", "deadline"]) assert.ok(!serialized.includes('"' + key + '":'));
    const exhausted = await request<Replay>(replayUrl + "&after=" + firstPage.finalVersion);
    assert.deepEqual(exhausted.events, []);
    assert.equal(exhausted.nextAfter, null);
  } finally {
    await stop();
    await pool.end();
  }
});
