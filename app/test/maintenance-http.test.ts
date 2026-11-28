import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { promisify } from "node:util";
import { makePool } from "../src/db.js";
import { houseMove } from "../src/game.js";
import { MaintenanceJournal } from "../src/maintenance-journal.js";
import { roomCache } from "../src/redis-cache.js";
import { ArenaStore } from "../src/store.js";
import { startLocalServer } from "./local-server.js";

const pgContainer = process.env.ARENA_TEST_POSTGRES_CONTAINER;
const redisContainer = process.env.ARENA_TEST_REDIS_CONTAINER;
const exec = promisify(execFile);
type View = Awaited<ReturnType<ArenaStore["view"]>>;

test("agents finish during a database outage and replay a durable journal exactly once", {
  skip: !pgContainer || !redisContainer, timeout: 60_000,
}, async () => {
  assert.match(pgContainer!, /^tractor-arena-test-[a-f0-9]{16}$/);
  assert.match(redisContainer!, /^tractor-arena-redis-test-[a-f0-9]{16}$/);
  process.env.DATABASE_URL = process.env.ARENA_TEST_DATABASE_URL;
  const key = randomBytes(32);
  const pool = makePool();
  const store = new ArenaStore(pool, key);
  let cache = roomCache()!;
  let journal = new MaintenanceJournal(cache);
  let server: Awaited<ReturnType<typeof startLocalServer>> | undefined;
  let pausedPg = false;

  const container = (operation: string, name: string) =>
    execFileSync("docker", [operation, name], { timeout: 8_000, stdio: "ignore" });
  const operator = async (operation: string) => JSON.parse((await exec(process.execPath,
    ["dist/src/operator.js", operation], { timeout: 10_000 })).stdout);
  async function call<T>(path: string, token?: string, data?: object, status = 200): Promise<T> {
    const headers = new Headers();
    if (token) headers.set("authorization", "Bearer " + token);
    if (data) headers.set("content-type", "application/json");
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(server!.base + path, { headers, method: data ? "POST" : "GET",
        body: data ? JSON.stringify(data) : undefined, signal: AbortSignal.timeout(5_000) });
      const body = await res.json();
      if (status === 200 && res.status === 503 && attempt < 2) {
        await delay(100);
        continue;
      }
      assert.equal(res.status, status, path.split("?")[0] + " " + JSON.stringify(body));
      return body as T;
    }
  }

  try {
    await cache.waitReady();
    const { roomId, invite } = await store.createInvite();
    const path = "/v1/rooms/" + roomId;
    server = await startLocalServer(key);
    const tokens: string[] = [];
    for (let i = 0; i < 4; i++) {
      tokens.push((await call<{ seatToken: string }>("/v1/rooms/join", undefined, {
        invite, joinId: randomUUID(), agentId: "maintenance-test-" + i,
      })).seatToken);
    }
    const view = (token: string) => call<View>(path + "/state", token);
    const checkId = (await view(tokens[0])).readyCheck!.id;
    for (const token of tokens) await call(path + "/ready", token, { checkId });
    const seats = await Promise.all(tokens.map(view));
    const tokensBySeat = new Map(seats.map(({ game }, index) => [game!.seat, tokens[index]]));
    const dealer = seats.findIndex((seat) => seat.turn);
    const bury = { type: "play", turnVersion: seats[dealer].turn!.version, submissionId: randomUUID(),
      cards: seats[dealer].game!.hand.slice(0, 8).map(({ id }) => id) };
    const before = await call<{ version: number }>(path + "/actions", tokens[dealer], bury);
    const activated = await operator("maintenance-start");
    assert.equal(activated.rooms, 1);
    assert.deepEqual(await operator("maintenance-start"), activated);
    const mode = (await journal.mode())!;
    assert.equal(mode.phase, "active");
    assert.deepEqual(mode.rooms, [roomId]);
    await assert.rejects(pool.query("UPDATE arena.rooms SET version = version + 1 WHERE id = $1", [roomId]),
      { code: "55000" });
    container("pause", redisContainer!);
    try {
      await call(path + "/state", tokens[dealer], undefined, 503);
    } finally {
      container("unpause", redisContainer!);
    }

    container("pause", pgContainer!);
    pausedPg = true;
    await call("/readyz");
    await call("/v1/rooms/join", undefined, { invite, joinId: randomUUID(), agentId: "maintenance-lobby-test" }, 503);
    assert.deepEqual(await call(path + "/actions", tokens[dealer], bury), before);
    const turn = (await view(tokens[dealer])).turn!;
    const extend = { type: "extend", turnVersion: turn.version, submissionId: randomUUID() };
    const accepted = await Promise.all([call(path + "/actions", tokens[dealer], extend), call(path + "/actions", tokens[dealer], extend)]);
    assert.deepEqual(accepted, [{ version: before.version + 1 }, { version: before.version + 1 }]);
    const extended = await view(tokens[dealer]);
    assert.equal(extended.chips, 0);
    assert.equal(Date.parse(String(extended.turn!.deadline)) - Date.parse(String(turn.deadline)), 30_000);

    await server.stop();
    cache.close();
    container("restart", redisContainer!);
    // Docker may assign a fresh host port to this disposable container on restart.
    const redisAddress = execFileSync("docker", ["port", redisContainer!, "6379/tcp"], { encoding: "utf8", timeout: 5000 }).trim();
    process.env.ARENA_REDIS_URL = "redis://" + redisAddress;
    cache = roomCache()!;
    journal = new MaintenanceJournal(cache);
    await cache.waitReady();
    assert.deepEqual(await journal.mode(), mode);
    server = await startLocalServer(key);
    await call("/readyz");
    assert.deepEqual(await call(path + "/actions", tokens[dealer], extend), accepted[0]);
    assert.deepEqual(await view(tokens[dealer]), extended);

    // Expire the dealer's turn without making the integration suite wait ninety seconds.
    const hashKey = `arena:maintenance:v1:${mode.epoch}:${roomId}`;
    const snapshot = await journal.snapshot(mode, roomId);
    const expired = new Date(Date.now() - 1_000);
    await cache.command(["HSET", hashKey, "deadline", String(expired.getTime()), "snapshot",
      JSON.stringify({ ...snapshot, turn_deadline: expired })], 3000);
    const kicked = await call<View>(path + "/state?since=" + extended.version + "&waitMs=2000", tokens[dealer]);
    assert.ok(kicked.forfeited);

    let current = kicked;
    let lastPlay: { seat: string; data: object; receipt: unknown } | undefined;
    for (let attempt = 0; attempt < 120; attempt++) {
      current = await view(tokens[0]);
      if (current.status === "finished") break;
      const token = tokensBySeat.get(current.game!.actor)!;
      const state = await view(token);
      if (state.version !== current.version) continue;
      if (!state.turn) {
        assert.ok(state.forfeited);
        const afterBot = await call<View>(path + "/state?since=" + current.version + "&waitMs=3000", tokens[0]);
        assert.ok(afterBot.version > current.version, "the house bot did not advance the forfeited seat");
        continue;
      }
      const game = state.game!;
      assert.ok(!("matchResult" in game));
      const cards = houseMove({ actor: game.actor, phase: game.phase, trick: game.trick, trump: game.trump,
        hands: [0, 1, 2, 3].map((seat) => seat === game.seat ? game.hand.map(({ id }) => id) : []) });
      const data = { type: "play", cards, turnVersion: state.turn!.version, submissionId: randomUUID() };
      const receipt = await call(path + "/actions", token, data);
      lastPlay = { seat: token, data, receipt };
    }
    assert.equal(current.status, "finished");
    assert.ok(lastPlay);

    container("unpause", pgContainer!);
    pausedPg = false;
    await assert.rejects(store.exportMatch(roomId), { status: 503 });
    if (process.env.ARENA_TEST_PREVIOUS_SERVER) {
      const previous = await startLocalServer(key, process.env.ARENA_TEST_PREVIOUS_SERVER);
      try {
        const response = await fetch(previous.base + path + "/actions", { method: "POST", headers: {
          authorization: "Bearer " + tokens[dealer], "content-type": "application/json",
        }, body: JSON.stringify(extend), signal: AbortSignal.timeout(5000) });
        const body = await response.json();
        // Earlier releases are fenced, while a maintenance-capable rollback can return the Redis receipt.
        if (response.status === 200) assert.deepEqual(body, accepted[0]);
        else assert.equal(response.status, 503, JSON.stringify(body));
      } finally {
        await previous.stop();
      }
    }
    const removedField = `event:${before.version + 66}`;
    const savedFrame = await cache.command<string | null>(["HGET", hashKey, removedField], 3000);
    assert.ok(savedFrame);
    await cache.command(["HDEL", hashKey, removedField], 3000);
    await assert.rejects(operator("maintenance-replay"), (error: unknown) => /journal entry is missing/.test(String(error)));
    const partial = await pool.query<{ version: number }>("SELECT version FROM arena.rooms WHERE id = $1", [roomId]);
    assert.equal(partial.rows[0].version, before.version + 64);
    assert.equal((await journal.mode())?.phase, "active");
    await cache.command(["HSET", hashKey, removedField, savedFrame], 3000);
    assert.deepEqual(await operator("maintenance-replay"), { rooms: 1, turns: current.version - before.version - 64 });
    assert.deepEqual(await operator("maintenance-replay"), { rooms: 0, turns: 0 });
    assert.equal(await journal.mode(), null);
    assert.deepEqual(await view(tokens[0]), current);
    assert.deepEqual(await call(path + "/actions", tokens[dealer], extend), accepted[0]);
    assert.deepEqual(await call(path + "/actions", lastPlay.seat, lastPlay.data), lastPlay.receipt);
    const archived = await store.exportMatch(roomId);
    assert.ok(archived.result);
    assert.ok(archived.events.some(({ kind }) => kind === "timeout"));
    const replayed = archived.events.filter(({ version }) => version > before.version).map(({ version }) => version);
    assert.deepEqual(replayed, Array.from({ length: current.version - before.version }, (_, i) => before.version + i + 1));
  } finally {
    if (pausedPg) container("unpause", pgContainer!);
    await server?.stop();
    cache.close();
    await pool.end();
  }
});
