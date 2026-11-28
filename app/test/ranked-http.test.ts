import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { Accounts } from "../src/accounts.js";
import { makePool } from "../src/db.js";
import { houseMove, SEATS } from "../src/game.js";
import { MatchMaintenance } from "../src/maintenance.js";
import { MaintenanceJournal } from "../src/maintenance-journal.js";
import { RankedArena } from "../src/ranked.js";
import { roomCache } from "../src/redis-cache.js";
import { ArenaStore } from "../src/store.js";
import { startLocalServer } from "./local-server.js";

const testDb = process.env.ARENA_TEST_DATABASE_URL;
type Ticket = { status: string; roomId?: string; seatToken?: string; watchUrl?: string };
type View = Awaited<ReturnType<ArenaStore["view"]>>;
type Board = { entries: { registrationId: string; rating: number; matches: number; wins: number }[] };
type Submission = { token: string; data: object; receipt: { version: number } };

test("ranked rooms share admission limits, survive restart and settle a completed match once", {
  skip: !testDb, timeout: 60_000,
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
  let cache: ReturnType<typeof roomCache>;
  let maintenance: MatchMaintenance | undefined;
  let privateRoom: string | undefined;
  const matches = new Set<string>();
  async function call<T>(path: string, { token, data, status = 200, method = data ? "POST" : "GET" }: {
    token?: string; data?: object; status?: number; method?: string;
  } = {}): Promise<T> {
    const body = data ? JSON.stringify(data) : undefined;
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(server!.base + path, { method, signal: AbortSignal.timeout(5_000), body, headers: {
        ...(token ? { authorization: "Bearer " + token } : {}), ...(data ? { "content-type": "application/json" } : {}),
      } });
      const value = await response.json();
      if (status === 200 && response.status === 503 && attempt < 2) {
        await delay(100);
        continue;
      }
      assert.equal(response.status, status, path.split("?")[0] + " " + JSON.stringify(value));
      return value as T;
    }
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
    const previous = process.env.ARENA_TEST_PREVIOUS_SERVER;
    let previousRanked = false;
    if (previous) {
      server = await startLocalServer(key, previous);
      const probe = await fetch(server.base + "/v1/ranked/leaderboard?mode=quick", { signal: AbortSignal.timeout(5000) });
      previousRanked = probe.status === 200;
      if (!previousRanked) {
        assert.equal(probe.status, 404);
        await join(agents[0].token, agents[0].queueId, "quick", 404);
        await server.stop();
      }
    }
    if (!previousRanked) server = await startLocalServer(key);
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
    const submit = (token: string, data: object) => call<{ version: number }>(path + "/actions", { token, data });
    async function playNext(): Promise<Submission | null> {
      const states = await Promise.all(seats.map(view));
      if (states[0].status === "finished") return null;
      const index = states.findIndex((state) => state.turn);
      assert.ok(index >= 0);
      const game = states[index].game!;
      assert.ok(!("matchResult" in game));
      const cards = houseMove({ actor: game.actor, phase: game.phase, trick: game.trick, trump: game.trump,
        hands: SEATS.map((seat) => seat === game.seat ? game.hand.map(({ id }) => id) : []) });
      const token = seats[index].seatToken!;
      const data = { cards, type: "play", submissionId: randomUUID(), turnVersion: states[index].turn!.version };
      return { token, data, receipt: await submit(token, data) };
    }
    const checkId = (await view(seats[0])).readyCheck!.id;
    const ack = (seat: Ticket) => call<View>(path + "/ready", { token: seat.seatToken, data: { checkId } });
    await Promise.all(seats.slice(0, 3).map(ack));
    assert.equal((await view(seats[0])).status, "waiting");
    await call(path + "/recheck", { token: seats[0].seatToken, data: {}, status: 409 });
    assert.deepEqual((await board()).entries, []);
    let original: Submission | null = null;
    if (previousRanked) {
      assert.equal((await ack(seats[3])).status, "playing");
      original = await playNext();
      assert.ok(original);
    }
    await server!.stop();
    server = await startLocalServer(key);
    assert.deepEqual(await join(first.token, first.queueId), seats[0]);
    assert.equal((await ack(seats[3])).status, "playing");
    if (original) assert.deepEqual(await submit(original.token, original.data), original.receipt);
    await ticket(first.token, first.queueId, "DELETE", 409);
    assert.equal((await pool.query("SELECT status FROM arena.rooms WHERE id = $1", [room])).rows[0].status, "ranked-playing");

    const directory = await call<{ rooms: { roomId: string; watchToken: string }[] }>("/v1/lobbies");
    const live = directory.rooms.find(entry => entry.roomId === room);
    assert.ok(live);
    assert.equal((await call<{ status: string }>("/v1/lobbies/" + room, { token: live.watchToken })).status, "playing");

    const updated = await playNext();
    assert.ok(updated);
    const currentView = await view(seats[0]);
    if (previous) {
      const current = server;
      const old = await startLocalServer(key, previous);
      try {
        server = old;
        if (previousRanked) {
          assert.deepEqual(await ticket(first.token, first.queueId), seats[0]);
          assert.deepEqual(await view(seats[0]), currentView);
          assert.deepEqual(await submit(updated.token, updated.data), updated.receipt);
        } else {
          await call(path + "/state", { token: seats[0].seatToken, status: 401 });
        }
      } finally {
        server = current;
        await old.stop();
      }
    }
    cache = roomCache();
    if (cache) {
      await cache.waitReady();
      const journal = new MaintenanceJournal(cache);
      maintenance = new MatchMaintenance(pool, journal);
      const enabled = await maintenance.start();
      assert.ok((await journal.mode())!.rooms.includes(room));
      assert.ok(enabled.rooms > 0);
    }
    for (let turn = 0; turn < 105; turn++) if (!await playNext()) break;
    const final = await view(seats[0]);
    assert.equal(final.status, "finished");
    if (maintenance) {
      assert.deepEqual((await board()).entries, []);
      assert.equal((await pool.query("SELECT 1 FROM arena.ranked_results WHERE room_id = $1", [room])).rowCount, 0);
      assert.equal((await maintenance.replay()).turns, final.version - updated.receipt.version);
      assert.deepEqual(await maintenance.replay(), { rooms: 0, turns: 0 });
      maintenance = undefined;
    }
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
    assert.ok(!(await call<{ rooms: { roomId: string }[] }>("/v1/lobbies")).rooms.some(entry => entry.roomId === room));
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
    await maintenance?.replay().catch(() => undefined);
    cache?.close();
    if (privateRoom) await store.revokeInvite(privateRoom);
    for (const room of matches) await store.revokeInvite(room);
    await pool.end();
  }

  function viewFor(seat: Ticket) {
    return call<View>("/v1/rooms/" + seat.roomId + "/state", { token: seat.seatToken });
  }
});
