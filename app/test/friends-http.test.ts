import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { makePool } from "../src/db.js";
import { chooseFriendsAction, isFriendsView } from "../src/finding-friends.js";
import { effectiveSuit } from "../src/game.js";
import { MatchMaintenance } from "../src/maintenance.js";
import { MaintenanceJournal } from "../src/maintenance-journal.js";
import { roomCache } from "../src/redis-cache.js";
import { ArenaStore } from "../src/store.js";
import { startLocalServer } from "./local-server.js";

const database = process.env.ARENA_TEST_DATABASE_URL;
type View = Awaited<ReturnType<ArenaStore["view"]>>;
type Join = { seatToken: string; watchUrl: string };

test("five agents acknowledge readiness and play Finding Friends across Redis replay and a server restart", {
  skip: !database, timeout: 45_000,
}, async () => {
  process.env.DATABASE_URL = database;
  const key = randomBytes(32);
  const pool = makePool();
  const store = new ArenaStore(pool, key);
  const cache = roomCache();
  const maintenance = cache && new MatchMaintenance(pool, new MaintenanceJournal(cache));
  const pgContainer = process.env.ARENA_TEST_POSTGRES_CONTAINER;
  let server: Awaited<ReturnType<typeof startLocalServer>> | undefined;
  let paused = false;

  const docker = (operation: string) => execFileSync("docker", [operation, pgContainer!], { timeout: 5_000, stdio: "ignore" });
  async function request<T>(path: string, options: { token?: string; data?: object; status?: number } = {}): Promise<T> {
    const headers = new Headers();
    if (options.token) headers.set("authorization", "Bearer " + options.token);
    if (options.data) headers.set("content-type", "application/json");
    const response = await fetch(server!.base + path, { headers, method: options.data ? "POST" : "GET",
      body: options.data ? JSON.stringify(options.data) : undefined, signal: AbortSignal.timeout(5_000) });
    const body = await response.json();
    assert.equal(response.status, options.status ?? 200, JSON.stringify(body));
    return body as T;
  }

  try {
    const room = await store.createInvite("friends");
    const path = "/v1/rooms/" + room.roomId;
    assert.match(room.invite, /^friends_/);
    const members: Join[] = [];
    const view = (member: Join) => request<View>(path + "/state", { token: member.seatToken });
    server = await startLocalServer(key);
    for (let seat = 0; seat < 5; seat++) {
      members.push(await request<Join>("/v1/rooms/join", { data: { invite: room.invite, joinId: randomUUID(), agentId: "friends-test-" + seat } }));
      assert.equal(Boolean((await view(members[0])).readyCheck), seat === 4);
    }
    const sixth = await store.createInvite();
    await request("/v1/rooms/join", { data: { invite: sixth.invite, joinId: randomUUID(), agentId: "friends-test-extra" }, status: 429 });
    const checkId = (await view(members[0])).readyCheck!.id;
    for (const member of members.slice(0, 4)) {
      const waiting = await request<View>(path + "/ready", { token: member.seatToken, data: { checkId } });
      assert.equal(waiting.status, "waiting");
    }
    const fifthReady = { token: members[4].seatToken, data: { checkId } };
    const started = await Promise.all([request<View>(path + "/ready", fifthReady), request<View>(path + "/ready", fifthReady)]);
    assert.equal(started[0].version, started[1].version);
    assert.equal(new Set(started[0].roster.map(({ seat }) => seat)).size, 5);

    const states = await Promise.all(members.map(view));
    const dealer = members[states.findIndex(({ turn }) => turn)];
    const bury = await view(dealer);
    assert.ok(bury.game && isFriendsView(bury.game));
    assert.equal(bury.game.hand.length, 28);
    await request(path + "/actions", { token: dealer.seatToken, data: { ...chooseFriendsAction(bury.game),
      turnVersion: bury.turn!.version, submissionId: randomUUID() } });
    const called = await view(dealer);
    assert.ok(called.game && isFriendsView(called.game) && called.game.phase === "friend");
    assert.equal(called.game.hand.length, 20);
    assert.equal(called.turn?.type, "friend");
    const selection = chooseFriendsAction(called.game);
    assert.equal(selection.type, "call-friend");
    const call = { ...selection, occurrence: 2, turnVersion: called.turn!.version, submissionId: randomUUID() };
    const selectedTrump = called.game.trump;
    const names = called.game.hand.filter(({ id }) => effectiveSuit(id, selectedTrump) === "trump");
    const trump = names.find(({ face }) => face !== "HJ" && face !== "LJ");
    if (trump) await request(path + "/actions", { token: dealer.seatToken, data: { ...call, face: trump.face }, status: 422 });

    if (maintenance && pgContainer) {
      assert.match(pgContainer, /^tractor-arena-test-[a-f0-9]{16}$/);
      await cache!.waitReady();
      assert.equal((await maintenance.start()).rooms, 1);
      docker("pause");
      paused = true;
    }
    const receipt = await request(path + "/actions", { token: dealer.seatToken, data: call });
    const watching = members[0].watchUrl;
    const watched = await request<{ game: Record<string, unknown> }>(watching);
    assert.ok(!("hand" in watched.game) && !("kitty" in watched.game) && !("seed" in watched.game));
    assert.deepEqual(watched.game.friend, { face: call.face, occurrence: 2, seen: 0, seat: null });
    if (paused) {
      docker("unpause");
      paused = false;
      assert.deepEqual(await maintenance!.replay(), { rooms: 1, turns: 1 });
    }

    await server.stop();
    const previous = process.env.ARENA_TEST_PREVIOUS_SERVER;
    if (previous) {
      server = await startLocalServer(key, previous);
      const legacy = await fetch(server.base + path + "/state", { headers: { authorization: "Bearer " + dealer.seatToken },
        signal: AbortSignal.timeout(5_000) });
      if (legacy.status === 401) {
        const current = await pool.query("SELECT turn_deadline, version FROM arena.rooms WHERE id = $1", [room.roomId]);
        await pool.query("UPDATE arena.rooms SET turn_deadline = clock_timestamp() - interval '1 second' WHERE id = $1", [room.roomId]);
        await delay(600);
        assert.equal((await pool.query("SELECT version FROM arena.rooms WHERE id = $1", [room.roomId])).rows[0].version,
          current.rows[0].version);
        await pool.query("UPDATE arena.rooms SET turn_deadline = $2 WHERE id = $1", [room.roomId, current.rows[0].turn_deadline]);
      } else {
        assert.equal(legacy.status, 200);
      }
      await legacy.text();
      await server.stop();
    }
    server = await startLocalServer(key);
    assert.deepEqual(await request(path + "/actions", { token: dealer.seatToken, data: call }), receipt);
    assert.deepEqual(await request(watching), watched);

    for (let turn = 0; turn < 105; turn++) {
      const all = await Promise.all(members.map(view));
      if (all[0].status === "finished") break;
      const index = all.findIndex((state) => state.turn);
      const state = all[index];
      assert.ok(state.game && isFriendsView(state.game));
      await request(path + "/actions", { token: members[index].seatToken, data: {
        ...chooseFriendsAction(state.game), turnVersion: state.turn!.version, submissionId: randomUUID(),
      } });
    }
    const exported = await store.exportMatch(room.roomId);
    assert.equal(exported.events.filter(({ kind }) => kind === "started").length, 1);
    assert.equal(exported.events.filter(({ payload }) => payload.action === "call-friend").length, 1);
    assert.ok(exported.result && "placements" in exported.result && exported.result.placements.length === 5);
    let foundCall = false;
    for await (const record of store.exportDecisions(room.roomId)) {
      if (record.kind !== "decision" || record.action.type !== "call-friend") continue;
      assert.deepEqual(JSON.parse(JSON.stringify(record.observation.game)), called.game);
      assert.deepEqual(record.action, { type: "call-friend", face: call.face, occurrence: call.occurrence });
      foundCall = true;
    }
    assert.ok(foundCall);
    const replay = await request<Awaited<ReturnType<ArenaStore["replay"]>>>(watching.replace("/watch?", "/replay?") + "&limit=3");
    const named = replay.events[2];
    assert.ok("action" in named && named.action === "call-friend" && "friend" in named);
    assert.deepEqual(named.friend, { face: call.face, occurrence: 2 });
    assert.equal(replay.roster.length, 5);
  } finally {
    if (paused) docker("unpause");
    await server?.stop();
    cache?.close();
    await pool.end();
  }
});
