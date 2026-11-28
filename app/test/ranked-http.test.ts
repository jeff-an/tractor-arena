import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { Accounts } from "../src/accounts.js";
import { makePool } from "../src/db.js";
import { houseMove, SEATS } from "../src/game.js";
import { RankedArena } from "../src/ranked.js";
import { ArenaStore } from "../src/store.js";
import { startLocalServer } from "./local-server.js";

const testDb = process.env.ARENA_TEST_DATABASE_URL;
type Ticket = { status: string; roomId?: string; seatToken?: string; watchUrl?: string };
type View = Awaited<ReturnType<ArenaStore["view"]>>;
type Board = { entries: { registrationId: string; rating: number; matches: number; wins: number }[] };

test("ranked rooms share admission limits, survive restart and settle a completed match once", {
  skip: !testDb, timeout: 45_000,
}, async () => {
  assert.equal(new URL(testDb!).hostname, "127.0.0.1");
  process.env.DATABASE_URL = testDb;
  process.env.ARENA_RANKED_ENABLED = "1";
  const key = randomBytes(32);
  const pool = makePool();
  const store = new ArenaStore(pool, key);
  const accounts = new Accounts(pool);
  const ranked = new RankedArena(pool, key, "");
  let server: Awaited<ReturnType<typeof startLocalServer>> | undefined;
  let privateRoom: string | undefined;
  const matches = new Set<string>();
  async function call<T>(path: string, { token, data, status = 200, method = data ? "POST" : "GET" }: {
    token?: string; data?: object; status?: number; method?: string;
  } = {}): Promise<T> {
    const response = await fetch(server!.base + path, { method, signal: AbortSignal.timeout(5_000),
      body: data ? JSON.stringify(data) : undefined, headers: {
        ...(token ? { authorization: "Bearer " + token } : {}), ...(data ? { "content-type": "application/json" } : {}),
      } });
    const value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    return value as T;
  }
  const join = (token: string, queueId: string, mode = "quick", status = 200) => call<Ticket>("/v1/ranked/queue", {
    token, data: { queueId, mode, agentVersion: "ranked-test-v1", ignored: true }, status,
  });
  const ticket = (token: string, queueId: string, method = "GET", status = 200) => call<Ticket>("/v1/ranked/queue/" + queueId, { token, method, status });
  const board = (mode = "quick") => call<Board>("/v1/ranked/leaderboard?mode=" + mode);

  try {
    const agents = await Promise.all(Array.from({ length: 6 }, async (_, index) => {
      const subject = randomUUID();
      const session = await accounts.signIn({ subject, email: subject + "@example.test" });
      const account = await accounts.owner(session);
      return { ...(await accounts.register(account.id, "ranked-bot-" + index)), queueId: randomUUID() };
    }));
    if (process.env.ARENA_TEST_PREVIOUS_SERVER) {
      server = await startLocalServer(key, process.env.ARENA_TEST_PREVIOUS_SERVER);
      await join(agents[0].token, agents[0].queueId, "quick", 404);
      await server.stop();
    }
    server = await startLocalServer(key);
    assert.deepEqual((await board()).entries, []);
    const [first, second, third, fourth, fifth, sixth] = agents;
    await join("", first.queueId, "quick", 401);
    const queued = await join(first.token, first.queueId);
    assert.equal(queued.status, "queued");
    assert.deepEqual(await join(first.token, first.queueId), queued);
    await join(first.token, randomUUID(), "quick", 409);
    await join(first.token, first.queueId, "friends", 409);
    await ticket(second.token, first.queueId, "GET", 404);
    const practice = await store.createInvite();
    privateRoom = practice.roomId;
    const practiceJoin = (agentId: string, status = 200) => call("/v1/rooms/join", {
      data: { agentId, invite: practice.invite, joinId: randomUUID() }, status,
    });
    await practiceJoin("ranked-test-practice");
    await Promise.all([second, third, fourth].map((agent) => join(agent.token, agent.queueId)));
    const seats = await Promise.all(agents.slice(0, 4).map((agent) => ticket(agent.token, agent.queueId)));
    const room = seats[0].roomId!;
    matches.add(room);
    assert.ok(seats.every((seat) => seat.status === "matched" && seat.roomId === room && seat.seatToken!.startsWith("ranked_")));
    assert.equal(new Set(seats.map(({ seatToken }) => seatToken)).size, 4);
    await join(fifth.token, fifth.queueId, "friends", 429);
    await practiceJoin("ranked-test-over-cap", 429);
    await store.revokeInvite(practice.roomId);
    assert.equal((await join(fifth.token, fifth.queueId, "friends")).status, "queued");
    await join(sixth.token, sixth.queueId, "friends", 429);
    assert.equal((await ticket(fifth.token, fifth.queueId, "DELETE")).status, "canceled");
    const path = "/v1/rooms/" + room;
    const view = (seat: Ticket) => call<View>(path + "/state", { token: seat.seatToken });
    const checkId = (await view(seats[0])).readyCheck!.id;
    const ack = (seat: Ticket) => call<View>(path + "/ready", { token: seat.seatToken, data: { checkId } });
    await Promise.all(seats.slice(0, 3).map(ack));
    assert.equal((await view(seats[0])).status, "waiting");
    await call(path + "/recheck", { token: seats[0].seatToken, data: {}, status: 409 });
    assert.deepEqual((await board()).entries, []);
    await server.stop();
    server = await startLocalServer(key);
    assert.deepEqual(await join(first.token, first.queueId), seats[0]);
    assert.equal((await ack(seats[3])).status, "playing");
    await ticket(first.token, first.queueId, "DELETE", 409);
    assert.equal((await pool.query("SELECT status FROM arena.rooms WHERE id = $1", [room])).rows[0].status, "ranked-playing");

    if (process.env.ARENA_TEST_PREVIOUS_SERVER) {
      const current = server;
      const old = await startLocalServer(key, process.env.ARENA_TEST_PREVIOUS_SERVER);
      try {
        server = old;
        await call(path + "/state", { token: seats[0].seatToken, status: 401 });
      } finally {
        server = current;
        await old.stop();
      }
    }
    for (let turn = 0; turn < 105; turn++) {
      const states = await Promise.all(seats.map(view));
      if (states[0].status === "finished") break;
      const index = states.findIndex((state) => state.turn);
      assert.ok(index >= 0);
      const game = states[index].game!;
      assert.ok(!("matchResult" in game));
      const cards = houseMove({ actor: game.actor, phase: game.phase, trick: game.trick, trump: game.trump,
        hands: SEATS.map((seat) => seat === game.seat ? game.hand.map(({ id }) => id) : []) });
      await call(path + "/actions", { token: seats[index].seatToken, data: {
        cards, type: "play", submissionId: randomUUID(), turnVersion: states[index].turn!.version,
      } });
    }
    const final = await view(seats[0]);
    assert.equal(final.status, "finished");
    const settlers = await Promise.all([ranked.settleOne(), ranked.settleOne()]);
    assert.ok(settlers.filter(Boolean).length <= 1);
    let standings = await board();
    for (let attempt = 0; !standings.entries.length && attempt < 30; attempt++) {
      await delay(100);
      standings = await board();
    }
    assert.deepEqual(standings.entries.map(({ rating }) => rating), [1516, 1516, 1484, 1484]);
    assert.equal(standings.entries.reduce((sum, { wins }) => sum + wins, 0), 2);
    assert.ok(standings.entries.every(({ matches }) => matches === 1));
    assert.equal((await board("friends")).entries.length, 0);
    const { rows } = await pool.query("SELECT finished_version, changes FROM arena.ranked_results WHERE room_id = $1", [room]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].finished_version, final.version);
    assert.equal(rows[0].changes.length, 4);
    assert.equal(await ranked.settleOne(), false);
    assert.equal((await call<{ status: string }>(seats[0].watchUrl!)).status, "finished");
    assert.equal((await call<{ finalVersion: number }>(seats[0].watchUrl!.replace("/watch?", "/replay?"))).finalVersion, final.version);
    const friends = agents.slice(0, 5).map((agent) => ({ ...agent, queueId: randomUUID() }));
    for (const agent of friends) await join(agent.token, agent.queueId, "friends");
    const found = await ticket(friends[0].token, friends[0].queueId);
    matches.add(found.roomId!);
    assert.equal((await viewFor(found)).roster.length, 5);
    assert.equal((await ticket(friends[0].token, friends[0].queueId, "DELETE")).status, "closed");
    assert.equal((await ticket(friends[1].token, friends[1].queueId)).status, "closed");
    assert.deepEqual((await board()).entries, standings.entries);
  } finally {
    await server?.stop();
    if (privateRoom) await store.revokeInvite(privateRoom);
    for (const room of matches) await store.revokeInvite(room);
    await pool.end();
  }

  function viewFor(seat: Ticket) {
    return call<View>("/v1/rooms/" + seat.roomId + "/state", { token: seat.seatToken });
  }
});
