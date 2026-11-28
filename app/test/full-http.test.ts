import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { makePool } from "../src/db.js";
import { isFriendsView } from "../src/finding-friends.js";
import { chooseMatchAction, matchPublicView } from "../src/full-match.js";
import { ArenaStore } from "../src/store.js";
import { startLocalServer } from "./local-server.js";

const testDb = process.env.ARENA_TEST_DATABASE_URL;
type View = Awaited<ReturnType<ArenaStore["view"]>>;
type Join = { seatToken: string; watchUrl: string };
type Watch = { status: View["status"]; version: number; game: ReturnType<typeof matchPublicView> };

test("four HTTP agents finish a full match after reconnecting to a restarted server", {
  skip: !testDb, timeout: 240_000,
}, async (context) => {
  process.env.DATABASE_URL = testDb;
  const key = randomBytes(32);
  const pool = makePool();
  const store = new ArenaStore(pool, key);
  let server: Awaited<ReturnType<typeof startLocalServer>> | undefined;

  async function request<T>(path: string, token?: string, data?: object, status = 200): Promise<T> {
    const headers = new Headers();
    if (token) headers.set("authorization", "Bearer " + token);
    if (data) headers.set("content-type", "application/json");
    const response = await fetch(server!.base + path, {
      method: data ? "POST" : "GET", headers,
      body: data ? JSON.stringify(data) : undefined, signal: AbortSignal.timeout(5000),
    });
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body as T;
  }

  try {
    const room = await store.createInvite("full");
    const path = "/v1/rooms/" + room.roomId;
    server = await startLocalServer(key);
    const joined: Join[] = [];
    for (let seat = 0; seat < 4; seat++) {
      joined.push(await request<Join>("/v1/rooms/join", undefined, {
        invite: room.invite, joinId: randomUUID(), agentId: "full-loopback-" + seat,
      }));
    }
    const watching = joined[0].watchUrl;
    const view = (token: string) => request<View>(path + "/state", token);
    const tokens = joined.map(({ seatToken }) => seatToken);
    const checkId = (await view(tokens[0])).readyCheck!.id;
    for (const token of tokens.slice(0, 3)) {
      assert.equal((await request<View>(path + "/ready", token, { checkId })).status, "waiting");
    }
    await request(path + "/ready", tokens[3], { checkId });

    const bySeat = new Map<number, string>();
    for (const token of tokens) {
      const state = await view(token);
      assert.equal(state.game?.phase, "declare");
      assert.equal(state.game?.hand.length, 25);
      assert.equal(state.chips, 3);
      bySeat.set(state.game.seat, token);
    }
    assert.equal(bySeat.size, 4);
    let visible = await request<Watch>(watching);
    assert.deepEqual(visible.game.levels, ["2", "2"]);
    for (const key of ["hand", "hands", "deck", "seed"]) assert.ok(!(key in visible.game));

    const first = bySeat.get(visible.game.actor)!;
    const initial = await view(first);
    const extension = { type: "extend", turnVersion: initial.turn!.version, submissionId: randomUUID() };
    await request(path + "/actions", first, extension);
    const extended = await view(first);
    assert.equal(extended.chips, 2);
    assert.equal(Date.parse(String(extended.turn!.deadline)) - Date.parse(String(initial.turn!.deadline)), 30_000);

    let resumed = false;
    let actions = 0;
    while (visible.status === "playing") {
      assert.ok(actions++ < 10_000, "the full match did not reach Joker within the test move limit");
      const token = bySeat.get(visible.game.actor)!;
      const state = await view(token);
      assert.ok(state.game && "matchResult" in state.game && !isFriendsView(state.game) && state.turn);
      const action = { ...chooseMatchAction(state.game), turnVersion: state.turn.version, submissionId: randomUUID() };
      const result = await request<{ version: number }>(path + "/actions", token, action);
      visible = await request<Watch>(watching);
      assert.equal(visible.version, result.version);
      if (!resumed && visible.game.completedDeals.length === 2) {
        await server.stop();
        const previous = process.env.ARENA_TEST_PREVIOUS_SERVER;
        if (previous) {
          server = await startLocalServer(key, previous);
          const previousView = await fetch(server.base + path + "/state", {
            headers: { authorization: "Bearer " + token }, signal: AbortSignal.timeout(5000),
          });
          const body = await previousView.json();
          if (previousView.status === 401) {
            const before = await pool.query("SELECT turn_deadline FROM arena.rooms WHERE id = $1", [room.roomId]);
            await pool.query("UPDATE arena.rooms SET turn_deadline = clock_timestamp() - interval '1 second' WHERE id = $1",
              [room.roomId]);
            await new Promise((resolve) => setTimeout(resolve, 600));
            await server.stop();
            const untouched = await pool.query("SELECT status, version FROM arena.rooms WHERE id = $1", [room.roomId]);
            assert.deepEqual(untouched.rows[0], { status: "full-playing", version: result.version });
            await pool.query("UPDATE arena.rooms SET turn_deadline = $2 WHERE id = $1",
              [room.roomId, before.rows[0].turn_deadline]);
          } else {
            assert.equal(previousView.status, 200, JSON.stringify(body));
            assert.equal(body.version, result.version);
            assert.deepEqual(await request<Watch>(watching), visible);
            assert.deepEqual(await request(path + "/actions", token, action), result);
            await server.stop();
          }
        }
        server = await startLocalServer(key);
        assert.deepEqual(await request(path + "/actions", token, action), result);
        assert.deepEqual(await request<Watch>(watching), visible);
        resumed = true;
      }
    }

    assert.ok(resumed);
    assert.equal(visible.status, "finished");
    const final = visible.game.completedDeals.at(-1)!;
    assert.equal(final.trump.level, "Joker");
    assert.equal(final.result.winner, "defenders");
    assert.deepEqual(visible.game.matchResult?.placements.map(({ place }) => place).sort(), [1, 1, 3, 3]);
    const archived = await store.exportMatch(room.roomId);
    assert.deepEqual(archived.result, visible.game.matchResult);
    assert.equal(archived.events.filter(({ kind }) => kind === "started").length, 1);
    assert.equal(archived.events.filter(({ kind }) => kind === "played").length, actions);
    assert.ok(archived.events.some(({ payload }) => payload.action === "declare"));
    assert.ok(archived.events.every(({ kind }) => kind !== "timeout"));
    let decisions = 0;
    let labeled = false;
    for await (const record of store.exportDecisions(room.roomId)) {
      if (record.kind === "decision") {
        if (decisions === 0) {
          assert.deepEqual(record.action, { type: "extend" });
          assert.deepEqual(JSON.parse(JSON.stringify(record.observation.game)), initial.game);
          assert.equal(record.observation.chips, 3);
        }
        decisions++;
      } else if (record.kind === "result") {
        assert.deepEqual(record.result, visible.game.matchResult);
        labeled = true;
      }
    }
    assert.equal(decisions, actions + 1);
    assert.ok(labeled);
    const firstCompleted = archived.events.find(({ payload }) => payload.state?.deals?.length === 1);
    const replayUrl = watching.replace("/watch?", "/replay?");
    const { events } = await request<Awaited<ReturnType<ArenaStore["replay"]>>>(
      replayUrl + "&after=" + (firstCompleted!.version - 1) + "&limit=1");
    assert.equal(events.length, 1);
    assert.ok("completedDeal" in events[0] && "trick" in events[0] && events[0].trick);
    assert.deepEqual(events[0].completedDeal, visible.game.completedDeals[0]);
    assert.equal(events[0].position.deal, 2);
    context.diagnostic(`Finished ${visible.game.completedDeals.length} deals with ${actions} submitted actions.`);
  } finally {
    await server?.stop();
    await pool.end();
  }
});
